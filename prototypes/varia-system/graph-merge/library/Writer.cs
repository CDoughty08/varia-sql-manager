using System.Text;
using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>Writes the merged file out of pieces of the three files. A line that nobody changed or moved keeps its bytes.</summary>
sealed class Writer(Dictionary<string, Decision> decided, Version origin, Version yours, Version theirs)
{
    const string File = "file";

    readonly ILookup<string, Decision> inside = decided.Values.Where(one => one is { Exists: true, Home: not null }).ToLookup(one => one.Home!);
    readonly StringBuilder text = new();
    readonly string lineEnd = yours.Text.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";

    public string Write()
    {
        var file = decided[File];
        Block(file, "");
        text.Append(file.Tail?.Raw);
        var written = text.ToString();
        // A name may need a new path because of another one that got its new path first, so this looks twice.
        for (var i = 0; i < 2; i++) written = WithNewPaths(written);
        return written;
    }

    void Block(Decision holder, string indentation)
    {
        Decision? before = null;
        foreach (var one in InOrder(holder))
        {
            if (text.Length > 0 && !KdlText.IsLineEnd(text[^1])) text.Append(lineEnd);
            // Without a blank line, a loose comment would become the note of what comes next.
            if (before is { Kind: ElementKind.Loose, Named.Node: null } && one.Blank == null) text.Append(lineEnd);
            Write(one, one.Deeper is not { } deeper ? one.Named.Indentation : deeper.Raw.StartsWith(Element.Beside) ? deeper.Raw[1..] : indentation + deeper.Raw);
            before = one;
        }
    }

    void Write(Decision one, string indentation)
    {
        text.Append(one.Blank?.Raw).Append(one.Note?.Raw.Write(indentation));
        var head = one.Kind is ElementKind.Item or ElementKind.Lane ? Head(one, indentation) : one.Head!.Raw.Write(indentation);
        if (one.Kind == ElementKind.Loose) { text.Append(head); return; }
        Element[] all = [.. new[] { one.Mine, one.Other, one.Was }.OfType<Element>()];
        if (one.Open == null && !inside[one.Key].Any()) { text.Append(head).Append(one.Behind?.Raw.Raw); return; }
        // Somebody wrote { } on one line, and now there is something in it.
        if (all.Any(element => element.Open == null && element.Node!.Body != null) && head.EndsWith('}')) head = head[..head.LastIndexOf('{')].TrimEnd();
        text.Append(head).Append((one.Open ?? all.Select(element => element.Open).FirstOrDefault(open => open != null))?.Raw ?? " {").Append(one.Behind?.Raw.Raw);
        if (!KdlText.IsLineEnd(text[^1])) text.Append(lineEnd);
        Block(one, indentation);
        text.Append(one.Tail?.Raw);
        var label = one.Attributes.GetValueOrDefault("name")?.Raw.Entries[0].Entry.Value.Text ?? one.Attributes.GetValueOrDefault("word")?.Raw.Raw ?? one.Named.Word;
        var close = one.Close?.Raw ?? all.Select(element => element.Close).FirstOrDefault(part => part != null);
        if (close != null) text.Append(Version.WithLabel(close, close.Write(indentation), label));
        else text.Append(indentation).Append('}').Append(one.Named.Item?.IsContainer == true ? " // " + label : "").Append(lineEnd);
    }

    /// <summary>The first line of a step. If only one side changed it, that is its line. Else the line of before gets what both changed.</summary>
    static string Head(Decision one, string indentation)
    {
        Part? was = one.Was?.Head, mine = one.Mine?.Head, other = one.Other?.Head;
        if (mine == null || other == null) return (mine ?? other)!.Write(indentation);
        if (mine.IsWrittenLike(other)) return Merger.Moved(was, mine, other)!.Write(indentation);
        if (mine.IsWrittenLike(was)) return other.Write(indentation);
        if (other.IsWrittenLike(was)) return mine.Write(indentation);
        if (was == null) return (string.CompareOrdinal(mine.Raw, other.Raw) <= 0 ? mine : other).Write(indentation);
        var from = one.Was!;
        var line = new StringBuilder(indentation).Append(from.Version.Text, from.At + from.Indentation.Length, from.Node!.Start - from.At - from.Indentation.Length).Append(one.Attributes["word"]!.Raw.Raw);
        var at = from.Node.NameEnd;
        var written = new HashSet<string> { "word" };
        var added = one.Attributes.Where(attribute => attribute.Value != null && !from.Attributes.ContainsKey(attribute.Key)).OrderBy(attribute => attribute.Key, StringComparer.Ordinal).Select(attribute => " " + attribute.Value!.Raw.Raw).ToList();
        foreach (var (name, part) in from.Attributes.Where(attribute => attribute.Key != "word").OrderBy(attribute => attribute.Value.Entries[0].Entry.Start))
        {
            var entry = part.Entries[0].Entry;
            if (name == "id") { line.AppendJoin("", added); added.Clear(); }
            if (one.Attributes[name] is { } picked) line.Append(from.Version.Text, at, entry.Start - at).Append(picked.Raw.Raw);
            at = entry.End;
        }
        return line.AppendJoin("", added).ToString();
    }

    // --- Order ---

    /// <summary>
    /// The order of what stands in one container. What both sides have there keeps the order of the side that changed it. What only one
    /// side has comes behind the thing that it stood behind on that side.
    /// </summary>
    List<Decision> InOrder(Decision holder)
    {
        var members = inside[holder.Key].ToDictionary(one => one.Key);
        if (members.Count == 0) return [];
        List<string> was = Here(origin), mine = Here(yours), other = Here(theirs);
        var both = mine.Intersect(other).ToHashSet();
        List<string> first = mine.Where(both.Contains).ToList(), second = other.Where(both.Contains).ToList();
        if (!first.SequenceEqual(second))
        {
            var old = was.Where(both.Contains).ToList();
            bool firstIsOld = first.Where(old.Contains).SequenceEqual(old), secondIsOld = second.Where(old.Contains).SequenceEqual(old);
            // Where it matters, MeaningCheck asks.
            if (firstIsOld == secondIsOld ? string.CompareOrdinal(string.Join('\n', first), string.Join('\n', second)) > 0 : firstIsOld) first = second;
        }
        var behind = new Dictionary<string, List<List<string>>>();
        foreach (var (version, here) in new[] { (yours, mine), (theirs, other) })
        {
            var runs = new Dictionary<string, List<string>>();
            var last = "";
            foreach (var key in version.ByKey.TryGetValue(holder.Key, out var place) ? place.Children.Select(child => child.Key) : here)
            {
                if (here.Contains(key) && !both.Contains(key)) { if (!runs.TryGetValue(last, out var run)) runs[last] = run = []; run.Add(key); }
                else if (Stands(key) is { } there && both.Contains(there)) last = there;
            }
            foreach (var (key, run) in runs) { if (!behind.TryGetValue(key, out var all)) behind[key] = all = []; all.Add(run); }
        }
        var order = new List<string>();
        foreach (var key in first.Prepend(""))
        {
            if (key.Length > 0) order.Add(key);
            foreach (var run in behind.GetValueOrDefault(key)?.OrderBy(run => members[run[0]].Kind switch { ElementKind.Statement => 0, ElementKind.Item => 1, ElementKind.Lane => 3, _ => 2 }).ThenBy(run => run[0], StringComparer.Ordinal) ?? Enumerable.Empty<List<string>>()) order.AddRange(run);
        }
        return order.Select(key => members[key]).ToList();

        // In a container that this file does not have, its steps stand in the order of the file.
        List<string> Here(Version version) => version.ByKey.TryGetValue(holder.Key, out var place) ? place.Children.Select(child => child.Key).Where(members.ContainsKey).ToList()
            : members.Keys.Where(version.ByKey.ContainsKey).OrderBy(key => version.ByKey[key].At).ToList();

        // The thing itself, or the container beside the others that it was put into.
        string? Stands(string key)
        {
            for (var at = decided[key]; at is { Exists: true, Home: not null }; at = decided[at.Home]) if (at.Home == holder.Key) return at.Key;
            return null;
        }
    }

    // --- Names ---

    /// <summary>
    /// Where a name finds something else than it did in the file that its line comes from, it gets the path that does. C#, and the name
    /// in a map, stay as they are.
    /// </summary>
    string WithNewPaths(string written)
    {
        Version merged;
        try { merged = new Version(written); } catch (Exception error) when (error is KdlException or GraphEditException) { return written; }
        var splices = new List<(int Start, int End, string Text)>();
        Look(merged.Root, decided[File]);
        foreach (var (start, end, with) in splices.OrderByDescending(splice => splice.Start)) written = written[..start] + with + written[end..];
        return written;

        void Look(Element element, Decision one)
        {
            if (one.Head != null && element.Kind == ElementKind.Statement) foreach (var (now, meant) in element.Head!.Entries.Zip(one.Head.Meant.Entries)) Compare(now, meant);
            foreach (var (name, picked) in one.Attributes) if (picked is { Meant.Entries: [var meant] } && element.Attributes.GetValueOrDefault(name) is { Entries: [var now] }) Compare(now, meant);
            foreach (var (child, decision) in element.Children.Where(child => child.Kind != ElementKind.Loose).Zip(InOrder(one).Where(child => child.Kind != ElementKind.Loose))) Look(child, decision);
        }

        void Compare(EntryPart now, EntryPart meant)
        {
            if (now.Use is not { } use || !meant.CanRewrite || meant.Meaning is not { Place: "" } meaning || now.Meant == meant.Meant) return;
            var path = "";
            for (var item = merged.Graph.Items.FirstOrDefault(item => item.Id == meaning.Id); item is { Name: not null, IsRoot: false }; item = item.Parent)
            {
                path = path.Length == 0 ? item.Name : $"{item.Name}.{path}";
                if (merged.Canonical(merged.Graph.Meaning(use, path + meaning.Rest)) == meant.Meant)
                {
                    splices.Add((now.Entry.ValueStart, now.Entry.End, KdlWriter.Write(KdlValueKind.Text, path + meaning.Rest, merged.Text[now.Entry.ValueStart] is not ('"' or '#'), "", "\n")));
                    return;
                }
                // An order wire joins neighbours, so a longer path is no way out.
                if (use.IsOrderWire) return;
            }
        }
    }
}
