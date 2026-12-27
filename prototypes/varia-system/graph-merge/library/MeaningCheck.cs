using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>
/// One check for every merge. It reads the merged file from the start and compares what everything in it means with what the three
/// files meant. It knows nothing about how the file was written, so it finds a fault of the merge as well as a name that is right on
/// each side and wrong in both together.
/// </summary>
sealed class MeaningCheck(Dictionary<string, Decision> decided, Dictionary<string, int> rules, Version origin, Version yours, Version theirs)
{
    readonly List<Question> questions = [];
    Version merged = null!;

    public List<Question> Compare(string text)
    {
        try { merged = new Version(text); }
        catch (Exception error) when (error is KdlException or GraphEditException) { return [new("merged", "The two versions do not fit together", "do not have this", "do not have this", $"The merged file could not be read: {error.Message}")]; }
        Version.AssignKeys([merged], origin, rules, decided.Keys);
        foreach (var one in decided.Values.Where(one => one.Exists)) CompareOne(one);
        foreach (var (key, element) in merged.ByKey) if (!decided.TryGetValue(key, out var one) || !one.Exists) New(element);
        CompareProblems();
        CompareSpelling();
        CompareSwitchedOff();
        CompareOrder();
        CompareComments();
        // A wire that is lost or changed is asked above. Only without that is a lost wait something of its own.
        WaitTable now = new(merged), was = new(origin);
        WaitTable[] sides = [new(yours), new(theirs)];
        CompareReading(now, sides);
        CompareSources(now, was, sides);
        if (questions.Count == 0) CompareWaiting(now, was, sides);
        return questions;
    }

    // --- Each thing ---

    void CompareOne(Decision one)
    {
        if (!merged.ByKey.TryGetValue(one.Key, out var now))
        {
            // A wire is known by what it waits for. If that name leads elsewhere now, the wire is not there any more.
            Ask(one, "", one.Head?.Meant, null);
            return;
        }
        if (one.Home != now.Parent?.Key) Ask(one, " home", null, null);
        if (one.Kind == ElementKind.Statement && one.Head!.Content != now.Head!.Content)
        {
            Ask(one, "", one.Head.Meant, now.Head);
            // It can be another line, whose name leads there now. Then its note is not a question of its own.
            return;
        }
        foreach (var name in one.Attributes.Keys.Union(now.Attributes.Keys))
            if (one.Attributes.GetValueOrDefault(name)?.Content != now.Attributes.GetValueOrDefault(name)?.Content) Ask(one, " " + name, one.Attributes.GetValueOrDefault(name)?.Meant, now.Attributes.GetValueOrDefault(name));
        if (one.Kind is ElementKind.File or ElementKind.Loose) return;
        if (one.Note?.Content != now.Note?.Content) Ask(one, " note", null, null);
        if ((one.Behind?.Content ?? "") != (now.Behind?.Content ?? "")) Ask(one, " comment", null, null);
        if (one.Close != null && !Version.IsSameClose(one.Close.Meant, now.Close)) Ask(one, " closing comment", null, null);
    }

    void Ask(Decision one, string part, Part? meant, Part? now)
    {
        var element = one.Named;
        var about = $"{(part.Length == 0 ? "" : $"The{part} of ")}{Merger.Name(element)}{(element.Kind == ElementKind.Item ? "" : $" of {Merger.Owner(element)}")}";
        // The first name that means something else now, if it is a name.
        var names = meant?.Entries.SelectMany(entry => entry.Readings).ToList() ?? [];
        var after = now?.Entries.SelectMany(entry => entry.Readings).ToList() ?? [];
        var at = Enumerable.Range(0, names.Count).FirstOrDefault(i => i >= after.Count || meant!.From!.Means(names[i]) != merged.Means(after[i]), -1);
        if (at < 0) { questions.Add(new(one.Key + part, Upper(about), Has(one.Mine), Has(one.Other), "The merged file would have something else there")); return; }
        questions.Add(new(one.Key + part, Upper(about), Means(one.Mine), Means(one.Other), $"In the merged file, {(at < after.Count ? $"{NameOf(after[at])} would mean {merged.Say(after[at].Meaning)}" : Lost())}"));

        // The wire is not there under what it waits for. So this says what its name leads to now.
        string Lost()
        {
            var name = new[] { one.Mine, one.Other }.Select(side => side?.Head is { } head && head.Content == meant!.Content ? head.Entries.SelectMany(entry => entry.Readings).ElementAtOrDefault(at) : null).OfType<GraphReading>().MinBy(reading => NameOf(reading), StringComparer.Ordinal);
            var owner = name == null ? null : merged.Graph.Items.FirstOrDefault(item => item.Id == name.Owner.Id);
            return name?.Use is { IsWire: true } && owner?.Parent != null ? $"{NameOf(name)} would mean {merged.Say(merged.Graph.Meaning(NameOf(name), owner.Parent, false))}" : "that name would mean something else";
        }
        string Has(Element? side) => side == null ? "do not have this" : side.Kind == ElementKind.File ? "have something there" : $"have {Merger.Quote(side)}";
        string Means(Element? side)
        {
            if (side == null) return "do not have this";
            var here = (part.Length == 0 ? side.Head : side.Attributes.GetValueOrDefault(part[1..]))?.Entries.SelectMany(entry => entry.Readings).ElementAtOrDefault(at);
            return here == null ? $"have {Merger.Quote(side)}" : $"mean {side.Version.Say(here.Meaning)} by {NameOf(here)}";
        }
    }

    static string NameOf(GraphReading reading) => reading.Use != null ? reading.Entry.Value.Text : $"the C# {reading.Entry.Value.Text}";
    static string Upper(string text) => char.ToUpperInvariant(text[0]) + text[1..];

    void New(Element element)
    {
        // It is one of those above, under the name that it leads to now.
        if (element.Kind == ElementKind.Statement && decided.Values.Any(one => one.Exists && one.Home == element.Parent!.Key && one.Kind == ElementKind.Statement && one.Named.Word == element.Word && !merged.ByKey.ContainsKey(one.Key))) return;
        questions.Add(new("new " + element.Key, $"{Upper(Merger.Name(element))} of {Merger.Owner(element)}", "do not have this", "do not have this", "The merged file would have it"));
    }

    // --- The whole graph ---

    /// <summary>A circle, two neighbours with one name, a wire that is not between neighbours: each side alone has none of it.</summary>
    void CompareProblems()
    {
        var known = yours.Graph.Problems.Concat(theirs.Graph.Problems).Select(problem => problem.Key).ToHashSet();
        foreach (var problem in merged.Graph.Problems.Where(problem => !known.Contains(problem.Key))) questions.Add(new("problem " + problem.Key, "The two versions do not fit together", "do not have this", "do not have this", problem.Text));
    }

    /// <summary>batch-size and batchSize are two names in the file and one in C#.</summary>
    void CompareSpelling()
    {
        var known = Twins(yours).Concat(Twins(theirs)).Select(twin => twin.Key).ToHashSet();
        foreach (var (key, names, scope) in Twins(merged).Where(twin => !known.Contains(twin.Key))) questions.Add(new("spelling " + key, $"The names {names} in {scope}", "do not have both", "do not have both", "In C# they are the same name"));

        static IEnumerable<(string Key, string Names, string Scope)> Twins(Version version) => version.Root.All.Where(element => element.Item?.HoldsItems == true).SelectMany(scope =>
            scope.Children.Where(child => child.Item?.Name != null || child.Kind == ElementKind.Statement && child.Word is "parameter" or "var" or "input").Select(child => child.Item?.Name ?? child.Node!.Arguments.FirstOrDefault()?.Value.Text ?? "").Distinct()
                .GroupBy(GraphFile.CodeName).Where(group => group.Count() > 1).Select(group => string.Join(" and ", group.Order(StringComparer.Ordinal))).Select(names => ($"{scope.Key} {names}", names, Merger.Name(scope))));
    }

    /// <summary>
    /// A step that /- switches off is only text. If one side switches it on and the other side changes something in it, the file would
    /// have it twice, once on and once off with that change.
    /// </summary>
    void CompareSwitchedOff()
    {
        HashSet<string> mine = OnAndOff(yours), other = OnAndOff(theirs);
        foreach (var id in OnAndOff(merged).Except(mine).Except(other)) questions.Add(new("switched off #" + id, $"{Upper(merged.Graph.Item(id).Word)} {merged.Graph.Item(id).Label}, which /- switched off", Has(yours, id), Has(theirs, id), "The merged file would have it twice, switched on and switched off"));

        static HashSet<string> OnAndOff(Version version) => version.Graph.Items.Select(item => item.Id).OfType<string>().Intersect(Off(version)).ToHashSet();
        static IEnumerable<string> Off(Version version) => version.Root.All.Select(element => element.Node).OfType<KdlNode>().Where(node => node.Disabled).SelectMany(Ids);
        static IEnumerable<string> Ids(KdlNode node) => node.Children.SelectMany(Ids).Concat(node.Property("id") is { } id ? [id.Value.Text] : []);
        static string Has(Version version, string id) => Off(version).Contains(id) ? "have it switched off" : version.Graph.Items.Any(item => item.Id == id) ? "have it switched on" : "do not have it";
    }

    /// <summary>The order of steps means nothing, but that of cases does, and that of columns may. New ones of both sides have no order between them.</summary>
    void CompareOrder()
    {
        foreach (var group in merged.Root.All.Where(element => element.Kind is ElementKind.Statement or ElementKind.Lane && !element.IsWire).GroupBy(element => (element.Parent!.Key, element.Word)).Where(group => group.Count() > 1))
        {
            var all = group.ToList();
            for (var i = 0; i < all.Count; i++)
                for (var j = i + 1; j < all.Count; j++)
                {
                    bool? was = Before(origin), mine = Before(yours), other = Before(theirs);
                    if (mine == null && other == null || (mine == null || other == null ? mine ?? other : mine == other ? mine : was == mine ? other : was == other ? mine : null) == true) continue;
                    var names = new[] { Merger.Name(all[i]), Merger.Name(all[j]) }.Order(StringComparer.Ordinal).ToArray();
                    questions.Add(new($"order {group.Key.Key} {group.Key.Word}", $"The order of {names[0]} and {names[1]} in {Merger.Owner(all[i])}", Has(mine), Has(other)));

                    bool? Before(Version version) => version.ByKey.TryGetValue(all[i].Key, out var one) && version.ByKey.TryGetValue(all[j].Key, out var next) ? one.At < next.At : null;
                    string Has(bool? before) => before == null ? "do not have both" : $"have {Merger.Name(before == true ? all[i] : all[j])} first";
                }
        }
    }

    /// <summary>
    /// Who reads a value of another step must wait for that step, and for its success. One side can take the wire away or change its
    /// condition because nothing needed it, while the other side adds a value that does.
    /// </summary>
    void CompareReading(WaitTable now, WaitTable[] sides)
    {
        var known = new[] { yours, theirs }.Zip(sides).Select(side => Reads(side.First, side.Second).ToLookup(read => read.Key, read => read.Waits)).ToArray();
        foreach (var (key, waits, reading) in Reads(merged, now).Where(read => read.Waits != Waiting.ForSuccess).DistinctBy(read => read.Key))
        {
            var before = known.Select(side => side[key].Any() ? side[key].First() : (Waiting?)null).ToArray();
            if (before.Any(side => side <= waits) || before.All(side => side == null)) continue;
            questions.Add(new("waits " + key, $"{Upper(reading.Statement.Name)} of {reading.Owner.Label} names {NameOf(reading)}", Say(before[0]), Say(before[1]), $"In the merged file, {reading.Owner.Label} does not wait for {(waits == Waiting.No ? "that step" : "the success of that step")} any more"));
        }

        static string Say(Waiting? waits) => waits switch { null => "do not have this there", Waiting.ForSuccess => "let it wait for the success of that step", Waiting.ForItsEnd => "let it wait for the end of that step", _ => "do not let it wait" };
    }

    /// <summary>
    /// The same name can stand for the same step or variable and still give another value: a loop is around the step now, or another
    /// step fills the variable. Whoever wrote the value saw where it came from.
    /// </summary>
    void CompareSources(WaitTable now, WaitTable was, WaitTable[] sides)
    {
        var before = new SourceTable(origin, was).All;
        Dictionary<string, (Source Source, GraphReading Reading)>[] known = [new SourceTable(yours, sides[0]).All, new SourceTable(theirs, sides[1]).All];
        foreach (var (key, (source, reading)) in new SourceTable(merged, now).All)
        {
            var all = known.Select(side => side.TryGetValue(key, out var one) ? one.Source : null).ToArray();
            // If the value is new, everyone who wrote it must get what he saw. Else it is enough that one side made it so.
            if (all.All(one => one == null) || (before.ContainsKey(key) ? all.Any(one => one?.Key == source.Key) : all.All(one => one == null || one.Key == source.Key))) continue;
            questions.Add(new("source " + key, $"What {NameOf(reading)} in {reading.Statement.Name} of {reading.Owner.Label} gives", Say(all[0]), Say(all[1]), $"In the merged file, it would give {source.Text}"));
        }

        static string Say(Source? source) => source == null ? "do not have this there" : $"let it give {source.Text}";
    }

    static IEnumerable<(string Key, Waiting Waits, GraphReading Reading)> Reads(Version version, WaitTable table)
    {
        foreach (var element in version.Root.All.Where(element => element.Head != null && element.Kind != ElementKind.Loose))
            foreach (var reading in element.Head!.Entries.SelectMany(entry => entry.Readings))
                if (reading.Use?.IsOrderWire != true && reading.Meaning is { Place: "", IsItem: false } meaning && table.Items.TryGetValue(meaning.Id, out var target))
                    yield return ($"{element.Key} {version.Means(reading)}", table.Between(target, reading.Owner), reading);
    }

    /// <summary>
    /// Most steps wait for another one without naming a value of it. A wait can lead over several wires, and each side can take away
    /// another one of them because the rest was enough. So what each two steps have to do with each other is merged here like
    /// everything else, and the merged file may not let a step wait for less than that.
    /// </summary>
    void CompareWaiting(WaitTable now, WaitTable was, WaitTable[] sides)
    {
        var lost = new Dictionary<(GraphItem Before, GraphItem After), (Waiting? Mine, Waiting? Other, Waiting Now)>();
        foreach (var (afterId, after) in now.Items)
            foreach (var (beforeId, before) in now.Items)
            {
                if (after == before || now.Between(before, after) is var waits && waits == Waiting.ForSuccess) continue;
                Waiting? In(WaitTable table) => table.Items.TryGetValue(beforeId, out var one) && table.Items.TryGetValue(afterId, out var other) ? table.Between(one, other) : null;
                Waiting? mine = In(sides[0]), other = In(sides[1]);
                if ((mine ?? 0) <= waits && (other ?? 0) <= waits) continue;
                var first = In(was);
                var expected = mine == null || other == null ? mine ?? other : mine == first ? other : other == first ? mine : mine < other ? mine : other;
                if (waits < expected) lost[(before, after)] = (mine, other, waits);
            }
        var behind = now.Items.Values.SelectMany(item => now.WiresOf(item).Select(from => (from, item))).ToLookup(wire => wire.from, wire => wire.item);

        // What stands behind a step that no longer waits does not wait either, and that is no question of its own.
        bool Follows((GraphItem Before, GraphItem After) pair) =>
            now.WiresOf(pair.After).Append(pair.After.Parent!).Any(one => lost.ContainsKey((pair.Before, one)))
            || pair.Before.Parent is { } holder && lost.ContainsKey((holder, pair.After)) || behind[pair.Before].Any(one => lost.ContainsKey((one, pair.After)));
        var own = lost.Keys.Where(pair => !Follows(pair)).ToList();
        // In a circle, which both sides can have, each one follows another one.
        foreach (var pair in own.Count > 0 ? own : [.. lost.Keys])
        {
            var (mine, other, waits) = lost[pair];
            string before = $"{pair.Before.Word} {pair.Before.Name}".TrimEnd(), after = $"{pair.After.Word} {pair.After.Name}".TrimEnd();
            questions.Add(new($"waits #{pair.After.Id} #{pair.Before.Id}", $"That {after} waits for {before}", Say(mine), Say(other), $"In the merged file, {after} does not wait for {(waits == Waiting.No ? "" : "the success of ")}{before} any more"));
        }

        static string Say(Waiting? waits) => waits switch { null => "do not have both", Waiting.ForSuccess => "let it wait for its success", Waiting.ForItsEnd => "let it wait for its end", _ => "do not let it wait" };
    }

    /// <summary>A comment can also stand inside a line, where another change of the same line would take it away.</summary>
    void CompareComments()
    {
        ILookup<string, string> was = All(origin), mine = All(yours), other = All(theirs), now = All(merged);
        foreach (var comment in mine.Concat(other).Select(group => group.Key).Distinct().Order(StringComparer.Ordinal))
        {
            int a = was[comment].Count(), b = mine[comment].Count(), c = other[comment].Count();
            if (now[comment].Count() < Math.Min(b + c - a, Math.Max(b, c))) questions.Add(new("comment " + comment, $"The comment {comment}", Has(b), Has(c), "The merged file would not have it any more"));
        }

        static ILookup<string, string> All(Version version) => version.Comments.ToLookup(comment => comment);
        static string Has(int count) => count == 0 ? "do not have it" : "have it";
    }
}
