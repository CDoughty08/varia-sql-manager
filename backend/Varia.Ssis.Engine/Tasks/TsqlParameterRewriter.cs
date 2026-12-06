using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Ssis.Engine.Tasks;

public sealed record TsqlParameterRewriteResult(
    string RewrittenSql,
    int ParameterCount,
    IReadOnlyList<string> ParameterNames);

/// <summary>
/// Rewrites positional OLE DB <c>?</c> parameter markers into named T-SQL parameters (<c>@__varia_p0</c>,
/// <c>@__varia_p1</c>, ...) using <see cref="TSql160Parser"/> so string literals (<c>'a?b'</c>, <c>N'a?b'</c>),
/// quoted identifiers (<c>[Col?]</c>, <c>"Col?"</c>), <c>--</c> / <c>/* */</c> comments, and unterminated
/// literals/comments are preserved 100% verbatim. Also normalizes leading OLE DB/ODBC call forms
/// (<c>? = EXEC proc ?</c> and <c>{ ? = CALL proc(?, ?) }</c>) into valid T-SQL <c>EXEC @__varia_p0 = ...</c>.
/// </summary>
public static class TsqlParameterRewriter
{
    public const string DefaultParameterPrefix = "@__varia_p";

    public static TsqlParameterRewriteResult RewritePositionalParameters(
        string sql,
        string parameterPrefix = DefaultParameterPrefix)
    {
        ArgumentNullException.ThrowIfNull(sql);
        if (sql.Length == 0)
        {
            return new TsqlParameterRewriteResult(sql, 0, []);
        }

        var parser = new TSql160Parser(initialQuotedIdentifiers: true);
        var sb = new StringBuilder(sql.Length + 32);
        var names = new List<string>();
        var cursor = 0;

        if (sql.Contains('?', StringComparison.Ordinal))
        {
            while (cursor < sql.Length)
            {
                var slice = cursor == 0 ? sql : sql[cursor..];
                using var reader = new StringReader(slice);
                var tokens = parser.GetTokenStream(reader, out _);

                var consumed = 0;
                var hitQuestionInTokens = false;

                for (var i = 0; i < tokens.Count; i++)
                {
                    var token = tokens[i];
                    if (token.TokenType == TSqlTokenType.EndOfFile)
                    {
                        break;
                    }

                    if (token.Offset > consumed)
                    {
                        AppendGapRewritingQuestionMarks(slice, consumed, token.Offset, parameterPrefix, sb, names);
                        consumed = token.Offset;
                    }

                    var text = token.Text ?? string.Empty;
                    if (!IsProtectedToken(token.TokenType) && text == "?")
                    {
                        var paramName = parameterPrefix + names.Count;
                        names.Add(paramName);
                        sb.Append(paramName);
                        consumed = token.Offset + text.Length;
                        hitQuestionInTokens = true;
                        break;
                    }

                    sb.Append(text);
                    consumed = token.Offset + text.Length;
                }

                if (hitQuestionInTokens)
                {
                    cursor += consumed;
                    continue;
                }

                if (consumed >= slice.Length)
                {
                    break;
                }

                // If the lexer halted on an unterminated string literal, quoted identifier, or block comment,
                // preserve the entire remainder verbatim instead of re-lexing its body as SQL.
                if (StartsUnterminatedProtectedLiteral(slice, consumed))
                {
                    sb.Append(slice, consumed, slice.Length - consumed);
                    break;
                }

                if (slice[consumed] == '?')
                {
                    var paramName = parameterPrefix + names.Count;
                    names.Add(paramName);
                    sb.Append(paramName);
                }
                else
                {
                    sb.Append(slice[consumed]);
                }

                cursor += consumed + 1;
            }
        }
        else
        {
            sb.Append(sql);
        }

        var rewritten = NormalizeProcedureCallSyntax(parser, sb.ToString());
        return new TsqlParameterRewriteResult(rewritten, names.Count, names);
    }

    private static string NormalizeProcedureCallSyntax(TSql160Parser parser, string sql)
    {
        using var reader = new StringReader(sql);
        var tokens = parser.GetTokenStream(reader, out _);

        // Collect significant (non-whitespace, non-comment, non-EOF) tokens with their exact character offsets.
        var sig = new List<TSqlParserToken>();
        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.TokenType == TSqlTokenType.EndOfFile) break;
            if (t.TokenType is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment)
            {
                continue;
            }
            sig.Add(t);
        }

        if (sig.Count < 3)
        {
            // Check ODBC `{ CALL proc }` / `{ ? = CALL proc(...) }` which starts with '{' (not a T-SQL token).
            return TryNormalizeOdbcCallEscape(sql);
        }

        // Pattern 1: Leading `@var = EXEC[UTE] <rest>` (rewritten from `? = EXEC <rest>`) -> `EXEC @var = <rest>`.
        if (sig[0].TokenType == TSqlTokenType.Variable
            && sig[1].TokenType == TSqlTokenType.EqualsSign
            && (sig[2].TokenType == TSqlTokenType.Exec
                || string.Equals(sig[2].Text, "EXEC", StringComparison.OrdinalIgnoreCase)
                || string.Equals(sig[2].Text, "EXECUTE", StringComparison.OrdinalIgnoreCase)))
        {
            var prefix = sql[..sig[0].Offset];
            var execEnd = sig[2].Offset + sig[2].Text.Length;
            var rest = sql[execEnd..];
            return $"{prefix}{sig[2].Text} {sig[0].Text} ={rest}";
        }

        return TryNormalizeOdbcCallEscape(sql);
    }

    private static string TryNormalizeOdbcCallEscape(string sql)
    {
        // Match leading optional whitespace followed by `{ [ @var = ] CALL <proc> [ ( <args> ) ] }` (with optional trailing ';').
        var pos = 0;
        while (pos < sql.Length && char.IsWhiteSpace(sql[pos])) pos++;
        if (pos >= sql.Length || sql[pos] != '{')
        {
            return sql;
        }

        var end = sql.Length - 1;
        while (end > pos && (char.IsWhiteSpace(sql[end]) || sql[end] == ';')) end--;
        if (end <= pos || sql[end] != '}')
        {
            return sql;
        }

        var leading = sql[..pos];
        var trailing = sql[(end + 1)..];
        var inner = sql[(pos + 1)..end].Trim();

        string? returnVar = null;
        var work = inner;
        if (work.StartsWith('@'))
        {
            var eqIdx = work.IndexOf('=');
            if (eqIdx > 1)
            {
                var candidateVar = work[..eqIdx].Trim();
                if (candidateVar.Length > 1 && !candidateVar.Any(char.IsWhiteSpace))
                {
                    returnVar = candidateVar;
                    work = work[(eqIdx + 1)..].TrimStart();
                }
            }
        }

        if (!work.StartsWith("CALL", StringComparison.OrdinalIgnoreCase)
            || (work.Length > 4 && !char.IsWhiteSpace(work[4])))
        {
            return sql;
        }

        var afterCall = work[4..].Trim();
        if (afterCall.Length == 0)
        {
            return sql;
        }

        string procPart;
        string argsPart = string.Empty;
        var openParen = afterCall.IndexOf('(');
        if (openParen > 0 && afterCall.EndsWith(')'))
        {
            procPart = afterCall[..openParen].Trim();
            argsPart = afterCall[(openParen + 1)..^1].Trim();
        }
        else
        {
            procPart = afterCall;
        }

        var execHead = returnVar is not null ? $"EXEC {returnVar} = {procPart}" : $"EXEC {procPart}";
        var body = string.IsNullOrEmpty(argsPart) ? execHead : $"{execHead} {argsPart}";
        return leading + body + trailing;
    }

    private static bool StartsUnterminatedProtectedLiteral(string slice, int offset)
    {
        if (offset < 0 || offset >= slice.Length) return false;
        var ch = slice[offset];
        if (ch is '\'' or '[' or '"') return true;
        if ((ch == 'N' || ch == 'n') && offset + 1 < slice.Length && slice[offset + 1] == '\'') return true;
        if (ch == '/' && offset + 1 < slice.Length && slice[offset + 1] == '*') return true;
        return false;
    }

    private static void AppendGapRewritingQuestionMarks(
        string slice,
        int start,
        int end,
        string parameterPrefix,
        StringBuilder sb,
        List<string> names)
    {
        for (var i = start; i < end && i < slice.Length; i++)
        {
            if (slice[i] == '?')
            {
                var paramName = parameterPrefix + names.Count;
                names.Add(paramName);
                sb.Append(paramName);
            }
            else
            {
                sb.Append(slice[i]);
            }
        }
    }

    private static bool IsProtectedToken(TSqlTokenType tokenType) => tokenType is
        TSqlTokenType.AsciiStringLiteral
        or TSqlTokenType.UnicodeStringLiteral
        or TSqlTokenType.AsciiStringOrQuotedIdentifier
        or TSqlTokenType.QuotedIdentifier
        or TSqlTokenType.SingleLineComment
        or TSqlTokenType.MultilineComment;
}
