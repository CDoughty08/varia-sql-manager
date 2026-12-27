using System.Runtime.CompilerServices;

namespace Varia.Proof.Stop;

/// <summary>The work was stopped, or a cleanup ran out of time.</summary>
public sealed class StopException(string message) : OperationCanceledException(message);

/// <summary>A step says with this that it does not know whether its work was done, for example because a reply was lost.</summary>
public sealed class UnknownResultException(string message) : Exception(message);

/// <summary>
/// What code sees of a Stop. It always speaks for the place where it is called: work sees the Stop, and a cleanup sees only
/// that its own time is over. So the same loop can be used in both.
/// </summary>
public static class StopSign
{
    internal sealed record Place(StopScope Scope, string Step);

    // It follows await, Task.Run and new threads.
    private static readonly AsyncLocal<Place?> here = new();

    /// <summary>For everything that takes a token. In a cleanup it is another one than in the work, so ask again there.</summary>
    public static CancellationToken Token => here.Value?.Scope.Token ?? CancellationToken.None;

    public static bool Stopped => here.Value?.Scope.Why is not null;

    /// <summary>Varia adds this to every loop that it compiles. As long as nothing was stopped it only reads one field.</summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void Check()
    {
        if (Volatile.Read(ref Raised.Any)) CheckHere();
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void CheckHere()
    {
        if (here.Value?.Scope.Why is { } why) throw new StopException(why);
    }

    /// <summary>Everything until the end of this is a cleanup with a time of its own. Varia puts it into every finally block.</summary>
    public static Entered Cleanup()
    {
        if (here.Value is not { } place) return default;
        StopScope scope = place.Scope.Run.BeginCleanup();
        here.Value = new(scope, place.Step);
        return new(place, scope);
    }

    /// <summary>Notes that a cleanup must run later, so that it can be listed if the process ends before. Not after a Stop.</summary>
    public static Debt Owe(string name)
    {
        Check();
        return here.Value is { } place ? new(place.Scope.Run, place.Scope.Run.Owe($"{place.Step}: {name}")) : default;
    }

    internal static Entered Enter(StopScope scope, string step)
    {
        Place? before = here.Value;
        here.Value = new(scope, step);
        return new(before, null);
    }

    public readonly struct Entered : IDisposable
    {
        private readonly Place? before;
        private readonly StopScope? cleanup;
        private readonly bool entered;

        internal Entered(Place? before, StopScope? cleanup) => (this.before, this.cleanup, entered) = (before, cleanup, true);

        public void Dispose()
        {
            if (!entered) return;
            here.Value = before;
            cleanup?.Run.EndCleanup(cleanup.Id);
        }
    }

    public readonly struct Debt
    {
        private readonly StopRun? run;
        private readonly string? id;

        internal Debt(StopRun run, string id) => (this.run, this.id) = (run, id);

        public void Done() => run?.Done(id!);
    }

    // Apart from the rest, because a class that must first make its fields costs more to read.
    internal static class Raised
    {
        public static bool Any;
    }
}

/// <summary>The work of an execution, or one run of one cleanup. Each is stopped by itself.</summary>
public sealed class StopScope
{
    private readonly CancellationTokenSource source = new();
    private volatile string? why;

    internal StopScope(StopRun run, string id) => (Run, Id) = (run, id);

    internal StopRun Run { get; }
    public string Id { get; }
    /// <summary>Why it was stopped, or null.</summary>
    public string? Why => why;
    internal CancellationToken Token => source.Token;

    internal void Trip(string reason)
    {
        if (why is not null) return;
        why = reason;
        Volatile.Write(ref StopSign.Raised.Any, true);
        // On a thread of its own: what a library hangs on a token runs here, and may never return.
        new Thread(() => { try { source.Cancel(); } catch (AggregateException) { } }) { IsBackground = true, Name = "stop" }.Start();
    }
}
