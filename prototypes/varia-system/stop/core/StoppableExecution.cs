using System.Collections.Concurrent;
using System.Reflection;
using Varia.Proof.Contract;
using Varia.Proof.Core;

namespace Varia.Proof.Stop;

/// <param name="Stopped">Why it was stopped, or null.</param>
/// <param name="NotCleanedUp">Cleanup lanes of the graph that failed, and cleanups of Functions that did not run to their end.</param>
/// <param name="Unknown">Steps whose result nobody knows.</param>
public sealed record StopReport(Report Report, string? Stopped, IReadOnlyList<string> NotCleanedUp, IReadOnlyList<string> Unknown);

/// <summary>
/// The core of S0-09 with Finally and Stop. That core is not changed: every step and container of the graph is put into a
/// guard, which is an ordinary step or container for it. A lane with the name "finally" of any container is its cleanup.
/// </summary>
public sealed class StoppableExecution : IDisposable
{
    private static readonly ConcurrentDictionary<int, StoppableExecution> all = new();
    private static int last;

    private readonly int id = Interlocked.Increment(ref last);
    private readonly Execution core;

    /// <param name="folder">Has the saved progress. Open the same folder again to go on in a new process.</param>
    public StoppableExecution(string folder, Graph graph, Tools tools, TimeSpan allowance, Action<string>? point = null, Mistake mistake = Mistake.None)
    {
        (Tools, Run) = (tools, new StopRun(folder, allowance, mistake));
        all[id] = this;
        try { core = new Execution(Path.Combine(folder, "run.db"), new Graph(graph.Name, Guard(graph.Lane, null)), new Toolbox().Add(typeof(GuardedStep).Assembly), point); }
        catch { Forget(); throw; }
    }

    public StopRun Run { get; }
    internal Tools Tools { get; }

    internal static StoppableExecution Of(int id) => all[id];

    public async Task<StopReport> RunAsync()
    {
        // The token of the core reaches every step, also those of a cleanup. So it is not used.
        Report report = await core.RunAsync(CancellationToken.None);
        return new(report, Run.Work.Why, [.. report.Lanes.Where(lane => lane.Path.EndsWith($".{GuardedContainer.Finally}[\"\"]") && lane.Outcome != Outcome.Succeeded).Select(lane => lane.Path), .. Run.Owed], Run.Unknown);
    }

    public void Dispose()
    {
        core.Dispose();
        Forget();
    }

    private void Forget()
    {
        all.TryRemove(id, out _);
        Run.Dispose();
    }

    /// <param name="cleanup">The container whose cleanup lane this lane is in, or null.</param>
    private Lane Guard(Lane lane, string? cleanup) => new([.. lane.Nodes.Select(node => Guard(node, cleanup))])
    {
        // It runs on the thread of the core. After a Stop it is not worked out any more, because it could be what never ends.
        Result = lane.Result is not { } result ? null : around =>
        {
            StopScope scope = Run.Scope(ScopeId(around, cleanup));
            if (scope.Why is { } why) throw new StopException(why);
            using (StopSign.Enter(scope, "")) return result(around);
        }
    };

    private Node Guard(Node node, string? cleanup) => node with
    {
        Tool = Tools.IsContainer(node.Tool) ? "Guarded container" : "Guarded step",
        Settings = new Dictionary<string, Func<Scope, object?>>(node.Settings)
        {
            [Guarded.Execution] = _ => id,
            [Guarded.Tool] = _ => node.Tool,
            [Guarded.Node] = _ => node.Id,
            [Guarded.Scope] = around => ScopeId(around, cleanup),
            [Guarded.HasFinally] = _ => node.Lanes.ContainsKey(GuardedContainer.Finally)
        },
        Lanes = node.Lanes.ToDictionary(lane => lane.Key, lane => Guard(lane.Value, lane.Key == GuardedContainer.Finally ? node.Id : cleanup))
    };

    private static string ScopeId(Scope around, string? cleanup) => cleanup is null ? "" : around.Get<string>(GuardedContainer.Variable(cleanup));
}

/// <summary>The settings that a guard has besides those of the step or container inside it.</summary>
internal static class Guarded
{
    public const string Execution = "guard execution", Tool = "guard tool", Node = "guard node", Scope = "guard scope", HasFinally = "guard has finally";
}

/// <summary>The steps and containers for the guards. The toolbox of the core gives them only to the core.</summary>
public sealed class Tools
{
    private readonly Dictionary<string, Type> types = [];

    public Tools Add(Assembly extension)
    {
        foreach (Type type in extension.GetExportedTypes())
            if (type.GetCustomAttribute<ToolAttribute>() is { } tool && (typeof(IGraphStep).IsAssignableFrom(type) || typeof(IGraphContainer).IsAssignableFrom(type))) types.Add(tool.Name, type);
        return this;
    }

    internal bool IsContainer(string tool) => typeof(IGraphContainer).IsAssignableFrom(types[tool]);
    internal T Make<T>(string tool) => (T)Activator.CreateInstance(types[tool], BindingFlags.Public | BindingFlags.Instance | BindingFlags.DoNotWrapExceptions, null, null, null)!;
}
