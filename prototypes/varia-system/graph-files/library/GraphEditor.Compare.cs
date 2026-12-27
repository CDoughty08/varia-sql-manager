namespace Varia.Proofs.GraphFiles;

/// <summary>
/// One check for every edit: what each name, wire and comment meant before it, and what it means after it. The rules for names are
/// only those of GraphFile.Meaning. No kind of edit has rules of its own here.
/// </summary>
public sealed partial class GraphEditor
{
    /// <summary>
    /// Gives a value or row wire that means something else now a path to what it meant. One that still means the same is not touched,
    /// even if there is a shorter path. The name in a map may be a column, so it stays and is only listed. Order wires are not values:
    /// each kind of edit says where they end, and here they must lead there. Returns every name as it is afterwards.
    /// </summary>
    List<GraphReading> KeepMeanings(Dictionary<GraphSlot, GraphMeaning?> was, string? newId)
    {
        var splices = new List<Splice>();
        var readings = graph.Readings().ToList();
        foreach (var now in readings)
        {
            if (now.Use is not { IsOrderWire: false, MayBeColumn: false } use || !was.TryGetValue(now.Slot, out var meant) || meant == null || meant == now.Meaning) continue;
            if (PathTo(meant, path => graph.Meaning(use, path)) is { } better) splices.Add(ReplacePart(now.Entry, 0, now.Entry.Value.Text.Length - meant.Rest.Length, better));
            // A value that lost its name is shown to the person. A wire that did would change what runs, so it is refused.
            else if (use.IsRowWire && !pasted.ContainsKey(now.Slot) && graph.Items.FirstOrDefault(item => item.Id == meant.Id) is { } source) throw new GraphEditException($"{use.Owner.Label} takes rows from {source.Label}, which has no name from there. Disconnect them first");
        }
        Apply(splices);
        if (splices.Count > 0) readings = graph.Readings().ToList();
        CheckOrder(readings, was, newId);
        return readings;
    }

    /// <summary>
    /// An order wire has only the name of a neighbour, and a person may have given two of them the same one. So this looks where each
    /// wire leads now: to the step that the edit meant, or else to the same one as before. If not, the edit is refused.
    /// </summary>
    void CheckOrder(List<GraphReading> now, Dictionary<GraphSlot, GraphMeaning?> was, string? newId)
    {
        var meant = led.Select(wire => (To: wire.To.Id ?? newId, From: wire.From.Id ?? newId)).ToHashSet();
        var wires = now.Where(reading => reading.Use?.IsOrderWire == true).ToList();
        var there = wires.Select(wire => (To: wire.Owner.Id, From: wire.Use!.Target?.Item?.Id)).ToHashSet();
        var kept = wires.Where(wire => wire.Meaning != null && !pasted.ContainsKey(wire.Slot) && !meant.Contains((wire.Owner.Id, wire.Use!.Target?.Item?.Id)) && was.GetValueOrDefault(wire.Slot) is { Place: "" } old && old != wire.Meaning).Select(wire => (To: wire.Owner.Id, From: (string?)was[wire.Slot]!.Id));
        foreach (var (to, from) in meant.Except(there).Concat(kept))
            if (graph.Items.FirstOrDefault(item => item.Id == from) is { } source && graph.Items.FirstOrDefault(item => item.Id == to) is { } waits) throw new GraphEditException($"{waits.Label} cannot wait for {source.Label}, because that name means another one there. Give one of them a new name first");
    }

    /// <summary>
    /// The shortest path that means this from here: keep beside it, extract.keep from outside. Null if there is none, because a
    /// container on the way has no name, it is in a lane, another thing hides it, or it is the item of a loop outside that loop.
    /// </summary>
    string? PathTo(GraphMeaning meant, Func<string, GraphMeaning?> meaning)
    {
        // A parameter or variable has no other path than its name.
        if (meant.Place != "" || graph.Items.FirstOrDefault(item => item.Id == meant.Id) is not { IsRoot: false } target) return null;
        var path = "";
        for (var item = target; item is { Name: not null, IsRoot: false }; item = item.Parent!)
        {
            path = path == "" ? item.Name : $"{item.Name}.{path}";
            if (meaning(path + meant.Rest) == meant) return path;
        }
        return null;
    }

    /// <summary>Everything that means something else than before, came or went, except what the edit was asked for.</summary>
    GraphEditResult Compare(string? id, List<GraphReading> readings, Dictionary<GraphSlot, GraphMeaning?> was, List<GraphReading> now)
    {
        var changed = now.Where(reading => was.TryGetValue(reading.Slot, out var meant) && meant != reading.Meaning && (reading.Use?.IsWire != true || pasted.ContainsKey(reading.Slot))).DistinctBy(reading => reading.Entry.Start).OrderBy(reading => reading.Entry.Start).ToLookup(reading => reading.Use == null, reading => graph.Place(reading.Entry.Start, $"{reading.Statement.Name} of {reading.Owner.Label}", reading.Entry.Value.Text));

        HashSet<string?> old = before.Items.Select(item => item.Id).ToHashSet(), left = graph.Items.Select(item => item.Id).ToHashSet();
        // A slot that is gone from a step that is still there would be a value that nothing can speak for any more. So would a row wire
        // that was taken away and not cut, because the next one into the same input would get its number.
        var slots = now.Select(reading => reading.Slot).ToHashSet();
        if (readings.FirstOrDefault(reading => reading.Use?.IsOrderWire != true && left.Contains(reading.Slot.Id) && !slots.Contains(reading.Slot) && StillThere(reading.Owner)) is { } lost) throw new InvalidOperationException($"The edit lost {lost.Statement.Name} of {lost.Owner.Label}.");

        // A wire between two steps that both went or both came goes without saying. A step without a wire to it is in neither list.
        bool Among(GraphUse wire, HashSet<string?> others) => !others.Contains(IdOf(wire.Owner)) && wire.Target != null && !others.Contains(IdOf(wire.Target.Item ?? wire.Target.Scope));
        List<GraphUse> wiresBefore = before.Uses.Where(use => use.IsWire).ToList(), wiresNow = graph.Uses.Where(use => use.IsWire).ToList();
        var newWires = Missing(wiresNow, wiresBefore, use => graph.WireKey(use), use => before.WireKey(use, asked)).Where(wire => !Among(wire, old) && !(pasted.Count > 0 && wire.Target == null)).Select(wire => PlaceOf(graph, wire));
        var gone = Missing(wiresBefore, wiresNow, use => before.WireKey(use, asked), use => graph.WireKey(use)).Where(wire => !Asked(wire.Statement.Start, wire.Statement.End) && !Among(wire, left)).Select(wire => PlaceOf(before, wire))
            .Concat(before.Items.Where(item => !left.Contains(item.Id) && item.Parent is { IsLane: true, Parent: { } box } && !left.Contains(IdOf(box)) && !Asked(item.Node.Start, item.Node.End)).Select(item => before.Place(item.Node.Start, $"{item.Word} in {item.Parent!.Word}", item.Label)))
            .Concat(GoneComments());
        return new GraphEditResult(id, [.. changed[false]], [.. changed[true]], [.. newWires.OrderBy(place => place.Line)], [.. gone.OrderBy(place => place.Line)]);

        bool Asked(int start, int end) => asked?.Holds(start, end) == true;
        // The lanes of an unwrapped container go with it, and a lane is known by the id of its container.
        bool StillThere(GraphItem item) => left.Contains(IdOf(item)) && graph.Root.WithAllInside.Any(other => other.Key == item.Key);
        static string? IdOf(GraphItem item) => item.Id ?? (item.Parent == null ? null : IdOf(item.Parent));
        static GraphPlace PlaceOf(GraphFile file, GraphUse wire) => file.Place(wire.Statement.Start, $"{wire.Statement.Name} of {wire.Owner.Label}", file.Document.Text[wire.Statement.Start..wire.Statement.End]);
    }

    /// <summary>The comments that are not in the file any more. One may have moved, or stand behind another one on a line now.</summary>
    IEnumerable<GraphPlace> GoneComments()
    {
        List<(KdlPiece Piece, string Text)> was = Parts(before), now = Parts(graph);
        var gone = Missing(was, now, part => part.Text, part => part.Text);
        // Of comments that are alike, those that still stand above the same statement are the ones that stayed.
        var texts = gone.Select(part => part.Text).ToHashSet();
        (was, now) = (was.FindAll(part => texts.Contains(part.Text)), now.FindAll(part => texts.Contains(part.Text)));
        if (gone.Count > 0) gone = Missing(Missing(was, now, part => At(before, part), part => At(graph, part)), Missing(now, was, part => At(graph, part), part => At(before, part)), part => part.Text, part => part.Text);
        return gone.DistinctBy(part => part.Piece.Start).Where(part => asked?.Holds(part.Piece.Start, part.Piece.End) != true)
            .Select(part => before.Place(part.Piece.Start, "comment", before.Document.Text[part.Piece.Start..part.Piece.End]));

        static string At(GraphFile file, (KdlPiece Piece, string Text) part)
        {
            var inside = file.Root.WithAllInside.Last(item => item.IsRoot || item.Node.Start <= part.Piece.Start && part.Piece.End <= item.Node.End);
            var below = inside.Node.Children.FirstOrDefault(node => node.Start > part.Piece.Start);
            var step = inside.Items.Find(item => item.Node == below);
            return $"{step?.Key ?? $"{inside.Key} {(below == null ? "" : file.Document.Text[below.Start..below.End])}"} {part.Text}";
        }

        static List<(KdlPiece Piece, string Text)> Parts(GraphFile file)
        {
            // } // extract is not a person's comment.
            var closing = file.Items.Select(item => (Item: item, Comment: CommentBehind(file.Document, item.Node))).Where(pair => pair.Comment is { } comment && file.Document.Text[(comment.Start + 2)..comment.End].Trim() == InComment(pair.Item.Label)).Select(pair => pair.Comment!.Value.Start).ToHashSet();
            return file.Document.Pieces.Where(piece => piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment && !closing.Contains(piece.Start))
                .SelectMany(piece => file.Document.Text[piece.Start..piece.End].Split("//").Select(part => (piece, string.Join(' ', part.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))))).Where(part => part.Item2.Length > 0).ToList();
        }
    }

    /// <summary>What is in the first list more often than in the second. Of two that are alike, the later one counts as missing.</summary>
    static List<T> Missing<T>(IEnumerable<T> from, IEnumerable<T> to, Func<T, string> key, Func<T, string> otherKey)
    {
        var left = to.GroupBy(otherKey).ToDictionary(group => group.Key, group => group.Count());
        return from.Where(one => { var name = key(one); var count = left.GetValueOrDefault(name); left[name] = count - 1; return count <= 0; }).ToList();
    }
}
