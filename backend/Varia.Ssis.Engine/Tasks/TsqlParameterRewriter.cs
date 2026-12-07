using System.Text;

namespace Varia.Ssis.Engine.Tasks;

public sealed record TsqlParameterRewriteResult(
    string RewrittenSql,
    int ParameterCount,
    IReadOnlyList<string> ParameterNames);

/// <summary>
/// Single-pass O(N) T-SQL lexical rewriter that converts positional OLE DB <c>?</c> parameter markers
/// into named T-SQL parameters (<c>@__varia_p0</c>, <c>@__varia_p1</c>, ...) while preserving string
/// literals (<c>'a?b'</c>, <c>N'a?b'</c>), quoted identifiers (<c>[Col?]</c>, <c>"Col?"</c>),
/// <c>--</c> / nested <c>/* */</c> comments, and unterminated literals/comments 100% verbatim.
/// Also normalizes leading OLE DB/ODBC call forms (<c>? = EXEC proc ?</c> and <c>{ ? = CALL proc(?, ?) }</c>)
/// into valid T-SQL <c>EXEC @__varia_p0 = ...</c>.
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

        string rewrittenInput;
        List<string> names;

        if (sql.IndexOf('?') < 0)
        {
            rewrittenInput = sql;
            names = [];
        }
        else
        {
            var sb = new StringBuilder(sql.Length + 32);
            names = new List<string>();
            var sliceStart = 0;
            var i = 0;
            var len = sql.Length;

            while (i < len)
            {
                var ch = sql[i];
                if (ch == '\'')
                {
                    // Single-quoted string literal ('...' or N'...'): skip '' escapes; unterminated runs to EOF verbatim.
                    i++;
                    while (i < len)
                    {
                        if (sql[i] == '\'')
                        {
                            i++;
                            if (i < len && sql[i] == '\'')
                            {
                                i++;
                                continue;
                            }
                            break;
                        }
                        i++;
                    }
                    continue;
                }

                if (ch == '"')
                {
                    // Double-quoted identifier ("..."): skip "" escapes; unterminated runs to EOF verbatim.
                    i++;
                    while (i < len)
                    {
                        if (sql[i] == '"')
                        {
                            i++;
                            if (i < len && sql[i] == '"')
                            {
                                i++;
                                continue;
                            }
                            break;
                        }
                        i++;
                    }
                    continue;
                }

                if (ch == '[')
                {
                    // Bracket-quoted identifier ([...]): skip ]] escapes; unterminated runs to EOF verbatim.
                    i++;
                    while (i < len)
                    {
                        if (sql[i] == ']')
                        {
                            i++;
                            if (i < len && sql[i] == ']')
                            {
                                i++;
                                continue;
                            }
                            break;
                        }
                        i++;
                    }
                    continue;
                }

                if (ch == '-' && i + 1 < len && sql[i + 1] == '-')
                {
                    // Single-line comment (-- ... until CR/LF).
                    i += 2;
                    while (i < len && sql[i] != '\n' && sql[i] != '\r')
                    {
                        i++;
                    }
                    continue;
                }

                if (ch == '/' && i + 1 < len && sql[i + 1] == '*')
                {
                    // T-SQL supports nested block comments (/* /* */ */); unterminated runs to EOF verbatim.
                    var depth = 1;
                    i += 2;
                    while (i < len && depth > 0)
                    {
                        if (sql[i] == '/' && i + 1 < len && sql[i + 1] == '*')
                        {
                            depth++;
                            i += 2;
                        }
                        else if (sql[i] == '*' && i + 1 < len && sql[i + 1] == '/')
                        {
                            depth--;
                            i += 2;
                        }
                        else
                        {
                            i++;
                        }
                    }
                    continue;
                }

                if (ch == '?')
                {
                    if (i > sliceStart)
                    {
                        sb.Append(sql, sliceStart, i - sliceStart);
                    }
                    var paramName = parameterPrefix + names.Count;
                    names.Add(paramName);
                    sb.Append(paramName);
                    i++;
                    sliceStart = i;
                    continue;
                }

                i++;
            }

            if (names.Count == 0)
            {
                rewrittenInput = sql;
            }
            else
            {
                if (sliceStart < len)
                {
                    sb.Append(sql, sliceStart, len - sliceStart);
                }
                rewrittenInput = sb.ToString();
            }
        }

        var rewritten = NormalizeProcedureCallSyntax(rewrittenInput);
        return new TsqlParameterRewriteResult(rewritten, names.Count, names);
    }

    private static string NormalizeProcedureCallSyntax(string sql)
    {
        // Fast O(leading-trivia) scan for the first three significant tokens: `@var = EXEC|EXECUTE ...`.
        var pos = SkipLeadingTrivia(sql, 0);
        if (pos >= sql.Length)
        {
            return sql;
        }

        if (sql[pos] == '{')
        {
            return TryNormalizeOdbcCallEscape(sql);
        }

        if (sql[pos] == '@')
        {
            var varStart = pos;
            var varEnd = pos + 1;
            while (varEnd < sql.Length && IsIdentifierPart(sql[varEnd]))
            {
                varEnd++;
            }
            if (varEnd > varStart + 1)
            {
                var eqPos = SkipLeadingTrivia(sql, varEnd);
                if (eqPos < sql.Length && sql[eqPos] == '=')
                {
                    var execStart = SkipLeadingTrivia(sql, eqPos + 1);
                    var execEnd = execStart;
                    while (execEnd < sql.Length && IsIdentifierPart(sql[execEnd]))
                    {
                        execEnd++;
                    }
                    var execLen = execEnd - execStart;
                    if ((execLen == 4 && sql.AsSpan(execStart, 4).Equals("EXEC", StringComparison.OrdinalIgnoreCase))
                        || (execLen == 7 && sql.AsSpan(execStart, 7).Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)))
                    {
                        var prefix = sql[..varStart];
                        var varText = sql[varStart..varEnd];
                        var execText = sql[execStart..execEnd];
                        var rest = sql[execEnd..];
                        return $"{prefix}{execText} {varText} ={rest}";
                    }
                }
            }
        }

        return TryNormalizeOdbcCallEscape(sql);
    }

    private static int SkipLeadingTrivia(string sql, int pos)
    {
        var len = sql.Length;
        while (pos < len)
        {
            if (char.IsWhiteSpace(sql[pos]))
            {
                pos++;
                continue;
            }
            if (sql[pos] == '-' && pos + 1 < len && sql[pos + 1] == '-')
            {
                pos += 2;
                while (pos < len && sql[pos] != '\n' && sql[pos] != '\r') pos++;
                continue;
            }
            if (sql[pos] == '/' && pos + 1 < len && sql[pos + 1] == '*')
            {
                var depth = 1;
                pos += 2;
                while (pos < len && depth > 0)
                {
                    if (sql[pos] == '/' && pos + 1 < len && sql[pos + 1] == '*') { depth++; pos += 2; }
                    else if (sql[pos] == '*' && pos + 1 < len && sql[pos + 1] == '/') { depth--; pos += 2; }
                    else pos++;
                }
                continue;
            }
            break;
        }
        return pos;
    }

    private static bool IsIdentifierPart(char ch) =>
        char.IsLetterOrDigit(ch) || ch is '_' or '$' or '#' or '@';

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
}
