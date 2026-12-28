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
        TellTwinsApart();
        foreach (var one in decided.Values.Where(one => one.Exists)) CompareOne(one);
        foreach (var (key, element) in merged.ByKey) if (!decided.TryGetValue(key, out var one) || !one.Exists) New(element);
        // A wire that is lost or changed is asked above. Only without that is a lost wait something of its own.
        WaitTable now = new(merged), was = new(origin);
        WaitTable[] sides = [new(yours), new(theirs)];
        CompareProblems();
        CompareCircles(now, sides);
        CompareSpelling();
        CompareSwitchedOff();
        CompareOrder();
        CompareComments();
        CompareReading(now, sides);
        SourceTable values = new(merged, now), before = new(origin, was);
        SourceTable[] known = [new(yours, sides[0]), new(theirs, sides[1])];
        CompareSources(values, before, known);
        if (questions.Count == 0) CompareBehind(now, values, before, known);
        if (questions.Count == 0) CompareAround();
        if (questions.Count == 0) CompareLevels();
        if (questions.Count == 0) CompareWaiting(now, was, sides);
        if (questions.Count > 0) return questions;
        RunTable runs = new(merged), first = new(origin);
        RunTable[] others = [new(yours), new(theirs)];
        CompareRuns(now, was, sides, runs, first, others);
        if (questions.Count == 0) CompareValues(now, values, before, known, runs, first, others);
        if (questions.Count == 0) ComparePairs(new(merged), new(origin), new(yours), new(theirs));
        return questions;
    }

    /// <summary>
    /// Each side can change another line so that both say the same now. Then only their notes and comments tell which one is which, and
    /// their keys may have come out the other way round.
    /// </summary>
    void TellTwinsApart()
    {
        foreach (var twins in merged.ByKey.Values.Where(one => one.Kind == ElementKind.Statement && one.Children.Count == 0).GroupBy(one => (one.Parent!.Key, one.Head!.Content)).Where(group => group.Count() > 1).Select(group => group.ToList()).ToList())
        {
            List<Element> open = [.. twins];
            List<string> keys = [.. twins.Select(one => one.Key)];
            foreach (var key in keys.ToList()) if (decided.GetValueOrDefault(key) is { } like && open.Find(one => one.Note?.Content == like.Note?.Content && (one.Behind?.Content ?? "") == (like.Behind?.Content ?? "")) is { } same) Give(key, same);
            foreach (var key in keys.ToList()) Give(key, open[0]);

            void Give(string key, Element one)
            {
                keys.Remove(key);
                open.Remove(one);
                one.Key = key;
                merged.ByKey[key] = one;
            }
        }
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
        questions.Add(new(one.Key + part, Upper(about), Means(one.Mine), Means(one.Other), $"In the merged file, {(at < after.Count ? $"{NameOf(after[at])} would mean {Now(names[at].Meaning, after[at].Meaning)}" : Lost())}"));

        // The step can be the same one, and only its output is gone.
        string Now(GraphMeaning? was, GraphMeaning? is_) => was != null && was == is_ && !merged.Say(is_).StartsWith("the output", StringComparison.Ordinal) ? $"an output that {merged.Say(is_)} does not have" : merged.Say(is_);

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
    static string Called(GraphItem item) => $"{item.Word} {item.Name}".TrimEnd();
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

    /// <summary>A step can also wait for itself over a Stage, where the reader of S0-05 sees no circle of wires.</summary>
    void CompareCircles(WaitTable now, WaitTable[] sides)
    {
        var found = now.InCircle.Except(sides[0].InCircle).Except(sides[1].InCircle).Order(StringComparer.Ordinal).ToList();
        if (found.Count == 0 || questions.Exists(question => question.Key.StartsWith("problem circle", StringComparison.Ordinal))) return;
        questions.Add(new("circle " + string.Join(", ", found), "The two versions do not fit together", "do not have this", "do not have this", $"{Upper(string.Join(", ", found.Select(id => Called(now.Items[id]))))} would wait for each other, so none of them could begin"));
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

        // The same for a setting. It is known by its word, and by its first value too where a step can have several.
        Dictionary<string, Element> now = Settings(merged), yes = Settings(yours), no = Settings(theirs);
        foreach (var (key, setting) in now.Where(one => !yes.ContainsKey(one.Key) && !no.ContainsKey(one.Key)))
            questions.Add(new("switched off " + key, $"{Upper(Merger.Name(setting))} of {Merger.Owner(setting)}, which /- switched off", Wrote(yours, setting), Wrote(theirs, setting), "The merged file would have it twice, switched on and switched off"));

        static Dictionary<string, Element> Settings(Version version) => version.Root.All.Where(element => element.Kind == ElementKind.Statement && IsOff(element.Parent!, element)).DistinctBy(KeyOf).ToDictionary(KeyOf);
        static bool IsOff(Element holder, Element setting) => holder.Children.Exists(child => child is { Kind: ElementKind.Loose, Node: { } node } && Line(node) == Line(setting.Node!));
        static string KeyOf(Element setting) => $"{setting.Parent!.Key} {Line(setting.Node!)}";
        static string Line(KdlNode node) => node.Name + (Version.CanRepeat(node.Name) ? " " + node.Arguments.FirstOrDefault()?.Value.Text : "");
        static string Wrote(Version version, Element setting)
        {
            var all = version.ByKey.GetValueOrDefault(setting.Parent!.Key)?.Children.Where(child => child.Kind is ElementKind.Statement or ElementKind.Loose && child.Node is { } node && Line(node) == Line(setting.Node!)).ToList() ?? [];
            return all.Count == 0 ? "do not have it" : "have " + string.Join(" and ", all.Select(Merger.Quote));
        }

        static HashSet<string> OnAndOff(Version version) => version.Graph.Items.Select(item => item.Id).OfType<string>().Intersect(Off(version)).ToHashSet();
        static IEnumerable<string> Off(Version version) => version.Root.All.Select(element => element.Node).OfType<KdlNode>().Where(node => node.Disabled).SelectMany(Ids);
        static IEnumerable<string> Ids(KdlNode node) => node.Children.SelectMany(Ids).Concat(node.Property("id") is { } id ? [id.Value.Text] : []);
        static string Has(Version version, string id) => Off(version).Contains(id) ? "have it switched off" : version.Graph.Items.Any(item => item.Id == id) ? "have it switched on" : "do not have it";
    }

    /// <summary>
    /// The order of steps means nothing, but that of cases does, and that of columns may. If each side adds one at the same place, nobody
    /// has said which one comes first. For some settings, such as bind, that does not matter.
    /// </summary>
    void CompareOrder()
    {
        foreach (var group in merged.Root.All.Where(element => element.Kind is ElementKind.Statement or ElementKind.Lane && !element.IsWire).GroupBy(element => (element.Parent!.Key, element.Word)).Where(group => group.Count() > 1))
        {
            var all = group.ToList();
            for (var i = 0; i < all.Count; i++)
                for (var j = i + 1; j < all.Count; j++)
                {
                    bool? was = Before(origin), mine = Before(yours), other = Before(theirs);
                    if (mine == null && other == null && (Version.HasNoOrder(all[i]) || all[(i + 1)..j].Exists(between => yours.ByKey.ContainsKey(between.Key) && theirs.ByKey.ContainsKey(between.Key)))) continue;
                    if ((mine == null || other == null ? mine ?? other : mine == other ? mine : was == mine ? other : was == other ? mine : null) == true) continue;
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
    void CompareSources(SourceTable now, SourceTable was, SourceTable[] known)
    {
        foreach (var (key, (source, reading, _, _, _)) in now.All)
        {
            var all = known.Select(side => side.All.GetValueOrDefault(key)?.Source).ToArray();
            // If the value is new, everyone who wrote it must get what he saw. Else it is enough that one side made it so.
            if (all.All(one => one == null) || (was.All.ContainsKey(key) ? all.Any(one => one?.Key == source.Key) : all.All(one => one == null || one.Key == source.Key))) continue;
            questions.Add(new("source " + key, $"What {NameOf(reading)} gives to {reading.Statement.Name} of {reading.Owner.Label}", Say(all[0]), Say(all[1]), $"In the merged file, it would give {source.Text}"));
        }

        static string Say(Source? source) => source == null ? "do not have this there" : $"let it give {source.Text}";
    }

    /// <summary>
    /// A line can get the same value over another way. One side lets a line read s.big and no longer x.rows, because x only read s.big. The
    /// other side lets x read s.small, so that the line gets that. Each line is as its author wrote it, and what the second one changed is gone
    /// for the first one. So for each line, everything behind its value is compared. What one side took away may not be there any more.
    /// </summary>
    void CompareBehind(WaitTable items, SourceTable now, SourceTable was, SourceTable[] known)
    {
        var lost = new Dictionary<string, (HashSet<string> From, HashSet<string> Over)>();
        foreach (var line in now.Lines)
        {
            var (from, over) = now.Behind(line);
            from.IntersectWith(was.Behind(line).From);
            from.ExceptWith(known[0].Behind(line).From.Intersect(known[1].Behind(line).From).ToList());
            if (from.Count > 0) lost[line] = (from, over);
        }
        // What stands behind such a line gets it from there, and that is no question of its own.
        foreach (var (line, (from, over)) in lost.Where(one => !one.Value.Over.Any(before => lost.TryGetValue(before, out var other) && !other.Over.Contains(one.Key))))
        {
            var element = merged.ByKey[line];
            // If a step is one of them, what is read of it says no more.
            var gone = from.Where(one => one.IndexOf('|') is var at && (at < 0 || !from.Contains(one[..at]))).Order(StringComparer.Ordinal).ToList();
            HashSet<string> mine = known[0].Behind(line).From, other = known[1].Behind(line).From;
            questions.Add(new("behind " + line, $"Where {(element.Kind == ElementKind.Item ? Merger.Name(element) : $"{Merger.Name(element)} of {Merger.Owner(element)}")} gets its value from", Say(mine), Say(other), $"In the merged file, it still comes from {Names(gone)}"));

            string Say(HashSet<string> side) => gone.Where(side.Contains).ToList() is { Count: > 0 } there ? $"let it come from {Names(there)}" : $"do not let it come from {Names(gone)} any more";
        }

        string Names(List<string> all) => string.Join(" and ", all.Select(one =>
        {
            var parts = one.Split('|');
            var name = items.Items.TryGetValue(parts[0].TrimStart('#'), out var step) ? Called(step) : parts[0][(parts[0].LastIndexOf('/') + 1)..];
            return parts.Length > 1 && parts[1].Length > 0 ? $"{parts[1].TrimStart('.')} of {name}" : name;
        }));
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
    /// everything else, and the merged file may not let a step wait for less than that. It may not let it wait for more either, if a side
    /// took a wait away: the other side can have written the same wait in another line, such as around a new container.
    /// </summary>
    void CompareWaiting(WaitTable now, WaitTable was, WaitTable[] sides)
    {
        Dictionary<(GraphItem Before, GraphItem After), (Waiting? Mine, Waiting? Other, Waiting Now)> lost = [], kept = [];
        foreach (var (afterId, after) in now.Items)
            foreach (var (beforeId, before) in now.Items)
            {
                if (after == before) continue;
                var waits = now.BetweenIfRun(before, after);
                // Where one of them holds the other one, neither waits.
                Waiting? In(WaitTable table) => table.Items.TryGetValue(beforeId, out var one) && table.Items.TryGetValue(afterId, out var other) && !one.Contains(other) && !other.Contains(one) ? table.BetweenIfRun(one, other) : null;
                Waiting? mine = In(sides[0]), other = In(sides[1]);
                if (mine == waits && other == waits) continue;
                var first = In(was);
                var expected = mine == null || other == null ? mine ?? other : mine == first ? other : other == first ? mine : mine < other ? mine : other;
                if (waits < expected) lost[(before, after)] = (mine, other, waits);
                if (waits > expected && (mine < first || other < first)) kept[(before, after)] = (mine, other, waits);
            }
        var behind = now.Items.Values.SelectMany(item => now.WiresOf(item).Select(from => (from, item))).ToLookup(wire => wire.from, wire => wire.item);

        foreach (var (pair, mine, other, waits) in Own(lost)) Add(pair, mine, other, waits == Waiting.ForSuccessIfRun ? $"also runs if {Called(pair.Before)} is left out" : $"does not wait for {(waits == Waiting.No ? "" : "the success of ")}{Called(pair.Before)} any more");
        foreach (var (pair, mine, other, waits) in Own(kept)) Add(pair, mine, other, $"still waits for {(waits == Waiting.ForItsEnd ? "" : "the success of ")}{Called(pair.Before)}");

        // What stands behind a step that waits for less or for more does so too, and that is no question of its own.
        IEnumerable<((GraphItem Before, GraphItem After) Pair, Waiting? Mine, Waiting? Other, Waiting Now)> Own(Dictionary<(GraphItem Before, GraphItem After), (Waiting? Mine, Waiting? Other, Waiting Now)> all)
        {
            // A container waits for whatever a step in it waits for, before a step behind the container can begin.
            var inside = new HashSet<(GraphItem Before, GraphItem Holder)>();
            foreach (var (before, after) in all.Keys) for (var at = after; at != null && inside.Add((before, at)); at = at.Parent) { }
            bool Follows((GraphItem Before, GraphItem After) pair) =>
                all.ContainsKey((pair.Before, Holder(pair.After))) || now.WiresOf(pair.After).Any(one => inside.Contains((pair.Before, one)))
                || all.ContainsKey((Holder(pair.Before), pair.After)) || behind[pair.Before].Any(one => all.ContainsKey((one, pair.After)));
            var own = all.Keys.Where(pair => !Follows(pair)).ToList();
            // In a circle, which both sides can have, each one follows another one.
            return (own.Count > 0 ? own : [.. all.Keys]).Select(pair => (pair, all[pair].Mine, all[pair].Other, all[pair].Now));
        }

        void Add((GraphItem Before, GraphItem After) pair, Waiting? mine, Waiting? other, string what) =>
            questions.Add(new($"waits #{pair.After.Id} #{pair.Before.Id}", $"That {Called(pair.After)} waits for {Called(pair.Before)}", Say(mine), Say(other), $"In the merged file, {Called(pair.After)} {what}"));

        // A lane is no step of its own here.
        static GraphItem Holder(GraphItem item) { do item = item.Parent!; while (item.IsLane); return item; }
        static string Say(Waiting? waits) => waits switch { null => "do not have both", Waiting.ForSuccess => "let it wait for its success", Waiting.ForSuccessIfRun => "let it wait for its success, if it is not left out", Waiting.ForItsEnd => "let it wait for its end", _ => "do not let it wait" };
    }

    /// <summary>
    /// A container can do more than hold its steps: it repeats them, runs them on a condition, or lets them succeed only together. So what
    /// stands around each step is merged here piece by piece, and the merged file must have the same around it. Else one side made a
    /// transaction of two steps, and the other side had put one of them somewhere else.
    /// </summary>
    void CompareAround()
    {
        // One thing that a container does, by the container and the place of it there, in each of its forms. A form that only a rename
        // elsewhere made different is the same one: its text or its meaning is as before.
        var forms = new Dictionary<string, List<(HashSet<string> Texts, HashSet<string> Meanings)>>();
        Dictionary<string, Dictionary<string, string>> was = All(origin), mine = All(yours), other = All(theirs), now = All(merged);
        var lost = new List<(Element Step, string Key)>();
        foreach (var step in merged.ByKey.Values.Where(element => now.ContainsKey(element.Key)))
        {
            // If both put it into the same place, each one saw what the other one did.
            string? Place(Version version) => version.ByKey.GetValueOrDefault(step.Key)?.Parent!.Key;
            if (Place(yours) == Place(theirs) && Place(yours) != Place(origin)) continue;
            bool? In(Dictionary<string, Dictionary<string, string>> all, string key) => all.GetValueOrDefault(step.Key)?.ContainsKey(key);
            foreach (var key in new[] { mine, other, now }.SelectMany(all => all.GetValueOrDefault(step.Key)?.Keys ?? Enumerable.Empty<string>()).Distinct())
                if (Expected(In(was, key), In(mine, key), In(other, key)) != In(now, key)) lost.Add((step, key));
        }
        // What is in a container goes along with it.
        foreach (var group in lost.Where(one => !lost.Exists(outer => outer.Key == one.Key && outer.Step == Holder(one.Step))).GroupBy(one => one.Step))
        {
            questions.Add(new("around " + group.Key.Key, $"What is around {Merger.Name(group.Key)}", Say(mine), Say(other), $"In the merged file, it would {(Around(now) is { Length: > 0 } around ? "run " + around : "not run there")}"));

            string Say(Dictionary<string, Dictionary<string, string>> all) => !all.ContainsKey(group.Key.Key) ? "do not have it" : Around(all) is { Length: > 0 } around ? "let it run " + around : "do not let it run there";
            string Around(Dictionary<string, Dictionary<string, string>> all)
            {
                var said = group.Select(one => all[group.Key.Key].GetValueOrDefault(one.Key)).OfType<string>().Distinct().Order(StringComparer.Ordinal).ToList();
                return string.Join(" and ", said.Where(one => !said.Exists(more => more.Length > one.Length && more.StartsWith(one, StringComparison.Ordinal))));
            }
        }

        static Element? Holder(Element step) { var at = step.Parent; while (at != null && at.Kind != ElementKind.Item) at = at.Parent; return at; }

        Dictionary<string, Dictionary<string, string>> All(Version version) =>
            version.ByKey.Values.Where(element => element is { Kind: ElementKind.Item, Item.IsRoot: false }).ToDictionary(element => element.Key, element =>
            {
                var around = new Dictionary<string, string>();
                for (var at = element.Parent; at is { Item.IsRoot: false }; at = at.Parent) foreach (var (key, text, meaning, said) in Does(at)) around.TryAdd($"{at.Key} {key} {Form($"{at.Key} {key}", text, meaning)}", said);
                return around;
            });

        int Form(string key, string text, string meaning)
        {
            if (!forms.TryGetValue(key, out var all)) forms[key] = all = [];
            var at = all.FindIndex(form => form.Texts.Contains(text) || form.Meanings.Contains(meaning));
            if (at < 0) { at = all.Count; all.Add(([], [])); }
            all[at].Texts.Add(text);
            all[at].Meanings.Add(meaning);
            return at;
        }

        // What it does with the steps in it, each thing by itself.
        static IEnumerable<(string Key, string Text, string Meaning, string Said)> Does(Element box)
        {
            if (box.Kind == ElementKind.Lane) { yield return ("", "", "", $"in {box.Word} of {Merger.Owner(box)}"); yield break; }
            var name = Merger.Name(box);
            if (box.Word != "sequence") yield return ("word", box.Word, box.Word, $"in {name}");
            foreach (var (key, part) in box.Attributes.Where(attribute => attribute.Key is not ("word" or "name" or "title" or "id"))) yield return ($"{key} =", part.Raw, part.Content, $"in {name} with {part.Raw}");
            foreach (var setting in Merger.HowItRuns(box)) yield return (setting.Key, setting.Children.Count == 0 ? setting.Head!.Raw : setting.Signature, setting.Signature, $"in {name} with {Merger.Quote(setting)}");
            if (Merger.HasCatch(box)) yield return ("catch", "", "", $"in {name} with a catch");
        }
    }

    /// <summary>
    /// A condition, a loop, a transaction, a time limit, a connection or a catch works on a step from any level: the step itself, or any
    /// container around it. So what a step has of one kind is merged here as one thing, wherever it stands. There is a question if
    /// each side took away or changed another one of two, if both took one away and only one of them put something in its place, or if a
    /// side took something away that is still there from another level.
    /// </summary>
    void CompareLevels()
    {
        var lost = new HashSet<(string Step, string Kind)>();
        var found = new List<(string Step, string Name, string Kind, string Mine, string Other, string Now)>();
        foreach (var step in merged.Root.All.Where(element => element is { Kind: ElementKind.Item, Item.IsRoot: false }))
        {
            if (!origin.ByKey.TryGetValue(step.Key, out var old) || !yours.ByKey.TryGetValue(step.Key, out var mine) || !theirs.ByKey.TryGetValue(step.Key, out var other)) continue;
            List<Level> before = LevelsOf(old), after = LevelsOf(step), a = LevelsOf(mine), b = LevelsOf(other);
            foreach (var kind in after.Concat(before).Select(level => level.Kind).Distinct())
            {
                List<Level> was = Of(before), now = Of(after), my = Of(a), its = Of(b);
                List<Level> myOld = Without(was, my), itsOld = Without(was, its), myNew = Without(my, was), itsNew = Without(its, was);
                var isEachAnother = myOld.Exists(one => !itsOld.Exists(one.IsAt)) && itsOld.Exists(one => !myOld.Exists(one.IsAt));
                // Each side can also have it from another level than before, which counts for Keep going, where only the next level is seen.
                var isGone = my.Count > 0 && its.Count > 0 && now.Count == 0;
                // Both took the same one away, and only one side put something in its place. What it changed on another level is a change of its own.
                var isReplaced = myOld.Exists(one => itsOld.Exists(one.IsAt))
                    && Without(myNew, itsNew).Concat(Without(itsNew, myNew)).Any(one => now.Exists(one.IsSame) && was.TrueForAll(level => !level.IsAt(one) || myOld.Exists(level.IsAt) && itsOld.Exists(level.IsAt)));
                var isStillThere = was.Exists(one => now.Exists(one.SaysSame) && my.Exists(one.SaysSame) != its.Exists(one.SaysSame));
                // A loop in the same loop repeats the step for each item twice over, and neither side did that.
                var isDoubled = kind is "loop" or "retry" && myNew.Exists(one => now.Exists(one.IsSame) && !its.Exists(one.IsAt) && itsNew.Exists(two => two.SaysSame(one) && now.Exists(two.IsSame) && !my.Exists(two.IsAt)));
                if (!isEachAnother && !isGone && !isReplaced && !isStillThere && !isDoubled) continue;
                lost.Add((step.Key, kind));
                var isInside = false;
                for (var at = step.Parent; at != null; at = at.Parent) isInside |= lost.Contains((at.Key, kind));
                if (!isInside) found.Add((step.Key, Merger.Name(step), kind, Say(myOld, myNew, my), Say(itsOld, itsNew, its), $"In the merged file, there is {(now.Count == 0 ? "none any more, neither in it nor around it" : (isEachAnother ? "only " : isDoubled ? "" : "still ") + string.Join(" and ", now.Select(level => level.Said)))}"));

                List<Level> Of(List<Level> all) => [.. all.Where(level => level.Kind == kind)];
                static List<Level> Without(List<Level> all, List<Level> those) => [.. all.Where(level => !those.Exists(level.IsSame))];
                static string Say(List<Level> old, List<Level> added, List<Level> side)
                {
                    var said = old.Select(level => side.Find(level.IsAt) is { } changed ? $"changed {level.Said} to {changed.Said}" : $"took away {level.Said}")
                        .Concat(added.Where(level => !old.Exists(level.IsAt)).Select(level => $"put {level.Said} there")).ToList();
                    return said.Count == 0 ? "did not change it" : string.Join(" and ", said);
                }
            }
        }
        // For all steps of a container it is one question.
        foreach (var same in found.GroupBy(one => (one.Kind, one.Mine, one.Other, one.Now)))
        {
            var steps = same.OrderBy(one => one.Step, StringComparer.Ordinal).ToList();
            questions.Add(new($"level {string.Join(' ', steps.Select(one => one.Step))} {same.Key.Kind}", $"The {same.Key.Kind} for {string.Join(" and ", steps.Select(one => one.Name))}", same.Key.Mine, same.Key.Other, same.Key.Now));
        }
    }

    /// <summary>One thing that works on a step, and the container, lane or step that has it. A rename elsewhere changes only its text or only its meaning.</summary>
    sealed record Level(string Kind, string Word, Element Owner, string Text, string Meaning, string Said)
    {
        public bool IsAt(Level other) => Kind == other.Kind && Word == other.Word && Owner.Key == other.Owner.Key;
        public bool IsSame(Level other) => IsAt(other) && SaysSame(other);
        /// <summary>The same thing, also on another level.</summary>
        public bool SaysSame(Level other) => Text == other.Text || Meaning == other.Meaning;
    }

    static List<Level> LevelsOf(Element step)
    {
        var all = new List<Level>();
        Element? lane = null, box = step.Parent;
        while (box is { Kind: not ElementKind.Item, Parent: not null }) box = box.Parent;
        for (var at = step; at != null; at = at.Parent)
        {
            if (at.Kind == ElementKind.Lane) lane = at;
            // In its catch, a step runs only after a failure.
            if (at is { Kind: ElementKind.Lane, Word: "catch" }) all.Add(new("condition", "catch", at, "", "", $"catch of {Merger.Owner(at)}"));
            if (at.Kind != ElementKind.Item) continue;
            var parts = at.Attributes.Where(part => part.Key is not ("name" or "title" or "id")).OrderBy(part => part.Key, StringComparer.Ordinal).ToList();
            // Which case it is in belongs to the condition of a switch.
            var choice = lane == null ? "" : Merger.Quote(lane);
            string[] kinds = at.Word switch { "if" or "switch" => ["condition"], "while" => ["condition", "loop"], "for" or "for-each" => ["loop"], _ => [] };
            foreach (var kind in kinds)
                all.Add(new(kind, kind, at, choice + string.Join(' ', parts.Select(part => part.Value.Raw)), choice + string.Join(' ', parts.Select(part => part.Value.Content)), Merger.Quote(at) + (choice.Length > 0 ? " with " + choice : "")));
            // A setting can also stand in the first line.
            if (kinds.Length == 0) foreach (var (word, part) in parts.Where(part => part.Key != "word")) all.Add(new(KindOf(word), word, at, part.Raw, part.Content, $"{part.Raw} of {Merger.Name(at)}"));
            // Keep going does not reach into a container in the container, so only the next one counts. What has a name is not there twice.
            foreach (var setting in Merger.HowItRuns(at))
                if ((setting.Word != "keep-going" || at == box) && !Version.HasNoOrder(setting)) all.Add(new(KindOf(setting.Word), setting.Word, at, setting.Children.Count == 0 ? setting.Head!.Raw : setting.Signature, setting.Children.Count == 0 ? setting.Head!.Content : setting.Signature, $"{Merger.Quote(setting)} of {Merger.Name(at)}"));
            if (Merger.HasCatch(at)) all.Add(new("catch", "catch", at, "", "", $"catch of {Merger.Name(at)}"));
            lane = null;
        }
        return all;

        // One transaction also keeps one connection, so each of the two can be there because of the other one.
        static string KindOf(string word) => word == "keep-one-connection" ? "one-transaction" : word;
    }

    /// <summary>
    /// A wire also says when a step runs at all. log runs after a failure, and alarm after log. If one side lets log run always, and the
    /// other side relied on it, alarm would run each time. So this plays the graphs through, once without a failure and once with each step
    /// failing. The merged file may not run a step where nobody let it run, and without a failure it may not leave one out either. After a
    /// failure, it may not leave out a step that someone let run behind the one that failed, or one that both let run for sure, such as by
    /// Keep going. Other steps need not start then, and one that only waits for more than before is no question.
    /// </summary>
    void CompareRuns(WaitTable behind, WaitTable before, WaitTable[] sides, RunTable now, RunTable was, RunTable[] others)
    {
        var (mine, other) = (others[0], others[1]);
        var ids = now.Numbers.Keys.Order(StringComparer.Ordinal).ToList();
        var asked = new HashSet<string>();
        foreach (var fails in Failures(now))
        {
            // Where one holds the other one, neither is behind the other. And what does not run there cannot fail there.
            bool IsBehind(string id, End[] all, RunTable table, WaitTable waits) => Failing(table, fails, behind) is { } from && RunTable.Runs(all[table.Numbers[from]]) && table.Numbers.TryGetValue(id, out var number) && RunTable.Runs(all[number]) && waits.Items[from] is var one && waits.Items[id] is var step && !one.Contains(step) && !step.Contains(one) && waits.Between(one, step) != Waiting.No;
            End[] runs = Run(now, fails, behind), a = Run(was, fails, behind), b = Run(mine, fails, behind), c = Run(other, fails, behind);
            var lost = new Dictionary<string, (bool? Mine, bool? Other)>();
            // Who does not have what fails has nothing to say.
            Surely? How(string id, End[] all, RunTable table, WaitTable waits) =>
                fails == null || !table.Numbers.TryGetValue(id, out var number) || Failing(table, fails, behind) is not { } from ? null : !RunTable.Runs(all[number]) ? Surely.No : table.IsSure(waits.Items[id], waits.Items[from], waits) switch { true => Surely.Yes, false => Surely.IfBegun, _ => null };
            foreach (var id in ids.Where(id => id != fails))
            {
                bool? In(End[] all, RunTable table) => table.Numbers.TryGetValue(id, out var number) ? RunTable.Runs(all[number]) : null;
                bool? my = In(b, mine), its = In(c, other);
                var isNow = RunTable.Runs(runs[now.Numbers[id]]);
                var expected = Expected(In(a, was), my, its);
                if (expected != null && expected != isNow && (isNow || fails == null || IsBehind(id, b, mine, sides[0]) || IsBehind(id, c, other, sides[1]))) lost[id] = (my, its);
                else if (expected == true && How(id, runs, now, behind) is { } sure and not Surely.Yes)
                {
                    Surely? first = How(id, a, was, before), mySure = How(id, b, mine, sides[0]), itsSure = How(id, c, other, sides[1]);
                    // A new step in a container that keeps going no longer is a question about the container. For the whole graph it is none.
                    if (sure == Surely.IfBegun && (mySure == null || itsSure == null)) continue;
                    if ((mySure == null || itsSure == null ? mySure ?? itsSure : mySure == first ? itsSure : itsSure == first || mySure < itsSure ? mySure : itsSure) == Surely.Yes) lost[id] = (my, its);
                }
            }
            // What stands behind such a step, or in it, is no question of its own.
            foreach (var (id, (my, its)) in lost)
            {
                var item = behind.Items[id];
                if (behind.WiresOf(item).Append(item.Parent!).Any(one => one.Id is { } from && lost.ContainsKey(from)) && lost.Keys.Any(one => !behind.WiresOf(behind.Items[one]).Append(behind.Items[one].Parent!).Any(before => before.Id is { } from && lost.ContainsKey(from)))) continue;
                if (!asked.Add(id)) continue;
                string step = Called(item), when = When(fails, behind);
                string Say(bool? run, Surely? how) => run switch { null => "do not have this", false => $"do not let it run {when}", _ => how == Surely.IfBegun ? $"let it run {when} {Only(item)}" : $"let it run {when}" };
                var isRun = RunTable.Runs(runs[now.Numbers[id]]);
                questions.Add(new("runs #" + id, $"When {step} runs", Say(my, How(id, b, mine, sides[0])), Say(its, How(id, c, other, sides[1])), $"In the merged file, {step} {(isRun ? "runs" : "does not run")} {when}{(isRun && How(id, runs, now, behind) == Surely.IfBegun ? " " + Only(item) : "")}"));
            }
        }
    }

    static string Only(GraphItem step) => step.IsLoop ? "only for the items that have begun by then" : "only if it has begun by then";

    /// <summary>Where a file does not have the step that fails, what the merged file has around it fails there. Without such a thing, nothing does.</summary>
    static string? Failing(RunTable table, string? fails, WaitTable merged)
    {
        for (var at = fails == null ? null : merged.Items[fails]; at != null; at = at.Parent) if (at.Id != null && table.Numbers.ContainsKey(at.Id)) return at.Id;
        return null;
    }

    /// <summary>No failure, and then each step that runs by itself. One that does not, such as a step in a catch, cannot be the only one that fails.</summary>
    static List<string?> Failures(RunTable merged)
    {
        var ends = merged.Play(null);
        return [null, .. merged.Numbers.Where(one => RunTable.Runs(ends[one.Value])).Select(one => one.Key).Order(StringComparer.Ordinal)];
    }

    static End[] Run(RunTable table, string? fails, WaitTable merged) => table.Play(Failing(table, fails, merged) is { } id ? table.Numbers[id] : null);
    static string When(string? fails, WaitTable merged) => fails == null ? "if nothing fails" : $"if {Called(merged.Items[fails])} fails";

    /// <summary>
    /// A name can lead to the same step as before, the reader can wait for it, and still there is nothing to read: the step was not
    /// chosen, or it failed and a new catch took the error. So for every value, what it finds is compared too, once without a failure and
    /// once with each step failing. A variable has what the last step before the reader put there, of those that did succeed.
    /// </summary>
    void CompareValues(WaitTable items, SourceTable now, SourceTable was, SourceTable[] known, RunTable runs, RunTable first, RunTable[] others)
    {
        var all = Failures(runs);
        foreach (var (key, value) in now.All)
        {
            Value? old = was.Find(key), mine = known[0].Find(key), other = known[1].Find(key);
            if (mine == null && other == null) continue;
            foreach (var fails in all)
            {
                if (now.Found(value, value, runs, Run(runs, fails, items)) is not { } found || found == SourceTable.There) continue;
                string? a = In(was, old, first, fails), b = In(known[0], mine, others[0], fails), c = In(known[1], other, others[1], fails);
                bool my = IsRight(0, mine, b), its = IsRight(1, other, c);
                // If the value is new, everyone who wrote it must find what he saw. Else what one side changed counts. If one lets nobody
                // fill a variable any more, and the other one another step, that is a question too.
                if (mine == null ? its : other == null ? my : old == null ? my && its : b == a ? its : c == a ? my : (my || its) && (b == "by ") == (c == "by ")) continue;
                var reader = value.Reading.Owner;
                questions.Add(new("value " + key, $"What {NameOf(value.Reading)} gives to {value.Reading.Statement.Name} of {reader.Label} {When(fails, items)}", Say(mine, b), Say(other, c), $"In the merged file, {Called(reader)} {(value.IsAtEnd ? "ends well" : "runs")} then, and {Told(found)}"));
                break;

                // Where nobody read it then, a step must have succeeded, and a variable may have what it can have there otherwise too.
                bool IsRight(int side, Value? there, string? finds) => there != null && (finds != null ? finds == found : !IsNone(found) && all.Exists(one => In(known[side], there, others[side], one) == found));
            }

            static bool IsNone(string finds) => finds.StartsWith(SourceTable.None, StringComparison.Ordinal);
            string? In(SourceTable side, Value? one, RunTable table, string? fails) => one == null ? null : side.Found(one, value, table, Run(table, fails, items));
            string Say(Value? one, string? finds) => one == null ? "do not have this there" : finds == null ? $"do not let {Called(value.Reading.Owner)} {(value.IsAtEnd ? "end well" : "run")} then" : finds == SourceTable.There ? "let it give the value of that step" : $"have it so that {Told(finds)}";
            string Told(string finds) => IsNone(finds) ? "that step has not succeeded, so there is no value" : finds == "by " ? "no step has filled it" : $"it has the value of {string.Join(" and ", finds[3..].Split(", ").Select(id => items.Items.TryGetValue(id[1..], out var step) ? Called(step) : id))}";
        }
    }

    /// <summary>
    /// A step can be right by itself and no longer belong to another one. One side puts save into a transaction with load, and the other side
    /// takes load out of it. Or undoes p.load stands for all of p, until the other side adds a step to p. No line and no container shows that
    /// something is lost. So what each two steps have to do with each other is merged here, and a container only stands for the steps in it.
    /// </summary>
    void ComparePairs(PairTable now, PairTable was, PairTable mine, PairTable other)
    {
        var found = new List<(Bond Bond, bool IsThere, string One, string Two, bool? Mine, bool? Other)>();
        foreach (var bond in new[] { mine, other }.SelectMany(side => side.Together.Values).DistinctBy(bond => bond.Key))
        {
            // One of them is still there, and the other one is not. If both went, they went together.
            if (now.Together.GetValueOrDefault(bond.Key) is not { } left) continue;
            var gone = new[] { mine, other }.SelectMany(side => side.Together.GetValueOrDefault(bond.Key)?.Steps ?? []).Distinct().Where(step => now.Steps.ContainsKey(step) && !left.Steps.Contains(step)).ToList();
            foreach (var one in gone) foreach (var two in left.Steps)
            {
                bool? my = mine.Has(bond, one, two), its = other.Has(bond, one, two);
                if (Expected(was.Has(bond, one, two), my, its) == true && now.Has(bond, one, two) == false) found.Add((left, false, one, two, my, its));
            }
        }
        // Each side can also take another one of two steps out of a transaction, and both put theirs into the same other one.
        foreach (var bond in now.Together.Values.Where(bond => bond.IsShared))
            foreach (var one in bond.Steps.Where(step => was.Together.GetValueOrDefault(bond.Key)?.Steps.Contains(step) != true)) foreach (var two in bond.Steps.Where(step => step != one))
            {
                bool? my = mine.Has(bond, one, two), its = other.Has(bond, one, two);
                if (was.Has(bond, one, two) == true && (my == false || its == false)) found.Add((bond, true, one, two, my, its));
            }
        // All that one container does with the same steps is one question, and so are all steps for which the two sides did the same.
        foreach (var same in found.GroupBy(one => (one.Bond.Holder, one.IsThere, one.Mine, one.Other)))
        {
            var steps = same.SelectMany(one => new[] { one.One, one.Two }).Distinct().Order(StringComparer.Ordinal).ToList();
            var bond = same.First().Bond;
            var how = string.Join(" and ", same.Select(one => one.Bond.Said).Where(said => said.Length > 0).Distinct().Order(StringComparer.Ordinal));
            questions.Add(new($"together {bond.Holder.Key} {string.Join(' ', steps)}", $"That {Names(steps)} are together in {(bond.Holder.Kind == ElementKind.Lane ? $"{Merger.Quote(bond.Holder)} of {Merger.Owner(bond.Holder)}" : Merger.Name(bond.Holder))}{(how.Length == 0 ? "" : " with " + how)}",
                Say(same.Key.Mine), Say(same.Key.Other), $"In the merged file, they would {(same.Key.IsThere ? "" : "not ")}be together there"));

            static string Say(bool? are) => are switch { null => "do not have all of them", true => "have them together", _ => "do not have them together" };
        }

        foreach (var bond in new[] { mine, other, now }.SelectMany(side => side.Undone.Values).DistinctBy(bond => bond.Key).Where(bond => merged.ByKey.ContainsKey(bond.Holder.Key)))
        {
            var all = new[] { mine, other, now }.SelectMany(side => side.Undone.GetValueOrDefault(bond.Key)?.Steps ?? []).Distinct().Where(now.Steps.ContainsKey).Select(step => (Step: step, IsThere: now.Undoes(bond, step) == true, Mine: mine.Undoes(bond, step), Other: other.Undoes(bond, step)));
            // Where each side has only one of the two, nobody has said that the one undoes the other.
            foreach (var same in all.Where(one => (Expected(was.Undoes(bond, one.Step), one.Mine, one.Other) ?? false) != one.IsThere).GroupBy(one => (one.IsThere, one.Mine, one.Other)))
            {
                var steps = same.Select(one => one.Step).Order(StringComparer.Ordinal).ToList();
                var (name, does) = (Merger.Name(merged.ByKey[bond.Holder.Key]), bond.Kind == "undoes" ? "undo" : "restart for");
                questions.Add(new($"{bond.Kind} {bond.Holder.Key} {string.Join(' ', steps)}", $"That {name} {does.Replace("undo", "undoes").Replace("restart", "restarts")} {Names(steps)}", Say(same.Key.Mine), Say(same.Key.Other), $"In the merged file, {name} would {(same.Key.IsThere ? "" : "not ")}{does} {Names(steps)}"));

                string Say(bool? is_) => is_ switch { null => "do not have both", true => $"let it {does} {Names(steps)}", _ => $"do not let it {does} {Names(steps)}" };
            }
        }

        string Names(List<string> steps) => string.Join(" and ", steps.Select(step => Merger.Name(now.Steps[step])));
    }

    /// <summary>What a merge of one yes or no gives. If a side does not have the thing, the other one says it, and null is for neither.</summary>
    static bool? Expected(bool? was, bool? mine, bool? other) => mine == null || other == null ? mine ?? other : mine == other ? mine : was == null ? false : !was;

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
