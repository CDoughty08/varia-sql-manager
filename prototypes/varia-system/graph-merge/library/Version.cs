using System.Globalization;
using System.Text.RegularExpressions;
using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>One of the files as a tree of elements. It takes the text apart without leaving anything out, so the elements together are the file.</summary>
public sealed partial class Version
{
    const string Label = "\0label";
    /// <summary>What a step runs. Its settings mean something only together with these.</summary>
    public static readonly string[] KindAttributes = ["word", "tool", "call", "ref"];

    readonly Lines lines;
    readonly Dictionary<KdlEntry, List<GraphReading>> readings = new(ReferenceEqualityComparer.Instance);
    readonly Dictionary<KdlNode, GraphItem> itemOf = [];
    readonly bool hasTwins;

    public string Text { get; }
    public GraphFile Graph { get; }
    public Element Root { get; }
    public Dictionary<string, Element> ByKey { get; private set; } = [];

    public Version(string text)
    {
        Text = text;
        Graph = new GraphFile(KdlReader.Read(text));
        lines = new Lines(Graph.Document);
        foreach (var reading in Graph.Readings())
        {
            if (!readings.TryGetValue(reading.Entry, out var all)) readings[reading.Entry] = all = [];
            all.Add(reading);
        }
        foreach (var item in Graph.Root.WithAllInside) itemOf[item.Node] = item;
        hasTwins = itemOf.Values.Where(item => item.HoldsItems).Any(scope => scope.Items.Select(item => item.Name).Concat(scope.Settings.Where(IsDeclaration).Select(node => node.Arguments.FirstOrDefault()?.Value.Text)).OfType<string>().GroupBy(GraphFile.CodeName).Any(group => group.Count() > 1));
        Root = new Element { Version = this, Kind = ElementKind.File, Parent = null, Key = "file" };
        Fill(Root, Graph.Document.Nodes, 0, text.Length);
    }

    // --- Taking the text apart ---

    void Fill(Element into, List<KdlNode> nodes, int start, int end)
    {
        var at = start;
        foreach (var node in nodes)
        {
            int above = lines.WithCommentsAbove(node), after = lines.Of(node).End;
            var blank = Loose(into, at, above);
            into.Children.Add(node.Disabled ? LooseElement(into, node, above, after, blank) : Read(into, node, above, blank));
            at = after;
        }
        into.Tail = Loose(into, at, end);
    }

    /// <summary>The comments that belong to no statement become elements. Returns the blank lines behind the last one.</summary>
    Part? Loose(Element into, int start, int end)
    {
        int blank = start, comment = -1, line = start;
        var hasComment = false;
        for (var i = start < end ? Graph.Document.PieceAt(start) : Graph.Document.Pieces.Count; i < Graph.Document.Pieces.Count && Graph.Document.Pieces[i].Start < end; i++)
        {
            var piece = Graph.Document.Pieces[i];
            if (piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment) hasComment = true;
            if (piece.Kind == KdlPieceKind.LineEnd || piece.End >= end) Line(Math.Min(piece.End, end));
        }
        if (comment >= 0) End(end);
        return Plain(blank, end);

        void Line(int next)
        {
            if (hasComment && comment < 0) comment = line;
            else if (!hasComment && comment >= 0) End(line);
            (hasComment, line) = (false, next);
        }
        void End(int stop)
        {
            into.Children.Add(LooseElement(into, null, comment, stop, Plain(blank, comment)));
            (blank, comment) = (stop, -1);
        }
    }

    Element LooseElement(Element parent, KdlNode? node, int start, int end, Part? blank)
    {
        var indentation = SpaceAt(start);
        return new Element { Version = this, Kind = ElementKind.Loose, Parent = parent, Node = node, At = start, Indentation = indentation, Blank = blank, Head = Piece(start, end, indentation, Trimmed(start, end)) };
    }

    Element Read(Element parent, KdlNode node, int above, Part? blank)
    {
        var item = itemOf.GetValueOrDefault(node);
        if (node.DisabledBodies is [var switchedOff, ..]) throw Graph.Document.Error("A block that is switched off with /- cannot be merged. Take it out first", switchedOff.Open);
        var (start, end) = lines.Of(node);
        var indentation = SpaceAt(start);
        var element = new Element
        {
            Version = this, Kind = item == null ? ElementKind.Statement : item.IsLane ? ElementKind.Lane : ElementKind.Item, Parent = parent, Node = node, Item = item, At = start,
            Indentation = indentation, Blank = blank, Note = above < start ? Piece(above, start, indentation, Trimmed(above, start)) : null
        };
        var body = node.Body;
        var isEmpty = body != null && Text[(body.Open + 1)..body.Close].All(KdlText.IsSpace);
        var own = body == null || isEmpty ? null : OwnLines(body);
        if (own == null && item != null && !isEmpty && body != null) throw Graph.Document.Error($"The block of {item.Label} shares a line with what is in it. Give each statement a line of its own first", body.Open);
        if (own is var (inside, close))
        {
            var core = LastBefore(node, body!);
            element.Head = Piece(start, core, indentation, "", Entries(node, false));
            element.Open = Plain(core, body!.Open + 1);
            element.Behind = Comment(body.Open + 1, inside);
            Fill(element, body.Nodes, inside, close);
            element.Close = Piece(close, end, indentation, CommentText(body.Close + 1, end, item));
        }
        else
        {
            element.Head = Piece(start, node.End, indentation, "", Entries(node, true));
            element.Behind = Comment(node.End, end);
        }
        if (item != null)
        {
            int arguments = 0, off = 0;
            foreach (var entry in element.Head!.Entries.Skip(1)) element.Attributes[entry.Entry.Disabled ? $"/- {++off}" : entry.Entry.Key ?? (arguments++ == 0 && item.Name != null ? "name" : $"value {arguments}")] = new(Text[entry.Entry.Start..entry.Entry.End], entry.Content, this, entry.Entry.Start, entry.Entry.End, "", [entry]);
            element.Attributes["word"] = Part.Of(node.Name);
        }
        return element;
    }

    /// <summary>Where the lines inside a block begin and end, or null if the block shares a line with what is in it.</summary>
    (int Start, int End)? OwnLines(KdlBlock body)
    {
        try { return (lines.BodyStart(body), lines.CloseStart(body)); } catch (GraphEditException) { return null; }
    }

    static int LastBefore(KdlNode node, KdlBlock body) => node.Entries.Where(entry => entry.End <= body.Open).Select(entry => entry.End).Append(node.NameEnd).Max();

    Part Piece(int start, int end, string indentation, string content, IReadOnlyList<EntryPart>? entries = null) =>
        new(Shifted(start, end, indentation, ""), entries == null ? content : string.Join('\n', entries.Select(entry => entry.Content)), this, start, end, indentation, entries ?? []) { Outside = Outside(start, end, indentation) };

    /// <summary>The lines that begin with less space than the first line of their element. Raw keeps them as they are, so it does not say so.</summary>
    string Outside(int start, int end, string indentation)
    {
        var outside = "";
        for (int at = start, line = 0; indentation.Length > 0 && at < end; line++)
        {
            var isStart = at == 0 || KdlText.IsLineEnd(Text[at - 1]);
            if (isStart && string.CompareOrdinal(Text, at, indentation, 0, indentation.Length) != 0) outside += $" {line}";
            while (at < end && !KdlText.IsLineEnd(Text[at])) at++;
            at += at < end ? KdlText.LineEndLength(Text, at) : 0;
        }
        return outside;
    }

    /// <summary>Blank lines, and what stands between a statement and its brace. They mean nothing, so nobody is ever asked about them.</summary>
    Part? Plain(int start, int end) => start >= end ? null : new(Text[start..end], "", this, start, end, "", []);

    Part Comment(int start, int end) => new(Text[start..end], CommentText(start, end, null), this, start, end, "", []);

    string CommentText(int start, int end, GraphItem? closes)
    {
        var said = string.Join(' ', Graph.Document.Pieces.Where(piece => piece.Start >= start && piece.End <= end && piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment).Select(piece => Text[piece.Start..piece.End].Trim()));
        return closes != null && said.StartsWith("//", StringComparison.Ordinal) && said[2..].Trim() == InComment(closes.Label) ? Label : said;
    }

    static string InComment(string name) => string.Concat(name.Select(c => KdlText.IsLineEnd(c) || KdlText.IsForbidden(c) ? ' ' : c));

    /// <summary>The closing line with the name that the container has in the merged file.</summary>
    public static string WithLabel(Part close, string written, string label)
    {
        if (close.Content != Label) return written;
        var at = written.LastIndexOf("//", StringComparison.Ordinal);
        var lineEnd = written.Length;
        while (lineEnd > 0 && KdlText.IsLineEnd(written[lineEnd - 1])) lineEnd--;
        var space = written[(at + 2)..lineEnd];
        var said = space.Trim();
        return said == InComment(label) ? written : written[..(at + 2)] + space.Replace(said.Length == 0 ? "\0" : said, InComment(label)) + written[lineEnd..];
    }

    /// <summary>Whether the closing line says what it should. A comment that is the name of the container by now still says the same.</summary>
    public static bool IsSameClose(Part meant, Part? now) => meant.Content == now?.Content || now?.Content == Label && meant.Content.Length > 0 && now.Raw.Contains(meant.Content, StringComparison.Ordinal);

    string Trimmed(int start, int end) => string.Join('\n', Text[start..end].Split(["\r\n", "\n", "\r"], StringSplitOptions.None).Select(line => line.Trim())).Trim('\n');

    string SpaceAt(int start)
    {
        var end = start;
        while (end < Text.Length && KdlText.IsSpace(Text[end])) end++;
        return Text[start..end];
    }

    /// <summary>A piece of the text in another indentation. It may begin or end in the middle of a line, which stays there as it is.</summary>
    public string Shifted(int start, int end, string from, string to)
    {
        if (from == to || start == end) return Text[start..end];
        var first = start;
        if (start > 0 && !KdlText.IsLineEnd(Text[start - 1]))
        {
            while (first < end && !KdlText.IsLineEnd(Text[first])) first++;
            first = Math.Min(end, first + KdlText.LineEndLength(Text, first));
            if (first == end) return Text[start..end];
        }
        var last = end;
        if (!KdlText.IsLineEnd(Text[end - 1])) while (last < Text.Length && !KdlText.IsLineEnd(Text[last])) last++;
        var moved = lines.Moved(first, last, from, to);
        // Moved takes the line end along with a line that it was given up to.
        if (last < Text.Length && !KdlText.IsLineEnd(Text[last - 1]) && moved.Length > 0 && KdlText.IsLineEnd(moved[^1])) moved = moved[..^KdlText.LineEndLength(Text, last)];
        return Text[start..first] + moved[..(moved.Length - (last - end))];
    }

    /// <summary>All comments, each part of a line by itself, without those behind closing braces, which are compared with their container.</summary>
    public IEnumerable<string> Comments
    {
        get
        {
            var labels = Root.All.Where(element => element.Close != null).Select(element => (element.Close!.Start, element.Close.End)).ToList();
            return Graph.Document.Pieces.Where(piece => piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment && !labels.Exists(label => label.Start <= piece.Start && piece.End <= label.End)).Select(piece => string.Join(' ', Text[piece.Start..piece.End].Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)));
        }
    }

    // --- What the values mean ---

    IReadOnlyList<EntryPart> Entries(KdlNode node, bool deep)
    {
        var found = new List<EntryPart>();
        Add(node, "");
        return found;

        void Add(KdlNode one, string at)
        {
            found.Add(new EntryPart(new KdlEntry("\0word", one.Type, new KdlValue(KdlValueKind.Text, one.Name), one.Start, one.Start, one.NameEnd, true), null, null, "", false, $"{at}{one.Type} {one.Name}", []));
            foreach (var entry in one.Entries) found.Add(Meant(entry));
            if (deep) foreach (var child in one.Children) Add(child, at + ">");
        }
    }

    EntryPart Meant(KdlEntry entry)
    {
        if (entry.Disabled) return new(entry, null, null, "", false, Text[entry.Start..entry.End], []);
        var shape = $"{entry.Key}={entry.Type} {entry.Value.Kind} ";
        var names = readings.GetValueOrDefault(entry) ?? [];
        if (names is [{ Use: { MayBeColumn: false } use } one])
        {
            var meant = Means(one);
            return new(entry, use, one.Meaning, meant, true, shape + (meant.Length == 0 ? "?" + entry.Value.Text : meant), names);
        }
        return new(entry, null, null, "", false, $"{shape}{entry.Value.Text}{(names.Count == 0 ? "" : " means " + string.Join(", ", names.Select(Means)))}", names);
    }

    /// <summary>What a name means, also where the reader of S0-05 sees only one of two things.</summary>
    public string Means(GraphReading name) => Canonical(name.Meaning) + (OutputOf(name.Meaning) == null ? "" : " by its output") + (name.Use == null ? AlsoMeant(name, name.Entry.Value.Text) : StepBehind(name.Meaning));

    /// <summary>The output line of the step that split.large stands for, if it has one. Else that is only a field, which the merge knows nothing about.</summary>
    string? OutputOf(GraphMeaning? meaning)
    {
        if (meaning is not { Place: "", IsItem: false, Rest.Length: > 0 }) return null;
        var name = meaning.Rest[1..].Split('.')[0];
        var outputs = Graph.Items.FirstOrDefault(item => item.Id == meaning.Id)?.Settings.Where(node => node.Name == "output").Select(node => node.Arguments.FirstOrDefault()?.Value.Text).OfType<string>();
        return outputs?.FirstOrDefault(output => GraphFile.CodeName(output) == GraphFile.CodeName(name));
    }

    /// <summary>
    /// In outer.x, a variable x inside outer hides a step x there from the reader of S0-05, which then takes x for a field of outer. So
    /// this adds the step. Else a step that comes there later would take the value over and nobody would notice.
    /// </summary>
    string StepBehind(GraphMeaning? meaning)
    {
        if (meaning is not { Place: "", IsItem: false, Rest.Length: > 0 } || Graph.Items.FirstOrDefault(item => item.Id == meaning.Id) is not { HoldsItems: true } scope) return "";
        var parts = meaning.Rest[1..].Split('.');
        GraphItem? found = null;
        var at = 0;
        for (; at < parts.Length && (found ?? scope).Items.FirstOrDefault(item => item.Name == parts[at]) is { } next; at++) found = next;
        return found == null ? "" : $" or #{found.Id} {parts.Length - at}";
    }

    /// <summary>
    /// batch-size and batchSize are one name in C#, and the reader of S0-05 then takes the first of the two. Which one the compiler would
    /// take is not decided, so what such a name means is all of them, and it is another meaning if one of them goes.
    /// </summary>
    string AlsoMeant(GraphReading name, string code)
    {
        if (!hasTwins) return "";
        var found = new SortedSet<string>(StringComparer.Ordinal);
        var from = name.Owner.IsRoot || name.Owner.HoldsItems && name.Statement != name.Owner.Node ? name.Owner : name.Owner.Parent;
        // The slot ends with the number of the name in this C#.
        var number = int.Parse(name.Slot.Place[(name.Slot.Place.LastIndexOf('~') + 1)..], CultureInfo.InvariantCulture);
        string[] parts = [.. Word().Matches(CodePath().Matches(code)[number].Value).Select(word => word.Value)];
        for (var scope = from; scope != null; scope = scope.Parent)
        {
            if (!scope.HoldsItems || !Follow(scope, 0)) continue;
            // One of them alone, and the reader took the same one.
            if (found.Count == 1 && (found.Min![0] != '#' || name.Meaning is { } meaning && found.Min == $"#{meaning.Id} {meaning.Rest.Count(c => c == '.')}")) return "";
            return " or " + string.Join(" or ", found);
        }
        return "";

        bool Follow(GraphItem scope, int at)
        {
            var items = scope.Items.Where(item => item.Name != null && GraphFile.CodeName(item.Name) == parts[at]).ToList();
            var variables = at > 0 ? [] : scope.Settings.Where(IsDeclaration).Select(node => node.Arguments.FirstOrDefault()?.Value.Text ?? "").Where(variable => GraphFile.CodeName(variable) == parts[at]).ToList();
            foreach (var variable in variables) found.Add($"{variable} of {(scope.IsLane ? LaneWords(scope) : scope.Id)}");
            foreach (var item in items) if (at + 1 == parts.Length || !item.HoldsItems || item.IsLoop && item.Contains(from!) || !Follow(item, at + 1)) found.Add($"#{item.Id} {parts.Length - at - 1}");
            return items.Count + variables.Count > 0;
        }
    }

    /// <summary>A meaning that can be compared between files. A lane is known there by its words, not by its number, and the graph by being the graph.</summary>
    public string Canonical(GraphMeaning? meaning)
    {
        if (meaning == null) return "";
        var item = Graph.Items.FirstOrDefault(item => item.Id == meaning.Id);
        var place = meaning.Place;
        foreach (var lane in (item?.WithAllInside ?? []).Where(lane => lane.IsLane && lane.Key.StartsWith(meaning.Id + "/", StringComparison.Ordinal)).OrderByDescending(lane => lane.Key.Length))
        {
            var path = lane.Key[meaning.Id.Length..];
            if (place == path || place.StartsWith(path + "/", StringComparison.Ordinal)) { place = LaneWords(lane) + place[path.Length..]; break; }
        }
        return $"{(item?.IsRoot == true ? "" : "#" + meaning.Id)}{place}{(meaning.IsItem ? " item" : "")}|{meaning.Rest}";
    }

    static bool IsDeclaration(KdlNode node) => node.Name is "parameter" or "var" or "input";

    /// <summary>These two are the ones of GraphFile, which keeps them to itself.</summary>
    [GeneratedRegex(@"(?<!\w)(?<!(?<!\.)\.\s*)\w+(?:\s*[?!]?\s*\.\s*\w+)*")]
    private static partial Regex CodePath();

    [GeneratedRegex(@"\w+")]
    private static partial Regex Word();

    [GeneratedRegex(@"/(var|parameter|input) [^|]*\|")]
    private static partial Regex VariableName();

    internal static string LaneWords(GraphItem lane) => (lane.Parent!.IsLane ? LaneWords(lane.Parent) : "") + "/" + lane.Word + string.Concat(lane.Node.Arguments.Select(argument => " " + argument.Value.Text));

    /// <summary>What a name means, for a person.</summary>
    public string Say(GraphMeaning? meaning)
    {
        if (meaning == null) return "nothing in this file";
        if (OutputOf(meaning) is { } output) return $"the output {output} of {Say(meaning with { Rest = "" })}";
        var item = Graph.Items.FirstOrDefault(item => item.Id == meaning.Id);
        if (meaning.Place.EndsWith("/rows", StringComparison.Ordinal)) return "the rows of its own statement";
        if (meaning.Place.Length > 0) return $"the {meaning.Place[(meaning.Place.LastIndexOf('/') + 1)..]} of {item?.Label}";
        return $"{(meaning.IsItem ? "the current item of" : "the " + item?.Word)} {item?.Label} ({meaning.Id})";
    }

    // --- Keys ---

    /// <summary>
    /// Gives every element its key. A setting is known by its word, and by its first value too where a step can have several, such as
    /// bind low. The versions decide together when that is, so rules holds what the three files said. A line that is as it was in
    /// the origin is the same one, also if the name in it leads elsewhere now. Known are the keys of the three files, for the merged one.
    /// </summary>
    public static void AssignKeys(IReadOnlyList<Version> versions, Version origin, Dictionary<string, int> rules, IReadOnlyCollection<string>? known = null)
    {
        foreach (var version in versions) foreach (var item in version.Root.All.Where(element => element.Kind == ElementKind.Item)) item.Key = item.Item!.IsRoot ? "graph" : "#" + item.Item.Id;
        Children("file", versions.Select(version => version.Root).ToList());
        foreach (var group in versions.SelectMany(version => version.Root.All).Where(element => element.Kind == ElementKind.Item).GroupBy(element => element.Key).ToList()) Children(group.Key, group.ToList());
        foreach (var version in versions) version.ByKey = version.Root.All.ToDictionary(element => element.Key);

        void Children(string key, List<Element> holders)
        {
            foreach (var holder in holders)
            {
                var seen = new Dictionary<string, int>();
                foreach (var child in holder.Children.Where(child => child.Kind is ElementKind.Loose or ElementKind.Lane)) child.Key = Numbered(seen, child.Kind == ElementKind.Loose ? $"{key}~{child.Head!.Content}" : key + "/" + child.Word + string.Concat(child.Node!.Arguments.Select(argument => " " + argument.Value.Text)));
            }
            var first = holders.Find(holder => holder.Version == origin) ?? origin.ByKey.GetValueOrDefault(key);
            foreach (var word in holders.SelectMany(holder => holder.Children).Where(child => child.Kind == ElementKind.Statement).Select(child => child.Word).Distinct())
            {
                var same = holders.Select(holder => holder.Children.Where(child => child.Kind == ElementKind.Statement && child.Word == word).ToList()).ToList();
                var rule = $"{key}|{word}";
                if (!rules.TryGetValue(rule, out var level))
                {
                    level = Repeated.Contains(word) || same.Any(all => all.Count > 1) ? 1 : 0;
                    if (level == 1 && same.Any(all => all.Select(one => Name(one, 1)).Distinct().Count() < all.Count)) level = 2;
                    rules[rule] = level;
                }
                foreach (var all in same) { var seen = new Dictionary<string, int>(); foreach (var one in all) one.Key = Numbered(seen, rule + Name(one, level)); }
                var old = first?.Children.Where(child => child.Kind == ElementKind.Statement && child.Word == word).ToList() ?? [];
                foreach (var all in same)
                    foreach (var one in all.Where(one => !old.Exists(before => before.Key == one.Key)).ToList())
                        if (old.Find(before => before.Head!.Raw == one.Head!.Raw && !all.Exists(other => other.Key == before.Key)) is { } before) one.Key = before.Key;
                if (level == 0) continue;
                // Where all of a line is its key, a changed line would be one that went and one that came. The same goes for a line that is known
                // by a variable, if that is renamed. If only one like it went and one came, it is the same. First all of the line must be like it.
                foreach (var all in same) for (var like = level; like > 0; like--)
                {
                    string Like(Element statement) => VariableName().Replace(Name(statement, like), "/$1|");
                    var gone = old.Where(before => !all.Exists(one => one.Key == before.Key)).ToLookup(Like);
                    foreach (var came in all.Where(one => !old.Exists(before => before.Key == one.Key) && known?.Contains(one.Key) != true).GroupBy(Like).Where(group => group.Count() == 1 && gone[group.Key].Count() == 1).ToList()) came.First().Key = gone[came.Key].First().Key;
                }
            }
            foreach (var group in holders.SelectMany(holder => holder.Children).Where(child => child.Kind is ElementKind.Lane or ElementKind.Statement).GroupBy(child => child.Key).ToList()) Children(group.Key, group.ToList());
        }

        // No name in a file can hold this character, so v and a third v are not taken for a "v (3)".
        static string Numbered(Dictionary<string, int> seen, string key) { var number = seen[key] = seen.GetValueOrDefault(key) + 1; return number == 1 ? key : $"{key}\0({number})"; }

        static string Name(Element statement, int level)
        {
            if (level == 0) return "";
            if (level == 2) return " " + statement.Head!.Content;
            var values = statement.Head!.Entries.Where(entry => entry.Entry is { Disabled: false, Key: null }).ToList();
            // An order wire is known by all that it waits for, a row wire by its input.
            return string.Concat((statement.Word == "after" ? values : values.Take(1)).Select(entry => " " + entry.Content));
        }
    }

    /// <summary>Statements that a step can have several of. For any other word, two of them in one of the files say so.</summary>
    static readonly HashSet<string> Repeated = ["after", "in", "bind", "set", "map", "column", "param", "parameter", "var", "input", "output", "result", "header"];
    public static bool CanRepeat(string word) => Repeated.Contains(word);
    /// <summary>
    /// Whether two settings with this word can stand in any order. It counts for every word that is not here, such as column, case, or output:
    /// a Split can give a row to the first output that fits.
    /// </summary>
    public static bool HasNoOrder(Element setting) => setting.Word switch
    {
        // Each gives one thing its value, and that has a name.
        "bind" or "set" or "map" or "param" or "header" => true,
        // Others find these by their names, also results and the outputs of the whole file.
        "parameter" or "var" or "input" or "in" => true,
        "result" => true,
        "output" => setting.Parent!.Item?.IsRoot == true,
        // These are a set of steps.
        "undoes" or "restart-if-changed" => true,
        _ => false
    };
}
