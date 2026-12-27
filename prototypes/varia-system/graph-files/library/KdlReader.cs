using System.Globalization;
using System.Text;

namespace Varia.Proofs.GraphFiles;

public enum KdlPieceKind { ByteOrderMark, Space, LineEnd, LineComment, BlockComment, Continuation, SlashDash, Text, Number, Keyword, Equals, Open, Close, OpenType, CloseType, Semicolon }

/// <summary>One piece of the file. The pieces follow each other without a gap, so together they are the file.</summary>
public readonly record struct KdlPiece(KdlPieceKind Kind, int Start, int End);

public enum KdlValueKind { Text, Number, Boolean, Null }

/// <summary>A value as it is meant: text without quotes and escapes, a number or keyword as it is written.</summary>
public readonly record struct KdlValue(KdlValueKind Kind, string Text);

/// <summary>An argument, or a property if it has a key. ValueStart to ValueEnd is the value alone, without a type in front.</summary>
public sealed record KdlEntry(string? Key, string? Type, KdlValue Value, int Start, int ValueStart, int End, bool Disabled);

/// <summary>What stands between two braces. Open and Close are the places of the braces.</summary>
public sealed class KdlBlock
{
    public required int Open { get; init; }
    public int Close { get; set; }
    public required bool Disabled { get; init; }
    public List<KdlNode> Nodes { get; } = [];
}

public sealed class KdlNode
{
    /// <summary>Where it begins: at its /- if it is switched off, else at its type or name.</summary>
    public required int Start { get; init; }
    public required bool Disabled { get; init; }
    public string? Type { get; set; }
    public string Name { get; set; } = "";
    public int NameEnd { get; set; }
    /// <summary>The end of the last thing that belongs to it, before the space, comment or line end behind it.</summary>
    public int End { get; set; }
    /// <summary>Also those that are switched off.</summary>
    public List<KdlEntry> Entries { get; } = [];
    public KdlBlock? Body { get; set; }
    public List<KdlBlock> DisabledBodies { get; } = [];

    public IEnumerable<KdlEntry> Arguments => Entries.Where(entry => !entry.Disabled && entry.Key == null);
    public IEnumerable<KdlNode> Children => Body?.Nodes.Where(node => !node.Disabled) ?? [];
    /// <summary>The last one counts if a key is there twice.</summary>
    public KdlEntry? Property(string key) => Entries.LastOrDefault(entry => !entry.Disabled && entry.Key == key);
}

public sealed class KdlDocument
{
    public required string Text { get; init; }
    public required List<KdlPiece> Pieces { get; init; }
    public required List<KdlNode> Nodes { get; init; }

    public KdlException Error(string problem, int at)
    {
        var (line, column) = KdlText.Position(Text, at);
        return new KdlException(problem, line, column);
    }

    /// <summary>The number of the piece that holds this place.</summary>
    public int PieceAt(int at)
    {
        int low = 0, high = Pieces.Count - 1;
        while (low < high)
        {
            var middle = (low + high + 1) / 2;
            if (Pieces[middle].Start <= at) low = middle; else high = middle - 1;
        }
        return low;
    }
}

/// <summary>Reads KDL 2 and keeps the place of everything. It either reads the whole text or says where it is wrong.</summary>
public sealed class KdlReader
{
    /// <summary>Deeper nesting is refused, so that a made-up file cannot use up the stack.</summary>
    public const int DeepestBlock = 200;

    readonly string text;
    readonly List<KdlPiece> pieces = [];
    int at;

    KdlReader(string text) => this.text = text;

    public static KdlDocument Read(string text)
    {
        var reader = new KdlReader(text);
        reader.RefuseForbidden();
        if (text.Length > 0 && text[0] == '\uFEFF') { reader.at = 1; reader.Add(KdlPieceKind.ByteOrderMark, 0); }
        var nodes = new List<KdlNode>();
        reader.ReadNodes(nodes, -1, 0);
        if (nodes is [{ Disabled: true, Name: "kdl-version" } version, ..] && version.Entries is [{ Key: null } number] && number.Value.Text != "2") throw reader.Wrong($"This file says that it is KDL {number.Value.Text}. Only KDL 2 can be read", number.Start);
        return new KdlDocument { Text = text, Pieces = reader.pieces, Nodes = nodes };
    }

    KdlException Wrong(string problem, int place)
    {
        var (line, column) = KdlText.Position(text, place);
        return new KdlException(problem, line, column);
    }

    void Add(KdlPieceKind kind, int start) => pieces.Add(new KdlPiece(kind, start, at));

    char Now => at < text.Length ? text[at] : '\0';
    char Ahead(int by) => at + by < text.Length ? text[at + by] : '\0';
    bool AtEnd => at >= text.Length;
    bool At(string what) => string.CompareOrdinal(text, at, what, 0, what.Length) == 0;

    void RefuseForbidden()
    {
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) { i++; continue; }
            if (char.IsSurrogate(c)) throw Wrong("Half of a character stands here", i);
            if (KdlText.IsForbidden(c) && !(i == 0 && c == '\uFEFF')) throw Wrong($"{KdlText.Show(c)} is not allowed in a file. Between quotes, write \\u{{{(int)c:x}}}", i);
        }
    }

    // --- Nodes ---

    void ReadNodes(List<KdlNode> nodes, int open, int depth)
    {
        while (true)
        {
            SkipSpaceAndLines();
            if (AtEnd)
            {
                if (open >= 0) throw Wrong("This { is never closed", open);
                return;
            }
            if (Now == '}')
            {
                if (open < 0) throw Wrong("This } closes nothing", at);
                return;
            }
            nodes.Add(ReadNode(depth));
        }
    }

    KdlNode ReadNode(int depth)
    {
        var start = at;
        var disabled = At("/-");
        if (disabled) SkipSlashDash();
        var node = new KdlNode { Start = start, Disabled = disabled };
        node.Type = ReadType();
        if (node.Type != null) SkipSpace();
        if (AtEnd || Now is '}' or '{' or ';' or '=') throw Wrong(AtEnd ? "The text ends where a name must stand" : $"A name must stand here, not {Now}", at);
        var nameStart = at;
        var name = ReadValue();
        if (name.Kind != KdlValueKind.Text) throw Wrong("A line must begin with a name, not with a number or a keyword", nameStart);
        node.Name = name.Text;
        node.NameEnd = node.End = at;

        while (true)
        {
            var space = SkipSpace();
            if (AtEnd || KdlText.IsLineEnd(Now) || Now == '}' || At("//")) return node;
            if (Now == ';') { at++; Add(KdlPieceKind.Semicolon, at - 1); return node; }
            var entryStart = at;
            var off = At("/-");
            if (off) SkipSlashDash();
            if (Now == '{' && !AtEnd)
            {
                if (node.Body != null && !off) throw Wrong("This already has a block between { and }", at);
                var block = ReadBlock(off, depth);
                if (off) node.DisabledBodies.Add(block); else node.Body = block;
            }
            else
            {
                if (node.Body != null || node.DisabledBodies.Count > 0) throw Wrong("After a } the next statement needs a line of its own", at);
                if (!space && !off) throw Wrong("A space is missing here", at);
                node.Entries.Add(ReadEntry(entryStart, off));
            }
            node.End = at;
        }
    }

    KdlBlock ReadBlock(bool disabled, int depth)
    {
        if (depth >= DeepestBlock) throw Wrong($"Blocks can be at most {DeepestBlock} deep", at);
        var block = new KdlBlock { Open = at, Disabled = disabled };
        at++;
        Add(KdlPieceKind.Open, block.Open);
        ReadNodes(block.Nodes, block.Open, depth + 1);
        block.Close = at++;
        Add(KdlPieceKind.Close, block.Close);
        return block;
    }

    KdlEntry ReadEntry(int start, bool disabled)
    {
        var type = ReadType();
        if (type != null) SkipSpace();
        var valueStart = at;
        var value = ReadValue();
        if (type != null || value.Kind != KdlValueKind.Text) return new KdlEntry(null, type, value, start, valueStart, at, disabled);
        // Space is allowed before the =. Without a = it belongs to what comes next, so it is given back.
        int end = at, count = pieces.Count;
        SkipSpace();
        if (Now != '=')
        {
            at = end;
            pieces.RemoveRange(count, pieces.Count - count);
            return new KdlEntry(null, null, value, start, valueStart, at, disabled);
        }
        at++;
        Add(KdlPieceKind.Equals, at - 1);
        SkipSpace();
        type = ReadType();
        if (type != null) SkipSpace();
        valueStart = at;
        return new KdlEntry(value.Text, type, ReadValue(), start, valueStart, at, disabled);
    }

    string? ReadType()
    {
        if (Now != '(') return null;
        var open = at++;
        Add(KdlPieceKind.OpenType, open);
        SkipSpace();
        var place = at;
        var type = ReadValue();
        if (type.Kind != KdlValueKind.Text) throw Wrong("A type must be a name", place);
        SkipSpace();
        if (Now != ')') throw Wrong("This ( is never closed", open);
        at++;
        Add(KdlPieceKind.CloseType, at - 1);
        return type.Text;
    }

    // --- Space, line ends and comments ---

    void SkipSpaceAndLines()
    {
        while (true)
        {
            SkipSpace();
            if (AtEnd) return;
            var length = KdlText.LineEndLength(text, at);
            if (length > 0) { at += length; Add(KdlPieceKind.LineEnd, at - length); }
            else if (At("//")) SkipLineComment();
            else return;
        }
    }

    /// <summary>Skips what may stand inside a statement: spaces, /* */ comments, and a \ with the line end behind it.</summary>
    bool SkipSpace()
    {
        var before = at;
        while (!AtEnd)
        {
            var start = at;
            if (KdlText.IsSpace(Now))
            {
                while (!AtEnd && KdlText.IsSpace(Now)) at++;
                Add(KdlPieceKind.Space, start);
            }
            else if (At("/*")) SkipBlockComment();
            else if (Now == '\\')
            {
                at++;
                Add(KdlPieceKind.Continuation, start);
                while (!AtEnd && (KdlText.IsSpace(Now) || At("/*")))
                {
                    var space = at;
                    if (At("/*")) { SkipBlockComment(); continue; }
                    while (!AtEnd && KdlText.IsSpace(Now)) at++;
                    Add(KdlPieceKind.Space, space);
                }
                if (At("//")) SkipLineComment();
                var length = KdlText.LineEndLength(text, at);
                if (length == 0 && !AtEnd) throw Wrong("After a \\ that continues a line, the line must end", at);
                if (length > 0) { at += length; Add(KdlPieceKind.LineEnd, at - length); }
            }
            else break;
        }
        return at > before;
    }

    void SkipLineComment()
    {
        var start = at;
        while (!AtEnd && !KdlText.IsLineEnd(Now)) at++;
        Add(KdlPieceKind.LineComment, start);
    }

    void SkipBlockComment()
    {
        int start = at, open = 0;
        do
        {
            if (AtEnd) throw Wrong("This /* is never closed", start);
            if (At("/*")) { open++; at += 2; }
            else if (At("*/")) { open--; at += 2; }
            else at++;
        }
        while (open > 0);
        Add(KdlPieceKind.BlockComment, start);
    }

    void SkipSlashDash()
    {
        var start = at;
        at += 2;
        Add(KdlPieceKind.SlashDash, start);
        SkipSpaceAndLines();
        if (AtEnd || Now == '}' || At("/-")) throw Wrong("This /- has nothing behind it to switch off", start);
    }

    // --- Values ---

    KdlValue ReadValue()
    {
        if (AtEnd || KdlText.IsLineEnd(Now)) throw Wrong("A value is missing here", at);
        var start = at;
        if (Now == '"') return Finish(KdlPieceKind.Text, KdlValueKind.Text, At("\"\"\"") ? ReadLines(0) : ReadQuoted());
        if (Now == '#') return ReadHash();
        if (!KdlText.IsIdentifierPart(Now)) throw Wrong($"{KdlText.Show(Now)} cannot stand here", at);
        while (!AtEnd && KdlText.IsIdentifierPart(Now)) at++;
        var word = text.AsSpan(start, at - start);
        if (char.IsAsciiDigit(word[0]) || word.Length > 1 && word[0] is '+' or '-' && word.Length > 1 && char.IsAsciiDigit(word[1]))
        {
            if (!IsNumber(word)) throw Wrong($"\"{word}\" looks like a number but is none", start);
            return Finish(KdlPieceKind.Number, KdlValueKind.Number, word.ToString());
        }
        if (KdlText.IdentifierProblem(word) is { } problem) throw Wrong(problem, start);
        return Finish(KdlPieceKind.Text, KdlValueKind.Text, word.ToString());

        KdlValue Finish(KdlPieceKind piece, KdlValueKind kind, string value) { Add(piece, start); return new KdlValue(kind, value); }
    }

    static bool IsNumber(ReadOnlySpan<char> word)
    {
        if (word[0] is '+' or '-') word = word[1..];
        if (word.Length > 2 && word[0] == '0' && word[1] is 'x' or 'o' or 'b' && word.Length > 2)
        {
            var radix = word[1];
            if (word[2] == '_') return false;
            foreach (var c in word[2..]) if (c != '_' && !(radix == 'x' ? char.IsAsciiHexDigit(c) : c >= '0' && c <= (radix == 'o' ? '7' : '1'))) return false;
            return true;
        }
        var i = 0;
        if (!Digits(word)) return false;
        if (i < word.Length && word[i] == '.') { i++; if (!Digits(word)) return false; }
        if (i < word.Length && word[i] is 'e' or 'E')
        {
            i++;
            if (i < word.Length && word[i] is '+' or '-') i++;
            if (!Digits(word)) return false;
        }
        return i == word.Length;

        bool Digits(ReadOnlySpan<char> all)
        {
            if (i >= all.Length || !char.IsAsciiDigit(all[i])) return false;
            while (i < all.Length && (char.IsAsciiDigit(all[i]) || all[i] == '_')) i++;
            return true;
        }
    }

    KdlValue ReadHash()
    {
        int start = at, hashes = 0;
        while (Now == '#') { at++; hashes++; }
        if (Now == '"')
        {
            var value = At("\"\"\"") ? ReadLines(hashes) : ReadRaw(hashes);
            Add(KdlPieceKind.Text, start);
            return new KdlValue(KdlValueKind.Text, value);
        }
        while (!AtEnd && KdlText.IsIdentifierPart(Now)) at++;
        var word = text[start..at];
        KdlValueKind? kind = word switch { "#true" or "#false" => KdlValueKind.Boolean, "#null" => KdlValueKind.Null, "#inf" or "#-inf" or "#nan" => KdlValueKind.Number, _ => null };
        if (kind == null) throw Wrong($"\"{word}\" is not a value. After a # comes true, false, null, inf, -inf, nan or a text between quotes", start);
        Add(kind == KdlValueKind.Number ? KdlPieceKind.Number : KdlPieceKind.Keyword, start);
        return new KdlValue(kind.Value, word);
    }

    string ReadRaw(int hashes)
    {
        int quote = at++, start = at;
        var close = "\"" + new string('#', hashes);
        while (!At(close))
        {
            if (AtEnd) throw Wrong("This text is never closed", quote);
            if (KdlText.IsLineEnd(Now)) throw Wrong("A text over several lines needs three quotes at its start and end", quote);
            at++;
        }
        var value = text[start..at];
        at += close.Length;
        return value;
    }

    string ReadQuoted()
    {
        var quote = at++;
        var value = new StringBuilder();
        while (true)
        {
            if (AtEnd) throw Wrong("This text is never closed", quote);
            if (Now == '"') { at++; return value.ToString(); }
            if (KdlText.IsLineEnd(Now)) throw Wrong("A text over several lines needs three quotes at its start and end", quote);
            if (Now != '\\') { value.Append(text[at++]); continue; }
            if (!SkipEscapedSpace()) AppendEscape(value);
        }
    }

    /// <summary>A \ with space or line ends behind it stands for nothing.</summary>
    bool SkipEscapedSpace()
    {
        var next = Ahead(1);
        if (at + 1 >= text.Length || !KdlText.IsSpace(next) && !KdlText.IsLineEnd(next)) return false;
        at++;
        while (!AtEnd && (KdlText.IsSpace(Now) || KdlText.IsLineEnd(Now))) at++;
        return true;
    }

    void AppendEscape(StringBuilder value)
    {
        var start = at++;
        var c = Now;
        if (!AtEnd) at++;
        switch (c)
        {
            case 'n': value.Append('\n'); return;
            case 'r': value.Append('\r'); return;
            case 't': value.Append('\t'); return;
            case 'b': value.Append('\b'); return;
            case 'f': value.Append('\f'); return;
            case 's': value.Append(' '); return;
            case '\\' or '"': value.Append(c); return;
            case 'u' when Now == '{':
                var close = text.IndexOf('}', at);
                var digits = close < 0 ? "" : text[(at + 1)..close];
                if (digits.Length is < 1 or > 6 || !digits.All(char.IsAsciiHexDigit) || !Rune.TryCreate(int.Parse(digits, NumberStyles.HexNumber, CultureInfo.InvariantCulture), out var rune)) break;
                value.Append(rune);
                at = close + 1;
                return;
        }
        throw Wrong("This is not an escape that KDL knows. For a \\ itself write \\\\, or put the text between #\" and \"#", start);
    }

    /// <summary>
    /// A text over several lines. The space before the closing quotes is taken off every line. Escaped space goes first and the
    /// other escapes last, as KDL 2 says.
    /// </summary>
    string ReadLines(int hashes)
    {
        var quote = at;
        at += 3;
        var first = KdlText.LineEndLength(text, at);
        if (first == 0) throw Wrong(AtEnd ? "This text is never closed" : "After three quotes the text must begin on the next line", AtEnd ? quote : at);
        at += first;
        var close = "\"\"\"" + new string('#', hashes);
        var lines = new List<(int Start, string Text)>();
        int lineStart = at;
        var line = new StringBuilder();
        // Where each escape stands. A line of the value may be joined from several lines of the file.
        var escapes = new Queue<int>();
        while (!At(close))
        {
            if (AtEnd) throw Wrong("This text is never closed", quote);
            var length = KdlText.LineEndLength(text, at);
            if (length > 0)
            {
                lines.Add((lineStart, line.ToString()));
                line.Clear();
                at += length;
                lineStart = at;
            }
            else if (Now != '\\' || hashes > 0) line.Append(text[at++]);
            else if (!SkipEscapedSpace())
            {
                // Kept as written until the space in front is off. The character behind it may be a quote, which closes nothing.
                escapes.Enqueue(at);
                line.Append(text[at++]);
                if (!AtEnd && !KdlText.IsLineEnd(Now)) line.Append(text[at++]);
            }
        }
        var closing = at;
        at += close.Length;
        var after = at;
        var before = line.ToString();
        if (!before.All(KdlText.IsSpace)) throw Wrong("The closing quotes of a text over several lines need a line of their own", closing);
        var value = new StringBuilder();
        for (var i = 0; i < lines.Count; i++)
        {
            if (i > 0) value.Append('\n');
            var (start, content) = lines[i];
            if (content.All(KdlText.IsSpace)) continue;
            if (!content.StartsWith(before, StringComparison.Ordinal)) throw Wrong("This line must begin with the same space as the line of the closing quotes", start);
            if (hashes > 0) value.Append(content, before.Length, content.Length - before.Length);
            else AppendUnescaped(value, content[before.Length..], escapes);
        }
        at = after;
        return value.ToString();
    }

    void AppendUnescaped(StringBuilder value, string content, Queue<int> places)
    {
        if (!content.Contains('\\')) { value.Append(content); return; }
        // The escapes are read from a text of their own, in the order in which they stand in the file.
        var inner = new KdlReader(content);
        while (!inner.AtEnd)
        {
            if (inner.Now != '\\') { value.Append(content[inner.at++]); continue; }
            var place = places.Dequeue();
            try { inner.AppendEscape(value); } catch (KdlException error) { throw Wrong(error.Problem, place); }
        }
    }
}
