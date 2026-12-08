namespace Varia.Backend.Search;

/// <summary>
/// Locates the declared object name span (<c>[nameStart, nameEnd)</c>) in a T-SQL module's leading
/// <c>CREATE [OR ALTER] | ALTER &lt;KIND&gt; &lt;name&gt;</c> header so definition searches can skip the object's own
/// declaration without skipping comments, DDL keywords, trigger <c>ON</c> targets, parameters, options, or body references.
/// Lexer rules match <see cref="Varia.Backend.Explorer.ModuleHeader"/> (whitespace, <c>--</c> line comments, nested
/// <c>/* */</c> block comments, bracketed/quoted/unquoted 1–3 part identifiers).
/// </summary>
internal static class ModuleDeclaration
{
    /// <summary>SQL Server object kinds whose indexed definition comes from <c>sys.sql_modules</c> / <c>sys.server_sql_modules</c>
    /// / <c>sys.all_sql_modules</c> and begins with a T-SQL module DDL header.</summary>
    public static bool IsModuleKind(string kind) =>
        kind is "view" or "procedure" or "function" or "trigger" or "databaseTrigger" or "serverTrigger" or "rule" or "default" or "securityPolicy";

    /// <summary>Finds the character span <c>[nameStart, nameEnd)</c> of the declared object name (including schema/database
    /// qualifiers and enclosing brackets or double quotes) in <paramref name="text"/>. Returns <see langword="false"/> if
    /// <paramref name="text"/> does not start with a recognized module DDL header or has malformed trivia/quotes.</summary>
    public static bool TryFindNameSpan(ReadOnlySpan<char> text, out int nameStart, out int nameEnd)
    {
        nameStart = 0;
        nameEnd = 0;
        var pos = 0;
        if (!ReadWord(text, ref pos, out var word)) return false;

        if (word.Equals("CREATE", StringComparison.OrdinalIgnoreCase))
        {
            if (!ReadWord(text, ref pos, out word)) return false;
            if (word.Equals("OR", StringComparison.OrdinalIgnoreCase))
            {
                if (!ReadWord(text, ref pos, out word) || !word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)) return false;
                if (!ReadWord(text, ref pos, out word)) return false;
            }
        }
        else if (word.Equals("ALTER", StringComparison.OrdinalIgnoreCase))
        {
            if (!ReadWord(text, ref pos, out word)) return false;
        }
        else
        {
            return false;
        }

        if (word.Equals("SECURITY", StringComparison.OrdinalIgnoreCase))
        {
            if (!ReadWord(text, ref pos, out var policy) || !policy.Equals("POLICY", StringComparison.OrdinalIgnoreCase)) return false;
        }
        else if (!word.Equals("VIEW", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("PROC", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("PROCEDURE", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("FUNCTION", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("TRIGGER", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("RULE", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("DEFAULT", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (!ReadIdentifierPart(text, ref pos, out var firstStart, out var lastEnd)) return false;

        for (var parts = 1; parts < 3; parts++)
        {
            var probe = pos;
            if (!SkipTrivia(text, ref probe)) return false;
            if (probe >= text.Length || text[probe] != '.') break;
            probe++;
            if (!ReadIdentifierPart(text, ref probe, out _, out var partEnd)) return false;
            pos = probe;
            lastEnd = partEnd;
        }

        nameStart = firstStart;
        nameEnd = lastEnd;
        return nameEnd > nameStart;
    }

    private static bool SkipTrivia(ReadOnlySpan<char> text, ref int i)
    {
        while (i < text.Length)
        {
            var c = text[i];
            if (char.IsWhiteSpace(c))
            {
                i++;
            }
            else if (c == '-' && i + 1 < text.Length && text[i + 1] == '-')
            {
                i += 2;
                while (i < text.Length && text[i] is not ('\n' or '\r')) i++;
            }
            else if (c == '/' && i + 1 < text.Length && text[i + 1] == '*')
            {
                var depth = 0;
                do
                {
                    if (i + 1 >= text.Length) return false;
                    if (text[i] == '/' && text[i + 1] == '*') { depth++; i += 2; }
                    else if (text[i] == '*' && text[i + 1] == '/') { depth--; i += 2; }
                    else i++;
                } while (depth > 0);
            }
            else
            {
                break;
            }
        }
        return true;
    }

    private static bool ReadWord(ReadOnlySpan<char> text, ref int i, out ReadOnlySpan<char> word)
    {
        word = default;
        if (!SkipTrivia(text, ref i) || i >= text.Length) return false;
        var c = text[i];
        if (!char.IsLetter(c) && c != '_') return false;
        var start = i++;
        while (i < text.Length && (char.IsLetterOrDigit(text[i]) || text[i] is '_' or '@' or '#' or '$')) i++;
        word = text[start..i];
        return true;
    }

    private static bool ReadIdentifierPart(ReadOnlySpan<char> text, ref int i, out int start, out int end)
    {
        start = 0;
        end = 0;
        if (!SkipTrivia(text, ref i) || i >= text.Length) return false;
        start = i;
        var c = text[i];
        if (c is '[' or '"')
        {
            var close = c == '[' ? ']' : '"';
            i++;
            while (true)
            {
                if (i >= text.Length) return false;
                if (text[i] == close)
                {
                    if (i + 1 < text.Length && text[i + 1] == close) { i += 2; continue; }
                    i++;
                    end = i;
                    return end > start + 2;
                }
                i++;
            }
        }
        if (!char.IsLetter(c) && c is not ('_' or '@' or '#')) return false;
        i++;
        while (i < text.Length && (char.IsLetterOrDigit(text[i]) || text[i] is '_' or '@' or '#' or '$')) i++;
        end = i;
        return end > start;
    }
}
