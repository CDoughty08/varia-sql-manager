using System.Runtime.CompilerServices;

namespace Varia.Proof.DebugNodes;

/// <summary>One of the things that run at the same time: the Function itself, or an item of a loop with a maximum at once.</summary>
public sealed class Flow(int number, Flow? parent)
{
    public int Number => number;
    public Flow? Parent => parent;
    /// <summary>The step that the client asked for here and that has not ended yet. Guarded by the debugger.</summary>
    public Step? Step;
    /// <summary>The time limits around the place where this flow is, whose clocks stand still during a pause.</summary>
    public List<TimeLimit> Limits { get; } = parent is null ? [] : [.. parent.Limits];
}

/// <param name="Depth">How many calls deep the step began.</param>
/// <param name="OnlyHere">The item that it began in has ended. So it ends after the loop, and not in another item.</param>
public sealed record Step(string Kind, int Depth, bool OnlyHere = false)
{
    public bool EndsAt(int depth) => Kind == "into" || (Kind == "next" ? depth <= Depth : depth < Depth);
}

/// <summary>What the stop points of one call use. An item of a loop with a maximum at once has its own.</summary>
public sealed class At : IDisposable
{
    private readonly NodeDebugger debugger;
    private readonly FunctionMap map;
    private readonly bool ownsFlow;
    private int node;
    private bool fresh;
    private List<object?>? values;
    private Dictionary<string, object?>? changes;

    /// <summary>The place outside all Functions.</summary>
    public At(NodeDebugger debugger) : this(debugger, new FunctionMap(""), null, new Flow(1, null), null, 0, false) { }

    private At(NodeDebugger debugger, FunctionMap map, At? caller, Flow flow, string? item, int depth, bool ownsFlow) =>
        (this.debugger, this.map, Caller, Flow, ItemKey, Depth, this.ownsFlow) = (debugger, map, caller, flow, item, depth, ownsFlow);

    public At? Caller { get; }
    public Flow Flow { get; }
    public string? ItemKey { get; }
    public int Depth { get; }
    public Node Node => map.Nodes[node];
    public FunctionMap Map => map;
    public Pause? PauseHere => map.Pauses[node];

    public At Enter(FunctionMap called) => new(debugger, called, Depth == 0 ? null : this, Flow, null, Depth + 1, false);

    /// <summary>For an item that runs beside others. It keeps the caller, so that its calls show where they came from.</summary>
    public At Item(string key) => new(debugger, map, Caller, debugger.NewFlow(Flow), key, Depth, true);

    /// <summary>The whole cost of a stop point that nobody uses: one read and one jump.</summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool Stops(int number) => debugger.Watched && Wanted(number);

    private bool Wanted(int number)
    {
        node = number;
        fresh = true;
        values?.Clear();
        return map.Pauses[number] is not null || map.Nodes[number].IsCall || debugger.AnyMayStop;
    }

    /// <summary>Right before a call to another Function, so that its pauses show the right node of the caller.</summary>
    public At Calls(int number)
    {
        // Nobody was watching when the stop point was passed, so the values are those of an earlier node or turn.
        if (!fresh || node != number) { node = number; values?.Clear(); }
        fresh = false;
        return this;
    }

    public void Show<T>(string name, T value)
    {
        values ??= [];
        Var expected = Node.Variables[values.Count];
        if (expected.Name != name || expected.Type != typeof(T)) throw new InvalidOperationException($"{map.Name}/{Node.Name} shows {name}, but its table says {expected.Name}.");
        values.Add(value);
    }

    /// <summary>For a Function without a wait. The thread waits, so the Function stays an ordinary method.</summary>
    public void Pause(CancellationToken stop) { if (debugger.Reach(this, stop) is { } pause) pause.GetAwaiter().GetResult(); }

    /// <summary>For a Function with a wait. No thread waits, and if there is no pause nothing is awaited.</summary>
    public ValueTask PauseAsync(CancellationToken stop) => debugger.Reach(this, stop) is { } pause ? new(pause) : default;

    public void Take<T>(string name, ref T variable)
    {
        if (changes is not null && changes.Remove(name, out object? changed)) variable = (T)changed!;
    }

    public object?[] Shown => values is null ? [] : [.. values];

    /// <summary>Changes a value during a pause. Returns an error text, or null if it worked.</summary>
    public string? Change(string name, string text)
    {
        int index = Array.FindIndex(Node.Variables, one => one.Name == name);
        if (index < 0) return $"{name} is not known at {Node.Name}.";
        if (!Node.Variables[index].CanChange) return $"{name} can only be read here.";
        if (Values.Read(Node.Variables[index].Type, text, out object? value) is { } wrong) return wrong;
        values![index] = value;
        (changes ??= [])[name] = value;
        return null;
    }

    public PlaceInfo Describe() => new(map.Name, Node.Name, ItemKey, values is null || values.Count == 0 ? null
        : [.. values.Select((value, index) => new ValueInfo(Node.Variables[index].Name, Values.TypeName(Node.Variables[index].Type), Values.Text(value), Node.Variables[index].CanChange))]);

    /// <summary>The clock of the limit stands still while this flow is paused.</summary>
    public Clock Holds(TimeLimit limit) => new(Flow, limit);

    /// <summary>The item has ended.</summary>
    public void Dispose() { if (ownsFlow) debugger.End(Flow); }

    public readonly struct Clock : IDisposable
    {
        private readonly Flow flow;
        private readonly TimeLimit limit;
        public Clock(Flow flow, TimeLimit limit) { (this.flow, this.limit) = (flow, limit); flow.Limits.Add(limit); }
        public void Dispose() => flow.Limits.Remove(limit);
    }
}
