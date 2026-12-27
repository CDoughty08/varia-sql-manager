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
        Version.AssignKeys([merged], origin, rules);
        foreach (var one in decided.Values.Where(one => one.Exists)) CompareOne(one);
        foreach (var (key, element) in merged.ByKey) if (!decided.TryGetValue(key, out var one) || !one.Exists) New(element);
        CompareProblems();
        CompareSpelling();
        CompareOrder();
        CompareWaiting();
        CompareComments();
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
        if (one.Kind == ElementKind.Statement && one.Head!.Content != now.Head!.Content) Ask(one, "", one.Head.Meant, now.Head);
        foreach (var name in one.Attributes.Keys.Union(now.Attributes.Keys))
            if (one.Attributes.GetValueOrDefault(name)?.Content != now.Attributes.GetValueOrDefault(name)?.Content) Ask(one, " " + name, one.Attributes.GetValueOrDefault(name)?.Meant, now.Attributes.GetValueOrDefault(name));
        if (one.Kind is ElementKind.File or ElementKind.Loose) return;
        if (one.Note?.Content != now.Note?.Content) Ask(one, " note", null, null);
        if ((one.Behind?.Content ?? "") != (now.Behind?.Content ?? "")) Ask(one, " comment", null, null);
        if (one.Close != null && one.Close.Content != now.Close?.Content) Ask(one, " closing comment", null, null);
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
    void CompareWaiting()
    {
        var known = new[] { yours, theirs }.Select(version => Waits(version).ToLookup(read => read.Key, read => read.Waits)).ToArray();
        foreach (var (key, waits, reading) in Waits(merged).Where(read => read.Waits != Waiting.ForSuccess).DistinctBy(read => read.Key))
        {
            var sides = known.Select(side => side[key].Any() ? side[key].First() : (Waiting?)null).ToArray();
            if (sides.Any(side => side <= waits) || sides.All(side => side == null)) continue;
            questions.Add(new("waits " + key, $"{Upper(reading.Statement.Name)} of {reading.Owner.Label} names {NameOf(reading)}", Say(sides[0]), Say(sides[1]), $"In the merged file, {reading.Owner.Label} does not wait for {(waits == Waiting.No ? "that step" : "the success of that step")} any more"));
        }

        static string Say(Waiting? waits) => waits switch { null => "do not have this there", Waiting.ForSuccess => "let it wait for the success of that step", Waiting.ForItsEnd => "let it wait for the end of that step", _ => "do not let it wait" };
    }

    enum Waiting { No, ForItsEnd, ForSuccess }

    static IEnumerable<(string Key, Waiting Waits, GraphReading Reading)> Waits(Version version)
    {
        var next = version.Graph.Uses.Where(use => use.IsWire && use.Target?.Item is { } from && from.Parent == use.Owner.Parent).ToLookup(use => use.Owner, use => (From: use.Target!.Item!, IsSuccess: use.IsRowWire || use.Statement.Property("on")?.Value.Text is null or "success"));
        foreach (var element in version.Root.All.Where(element => element.Head != null && element.Kind != ElementKind.Loose))
            foreach (var reading in element.Head!.Entries.SelectMany(entry => entry.Readings))
            {
                if (reading.Use?.IsOrderWire == true || reading.Meaning is not { Place: "", IsItem: false } meaning || version.Graph.Items.FirstOrDefault(item => item.Id == meaning.Id) is not { IsRoot: false } target) continue;
                yield return ($"{element.Key} {version.Means(reading)}", Comes(target, reading.Owner, true) ? Waiting.ForSuccess : Comes(target, reading.Owner, false) ? Waiting.ForItsEnd : Waiting.No, reading);
            }

        // The two neighbours that hold them, or are them, and then the wires between these.
        bool Comes(GraphItem target, GraphItem owner, bool onlySuccess)
        {
            if (target.Contains(owner) || owner.Contains(target)) return true;
            var last = owner;
            while (!last.Parent!.Contains(target)) last = last.Parent;
            var first = target;
            while (first.Parent != last.Parent) first = first.Parent!;
            if (last.IsLane) return true;
            var seen = new HashSet<GraphItem>();
            var open = new Stack<GraphItem>([last]);
            while (open.TryPop(out var at)) foreach (var (before, isSuccess) in next[at]) if (onlySuccess && !isSuccess) continue; else if (before == first) return true; else if (seen.Add(before)) open.Push(before);
            return false;
        }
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
