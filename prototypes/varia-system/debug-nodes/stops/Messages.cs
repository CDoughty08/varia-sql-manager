using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Proof.DebugNodes;

// One line of JSON for each message. The client writes to the standard input of the Function's process and reads its output.

/// <param name="FullType">The type as C# source needs it, for a condition.</param>
public sealed record VariableInfo(string Name, string Type, string FullType, bool CanChange);
public sealed record NodeInfo(string Name, string Title, VariableInfo[] Variables);
public sealed record FunctionInfo(string Name, NodeInfo[] Nodes);
public sealed record ValueInfo(string Name, string Type, string Text, bool CanChange);

/// <summary>A place in a call: the node that runs next, or the call node that is running.</summary>
/// <param name="Item">The key of the item, in a loop that runs several at once.</param>
/// <param name="Values">Null if nobody was watching when the caller got there, so they were not kept.</param>
public sealed record PlaceInfo(string Function, string Node, string? Item, ValueInfo[]? Values);

public sealed record FromRun
{
    /// <summary>hello, paused, item-ended, log, answer or finished.</summary>
    public required string Kind { get; init; }
    public int Process { get; init; }
    public FunctionInfo[]? Functions { get; init; }
    /// <summary>Which of the things that run at the same time. The items of a loop with a maximum at once have one each.</summary>
    public int Flow { get; init; }
    /// <summary>pause, now, next, into, out, held, or condition-failed.</summary>
    public string? Why { get; init; }
    /// <summary>The innermost call first.</summary>
    public PlaceInfo[]? Calls { get; init; }
    public string? Text { get; init; }
    public int Answer { get; init; }
    public string? Error { get; init; }
}

public sealed record ToRun
{
    /// <summary>start, pause, remove, now, go, next, into, out, set, stop, leave or here.</summary>
    public required string Do { get; init; }
    /// <summary>Not 0 if the client wants an answer.</summary>
    public int Id { get; init; }
    public string? Function { get; init; }
    public string? Node { get; init; }
    /// <summary>The folder with the compiled condition.</summary>
    public string? Condition { get; init; }
    /// <summary>0 with go means everything that is paused.</summary>
    public int Flow { get; init; }
    public string? Name { get; init; }
    public string? Value { get; init; }
}

public static class Lines
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingDefault };

    public static string Write<T>(T message) => JsonSerializer.Serialize(message, Options);
    public static T Read<T>(string line) => JsonSerializer.Deserialize<T>(line, Options)!;
}
