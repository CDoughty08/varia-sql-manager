using System.Text.Json;

namespace Varia.Proof.Contract;

/// <summary>The name under which a graph or a Function asks for this class. A step, a container and a flow tool may share one name.</summary>
[AttributeUsage(AttributeTargets.Class, Inherited = false)]
public sealed class ToolAttribute(string name) : Attribute
{
    public string Name { get; } = name;
}

public enum Outcome { Succeeded, Failed, NotStarted }

/// <summary>A step in a graph. It may run again if the process died before the core saved that it had ended.</summary>
public interface IGraphStep
{
    /// <returns>What later steps can read. It is saved as JSON.</returns>
    Task<object?> RunAsync(IStepContext context, CancellationToken stop);
}

public interface IStepContext
{
    /// <summary>Which step this is, with the keys of all loops around it.</summary>
    string Path { get; }
    /// <summary>1, and one more after each interrupted try.</summary>
    int Try { get; }
    T Setting<T>(string name);
    T Setting<T>(string name, T otherwise);
    /// <summary>Say so before and after each touch of the outside. A test can end the process here. Otherwise nothing happens.</summary>
    void Point(string name);
}

/// <summary>
/// A container in a graph. It only decides what runs next. What it wants to know at its next event belongs in
/// <see cref="Decision.State"/>: a field of the class is lost when the process ends.
/// </summary>
public interface IGraphContainer
{
    Decision Decide(IMoment now);
}

public abstract record ContainerEvent;
/// <summary>The first event of every container.</summary>
public sealed record Started : ContainerEvent;
public sealed record LaneEnded(string Lane, string Key, Outcome Outcome, string? Error, JsonElement? Result) : ContainerEvent;

/// <summary>One event, and what the container may look at to answer it. Only the settings are not saved, but worked out when asked for.</summary>
public interface IMoment
{
    ContainerEvent Event { get; }
    /// <summary>The state of the last answer. There is none at <see cref="Started"/>.</summary>
    T State<T>();
    bool Has(string setting);
    /// <summary>Works out a setting, now. An answer that must not change later belongs in the state or in a list.</summary>
    T Setting<T>(string name, params (string Name, object? Value)[] variables);
    /// <summary>One value of a list from <see cref="SaveList"/>.</summary>
    T Saved<T>(string list, int place);
    int SavedCount(string list);
    /// <summary>The lanes of this container that have ended, in the order in which they were started.</summary>
    IEnumerable<LaneEnded> Ended { get; }
}

/// <summary>The answer to an event: the new state and what to do. The core saves both together. No command means wait.</summary>
public sealed record Decision(object? State, params IReadOnlyList<Command> Commands);

public abstract record Command;
/// <summary>Starts one of the container's lanes. A lane can run many times, each time with a key of its own.</summary>
/// <param name="Variables">What the steps inside can read besides the variables around the container.</param>
public sealed record StartLane(string Lane, string Key, IReadOnlyDictionary<string, object?> Variables) : Command;
/// <summary>Saves a list once. It is not part of the state, because that is written again at every event.</summary>
public sealed record SaveList(string Name, IEnumerable<object?> Values) : Command;
/// <summary>
/// Ends the container, as succeeded or failed. The core refuses it until the container was given a <see cref="LaneEnded"/> for
/// every lane that it started.
/// </summary>
public sealed record Finish(Outcome Outcome, object? Result = null, string? Error = null) : Command;
