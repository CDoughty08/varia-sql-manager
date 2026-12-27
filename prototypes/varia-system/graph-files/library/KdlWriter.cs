using System.Text;

namespace Varia.Proofs.GraphFiles;

/// <summary>What a setting gets. The three choices of the designer are Text, Number, Yes or Word (fixed), From (a name) and Code (C#).</summary>
public sealed record NewValue(string? Key, KdlValueKind Kind, string Content, bool Bare)
{
    /// <summary>Fixed text, between quotes.</summary>
    public static NewValue Text(string text) => new(null, KdlValueKind.Text, text, false);
    /// <summary>A fixed word such as a connection or a choice, without quotes where KDL allows it.</summary>
    public static NewValue Word(string word) => new(null, KdlValueKind.Text, word, true);
    public static NewValue Number(string number) => new(null, KdlValueKind.Number, number, true);
    public static NewValue Yes(bool yes) => new(null, KdlValueKind.Boolean, yes ? "#true" : "#false", true);
    public static NewValue From(string name) => new("from", KdlValueKind.Text, name, true);
    public static NewValue Code(string code) => new("value", KdlValueKind.Text, code, false);
    public static NewValue File(string path) => new("file", KdlValueKind.Text, path, false);

    public string Prefix => Key == null ? "" : Key + "=";
}

/// <summary>Writes single values. It never writes a whole file.</summary>
public static class KdlWriter
{
    /// <summary>Writes a value. A text with line ends goes over several lines, each beginning with the given space.</summary>
    public static string Write(KdlValueKind kind, string content, bool bare, string space, string lineEnd)
    {
        var written = kind != KdlValueKind.Text ? content : bare && KdlText.IdentifierProblem(content) == null ? content : content.Contains('\n') ? Lines(content, space, lineEnd) : Line(content);
        var problem = "This value cannot be written";
        try { if (Read(written) == new KdlValue(kind, content)) return written; } catch (KdlException error) { problem += $". {error.Problem}"; }
        throw new GraphEditException($"{problem} ({(content.Length > 40 ? content[..40] + "..." : content)})");
    }

    /// <summary>Whether a written value is read back as this text.</summary>
    public static bool Means(string written, string content)
    {
        try { return Read(written) == new KdlValue(KdlValueKind.Text, content); } catch (KdlException) { return false; }
    }

    /// <summary>Reads one value back.</summary>
    static KdlValue? Read(string written) =>
        KdlReader.Read("x " + written + "\n").Nodes is [{ Body: null, Entries: [{ Key: null, Type: null, Disabled: false } entry] }] ? entry.Value : null;

    static string Line(string content)
    {
        // Quotes and backslashes stay readable between #" and "#. A text that begins with two quotes would open three there.
        if (content.AsSpan().IndexOfAny('"', '\\') >= 0 && !content.StartsWith("\"\"", StringComparison.Ordinal) && content != "\"" && !content.Any(NeedsEscape))
        {
            var hashes = Hashes(content, "\"", 1);
            return $"{hashes}\"{content}\"{hashes}";
        }
        var written = new StringBuilder("\"");
        foreach (var c in content) written.Append(c is '"' or '\\' ? "\\" + c : Escape(c));
        return written.Append('"').ToString();
    }

    static string Lines(string content, string space, string lineEnd)
    {
        var lines = content.Split('\n');
        var hashes = content.Contains('\\') && lines.All(line => LineOfText(line, true) != null) ? Hashes(content, "\"\"\"", 1) : "";
        var written = new StringBuilder(hashes).Append("\"\"\"").Append(lineEnd);
        foreach (var line in lines) written.Append(line.Length == 0 ? "" : space).Append(LineOfText(line, hashes.Length > 0)).Append(lineEnd);
        return written.Append(space).Append("\"\"\"").Append(hashes).ToString();
    }

    /// <summary>One line inside a text over several lines, without the space in front, or null if it cannot stand there without escapes.</summary>
    public static string? LineOfText(string line, bool raw)
    {
        // A line of nothing but space would be read as empty, so its first character is escaped.
        var onlySpace = line.Length > 0 && line.All(KdlText.IsSpace);
        if (raw) return onlySpace || line.Any(NeedsEscape) ? null : line;
        var written = new StringBuilder();
        for (var i = 0; i < line.Length; i++)
        {
            var c = line[i];
            if (c == '\\' || c == '"' && line.Contains("\"\"\"", StringComparison.Ordinal)) written.Append('\\').Append(c);
            else if (onlySpace && i == 0) written.Append(c == ' ' ? "\\s" : c == '\t' ? "\\t" : $"\\u{{{(int)c:x}}}");
            else written.Append(Escape(c));
        }
        return written.ToString();
    }

    static bool NeedsEscape(char c) => KdlText.IsLineEnd(c) || KdlText.IsForbidden(c);

    static string Escape(char c) => c switch { '\n' => "\\n", '\r' => "\\r", '\b' => "\\b", '\f' => "\\f", _ when NeedsEscape(c) => $"\\u{{{(int)c:x}}}", _ => c.ToString() };

    static string Hashes(string content, string quotes, int least)
    {
        var hashes = new string('#', least);
        while (content.Contains(quotes + hashes, StringComparison.Ordinal)) hashes += "#";
        return hashes;
    }
}
