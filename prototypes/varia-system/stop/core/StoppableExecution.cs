using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;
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
    private readonly HashSet<string> withCleanup = [];
    // Code of extensions for whose answer the core did not wait after a Stop.
    private readonly List<Task> left = [];

    /// <param name="folder">Has the saved progress. Open the same folder again to go on in a new process.</param>
    public StoppableExecution(string folder, Graph graph, Tools tools, TimeSpan allowance, Action<string>? point = null, Mistake mistake = Mistake.None)
    {
        (Tools, Run) = (tools, new StopRun(folder, allowance, mistake));
        all[id] = this;
        try { core = new Execution(Path.Combine(folder, "run.db"), new Graph(graph.Name, Guard(graph.Lane, null, graph.Name)), new Toolbox().Add(typeof(GuardedStep).Assembly), point); }
        catch { Forget(); throw; }
    }

    public StopRun Run { get; }
    internal Tools Tools { get; }

    internal static StoppableExecution Of(int id) => all[id];

    public async Task<StopReport> RunAsync()
    {
        // The token of the core reaches every step, also those of a cleanup. So it is not used.
        Report report = await core.RunAsync(CancellationToken.None);
        // It may be in a cleanup of its own. If it never ends, the process is ended after the wait, and the next one only reports.
        try { await Task.WhenAll(left); } catch (Exception) { }
        return new(report, Run.Work.Why, [.. NotCleanedUp(report), .. Run.Owed], Run.Unknown);
    }

    /// <summary>
    /// The cleanup lanes that did not run to their end, and those that never began although something in their container did:
    /// the core ends a container that breaks a rule without asking it again.
    /// </summary>
    private IEnumerable<string> NotCleanedUp(Report report)
    {
        const string End = $".{GuardedContainer.Finally}[\"\"]";
        HashSet<string> began = [.. report.Lanes.Select(lane => lane.Path)];
        return report.Lanes.Where(lane => lane.Path.EndsWith(End) && lane.Outcome != Outcome.Succeeded).Select(lane => lane.Path)
            .Concat(report.Work.Where(one => withCleanup.Contains(one.Path[(one.Path.LastIndexOf('/') + 1)..]) && !began.Contains(one.Path + End) && began.Any(path => path.StartsWith($"{one.Path}."))).Select(one => one.Path + End));
    }

    /// <summary>
    /// Runs code of an extension for which the core has to wait. It has a thread of its own, so that the core can go on after a
    /// Stop although that code hangs: otherwise it would hold back every cleanup beside it. After a Stop its answer does not
    /// count any more.
    /// </summary>
    internal T Answer<T>(StopScope scope, string who, Func<T> ask)
    {
        if (scope.Why is { } early) throw new StopException(early);
        Task<T> answer = Task.Factory.StartNew(() => { using (StopSign.Enter(scope, who)) return ask(); }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        Run.Hold(scope);
        try
        {
            using (StopSign.Enter(scope, who)) Task.WaitAny([answer], StopSign.Token);
        }
        catch (OperationCanceledException) { }
        finally { Run.Release(); }
        if (answer.IsCompleted) return answer.GetAwaiter().GetResult();
        left.Add(answer);
        throw new StopException(scope.Why!);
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
    /// <param name="of">The container or graph that the lane belongs to.</param>
    private Lane Guard(Lane lane, string? cleanup, string of) => new([.. lane.Nodes.Select(node => Guard(node, cleanup))])
    {
        // After a Stop it is not worked out any more. What it gives can be code that runs only when it is turned into JSON.
        Result = lane.Result is not { } result ? null : around => Answer(Run.Scope(ScopeId(around, cleanup)), of, () => JsonSerializer.SerializeToElement(result(around)))
    };

    private Node Guard(Node node, string? cleanup)
    {
        if (node.Lanes.ContainsKey(GuardedContainer.Finally)) withCleanup.Add(node.Id);
        return node with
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
            Lanes = node.Lanes.ToDictionary(lane => lane.Key, lane => Guard(lane.Value, lane.Key == GuardedContainer.Finally ? node.Id : cleanup, node.Id))
        };
    }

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
