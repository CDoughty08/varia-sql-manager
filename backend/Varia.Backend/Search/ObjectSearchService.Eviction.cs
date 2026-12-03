namespace Varia.Backend.Search;

/// <summary>
/// The cache core's eviction (docs/index-tiering-plan.md, Evicting and loading parts): strict least-recently-used order of
/// (unit, tier) across connections through <see cref="IndexLedger"/>, leased tiers and parts with no saved copy skipped, wired into
/// the admission queue's head (<see cref="IndexAdmissionQueue.Evict"/>), the names cap enforced by a background evictor after every
/// gate is released, and a lowered limit evicting at once. Enabled by default (<see cref="EvictionEnabled"/>) now that both the
/// rebuild and editor-lookup lanes have landed.
/// </summary>
internal sealed partial class ObjectSearchService
{
    private int evictionEnabled;
    private long evictions, evictedFreed, wholeEvictions;
    private int namesCapRunning;
    private int namesCapDirty;

    /// <summary>The internal eviction flag: on by default. When on, the admission queue's head evicts, the names cap is enforced in the
    /// background, and lowering the limit evicts down to it.</summary>
    internal bool EvictionEnabled
    {
        get => Volatile.Read(ref evictionEnabled) != 0;
        set
        {
            Volatile.Write(ref evictionEnabled, value ? 1 : 0);
            admission.Evict = value ? EvictForAdmission : null;
            namesCap.OverageSignaled = value ? _ => ScheduleNamesCap() : null;
            LookupReserveTimeout = value ? TimeSpan.FromMilliseconds(300) : null;
            if (value)
            {
                ScheduleNamesCap();
                EvictDownToLimit();
            }
        }
    }

    /// <summary>How many (unit, tier) evictions ran, what they gave back at once, and how many whole hydrated-only units went.</summary>
    internal (long Evictions, long Freed, long Whole) EvictionCounts => (Interlocked.Read(ref evictions), Interlocked.Read(ref evictedFreed), Interlocked.Read(ref wholeEvictions));

    /// <summary>A check's hook: called before each eviction with the unit and tier.</summary>
    internal Action<DatabaseIndex, IndexLedgerTier>? Evicting { get; set; }

    /// <summary>Told (after every gate is released) of the hydrated targets a whole-unit eviction of a hydrated-only dataset dropped,
    /// by connection: what <c>explorer.index.changed</c> (<c>evicted</c>) names.</summary>
    internal Action<string, IReadOnlyList<(string Project, string Dataset, string Name)>, bool>? HydratedEvicted { get; set; }

    /// <summary>The checks' way in: a connection's index (made if new), saving through the store under <paramref name="scope"/>.</summary>
    internal ConnectionIndex IndexForChecks(string connectionId, IndexStoreScope? scope = null)
    {
        var state = GetOrAddState(connectionId);
        if (scope is not null) state.Index.Sink ??= Store.Sink(scope);
        return state.Index;
    }

    /// <summary>The checks' way in: marks a test connection's index built (and BigQuery when requested) for lookup checks.</summary>
    internal void MarkReadyForChecks(string connectionId, bool bigQuery = false)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate)
        {
            state.BigQuery = bigQuery;
            state.Built = true;
        }
    }

    /// <summary>The checks' way in: records a dataset as hydrated-only for a connection.</summary>
    internal void HydratedOnlyForChecks(string connectionId, string project, string dataset)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate)
        {
            state.BigQuery = true;
            state.HydratedOnlyDatasets.Add((project, dataset));
        }
    }

    private long EvictForAdmission(long needed, long keepFree, IndexAdmissionPriority priority, CancellationToken token) => EvictBytes(needed, token);

    /// <summary>Evicts in strict least-recently-used order until <paramref name="needed"/> bytes were given back (or nothing evictable is
    /// left): lower tiers first (children, definitions, listings), then the least recent names, which leave their units' stubs. Takes
    /// no gate itself; each eviction runs under its own connection's gate and the unit's. Answers what was given back at once (a
    /// leased tier gives its bytes back when its last lease ends, into the admission queue's head).</summary>
    internal long EvictBytes(long needed, CancellationToken token = default)
    {
        if (!EvictionEnabled || needed <= 0) return 0;
        long freed = 0;
        foreach (var allowed in (ReadOnlySpan<IndexLedgerTier>)[IndexLedgerTier.LowerTiers, IndexLedgerTier.Names])
        {
            while (freed < needed)
            {
                token.ThrowIfCancellationRequested();
                var victims = ledger.PickVictims(needed - freed, allowed, CanEvict, maxVictims: 256);
                if (victims.Count == 0) break;
                var progress = false;
                foreach (var victim in victims)
                {
                    token.ThrowIfCancellationRequested();
                    var (got, did) = EvictOne(victim.Entry, victim.Tier);
                    freed += got;
                    progress |= did;
                    if (freed >= needed) break;
                }
                if (!progress) break;
            }
            if (freed >= needed) break;
        }
        return freed;
    }

    /// <summary>Evicts only lower tiers (children, definitions, listings) in strict LRU order until <see cref="IndexBudget.Free"/>
    /// reaches <paramref name="targetFree"/> (accounting for negative <c>budget.Free</c> and bytes absorbed by admission) or nothing
    /// evictable remains, without evicting other connections' hot Names (startup's Names-cap check already bounds Names).</summary>
    internal long EvictLowerTiersForStartup(long targetFree, CancellationToken token = default)
    {
        if (!EvictionEnabled || targetFree <= 0) return 0;
        long freed = 0;
        while (true)
        {
            var deficit = targetFree - budget.Free;
            if (deficit <= 0) break;
            token.ThrowIfCancellationRequested();
            var victims = ledger.PickVictims(deficit, IndexLedgerTier.LowerTiers, CanEvict, maxVictims: 256);
            if (victims.Count == 0) break;
            var progress = false;
            foreach (var victim in victims)
            {
                token.ThrowIfCancellationRequested();
                var (got, did) = EvictOne(victim.Entry, victim.Tier);
                freed += got;
                progress |= did;
                if (budget.Free >= targetFree) break;
            }
            if (!progress) break;
        }
        return freed;
    }

    /// <summary>Whether a ledger candidate may be evicted now: hot, not leased, not a rebuild's pinned predecessor, not a pass-1 dataset
    /// whose pass 2 saves it; and either with a saved copy (while the store is saving) or one whose disk copy is gone (all evictable),
    /// or a hydrated-only dataset (evicted whole). A part with no saved copy is never dropped (Tiers, No key store, or saving off).</summary>
    private bool CanEvict(IndexLedgerEntry entry, IndexLedgerTier tier)
    {
        var unit = entry.Unit;
        if (unit.PendingPass2 || unit.Pins > 0 || !unit.IsHot(tier) || unit.Leased(tier)) return false;
        if (unit.HydratedOnly) return tier == IndexLedgerTier.Names;
        if (Store.Configured && !Store.Saves && !Store.Db.Terminal) return false;
        return unit.DiskCopy == IndexDiskCopy.Gone || (unit.DiskCopy == IndexDiskCopy.Saved && (Store.Saves || !Store.Configured));
    }

    private (long Freed, bool Evicted) EvictOne(IndexLedgerEntry entry, IndexLedgerTier tier)
    {
        if (!states.TryGetValue(entry.ConnectionId, out var state)) return (0, false);
        var unit = entry.Unit;
        if (unit.HydratedOnly) return EvictHydrated(state, unit);
        if (Store.Configured && !Store.Saves && !Store.Db.Terminal) return (0, false);
        if (unit.DiskCopy == IndexDiskCopy.Saved && Store.Configured && !Store.Saves) return (0, false);
        Evicting?.Invoke(unit, tier);
        var (freed, evicted) = state.Index.Evict(unit, tier, skipLeased: true, requireEvictable: true);
        if (evicted)
        {
            Interlocked.Increment(ref evictions);
            Interlocked.Add(ref evictedFreed, freed);
            Changed();
        }
        return (freed, evicted);
    }

    /// <summary>A hydrated-only dataset (outside the index, never saved) is evicted as a whole unit, with no stub left behind: it leaves
    /// the connection's index and its set, and once every gate is released <c>explorer.index.changed</c> (<c>evicted</c>) names its
    /// targets, so the renderer un-records them and the next hover hydrates again.</summary>
    private (long Freed, bool Evicted) EvictHydrated(State state, DatabaseIndex unit)
    {
        if (unit.Dataset is not { } dataset) return (0, false);
        Evicting?.Invoke(unit, IndexLedgerTier.Names);
        List<(string Project, string Dataset, string Name)> targets = [];
        var truncated = false;
        long freed;
        lock (state.Gate)
        {
            if (!ReferenceEquals(state.Index.Get(unit.Key), unit) || !state.HydratedOnlyDatasets.Contains((unit.Database, dataset))) return (0, false);
            var table = unit.Table;
            for (var at = 0; at < table.NamesCount; at++)
            {
                if (table.Kind(at) == "bqDataset" || table.Parent(at) >= 0) continue;
                if (targets.Count == IndexChangedLimits.Items) { truncated = true; break; }
                targets.Add((unit.Database, dataset, table.Name(at)));
            }
            bool removed;
            (removed, freed) = state.Index.RemoveForEviction(unit, skipLeased: true, skipPinned: true);
            if (!removed) return (0, false);
            state.HydratedOnlyDatasets.Remove((unit.Database, dataset));
        }
        Interlocked.Increment(ref evictions);
        Interlocked.Increment(ref wholeEvictions);
        Interlocked.Add(ref evictedFreed, freed);
        Changed();
        if (targets.Count > 0 || truncated)
        {
            HydratedEvicted?.Invoke(state.Connection ?? "", targets, truncated);
            if (state.Connection is { Length: > 0 } connId)
                IndexChanges?.Evicted(connId, targets, truncated);
        }
        return (freed, true);
    }

    /// <summary>The names cap is never enforced inside a put: an overage recorded there wakes this, which runs once every gate is
    /// released, on the thread pool, and evicts the least recent names until the cap holds (or nothing evictable is left).</summary>
    private void ScheduleNamesCap()
    {
        if (!EvictionEnabled || namesCap.RecordedOverageBytes <= 0) return;
        Volatile.Write(ref namesCapDirty, 1);
        if (Interlocked.CompareExchange(ref namesCapRunning, 1, 0) != 0) return;
        _ = Task.Run(() =>
        {
            try
            {
                while (true)
                {
                    Interlocked.Exchange(ref namesCapDirty, 0);
                    EnforceNamesCap();
                    if (Volatile.Read(ref namesCapDirty) != 0) continue;
                    Interlocked.Exchange(ref namesCapRunning, 0);
                    if (Volatile.Read(ref namesCapDirty) == 0) return;
                    if (Interlocked.CompareExchange(ref namesCapRunning, 1, 0) != 0) return;
                }
            }
            catch (Exception)
            {
                Interlocked.Exchange(ref namesCapRunning, 0);
            }
        });
    }

    /// <summary>Evicts the least recent names (each leaving its unit's stub) until what Names holds fits the names cap. Answers what it
    /// gave back. Takes no gate itself.</summary>
    internal long EnforceNamesCap()
    {
        if (!EvictionEnabled) return 0;
        long freed = 0;
        while (true)
        {
            var over = namesCap.Recalculate();
            if (over <= 0) break;
            var victims = ledger.PickVictims(over, IndexLedgerTier.Names, CanEvict, maxVictims: 256);
            if (victims.Count == 0) break;
            var progress = false;
            foreach (var victim in victims)
            {
                var (got, did) = EvictOne(victim.Entry, IndexLedgerTier.Names);
                freed += got;
                progress |= did;
                if (namesCap.Recalculate() <= 0) break;
            }
            if (!progress) break;
        }
        return freed;
    }

    /// <summary>A lowered limit evicts down to it at once, but for parts with no saved copy (which are never dropped), leased tiers
    /// and shared texts, which go once their leases end.</summary>
    internal long EvictDownToLimit()
    {
        if (!EvictionEnabled) return 0;
        var over = budget.Used - budget.Limit;
        var freed = over > 0 ? EvictBytes(over) : 0;
        if (namesCap.Recalculate() > 0) freed += EnforceNamesCap();
        return freed;
    }
}

/// <summary>Bounds on <c>explorer.index.changed</c>'s lists (docs/ipc.md).</summary>
internal static class IndexChangedLimits
{
    /// <summary>The most units or targets one event names; past it the event is marked truncated.</summary>
    public const int Items = 64;
}
