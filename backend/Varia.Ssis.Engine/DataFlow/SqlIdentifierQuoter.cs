using System.Text;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Strict multipart SQL table and single-part column identifier parser/quoter preventing
/// SQL injection via crafted bracketed/quoted/unquoted table or column names across
/// OLE DB, ADO.NET, <see cref="Microsoft.Data.SqlClient.SqlBulkCopy"/>, and ODBC operators.
/// </summary>
public static class SqlIdentifierQuoter
{
    private const int MaxIdentifierLength = 128;

    /// <summary>
    /// Parses a 1-to-4-part SQL table/view identifier (e.g. <c>[dbo].[Orders]</c>, <c>dbo.Orders</c>,
    /// <c>"sales"."fact_orders"</c>), rejects trailing tokens, semicolons, comments, control chars,
    /// and unbalanced delimiters, and re-quotes every segment cleanly.
    /// </summary>
    public static string QuoteMultipartTable(string? rawTableName, bool useDoubleQuotes = false)
    {
        if (string.IsNullOrWhiteSpace(rawTableName))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                "SQL table identifier cannot be empty.");
        }

        var input = rawTableName.Trim();
        RejectControlChars(input, "table");

        var segments = new List<string>(4);
        var pos = 0;
        var len = input.Length;

        while (pos < len)
        {
            if (segments.Count >= 4)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Invalid SQL table identifier '{rawTableName}': exceeds maximum of 4 multipart segments.");
            }

            string seg;
            var ch = input[pos];
            if (ch == '[')
            {
                seg = ReadBracketSegment(input, ref pos, rawTableName);
            }
            else if (ch == '"')
            {
                seg = ReadDoubleQuotedSegment(input, ref pos, rawTableName);
            }
            else
            {
                seg = ReadUnquotedSegment(input, ref pos, rawTableName, stopAtDot: true);
            }

            if (seg.Length == 0 || seg.Length > MaxIdentifierLength)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Invalid SQL table identifier segment in '{rawTableName}'.");
            }

            segments.Add(seg);

            if (pos < len)
            {
                if (input[pos] != '.')
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.DataFlowFailed,
                        $"Invalid trailing syntax in SQL table identifier '{rawTableName}'.");
                }
                pos++; // consume '.'
                if (pos >= len)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.DataFlowFailed,
                        $"Invalid trailing '.' in SQL table identifier '{rawTableName}'.");
                }
            }
        }

        if (segments.Count == 0)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Invalid SQL table identifier '{rawTableName}'.");
        }

        return string.Join(".", segments.Select(s => QuoteSingle(s, useDoubleQuotes)));
    }

    /// <summary>
    /// Validates and quotes a single SQL column identifier without splitting on <c>.</c>,
    /// preventing injection or corruption of column names containing dots.
    /// </summary>
    public static string QuoteColumn(string? rawColumnName, bool useDoubleQuotes = false)
    {
        if (string.IsNullOrWhiteSpace(rawColumnName))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                "SQL column identifier cannot be empty.");
        }

        var input = rawColumnName.Trim();
        RejectControlChars(input, "column");

        string unquoted;
        var pos = 0;
        if (input[0] == '[')
        {
            unquoted = ReadBracketSegment(input, ref pos, rawColumnName);
            if (pos != input.Length)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Invalid trailing characters in SQL column identifier '{rawColumnName}'.");
            }
        }
        else if (input[0] == '"')
        {
            unquoted = ReadDoubleQuotedSegment(input, ref pos, rawColumnName);
            if (pos != input.Length)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Invalid trailing characters in SQL column identifier '{rawColumnName}'.");
            }
        }
        else
        {
            if (input.Contains(';') || input.Contains("--", StringComparison.Ordinal) || input.Contains("/*", StringComparison.Ordinal))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Invalid characters in SQL column identifier '{rawColumnName}'.");
            }
            unquoted = input;
        }

        if (unquoted.Length == 0 || unquoted.Length > MaxIdentifierLength)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Invalid SQL column identifier length for '{rawColumnName}'.");
        }

        return QuoteSingle(unquoted, useDoubleQuotes);
    }

    // Catalog names are already single, unquoted segments. Preserve all literal characters.
    internal static string QuoteSingle(string segment, bool useDoubleQuotes = false) =>
        useDoubleQuotes
            ? "\"" + segment.Replace("\"", "\"\"", StringComparison.Ordinal) + "\""
            : "[" + segment.Replace("]", "]]", StringComparison.Ordinal) + "]";

    private static string ReadBracketSegment(string input, ref int pos, string original)
    {
        pos++; // consume '['
        var sb = new StringBuilder();
        while (pos < input.Length)
        {
            var c = input[pos++];
            if (c == ']')
            {
                if (pos < input.Length && input[pos] == ']')
                {
                    sb.Append(']');
                    pos++;
                    continue;
                }
                return sb.ToString();
            }
            sb.Append(c);
        }
        throw new SsisEngineException(
            SsisEngineErrorCodes.DataFlowFailed,
            $"Unterminated bracketed SQL identifier in '{original}'.");
    }

    private static string ReadDoubleQuotedSegment(string input, ref int pos, string original)
    {
        pos++; // consume '"'
        var sb = new StringBuilder();
        while (pos < input.Length)
        {
            var c = input[pos++];
            if (c == '"')
            {
                if (pos < input.Length && input[pos] == '"')
                {
                    sb.Append('"');
                    pos++;
                    continue;
                }
                return sb.ToString();
            }
            sb.Append(c);
        }
        throw new SsisEngineException(
            SsisEngineErrorCodes.DataFlowFailed,
            $"Unterminated double-quoted SQL identifier in '{original}'.");
    }

    private static string ReadUnquotedSegment(string input, ref int pos, string original, bool stopAtDot)
    {
        var start = pos;
        while (pos < input.Length)
        {
            var c = input[pos];
            if (stopAtDot && c == '.') break;
            if (!(char.IsLetterOrDigit(c) || c is '_' or '@' or '#' or '$'))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Illegal character '{c}' in unquoted SQL identifier '{original}'.");
            }
            pos++;
        }
        return input[start..pos];
    }

    private static void RejectControlChars(string input, string kind)
    {
        for (var i = 0; i < input.Length; i++)
        {
            if (char.IsControl(input[i]))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"SQL {kind} identifier contains illegal control characters.");
            }
        }
    }
}
