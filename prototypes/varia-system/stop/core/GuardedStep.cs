using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Proof.Stop;

/// <summary>Gives a step the sign of the place it stands in, and does not begin it after a Stop.</summary>
[Tool("Guarded step")]
public sealed class GuardedStep : IGraphStep
{
    /// <summary>The setting of a step that may be repeated if its result is unknown.</summary>
    public const string RunItAgain = "run it again";

    public async Task<object?> RunAsync(IStepContext context, CancellationToken _)
    {
        StoppableExecution execution = StoppableExecution.Of(context.Setting<int>(Guarded.Execution));
        StopRun run = execution.Run;
        StopScope scope = run.Scope(context.Setting<string>(Guarded.Scope));
        // The process before this one ended while the step ran.
        if (context.Try > 1)
        {
            const string Died = "The process ended while the step ran.";
            run.MarkUnknown(context.Path, Died);
            // A cleanup begins again in any case. It is there to put things back, and nobody else does it.
            if (scope == run.Work && scope.Why is null && !context.Setting(RunItAgain, false)) throw new UnknownResultException(Died);
        }
        while (true)
        {
            if (scope.Why is { } early) throw new StopException(early);
            int before = run.Losses(context.Path);
            object? result = null;
            Exception? error = null;
            try
            {
                // Turned into JSON here, because it can be code that runs only when it is read, and that has to see a Stop too.
                using (StopSign.Enter(scope, context.Path)) result = JsonSerializer.SerializeToElement(await execution.Tools.Make<IGraphStep>(context.Setting<string>(Guarded.Tool)).RunAsync(context, StopSign.Token));
            }
            catch (Exception failed) { error = failed; }
            // Code that is called without the context of its step could not write it down, but its exception may have come here.
            if (error is not null && run.LostSince(context.Path, before) is null && LostIn(error) is { } found) run.MarkUnknown(context.Path, found.Message);
            // Whatever the step made of it, also if it ended well: a lost reply cannot be swallowed.
            if ((error is null ? run.MarkKnown(context.Path, before) : run.LostSince(context.Path, before)) is { } lost)
            {
                if (scope.Why is null && context.Setting(RunItAgain, false)) continue;
                throw error as UnknownResultException ?? new UnknownResultException(error is null ? lost : $"{lost} ({error.Message})");
            }
            // An error says nothing about a try before it whose result is unknown, also if this one was not stopped: a login that
            // failed does not tell what that one wrote. So only a try that ends well settles it.
            if (error is not null) throw scope.Why is { } why && error is not StopException ? new StopException($"{why} ({error.Message})") : error;
            // Work that ended well in spite of a Stop did its work. A cleanup that ran out of time has failed.
            return scope != run.Work && scope.Why is { } late ? throw new StopException(late) : result;
        }
    }

    private static UnknownResultException? LostIn(Exception? error) => error switch
    {
        null => null,
        UnknownResultException lost => lost,
        AggregateException several => several.InnerExceptions.Select(LostIn).FirstOrDefault(one => one is not null),
        _ => LostIn(error.InnerException)
    };
}
