using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>What became of a step. Never is for what is in a circle, or in something that did not begin.</summary>
enum End : byte { Never, Good, Failed, NotChosen, Blocked }

/// <summary>Whether a step runs after a certain failure. IfBegun is for one that has nothing to do with it, where the container does not keep going.</summary>
enum Surely { No, IfBegun, Yes }

/// <summary>
/// Which steps of one version run if nothing fails, and which run if one certain step fails. It plays the graph through by the rules of
/// the design: every wire into a step must hold, but one failure is enough for all its failure wires. What was not chosen, such as a
/// step for a failure that did not happen, is ignored where paths meet again, and what is blocked blocks. Whoever reads a Stage that was
/// not filled is not chosen either. A condition or a list is not known here, so what stands in an if, a case or a loop counts as run.
/// </summary>
sealed class RunTable
{
    enum On { Success, Failure, Any }

    readonly GraphItem root;
    readonly Dictionary<GraphItem, int> numbers = [];
    /// <summary>What stands in a container or lane, each one behind those that it waits for. What is in a circle never runs and is not here.</summary>
    readonly Dictionary<GraphItem, List<GraphItem>> inOrder = [];
    readonly Dictionary<GraphItem, List<(int From, On On)>> wires = [];
    readonly ILookup<GraphItem, (int From, int Flow)> stages;
    readonly Dictionary<int, End[]> played = [];

    /// <summary>The number of each step and container with an id.</summary>
    public Dictionary<string, int> Numbers { get; } = [];
    public int NumberOf(GraphItem item) => numbers[item];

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
        var stageWires = StageWire.In(version.Graph).ToList();
        stages = stageWires.ToLookup(wire => wire.Reader, wire => (numbers[wire.From], numbers[wire.Flow]));
        // What holds the reader of a Stage is played behind the Stage, so that this is known by then.
        var stagesBefore = stageWires.ToLookup(wire => Beside(wire.From, wire.Reader), wire => wire.From);
        foreach (var scope in numbers.Keys.Where(item => item.HoldsItems))
        {
            var before = scope.Items.ToDictionary(item => item, item => into[item].Select(wire => wire.From).Concat(item.IsLane ? [] : stagesBefore[item]).ToList());
            var open = before.ToDictionary(one => one.Key, one => one.Value.Count);
            var behind = before.SelectMany(one => one.Value.Select(from => (from, To: one.Key))).ToLookup(wire => wire.from, wire => wire.To);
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

    /// <summary>The one that stands in the same container as from, and is or holds the reader.</summary>
    static GraphItem Beside(GraphItem from, GraphItem reader) { while (reader.Parent != from.Parent) reader = reader.Parent!; return reader; }

    /// <summary>By number, what becomes of each one. If a step is given, that one fails when it runs, and nothing else fails by itself.</summary>
    public End[] Play(int? fails)
    {
        if (played.TryGetValue(fails ?? -1, out var known)) return known;
        var ends = played[fails ?? -1] = new End[numbers.Count];
        ends[numbers[root]] = Inside(root, false);
        return ends;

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
            foreach (var (from, flow) in stages[item])
            {
                // Its container can have ended well and the Stage is still not there, because a catch took the error.
                if (ends[from] == End.NotChosen || ends[from] == End.Good && ends[flow] != End.Good) return End.NotChosen;
                isChosen = true;
                isBlocked |= ends[from] != End.Good;
            }
            foreach (var (from, on) in wires[item])
            {
                var end = ends[from];
                if (end == End.NotChosen) continue;
                isChosen = true;
                if (on == On.Failure) { asksForFailure = true; hasFailure |= end == End.Failed; }
                else if (end is End.Blocked or End.Never || on == On.Success && end == End.Failed) isBlocked = true;
            }
            return !isChosen || asksForFailure && !hasFailure ? End.NotChosen : isBlocked ? End.Blocked : End.Good;
        }
    }

    /// <summary>
    /// A step can run after a failure and still not be sure to. Without Keep going, no new step begins then, except behind the one that
    /// failed. So another one that waits for something runs only if it had begun by then. This says if a step that runs when from fails is
    /// sure to. For a loop around from, it says if the other items still run. Null if from does not run or one holds the other.
    /// </summary>
    public bool? IsSure(GraphItem step, GraphItem from, WaitTable waits)
    {
        var ends = Play(numbers[from]);
        if (!Runs(ends[numbers[from]]) || from.Contains(step)) return null;
        if (step.Contains(from)) return !step.IsLoop ? null : KeepsGoing(step) || !step.Items.Exists(item => !item.IsLane && ends[numbers[item]] == End.Failed);
        GraphItem failed = from, other = step;
        while (!failed.Parent!.Contains(step)) failed = failed.Parent;
        while (other.Parent != failed.Parent) other = other.Parent!;
        if (ends[numbers[failed]] != End.Failed || KeepsGoing(failed.Parent)) return true;
        // What waits for nothing begins with the container. And in a loop, a Data Flow alone can wait for a Stage, and not the whole loop.
        return !waits.WiresOf(other).Any() || waits.Between(failed, step) != Waiting.No || waits.Between(other, from) != Waiting.No;
    }

    static bool KeepsGoing(GraphItem box)
    {
        while (box.IsLane) box = box.Parent!;
        return box.Settings.Find(node => node.Name == "keep-going") is { } setting && setting.Arguments.FirstOrDefault()?.Value.Text is not ("#false" or "false");
    }

    public static bool Runs(End end) => end is End.Good or End.Failed;
}
