namespace Varia.Backend.Common;

/// <summary>The running requests of a service that main names by the renderer's requestId (Object Explorer, scripting):
/// a duplicate id is refused, the count is bounded, and a disconnect cancels a connection's requests. Main keeps the
/// tombstones for ids cancelled before they arrived and sends a CANCEL frame for the rest, so none are needed here.</summary>
internal sealed class RequestRegistry(int capacity, string noun)
{
    private readonly object gate = new();
    private readonly Dictionary<string, Entry> running = new(StringComparer.Ordinal);

    public sealed class Entry(string connectionId, CancellationTokenSource source)
    {
        private volatile bool forgotten;
        public string ConnectionId { get; } = connectionId;
        /// <summary>A disconnect or shutdown cancelled it; the request answers CANCELLED rather than its own timeout.</summary>
        public bool Forgotten => forgotten;

        public void Forget()
        {
            forgotten = true;
            try { source.Cancel(); }
            catch (ObjectDisposedException) { /* Finished concurrently. */ }
            catch (AggregateException error) when (error.Flatten().InnerExceptions.All(static inner => inner is not OutOfMemoryException)) { /* A callback raced disposal. */ }
        }
    }

    public int Capacity { get; } = capacity;
    public int Count { get { lock (gate) return running.Count; } }

    /// <summary>Throws BUSY past the capacity and DUPLICATE_REQUEST for an id already running.</summary>
    public Entry Register(string requestId, string connectionId, CancellationTokenSource source)
    {
        lock (gate)
        {
            if (running.Count >= Capacity) throw new RequestException("BUSY", "Too many " + noun + " requests are running. Retry after some finish.");
            if (running.ContainsKey(requestId)) throw new RequestException("DUPLICATE_REQUEST", "This " + noun + " request is already running.");
            var entry = new Entry(connectionId, source);
            running.Add(requestId, entry);
            return entry;
        }
    }

    public void Unregister(string requestId, Entry entry)
    {
        lock (gate)
        {
            if (running.TryGetValue(requestId, out var current) && ReferenceEquals(current, entry))
                running.Remove(requestId);
        }
    }

    public void Forget(string connectionId)
    {
        List<Entry> targets;
        lock (gate) targets = [.. running.Values.Where(entry => entry.ConnectionId == connectionId)];
        foreach (var entry in targets) entry.Forget();
    }

    public void ForgetAll()
    {
        List<Entry> targets;
        lock (gate) targets = [.. running.Values];
        foreach (var entry in targets) entry.Forget();
    }
}
