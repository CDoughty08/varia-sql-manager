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
/// quoted identifiers (<c>[Col?]</c>, <c>"Col?"</c>), and <c>--</c> / <c>/* */</c> comments are preserved 100% verbatim.
/// </summary>
public static class TsqlParameterRewriter
{
    public const string DefaultParameterPrefix = "@__varia_p";

    public static TsqlParameterRewriteResult RewritePositionalParameters(
        string sql,
        string parameterPrefix = DefaultParameterPrefix)
    {
        ArgumentNullException.ThrowIfNull(sql);
        if (sql.Length == 0 || !sql.Contains('?', StringComparison.Ordinal))
        {
            return new TsqlParameterRewriteResult(sql, 0, []);
        }

        // ScriptDom's TSql160Parser lexes all valid T-SQL tokens including single/unicode string literals,
        // bracketed/double-quoted identifiers, single-line comments, and nested block comments.
        // Because '?' is not a T-SQL operator, the lexer halts at the first unprotected '?' (or emits it
        // as an unprotected token). Resuming tokenization from the character immediately following each
        // rewritten '?' guarantees exact preservation of all literals, identifiers, and comments before
        // AND after every parameter marker across CTEs and multi-statement batches.
        var parser = new TSql160Parser(initialQuotedIdentifiers: true);
        var sb = new StringBuilder(sql.Length + 32);
        var names = new List<string>();
        var cursor = 0;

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
                    // Copy any gap characters (e.g. '?' skipped by lexer between emitted tokens).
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

            // Lexer halted at an unrecognized character at slice[consumed] (outside any literal/comment).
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

        return new TsqlParameterRewriteResult(sb.ToString(), names.Count, names);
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
