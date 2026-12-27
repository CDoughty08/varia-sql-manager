using System.Text.RegularExpressions;

namespace Varia.Proofs.GraphFiles;

/// <summary>
/// Where a statement is: the item itself, or a statement inside it by its word and, if there are several, its first argument.
/// So ("s3v7r", "in", "rows") is a wire and ("s3v7r", "batch-size") a setting.
/// </summary>
public sealed record GraphAddress(string Id, string? Word = null, string? Name = null);

/// <summary>A setting of a new step: its word, the name behind it if it has one (bind low ...), and its value.</summary>
public sealed record NewSetting(string Word, string? Name, NewValue Value);

/// <summary>A new step or container. The header holds what comes between its name and its id, such as tool=sql.run.</summary>
public sealed record NewItem(string Word, string? Name, IReadOnlyList<(string Key, NewValue Value)> Header, IReadOnlyList<NewSetting> Settings);

/// <summary>
/// What a person should hear about an edit. Broken names stood for something before the edit and do not any more, such as the item
/// of a loop outside that loop. InCode is C# that seems to use a name which is now another one, or gone. Nothing changes C# here:
/// that needs the C# compiler.
/// </summary>
public sealed record GraphEditResult(string? NewId, IReadOnlyList<GraphPlace> Broken, IReadOnlyList<GraphPlace> InCode);

/// <summary>
/// Changes a graph file in place. Every edit is a list of small replacements. The text is read again after each group of them,
/// so no place is ever carried over from an older text. An edit that ends in text that cannot be read, or in a graph with a new
/// problem, is refused as a whole.
/// </summary>
public sealed partial class GraphEditor
{
    sealed record Change(string What, List<Splice[]> Groups);

    readonly Stack<Change> done = new(), undone = new();
    readonly Func<string> newId;
    byte[] saved;

    // While an edit runs, these hold the text so far and what was done to it.
    string text;
    GraphFile graph;
    Lines lines;
    List<Splice[]> groups = [];

    public GraphEditor(byte[] bytes, Func<string>? newId = null)
    {
        saved = bytes;
        text = KdlText.Decode(bytes);
        graph = new GraphFile(KdlReader.Read(text));
        lines = new Lines(graph.Document);
        this.newId = newId ?? (() => string.Concat(Random.Shared.GetItems<char>("abcdefghijklmnopqrstuvwxyz0123456789", 4).Prepend('s')));
    }

    public static GraphEditor Open(string path) => new(File.ReadAllBytes(path));

    public string Text => text;
    public byte[] Bytes => KdlText.Encode(text);
    public GraphFile Graph => graph;
    public bool CanUndo => done.Count > 0;
    public bool CanRedo => undone.Count > 0;
    public string? LastEdit => done.TryPeek(out var last) ? last.What : null;

    /// <summary>Writes the file if something changed. The old file stays whole until the new one has all its bytes.</summary>
    public bool Save(string path)
    {
        var bytes = Bytes;
        if (bytes.AsSpan().SequenceEqual(saved)) return false;
        var beside = path + ".new";
        File.WriteAllBytes(beside, bytes);
        File.Move(beside, path, overwrite: true);
        saved = bytes;
        return true;
    }

    // --- One edit, undo and redo ---

    GraphEditResult Edit(string what, Func<string?> edit, Func<(List<GraphPlace> Broken, List<GraphPlace> InCode)>? more = null)
    {
        var (oldText, oldGraph, oldLines) = (text, graph, lines);
        groups = [];
        try
        {
            CheckIds();
            var id = edit();
            if (graph.Problems.ExceptBy(oldGraph.Problems.Select(old => old.Key), problem => problem.Key).FirstOrDefault() is { } problem) throw new GraphEditException(problem.Text);
            if (text != oldText) { done.Push(new Change(what, groups)); undone.Clear(); }
            var (broken, inCode) = more?.Invoke() ?? ([], []);
            return new GraphEditResult(id, [.. Broken(oldGraph).Union(broken).OrderBy(place => place.Line)], [.. InCode(oldGraph, graph), .. inCode]);
        }
        catch (Exception error)
        {
            (text, graph, lines) = (oldText, oldGraph, oldLines);
            // A new name or value can make text that is not KDL. The caller hears of a refused edit, whatever the cause.
            if (error is KdlException wrong) throw new GraphEditException($"This would break the file. {wrong.Message}");
            throw;
        }
    }

    /// <summary>
    /// An edit finds steps by their id, and what names them by a path. A step without an id, or a name with a dot, could go or lose a
    /// wire, and nothing could say so.
    /// </summary>
    void CheckIds()
    {
        string[] kinds = [GraphFile.SameId, GraphFile.NoId, GraphFile.DotInName];
        if (graph.Problems.FirstOrDefault(problem => kinds.Any(kind => problem.Key.StartsWith(kind, StringComparison.Ordinal))) is { } wrong) throw new GraphEditException($"{wrong.Text}. Correct this in the text first");
    }

    public string? Undo() => Back(done, undone, group => group.Select((splice, i) => new Splice(splice.Start + group.Take(i).Sum(earlier => earlier.After.Length - earlier.Before.Length), splice.After, splice.Before)).ToArray(), reverse: true);

    public string? Redo() => Back(undone, done, group => group, reverse: false);

    string? Back(Stack<Change> from, Stack<Change> to, Func<Splice[], Splice[]> turn, bool reverse)
    {
        if (!from.TryPop(out var change)) return null;
        var next = text;
        foreach (var group in reverse ? Enumerable.Reverse(change.Groups) : change.Groups) next = Replaced(next, turn(group));
        text = next;
        graph = new GraphFile(KdlReader.Read(text));
        lines = new Lines(graph.Document);
        to.Push(change);
        return change.What;
    }

    /// <summary>Makes a group of replacements and reads the result. Their places all count in the text before the group.</summary>
    void Apply(IEnumerable<Splice> splices)
    {
        var group = splices.Where(splice => splice.Before != splice.After).OrderBy(splice => splice.Start).ToArray();
        if (group.Length == 0) return;
        text = Replaced(text, group);
        graph = new GraphFile(KdlReader.Read(text));
        lines = new Lines(graph.Document);
        groups.Add(group);
    }

    static string Replaced(string text, Splice[] group)
    {
        var result = new System.Text.StringBuilder(text.Length + 64);
        var at = 0;
        foreach (var (start, before, after) in group)
        {
            if (start < at || string.CompareOrdinal(text, start, before, 0, before.Length) != 0 || start + before.Length > text.Length) throw new InvalidOperationException("The text is not what this edit was made for.");
            result.Append(text, at, start - at).Append(after);
            at = start + before.Length;
        }
        return result.Append(text, at, text.Length - at).ToString();
    }

    Splice Replace(int start, int end, string with) => new(start, text[start..end], with);
    Splice Replace((int Start, int End) place, string with) => Replace(place.Start, place.End, with);
    static Splice Insert(int at, string what) => new(at, "", what);
    Splice RemoveWithComments(KdlNode node) => Replace(lines.WithCommentsAbove(node), lines.Of(node).End, "");

    /// <summary>Names that meant something before and now mean nothing, or something else: a.b still finds a when b is gone.</summary>
    List<GraphPlace> Broken(GraphFile old)
    {
        static string Key(GraphUse use) => $"{use.Owner.Key}|{use.Statement.Name}|{use.Statement.Arguments.FirstOrDefault()?.Value.Text}|{use.Entry.Value.Text}";
        // Containers side by side may have variables with the same name, so the name alone does not say which one it is.
        static string? Meant(GraphUse use) => use.Target is not { } target ? null : target.Item?.Id ?? $"{target.Name} of {target.Scope.Key}";
        // The name of a loop also finds it from outside, but only inside is there a current item.
        static string? NoItem(GraphUse use) => use.Entry.Key == "from" && use.Target?.Item is { IsLoop: true } loop && !loop.Contains(use.Owner) ? $"{use.Owner.Id ?? use.Owner.Parent?.Id}|{use.Statement.Name}|{use.Statement.Arguments.FirstOrDefault()?.Value.Text}|{loop.Id}" : null;
        var before = old.Uses.ToLookup(Key, Meant);
        var outside = old.Uses.Select(NoItem).ToHashSet();
        return graph.Uses.Where(use => NoItem(use) is { } item && !outside.Contains(item) || (before[Key(use)].FirstOrDefault() is { } was ? was != Meant(use) : use.Target == null && !before.Contains(Key(use))))
            .Select(Place).ToList();
    }

    GraphPlace Place(GraphUse use) => graph.Place(use.Entry.Start, $"{use.Statement.Name} of {use.Owner.Label}", use.Entry.Value.Text);

    /// <summary>The C# that named something by a path which is another one now, or none: after a rename, but also after a move, a wrap or a delete.</summary>
    static List<GraphPlace> InCode(GraphFile old, GraphFile now)
    {
        // A declaration has no id. After a rename the old one is simply gone.
        static string Key(GraphName name) => name.Item != null ? name.Item.Key : $"{name.Scope.Key}/{name.Name}";
        static List<string>? PathFrom(GraphName name, GraphItem owner, bool header) => Path(name, owner.Parent != null && (header || !owner.HoldsItems) ? owner.Parent : owner, item => item.Parent);
        var known = old.Names.ToLookup(name => GraphFile.CodeName(name.Name));
        var names = now.Names.DistinctBy(Key).ToDictionary(Key);
        var owners = old.Root.WithAllInside.DistinctBy(item => item.Key).ToDictionary(item => item.Key);
        bool Differs(GraphItem owner, KdlNode node, string code)
        {
            if (!owners.TryGetValue(owner.Key, out var was)) return false;
            foreach (var name in Words().Matches(code).Select(word => word.Value).Distinct().SelectMany(word => known[word]))
            {
                if (PathFrom(name, was, node == owner.Node) is not { } before) continue;
                if (names.TryGetValue(Key(name), out var same) && PathFrom(same, owner, node == owner.Node) is { } after && after.SequenceEqual(before) && !(name.Item is { IsLoop: true } loop && loop.Contains(was) && !same.Item!.Contains(owner))) continue;
                if (GraphFile.UsedIn(code, before)) return true;
            }
            return false;
        }
        return now.Code().Where(place => Differs(place.Item, place.Node, place.Entry.Value.Text))
            .Select(place => now.Place(place.Entry.Start, $"{place.Node.Name} of {place.Item.Label}", place.Entry.Value.Text)).ToList();
    }

    [GeneratedRegex(@"\w+")]
    private static partial Regex Words();

    // --- Settings, wires and notes ---

    KdlNode? Find(GraphAddress address)
    {
        var item = graph.Item(address.Id);
        if (address.Word == null) return item.Node;
        var found = item.Settings.Where(node => node.Name == address.Word && (address.Name == null || node.Arguments.FirstOrDefault()?.Value.Text == address.Name)).ToList();
        if (found.Count > 1) throw new GraphEditException($"{item.Label} has {found.Count} lines \"{address.Word}\". Say which one");
        return found.FirstOrDefault();
    }

    KdlNode Get(GraphAddress address) => Find(address) ?? throw new GraphEditException($"{graph.Item(address.Id).Label} has no line \"{string.Join(' ', new[] { address.Word, address.Name }.Where(part => part != null))}\"");

    /// <summary>Sets the value of a setting. Without the setting it is added, and with no value its line is removed.</summary>
    public GraphEditResult SetSetting(GraphAddress address, NewValue? value) => Edit($"Set {address.Word}", () =>
    {
        if (address.Word is null or "after" or "in") throw new GraphEditException("This is not a setting");
        if (Find(address) is not { } node)
        {
            if (value != null) AddStatement(address.Id, false, (indentation, lineEnd) => SettingText(new NewSetting(address.Word, address.Name, value), indentation, lineEnd));
        }
        else if (value == null) Apply([RemoveWithComments(node)]);
        else
        {
            var values = node.Entries.Where(entry => !entry.Disabled).Where(entry => entry.Key is "from" or "value" or "file" or "secret" || entry.Key == null && (address.Name == null || entry != node.Arguments.First())).ToList();
            if (values.Count > 1) throw new GraphEditException($"{address.Word} has {values.Count} values. Change it in the text");
            if (values.Count == 1) Apply([ReplaceValue(node, values[0], value)]);
            else Apply([Insert(node.End, " " + ValueText(node, value))]);
        }
        return null;
    });

    /// <summary>Sets a property such as key= in the line of a setting, a step, a parameter or a variable. No value removes it.</summary>
    public GraphEditResult SetProperty(GraphAddress address, string key, NewValue? value) => Edit($"Set {key}", () =>
    {
        if (key == "id") throw new GraphEditException("An id never changes");
        if (value?.Key != null) throw new GraphEditException("A property takes a plain value");
        var node = Get(address);
        SetProperty(node, key, value);
        return null;
    });

    void SetProperty(KdlNode node, string key, NewValue? value)
    {
        if (node.Property(key) is { } entry)
        {
            if (value != null) { Apply([ReplaceValue(node, entry, value with { Key = key })]); return; }
            var before = graph.Document.Pieces[graph.Document.PieceAt(entry.Start - 1)];
            Apply([Replace(before.Kind == KdlPieceKind.Space ? before.Start : entry.Start, entry.End, "")]);
        }
        else if (value != null)
        {
            // The id stays last, as the designer writes it.
            var last = node.Property("id") is { } id && node.Entries[^1] == id ? id : null;
            var written = $"{Word(key)}={ValueText(node, value)}";
            Apply([last != null ? Insert(last.Start, written + " ") : Insert(node.Entries.Count > 0 ? node.Entries[^1].End : node.NameEnd, " " + written)]);
        }
    }

    string LineEnd(KdlNode node) => lines.LineEndBefore(lines.Of(node).End);
    string Deeper(KdlNode node) => lines.Indentation(node) + lines.OneLevel();

    /// <summary>Writes a value for a statement. Only a text over several lines asks what stands around it.</summary>
    string ValueText(KdlNode node, NewValue value) => value.Content.Contains('\n') ? ValueText(value, Deeper(node), LineEnd(node)) : ValueText(value, "", "\n");

    static string ValueText(NewValue value, string space, string lineEnd) => value.Prefix + KdlWriter.Write(value.Kind, value.Content, value.Bare, space, lineEnd);

    /// <summary>A word of the caller, with quotes if it needs them. So nothing that is handed in can end a line or a block.</summary>
    static string Word(string word) => KdlWriter.Write(KdlValueKind.Text, word.Contains('\n') ? throw new GraphEditException("A word cannot go over several lines") : word, true, "", "\n");

    string SettingText(NewSetting setting, string indentation, string lineEnd) =>
        $"{indentation}{Word(setting.Word)}{(setting.Name == null ? "" : " " + Word(setting.Name))} {ValueText(setting.Value, indentation + lines.OneLevel(), lineEnd)}{lineEnd}";

    Splice ReplaceValue(KdlNode node, KdlEntry entry, NewValue value)
    {
        if (entry.Key != value.Key) return Replace(entry.Start, entry.End, ValueText(node, value));
        var old = text[entry.ValueStart..entry.End];
        if (old.TrimStart('#').StartsWith("\"\"\"", StringComparison.Ordinal) && value.Kind == KdlValueKind.Text && value.Content.Contains('\n') && ReplaceLines(entry, value.Content) is { } some) return some;
        // A word that had quotes keeps them.
        var bare = value.Bare && !(entry.Value.Kind == KdlValueKind.Text && old[0] is '"' or '#');
        return Replace(entry.ValueStart, entry.End, ValueText(node, value with { Key = null, Bare = bare }));
    }

    /// <summary>Changes only those lines of a text over several lines that are different, in the style that it has. Null if that cannot be done.</summary>
    Splice? ReplaceLines(KdlEntry entry, string content)
    {
        var old = text[entry.ValueStart..entry.End];
        var hashes = old[..old.IndexOf('"')];
        var starts = new List<int>();
        for (var i = entry.ValueStart; i < entry.End;) { var length = KdlText.LineEndLength(text, i); i += Math.Max(1, length); if (length > 0) starts.Add(i); }
        string[] was = entry.Value.Text.Split('\n'), now = content.Split('\n');
        // With escaped line ends, a line of the value is not a line of the file. The number can still agree by chance, so the
        // result is read back below.
        if (starts.Count != was.Length + 1) return null;
        var space = text[starts[^1]..(entry.End - 3 - hashes.Length)];
        if (!space.All(KdlText.IsSpace)) return null;
        var lineEnd = lines.LineEndBefore(starts[0]);
        int same = 0, sameEnd = 0;
        while (same < was.Length && same < now.Length && was[same] == now[same]) same++;
        while (sameEnd < was.Length - same && sameEnd < now.Length - same && was[^(sameEnd + 1)] == now[^(sameEnd + 1)]) sameEnd++;
        var written = "";
        foreach (var line in now[same..^sameEnd])
        {
            if (KdlWriter.LineOfText(line, hashes.Length > 0) is not { } one || hashes.Length > 0 && one.Contains("\"\"\"" + hashes, StringComparison.Ordinal)) return null;
            written += (one.Length == 0 ? "" : space) + one + lineEnd;
        }
        int from = starts[same], to = starts[was.Length - sameEnd];
        return KdlWriter.Means(text[entry.ValueStart..from] + written + text[to..entry.End], content) ? Replace(from, to, written) : null;
    }

    /// <summary>Adds a line inside an item: a wire behind the other wires, and a setting behind the other settings.</summary>
    void AddStatement(string id, bool wire, Func<string, string, string> write)
    {
        EnsureBody(graph.Item(id));
        var item = graph.Item(id);
        var settings = item.Settings;
        KdlNode? behind = wire ? settings.LastOrDefault(node => node.Name is "after" or "in") ?? settings.TakeWhile(node => node.Name is "title" or "doc").LastOrDefault() : settings.LastOrDefault();
        var at = behind != null ? lines.Of(behind).End : lines.BodyStart(item.Node.Body!);
        Apply([Insert(at, write(InnerIndentation(item, behind), lines.LineEndBefore(at)))]);
    }

    string InnerIndentation(GraphItem item, KdlNode? neighbour) =>
        lines.Indentation(neighbour ?? item.Node.Children.FirstOrDefault() ?? item.Node) + (neighbour == null && !item.Node.Children.Any() ? lines.OneLevel() : "");

    /// <summary>Gives an item braces on lines of their own, if it has none yet.</summary>
    void EnsureBody(GraphItem item)
    {
        var node = item.Node;
        var end = lines.Of(node).End;
        var lineEnd = lines.LineEndBefore(end);
        var close = lines.Indentation(node) + "}";
        var name = item.IsContainer ? ClosingComment(item.Label) : "";
        if (node.Body == null)
        {
            var newLine = end == text.Length && !KdlText.IsLineEnd(text[end - 1]) ? lineEnd : "";
            Apply([Insert(node.End, " {"), Insert(end, newLine + close + name + lineEnd)]);
        }
        else if (text[(node.Body.Open + 1)..node.Body.Close].All(KdlText.IsSpace))
        {
            var hasComment = !text[node.End..end].All(c => KdlText.IsSpace(c) || KdlText.IsLineEnd(c));
            Apply([Replace(node.Body.Open + 1, node.Body.Close + 1, lineEnd + close + (hasComment ? "" : name))]);
        }
    }

    /// <summary>Sets, changes or removes a note. Lines of it that stay the same are not touched.</summary>
    public GraphEditResult SetNote(GraphAddress address, string? note) => Edit("Change the note", () =>
    {
        var node = Get(address);
        int start = lines.NoteStart(node), end = lines.Of(node).Start;
        string indentation = lines.Indentation(node), lineEnd = LineEnd(node);
        var was = text[start..end].Length == 0 ? [] : LinesOf(text[start..end]);
        var now = string.IsNullOrEmpty(note) ? [] : LinesOf(note).Select(line => line.Text).ToList();
        int same = 0, sameEnd = 0;
        while (same < was.Count && same < now.Count && NoteLine(was[same].Text) == now[same]) same++;
        while (sameEnd < was.Count - same && sameEnd < now.Count - same && NoteLine(was[^(sameEnd + 1)].Text) == now[^(sameEnd + 1)]) sameEnd++;
        var from = start + was.Take(same).Sum(line => line.Length);
        Apply([Replace(from, end - was.TakeLast(sameEnd).Sum(line => line.Length), string.Concat(now[same..^sameEnd].Select(line => $"{indentation}//{(line.Length == 0 ? "" : " ")}{line}{lineEnd}")))]);
        return null;
    });

    /// <summary>The note above a statement as a person reads it, or null.</summary>
    public string? NoteOf(GraphAddress address) => NoteOf(Get(address));

    public string? NoteOf(KdlNode node)
    {
        var above = text[lines.NoteStart(node)..lines.Of(node).Start];
        return above.Length == 0 ? null : string.Join('\n', LinesOf(above).Select(line => NoteLine(line.Text)));
    }

    static string NoteLine(string line)
    {
        var content = line[(line.IndexOf("//", StringComparison.Ordinal) + 2)..];
        return content.StartsWith(' ') ? content[1..] : content;
    }

    /// <summary>The lines of a text without their ends, with the length that each has with it.</summary>
    static List<(string Text, int Length)> LinesOf(string text)
    {
        var found = new List<(string, int)>();
        for (var start = 0; start <= text.Length;)
        {
            var end = start;
            while (end < text.Length && !KdlText.IsLineEnd(text[end])) end++;
            var length = KdlText.LineEndLength(text, end);
            found.Add((text[start..end], end + length - start));
            if (length == 0 || end + length == text.Length) break;
            start = end + length;
        }
        return found;
    }

    // --- Names ---

    static void CheckName(string name)
    {
        // Dots divide a path, and a wire, a closing line and C# all need the plain word.
        if (name.Length == 0 || !char.IsLetter(name[0]) || !name.All(c => char.IsLetterOrDigit(c) || c is '-' or '_') || KdlText.IdentifierProblem(name) != null) throw new GraphEditException($"\"{name}\" cannot be a name. Use letters, digits, - and _, and begin with a letter");
    }

    /// <summary>Gives a step or container a new name, and changes every wire and value that names it, and its closing line.</summary>
    public GraphEditResult Rename(string id, string name) => Rename(id, name, plain: true);

    /// <summary>A name that was made from one in the file may hold what that one holds, such as a space.</summary>
    GraphEditResult Rename(string id, string name, bool plain)
    {
        return Edit($"Rename to {name}", () =>
        {
            var item = graph.Item(id);
            if (item.Name == null || item.IsRoot) throw new GraphEditException(item.IsRoot ? "The graph is named after its file" : $"A container \"{item.Word}\" has no name");
            if (item.Name == name) return null;
            if (plain) CheckName(name);
            var closing = item.IsContainer ? ClosingName(item.Node, InComment(item.Name), InComment(name)) : null;
            Apply(RenameUses(item.Node, name).Concat(closing is { } line ? [line] : []));
            return null;
        });
    }

    /// <summary>Gives a parameter, variable or input of a graph or container a new name everywhere.</summary>
    public GraphEditResult RenameDeclaration(GraphAddress address, string name)
    {
        return Edit($"Rename to {name}", () =>
        {
            var node = Get(address);
            if (address.Word is not ("parameter" or "var" or "input") || address.Name == null) throw new GraphEditException("This is not a parameter or variable");
            if (address.Name == name) return null;
            CheckName(name);
            Apply(RenameUses(node, name));
            return null;
        });
    }

    IEnumerable<Splice> RenameUses(KdlNode named, string name)
    {
        yield return ReplacePart(named.Arguments.First(), 0, named.Arguments.First().Value.Text.Length, name);
        foreach (var use in graph.Uses)
        {
            var place = use.Path.ToList().FindIndex(step => step.Node == named);
            if (place < 0) continue;
            yield return ReplacePart(use.Entry, use.Path.Take(place).Sum(step => step.Name.Length + 1), use.Path[place].Name.Length, name);
        }
    }

    /// <summary>Replaces a part of a text value and leaves the rest of it as it is written.</summary>
    Splice ReplacePart(KdlEntry entry, int start, int length, string with)
    {
        var value = entry.Value.Text;
        var inside = text.IndexOf(value, entry.ValueStart, entry.End - entry.ValueStart, StringComparison.Ordinal);
        var now = value[..start] + with + value[(start + length)..];
        var bare = text[entry.ValueStart] is not ('"' or '#');
        // Not if it then means something else: without quotes a space ends the value, and behind a \ a letter is an escape.
        if (inside >= 0 && KdlWriter.Means(text[entry.ValueStart..(inside + start)] + with + text[(inside + start + length)..entry.End], now)) return Replace(inside + start, inside + start + length, with);
        return Replace(entry.ValueStart, entry.End, KdlWriter.Write(KdlValueKind.Text, now, bare, "", "\n"));
    }

    /// <summary>A name between quotes may hold a line end. In the comment it would end the comment.</summary>
    static string InComment(string name) => string.Concat(name.Select(c => KdlText.IsLineEnd(c) || KdlText.IsForbidden(c) ? ' ' : c));

    static string ClosingComment(string name) => " // " + InComment(name);

    /// <summary>The name in the comment behind the closing brace. A comment that says something else is a person's, and stays.</summary>
    Splice? ClosingName(KdlNode node, string was, string now)
    {
        if (node.Body == null) return null;
        var end = lines.Of(node).End;
        for (var i = graph.Document.PieceAt(node.Body.Close) + 1; i < graph.Document.Pieces.Count && graph.Document.Pieces[i].Start < end; i++)
        {
            var piece = graph.Document.Pieces[i];
            if (piece.Kind == KdlPieceKind.LineComment)
            {
                var comment = text[(piece.Start + 2)..piece.End];
                return comment.Trim() == was ? Replace(piece.Start + 2 + comment.IndexOf(was, StringComparison.Ordinal), piece.Start + 2 + comment.IndexOf(was, StringComparison.Ordinal) + was.Length, now) : null;
            }
        }
        return Insert(node.End, $" // {now}");
    }
}
