using System.Runtime.CompilerServices;

namespace Varia.Proof.Stop;

/// <summary>The work was stopped, or a cleanup ran out of time.</summary>
public sealed class StopException(string message) : OperationCanceledException(message);

/// <summary>
/// A step says with this that it does not know whether its work was done, for example because a reply was lost. That is
/// written down as soon as the exception is made. It may never arrive: a cleanup that fails replaces it, and a catch such as
/// that of For each takes it for an ordinary failure.
/// </summary>
public sealed class UnknownResultException : Exception
{
    public UnknownResultException(string message) : base(message) => StopSign.Lost(message);
}

/// <summary>
/// What code sees of a Stop. It always speaks for the place where it is called: work sees the Stop, and a cleanup sees only
/// that its own time is over. So the same loop can be used in both.
/// </summary>
public static class StopSign
{
    /// <summary>
    /// Where a piece of work runs. Each has a source of its own for the token: a source tells its waiters one after the
    /// other, and .NET may go on with their code in between, also with a cleanup that takes long or never returns. No other
    /// piece ever gets the same one, also when this one is over: what it left behind may still wait with it.
    /// </summary>
    /// <param name="row">Late cleanups of the same row are counted together. See <see cref="StopJournal.TooMany"/>.</param>
    internal sealed class Place(StopScope scope, string step, string row)
    {
        private static long rows;
        private CancellationTokenSource? source;

        public StopScope Scope => scope;
        public string Step => step;
        public string Row => row;
        public static string NewRow() => $"{Interlocked.Increment(ref rows)}";
        public CancellationToken Token => (Volatile.Read(ref source) ?? scope.Lend(ref source)).Token;
    }

    // It follows await, Task.Run and new threads.
    private static readonly AsyncLocal<Place?> here = new();

    /// <summary>For everything that takes a token. In a cleanup it is another one than in the work, so ask again there.</summary>
    public static CancellationToken Token => here.Value?.Token ?? CancellationToken.None;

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

    /// <summary>
    /// The execution was stopped already. Varia asks this before every try with a finally block, and when an object with a
    /// Dispose is made. What began before the Stop was due then. What begins later may go on for ever.
    /// </summary>
    public static bool Late => Volatile.Read(ref Raised.Any) && here.Value?.Scope.Run.Work.Why is not null;

    /// <summary>Everything until the end of this is a cleanup with a time of its own. Varia puts it into every finally block.</summary>
    /// <param name="late">What it cleans up began after the Stop, so it is counted.</param>
    public static Entered Cleanup(bool late = true)
    {
        if (here.Value is not { } place) return default;
        StopScope scope = place.Scope.Run.BeginCleanup(late && Late ? place : null);
        here.Value = new(scope, place.Step, place.Row);
        return new(place, scope);
    }

    /// <summary>The same for a Dispose. After a Stop an object is cleaned up once without being counted, but not again and again.</summary>
    public static Entered Cleanup(ref bool late)
    {
        bool before = late;
        if (Late) late = true;
        return Cleanup(before);
    }

    /// <summary>
    /// Everything until the end of this learns of a Stop by itself, and not after the work beside it. For work that runs
    /// beside other work in one step: put it around each piece, and ask for the token inside it.
    /// </summary>
    public static Entered Apart() => here.Value is { } place ? Enter(place.Scope, place.Step) : default;

    /// <summary>Notes that a cleanup must run later, so that it can be listed if the process ends before. Not after a Stop.</summary>
    public static Debt Owe(string name)
    {
        Check();
        return here.Value is { } place ? new(place.Scope.Run, place.Scope.Run.Owe($"{place.Step}: {name}")) : default;
    }

    /// <summary>The step that runs here does not know what became of its work.</summary>
    internal static void Lost(string message)
    {
        if (here.Value is { } place) place.Scope.Run.MarkUnknown(place.Step, message);
    }

    internal static Entered Enter(StopScope scope, string step)
    {
        Place? before = here.Value;
        // What begins after the Stop has no row of its own: code that goes on for ever could begin one after the other.
        here.Value = new(scope, step, before is not null && Late ? before.Row : Place.NewRow());
        return new(before, null);
    }

    public readonly struct Entered : IDisposable
    {
        private readonly bool entered;
        private readonly Place? before;
        private readonly StopScope? cleanup;

        internal Entered(Place? before, StopScope? cleanup) => (entered, this.before, this.cleanup) = (true, before, cleanup);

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
    private readonly Lock key = new();
    // For what asks after the Stop. Nothing can wait with it, because it is over already, so all may share it.
    private static readonly CancellationTokenSource over = new();
    // One for each place that asked for a token. None is thrown away or used again before the end: nobody can say whether
    // work that was left behind still waits with it.
    private readonly List<CancellationTokenSource> sources = [];
    private volatile string? why;

    static StopScope() => over.Cancel();

    /// <param name="from">Where the code was that began this cleanup, or null if the cleanup is not counted.</param>
    internal StopScope(StopRun run, string id, StopSign.Place? from = null) => (Run, Id, From) = (run, id, from);

    internal StopRun Run { get; }
    public string Id { get; }
    internal StopSign.Place? From { get; }
    /// <summary>Why it was stopped, or null.</summary>
    public string? Why => why;

    /// <summary>Whether this is the cleanup lane of a container. Its id begins with those of the cleanup lanes around it.</summary>
    internal bool IsLane => Id.StartsWith('/');
    /// <summary>When its time began, or 0. Only for a cleanup, and so are the next two.</summary>
    internal long Since { get; set; }
    /// <summary>How long the core could begin nothing in that time, because it waited for a container that is not part of this cleanup.</summary>
    internal TimeSpan Held { get; set; }
    /// <summary>How much longer it got for that.</summary>
    internal TimeSpan Longer { get; set; }

    internal CancellationTokenSource Lend(ref CancellationTokenSource? place)
    {
        lock (key)
        {
            if (place is not null) return place;
            CancellationTokenSource source = over;
            if (why is null) sources.Add(source = new());
            Volatile.Write(ref place, source);
            return source;
        }
    }

    internal void Trip(string reason)
    {
        lock (key)
        {
            if (why is not null) return;
            why = reason;
            Volatile.Write(ref StopSign.Raised.Any, true);
            Tell([.. sources]);
            sources.Clear();
        }
    }

    /// <summary>
    /// What waits with a token goes on in here, and may never return. So no source may wait for another one. A thread for each
    /// would be too much after a long execution, where nearly all belong to work that is over. So a few threads take one
    /// after the other, and as long as some are left there are soon twice as many.
    /// </summary>
    private static void Tell(CancellationTokenSource[] sources)
    {
        const int First = 64;
        int left = sources.Length;
        // The last ones first, because they belong to what runs now.
        int threads = Begin(Math.Min(First, left));
        if (threads < sources.Length) Start(() =>
        {
            while (true)
            {
                Thread.Sleep(10);
                if (Volatile.Read(ref left) is not (> 0 and var more)) return;
                threads += Begin(Math.Min(threads, more));
            }
        });

        int Begin(int count)
        {
            for (int one = 0; one < count; one++) Start(() =>
            {
                while (Interlocked.Decrement(ref left) is >= 0 and var next)
                {
                    try { sources[next].Cancel(); } catch (AggregateException) { }
                }
            });
            return count;
        }

        static void Start(ThreadStart act) => new Thread(act) { IsBackground = true, Name = "stop" }.Start();
    }
}
