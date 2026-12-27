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
        StopScope scope = execution.Run.Scope(context.Setting<string>(Guarded.Scope));
        // The process before this one ended while the step ran.
        if (context.Try > 1)
        {
            execution.Run.MarkUnknown(context.Path);
            // A cleanup begins again in any case. It is there to put things back, and nobody else does it.
            if (scope == execution.Run.Work && scope.Why is null && !context.Setting(RunItAgain, false)) throw new UnknownResultException("The process ended while the step ran.");
        }
        while (true)
        {
            if (scope.Why is { } early) throw new StopException(early);
            try
            {
                object? result;
                using (StopSign.Enter(scope, context.Path)) result = await execution.Tools.Make<IGraphStep>(context.Setting<string>(Guarded.Tool)).RunAsync(context, StopSign.Token);
                execution.Run.MarkKnown(context.Path);
                // Work that ended well in spite of a Stop did its work. A cleanup that ran out of time has failed.
                return scope != execution.Run.Work && scope.Why is { } late ? throw new StopException(late) : result;
            }
            catch (UnknownResultException)
            {
                execution.Run.MarkUnknown(context.Path);
                if (scope.Why is not null || !context.Setting(RunItAgain, false)) throw;
            }
            catch (Exception error)
            {
                // This says nothing about a try before it whose result is unknown, also if this one was not stopped: a login that
                // failed does not tell what that one wrote. So only a try that ends well settles it.
                if (scope.Why is { } why && error is not StopException) throw new StopException($"{why} ({error.Message})");
                throw;
            }
        }
    }
}
