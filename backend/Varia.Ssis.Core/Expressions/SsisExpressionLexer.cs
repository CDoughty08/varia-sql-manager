using System.Text;

namespace Varia.Ssis.Core.Expressions;

public static class SsisExpressionLexer
{
    public static (IReadOnlyList<SsisExpressionToken> Tokens, IReadOnlyList<SsisExpressionDiagnostic> Diagnostics) Tokenize(
        string? input,
        SsisExpressionLimits? limits = null)
    {
        var effectiveLimits = limits ?? SsisExpressionLimits.Default;
        var tokens = new List<SsisExpressionToken>();
        var diagnostics = new List<SsisExpressionDiagnostic>();

        if (string.IsNullOrEmpty(input))
        {
            tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.EndOfFile, string.Empty, 0, 0));
            return (tokens, diagnostics);
        }

        if (input.Length > effectiveLimits.MaxExpressionLength)
        {
            diagnostics.Add(new SsisExpressionDiagnostic(
                SsisExpressionDiagnosticCodes.ExpressionTooLong,
                SsisExpressionDiagnosticSeverity.Error,
                $"Expression length ({input.Length}) exceeds maximum allowed length of {effectiveLimits.MaxExpressionLength} characters.",
                effectiveLimits.MaxExpressionLength,
                Math.Max(1, input.Length - effectiveLimits.MaxExpressionLength)));
            tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.EndOfFile, string.Empty, input.Length, 0));
            return (tokens, diagnostics);
        }

        var pos = 0;
        var len = input.Length;

        while (pos < len)
        {
            if (tokens.Count >= effectiveLimits.MaxTokens)
            {
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.TooManyTokens,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Expression exceeds maximum token limit of {effectiveLimits.MaxTokens}.",
                    pos,
                    Math.Max(1, len - pos)));
                break;
            }

            var ch = input[pos];

            // Whitespace
            if (char.IsWhiteSpace(ch))
            {
                var start = pos;
                while (pos < len && char.IsWhiteSpace(input[pos])) pos++;
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Whitespace, input[start..pos], start, pos - start));
                continue;
            }

            // String literal: "..."
            if (ch == '"')
            {
                var start = pos++;
                var sb = new StringBuilder();
                var closed = false;
                while (pos < len)
                {
                    var c = input[pos++];
                    if (c == '"')
                    {
                        closed = true;
                        break;
                    }
                    if (c == '\\')
                    {
                        if (pos >= len)
                        {
                            diagnostics.Add(new SsisExpressionDiagnostic(
                                SsisExpressionDiagnosticCodes.InvalidEscape,
                                SsisExpressionDiagnosticSeverity.Error,
                                "Incomplete escape sequence at end of string literal.",
                                pos - 1,
                                1));
                            break;
                        }
                        var escPos = pos - 1;
                        var esc = input[pos++];
                        switch (esc)
                        {
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case 'b': sb.Append('\b'); break;
                            case 'f': sb.Append('\f'); break;
                            case 'a': sb.Append('\a'); break;
                            case 'v': sb.Append('\v'); break;
                            case '0': sb.Append('\0'); break;
                            case 'x' or 'u':
                                if (pos + 4 <= len && TryParseHex4(input.AsSpan(pos, 4), out var codeUnit))
                                {
                                    sb.Append((char)codeUnit);
                                    pos += 4;
                                }
                                else
                                {
                                    diagnostics.Add(new SsisExpressionDiagnostic(
                                        SsisExpressionDiagnosticCodes.InvalidEscape,
                                        SsisExpressionDiagnosticSeverity.Error,
                                        $"Invalid hexadecimal escape '\\{esc}' in string literal (expected 4 hex digits).",
                                        escPos,
                                        Math.Min(6, len - escPos)));
                                }
                                break;
                            default:
                                diagnostics.Add(new SsisExpressionDiagnostic(
                                    SsisExpressionDiagnosticCodes.InvalidEscape,
                                    SsisExpressionDiagnosticSeverity.Error,
                                    $"Unrecognized escape sequence '\\{esc}' in string literal.",
                                    escPos,
                                    2));
                                sb.Append(esc);
                                break;
                        }
                    }
                    else
                    {
                        sb.Append(c);
                    }
                }

                if (!closed)
                {
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.UnterminatedString,
                        SsisExpressionDiagnosticSeverity.Error,
                        "Unterminated string literal.",
                        start,
                        pos - start));
                }

                tokens.Add(new SsisExpressionToken(
                    SsisExpressionTokenKind.StringLiteral,
                    input[start..pos],
                    start,
                    pos - start,
                    sb.ToString()));
                continue;
            }

            // Variable / Parameter reference: @[Namespace::Name], @[Name], or @Name
            if (ch == '@')
            {
                var start = pos++;
                if (pos < len && input[pos] == '[')
                {
                    pos++;
                    var closed = false;
                    while (pos < len)
                    {
                        if (input[pos] == ']')
                        {
                            pos++;
                            closed = true;
                            break;
                        }
                        pos++;
                    }
                    if (!closed)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.UnterminatedReference,
                            SsisExpressionDiagnosticSeverity.Error,
                            "Unterminated variable or parameter reference; expected ']'.",
                            start,
                            pos - start));
                    }
                    tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.VariableRef, input[start..pos], start, pos - start));
                    continue;
                }

                if (pos < len && (char.IsLetter(input[pos]) || input[pos] == '_' || input[pos] == '$'))
                {
                    pos++;
                    while (pos < len && (char.IsLetterOrDigit(input[pos]) || input[pos] == '_')) pos++;
                    if (pos + 2 < len
                        && input[pos] == ':'
                        && input[pos + 1] == ':'
                        && (char.IsLetter(input[pos + 2]) || input[pos + 2] == '_'))
                    {
                        pos += 2;
                        while (pos < len && (char.IsLetterOrDigit(input[pos]) || input[pos] == '_')) pos++;
                    }
                    tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.VariableRef, input[start..pos], start, pos - start));
                    continue;
                }

                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.UnexpectedCharacter,
                    SsisExpressionDiagnosticSeverity.Error,
                    "Expected '[' or variable name after '@'.",
                    start,
                    1));
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Invalid, "@", start, 1));
                continue;
            }

            // Column reference: [ColumnName]
            if (ch == '[')
            {
                var start = pos++;
                var closed = false;
                while (pos < len)
                {
                    if (input[pos] == ']')
                    {
                        pos++;
                        closed = true;
                        break;
                    }
                    pos++;
                }
                if (!closed)
                {
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.UnterminatedReference,
                        SsisExpressionDiagnosticSeverity.Error,
                        "Unterminated column reference; expected ']'.",
                        start,
                        pos - start));
                }
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.ColumnRef, input[start..pos], start, pos - start));
                continue;
            }

            // Data Flow lineage reference: #{LineageId} (numeric or RefId) or #123
            if (ch == '#')
            {
                var start = pos++;
                if (pos < len && input[pos] == '{')
                {
                    pos++;
                    var innerStart = pos;
                    var closed = false;
                    while (pos < len)
                    {
                        if (input[pos] == '}')
                        {
                            closed = true;
                            pos++;
                            break;
                        }
                        pos++;
                    }
                    var innerEnd = closed ? pos - 1 : pos;
                    var innerText = input[innerStart..innerEnd].Trim();
                    if (!closed)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.UnterminatedReference,
                            SsisExpressionDiagnosticSeverity.Error,
                            "Unterminated lineage column reference; expected '}'.",
                            start,
                            pos - start));
                    }
                    else if (innerText.Length == 0)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.UnexpectedToken,
                            SsisExpressionDiagnosticSeverity.Error,
                            "Lineage column reference '#{}' cannot be empty.",
                            start,
                            pos - start));
                    }
                    tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.LineageRef, input[start..pos], start, pos - start, innerText));
                    continue;
                }

                if (pos < len && char.IsDigit(input[pos]))
                {
                    var digitsStart = pos;
                    while (pos < len && char.IsDigit(input[pos])) pos++;
                    var digits = input[digitsStart..pos];
                    tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.LineageRef, input[start..pos], start, pos - start, digits));
                    continue;
                }

                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.UnexpectedCharacter,
                    SsisExpressionDiagnosticSeverity.Error,
                    "Expected '{LineageId}' or numeric lineage ID after '#'.",
                    start,
                    1));
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Invalid, "#", start, 1));
                continue;
            }

            // Numeric literal
            if (char.IsDigit(ch) || (ch == '.' && pos + 1 < len && char.IsDigit(input[pos + 1])))
            {
                var start = pos;
                if (ch == '0' && pos + 1 < len && (input[pos + 1] == 'x' || input[pos + 1] == 'X'))
                {
                    pos += 2;
                    while (pos < len && IsHexDigit(input[pos])) pos++;
                    ConsumeIntegerSuffix(input, ref pos);
                }
                else
                {
                    var sawDot = ch == '.';
                    if (sawDot) pos++;
                    while (pos < len && char.IsDigit(input[pos])) pos++;
                    if (!sawDot && pos < len && input[pos] == '.')
                    {
                        sawDot = true;
                        pos++;
                        while (pos < len && char.IsDigit(input[pos])) pos++;
                    }
                    if (pos < len && (input[pos] == 'e' || input[pos] == 'E'))
                    {
                        var expStart = pos;
                        pos++;
                        if (pos < len && (input[pos] == '+' || input[pos] == '-')) pos++;
                        var digitsStart = pos;
                        while (pos < len && char.IsDigit(input[pos])) pos++;
                        if (pos == digitsStart)
                        {
                            // Malformed exponent, backtrack.
                            pos = expStart;
                        }
                    }
                    if (!sawDot)
                    {
                        ConsumeIntegerSuffix(input, ref pos);
                    }
                    else if (pos < len && (input[pos] == 'f' || input[pos] == 'F' || input[pos] == 'd' || input[pos] == 'D' || input[pos] == 'm' || input[pos] == 'M'))
                    {
                        pos++;
                    }
                }
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.NumberLiteral, input[start..pos], start, pos - start));
                continue;
            }

            // Identifier, Keyword (TRUE/FALSE/NULL), or DT_* type keyword
            if (char.IsLetter(ch) || ch == '_')
            {
                var start = pos++;
                while (pos < len && (char.IsLetterOrDigit(input[pos]) || input[pos] == '_')) pos++;
                var text = input[start..pos];
                var kind = ClassifyWord(text);
                tokens.Add(new SsisExpressionToken(kind, text, start, pos - start));
                continue;
            }

            // Two-character operators
            if (pos + 1 < len)
            {
                var two = input.Substring(pos, 2);
                if (two is "||" or "&&" or "==" or "!=" or "<=" or ">=" or "<>")
                {
                    tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Operator, two, pos, 2));
                    pos += 2;
                    continue;
                }
            }

            // Single-character punctuation & operators
            if (ch is '(' or ')' or ',')
            {
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Punctuation, ch.ToString(), pos, 1));
                pos++;
                continue;
            }

            if (ch is '+' or '-' or '*' or '/' or '%' or '!' or '~' or '&' or '|' or '^' or '<' or '>' or '?' or ':' or '=')
            {
                tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Operator, ch.ToString(), pos, 1));
                pos++;
                continue;
            }

            diagnostics.Add(new SsisExpressionDiagnostic(
                SsisExpressionDiagnosticCodes.UnexpectedCharacter,
                SsisExpressionDiagnosticSeverity.Error,
                $"Unexpected character '{ch}' in expression.",
                pos,
                1));
            tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.Invalid, ch.ToString(), pos, 1));
            pos++;
        }

        tokens.Add(new SsisExpressionToken(SsisExpressionTokenKind.EndOfFile, string.Empty, pos, 0));
        return (tokens, diagnostics);
    }

    private static SsisExpressionTokenKind ClassifyWord(string text)
    {
        if (text.Equals("TRUE", StringComparison.OrdinalIgnoreCase)
            || text.Equals("FALSE", StringComparison.OrdinalIgnoreCase))
        {
            return SsisExpressionTokenKind.BoolLiteral;
        }
        if (text.Equals("NULL", StringComparison.OrdinalIgnoreCase))
        {
            return SsisExpressionTokenKind.NullKeyword;
        }
        if (text.StartsWith("DT_", StringComparison.OrdinalIgnoreCase) && SsisDataType.TryParseKind(text, out _))
        {
            return SsisExpressionTokenKind.TypeKeyword;
        }
        return SsisExpressionTokenKind.Identifier;
    }

    private static void ConsumeIntegerSuffix(string input, ref int pos)
    {
        if (pos >= input.Length) return;
        var c = input[pos];
        if (c is 'u' or 'U')
        {
            pos++;
            if (pos < input.Length && input[pos] is 'l' or 'L') pos++;
        }
        else if (c is 'l' or 'L')
        {
            pos++;
            if (pos < input.Length && input[pos] is 'u' or 'U') pos++;
        }
        else if (c is 'f' or 'F' or 'd' or 'D' or 'm' or 'M')
        {
            pos++;
        }
    }

    private static bool IsHexDigit(char c) =>
        (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');

    private static bool TryParseHex4(ReadOnlySpan<char> span, out int value)
    {
        value = 0;
        for (var i = 0; i < span.Length; i++)
        {
            var c = span[i];
            int digit;
            if (c >= '0' && c <= '9') digit = c - '0';
            else if (c >= 'a' && c <= 'f') digit = 10 + (c - 'a');
            else if (c >= 'A' && c <= 'F') digit = 10 + (c - 'A');
            else return false;
            value = (value << 4) | digit;
        }
        return true;
    }
}
