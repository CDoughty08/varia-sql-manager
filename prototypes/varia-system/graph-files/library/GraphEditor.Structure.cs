namespace Varia.Proofs.GraphFiles;

/// <summary>Copied steps: their lines as they stood, and the ids of the steps on the outside that their values name.</summary>
public sealed record GraphClip(string Text, string Indentation, IReadOnlyList<GraphClip.Outside> Names)
{
    /// <summary>
    /// This value, in a statement of this step, meant the step with this id, or a parameter or variable if there is no id. IsItem
    /// says that it meant the current item of the loop with this id.
    /// </summary>
    public sealed record Outside(string Owner, string Statement, string Value, string? Id, string Name, string Scope, bool IsItem)
    {
        /// <summary>Whether a value means the same thing now. A parameter has no id, so it is the one with this name in the same place.</summary>
        public bool Is(GraphName? found) => found != null && found.Item?.Id == Id && (Id != null || found.Name == Name && found.Scope.Key == Scope);
    }
}

/// <summary>
/// Where something is put: inside a container, a lane of it or the graph, and behind a step there. Without a step it comes last, or
/// first if First is set. A Switch has several lanes "case", so LaneName is what stands behind the word.
/// </summary>
public sealed record GraphSpot(string Id, string? Lane = null, string? Behind = null, bool First = false, string? LaneName = null);

public sealed partial class GraphEditor
{
    string FreshId(ISet<string>? taken = null)
    {
        for (var tries = 0; tries < 1000; tries++)
        {
            var id = newId();
            if (graph.Items.All(item => item.Id != id) && (taken == null || taken.Add(id))) return id;
        }
        throw new InvalidOperationException("No free id was found.");
    }

    // --- Where new lines go ---

    GraphItem Scope(GraphSpot spot)
    {
        var item = graph.Item(spot.Id);
        if (spot.Lane != null)
        {
            var found = item.Items.Where(lane => lane.IsLane && lane.Word == spot.Lane && (spot.LaneName == null || lane.Node.Arguments.FirstOrDefault()?.Value.Text == spot.LaneName)).ToList();
            if (found.Count > 1) throw new GraphEditException($"{item.Label} has {found.Count} lanes \"{spot.Lane}\". Say which one");
            item = found.FirstOrDefault() ?? throw new GraphEditException($"{item.Label} has no lane \"{spot.Lane}{(spot.LaneName == null ? "" : " " + spot.LaneName)}\"");
        }
        return item.HoldsItems ? item : throw new GraphEditException($"{item.Label} is a step, so nothing can be put into it");
    }

    /// <summary>
    /// The place for new lines and their indentation. It is always directly behind a statement or an opening brace, so that a
    /// loose comment never becomes the note of what is put there.
    /// </summary>
    (int At, string Indentation) Place(GraphSpot spot)
    {
        var scope = Scope(spot);
        KdlNode? behind;
        if (spot.Behind != null) behind = scope.Items.FirstOrDefault(item => item.Id == spot.Behind)?.Node ?? throw new GraphEditException($"The step {spot.Behind} is not in {scope.Label}");
        else
        {
            var before = scope.Items.FirstOrDefault(item => spot.First || item.IsLane)?.Node;
            behind = scope.Node.Children.TakeWhile(node => node != before).LastOrDefault();
        }
        return (behind != null ? lines.Of(behind).End : lines.BodyStart(scope.Node.Body!), InnerIndentation(scope, behind));
    }

    // --- Add and delete ---

    /// <summary>Adds a new step or container. Its id is in the result.</summary>
    public GraphEditResult Add(GraphSpot spot, NewItem step) => Edit($"Add {step.Name ?? step.Word}", () =>
    {
        if (step.Name != null) CheckName(step.Name);
        EnsureBody(Scope(spot));
        var id = FreshId();
        var (at, indentation) = Place(spot);
        var lineEnd = lines.LineEndBefore(at);
        Apply([Insert(at, NewText(step, id, indentation, lineEnd, "", ""))]);
        return id;
    });

    string NewText(NewItem step, string id, string indentation, string lineEnd, string wires, string steps)
    {
        var level = lines.OneLevel();
        var header = $"{indentation}{Word(step.Word)}{(step.Name == null ? "" : " " + step.Name)}{string.Concat(step.Header.Select(property => $" {(property.Key.Length == 0 ? "" : Word(property.Key) + "=")}{ValueText(property.Value with { Key = null }, indentation + level, lineEnd)}"))} id={id}";
        var container = step.Word is not ("step" or "stage");
        if (!container && step.Settings.Count == 0) return header + lineEnd;
        var title = step.Settings.TakeWhile(setting => setting.Word is "title" or "doc").Count();
        var settings = step.Settings.Select(setting => SettingText(setting, indentation + level, lineEnd)).ToList();
        return $"{header} {{{lineEnd}{string.Concat(settings.Take(title))}{wires}{string.Concat(settings.Skip(title))}{steps}{indentation}}}{(container ? ClosingComment(step.Name ?? step.Word) : "")}{lineEnd}";
    }

    /// <summary>
    /// Removes a step with its note and its wires. If one order wire came in and one went out, they become one, and so do two row
    /// wires. The two kinds are counted apart. Values that named the step stay, and are in the result, also those in C#.
    /// </summary>
    public GraphEditResult Delete(string id) => Edit($"Delete {graph.Item(id).Label}", () =>
    {
        Remove(graph.Item(id));
        return null;
    });

    void Remove(GraphItem item)
    {
        if (item.IsRoot) throw new GraphEditException("The graph itself cannot be deleted");
        var gone = graph.Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && !item.Contains(use.Owner) && use.Path.Any(step => step.Item == item)).ToList();
        var splices = new List<Splice>();
        Bridge(use => use.IsOrderWire);
        Bridge(use => use.IsRowWire);
        Apply(splices.Append(RemoveWithComments(item.Node)));

        void Bridge(Func<GraphUse, bool> kind)
        {
            var into = graph.Uses.Where(use => kind(use) && use.Owner == item).ToList();
            var from = gone.Where(kind).ToList();
            var cuts = from.Select(use => use.Statement).Distinct().Select(RemoveWire).ToList();
            if (into.Count == 1 && from.Count == 1 && from[0].Owner.Parent == item.Parent && into[0].Target is { Item: { } first } && first.Parent == item.Parent)
            {
                // The name of an input that takes the rows stays the one of the receiver.
                var (old, next) = (into[0], from[0]);
                // Two inputs may take the same rows, but the same order wire is not written twice.
                var there = old.IsOrderWire && graph.Uses.Any(use => use.IsOrderWire && use.Owner == next.Owner && use != next && WireKey(use.Statement) == WireKey(old.Statement));
                if (!there) cuts = [old.IsOrderWire ? Replace(next.Statement.Start, next.Statement.End, text[old.Statement.Start..old.Statement.End]) : ReplacePart(next.Entry, 0, next.Entry.Value.Text.Length, old.Entry.Value.Text)];
            }
            splices.AddRange(cuts);
        }
    }

    /// <summary>Two order wires of a step are the same if they name the same step on the same condition.</summary>
    static string WireKey(KdlNode wire) => string.Join('\n', wire.Entries.Where(entry => !entry.Disabled).Select(entry => entry.Key + "=" + entry.Value.Text).Order(StringComparer.Ordinal));

    Splice RemoveWire(KdlNode wire)
    {
        if (wire.Name == "after" && wire.Arguments.Count() != 1) throw new GraphEditException(graph.Document.Error("An order wire names one step. Write each on a line of its own first", wire.Start).Message);
        return RemoveWithComments(wire);
    }

    // --- Wires ---

    /// <summary>Lets a step wait for another one beside it. The condition is success, failure or any.</summary>
    public GraphEditResult Connect(string from, string to, string condition = "success") => Edit("Connect", () =>
    {
        GraphItem source = graph.Item(from), target = graph.Item(to);
        if (graph.Uses.Any(use => use.IsOrderWire && use.Owner == target && use.Target?.Item == source)) throw new GraphEditException($"{target.Label} already comes after {source.Label}");
        if (source.Parent != target.Parent) throw new GraphEditException($"{source.Label} and {target.Label} are not neighbours. A wire ends at the edge of a container");
        if (source == target || source.Name == null) throw new GraphEditException($"Nothing can come after {source.Label} here, because {(source == target ? "it is the same step" : "it has no name")}");
        AddStatement(to, true, (indentation, lineEnd) => $"{indentation}after {Word(source.Name)} on={Word(condition)}{lineEnd}");
        return null;
    });

    /// <summary>Sends the rows of one output to an input of a step. Without an output, the step before is a Stage.</summary>
    public GraphEditResult ConnectRows(string from, string? output, string to, string input = "rows") => Edit("Connect rows", () =>
    {
        GraphItem source = graph.Item(from), target = graph.Item(to);
        if (Find(new GraphAddress(to, "in", input)) != null) throw new GraphEditException($"The input {input} of {target.Label} already has a wire");
        var path = Path(new GraphName(source.Name ?? "", source.Parent!, source, source.Node), target.Parent!, item => item.Parent) ?? throw new GraphEditException($"{source.Label} cannot be named from {target.Label}");
        AddStatement(to, true, (indentation, lineEnd) => $"{indentation}in {Word(input)} from={Word(string.Join('.', output == null ? path : path.Append(output)))}{lineEnd}");
        return null;
    });

    /// <summary>Removes every wire from one step to another, with their notes.</summary>
    public GraphEditResult Disconnect(string from, string to) => Edit("Disconnect", () =>
    {
        var wires = graph.Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && use.Owner == graph.Item(to) && use.Target?.Item == graph.Item(from)).Select(use => use.Statement).Distinct().ToList();
        if (wires.Count == 0) throw new GraphEditException("There is no wire between these two");
        Apply(wires.Select(RemoveWire));
        return null;
    });

    // --- Names and wires after something moved ---

    /// <summary>How a thing is named from a scope: extract.keep from beside extract, keep from inside it. Null if a container on the way has no name, if it is in a lane, or if a name has a dot.</summary>
    static List<string>? Path(GraphName target, GraphItem from, Func<GraphItem, GraphItem?> parent)
    {
        var path = new List<string> { target.Name };
        for (var scope = target.Item != null ? parent(target.Item) : target.Scope; scope != null; scope = parent(scope))
        {
            for (var around = from; around != null; around = parent(around)) if (around == scope) return path.Exists(name => name.Contains('.')) ? null : path;
            if (scope.IsLane || scope.Name == null || target.Item == null) return null;
            path.Insert(0, scope.Name);
        }
        return null;
    }

    /// <summary>
    /// Changes names and wires for a new shape, while everything still stands at its old place. A value gets the new path of what
    /// it names. An order wire that would cross the edge of a container ends at that edge instead. Returns the wires that need a
    /// line in another item, in the order of the file.
    /// </summary>
    (List<Splice> Splices, List<(GraphItem To, string Text)> NewWires) Reshape(Func<GraphItem, GraphItem?> parent, Func<GraphUse, bool> skip)
    {
        var splices = new List<Splice>();
        var newWires = new List<(GraphItem To, string Text)>();
        var wires = new HashSet<(GraphItem, string)>(graph.Uses.Where(use => use.IsOrderWire && use.Target != null && !skip(use) && Ends(use) is var (from, to) && from == use.Target?.Item && to == use.Owner).Select(use => (use.Owner, Written(use, use.Entry.Value.Text))));
        foreach (var use in graph.Uses.Where(use => use.Target != null && !skip(use)))
        {
            if (use.IsOrderWire)
            {
                // A wire that crossed an edge before, or names no step, is not this edit's business.
                if (use.Target!.Item is not { } before || before.Parent != use.Owner.Parent) continue;
                var (from, to) = Ends(use);
                if (from == use.Target.Item && to == use.Owner) continue;
                // Between a container and what is now inside it there is no wire.
                if (from == null || to == null) { splices.Add(RemoveWire(use.Statement)); continue; }
                if (from.IsLane || to.IsLane) throw new GraphEditException($"The wire from {use.Target.Name} to {use.Owner.Label} would lead into or out of a lane. Disconnect them first");
                if (from.Name == null) throw new GraphEditException($"{use.Owner.Label} comes after {use.Target.Name}, but a container \"{from.Word}\" has no name to wait for. Disconnect them first");
                var written = Written(use, from.Name);
                if (!wires.Add((to, written))) splices.Add(RemoveWire(use.Statement));
                else if (to == use.Owner) splices.Add(ReplacePart(use.Entry, 0, use.Entry.Value.Text.Length, from.Name));
                else
                {
                    splices.Add(RemoveWire(use.Statement));
                    int start = lines.WithCommentsAbove(use.Statement), end = lines.Of(use.Statement).End;
                    var name = ReplacePart(use.Entry, 0, use.Entry.Value.Text.Length, from.Name);
                    var line = text[start..name.Start] + name.After + text[(name.Start + name.Before.Length)..end];
                    newWires.Add((to, line));
                }
                continue;
            }
            var inside = use.Scope != use.Owner.Parent;
            var home = inside ? use.Scope : parent(use.Owner)!;
            // The current item has no name outside its loop. A path to the loop would be another thing, so the value stays and is listed.
            if (use.IsItem && !Holds(use.Target!.Item!, home)) continue;
            if (Path(use.Target!, home, parent) is not { } path)
            {
                // A value that lost its name is shown to the person. A wire that did would change what runs, so it is refused.
                if (use.IsRowWire) throw new GraphEditException($"{use.Owner.Label} takes rows from {use.Target!.Name}, which has no name from there. Disconnect them first");
                continue;
            }
            var old = string.Join('.', use.Path.Select(step => step.Name));
            if (string.Join('.', path) != old) splices.Add(ReplacePart(use.Entry, 0, old.Length, string.Join('.', path)));
        }
        return (splices, newWires);

        bool Holds(GraphItem outer, GraphItem inner) { for (GraphItem? item = inner; item != null; item = parent(item)) if (item == outer) return true; return false; }

        // The two neighbours that a wire joins in the new shape: each end, or the container that holds it.
        (GraphItem? From, GraphItem? To) Ends(GraphUse use)
        {
            for (GraphItem? to = use.Owner; to != null; to = parent(to))
                for (var from = use.Target!.Item; from != null; from = parent(from))
                    if (parent(from) == parent(to)) return from == to ? (null, null) : (from, to);
            return (null, null);
        }

        // Two wires are the same if they come from the same step on the same condition.
        string Written(GraphUse use, string name) => name + "|" + string.Join('|', use.Statement.Entries.Where(entry => !entry.Disabled && entry.Key != null).Select(entry => entry.Key + "=" + entry.Value.Text));
    }

    /// <summary>Puts wires that were taken from one item into another one.</summary>
    void AddWires(IEnumerable<(string To, string Text, string Indentation)> wires)
    {
        foreach (var (to, wire, was) in wires) AddStatement(to, true, (indentation, _) => Shifted(wire, was, indentation));
    }

    /// <summary>Changes the indentation of lines that stand on their own, outside the file.</summary>
    static string Shifted(string statements, string from, string to) => new Lines(KdlReader.Read(statements)).Moved(0, statements.Length, from, to);

    // --- Move, wrap and unwrap ---

    /// <summary>Moves a step or container with its note to another place. Its lines change only in their indentation.</summary>
    public GraphEditResult Move(string id, GraphSpot spot) => Edit($"Move {graph.Item(id).Label}", () =>
    {
        var item = graph.Item(id);
        if (item.IsRoot || item.Contains(Scope(spot)) || spot.Behind == id) throw new GraphEditException($"{item.Label} cannot be moved there");
        EnsureBody(Scope(spot));
        item = graph.Item(id);
        var home = Scope(spot);
        var (splices, wires) = Reshape(any => any == item ? home : any.Parent, _ => false);
        var kept = wires.Select(wire => (wire.To.Id!, wire.Text, SpaceOf(wire.Text))).ToList();
        Apply(splices);
        item = graph.Item(id);
        var (at, indentation) = Place(spot);
        int start = lines.WithCommentsAbove(item.Node), end = lines.Of(item.Node).End;
        var moved = lines.Moved(start, end, lines.Indentation(item.Node), indentation);
        // Behind the step in front of it is where it already stands.
        if (at < start || at > end) Apply([Replace(start, end, ""), Insert(at, moved)]);
        AddWires(kept);
        return null;
    });

    static string SpaceOf(string line) => line[..^line.TrimStart().Length];

    /// <summary>Puts a new container around steps that stand beside each other. They keep their ids and notes.</summary>
    public GraphEditResult Wrap(IReadOnlyList<string> ids, NewItem container) => Edit($"Wrap in {container.Name ?? container.Word}", () =>
    {
        if (container.Name != null) CheckName(container.Name);
        if (container.Word is "step" or "stage") throw new GraphEditException("A step cannot hold other steps");
        var members = graph.Items.Where(item => ids.Contains(item.Id)).ToList();
        if (members.Count == 0 || members.Count != ids.Distinct().Count() || members[0].IsRoot || members.Any(item => item.Parent != members[0].Parent)) throw new GraphEditException("Select steps that are in the same container");
        var home = members[0].Parent!;
        var box = new GraphItem { Node = new KdlNode { Start = 0, Disabled = false, Name = container.Word }, Parent = home, IsLane = false, Name = container.Name };
        var (splices, wires) = Reshape(any => members.Contains(any) ? box : any.Parent, _ => false);
        var outer = wires.Where(wire => wire.To == box).Select(wire => wire.Text).ToList();
        if (wires.Count != outer.Count) throw new InvalidOperationException("A wire ended somewhere else than at the new container.");
        var memberIds = members.Select(item => item.Id!).ToHashSet();
        Apply(splices);

        // Members with nothing but comments and blank lines between them move as one piece. Others are gathered at the first one.
        members = graph.Items.Where(item => memberIds.Contains(item.Id!)).ToList();
        var level = lines.OneLevel();
        var indentation = lines.Indentation(members[0].Node);
        var groups = new List<(int Start, int End)>();
        var all = members[0].Parent!.Node.Body!.Nodes;
        for (var i = 0; i < members.Count; i++)
        {
            var (start, end) = (lines.WithCommentsAbove(members[i].Node), lines.Of(members[i].Node).End);
            if (i > 0 && all.IndexOf(members[i].Node) == all.IndexOf(members[i - 1].Node) + 1) groups[^1] = (groups[^1].Start, end); else groups.Add((start, end));
        }
        var lineEnd = lines.LineEndBefore(groups[0].End);
        var outerWires = string.Concat(outer.Select(wire => Shifted(wire, SpaceOf(wire), indentation + level)));
        var steps = string.Concat(groups.Select(group => lines.Moved(group.Start, group.End, indentation, indentation + level)));
        var id = FreshId();
        Apply(groups.Skip(1).Select(group => Replace(group, "")).Prepend(Replace(groups[0], NewText(container, id, indentation, lineEnd, outerWires, steps))));
        return id;
    });

    /// <summary>
    /// Removes a container and keeps what is in it. Its settings, lanes and note go with it. Its wires go to the steps inside that
    /// have no wire from each other: those that began, and those that ended. Without steps inside, what waited for the container
    /// waits for what the container waited for. The note of a wire goes to the first place that the wire goes to.
    /// </summary>
    public GraphEditResult Unwrap(string id) => Edit($"Unwrap {graph.Item(id).Label}", () =>
    {
        var box = graph.Item(id);
        if (!box.IsContainer) throw new GraphEditException($"{box.Label} is not a container");
        var home = box.Parent!;
        var kids = box.Items.Where(item => !item.IsLane).ToList();
        var between = graph.Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && use.Owner.Parent == box && use.Target?.Item?.Parent == box).ToList();
        var first = kids.Where(kid => between.All(use => use.Owner != kid)).ToList();
        var last = kids.Where(kid => between.All(use => use.Target!.Item != kid)).ToList();
        bool Gone(GraphItem item) => item == box || box.Items.Any(lane => lane.IsLane && lane.Contains(item));
        var (splices, moved) = Reshape(any => any != box && any.Parent == box ? home : any.Parent, use => Gone(use.Owner) || use.Target!.Item == box);
        if (moved.Count > 0) throw new InvalidOperationException("A wire ended somewhere else than at a step that was inside.");
        var wires = new List<(string To, string Text, string Indentation)>();
        var noted = new HashSet<KdlNode>();
        var into = graph.Uses.Where(use => use.IsOrderWire && use.Owner == box).Select(use => use.Statement).Distinct().ToList();
        foreach (var wire in into) foreach (var kid in first) wires.Add((kid.Id!, NoteOnce(wire) + Statement(wire), lines.Indentation(wire)));
        var there = graph.Uses.Where(use => use.IsOrderWire && use.Target?.Item != box).Select(use => (use.Owner, WireKey(use.Statement))).ToHashSet();
        foreach (var use in graph.Uses.Where(use => use.IsOrderWire && use.Target?.Item == box))
        {
            if (kids.Count == 0)
            {
                var gone = RemoveWire(use.Statement);
                var past = into.Where(wire => there.Add((use.Owner, WireKey(wire)))).ToList();
                if (past.Count == 0) { splices.Add(gone); continue; }
                splices.Add(Insert(gone.Start, Shifted(NoteOnce(past[0]), lines.Indentation(past[0]), lines.Indentation(use.Statement))));
                // With the comment behind it. What stands behind the old wire stays there too.
                splices.Add(Replace(use.Statement.Start, use.Statement.End, text[past[0].Start..lines.Of(past[0]).End].TrimEnd()));
                foreach (var wire in past.Skip(1)) wires.Add((use.Owner.Id!, NoteOnce(wire) + Statement(wire), lines.Indentation(wire)));
                continue;
            }
            var named = last.Where(kid => kid.Name != null).ToList();
            if (last.Any(kid => kid.Name == null)) throw new GraphEditException($"{use.Owner.Label} comes after {box.Label}, but a container without a name ends it. Disconnect them first");
            if (named.Count == 0) splices.Add(RemoveWire(use.Statement));
            else splices.Add(ReplacePart(use.Entry, 0, use.Entry.Value.Text.Length, named[0].Name!));
            foreach (var kid in named.Skip(1))
            {
                var name = ReplacePart(use.Entry, 0, use.Entry.Value.Text.Length, kid.Name!);
                var (start, end) = lines.Of(use.Statement);
                wires.Add((use.Owner.Id!, text[start..name.Start] + name.After + text[(name.Start + name.Before.Length)..end], lines.Indentation(use.Statement)));
            }
        }
        Apply(splices);

        box = graph.Item(id);
        var node = box.Node;
        var indentation = lines.Indentation(node);
        var (boxStart, boxEnd) = (lines.WithCommentsAbove(node), lines.Of(node).End);
        if (node.Body == null || text[(node.Body.Open + 1)..node.Body.Close].All(KdlText.IsSpace)) { Apply([Replace(boxStart, boxEnd, "")]); return null; }
        var (bodyStart, closeStart) = (lines.BodyStart(node.Body), lines.CloseStart(node.Body));
        // Without a step of its own, its first line says how deep its lines stand.
        var inner = box.Items.FirstOrDefault(item => !item.IsLane) is { } any ? lines.Indentation(any.Node) : SpaceOf(LinesOf(text[bodyStart..closeStart]).Select(line => line.Text).FirstOrDefault(line => line.Trim().Length > 0) ?? "");
        var pieces = new List<Splice>();
        var at = bodyStart;
        foreach (var gone in box.Settings.Concat(box.Items.Where(item => item.IsLane).Select(lane => lane.Node)).OrderBy(gone => gone.Start))
        {
            Keep(lines.WithCommentsAbove(gone));
            pieces.Add(RemoveWithComments(gone));
            at = lines.Of(gone).End;
        }
        Keep(closeStart);
        // A loose comment at the end of the box must not become the note of the step behind it.
        var kept = LinesOf(string.Concat(pieces.Select(piece => piece.After)))[^1].Text.Trim();
        var behind = boxEnd < text.Length ? LinesOf(text[boxEnd..])[0].Text : "";
        var blank = (kept.StartsWith("//", StringComparison.Ordinal) || kept.EndsWith("*/", StringComparison.Ordinal)) && behind.Trim().Length > 0 && behind.TrimStart()[0] != '}' ? lines.LineEndBefore(boxEnd) : "";
        Apply(pieces.Append(Replace(boxStart, bodyStart, "")).Append(Replace(closeStart, boxEnd, blank)));
        AddWires(wires);
        return null;

        void Keep(int until) { if (until > at) pieces.Add(Replace(at, until, lines.Moved(at, until, inner, indentation))); }
        string NoteOnce(KdlNode wire) => noted.Add(wire) ? text[lines.WithCommentsAbove(wire)..lines.Of(wire).Start] : "";
        string Statement(KdlNode wire) { var (start, end) = lines.Of(wire); return text[start..end]; }
    });

    // --- Copy and paste ---

    /// <summary>Takes a copy of steps with their notes. The file does not change.</summary>
    public GraphClip Copy(IReadOnlyList<string> ids)
    {
        CheckIds();
        var items = graph.Items.Where(item => ids.Contains(item.Id) && !item.IsRoot).ToList();
        // What is inside a copied container is in the copy already.
        items = items.Where(item => !items.Any(other => other != item && other.Contains(item))).ToList();
        if (items.Count == 0) throw new GraphEditException("Select a step first");
        if (items.Any(item => item.Parent != items[0].Parent)) throw new GraphEditException("Select steps that are in the same container");
        var indentation = lines.Indentation(items[0].Node);
        var copy = string.Concat(items.Select(item => lines.Moved(lines.WithCommentsAbove(item.Node), lines.Of(item.Node).End, lines.Indentation(item.Node), indentation)));
        var names = graph.Uses.Where(use => use.Target != null && items.Any(item => item.Contains(use.Owner)) && !items.Any(item => use.Target.Item != null ? item.Contains(use.Target.Item) : item.Contains(use.Target.Scope)))
            .Select(use => new GraphClip.Outside(OwnerId(use), use.Statement.Name, use.Entry.Value.Text, use.Target!.Item?.Id, use.Target.Name, use.Target.Scope.Key, use.IsItem)).Distinct().ToList();
        return new GraphClip(copy, indentation, names);
    }

    static string OwnerId(GraphUse use) => use.Owner.Id ?? use.Owner.Parent!.Id!;

    /// <summary>
    /// Pastes a copy, also from another file. Every step gets a new id, and a new name if the file already has one like it. Wires
    /// between the copied steps come along, wires from outside do not. Values that named something outside still do, if it is here
    /// and has a name from there. If not, the value stays as it is and is in the result, also if it now finds something else.
    /// </summary>
    public GraphEditResult Paste(GraphSpot spot, GraphClip clip)
    {
        List<GraphPlace> broken = [], inCode = [];
        return Edit("Paste", () => Paste(spot, clip, broken, inCode), () => (broken, inCode));
    }

    string? Paste(GraphSpot spot, GraphClip clip, List<GraphPlace> broken, List<GraphPlace> inCode)
    {
        EnsureBody(Scope(spot));
        var home = Scope(spot);
        var (at, indentation) = Place(spot);
        var lineEnd = lines.LineEndBefore(at);

        // The copy is made ready in a small graph of its own. A blueprint may hold any step, so nothing is refused there.
        const string around = "blueprint copied id=copied {\n";
        var copy = new GraphEditor(KdlText.Encode(around + clip.Text + "}\n"));
        var outside = copy.graph.Uses.Where(use => use.Target == null && (use.IsOrderWire || use.IsRowWire) && use.Owner.Parent!.IsRoot).Select(use => use.Statement).Distinct().ToList();
        copy.Apply(outside.Select(copy.RemoveWithComments));
        var retarget = new List<Splice>();
        // What each value meant, in the order of the copy. The new ids, names and paths below do not change that order.
        var meanings = copy.graph.Uses.Select(use => use.Target != null ? null : clip.Names.FirstOrDefault(name => name.Owner == OwnerId(use) && name.Statement == use.Statement.Name && name.Value == use.Entry.Value.Text)).ToList();
        foreach (var (use, meaning) in copy.graph.Uses.Zip(meanings))
        {
            if (meaning is not { } meant) continue;
            var target = meant.Id != null ? graph.Items.FirstOrDefault(item => item.Id == meant.Id) is { Name: { } name } found ? new GraphName(name, found.Parent!, found, found.Node) : null : null;
            // As in a move, the item of a loop has no name outside it.
            if (target == null || meant.IsItem && !target.Item!.Contains(home) || Path(target, home, item => item.Parent) is not { } path) continue;
            // The path before was as long as the part up to the name that was meant.
            var parts = use.Entry.Value.Text.Split('.').ToList();
            var length = parts.IndexOf(meant.Name) + 1;
            if (length > 0) retarget.Add(copy.ReplacePart(use.Entry, 0, string.Join('.', parts.Take(length)).Length, string.Join('.', path)));
        }
        copy.Apply(retarget);
        var ids = new HashSet<string>();
        copy.Apply(copy.graph.Items.Skip(1).Select(item => item.Node.Property("id")!).Select(id => copy.Replace(id.ValueStart, id.End, FreshId(ids))));
        var taken = graph.Items.Select(item => item.Name).Concat(graph.Root.WithAllInside.SelectMany(item => item.Settings).Where(node => node.Name is "parameter" or "var" or "input").Select(node => node.Arguments.FirstOrDefault()?.Value.Text)).ToHashSet();
        var named = copy.graph;
        foreach (var id in copy.graph.Items.Skip(1).Select(item => item.Id!).ToList())
        {
            var name = copy.graph.Item(id).Name;
            if (name == null || !taken.Contains(name)) continue;
            var stem = name.TrimEnd("0123456789".ToCharArray()).TrimEnd('-');
            for (var n = 2; ; n++)
            {
                var next = $"{stem}{(stem.Contains('-') ? "-" : "")}{n}";
                if (taken.Contains(next) || copy.graph.Items.Any(item => item.Name == next)) continue;
                copy.Rename(id, next, plain: false);
                break;
            }
        }
        // The copy begins on the second line of its small graph.
        var line = graph.Place(at, "", "").Line - 2;
        inCode.AddRange(InCode(named, copy.graph).Select(place => place with { Line = place.Line + line }));
        var body = copy.graph.Root.Node.Body!;
        var ready = copy.text[copy.lines.BodyStart(body)..copy.lines.CloseStart(body)];
        ready = Shifted(ready, clip.Indentation, indentation).ReplaceLineEndings(lineEnd);
        var pasted = copy.graph.Root.Items[0].Id;
        Apply([Insert(at, ready)]);
        var uses = graph.Uses.Where(use => ids.Contains(OwnerId(use))).ToList();
        if (uses.Count != meanings.Count) throw new InvalidOperationException("The copy does not name as many things as before.");
        broken.AddRange(uses.Zip(meanings).Where(pair => pair.Second?.Is(pair.First.Target) == false).Select(pair => Place(pair.First)));
        return pasted;
    }
}
