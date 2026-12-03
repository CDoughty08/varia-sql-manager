namespace Varia.Backend.Live;

/// <summary>
/// Whose turn it is to sample (limits.live.perServer and statementsPerConnection): a subscription takes a turn on its server,
/// then on its connection id, before each sample, and gives both back after it. Turns are served first come, first served, so
/// with more views than turns every view samples in turn, a little later than asked, and none is shut out. A connection's turns
/// match its statement gates, so a sample that has its turn rarely waits at a gate (whose wait has a budget and fails BUSY).
/// Waiting holds nothing but a place in the queue, and cancelling the token leaves it. Queues exist only while something holds
/// or waits for a turn, so server and connection ids never accumulate. Nothing is logged.
/// </summary>
internal sealed class LiveTurns(int perServer, int perConnection)
{
    private readonly Lock gate = new();
    private readonly Dictionary<string, Queue> servers = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Queue> connections = new(StringComparer.Ordinal);

    /// <summary>Turns held now on a server (the checks read it).</summary>
    public int Holding(string server) { lock (gate) return servers.TryGetValue(server, out var queue) ? queue.Held : 0; }
    /// <summary>Samples waiting for a turn on a server (the checks read it).</summary>
    public int Waiting(string server) { lock (gate) return servers.TryGetValue(server, out var queue) ? queue.Waiters.Count : 0; }
    /// <summary>Server and connection queues that exist now (the checks read it: none once nothing holds or waits).</summary>
    public int Queues { get { lock (gate) return servers.Count + connections.Count; } }

    /// <summary>Waits for a turn on the server, then on the connection id, in that order (so two samples never wait for each
    /// other's), and returns the lease that gives both back.</summary>
    public async Task<IDisposable> TakeAsync(string server, string connectionId, CancellationToken token)
    {
        var onServer = await TakeAsync(servers, server, perServer, token).ConfigureAwait(false);
        try
        {
            var onConnection = await TakeAsync(connections, connectionId, perConnection, token).ConfigureAwait(false);
            return new Lease(() => { onConnection.Dispose(); onServer.Dispose(); });
        }
        catch
        {
            onServer.Dispose();
            throw;
        }
    }

    private async Task<IDisposable> TakeAsync(Dictionary<string, Queue> queues, string key, int capacity, CancellationToken token)
    {
        TaskCompletionSource waiter;
        Queue queue;
        lock (gate)
        {
            if (!queues.TryGetValue(key, out queue!)) queues[key] = queue = new Queue();
            if (queue.Held < capacity && queue.Waiters.Count == 0)
            {
                queue.Held++;
                return new Lease(() => Give(queues, key, queue));
            }
            waiter = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            queue.Waiters.AddLast(waiter);
        }
        using (token.Register(() =>
        {
            lock (gate)
            {
                // Still waiting: it leaves the queue. Already given the turn: the lease below gives it back.
                if (!queue.Waiters.Remove(waiter)) return;
                Drop(queues, key, queue);
            }
            waiter.TrySetCanceled(token);
        }))
        {
            try { await waiter.Task.ConfigureAwait(false); }
            catch (OperationCanceledException) when (waiter.Task.IsCanceled) { throw new OperationCanceledException(token); }
        }
        if (token.IsCancellationRequested)
        {
            Give(queues, key, queue);
            token.ThrowIfCancellationRequested();
        }
        return new Lease(() => Give(queues, key, queue));
    }

    /// <summary>A turn comes back: the longest waiter takes it, or the queue goes once nothing holds or waits.</summary>
    private void Give(Dictionary<string, Queue> queues, string key, Queue queue)
    {
        TaskCompletionSource? next = null;
        lock (gate)
        {
            if (queue.Waiters.First is { } first)
            {
                queue.Waiters.RemoveFirst();
                next = first.Value;
            }
            else
            {
                queue.Held--;
                Drop(queues, key, queue);
            }
        }
        // The turn passes straight to the waiter (Held stays): nobody can take it in between.
        next?.TrySetResult();
    }

    private static void Drop(Dictionary<string, Queue> queues, string key, Queue queue)
    {
        if (queue.Held == 0 && queue.Waiters.Count == 0 && queues.TryGetValue(key, out var current) && ReferenceEquals(current, queue)) queues.Remove(key);
    }

    private sealed class Queue
    {
        public int Held;
        public readonly LinkedList<TaskCompletionSource> Waiters = new();
    }

    private sealed class Lease(Action give) : IDisposable
    {
        private int given;
        public void Dispose() { if (Interlocked.Exchange(ref given, 1) == 0) give(); }
    }
}
