using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Proof.Stop;

/// <summary>
/// Runs a container of an extension, and then its cleanup lane. After a Stop the extension is not asked any more: what runs
/// goes on to its end, nothing new starts, and then the cleanup begins. So no container has to know about Stop or Finally.
/// </summary>
[Tool("Guarded container")]
public sealed class GuardedContainer : IGraphContainer
{
    public const string Finally = "finally";

    private IGraphContainer? inside;

    /// <param name="Open">The lanes of the container that run.</param>
    /// <param name="State">What the container inside saved.</param>
    /// <param name="Ending">How the container ends, as soon as it is known. Then it is not asked any more.</param>
    /// <param name="Cleanup">The id of the cleanup, once it has begun.</param>
    public sealed record Progress(int Open, JsonElement? State, End? Ending, string? Cleanup);
    public sealed record End(Outcome Outcome, string? Error, JsonElement? Result);

    /// <summary>The variable that tells the steps of a cleanup lane which cleanup they are in.</summary>
    internal static string Variable(string container) => $"cleanup of {container}";

    public Decision Decide(IMoment now)
    {
        StopRun run = StoppableExecution.Of(now.Setting<int>(Guarded.Execution)).Run;
        StopScope scope = run.Scope(now.Setting<string>(Guarded.Scope));
        if (now.Event is not LaneEnded ended)
        {
            // Nothing in it began, so there is nothing to clean up either.
            return scope.Why is { } early ? new(null, new Finish(Outcome.Failed, null, early)) : Ask(now, new(0, null, null, null), run, scope);
        }
        Progress progress = now.State<Progress>();
        if (progress.Cleanup is { } cleanup)
        {
            run.EndCleanup(cleanup);
            End end = progress.Ending!;
            return new(progress, ended.Outcome == Outcome.Succeeded ? Finish(end) : new Finish(Outcome.Failed, end.Result, end.Error is null ? ended.Error : $"{end.Error} The cleanup failed too: {ended.Error}"));
        }
        progress = progress with { Open = progress.Open - 1 };
        if (progress.Ending is null && scope.Why is { } why) progress = progress with { Ending = new(Outcome.Failed, why, null) };
        return progress.Ending is null ? Ask(now, progress, run, scope) : Leave(now, progress, run);
    }

    private Decision Ask(IMoment now, Progress progress, StopRun run, StopScope scope)
    {
        Command[] commands;
        try
        {
            using (StopSign.Enter(scope, ""))
            {
                inside ??= StoppableExecution.Of(now.Setting<int>(Guarded.Execution)).Tools.Make<IGraphContainer>(now.Setting<string>(Guarded.Tool));
                Decision decision = inside.Decide(new Inside(now, progress.State));
                // The lists of an extension can be code that runs only when they are read.
                commands = [.. decision.Commands.Select(command => command is SaveList list ? new SaveList(list.Name, [.. list.Values]) : command)];
                progress = progress with { State = JsonSerializer.SerializeToElement(decision.State), Open = progress.Open + commands.OfType<StartLane>().Count() };
            }
        }
        // The core would end the container without its cleanup.
        catch (Exception error) { return Leave(now, progress with { Ending = new(Outcome.Failed, error.Message, null) }, run); }
        return commands is [Finish finish] && progress.Open == 0
            ? Leave(now, progress with { Ending = new(finish.Outcome, finish.Error, JsonSerializer.SerializeToElement(finish.Result)) }, run)
            : new(progress, commands);
    }

    /// <summary>Waits for the lanes that still run, and then cleans up.</summary>
    private static Decision Leave(IMoment now, Progress progress, StopRun run)
    {
        if (progress.Open > 0) return new(progress);
        if (!now.Setting<bool>(Guarded.HasFinally)) return new(progress, Finish(progress.Ending!));
        string cleanup = run.BeginCleanup().Id;
        return new(progress with { Cleanup = cleanup }, new StartLane(Finally, "", new Dictionary<string, object?> { [Variable(now.Setting<string>(Guarded.Node))] = cleanup }));
    }

    private static Finish Finish(End end) => new(end.Outcome, end.Result, end.Error);

    /// <summary>What the container inside sees: everything as without a guard, but its own state.</summary>
    private sealed class Inside(IMoment now, JsonElement? state) : IMoment
    {
        public ContainerEvent Event => now.Event;
        public T State<T>() => (state ?? throw new InvalidOperationException("There is no state yet.")).Deserialize<T>()!;
        public bool Has(string setting) => now.Has(setting);
        public T Setting<T>(string name, params (string Name, object? Value)[] variables) => now.Setting<T>(name, variables);
        public T Saved<T>(string list, int place) => now.Saved<T>(list, place);
        public int SavedCount(string list) => now.SavedCount(list);
        public IEnumerable<LaneEnded> Ended => now.Ended;
    }
}
