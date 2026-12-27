namespace Varia.Proofs.GraphFiles;

/// <summary>One replacement of text. Before is what stood there, so that it can be checked and taken back.</summary>
public readonly record struct Splice(int Start, string Before, string After);

/// <summary>
/// Finds the whole lines that belong to a statement, and moves lines to another indentation. Everything here only reads the
/// document and hands back places and text.
/// </summary>
public sealed class Lines(KdlDocument document)
{
    readonly string text = document.Text;

    /// <summary>
    /// From the start of the first line to behind the line end of the last one, without the comments above. A statement that
    /// shares a line with another one is refused, because the lines are then not its own.
    /// </summary>
    public (int Start, int End) Of(KdlNode node) => (StartOf(node.Start), EndOf(node.End, node.Start));

    int StartOf(int place)
    {
        var start = place;
        for (var i = document.PieceAt(place) - 1; i >= 0; i--)
        {
            var piece = document.Pieces[i];
            // A comment that began on an earlier line belongs here too, or it would be cut in half.
            if (piece.Kind is KdlPieceKind.Space or KdlPieceKind.BlockComment) start = piece.Start;
            else if (piece.Kind is KdlPieceKind.LineEnd or KdlPieceKind.ByteOrderMark) break;
            else throw Shared(place);
        }
        return start;
    }

    int EndOf(int place, int statement)
    {
        for (var i = place < text.Length ? document.PieceAt(place) : document.Pieces.Count; i < document.Pieces.Count; i++)
        {
            var piece = document.Pieces[i];
            if (piece.Kind == KdlPieceKind.LineEnd) return piece.End;
            // A \ carries the statement on to the next line, also when nothing follows there.
            if (piece.Kind == KdlPieceKind.Continuation) while (i + 1 < document.Pieces.Count && document.Pieces[i].Kind != KdlPieceKind.LineEnd) i++;
            else if (piece.Kind is not (KdlPieceKind.Space or KdlPieceKind.BlockComment or KdlPieceKind.LineComment or KdlPieceKind.Semicolon)) throw Shared(statement);
        }
        return text.Length;
    }

    GraphEditException Shared(int place) => new($"{document.Error("This statement shares its line with another one. Give it a line of its own first", place).Message}");

    /// <summary>Behind the line that ends with the opening brace.</summary>
    public int BodyStart(KdlBlock body) => EndOf(body.Open + 1, body.Open);

    /// <summary>The start of the line with the closing brace.</summary>
    public int CloseStart(KdlBlock body) => StartOf(body.Close);

    /// <summary>The place in front of the comments that stand directly above a statement, with no blank line in between.</summary>
    public int WithCommentsAbove(KdlNode node) => Above(node, onlyNote: false);

    /// <summary>The place in front of the note: the // lines directly above. Other comments are no note.</summary>
    public int NoteStart(KdlNode node) => Above(node, onlyNote: true);

    int Above(KdlNode node, bool onlyNote)
    {
        var start = Of(node).Start;
        while (true)
        {
            // Backwards over one line at a time: its line end, then nothing but space and comments.
            var i = start == 0 ? -1 : document.PieceAt(start - 1);
            if (i < 0 || document.Pieces[i].Kind != KdlPieceKind.LineEnd) return start;
            int line = document.Pieces[i].Start, comments = 0;
            var stop = false;
            for (i--; i >= 0 && !stop; i--)
            {
                var piece = document.Pieces[i];
                if (piece.Kind is KdlPieceKind.LineEnd or KdlPieceKind.ByteOrderMark) break;
                if (piece.Kind == KdlPieceKind.LineComment || piece.Kind == KdlPieceKind.BlockComment && !onlyNote) { comments++; line = piece.Start; }
                else if (piece.Kind == KdlPieceKind.Space) line = piece.Start;
                else stop = true;
            }
            if (stop || comments == 0) return start;
            start = line;
        }
    }

    public string LineEndBefore(int place)
    {
        if (place > 0 && document.Pieces[document.PieceAt(place - 1)] is { Kind: KdlPieceKind.LineEnd } before && text[before.Start..before.End] is "\n" or "\r\n" or "\r") return text[before.Start..before.End];
        var any = document.Pieces.FirstOrDefault(piece => piece.Kind == KdlPieceKind.LineEnd && text[piece.Start] is '\n' or '\r');
        return any.End > 0 ? text[any.Start..any.End] : "\n";
    }

    /// <summary>The space in front of the first line of a statement.</summary>
    public string Indentation(KdlNode node) => SpaceAt(Of(node).Start);

    string SpaceAt(int start)
    {
        var end = start;
        while (end < text.Length && KdlText.IsSpace(text[end])) end++;
        return text[start..end];
    }

    /// <summary>What one more level adds: taken from the first statement that stands deeper than its container, or two spaces.</summary>
    public string OneLevel()
    {
        return Find(document.Nodes) ?? "  ";

        string? Find(List<KdlNode> nodes)
        {
            foreach (var node in nodes)
                foreach (var child in node.Children)
                {
                    try
                    {
                        string outer = Indentation(node), inner = Indentation(child);
                        if (inner.Length > outer.Length && inner.StartsWith(outer, StringComparison.Ordinal)) return inner[outer.Length..];
                    }
                    catch (GraphEditException) { }
                    if (Find([child]) is { } found) return found;
                }
            return null;
        }
    }

    /// <summary>
    /// The lines between two places with their indentation changed from one to another, and nothing else. All lines of a text
    /// over several lines move by the same amount or not at all, so its value stays the same. Lines of only space stay.
    /// </summary>
    public string Moved(int start, int end, string from, string to)
    {
        if (from == to) return text[start..end];
        var added = to.StartsWith(from, StringComparison.Ordinal) ? to[from.Length..] : null;
        var moved = new System.Text.StringBuilder();
        for (var line = start; line < end;)
        {
            var next = line;
            while (next < end && !KdlText.IsLineEnd(text[next])) next++;
            var content = next;
            next += KdlText.LineEndLength(text, next);
            var space = SpaceAt(line);
            if (line + space.Length >= content) moved.Append(text, line, next - line);
            else
            {
                var piece = document.Pieces[document.PieceAt(line)];
                var insideLines = piece.Kind == KdlPieceKind.Text && piece.Start < line && string.CompareOrdinal(text, text.IndexOf('"', piece.Start), "\"\"\"", 0, 3) == 0;
                // The last line says how much space every line of the text has at least.
                var least = insideLines ? SpaceAt(ClosingLine(piece)) : space;
                if (least.StartsWith(from, StringComparison.Ordinal) && space.StartsWith(from, StringComparison.Ordinal)) moved.Append(to).Append(text, line + from.Length, next - line - from.Length);
                else if (!least.StartsWith(from, StringComparison.Ordinal) && added != null) moved.Append(added).Append(text, line, next - line);
                else moved.Append(text, line, next - line);
            }
            line = next;
        }
        return moved.ToString();
    }

    /// <summary>
    /// The start of the last line of a text over several lines, as KDL counts it. A \ in front of a line end joins two lines of
    /// the file, so the last line can begin above the one with the closing quotes.
    /// </summary>
    int ClosingLine(KdlPiece piece)
    {
        var place = text.LastIndexOf('"', piece.End - 1) - 2;
        while (text[piece.Start] != '#')
        {
            var before = place;
            while (KdlText.IsSpace(text[before - 1]) || KdlText.IsLineEnd(text[before - 1])) before--;
            var slashes = 0;
            while (text[before - 1 - slashes] == '\\') slashes++;
            // Two of them are one \ in the text, and the line ends there as usual.
            if (slashes % 2 == 0) break;
            place = before - 1;
        }
        return LineStart(place);
    }

    int LineStart(int place)
    {
        while (place > 0 && !KdlText.IsLineEnd(text[place - 1])) place--;
        return place == 0 && text.Length > 0 && text[0] == '\uFEFF' ? 1 : place;
    }
}
