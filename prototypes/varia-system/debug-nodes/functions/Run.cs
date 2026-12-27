using System.Diagnostics;

namespace Varia.Proof.DebugNodes;

/// <summary>What every Function gets: when to stop, and in a debug build also where it was called from.</summary>
public readonly record struct Run(CancellationToken Stop)
{
#if STOPS
    public required At At { get; init; }
#endif
}

/// <summary>A time limit on a container. Its clock can stand still while the container is paused.</summary>
public sealed class TimeLimit : IDisposable
{
    private readonly Lock guard = new();
    private readonly CancellationTokenSource source;
    private TimeSpan left;
    private long since = Stopwatch.GetTimestamp();
    private int held;

    public TimeLimit(TimeSpan limit, CancellationToken stop)
    {
        left = limit;
        source = CancellationTokenSource.CreateLinkedTokenSource(stop);
        source.CancelAfter(limit);
    }

    public CancellationToken Token => source.Token;

    public void Hold()
    {
        lock (guard)
        {
            if (held++ > 0) return;
            source.CancelAfter(Timeout.InfiniteTimeSpan);
            left -= Stopwatch.GetElapsedTime(since);
        }
    }

    public void Release()
    {
        lock (guard)
        {
            if (--held > 0) return;
            since = Stopwatch.GetTimestamp();
            source.CancelAfter(left > TimeSpan.Zero ? left : TimeSpan.Zero);
        }
    }

    public void Dispose() => source.Dispose();
}

public static class Loop
{
    /// <summary>For each with a maximum at once. After a failed item or Stop it starts no new ones, and lets the running ones end.</summary>
    public static async Task ForEachAsync<T>(IReadOnlyList<T> items, int atOnce, Func<T, Task> body, CancellationToken stop)
    {
        int next = -1, failed = 0;
        async Task Lane()
        {
            while (Volatile.Read(ref failed) == 0 && !stop.IsCancellationRequested && Interlocked.Increment(ref next) is var turn && turn < items.Count)
                try { await body(items[turn]); }
                catch { Volatile.Write(ref failed, 1); throw; }
        }
        await Task.WhenAll(Enumerable.Range(0, Math.Min(atOnce, items.Count)).Select(_ => Task.Run(Lane, CancellationToken.None)));
        stop.ThrowIfCancellationRequested();
    }
}
