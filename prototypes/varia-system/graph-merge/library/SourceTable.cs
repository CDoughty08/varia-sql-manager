using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>Where a value comes from. Key is the same in all versions for the same thing, and Text says to a person what the reader gets.</summary>
sealed record Source(string Key, string Text);

/// <summary>
/// A step that fills a variable, seen from a step that reads it. IsSure says that the reader comes only after its success, and IsCertain
/// that it comes after its end. Turns are the loops in which the reader finds the value of the turn before.
/// </summary>
sealed record Write(GraphItem Writer, bool IsSure, bool IsCertain, bool IsAfter, List<GraphItem> Turns, string Key, string Text);

/// <summary>
/// One value that a line reads. It comes from the results of Steps, or from a variable that Writes can fill. IsAtEnd is for what a graph
/// or a container hands out.
/// </summary>
sealed record Value(Source Source, GraphReading Reading, IReadOnlyList<GraphItem> Steps, List<Write>? Writes, bool IsAtEnd);

/// <summary>
/// What stands behind a value of one version, besides the step or variable that its name stands for. A step in a loop has a result
/// for each item, so a name from outside then gets a list. And a variable holds what the last step before put into it.
/// </summary>
sealed class SourceTable
{
    /// <summary>By the line that the value stands in and what its name means.</summary>
    public Dictionary<string, Value> All { get; } = [];

    readonly WaitTable waits;
    readonly Dictionary<string, Value> byFirst = [];
    /// <summary>By the line that they stand in, and by the step that the line belongs to.</summary>
    readonly ILookup<string, (string Meaning, Value Value)> byLine;
    readonly ILookup<GraphItem, string> linesOf;

    /// <summary>The value of the same line. Where a name in C# is that of two steps, a rename of one of them leaves the other one, and it is still that value.</summary>
    public Value? Find(string key) => All.GetValueOrDefault(key) ?? byFirst.GetValueOrDefault(First(key));
    static string First(string key) => key.Split(" or #")[0];

    public SourceTable(Version version, WaitTable waits)
    {
        this.waits = waits;
        var items = version.Graph.Root.WithAllInside.Where(item => item.Id != null).ToDictionary(item => item.Id!);
        var all = version.Root.All.Where(element => element.Head != null && element.Kind != ElementKind.Loose).SelectMany(element => element.Head!.Entries.SelectMany(entry => entry.Readings).Select(reading => (element.Key, Reading: reading, IsAtEnd: IsAtEnd(element))))
            .Where(one => one.Reading.Use?.IsOrderWire != true && one.Reading.Meaning is { IsItem: false }).ToList();
        var writers = all.Where(one => IsWrite(one.Reading)).ToLookup(one => version.Canonical(one.Reading.Meaning! with { Rest = "" }), one => one.Reading.Owner);
        List<(string Line, string Meaning, Value Value)> lines = [];
        foreach (var (key, reading, isAtEnd) in all.Where(one => !IsWrite(one.Reading)))
        {
            var meaning = reading.Meaning!;
            if (!items.TryGetValue(meaning.Id, out var item)) continue;
            var writes = meaning.Place.Length > 0 && IsVariable(meaning) ? WritesTo(item, writers[version.Canonical(meaning with { Rest = "" })].Distinct(), reading.Owner, isAtEnd) : null;
            if (meaning.Place.Length > 0 && writes == null) continue;
            var source = writes == null ? OfStep(item, reading.Owner) : OfVariable(writes);
            List<GraphItem> steps = writes == null ? [item] : [];
            // Where the reader of S0-05 sees only one of two things, the other one can be a step in a loop too.
            var means = version.Means(reading);
            foreach (var other in means.Split(" or #").Skip(1).Select(one => items.GetValueOrDefault(one.Split(' ')[0])).OfType<GraphItem>().Where(other => other != item))
            {
                steps.Add(other);
                if (OfStep(other, reading.Owner) is { Key.Length: > 0 } also) source = new($"{source.Key} or {also.Key}", also.Text);
            }
            Value value = new(source, reading, steps, writes, isAtEnd);
            // These only name a step and take no value of it.
            if (reading.Statement.Name is not ("into" or "undoes" or "restart-if-changed")) lines.Add((key, version.Canonical(meaning), value));
            All.TryAdd($"{key} {means}", value);
            byFirst.TryAdd(First($"{key} {means}"), value);
        }
        byLine = lines.ToLookup(one => one.Line, one => (one.Meaning, one.Value));
        linesOf = lines.Select(one => (one.Value.Reading.Owner, one.Line)).Distinct().ToLookup(one => one.Owner, one => one.Line);
    }

    /// <summary>
    /// What a graph, a loop or another container hands out is read when all in it has ended. Its other lines, such as a list or a condition,
    /// are read before anything in it begins.
    /// </summary>
    static bool IsAtEnd(Element element)
    {
        while (element.Kind == ElementKind.Statement && element.Parent!.Kind == ElementKind.Statement) element = element.Parent;
        return element is { Kind: ElementKind.Statement, Word: "output" or "result", Parent.Item.HoldsItems: true };
    }

    /// <summary>The lines in which something is read, each by its key.</summary>
    public IEnumerable<string> Lines => byLine.Select(line => line.Key);

    /// <summary>
    /// Everything that a line gets its value from, also over variables and over what the steps on the way read themselves. That is each
    /// step, and what is read of it. Over holds the lines on the way.
    /// </summary>
    public (HashSet<string> From, HashSet<string> Over) Behind(string line)
    {
        HashSet<string> from = [], over = [];
        var open = new Stack<string>([line]);
        while (open.TryPop(out var at))
            foreach (var (meaning, value) in byLine[at])
            {
                from.Add(meaning);
                foreach (var step in value.Writes == null ? value.Steps : NotHidden(value.Writes, other => other.IsSure).Select(one => one.Writer))
                {
                    from.Add(KeyOf(step));
                    foreach (var next in linesOf[step]) if (next != line && over.Add(next)) open.Push(next);
                }
            }
        return (from, over);
    }

    static bool IsVariable(GraphMeaning meaning) => meaning.Place[(meaning.Place.LastIndexOf('/') + 1)..].Split(' ')[0] is "var" or "parameter" or "input";
    static bool IsWrite(GraphReading reading) => reading.Statement.Name == "into" && reading.Meaning is { Place.Length: > 0 } meaning && IsVariable(meaning);

    static Source OfStep(GraphItem step, GraphItem reader)
    {
        var loops = Around(step, reader).Prepend(step).Where(item => IsLoop(item) && !item.Contains(reader)).ToList();
        return new(string.Join(' ', loops.Select(KeyOf)), loops.Count == 0 ? "one value" : $"a value for each item of {Names(loops)}");
    }

    /// <summary>The steps that can fill the variable of scope before the reader sees it.</summary>
    List<Write> WritesTo(GraphItem scope, IEnumerable<GraphItem> writers, GraphItem reader, bool isAtEnd)
    {
        return writers.Select(Look).Where(one => !one.IsAfter || one.Turns.Count > 0).OrderBy(one => KeyOf(one.Writer), StringComparer.Ordinal).ToList();

        Write Look(GraphItem writer)
        {
            // A step reads before it writes, and a container writes at its end. Only a while looks again after each turn.
            var isHeld = reader.Contains(writer) && writer != reader;
            var isInside = isHeld && !isAtEnd;
            var isAround = writer.Contains(reader);
            var before = isInside || isAround ? Waiting.No : isHeld ? Waiting.ForSuccess : waits.Between(writer, reader);
            var isAfter = isAround || (isInside ? reader.Word != "while" : before == Waiting.No && waits.Between(reader, writer) != Waiting.No);
            // In a loop, what comes later in one turn is there in the next one, if the variable is not made new for each.
            var turns = before != Waiting.No ? [] : Around(writer, scope).Where(item => IsLoop(item) && item.Contains(reader) && item != reader).ToList();
            var special = Around(writer, reader).Where(item => item.IsLane || item.IsContainer && item.Word is not ("sequence" or "dataflow")).ToList();
            var (key, text) = before switch { Waiting.ForSuccess => ("first", ""), Waiting.ForItsEnd => ("at its end", ", also if that failed"), _ => isAfter ? ("after", ", from an earlier turn") : isInside ? ("inside", "") : ("beside", ", which it does not wait for") };
            return new(writer, before == Waiting.ForSuccess && special.Count == 0, before != Waiting.No && special.Count == 0, isAfter, turns, $"{key} [{string.Join(' ', special.Select(KeyOf))}] [{string.Join(' ', turns.Select(KeyOf))}]", (special.Count == 0 ? "" : $" in {Names(special)}") + text);
        }
    }

    Source OfVariable(List<Write> writes)
    {
        var found = NotHidden(writes, other => other.IsSure);
        var order = found.SelectMany(one => found.Where(other => other.Writer != one.Writer && IsBefore(one.Writer, other.Writer)).Select(other => $"{KeyOf(one.Writer)}<{KeyOf(other.Writer)}"));
        var key = string.Join(", ", found.Select(one => $"{KeyOf(one.Writer)} {one.Key}").Concat(order));
        var isAnyOrder = found.Exists(one => found.Exists(other => other.Writer != one.Writer && !one.IsAfter && !other.IsAfter && !IsBefore(one.Writer, other.Writer) && !IsBefore(other.Writer, one.Writer)));
        // For a person, the first one stands first.
        var said = found.OrderBy(one => found.Count(other => other.Writer != one.Writer && IsBefore(other.Writer, one.Writer))).Select(one => Name(one.Writer) + one.Text);
        return new(key, found.Count == 0 ? "a value that no step before it fills" : $"the value of {string.Join(" and ", said)}{(isAnyOrder ? ", in any order" : "")}");
    }

    /// <summary>What another step always overwrites before the reader comes is never seen.</summary>
    List<Write> NotHidden(List<Write> writes, Func<Write, bool> isSure) =>
        writes.Where(one => !writes.Exists(other => other.Writer != one.Writer && isSure(other) && (one.IsAfter ? one.Turns.All(loop => loop.Contains(other.Writer)) : IsBefore(one.Writer, other.Writer)))).ToList();

    public const string None = "nothing of", There = "there";

    /// <summary>
    /// What a line finds if the graph runs like this: whether the step that it names has succeeded by then, or which steps have filled the
    /// variable. Null if nobody reads it, because its step does not run or its container does not end well. Of the steps, only those that
    /// merged names too count.
    /// </summary>
    public string? Found(Value value, Value merged, RunTable table, End[] ends)
    {
        var reader = value.Reading.Owner;
        // What failed hands nothing out.
        if (value.IsAtEnd ? ends[table.NumberOf(reader)] != End.Good : !RunTable.Runs(ends[table.NumberOf(reader)])) return null;
        bool IsGood(GraphItem step) => ends[table.NumberOf(step)] == End.Good;
        if (value.Writes == null)
        {
            // It is more than one step only where two names are the same in C#.
            var missing = value.Steps.Where(step => !step.Contains(reader) && (value.IsAtEnd || !reader.Contains(step)) && !IsGood(step) && merged.Steps.Any(one => one.Id == step.Id)).Select(KeyOf).ToList();
            return missing.Count == 0 ? There : $"{None} {string.Join(' ', missing)}";
        }
        // A step that is sure to end before the reader, and did succeed, has filled it.
        var filled = value.Writes.Where(one => IsGood(one.Writer)).ToList();
        return "by " + string.Join(", ", NotHidden(filled, other => other.IsCertain).Select(one => KeyOf(one.Writer)));
    }

    bool IsBefore(GraphItem one, GraphItem other) => !one.Contains(other) && (other.Contains(one) || waits.Between(one, other) != Waiting.No);

    static bool IsLoop(GraphItem item) => item.IsLoop || item is { IsContainer: true, Word: "while" };

    /// <summary>The containers and lanes that hold the one and not the other.</summary>
    static IEnumerable<GraphItem> Around(GraphItem one, GraphItem other) { for (var at = one.Parent; at != null && !at.Contains(other); at = at.Parent) yield return at; }

    static string KeyOf(GraphItem item) => item.IsLane ? KeyOf(item.Parent!) + "/" + Version.LaneWords(item) : "#" + item.Id;
    static string Name(GraphItem item) => $"{item.Word} {item.Name}".TrimEnd();
    static string Names(List<GraphItem> items) => string.Join(" in ", items.Select(item => item.IsLane ? $"{item.Word} of {Name(item.Parent!)}" : Name(item)));
}
