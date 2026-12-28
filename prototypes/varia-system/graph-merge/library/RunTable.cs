using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>
/// Which steps of one version run if nothing fails, and which run if one certain step fails. It plays the graph through by the rules of
/// the design: every wire into a step must hold, but one failure is enough for all its failure wires. What was not chosen, such as a
/// step for a failure that did not happen, is ignored where paths meet again, and what is blocked blocks. A condition or a list is not
/// known here, so what stands in an if, a case or a loop counts as run.
/// </summary>
sealed class RunTable
{
    enum End { Open, Good, Failed, NotChosen, Blocked }
    enum On { Success, Failure, Any }

    readonly GraphItem root;
    readonly Dictionary<GraphItem, int> numbers = [];
    /// <summary>What stands in a container or lane, each one behind those that it waits for. What is in a circle never runs and is not here.</summary>
    readonly Dictionary<GraphItem, List<GraphItem>> inOrder = [];
    readonly Dictionary<GraphItem, List<(int From, On On)>> wires = [];

    /// <summary>The number of each step and container with an id.</summary>
    public Dictionary<string, int> Numbers { get; } = [];

    public RunTable(Version version)
    {
        root = version.Graph.Root;
        foreach (var item in root.WithAllInside)
        {
            if (item is { Id: not null, IsRoot: false }) Numbers[item.Id] = numbers.Count;
            numbers[item] = numbers.Count;
        }
        var into = version.Graph.Uses.Where(use => use.IsWire && use.Target?.Item is { } from && from.Parent == use.Owner.Parent).ToLookup(use => use.Owner, use => (From: use.Target!.Item!, On: use.IsRowWire ? On.Success : use.Statement.Property("on")?.Value.Text switch { "failure" => On.Failure, null or "success" => On.Success, _ => On.Any }));
        foreach (var item in numbers.Keys) wires[item] = [.. into[item].Select(wire => (numbers[wire.From], wire.On))];
        foreach (var scope in numbers.Keys.Where(item => item.HoldsItems))
        {
            var open = scope.Items.ToDictionary(item => item, item => into[item].Count());
            var behind = scope.Items.SelectMany(item => into[item].Select(wire => (wire.From, To: item))).ToLookup(wire => wire.From, wire => wire.To);
            // The lanes come last, a catch behind the other ones and a finally behind that.
            var ready = new Queue<GraphItem>(scope.Items.Where(item => open[item] == 0).OrderBy(item => !item.IsLane ? 0 : item.Word switch { "catch" => 2, "finally" => 3, _ => 1 }));
            List<GraphItem> order = [];
            while (ready.TryDequeue(out var next))
            {
                order.Add(next);
                foreach (var to in behind[next]) if (--open[to] == 0) ready.Enqueue(to);
            }
            inOrder[scope] = [.. order.Where(item => !item.IsLane), .. order.Where(item => item.IsLane)];
        }
    }

    /// <summary>By number, whether it runs. If a step is given, that one fails when it runs, and nothing else fails by itself.</summary>
    public bool[] Run(int? fails)
    {
        var ends = new End[numbers.Count];
        ends[numbers[root]] = Inside(root, false);
        return [.. ends.Select(end => end is End.Good or End.Failed)];

        End Inside(GraphItem scope, bool isFailed)
        {
            foreach (var item in inOrder.GetValueOrDefault(scope) ?? [])
            {
                var number = numbers[item];
                var isCatch = item is { IsLane: true, Word: "catch" };
                ends[number] = isCatch && !isFailed ? End.NotChosen : Before(item);
                if (ends[number] != End.Good) continue;
                ends[number] = Inside(item, number == fails);
                // An error stops at the catch, unless something in there fails too.
                isFailed = !isCatch && isFailed || ends[number] == End.Failed;
            }
            return isFailed ? End.Failed : End.Good;
        }

        End Before(GraphItem item)
        {
            bool isChosen = wires[item].Count == 0, asksForFailure = false, hasFailure = false, isBlocked = false;
            foreach (var (from, on) in wires[item])
            {
                var end = ends[from];
                if (end == End.NotChosen) continue;
                isChosen = true;
                if (on == On.Failure) { asksForFailure = true; hasFailure |= end == End.Failed; }
                else if (end is End.Blocked or End.Open || on == On.Success && end == End.Failed) isBlocked = true;
            }
            return !isChosen || asksForFailure && !hasFailure ? End.NotChosen : isBlocked ? End.Blocked : End.Good;
        }
    }
}
