using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

enum Waiting { No, ForItsEnd, ForSuccess }

/// <summary>Which step of one version runs only after which other one, through any number of wires and containers.</summary>
sealed class WaitTable
{
    readonly Dictionary<GraphItem, int> places = [];
    readonly Dictionary<GraphItem, (ulong[] End, ulong[] Success)> before = [];
    readonly ILookup<GraphItem, (GraphItem From, bool IsSuccess)> next;

    /// <summary>The steps and containers with an id, without lanes and the graph itself.</summary>
    public Dictionary<string, GraphItem> Items { get; }

    public WaitTable(Version version)
    {
        Items = version.Graph.Items.Where(item => item is { Id: not null, IsRoot: false }).ToDictionary(item => item.Id!);
        next = version.Graph.Uses.Where(use => use.IsWire && use.Target?.Item is { } from && from.Parent == use.Owner.Parent)
            .ToLookup(use => use.Owner, use => (use.Target!.Item!, use.IsRowWire || use.Statement.Property("on")?.Value.Text is null or "success"));
        foreach (var scope in version.Graph.Root.WithAllInside.Where(item => item.HoldsItems))
        {
            for (var i = 0; i < scope.Items.Count; i++) places[scope.Items[i]] = i;
            foreach (var item in scope.Items) before[item] = (Reached(item, scope.Items.Count, false), Reached(item, scope.Items.Count, true));
        }
    }

    /// <summary>What it waits for by a wire of its own.</summary>
    public IEnumerable<GraphItem> WiresOf(GraphItem item) => next[item].Select(wire => wire.From);

    ulong[] Reached(GraphItem item, int count, bool onlySuccess)
    {
        var reached = new ulong[(count + 63) / 64];
        var open = new Stack<GraphItem>([item]);
        while (open.TryPop(out var at))
            foreach (var (from, isSuccess) in next[at])
            {
                var place = places[from];
                if (onlySuccess && !isSuccess || (reached[place / 64] >> (place % 64) & 1) != 0) continue;
                reached[place / 64] |= 1UL << (place % 64);
                open.Push(from);
            }
        return reached;
    }

    /// <summary>Whether what stands in owner runs only after target. The wires that count are those between the two neighbours that hold them, or are them.</summary>
    public Waiting Between(GraphItem target, GraphItem owner)
    {
        if (target.Contains(owner) || owner.Contains(target)) return Waiting.ForSuccess;
        var last = owner;
        while (!last.Parent!.Contains(target)) last = last.Parent;
        var first = target;
        while (first.Parent != last.Parent) first = first.Parent!;
        // These lanes run after what is in their container, also if that failed. Any other lane is another choice, and waits for nothing.
        if (last.IsLane) return last.Word switch { "finally" => Waiting.ForItsEnd, "catch" when first.Word != "finally" => Waiting.ForItsEnd, "after-batch" when !first.IsLane => Waiting.ForSuccess, _ => Waiting.No };
        var place = places[first];
        var (end, success) = before[last];
        bool Has(ulong[] all) => (all[place / 64] >> (place % 64) & 1) != 0;
        return Has(success) ? Waiting.ForSuccess : Has(end) ? Waiting.ForItsEnd : Waiting.No;
    }
}
