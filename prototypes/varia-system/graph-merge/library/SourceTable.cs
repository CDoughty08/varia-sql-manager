using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>Where a value comes from. Key is the same in all versions for the same thing, and Text says to a person what the reader gets.</summary>
sealed record Source(string Key, string Text);

/// <summary>
/// What stands behind a value of one version, besides the step or variable that its name stands for. A step in a loop has a result
/// for each item, so a name from outside then gets a list. And a variable holds what the last step before put into it.
/// </summary>
sealed class SourceTable
{
    /// <summary>By the line that the value stands in and what its name means.</summary>
    public Dictionary<string, (Source Source, GraphReading Reading)> All { get; } = [];

    readonly WaitTable waits;

    public SourceTable(Version version, WaitTable waits)
    {
        this.waits = waits;
        var items = version.Graph.Root.WithAllInside.Where(item => item.Id != null).ToDictionary(item => item.Id!);
        var all = version.Root.All.Where(element => element.Head != null && element.Kind != ElementKind.Loose).SelectMany(element => element.Head!.Entries.SelectMany(entry => entry.Readings).Select(reading => (element.Key, Reading: reading)))
            .Where(one => one.Reading.Use?.IsOrderWire != true && one.Reading.Meaning is { IsItem: false }).ToList();
        var writers = all.Where(one => IsWrite(one.Reading)).ToLookup(one => version.Canonical(one.Reading.Meaning! with { Rest = "" }), one => one.Reading.Owner);
        foreach (var (key, reading) in all.Where(one => !IsWrite(one.Reading)))
        {
            var meaning = reading.Meaning!;
            if (!items.TryGetValue(meaning.Id, out var item)) continue;
            Source? source = meaning.Place.Length == 0 ? OfStep(item, reading.Owner) : IsVariable(meaning) ? OfVariable(item, writers[version.Canonical(meaning with { Rest = "" })].Distinct().ToList(), reading.Owner) : null;
            if (source == null) continue;
            // Where the reader of S0-05 sees only one of two things, the other one can be a step in a loop too.
            var means = version.Means(reading);
            foreach (var other in means.Split(" or #").Skip(1).Select(one => items.GetValueOrDefault(one.Split(' ')[0])).OfType<GraphItem>().Where(other => other != item).Select(other => OfStep(other, reading.Owner)).Where(other => other.Key.Length > 0))
                source = new($"{source.Key} or {other.Key}", other.Text);
            All.TryAdd($"{key} {means}", (source, reading));
        }
    }

    static bool IsVariable(GraphMeaning meaning) => meaning.Place[(meaning.Place.LastIndexOf('/') + 1)..].Split(' ')[0] is "var" or "parameter" or "input";
    static bool IsWrite(GraphReading reading) => reading.Statement.Name == "into" && reading.Meaning is { Place.Length: > 0 } meaning && IsVariable(meaning);

    static Source OfStep(GraphItem step, GraphItem reader)
    {
        var loops = Around(step, reader).Prepend(step).Where(item => IsLoop(item) && !item.Contains(reader)).ToList();
        return new(string.Join(' ', loops.Select(KeyOf)), loops.Count == 0 ? "one value" : $"a value for each item of {Names(loops)}");
    }

    sealed record Write(GraphItem Writer, bool IsSure, bool IsAfter, List<GraphItem> Turns, string Key, string Text);

    Source OfVariable(GraphItem scope, List<GraphItem> writers, GraphItem reader)
    {
        var found = writers.Select(Look).Where(one => !one.IsAfter || one.Turns.Count > 0).OrderBy(one => KeyOf(one.Writer), StringComparer.Ordinal).ToList();
        // What another step always overwrites before the reader comes is never seen.
        found = found.Where(one => !found.Exists(other => other.Writer != one.Writer && other.IsSure && (one.IsAfter ? one.Turns.All(loop => loop.Contains(other.Writer)) : IsBefore(one.Writer, other.Writer)))).ToList();
        var order = found.SelectMany(one => found.Where(other => other.Writer != one.Writer && IsBefore(one.Writer, other.Writer)).Select(other => $"{KeyOf(one.Writer)}<{KeyOf(other.Writer)}"));
        var key = string.Join(", ", found.Select(one => $"{KeyOf(one.Writer)} {one.Key}").Concat(order));
        var isAnyOrder = found.Exists(one => found.Exists(other => other.Writer != one.Writer && !one.IsAfter && !other.IsAfter && !IsBefore(one.Writer, other.Writer) && !IsBefore(other.Writer, one.Writer)));
        // For a person, the first one stands first.
        var said = found.OrderBy(one => found.Count(other => other.Writer != one.Writer && IsBefore(other.Writer, one.Writer))).Select(one => Name(one.Writer) + one.Text);
        return new(key, found.Count == 0 ? "a value that no step before it fills" : $"the value of {string.Join(" and ", said)}{(isAnyOrder ? ", in any order" : "")}");

        Write Look(GraphItem writer)
        {
            // A step reads before it writes, and a container writes at its end. Only a while looks again after each turn.
            var isInside = reader.Contains(writer) && writer != reader;
            var isAround = writer.Contains(reader);
            var before = isInside || isAround ? Waiting.No : waits.Between(writer, reader);
            var isAfter = isAround || (isInside ? reader.Word != "while" : before == Waiting.No && waits.Between(reader, writer) != Waiting.No);
            // In a loop, what comes later in one turn is there in the next one, if the variable is not made new for each.
            var turns = before != Waiting.No ? [] : Around(writer, scope).Where(item => IsLoop(item) && item.Contains(reader) && item != reader).ToList();
            var special = Around(writer, reader).Where(item => item.IsLane || item.IsContainer && item.Word is not ("sequence" or "dataflow")).ToList();
            var (key, text) = before switch { Waiting.ForSuccess => ("first", ""), Waiting.ForItsEnd => ("at its end", ", also if that failed"), _ => isAfter ? ("after", ", from an earlier turn") : isInside ? ("inside", "") : ("beside", ", which it does not wait for") };
            return new(writer, before == Waiting.ForSuccess && special.Count == 0, isAfter, turns, $"{key} [{string.Join(' ', special.Select(KeyOf))}] [{string.Join(' ', turns.Select(KeyOf))}]", (special.Count == 0 ? "" : $" in {Names(special)}") + text);
        }
    }

    bool IsBefore(GraphItem one, GraphItem other) => !one.Contains(other) && (other.Contains(one) || waits.Between(one, other) != Waiting.No);

    static bool IsLoop(GraphItem item) => item.IsLoop || item is { IsContainer: true, Word: "while" };

    /// <summary>The containers and lanes that hold the one and not the other.</summary>
    static IEnumerable<GraphItem> Around(GraphItem one, GraphItem other) { for (var at = one.Parent; at != null && !at.Contains(other); at = at.Parent) yield return at; }

    static string KeyOf(GraphItem item) => item.IsLane ? KeyOf(item.Parent!) + "/" + Version.LaneWords(item) : "#" + item.Id;
    static string Name(GraphItem item) => $"{item.Word} {item.Name}".TrimEnd();
    static string Names(List<GraphItem> items) => string.Join(" in ", items.Select(item => item.IsLane ? $"{item.Word} of {Name(item.Parent!)}" : Name(item)));
}
