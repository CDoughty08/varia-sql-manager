namespace Varia.Backend.Search;

/// <summary>Result of preparing cold tiers and lookup-array bytes before an editor lookup, completion, or hover.</summary>
internal sealed record PreparedColdLookup(
    IndexReservation? LookupReservation,
    HashSet<string> LoadingUnits,
    Dictionary<string, PartLoadOutcome> Outcomes,
    bool TimedOut,
    bool Capped) : IDisposable
{
    public void Dispose() => LookupReservation?.Dispose();
}

/// <summary>
/// Bounded cold-part waiting, single-flight coalescing per connection, and async <c>language.lookup</c> / SQL Server
/// language pre-pass preparation (docs/search-index.md, Editor lookups while a part loads).
/// <list type="bullet">
/// <item>Waiters coalesce onto an in-flight cold load covering the same <c>(unit, tier)</c> — a cancelled drawer's wait
/// never blocks the next item on the same database and costs no extra read.</item>
/// <item>At most <see cref="MaxConnectionColdLoads"/> (1) distinct cold load in flight per connection, and at most
/// <see cref="MaxBackendWaiters"/> (8) concurrent waiting requests across the backend; requests past either cap answer
/// <c>loading</c> at once.</item>
/// <item>A request touching several cold units counts as one waiter and reserves room for all cold tiers plus
/// <see cref="TableLookup.BytesFor(int, int, int)"/> in one admission reservation before any lease or document lock.</item>
/// <item>When the last waiter leaves an in-flight load (timeout or cancellation), its admission ticket is demoted to
/// <see cref="IndexAdmissionPriority.Background"/> while the load finishes under connection lifetime.</item>
/// </list>
/// </summary>
internal sealed partial class ObjectSearchService
{
    internal const int MaxBackendWaiters = 8;
    internal const int MaxConnectionColdLoads = 1;

    /// <summary>Maximum wait for hover, Go To Definition, preview drawers, and waiting <c>language.lookup</c> calls (8 s).</summary>
    internal TimeSpan HoverWaitBudget { get; set; } = TimeSpan.FromSeconds(8);
    /// <summary>Maximum wait for SQL Server completion before answering from hot tiers with <c>isIncomplete = true</c> (300 ms).</summary>
    internal TimeSpan CompletionWaitBudget { get; set; } = TimeSpan.FromMilliseconds(300);
    /// <summary>Margin subtracted from a request's remaining protocol deadline when clamping a wait.</summary>
    internal TimeSpan DeadlineMargin { get; set; } = TimeSpan.FromMilliseconds(500);
    /// <summary>Timeout for an interactive cold-part admission reservation before answering <see cref="PartLoadOutcome.Partial"/>.</summary>
    internal TimeSpan PartLoadReserveTimeout { get; set; } = TimeSpan.FromSeconds(5);

    private int activeLookupWaiters;

    /// <summary>Current number of active cold-part waiters across the backend (capped at <see cref="MaxBackendWaiters"/>).</summary>
    internal int ActiveLookupWaiters => Volatile.Read(ref activeLookupWaiters);

    /// <summary>Whether <paramref name="connectionId"/> currently has an active cold-load batch in flight (for checks).</summary>
    internal bool HasActiveColdLoadForChecks(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return false;
        lock (state.Gate) return state.ActiveColdLoad is not null;
    }

    private sealed partial class State
    {
        /// <summary>The single distinct cold-part load batch currently in flight on this connection (under Gate).</summary>
        public InFlightColdLoad? ActiveColdLoad;
    }

    private sealed class InFlightColdLoad
    {
        public readonly object Gate = new();
        public readonly Dictionary<string, IndexLedgerTier> Targets;
        public readonly TaskCompletionSource<Dictionary<string, PartLoadOutcome>> Completion =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Waiters;
        private IndexAdmissionTicket? ticket;
        private IndexAdmissionPriority? appliedPriority;
        private bool syncingPriority;
        private IndexReservation? pendingLookupReservation;
        private bool lookupClaimed;
        private bool initiatorGone;

        public InFlightColdLoad(Dictionary<string, IndexLedgerTier> targets, int initialWaiters)
        {
            Targets = targets;
            Waiters = initialWaiters;
        }

        public bool Covers(string unitKey, IndexLedgerTier needed) =>
            Targets.TryGetValue(unitKey, out var loading) && (loading & needed) == needed;

        public bool HasWaiters { get { lock (Gate) return Waiters > 0; } }
        public IndexAdmissionPriority CurrentPriority => HasWaiters ? IndexAdmissionPriority.Interactive : IndexAdmissionPriority.Background;

        public void AttachTicket(IndexAdmissionTicket newTicket)
        {
            lock (Gate)
            {
                ticket = newTicket;
                appliedPriority = null;
            }
            SyncTicketPriority();
        }

        public void AddWaiterLocked()
        {
            lock (Gate) Waiters++;
        }

        public void SyncPriority() => SyncTicketPriority();

        public void RemoveWaiter(bool isInitiator)
        {
            IndexReservation? toDispose = null;
            lock (Gate)
            {
                if (isInitiator)
                {
                    initiatorGone = true;
                    if (!lookupClaimed && pendingLookupReservation is not null)
                    {
                        toDispose = pendingLookupReservation;
                        pendingLookupReservation = null;
                        lookupClaimed = true;
                    }
                }
                if (Waiters > 0) Waiters--;
            }
            SyncTicketPriority();
            toDispose?.Dispose();
        }

        private void SyncTicketPriority()
        {
            while (true)
            {
                IndexAdmissionTicket? target;
                IndexAdmissionPriority desired;
                lock (Gate)
                {
                    if (syncingPriority) return;
                    target = ticket;
                    if (target is null) return;
                    desired = Waiters > 0 ? IndexAdmissionPriority.Interactive : IndexAdmissionPriority.Background;
                    if (appliedPriority == desired) return;
                    syncingPriority = true;
                }
                var applied = false;
                try
                {
                    if (desired == IndexAdmissionPriority.Interactive) target.PromoteToInteractive();
                    else target.DemoteToBackground();
                    applied = true;
                }
                finally
                {
                    lock (Gate)
                    {
                        if (applied && ReferenceEquals(ticket, target)) appliedPriority = desired;
                        syncingPriority = false;
                    }
                }
            }
        }

        public void SetLookupReservation(IndexReservation? reservation)
        {
            if (reservation is null) return;
            var disposeNow = false;
            lock (Gate)
            {
                if (initiatorGone || lookupClaimed) disposeNow = true;
                else pendingLookupReservation = reservation;
            }
            if (disposeNow) reservation.Dispose();
        }

        public IndexReservation? ClaimLookupReservation()
        {
            lock (Gate)
            {
                if (lookupClaimed) return null;
                lookupClaimed = true;
                var taken = pendingLookupReservation;
                pendingLookupReservation = null;
                return taken;
            }
        }
    }

    /// <summary>Returns the subset of <paramref name="needed"/> tiers that are currently cold on disk for <paramref name="unit"/>
    /// (excluding permanently <see cref="DatabaseIndex.ChildrenLeftOut"/> children). Stub-only units always include Names.</summary>
    internal static IndexLedgerTier ColdTiers(DatabaseIndex unit, IndexLedgerTier needed)
    {
        var (table, stubOnly) = unit.SnapshotTable();
        var cold = IndexLedgerTier.None;
        if ((needed & IndexLedgerTier.Names) != 0 && stubOnly)
            cold |= IndexLedgerTier.Names;
        if ((needed & IndexLedgerTier.Children) != 0 && !unit.ChildrenLeftOut && (stubOnly || table.ChildrenCold))
            cold |= IndexLedgerTier.Children;
        if (cold != IndexLedgerTier.None && stubOnly)
            cold |= IndexLedgerTier.Names;
        return cold;
    }

    private bool CanAttemptColdLoad(State state, DatabaseIndex unit)
    {
        var storeGivenUp = StoreGivenUpForChecks?.Invoke() ?? Store.Db.Terminal;
        if (unit.DiskCopy == IndexDiskCopy.Gone || storeGivenUp) return true;
        return state.Index.Sink is not null && Store.Saves;
    }

    private bool TryEnterWaiterSlot()
    {
        while (true)
        {
            var current = Volatile.Read(ref activeLookupWaiters);
            if (current >= MaxBackendWaiters) return false;
            if (Interlocked.CompareExchange(ref activeLookupWaiters, current + 1, current) == current) return true;
        }
    }

    private void LeaveWaiterSlot() => Interlocked.Decrement(ref activeLookupWaiters);

    /// <summary>Computes the effective wait budget clamped by <see cref="HoverWaitBudget"/> and optional protocol deadline minus margin.</summary>
    internal TimeSpan ClampWaitBudget(TimeSpan requestedBudget, TimeSpan? remainingDeadline)
    {
        var wait = requestedBudget;
        if (remainingDeadline is { } remaining)
        {
            var capped = remaining - DeadlineMargin;
            if (capped < wait) wait = capped > TimeSpan.Zero ? capped : TimeSpan.Zero;
        }
        return wait;
    }

    /// <summary>Queues a non-blocking single-flight cold load for <paramref name="coldUnits"/> under the per-connection cap
    /// (dropped if another distinct cold load is already in flight on the connection). Never waits and never takes a waiter slot.</summary>
    internal void QueueColdUnitsNonBlocking(string connectionId, IReadOnlyDictionary<string, IndexLedgerTier> coldUnits) =>
        _ = QueueColdUnitsCore(connectionId, coldUnits);

    private HashSet<string> QueueColdUnitsCore(string connectionId, IReadOnlyDictionary<string, IndexLedgerTier> coldUnits)
    {
        var loadableKeys = new HashSet<string>(StringComparer.Ordinal);
        if (coldUnits.Count == 0 || !states.TryGetValue(connectionId, out var state)) return loadableKeys;
        Dictionary<string, IndexLedgerTier> loadable = [];
        CancellationToken loadToken = default;
        InFlightColdLoad? started = null;
        long keepFree = 0;
        lock (state.Gate)
        {
            if (state.Closed) return loadableKeys;
            keepFree = state.BigQuery ? BigQueryNamesFloor : 0;
            foreach (var (unitKey, tiers) in coldUnits)
            {
                if (state.Index.Get(unitKey) is not { } unit) continue;
                var cold = ColdTiers(unit, tiers);
                if (cold == IndexLedgerTier.None || !CanAttemptColdLoad(state, unit)) continue;
                ledger.Touch(unit, tiers);
                loadable[unit.Key] = loadable.TryGetValue(unit.Key, out var existing) ? existing | cold : cold;
                loadableKeys.Add(unit.Key);
            }
            if (loadable.Count == 0) return loadableKeys;
            if (state.ActiveColdLoad is not null) return loadableKeys;
            state.SingleUnitShutdown ??= new CancellationTokenSource();
            loadToken = state.SingleUnitShutdown.Token;
            started = new InFlightColdLoad(loadable, initialWaiters: 0);
            state.ActiveColdLoad = started;
        }
        _ = Task.Run(() => RunColdLoadBatchAsync(connectionId, state, started, lookupReserveBytes: 0, keepFree, loadToken));
        return loadableKeys;
    }

    /// <summary>
    /// Prepares cold units and up-front <see cref="TableLookup.BytesFor(int, int, int)"/> reservation for a lookup, completion,
    /// or hover request. Counts as at most 1 waiter across all cold units it names, coalesces onto an active load covering the
    /// same <c>(unit, tier)</c>, enforces 1 distinct cold load per connection and 8 global waiters, and demotes the load to
    /// background priority if the caller times out or cancels.
    /// </summary>
    internal async Task<PreparedColdLookup> PrepareColdUnitsAsync(
        string connectionId,
        IReadOnlyDictionary<string, IndexLedgerTier> neededCold,
        long lookupReserveBytes,
        long lookupKeepFree,
        TimeSpan waitBudget,
        CancellationToken token)
    {
        var loadingUnits = new HashSet<string>(StringComparer.Ordinal);
        var outcomes = new Dictionary<string, PartLoadOutcome>(StringComparer.Ordinal);
        if (!states.TryGetValue(connectionId, out var state))
            return new(null, loadingUnits, outcomes, TimedOut: false, Capped: false);

        // Identify loadable cold units and stamp recency.
        var loadable = new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
        var nonLoadable = new HashSet<string>(StringComparer.Ordinal);
        lock (state.Gate)
        {
            if (state.Closed) return new(null, loadingUnits, outcomes, TimedOut: false, Capped: false);
            foreach (var (unitKey, tiers) in neededCold)
            {
                if (state.Index.Get(unitKey) is not { } unit) continue;
                var cold = ColdTiers(unit, tiers);
                if (cold == IndexLedgerTier.None) continue;
                ledger.Touch(unit, tiers);
                if (!CanAttemptColdLoad(state, unit))
                {
                    nonLoadable.Add(unit.Key);
                    outcomes[unit.Key] = PartLoadOutcome.Partial;
                    continue;
                }
                loadable[unit.Key] = loadable.TryGetValue(unit.Key, out var existing) ? existing | cold : cold;
            }
        }

        if (loadable.Count == 0)
        {
            IndexReservation? hotLookupRes = null;
            if (lookupReserveBytes > 0)
            {
                var reserveWait = LookupReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero);
                hotLookupRes = await admission.ReserveAsync(lookupReserveBytes, lookupKeepFree, IndexAdmissionPriority.Interactive, reserveWait, token).ConfigureAwait(false);
            }
            return new(hotLookupRes, loadingUnits, outcomes, TimedOut: false, Capped: false);
        }

        // Non-waiting path: start background load if connection slot is free, and answer loading immediately.
        if (waitBudget <= TimeSpan.Zero)
        {
            InFlightColdLoad? started = null;
            CancellationToken loadToken = default;
            var capped = false;
            lock (state.Gate)
            {
                if (!state.Closed)
                {
                    if (state.ActiveColdLoad is null)
                    {
                        state.SingleUnitShutdown ??= new CancellationTokenSource();
                        loadToken = state.SingleUnitShutdown.Token;
                        started = new InFlightColdLoad(loadable, initialWaiters: 0);
                        state.ActiveColdLoad = started;
                    }
                    else
                    {
                        foreach (var (u, t) in loadable)
                            if (!state.ActiveColdLoad.Covers(u, t)) { capped = true; break; }
                    }
                }
            }
            if (started is not null)
                _ = Task.Run(() => RunColdLoadBatchAsync(connectionId, state, started, lookupReserveBytes: 0, lookupKeepFree, loadToken));
            foreach (var unitKey in loadable.Keys) loadingUnits.Add(unitKey);
            return new(null, loadingUnits, outcomes, TimedOut: false, Capped: capped);
        }

        // Waiting path: coalesce onto ActiveColdLoad or claim the connection's 1 cold-load slot, under the 8-waiter global cap.
        var waiterSlotClaimed = TryEnterWaiterSlot();
        if (!waiterSlotClaimed)
        {
            // Past the 8 global waiters cap: start background load if none on connection, and return loading at once.
            QueueColdUnitsNonBlocking(connectionId, loadable);
            foreach (var unitKey in loadable.Keys) loadingUnits.Add(unitKey);
            return new(null, loadingUnits, outcomes, TimedOut: false, Capped: true);
        }

        InFlightColdLoad? loadToWait = null;
        var isInitiator = false;
        var connectionCapped = false;
        var uncovered = new List<string>();
        CancellationToken batchToken = default;

        try
        {
            lock (state.Gate)
            {
                if (state.Closed) return new(null, loadingUnits, outcomes, TimedOut: false, Capped: false);
                if (state.ActiveColdLoad is { } active)
                {
                    var anyCovered = false;
                    foreach (var (u, t) in loadable)
                    {
                        if (active.Covers(u, t)) anyCovered = true;
                        else uncovered.Add(u);
                    }
                    if (anyCovered)
                    {
                        active.AddWaiterLocked();
                        loadToWait = active;
                    }
                    if (uncovered.Count > 0) connectionCapped = true;
                }
                else
                {
                    state.SingleUnitShutdown ??= new CancellationTokenSource();
                    batchToken = state.SingleUnitShutdown.Token;
                    loadToWait = new InFlightColdLoad(loadable, initialWaiters: 1);
                    state.ActiveColdLoad = loadToWait;
                    isInitiator = true;
                }
            }

            if (loadToWait is not null && !isInitiator)
                loadToWait.SyncPriority();

            if (isInitiator && loadToWait is not null)
            {
                _ = Task.Run(() => RunColdLoadBatchAsync(connectionId, state, loadToWait, lookupReserveBytes, lookupKeepFree, batchToken));
            }

            foreach (var unitKey in uncovered) loadingUnits.Add(unitKey);

            if (loadToWait is null)
            {
                // Entire request hit the per-connection cap (another distinct cold load is already in flight).
                return new(null, loadingUnits, outcomes, TimedOut: false, Capped: true);
            }

            using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(token);
            waitCts.CancelAfter(waitBudget);
            Dictionary<string, PartLoadOutcome> batchOutcomes;
            try
            {
                batchOutcomes = await loadToWait.Completion.Task.WaitAsync(waitCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested)
            {
                // Wait budget expired: mark every loadable unit as loading (EditorLookup.IsLoading re-checks coldness on the fresh snapshot)
                // so a unit that attached and re-evicted in the gap never slips through as partial; load continues demoted.
                foreach (var unitKey in loadable.Keys) loadingUnits.Add(unitKey);
                return new(null, loadingUnits, outcomes, TimedOut: true, Capped: connectionCapped);
            }

            foreach (var (u, outcome) in batchOutcomes)
                outcomes[u] = outcome;

            // Claim the lookup reservation from the initiator's single combined reservation, or reserve quickly if coalesced.
            IndexReservation? lookupRes = isInitiator ? loadToWait.ClaimLookupReservation() : null;
            if (!isInitiator && lookupReserveBytes > 0)
            {
                var reserveWait = LookupReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero);
                lookupRes = await admission.ReserveAsync(lookupReserveBytes, lookupKeepFree, IndexAdmissionPriority.Interactive, reserveWait, token).ConfigureAwait(false);
            }
            return new(lookupRes, loadingUnits, outcomes, TimedOut: false, Capped: connectionCapped);
        }
        finally
        {
            loadToWait?.RemoveWaiter(isInitiator);
            LeaveWaiterSlot();
        }
    }

    /// <summary>Executes a single-flight batch of cold tier loads under ONE combined admission reservation (cold tiers +
    /// up-front <see cref="TableLookup.BytesFor(int, int, int)"/>) so multi-unit requests never hold-and-wait.</summary>
    private async Task RunColdLoadBatchAsync(
        string connectionId,
        State state,
        InFlightColdLoad load,
        long lookupReserveBytes,
        long keepFree,
        CancellationToken loadToken)
    {
        var outcomes = new Dictionary<string, PartLoadOutcome>(StringComparer.Ordinal);
        IndexReservation? batchReservation = null;
        try
        {
            // 1. Estimate total cold bytes across all store-backed units in the batch (outside any gate),
            //    and partition store-backed units from deleted-cold-part fallback units so batchReservation is NEVER
            //    held while any unit enters admission/AdoptNewerGenerationAsync/TryReadDeletedColdPartAsync.
            long coldEstimate = 0;
            var adoptingUnits = new List<DatabaseIndex>();
            var storeUnits = new List<(string UnitKey, IndexLedgerTier Tiers)>();
            var fallbackUnits = new List<(string UnitKey, IndexLedgerTier Tiers)>();
            var storeGivenUp = StoreGivenUpForChecks?.Invoke() ?? Store.Db.Terminal;
            var epochBefore = Store.CurrentEpoch;

            foreach (var (unitKey, requestedTiers) in load.Targets)
            {
                loadToken.ThrowIfCancellationRequested();
                DatabaseIndex? unit;
                IndexStoreSink? sink;
                lock (state.Gate)
                {
                    if (state.Closed) { outcomes[unitKey] = PartLoadOutcome.NotFound; continue; }
                    unit = state.Index.Get(unitKey);
                    sink = state.Index.Sink;
                }
                if (unit is null) { outcomes[unitKey] = PartLoadOutcome.NotFound; continue; }
                var tiers = requestedTiers;
                if (tiers != IndexLedgerTier.Listing && !unit.IsHot(IndexLedgerTier.Names)) tiers |= IndexLedgerTier.Names;
                if ((unit.HotTiers & tiers) == tiers) { ledger.Touch(unit, tiers); outcomes[unitKey] = PartLoadOutcome.Attached; continue; }
                if (unit.DiskCopy == IndexDiskCopy.Gone || storeGivenUp) { fallbackUnits.Add((unitKey, requestedTiers)); continue; }
                if (sink is null || !Store.Saves || epochBefore <= 0) { outcomes[unitKey] = PartLoadOutcome.Partial; continue; }
                var kind = unit.Dataset is not null ? IndexUnitKind.Dataset : IndexUnitKind.Database;
                var saved = Store.Find(sink.Scope, kind, unit.Database, unit.Dataset, IndexDbPool.Interactive);
                if (saved is null) { fallbackUnits.Add((unitKey, requestedTiers)); continue; }
                var adoptingNewer = unit.Generation >= 0 && saved.Generation != unit.Generation;
                if (adoptingNewer) adoptingUnits.Add(unit);
                var needChildren = adoptingNewer ? saved.Summary.Children : ((tiers | unit.HotTiers) & IndexLedgerTier.Children) != 0;
                coldEstimate += EstimateLoadBytes(saved, unit.Stub, tiers | (needChildren ? IndexLedgerTier.Children : IndexLedgerTier.None), adoptingNewer);
                storeUnits.Add((unitKey, requestedTiers));
            }

            // 2. Reserve coldEstimate + lookupReserveBytes in ONE admission queue entry when storeUnits exist
            //    (only reserving lookupReserveBytes here when no fallbackUnits will enter admission afterward).
            var reserveLookupWithBatch = storeUnits.Count > 0 && fallbackUnits.Count == 0 && lookupReserveBytes > 0;
            var totalReserve = coldEstimate + (reserveLookupWithBatch ? lookupReserveBytes : 0);
            var admissionFailed = false;
            if (storeUnits.Count > 0 && totalReserve > 0)
            {
                var ticket = admission.Enqueue(totalReserve, keepFree, load.CurrentPriority, PartLoadReserveTimeout, loadToken);
                load.AttachTicket(ticket);
                batchReservation = await ticket.Task.ConfigureAwait(false);
                if (batchReservation is null)
                {
                    admissionFailed = true;
                    foreach (var unit in adoptingUnits) state.Index.Evict(unit, IndexLedgerTier.Names);
                    foreach (var (unitKey, _) in storeUnits) outcomes[unitKey] = PartLoadOutcome.Partial;
                }
            }

            // 3. Load store-backed units using the shared pre-acquired reservation; any unit that hits missing/corrupt/newer-gen
            //    defers its fallback instead of re-entering admission while batchReservation is held.
            var deferredFallbacks = new List<(string UnitKey, IndexLedgerTier Tiers)>();
            if (!admissionFailed)
            {
                foreach (var (unitKey, tiers) in storeUnits)
                {
                    if (outcomes.ContainsKey(unitKey)) continue;
                    loadToken.ThrowIfCancellationRequested();
                    var needsFallback = false;
                    var outcome = await LoadPartAsync(
                        connectionId,
                        unitKey,
                        tiers,
                        IndexDbPool.Interactive,
                        load.CurrentPriority,
                        PartLoadReserveTimeout,
                        loadToken,
                        preReserved: batchReservation,
                        keepFreeOverride: keepFree,
                        onTicket: load.AttachTicket,
                        onDeferredFallback: () => needsFallback = true).ConfigureAwait(false);
                    if (needsFallback) deferredFallbacks.Add((unitKey, tiers));
                    else outcomes[unitKey] = outcome;
                }
            }

            // 4. Transfer lookupReserveBytes (if no fallbacks remain) and dispose batchReservation BEFORE any fallback enters admission!
            var lookupReservedTransferred = false;
            if (batchReservation is not null)
            {
                if (reserveLookupWithBatch && fallbackUnits.Count == 0 && deferredFallbacks.Count == 0)
                {
                    var keep = batchReservation.TryConsumeUpTo(lookupReserveBytes);
                    if (keep > 0)
                    {
                        load.SetLookupReservation(new IndexReservation(budget, keep));
                        lookupReservedTransferred = true;
                    }
                }
                batchReservation.Dispose();
                batchReservation = null;
            }

            // 5. Run any deleted-cold-part / newer-generation-adoption fallbacks with ZERO batchReservation held.
            foreach (var (unitKey, tiers) in fallbackUnits.Concat(deferredFallbacks))
            {
                if (outcomes.ContainsKey(unitKey)) continue;
                loadToken.ThrowIfCancellationRequested();
                outcomes[unitKey] = await LoadPartAsync(
                    connectionId,
                    unitKey,
                    tiers,
                    IndexDbPool.Interactive,
                    load.CurrentPriority,
                    PartLoadReserveTimeout,
                    loadToken,
                    preReserved: null,
                    keepFreeOverride: keepFree,
                    onTicket: load.AttachTicket).ConfigureAwait(false);
            }

            // 6. If lookupReserveBytes wasn't transferred in step 4 (e.g. fallback path ran), reserve it now outside any load.
            //    Skip when step 2 admission already failed (partial), and bound the lookup-array wait to LookupReserveTimeout.
            if (!admissionFailed && !lookupReservedTransferred && lookupReserveBytes > 0 && load.HasWaiters)
            {
                var lookupTimeout = LookupReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero);
                var ticket = admission.Enqueue(lookupReserveBytes, keepFree, load.CurrentPriority, lookupTimeout, loadToken);
                load.AttachTicket(ticket);
                var lookupRes = await ticket.Task.ConfigureAwait(false);
                load.SetLookupReservation(lookupRes);
            }
        }
        catch (OperationCanceledException)
        {
            foreach (var unitKey in load.Targets.Keys)
                outcomes.TryAdd(unitKey, PartLoadOutcome.Partial);
        }
        catch
        {
            foreach (var unitKey in load.Targets.Keys)
                outcomes.TryAdd(unitKey, PartLoadOutcome.Partial);
        }
        finally
        {
            batchReservation?.Dispose();
            lock (state.Gate)
            {
                if (ReferenceEquals(state.ActiveColdLoad, load))
                    state.ActiveColdLoad = null;
            }
            load.Completion.TrySetResult(outcomes);
        }
    }

    /// <summary>Computes up-front <see cref="TableLookup.BytesFor(int, int, int)"/> needed for SQL Server databases (using stub
    /// counts for cold units and <see cref="DatabaseIndex.LookupBytesNeeded"/> for hot units).</summary>
    internal long SqlLookupBytesNeeded(string connectionId, IEnumerable<string> databases)
    {
        if (!states.TryGetValue(connectionId, out var state)) return 0;
        IReadOnlyCollection<DatabaseIndex> held;
        lock (state.Gate)
        {
            if (state.BigQuery || state.Closed) return 0;
            held = state.Index.Databases;
        }
        long needed = 0;
        var seen = new HashSet<DatabaseIndex>(ReferenceEqualityComparer.Instance);
        foreach (var requested in databases)
        {
            if (string.IsNullOrEmpty(requested)) continue;
            DatabaseIndex? match = null;
            var ciMatches = 0;
            foreach (var unit in held)
            {
                if (string.Equals(unit.Database, requested, StringComparison.Ordinal)) { match = unit; ciMatches = 1; break; }
                if (string.Equals(unit.Database, requested, StringComparison.OrdinalIgnoreCase)) { match = unit; ciMatches++; }
            }
            if (ciMatches == 1 && match is not null && seen.Add(match))
                needed += Math.Max(match.LookupBytesNeeded, !match.IsHot(IndexLedgerTier.Names) || (!match.ChildrenLeftOut && !match.IsHot(IndexLedgerTier.Children)) ? Math.Max(0, match.Stub.LookupBytes - match.LookupBytes) : 0);
        }
        return needed;
    }

    /// <summary>Computes up-front <see cref="TableLookup.BytesFor(int, int, int)"/> needed for BigQuery datasets (using stub
    /// counts for cold units and <see cref="DatabaseIndex.LookupBytesNeeded"/> for hot units).</summary>
    internal long BigQueryLookupBytesNeeded(string connectionId, IEnumerable<(string Project, string Dataset)> datasets)
    {
        if (!states.TryGetValue(connectionId, out var state)) return 0;
        IReadOnlyCollection<DatabaseIndex> held;
        lock (state.Gate)
        {
            if (!state.BigQuery || state.Closed) return 0;
            held = state.Index.Databases;
        }
        long needed = 0;
        var seen = new HashSet<DatabaseIndex>(ReferenceEqualityComparer.Instance);
        foreach (var (proj, ds) in datasets)
        {
            if (string.IsNullOrEmpty(proj) || string.IsNullOrEmpty(ds)) continue;
            DatabaseIndex? match = null;
            var ciMatches = 0;
            foreach (var unit in held)
            {
                if (unit.Dataset is null) continue;
                if (string.Equals(unit.Database, proj, StringComparison.Ordinal) && string.Equals(unit.Dataset, ds, StringComparison.Ordinal)) { match = unit; ciMatches = 1; break; }
                if (string.Equals(unit.Database, proj, StringComparison.OrdinalIgnoreCase) && string.Equals(unit.Dataset, ds, StringComparison.OrdinalIgnoreCase)) { match = unit; ciMatches++; }
            }
            if (ciMatches == 1 && match is not null && seen.Add(match))
                needed += Math.Max(match.LookupBytesNeeded, !match.IsHot(IndexLedgerTier.Names) || (!match.ChildrenLeftOut && !match.IsHot(IndexLedgerTier.Children)) ? Math.Max(0, match.Stub.LookupBytes - match.LookupBytes) : 0);
        }
        return needed;
    }

    private void TouchBigQueryHotTiers(string connectionId, IEnumerable<(string Project, string Dataset)> datasets)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery || state.Closed) return;
            foreach (var (project, dataset) in datasets)
            {
                foreach (var unit in state.Index.Databases)
                {
                    if (string.Equals(unit.Database, project, StringComparison.OrdinalIgnoreCase)
                        && string.Equals(unit.Dataset, dataset, StringComparison.OrdinalIgnoreCase))
                    {
                        var hot = unit.HotTiers & (IndexLedgerTier.Names | IndexLedgerTier.Children);
                        if (hot != IndexLedgerTier.None) ledger.Touch(unit, hot);
                    }
                }
            }
        }
    }

    private void TouchSqlHotTiers(string connectionId, IEnumerable<string> databases)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (state.BigQuery || state.Closed) return;
            foreach (var dbName in databases)
            {
                if (state.Index.Get(dbName) is { } exact)
                {
                    var hot = exact.HotTiers & (IndexLedgerTier.Names | IndexLedgerTier.Children);
                    if (hot != IndexLedgerTier.None) ledger.Touch(exact, hot);
                    continue;
                }
                foreach (var unit in state.Index.Databases)
                {
                    if (string.Equals(unit.Database, dbName, StringComparison.OrdinalIgnoreCase))
                    {
                        var hot = unit.HotTiers & (IndexLedgerTier.Names | IndexLedgerTier.Children);
                        if (hot != IndexLedgerTier.None) ledger.Touch(unit, hot);
                    }
                }
            }
        }
    }

    /// <summary>Async <c>language.lookup</c> path for BigQuery: loads cold parts (waiting up to <paramref name="maxWait"/> when
    /// <see cref="LanguageLookupArgs.Wait"/> is true, or answering <c>loading</c> immediately while starting the load in the background)
    /// and takes a fresh snapshot once any waited parts attach.</summary>
    internal async Task<LanguageLookupResult> LookupBigQueryAsync(LanguageLookupArgs args, string billing, TimeSpan maxWait, CancellationToken token)
    {
        EditorLookup.Validate(args);
        var initial = LookupBigQuery(args.ConnectionId, billing);
        var cold = EditorLookup.RequiredBigQueryColdTiers(initial, args);
        var touched = EditorLookup.TouchedBigQueryDatasets(args);
        if (cold.Count == 0)
        {
            TouchBigQueryHotTiers(args.ConnectionId, touched);
            using var hotRes = await ReserveBigQueryLookupAsync(args.ConnectionId, touched, token: token).ConfigureAwait(false);
            var hotFresh = LookupBigQuery(args.ConnectionId, billing, hotRes);
            var evictedDuringReserve = EditorLookup.RequiredBigQueryColdTiers(hotFresh, args);
            if (evictedDuringReserve.Count > 0)
            {
                var loadingHot = QueueColdUnitsCore(args.ConnectionId, evictedDuringReserve);
                return EditorLookup.Answer(hotFresh, args, loadingHot);
            }
            return EditorLookup.Answer(hotFresh, args);
        }

        var lookupBytes = BigQueryLookupBytesNeeded(args.ConnectionId, touched);
        var waitBudget = args.Wait == true ? maxWait : TimeSpan.Zero;
        using var prepared = await PrepareColdUnitsAsync(args.ConnectionId, cold, lookupBytes, BigQueryNamesFloor, waitBudget, token).ConfigureAwait(false);
        var loading = prepared.LoadingUnits;
        var fresh = LookupBigQuery(args.ConnectionId, billing, prepared.LookupReservation);

        // If a waited load succeeded but the tier was evicted again in the microsecond gap before the fresh snapshot,
        // queue a non-blocking load and report loading instead of partial.
        if (args.Wait == true && !prepared.TimedOut)
        {
            var stillCold = EditorLookup.RequiredBigQueryColdTiers(fresh, args);
            Dictionary<string, IndexLedgerTier>? requeue = null;
            foreach (var (unitKey, tiers) in stillCold)
            {
                if (loading.Contains(unitKey)) continue;
                if (prepared.Outcomes.TryGetValue(unitKey, out var outcome) && outcome is PartLoadOutcome.Partial or PartLoadOutcome.Marked or PartLoadOutcome.NotFound)
                    continue;
                loading.Add(unitKey);
                (requeue ??= new(StringComparer.Ordinal))[unitKey] = tiers;
            }
            if (requeue is not null) QueueColdUnitsNonBlocking(args.ConnectionId, requeue);
        }
        return EditorLookup.Answer(fresh, args, loading);
    }

    /// <summary>Async <c>language.lookup</c> path for SQL Server: loads cold Names (or cold Children for 3-part lookups with
    /// <c>details</c>), waiting up to <paramref name="maxWait"/> when <see cref="LanguageLookupArgs.Wait"/> is true or answering
    /// <c>loading</c> immediately while loading in the background.</summary>
    internal async Task<LanguageLookupResult> LookupSqlAsync(LanguageLookupArgs args, TimeSpan maxWait, CancellationToken token)
    {
        EditorLookup.Validate(args);
        var initial = Lookup(args.ConnectionId);
        var cold = EditorLookup.RequiredSqlColdTiers(initial, args);
        var touched = EditorLookup.TouchedSqlDatabases(args);
        if (cold.Count == 0)
        {
            TouchSqlHotTiers(args.ConnectionId, touched);
            using var hotRes = await ReserveSqlLookupAsync(args.ConnectionId, touched, token: token).ConfigureAwait(false);
            var hotFresh = Lookup(args.ConnectionId, hotRes);
            var evictedDuringReserve = EditorLookup.RequiredSqlColdTiers(hotFresh, args);
            if (evictedDuringReserve.Count > 0)
            {
                var loadingHot = QueueColdUnitsCore(args.ConnectionId, evictedDuringReserve);
                return EditorLookup.Answer(hotFresh, args, loadingHot);
            }
            return EditorLookup.Answer(hotFresh, args);
        }

        var lookupBytes = SqlLookupBytesNeeded(args.ConnectionId, touched);
        var waitBudget = args.Wait == true ? maxWait : TimeSpan.Zero;
        using var prepared = await PrepareColdUnitsAsync(args.ConnectionId, cold, lookupBytes, lookupKeepFree: 0, waitBudget, token).ConfigureAwait(false);
        var loading = prepared.LoadingUnits;
        var fresh = Lookup(args.ConnectionId, prepared.LookupReservation);

        if (args.Wait == true && !prepared.TimedOut)
        {
            var stillCold = EditorLookup.RequiredSqlColdTiers(fresh, args);
            Dictionary<string, IndexLedgerTier>? requeue = null;
            foreach (var (unitKey, tiers) in stillCold)
            {
                if (loading.Contains(unitKey)) continue;
                if (prepared.Outcomes.TryGetValue(unitKey, out var outcome) && outcome is PartLoadOutcome.Partial or PartLoadOutcome.Marked or PartLoadOutcome.NotFound)
                    continue;
                loading.Add(unitKey);
                (requeue ??= new(StringComparer.Ordinal))[unitKey] = tiers;
            }
            if (requeue is not null) QueueColdUnitsNonBlocking(args.ConnectionId, requeue);
        }
        return EditorLookup.Answer(fresh, args, loading);
    }

    /// <summary>Pre-pass helper for <see cref="Language.TsqlLanguageService"/>: resolves requested database names to held units,
    /// identifies cold tiers, reserves room for all cold tiers + <see cref="TableLookup.BytesFor(int, int, int)"/> in one
    /// reservation, and waits up to <paramref name="waitBudget"/> (300 ms for completion, 8 s for hover) outside document locks.</summary>
    internal async Task<PreparedColdLookup> PrepareSqlLanguageLookupAsync(
        string connectionId,
        IReadOnlyDictionary<string, IndexLedgerTier> touchedTiers,
        TimeSpan waitBudget,
        CancellationToken token)
    {
        var coldByKey = new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
        if (touchedTiers.Count > 0 && Lookup(connectionId) is { } snap)
        {
            foreach (var (dbName, needed) in touchedTiers)
            {
                var db = snap.Database(dbName);
                if (db.Held is not { } read) continue;
                var cold = ColdTiers(read, needed);
                if (cold != IndexLedgerTier.None)
                    coldByKey[read.Key] = coldByKey.TryGetValue(read.Key, out var existing) ? existing | cold : cold;
            }
        }
        var lookupBytes = SqlLookupBytesNeeded(connectionId, touchedTiers.Keys);
        return await PrepareColdUnitsAsync(connectionId, coldByKey, lookupBytes, lookupKeepFree: 0, waitBudget, token).ConfigureAwait(false);
    }
}
