using System.Text;

namespace Varia.Backend.Search;

/// <summary>
/// The global explorer.index.changed EVENT (docs/search-index.md, Tiers: Index changes are pushed; docs/ipc.md, Global
/// index events). The index calls it after its gates are released: <see cref="Attached"/> when a unit's tier attaches,
/// <see cref="Evicted"/> when hydrated targets leave memory, <see cref="Invalidated"/> when a Clear, key reset, mode change,
/// or turning saving off starts the index over. <c>invalidated</c> goes at once; <c>attached</c> and <c>evicted</c> coalesce per connection, at most
/// one of each every <see cref="CoalesceMs"/>.
/// <para>
/// Every global event is droppable (<c>ProtocolHost.Publish</c> refuses it while the control lane is full), and an edge must
/// never be lost, so each connection keeps what is unsent: a sticky invalidated flag and the pending attached and evicted
/// sets, each at most <see cref="MaxItems"/> names, past which the event says <c>truncated</c>. An edge is cleared only once
/// publish has queued its frame; <see cref="Tick"/> (the 1 s memory timer) sends what was refused again.
/// </para>
/// <para>
/// Lock order: <c>gate</c> is a leaf guarding only the pending state. Publish runs outside it, by one sender at a time, so
/// frames of a connection never cross and a caller never waits on the outbound queue under a lock of its own.
/// </para>
/// </summary>
internal sealed class IndexChangedNotifier : IDisposable
{
    /// <summary>The most databases, datasets or targets one event names; past it the event is marked truncated.</summary>
    public const int MaxItems = 64;
    /// <summary>UTF-8 byte budget for the names in one event (well below <c>ProtocolLimits.EventBody</c>, 256 KiB, so even
    /// 64 max-length multi-byte Unicode names can never produce an oversized frame that permanently fails Publish).</summary>
    public const int MaxNamesUtf8Bytes = 128 * 1024;
    /// <summary>The least time between two attached (or two evicted) events of one connection.</summary>
    public const long CoalesceMs = 500;
    /// <summary>The names' bounds, as main's zod schema has them: a name past them is not sent, and marks the event truncated.</summary>
    public const int MaxDatabaseChars = 128, MaxProjectChars = 128, MaxDatasetChars = 1024, MaxNameChars = 1024;

    private enum Reason { Invalidated, Attached, Evicted }

    private sealed class State
    {
        public long Sequence;
        public long InvalidationGen;
        public bool Invalidated;
        public bool AttachedPending, AttachedTruncated;
        public int AttachedBytes;
        public List<string> Databases = [];
        public List<(string Project, string Dataset)> Datasets = [];
        public bool EvictedPending, EvictedTruncated;
        public int EvictedBytes;
        public List<(string Project, string Dataset, string Name)> Targets = [];
        public long? AttachedSentAt, EvictedSentAt;
    }

    /// <summary>One edge taken out of a connection's state to be sent; put back when publish refuses it.</summary>
    private sealed record Taken(string ConnectionId, State State, Reason Reason, IndexChangedEvent Event, bool Truncated, long InvalidationGen,
        int NameBytes = 0, List<string>? Databases = null, List<(string Project, string Dataset)>? Datasets = null, List<(string Project, string Dataset, string Name)>? Targets = null);

    private readonly Func<object, bool> publish;
    private readonly Func<long> clock;
    private readonly Timer? timer;
    private readonly object gate = new();
    private readonly Dictionary<string, State> states = new(StringComparer.Ordinal);
    private int sending;
    private int again;

    /// <param name="publish">Sends a global EVENT and says whether its frame was queued (<c>ProtocolHost.Publish</c>).</param>
    /// <param name="clock">Milliseconds, for the checks; by default <see cref="Environment.TickCount64"/>, with a timer that sends
    /// a coalesced edge when its 500 ms are up. With a clock of its own nothing sends but the calls and <see cref="Tick"/>.</param>
    public IndexChangedNotifier(Func<object, bool> publish, Func<long>? clock = null)
    {
        this.publish = publish;
        this.clock = clock ?? (() => Environment.TickCount64);
        if (clock is null) timer = new Timer(_ => Flush(), null, Timeout.Infinite, Timeout.Infinite);
    }

    /// <summary>The connection's attach sequence: raised by every <see cref="Attached"/> call, 0 before the first.</summary>
    public long Sequence(string connectionId)
    {
        lock (gate) return states.TryGetValue(connectionId, out var state) ? state.Sequence : 0;
    }

    internal long InvalidationGeneration(string connectionId)
    {
        lock (gate) return states.TryGetValue(connectionId, out var state) ? state.InvalidationGen : 0;
    }

    /// <summary>Tiers attached: SQL Server <paramref name="databases"/>, or BigQuery <paramref name="datasets"/> with their projects.</summary>
    public void Attached(string connectionId, IEnumerable<string>? databases, IEnumerable<(string Project, string Dataset)>? datasets)
    {
        lock (gate)
        {
            var state = For(connectionId);
            state.Sequence++;
            state.AttachedPending = true;
            foreach (var database in databases ?? [])
            {
                if (database.Length is 0 or > MaxDatabaseChars) state.AttachedTruncated = true;
                else Add(state.Databases, database, DatabaseCost(database), ref state.AttachedBytes, ref state.AttachedTruncated);
            }
            foreach (var dataset in datasets ?? [])
            {
                if (dataset.Project.Length is 0 or > MaxProjectChars || dataset.Dataset.Length is 0 or > MaxDatasetChars) state.AttachedTruncated = true;
                else Add(state.Datasets, dataset, DatasetCost(dataset), ref state.AttachedBytes, ref state.AttachedTruncated);
            }
        }
        Flush();
    }

    /// <summary>Hydrated targets left memory; <paramref name="truncated"/> says there were more than the caller names, so the
    /// renderer un-records all of the connection's targets. A call naming none and not truncated sends nothing.</summary>
    public void Evicted(string connectionId, IEnumerable<(string Project, string Dataset, string Name)> targets, bool truncated = false)
    {
        lock (gate)
        {
            State? state = null;
            foreach (var target in targets)
            {
                state ??= For(connectionId);
                state.EvictedPending = true;
                if (target.Project.Length is 0 or > MaxProjectChars || target.Dataset.Length is 0 or > MaxDatasetChars || target.Name.Length is 0 or > MaxNameChars) state.EvictedTruncated = true;
                else Add(state.Targets, target, TargetCost(target), ref state.EvictedBytes, ref state.EvictedTruncated);
            }
            if (truncated)
            {
                state ??= For(connectionId);
                state.EvictedPending = state.EvictedTruncated = true;
            }
            if (state is null) return;
        }
        Flush();
    }

    /// <summary>The connection's index starts over (Clear, a new key, a mode change, or turning saving off): sent at once, never coalesced.
    /// Any prior coalesced <c>attached</c> edge is superseded and discarded so pre-invalidation attaches are never delivered after <c>invalidated</c>.</summary>
    public void Invalidated(string connectionId)
    {
        lock (gate)
        {
            var state = For(connectionId);
            state.InvalidationGen++;
            state.Invalidated = true;
            state.AttachedPending = false;
            state.AttachedTruncated = false;
            state.AttachedBytes = 0;
            state.Databases.Clear();
            state.Datasets.Clear();
        }
        Flush();
    }

    /// <summary>The connection is gone: what it had unsent goes with it.</summary>
    public void Forget(string connectionId)
    {
        lock (gate) states.Remove(connectionId);
    }

    /// <summary>The memory timer's check, once a second: sends what was refused, and coalesced edges whose time is up.</summary>
    public void Tick() => Flush();

    /// <summary>Connections with state (the checks).</summary>
    internal int Connections
    {
        get { lock (gate) return states.Count; }
    }

    public void Dispose() => timer?.Dispose();

    private State For(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) states[connectionId] = state = new State();
        return state;
    }

    private static int DatabaseCost(string database) => Encoding.UTF8.GetByteCount(database) + 32;
    private static int DatasetCost((string Project, string Dataset) dataset) =>
        Encoding.UTF8.GetByteCount(dataset.Project) + Encoding.UTF8.GetByteCount(dataset.Dataset) + 48;
    private static int TargetCost((string Project, string Dataset, string Name) target) =>
        Encoding.UTF8.GetByteCount(target.Project) + Encoding.UTF8.GetByteCount(target.Dataset) + Encoding.UTF8.GetByteCount(target.Name) + 64;

    private static void Add<T>(List<T> list, T item, int cost, ref int bytes, ref bool truncated)
    {
        if (list.Contains(item)) return;
        if (list.Count >= MaxItems || bytes + cost > MaxNamesUtf8Bytes) truncated = true;
        else
        {
            list.Add(item);
            bytes += cost;
        }
    }

    private static bool Due(long? sentAt, long now) => sentAt is not { } at || now - at >= CoalesceMs;

    /// <summary>One sender at a time; a call that finds one sending leaves it a note to look again, so no edge waits for a tick.</summary>
    private void Flush()
    {
        while (true)
        {
            Volatile.Write(ref again, 1);
            if (Interlocked.CompareExchange(ref sending, 1, 0) != 0) return;
            try
            {
                long? next = null;
                while (Interlocked.Exchange(ref again, 0) == 1) next = SendDue();
                // Outside the gate (Change takes the timer queue's lock), inside the sending guard so two flushes cannot
                // reorder a shorter delay behind a longer one; a disposed timer means the service is going.
                if (next is { } delay && timer is not null)
                    try { timer.Change(Math.Max(1, delay), Timeout.Infinite); } catch (ObjectDisposedException) { }
            }
            finally { Interlocked.Exchange(ref sending, 0); }
            if (Volatile.Read(ref again) == 0) return;
        }
    }

    /// <summary>Takes every edge that is due out of its state and publishes them in order (per connection: invalidated, attached,
    /// evicted). The first refusal puts it and every edge after it back. Returns how long until the next coalesced edge is due.</summary>
    private long? SendDue()
    {
        var taken = new List<Taken>();
        long? next = null;
        lock (gate)
        {
            var now = clock();
            foreach (var (id, state) in states)
            {
                if (state.Invalidated)
                {
                    state.Invalidated = false;
                    taken.Add(new Taken(id, state, Reason.Invalidated, new IndexChangedEvent(id, "invalidated", state.Sequence), false, state.InvalidationGen));
                }
                if (state.AttachedPending)
                {
                    if (Due(state.AttachedSentAt, now))
                    {
                        var (databases, datasets, truncated, attachedBytes) = (state.Databases, state.Datasets, state.AttachedTruncated, state.AttachedBytes);
                        (state.Databases, state.Datasets, state.AttachedTruncated, state.AttachedPending, state.AttachedBytes) = ([], [], false, false, 0);
                        taken.Add(new Taken(id, state, Reason.Attached, new IndexChangedEvent(id, "attached", state.Sequence,
                            Databases: databases.Count > 0 ? [.. databases] : null,
                            Datasets: datasets.Count > 0 ? [.. datasets.Select(item => new IndexChangedDataset(item.Project, item.Dataset))] : null,
                            Truncated: truncated ? true : null), truncated, state.InvalidationGen, NameBytes: attachedBytes, Databases: databases, Datasets: datasets));
                    }
                    else next = Math.Min(next ?? long.MaxValue, state.AttachedSentAt!.Value + CoalesceMs - now);
                }
                if (state.EvictedPending)
                {
                    if (Due(state.EvictedSentAt, now))
                    {
                        var (targets, truncated, evictedBytes) = (state.Targets, state.EvictedTruncated, state.EvictedBytes);
                        (state.Targets, state.EvictedTruncated, state.EvictedPending, state.EvictedBytes) = ([], false, false, 0);
                        taken.Add(new Taken(id, state, Reason.Evicted, new IndexChangedEvent(id, "evicted", state.Sequence,
                            Targets: [.. targets.Select(item => new IndexChangedTarget(item.Project, item.Dataset, item.Name))],
                            Truncated: truncated ? true : null), truncated, state.InvalidationGen, NameBytes: evictedBytes, Targets: targets));
                    }
                    else next = Math.Min(next ?? long.MaxValue, state.EvictedSentAt!.Value + CoalesceMs - now);
                }
            }
        }
        for (var i = 0; i < taken.Count; i++)
        {
            bool queued;
            try { queued = publish(taken[i].Event); }
            catch { queued = false; }
            if (queued)
            {
                Sent(taken[i]);
                continue;
            }
            Restore(taken.Skip(i));
            return next;
        }
        return next;
    }

    private void Sent(Taken edge)
    {
        if (edge.Reason == Reason.Invalidated) return;
        lock (gate)
        {
            var now = clock();
            if (edge.Reason == Reason.Attached) edge.State.AttachedSentAt = now;
            else edge.State.EvictedSentAt = now;
        }
    }

    /// <summary>Puts refused edges back, merged with what arrived meanwhile, under the same cap. A connection forgotten meanwhile keeps nothing.</summary>
    private void Restore(IEnumerable<Taken> edges)
    {
        lock (gate)
        {
            foreach (var edge in edges)
            {
                if (!states.TryGetValue(edge.ConnectionId, out var state) || !ReferenceEquals(state, edge.State)) continue;
                switch (edge.Reason)
                {
                    case Reason.Invalidated:
                        state.Invalidated = true;
                        break;
                    case Reason.Attached:
                        // Discard pre-invalidation attached edges that were refused while an invalidation arrived.
                        if (edge.InvalidationGen != state.InvalidationGen) break;
                        state.AttachedPending = true;
                        state.AttachedTruncated |= edge.Truncated;
                        var databases = edge.Databases!;
                        var datasets = edge.Datasets!;
                        var attachedBytes = edge.NameBytes;
                        foreach (var database in state.Databases) Add(databases, database, DatabaseCost(database), ref attachedBytes, ref state.AttachedTruncated);
                        foreach (var dataset in state.Datasets) Add(datasets, dataset, DatasetCost(dataset), ref attachedBytes, ref state.AttachedTruncated);
                        (state.Databases, state.Datasets, state.AttachedBytes) = (databases, datasets, attachedBytes);
                        break;
                    case Reason.Evicted:
                        state.EvictedPending = true;
                        state.EvictedTruncated |= edge.Truncated;
                        var targets = edge.Targets!;
                        var evictedBytes = edge.NameBytes;
                        foreach (var target in state.Targets) Add(targets, target, TargetCost(target), ref evictedBytes, ref state.EvictedTruncated);
                        (state.Targets, state.EvictedBytes) = (targets, evictedBytes);
                        break;
                }
            }
        }
    }
}
