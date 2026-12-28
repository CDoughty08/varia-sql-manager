using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>Each one is more than the one before. ForSuccessIfRun is for a step in an if or a switch, which may leave it out.</summary>
enum Waiting { No, ForItsEnd, ForSuccessIfRun, ForSuccess }

/// <summary>A Data Flow that reads the Stage of another one. From is what stands beside the reader, or beside what holds it, and has the Stage in it or is its Data Flow.</summary>
sealed record StageWire(GraphItem Reader, GraphItem Flow, GraphItem From)
{
    /// <summary>A Data Flow begins only when each Stage that it reads is complete, also without an order wire that says so.</summary>
    public static IEnumerable<StageWire> In(GraphFile graph)
    {
        foreach (var use in graph.Uses.Where(use => use.IsRowWire && use.Target?.Item?.Word == "stage" && use.Target.Item.Parent != use.Owner.Parent))
        {
            GraphItem reader = FlowOf(use.Owner), flow = FlowOf(use.Target!.Item!), from = flow;
            if (reader.Contains(flow) || flow.Contains(reader)) continue;
            while (!from.Parent!.Contains(reader)) from = from.Parent;
            if (!from.IsLane) yield return new(reader, flow, from);
        }

        static GraphItem FlowOf(GraphItem step) => step.Parent is { Word: "dataflow" } flow ? flow : step;
    }
}

/// <summary>Which step of one version runs only after which other one, through any number of wires, Stages and containers.</summary>
sealed class WaitTable
{
    readonly Dictionary<GraphItem, int> numbers = [];
    readonly Dictionary<GraphItem, (ulong[] End, ulong[] Success)> before = [];
    readonly ILookup<GraphItem, (GraphItem From, bool IsSuccess)> next;

    /// <summary>The steps and containers with an id, without lanes and the graph itself.</summary>
    public Dictionary<string, GraphItem> Items { get; }

    public WaitTable(Version version)
    {
        Items = version.Graph.Items.Where(item => item is { Id: not null, IsRoot: false }).ToDictionary(item => item.Id!);
        next = version.Graph.Uses.Where(use => use.IsWire && use.Target?.Item is { } from && from.Parent == use.Owner.Parent)
            .Select(use => (use.Owner, From: use.Target!.Item!, IsSuccess: use.IsRowWire || use.Statement.Property("on")?.Value.Text is null or "success"))
            .Concat(StageWire.In(version.Graph).Select(wire => (Owner: wire.Reader, wire.From, IsSuccess: true))).ToLookup(wire => wire.Owner, wire => (wire.From, wire.IsSuccess));
        foreach (var item in version.Graph.Root.WithAllInside) numbers[item] = numbers.Count;
        foreach (var item in numbers.Keys) before[item] = (Ended(item, false), Ended(item, true));
    }

    /// <summary>What it waits for by a wire of its own, or by a Stage that it reads.</summary>
    public IEnumerable<GraphItem> WiresOf(GraphItem item) => next[item].Select(wire => wire.From);

    /// <summary>Everything that must have ended before this one begins.</summary>
    ulong[] Ended(GraphItem item, bool onlySuccess)
    {
        ulong[] ended = new ulong[(numbers.Count + 63) / 64], begun = new ulong[ended.Length];
        var open = new Stack<GraphItem>();
        Begin(item);
        while (open.TryPop(out var at))
        {
            foreach (var (from, isSuccess) in next[at]) if (isSuccess || !onlySuccess) End(from);
            // These lanes run after what is in their container, also if that failed. Any other lane is another choice, and waits for nothing.
            if (at.IsLane)
                foreach (var beside in at.Parent!.Items)
                    if (at.Word switch { "finally" => !onlySuccess && beside != at, "catch" => !onlySuccess && beside != at && beside.Word != "finally", "after-batch" => !beside.IsLane, _ => false }) End(beside);
            // What is in a container begins only after the container.
            if (at.Parent != null) Begin(at.Parent);
        }
        return ended;

        void Begin(GraphItem one) { if (Add(begun, one)) open.Push(one); }
        void End(GraphItem one)
        {
            if (!Add(ended, one)) return;
            Begin(one);
            foreach (var inner in one.Items) End(inner);
        }
        bool Add(ulong[] all, GraphItem one)
        {
            if (Has(all, one)) return false;
            all[numbers[one] / 64] |= 1UL << (numbers[one] % 64);
            return true;
        }
    }

    bool Has(ulong[] all, GraphItem one) => (all[numbers[one] / 64] >> (numbers[one] % 64) & 1) != 0;

    /// <summary>Whether what stands in owner runs only after target.</summary>
    public Waiting Between(GraphItem target, GraphItem owner)
    {
        if (target.Contains(owner) || owner.Contains(target)) return Waiting.ForSuccess;
        var (end, success) = before[owner];
        return Has(success, target) ? Waiting.ForSuccess : Has(end, target) ? Waiting.ForItsEnd : Waiting.No;
    }

    /// <summary>The same, but it also says if an if or a switch around target may leave it out, and owner runs all the same.</summary>
    public Waiting BetweenIfRun(GraphItem target, GraphItem owner)
    {
        var waits = Between(target, owner);
        if (owner.Contains(target)) return waits;
        for (var at = target.Parent!; waits == Waiting.ForSuccess && !at.Contains(owner); at = at.Parent!) if (at is { IsLane: false, Word: "if" or "switch" }) return Waiting.ForSuccessIfRun;
        return waits;
    }

    /// <summary>The steps and containers that wait for themselves, so that none of them can ever begin.</summary>
    public IEnumerable<string> InCircle => Items.Where(one => WaitsForItself(one.Value) && !WaitsForItself(one.Value.Parent!)).Select(one => one.Key);

    bool WaitsForItself(GraphItem item) => Has(before[item].End, item);
}
