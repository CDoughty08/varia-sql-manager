using System.Buffers;
using System.Text;

namespace Varia.Proofs.GraphFiles;

/// <summary>What is wrong with a text, and where. Line and column start at 1. A column counts UTF-16 units, as Monaco does.</summary>
public sealed class KdlException(string problem, int line, int column) : Exception($"Line {line}, column {column}: {problem}")
{
    public string Problem { get; } = problem;
    public int Line { get; } = line;
    public int Column { get; } = column;
}

/// <summary>The characters of KDL 2, and the one way from bytes to text and back.</summary>
public static class KdlText
{
    static readonly UTF8Encoding Strict = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    static readonly SearchValues<char> NotInIdentifiers = SearchValues.Create("\\/(){};[]\"#=");

    /// <summary>
    /// Text that was valid UTF-8 gives the same bytes back, also with a byte order mark, which stays as the first character.
    /// Anything else is refused, because it could not.
    /// </summary>
    public static string Decode(byte[] bytes)
    {
        try { return Strict.GetString(bytes); }
        catch (DecoderFallbackException error)
        {
            var (line, column) = Position(Encoding.UTF8.GetString(bytes, 0, Math.Clamp(error.Index, 0, bytes.Length)), int.MaxValue);
            throw new KdlException("These bytes are not UTF-8", line, column);
        }
    }

    public static byte[] Encode(string text) => Strict.GetBytes(text);

    public static bool IsSpace(char c) => c is '\t' or ' ' or '\u00A0' or '\u1680' or (>= '\u2000' and <= '\u200A') or '\u202F' or '\u205F' or '\u3000';

    public static bool IsLineEnd(char c) => c is '\n' or '\r' or '\u0085' or '\u000B' or '\u000C' or '\u2028' or '\u2029';

    /// <summary>The length of the line end at this place: 2 for CR LF, 0 if there is none.</summary>
    public static int LineEndLength(string text, int at) =>
        at >= text.Length || !IsLineEnd(text[at]) ? 0 : text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n' ? 2 : 1;

    /// <summary>May not stand in a file as itself. A byte order mark is allowed as the very first character, which the reader checks.</summary>
    public static bool IsForbidden(char c) =>
        c is <= '\u0008' or (>= '\u000E' and <= '\u001F') or '\u007F' or '\u200E' or '\u200F' or (>= '\u202A' and <= '\u202E') or (>= '\u2066' and <= '\u2069') or '\uFEFF';

    public static bool IsIdentifierPart(char c) => !IsSpace(c) && !IsLineEnd(c) && !IsForbidden(c) && !NotInIdentifiers.Contains(c);

    /// <summary>Why this text cannot stand without quotes, or null if it can.</summary>
    public static string? IdentifierProblem(ReadOnlySpan<char> text)
    {
        if (text.IsEmpty) return "It is empty";
        foreach (var c in text) if (!IsIdentifierPart(c)) return $"{Show(c)} needs quotes";
        if (text is "true" or "false" or "null" or "inf" or "-inf" or "nan") return $"\"{text}\" needs quotes, or a # in front if you mean the value";
        var rest = text[0] is '+' or '-' ? text[1..] : text;
        if (!rest.IsEmpty && rest[0] == '.') rest = rest[1..];
        return !rest.IsEmpty && char.IsAsciiDigit(rest[0]) ? $"\"{text}\" looks like a number but is none" : null;
    }

    public static string Show(char c) => c < ' ' || c == '\u007F' || IsForbidden(c) || IsSpace(c) || IsLineEnd(c) ? $"The character U+{(int)c:X4}" : $"The character {c}";

    /// <summary>Line and column of a place. The byte order mark takes no column.</summary>
    public static (int Line, int Column) Position(string text, int at)
    {
        at = Math.Min(at, text.Length);
        int line = 1, start = text.Length > 0 && text[0] == '\uFEFF' ? 1 : 0;
        for (var i = 0; i < at;)
        {
            var length = LineEndLength(text, i);
            if (length == 0) { i++; continue; }
            i += length;
            if (i <= at) { line++; start = i; }
        }
        return (line, Math.Max(1, at - start + 1));
    }
}
