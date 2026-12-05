using System.Diagnostics;
using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>Outcome of loading a cold tier of a held unit (<see cref="ObjectSearchService.LoadPartAsync"/>).</summary>
internal enum PartLoadOutcome : byte
{
    /// <summary>The requested tier(s) are now hot on the held copy (already hot or attached from disk).</summary>
    Attached = 0,
    /// <summary>The store slot had moved to a newer generation; the held copy adopted that generation whole (names swapped).</summary>
    Adopted = 1,
    /// <summary>The unit was DDL-marked; cold parts were dropped and it is marked for a whole read at the next check.</summary>
    Marked = 2,
    /// <summary>The part could not be loaded (epoch-fenced, no room, disk full, cooldown active, or no BigQuery source yet):
    /// caller answers from what is hot as <c>partial</c>.</summary>
    Partial = 3,
    /// <summary>The deleted-cold-part rule admitted a whole read from the server and replaced the held copy.</summary>
    Reloaded = 4,
    /// <summary>The unit is no longer held by the connection.</summary>
    NotFound = 5
}

/// <summary>
/// Cold-part loading by generation, adopting newer generations, the deleted-cold-part rule, and BigQuery's per-connection
/// single-unit read coordinator (docs/search-index.md, Evicting and loading parts, Storage -> Generations / Use and the sweep).
/// </summary>
internal sealed partial class ObjectSearchService
{
    private sealed partial class State
    {
        /// <summary>BigQuery's per-connection single-unit read source, captured at <see cref="IndexBigQueryAsync"/> (as
        /// <see cref="StartSweep"/> captures it); null before a build has run, in which case a deleted-cold-part use answers partial.</summary>
        public IBigQueryIndexSource? BigQuerySource;
        /// <summary>UTC ticks of the last deleted-cold-part whole-read attempt per unit key (10-minute cooldown; under Gate).</summary>
        public readonly Dictionary<string, long> DeletedColdReadAt = new(StringComparer.Ordinal);
        /// <summary>In-flight single-unit whole reads per unit key so concurrent uses coalesce (under Gate).</summary>
        public readonly Dictionary<string, Task<PartLoadOutcome>> SingleUnitReadsInFlight = new(StringComparer.Ordinal);
        /// <summary>Connection-lifetime cancellation token for shared single-unit reads (detached from individual callers so one
        /// cancelled hover never aborts coalesced waiters; cancelled on Forget/Dispose).</summary>
        public CancellationTokenSource? SingleUnitShutdown;
    }

    /// <summary>Minimum interval between whole-read attempts per unit under the deleted-cold-part rule (10 minutes).</summary>
    internal TimeSpan DeletedColdReadCooldown { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary>Check hook: overrides disk-room prediction for the deleted-cold-part rule when set.</summary>
    internal Func<IndexStoreScope, IndexUnitKind, string, string?, long, bool>? PredictDiskRoomForChecks { get; set; }

    /// <summary>Check hook: overrides whether the store has been given up after a second damaged file.</summary>
    internal Func<bool>? StoreGivenUpForChecks { get; set; }

    /// <summary>Check hook: overrides the single-unit server reader for offline tests:
    /// <c>(connectionId, database, dataset, memoryOnly, token) => replaced</c>.</summary>
    internal Func<string, string, string?, bool, CancellationToken, Task<bool>>? SingleUnitReaderForChecks { get; set; }

    /// <summary>Check hook: fired when a part load attaches or adopts tiers (before/beside <c>explorer.index.changed</c>).</summary>
    internal Action<string, DatabaseIndex, IndexLedgerTier>? PartAttached { get; set; }

    /// <summary>Check hook: awaited inside <see cref="LoadPartAsync"/> before reading from disk, so offline tests can
    /// deterministically pause an in-flight cold load to verify coalescing, caps, cancellation, and timeout-to-loading.</summary>
    internal Func<string, string, IndexLedgerTier, CancellationToken, Task>? BeforePartLoadForChecks { get; set; }

    private long rebuildWholeFallbacks;
    private long retryRoomSnapshots;
    private long evictableTextWalks;

    /// <summary>Count of rebuilds (merges, Apply, 4 h re-reads) that fell back to a whole read because cold parts could not all be loaded for room.</summary>
    internal long RebuildWholeFallbacks => Interlocked.Read(ref rebuildWholeFallbacks);

    /// <summary>Count of shared service-wide retry-room ledger/pool snapshots captured (for checks).</summary>
    internal long RetryRoomSnapshotsForChecks => Interlocked.Read(ref retryRoomSnapshots);

    /// <summary>Count of pooled-text walks performed by <see cref="EvictableLedgerBytes"/> (for checks).</summary>
    internal long EvictableTextWalksForChecks => Interlocked.Read(ref evictableTextWalks);

    /// <summary>Check hook: fired when a rebuild falls back to a whole read (<c>(unitKey, reason)</c>).</summary>
    internal Action<string, string>? RebuildFallbackForChecks { get; set; }

    /// <summary>Invariant guard: no rebuild (SQL selective re-read, BigQuery merge, Apply, 4 h re-read) may ever run against a
    /// partial unit (one with cold Names, Children, or Definitions). Throws <see cref="InvalidOperationException"/> if violated.</summary>
    internal static void EnsureNotPartialForRebuild(DatabaseIndex? unit, string caller)
    {
        if (unit is null) return;
        if (!unit.FullyHot || unit.StubOnly)
            throw new InvalidOperationException($"No rebuild from a partial unit ({caller}): HotTiers={unit.HotTiers}, StubOnly={unit.StubOnly}.");
    }

    /// <summary>Returns the maximum per-object <c>DetailFetch</c> across <paramref name="facts"/>, or 0 if none.</summary>
    internal static long MaxDetailFetch(BigQueryFacts? facts)
    {
        if (facts is null) return 0;
        long max = 0;
        var slots = facts.Slots;
        for (var i = 0; i < slots.Length; i++)
            if (slots[i].DetailFetch > max) max = slots[i].DetailFetch;
        return max;
    }

    /// <summary>Result of loading all cold parts of a unit prior to a rebuild.</summary>
    internal readonly record struct RebuildHotResult(bool Ready, DatabaseIndex? Unit, bool ForRoom, long NeededBytes);

    /// <summary>
    /// Ensures every cold part of <paramref name="unitKey"/> (Names, Children, Definitions, and optionally SQL Server Listing)
    /// is hot before a rebuild begins (docs/search-index.md, Work that needs a cold part). Never runs the deleted-cold-part
    /// single-unit reader (the caller falls back to a whole read instead). Returns <c>Ready = true</c> only when the returned copy
    /// is <see cref="DatabaseIndex.FullyHot"/> (and has <c>Extra</c> when <paramref name="needListing"/> is true).
    /// </summary>
    internal Task<RebuildHotResult> EnsureAllPartsHotForRebuildForChecksAsync(string connectionId, string unitKey, bool needListing, CancellationToken token = default) =>
        states.TryGetValue(connectionId, out var state)
            ? EnsureAllPartsHotForRebuildAsync(connectionId, state, unitKey, needListing, token)
            : Task.FromResult(new RebuildHotResult(false, null, false, 0));

    private async Task<RebuildHotResult> EnsureAllPartsHotForRebuildAsync(string connectionId, State state, string unitKey,
        bool needListing, CancellationToken token)
    {
        DatabaseIndex? current;
        IndexStoreSink? sink;
        lock (state.Gate)
        {
            if (state.Closed) return new(false, null, false, 0);
            current = state.Index.Get(unitKey);
            sink = state.Index.Sink;
        }
        if (current is null) return new(false, null, false, 0);
        if (current.FullyHot && (!needListing || !current.Extra.IsEmpty))
            return new(true, current, false, 0);
        if (current.DiskCopy == IndexDiskCopy.Gone || !Store.Saves || sink is null)
        {
            RebuildFallbackForChecks?.Invoke(unitKey, "disk-gone");
            return new(false, current, false, 0);
        }

        var wantData = IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions;
        var kind = current.Dataset is not null ? IndexUnitKind.Dataset : IndexUnitKind.Database;
        var saved = Store.Find(sink.Scope, kind, current.Database, current.Dataset, IndexDbPool.Background);
        var wantAll = wantData | (needListing ? IndexLedgerTier.Listing : IndexLedgerTier.None);
        var estimate = saved is not null
            ? EstimateLoadBytes(saved, current.Stub, wantAll, adoptingNewer: current.Generation >= 0 && saved.Generation != current.Generation)
            : Math.Max(current.Stub.LastBytes, current.NeededBytes);

        var roomDenied = false;
        var outcome = PartLoadOutcome.Attached;
        var adoptingFromStart = saved is not null && current.Generation >= 0 && saved.Generation != current.Generation;
        if (adoptingFromStart)
        {
            outcome = await LoadPartAsync(connectionId, unitKey, wantAll,
                IndexDbPool.Background, IndexAdmissionPriority.Background,
                reserveTimeout: TimeSpan.FromSeconds(5), token: token, allowDeletedReload: false,
                onRoomDenied: () => roomDenied = true).ConfigureAwait(false);
        }
        else if (!current.FullyHot)
        {
            outcome = await LoadPartAsync(connectionId, unitKey, wantData,
                IndexDbPool.Background, IndexAdmissionPriority.Background,
                reserveTimeout: TimeSpan.FromSeconds(5), token: token, allowDeletedReload: false,
                onRoomDenied: () => roomDenied = true).ConfigureAwait(false);
        }
        current = state.Index.Get(unitKey);
        if (outcome is PartLoadOutcome.Attached or PartLoadOutcome.Adopted && current is not null && current.FullyHot
            && needListing && current.Extra.IsEmpty)
        {
            outcome = await LoadPartAsync(connectionId, unitKey, IndexLedgerTier.Listing,
                IndexDbPool.Background, IndexAdmissionPriority.Background,
                reserveTimeout: TimeSpan.FromSeconds(5), token: token, allowDeletedReload: false,
                onRoomDenied: () => roomDenied = true).ConfigureAwait(false);
            current = state.Index.Get(unitKey);
            if (outcome == PartLoadOutcome.Adopted && current is not null && !current.FullyHot)
            {
                outcome = await LoadPartAsync(connectionId, unitKey, wantAll,
                    IndexDbPool.Background, IndexAdmissionPriority.Background,
                    reserveTimeout: TimeSpan.FromSeconds(5), token: token, allowDeletedReload: false,
                    onRoomDenied: () => roomDenied = true).ConfigureAwait(false);
                current = state.Index.Get(unitKey);
            }
        }

        if (outcome is PartLoadOutcome.Attached or PartLoadOutcome.Adopted
            && current is not null && current.FullyHot && (!needListing || !current.Extra.IsEmpty))
        {
            return new(true, current, false, 0);
        }

        var forRoom = roomDenied && outcome == PartLoadOutcome.Partial && current is not null && current.DiskCopy != IndexDiskCopy.Gone && Store.Saves;
        if (forRoom)
        {
            Interlocked.Increment(ref rebuildWholeFallbacks);
            if (estimate > 0) RecordNeed(state, unitKey, estimate);
            RebuildFallbackForChecks?.Invoke(unitKey, "room");
        }
        else
        {
            RebuildFallbackForChecks?.Invoke(unitKey, outcome.ToString());
        }
        return new(false, current, forRoom, forRoom ? estimate : 0);
    }

    /// <summary>Captures a BigQuery connection's <see cref="IBigQueryIndexSource"/> for single-unit deleted-cold-part reads.</summary>
    internal void CaptureBigQuerySource(string connectionId, IBigQueryIndexSource source)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate)
            if (!state.Closed) state.BigQuerySource = source;
    }

    /// <summary>Clears a connection's captured BigQuery source and single-unit tracking (on disconnect), returning the shutdown CTS
    /// to cancel and dispose strictly outside <c>State.Gate</c>.</summary>
    private static CancellationTokenSource? ClearPartReadStateLocked(State state)
    {
        state.BigQuerySource = null;
        state.DeletedColdReadAt.Clear();
        state.SingleUnitReadsInFlight.Clear();
        state.ActiveColdLoad = null;
        var shutdown = state.SingleUnitShutdown;
        state.SingleUnitShutdown = null;
        return shutdown;
    }

    private bool IsUnitUnevictable(DatabaseIndex unit, DatabaseIndex? excludeUnit = null) =>
        ReferenceEquals(unit, excludeUnit) || unit.PendingPass2 || unit.Pins > 0
        || (unit.DiskCopy == IndexDiskCopy.None && !unit.HydratedOnly)
        || (!unit.HydratedOnly && Store.Configured && !Store.Saves && (!Store.Db.Terminal || unit.DiskCopy == IndexDiskCopy.Saved))
        || (unit.HydratedOnly && unit.Leased(IndexLedgerTier.All));

    internal readonly record struct UnitRetryAccounting(
        long Stubs,
        long UnevictableStruct,
        long EvictableStruct,
        long UnitBytes,
        long LookupBytes,
        IndexLedgerTier EvictableTiers);

    /// <summary>
    /// Reusable service-wide ledger/pool accounting snapshot for evaluating <see cref="FreeRetryRoomBytes"/> across multiple
    /// due cut units in one <c>DueOnUseLocked</c> pass without repeating the full ledger and <see cref="StringPool"/> walk per unit.
    /// </summary>
    internal sealed class FreeRetryRoomSnapshot
    {
        private readonly StringPool pool;
        private readonly IndexShares shares;
        private readonly bool evictionEnabled;
        private readonly long budgetFree;
        private readonly long forced;
        private readonly long activeBuildBytes;
        private readonly long queuedWriteBytes;
        private readonly long baseStubs;
        private readonly long baseUnevictable;
        private readonly long baseEvictable;
        private readonly Dictionary<DatabaseIndex, UnitRetryAccounting>? units;
        private readonly HashSet<object>? baseUnevictableTexts;
        private readonly HashSet<object>? baseEvictableNonForcedTexts;
        private HashSet<object>? scratchTexts;

        internal FreeRetryRoomSnapshot(
            StringPool pool,
            IndexShares shares,
            bool evictionEnabled,
            long budgetFree,
            long forced,
            long activeBuildBytes,
            long queuedWriteBytes,
            long baseStubs,
            long baseUnevictable,
            long baseEvictable,
            Dictionary<DatabaseIndex, UnitRetryAccounting>? units,
            HashSet<object>? baseUnevictableTexts,
            HashSet<object>? baseEvictableNonForcedTexts)
        {
            this.pool = pool;
            this.shares = shares;
            this.evictionEnabled = evictionEnabled;
            this.budgetFree = budgetFree;
            this.forced = forced;
            this.activeBuildBytes = activeBuildBytes;
            this.queuedWriteBytes = queuedWriteBytes;
            this.baseStubs = baseStubs;
            this.baseUnevictable = baseUnevictable;
            this.baseEvictable = baseEvictable;
            this.units = units;
            this.baseUnevictableTexts = baseUnevictableTexts;
            this.baseEvictableNonForcedTexts = baseEvictableNonForcedTexts;
        }

        internal long Compute(long floor = 0, DatabaseIndex? creditUnit = null)
        {
            var effectiveFloor = Math.Max(Math.Max(0, floor), shares.HeldBack + shares.PendingDetailsHoldBack);
            if (!evictionEnabled)
            {
                var credit = creditUnit is not null ? Math.Max(0, creditUnit.Bytes) : 0;
                // budget.Free already reflects budget.Used (which includes active builds and queued writes), so only subtract effectiveFloor.
                var freeAvailable = Math.Max(0, budgetFree + credit - effectiveFloor);
                return Math.Min(shares.Limit / 2, freeAvailable);
            }

            var stubs = baseStubs;
            var unevictable = baseUnevictable;
            var evictable = baseEvictable;
            long creditUnevictable = 0;

            if (creditUnit is not null)
            {
                if (units is not null && units.TryGetValue(creditUnit, out var u))
                {
                    // Apply the per-unit credit delta relative to the base (creditUnit == null) snapshot:
                    // Un(c) = BaseUn U (T_ev(c) \ BaseUn), Ev(c) = BaseEv \ (T_ev(c) \ BaseUn).
                    stubs -= u.Stubs;
                    unevictable = unevictable - u.UnevictableStruct + u.LookupBytes;
                    evictable -= u.EvictableStruct;
                    creditUnevictable = u.UnitBytes;
                    if (u.EvictableTiers != IndexLedgerTier.None && baseEvictableNonForcedTexts is { Count: > 0 })
                    {
                        var scratch = scratchTexts ??= new(ReferenceEqualityComparer.Instance);
                        scratch.Clear();
                        creditUnit.AddPooledTexts(u.EvictableTiers, scratch);
                        foreach (var text in scratch)
                        {
                            if (baseEvictableNonForcedTexts.Contains(text))
                            {
                                var cost = StringPool.Cost(text);
                                unevictable += cost;
                                evictable -= cost;
                            }
                        }
                    }
                }
                else
                {
                    creditUnevictable = Math.Max(0, creditUnit.Bytes);
                    unevictable += Math.Max(0, creditUnit.LookupBytes);
                    if (creditUnit.PooledCount > 0)
                    {
                        var scratch = scratchTexts ??= new(ReferenceEqualityComparer.Instance);
                        scratch.Clear();
                        creditUnit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions, scratch);
                        foreach (var text in scratch)
                        {
                            if (baseUnevictableTexts is not null && baseUnevictableTexts.Contains(text)) continue;
                            if (baseEvictableNonForcedTexts is not null && baseEvictableNonForcedTexts.Contains(text))
                            {
                                var cost = StringPool.Cost(text);
                                unevictable += cost;
                                evictable -= cost;
                            }
                            else
                            {
                                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                                if (forcedRefs == 0) unevictable += StringPool.Cost(text);
                            }
                        }
                    }
                }
            }

            var planFree = shares.Limit - effectiveFloor
                - Math.Max(0, stubs) - Math.Max(0, forced) - Math.Max(0, unevictable)
                - Math.Max(0, activeBuildBytes) - Math.Max(0, queuedWriteBytes);
            var budgetFreeRoom = budgetFree + evictable + creditUnevictable - effectiveFloor;
            return Math.Max(0, Math.Min(shares.Limit / 2, Math.Min(planFree, budgetFreeRoom)));
        }
    }

    /// <summary>Captures a reusable service-wide ledger/pool snapshot for <see cref="FreeRetryRoomBytes"/>.</summary>
    internal FreeRetryRoomSnapshot CaptureFreeRetryRoomSnapshot()
    {
        Interlocked.Increment(ref retryRoomSnapshots);
        var shares = Limits.Shares;
        var forced = resources.ForcedBytes;
        if (!EvictionEnabled)
        {
            return new FreeRetryRoomSnapshot(pool, shares, evictionEnabled: false, budget.Free, forced, 0, 0, 0, 0, 0, null, null, null);
        }

        long stubs = 0, unevictable = 0, evictable = 0;
        var entries = ledger.Snapshot();
        var units = entries.Count > 0 ? new Dictionary<DatabaseIndex, UnitRetryAccounting>(entries.Count, ReferenceEqualityComparer.Instance) : null;
        HashSet<object>? unevictableTexts = null;
        HashSet<object>? rawEvictableTexts = null;

        foreach (var entry in entries)
        {
            var unit = entry.Unit;
            var unitBytes = Math.Max(0, unit.Bytes);
            var lookupBytes = Math.Max(0, unit.LookupBytes);
            if (IsUnitUnevictable(unit))
            {
                var uStruct = Math.Max(0, unit.Bytes + unit.LookupBytes - IndexStub.Bytes);
                stubs += IndexStub.Bytes;
                unevictable += uStruct;
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                units![unit] = new(IndexStub.Bytes, uStruct, 0, unitBytes, lookupBytes, IndexLedgerTier.None);
                continue;
            }
            if (unit.HydratedOnly)
            {
                // EvictHydrated removes an unleased HydratedOnly unit whole with no stub left behind.
                var eStruct = Math.Max(0, unit.Bytes + unit.LookupBytes);
                evictable += eStruct;
                const IndexLedgerTier hydratedTextTiers = IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions;
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(hydratedTextTiers, rawEvictableTexts ??= new(ReferenceEqualityComparer.Instance));
                units![unit] = new(0, 0, eStruct, unitBytes, lookupBytes, unit.PooledCount > 0 ? hydratedTextTiers : IndexLedgerTier.None);
                continue;
            }

            stubs += IndexStub.Bytes;
            var charges = unit.TierCharges;
            var leasedTiers = IndexLedgerTier.None;
            var evictableTiers = IndexLedgerTier.None;
            long unitUnevictableStruct = 0;
            long unitEvictableStruct = 0;
            if (unit.IsHot(IndexLedgerTier.Names))
            {
                var namesBytes = Math.Max(0, charges.Names - IndexStub.Bytes);
                if (unit.Leased(IndexLedgerTier.Names)) { unitUnevictableStruct += namesBytes; leasedTiers |= IndexLedgerTier.Names; }
                else { unitEvictableStruct += namesBytes; evictableTiers |= IndexLedgerTier.Names; }
            }
            if (unit.IsHot(IndexLedgerTier.Children))
            {
                var childBytes = Math.Max(0, charges.Children);
                if (unit.Leased(IndexLedgerTier.Children)) { unitUnevictableStruct += childBytes; leasedTiers |= IndexLedgerTier.Children; }
                else { unitEvictableStruct += childBytes; evictableTiers |= IndexLedgerTier.Children; }
            }
            if (unit.IsHot(IndexLedgerTier.Definitions))
            {
                var defBytes = Math.Max(0, charges.Definitions);
                if (unit.Leased(IndexLedgerTier.Definitions)) { unitUnevictableStruct += defBytes; leasedTiers |= IndexLedgerTier.Definitions; }
                else { unitEvictableStruct += defBytes; evictableTiers |= IndexLedgerTier.Definitions; }
            }
            if (unit.IsHot(IndexLedgerTier.Listing))
            {
                var listBytes = Math.Max(0, charges.Listing);
                if (unit.Leased(IndexLedgerTier.Listing)) unitUnevictableStruct += listBytes;
                else unitEvictableStruct += listBytes;
            }
            unevictable += unitUnevictableStruct;
            evictable += unitEvictableStruct;
            if (unit.PooledCount > 0)
            {
                if (leasedTiers != IndexLedgerTier.None)
                    unit.AddPooledTexts(leasedTiers, unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                if (evictableTiers != IndexLedgerTier.None)
                    unit.AddPooledTexts(evictableTiers, rawEvictableTexts ??= new(ReferenceEqualityComparer.Instance));
            }
            units![unit] = new(IndexStub.Bytes, unitUnevictableStruct, unitEvictableStruct, unitBytes, lookupBytes,
                unit.PooledCount > 0 ? evictableTiers : IndexLedgerTier.None);
        }

        if (unevictableTexts is { Count: > 0 })
        {
            // Exclude texts already pinned by forced resource sets (counted in `forced`) so shared strings are never double-counted.
            foreach (var text in unevictableTexts)
            {
                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                if (forcedRefs == 0) unevictable += StringPool.Cost(text);
            }
        }
        HashSet<object>? evictableNonForcedTexts = null;
        if (rawEvictableTexts is { Count: > 0 })
        {
            foreach (var text in rawEvictableTexts)
            {
                if (unevictableTexts is not null && unevictableTexts.Contains(text)) continue;
                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                if (forcedRefs == 0)
                {
                    evictable += StringPool.Cost(text);
                    (evictableNonForcedTexts ??= new(ReferenceEqualityComparer.Instance)).Add(text);
                }
            }
        }
        return new FreeRetryRoomSnapshot(
            pool,
            shares,
            evictionEnabled: true,
            budget.Free,
            forced,
            coordinator.ActiveBuildBytes,
            Store.QueuedWriteBytes,
            stubs,
            unevictable,
            evictable,
            units,
            unevictableTexts,
            evictableNonForcedTexts);
    }

    /// <summary>
    /// Computes the free room admission can make by evicting, for memory-retry gates (docs/search-index.md, Work that needs
    /// a cold part): <c>min(limit / 2, limit - effectiveFloor - stubs - forced - unevictable - buildsInFlight - queuedWrites)</c>,
    /// capped by <c>budget.Free + evictable + creditUnevictable - effectiveFloor</c> so unledgered budget charges (reservations,
    /// pending details, or forced test holds) and cutoff floors (<see cref="ObjectIndexLimits.NamesReserveBytes"/> /
    /// BigQuery floors) are never bypassed. A recorded need above <c>limit / 2</c> waits for the limit to rise.
    /// When eviction is disabled, caps by currently free budget above <paramref name="floor"/> (nothing can be evicted).
    /// </summary>
    internal long FreeRetryRoomBytes(long floor = 0, DatabaseIndex? creditUnit = null)
    {
        var shares = Limits.Shares;
        var effectiveFloor = Math.Max(Math.Max(0, floor), shares.HeldBack + shares.PendingDetailsHoldBack);
        var forced = resources.ForcedBytes;
        if (!EvictionEnabled)
        {
            var credit = creditUnit is not null ? Math.Max(0, creditUnit.Bytes) : 0;
            // budget.Free already reflects budget.Used (which includes active builds and queued writes), so only subtract effectiveFloor.
            var freeAvailable = Math.Max(0, budget.Free + credit - effectiveFloor);
            return Math.Min(shares.Limit / 2, freeAvailable);
        }
        long stubs = 0, unevictable = 0, evictable = 0, creditUnevictable = 0;
        var creditSeenInLedger = false;
        HashSet<object>? unevictableTexts = null;
        HashSet<object>? evictableTexts = null;
        foreach (var entry in ledger.Snapshot())
        {
            var unit = entry.Unit;
            var isCredit = ReferenceEquals(unit, creditUnit);
            if (isCredit) creditSeenInLedger = true;
            if (isCredit)
            {
                // Dedicated branch for the unit being retried: always gives the exact same room whether Pins == 0
                // (DueOnUseLocked) or Pins == 1 (ShouldRecoverUnchanged). Its structural Bytes are credited on rebuild,
                // its LookupBytes cannot be evicted while pinned (and are not credited to the reader), and its hot
                // pooled texts stay in StringPool (reused for free, matching RecordHeldNeed — never counted as evictable).
                creditUnevictable += Math.Max(0, unit.Bytes);
                unevictable += Math.Max(0, unit.LookupBytes);
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                continue;
            }
            if (IsUnitUnevictable(unit))
            {
                stubs += IndexStub.Bytes;
                unevictable += Math.Max(0, unit.Bytes + unit.LookupBytes - IndexStub.Bytes);
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                continue;
            }
            if (unit.HydratedOnly)
            {
                // EvictHydrated removes an unleased HydratedOnly unit whole with no stub left behind.
                evictable += Math.Max(0, unit.Bytes + unit.LookupBytes);
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        evictableTexts ??= new(ReferenceEqualityComparer.Instance));
                continue;
            }
            stubs += IndexStub.Bytes;
            var charges = unit.TierCharges;
            var leasedTiers = IndexLedgerTier.None;
            var evictableTiers = IndexLedgerTier.None;
            long unitEvictable = 0;
            if (unit.IsHot(IndexLedgerTier.Names))
            {
                var namesBytes = Math.Max(0, charges.Names - IndexStub.Bytes);
                if (unit.Leased(IndexLedgerTier.Names)) { unevictable += namesBytes; leasedTiers |= IndexLedgerTier.Names; }
                else { unitEvictable += namesBytes; evictableTiers |= IndexLedgerTier.Names; }
            }
            if (unit.IsHot(IndexLedgerTier.Children))
            {
                var childBytes = Math.Max(0, charges.Children);
                if (unit.Leased(IndexLedgerTier.Children)) { unevictable += childBytes; leasedTiers |= IndexLedgerTier.Children; }
                else { unitEvictable += childBytes; evictableTiers |= IndexLedgerTier.Children; }
            }
            if (unit.IsHot(IndexLedgerTier.Definitions))
            {
                var defBytes = Math.Max(0, charges.Definitions);
                if (unit.Leased(IndexLedgerTier.Definitions)) { unevictable += defBytes; leasedTiers |= IndexLedgerTier.Definitions; }
                else { unitEvictable += defBytes; evictableTiers |= IndexLedgerTier.Definitions; }
            }
            if (unit.IsHot(IndexLedgerTier.Listing))
            {
                var listBytes = Math.Max(0, charges.Listing);
                if (unit.Leased(IndexLedgerTier.Listing)) unevictable += listBytes;
                else unitEvictable += listBytes;
            }
            evictable += unitEvictable;
            if (unit.PooledCount > 0)
            {
                if (leasedTiers != IndexLedgerTier.None)
                    unit.AddPooledTexts(leasedTiers, unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                if (evictableTiers != IndexLedgerTier.None)
                    unit.AddPooledTexts(evictableTiers, evictableTexts ??= new(ReferenceEqualityComparer.Instance));
            }
        }
        if (creditUnit is not null && !creditSeenInLedger)
        {
            creditUnevictable += Math.Max(0, creditUnit.Bytes);
            unevictable += Math.Max(0, creditUnit.LookupBytes);
            if (creditUnit.PooledCount > 0)
                creditUnit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                    unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
        }
        if (unevictableTexts is { Count: > 0 })
        {
            // Exclude texts already pinned by forced resource sets (counted in `forced`) so shared strings are never double-counted.
            foreach (var text in unevictableTexts)
            {
                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                if (forcedRefs == 0) unevictable += StringPool.Cost(text);
            }
        }
        if (evictableTexts is { Count: > 0 })
        {
            foreach (var text in evictableTexts)
            {
                if (unevictableTexts is not null && unevictableTexts.Contains(text)) continue;
                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                if (forcedRefs == 0) evictable += StringPool.Cost(text);
            }
        }
        var planFree = shares.Limit - effectiveFloor
            - Math.Max(0, stubs) - Math.Max(0, forced) - Math.Max(0, unevictable)
            - Math.Max(0, coordinator.ActiveBuildBytes) - Math.Max(0, Store.QueuedWriteBytes);
        var budgetFree = budget.Free + evictable + creditUnevictable - effectiveFloor;
        return Math.Max(0, Math.Min(shares.Limit / 2, Math.Min(planFree, budgetFree)));
    }

    /// <summary>Fast O(units) predicate equivalent to <see cref="EvictableLedgerBytes"/> &gt; 0, avoiding pooled-text walks and
    /// <see cref="StringPool"/> lock traffic whenever any unit has positive evictable structural bytes or no unit has evictable tiers.</summary>
    internal bool HasEvictableLedgerBytes(DatabaseIndex? excludeUnit = null)
    {
        if (!EvictionEnabled || ledger.Count == 0) return false;
        var anyTextOnlyCandidate = false;
        foreach (var entry in ledger.Snapshot())
        {
            var unit = entry.Unit;
            if (IsUnitUnevictable(unit, excludeUnit)) continue;
            if (unit.HydratedOnly)
            {
                if (unit.Bytes + unit.LookupBytes > 0) return true;
                if (unit.PooledCount > 0) anyTextOnlyCandidate = true;
                continue;
            }
            var charges = unit.TierCharges;
            if (unit.IsHot(IndexLedgerTier.Names) && !unit.Leased(IndexLedgerTier.Names))
            {
                if (charges.Names > IndexStub.Bytes) return true;
                if (unit.PooledCount > 0) anyTextOnlyCandidate = true;
            }
            if (unit.IsHot(IndexLedgerTier.Children) && !unit.Leased(IndexLedgerTier.Children))
            {
                if (charges.Children > 0) return true;
                if (unit.PooledCount > 0) anyTextOnlyCandidate = true;
            }
            if (unit.IsHot(IndexLedgerTier.Definitions) && !unit.Leased(IndexLedgerTier.Definitions))
            {
                if (charges.Definitions > 0) return true;
                if (unit.PooledCount > 0) anyTextOnlyCandidate = true;
            }
            if (unit.IsHot(IndexLedgerTier.Listing) && !unit.Leased(IndexLedgerTier.Listing) && charges.Listing > 0)
                return true;
        }
        return anyTextOnlyCandidate && EvictableLedgerBytes(excludeUnit) > 0;
    }

    /// <summary>Total currently evictable bytes across all ledgered units (0 when eviction is disabled), used by
    /// <see cref="IndexBuildCoordinator.EnterReadAloneAsync"/> so evictable hot tiers are not treated as unevictable.
    /// Excludes <paramref name="excludeUnit"/> (the predecessor already accounted for in <c>creditBytes</c>) so its bytes
    /// are never subtracted twice.</summary>
    internal long EvictableLedgerBytes(DatabaseIndex? excludeUnit = null)
    {
        if (!EvictionEnabled || ledger.Count == 0) return 0;
        var entries = ledger.Snapshot();
        long evictable = 0;
        HashSet<object>? evictableTexts = null;
        // Phase 1: sum evictable structural bytes and collect evictable pooled texts only;
        // skip building unevictableTexts completely when no unit has evictable pooled texts (e.g. first builds).
        foreach (var entry in entries)
        {
            var unit = entry.Unit;
            if (IsUnitUnevictable(unit, excludeUnit)) continue;
            if (unit.HydratedOnly)
            {
                evictable += Math.Max(0, unit.Bytes + unit.LookupBytes);
                if (unit.PooledCount > 0)
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        evictableTexts ??= new(ReferenceEqualityComparer.Instance));
                continue;
            }
            var charges = unit.TierCharges;
            var evictableTiers = IndexLedgerTier.None;
            if (unit.IsHot(IndexLedgerTier.Names) && !unit.Leased(IndexLedgerTier.Names))
            {
                evictable += Math.Max(0, charges.Names - IndexStub.Bytes);
                evictableTiers |= IndexLedgerTier.Names;
            }
            if (unit.IsHot(IndexLedgerTier.Children) && !unit.Leased(IndexLedgerTier.Children))
            {
                evictable += Math.Max(0, charges.Children);
                evictableTiers |= IndexLedgerTier.Children;
            }
            if (unit.IsHot(IndexLedgerTier.Definitions) && !unit.Leased(IndexLedgerTier.Definitions))
            {
                evictable += Math.Max(0, charges.Definitions);
                evictableTiers |= IndexLedgerTier.Definitions;
            }
            if (unit.IsHot(IndexLedgerTier.Listing) && !unit.Leased(IndexLedgerTier.Listing))
                evictable += Math.Max(0, charges.Listing);
            if (evictableTiers != IndexLedgerTier.None && unit.PooledCount > 0)
                unit.AddPooledTexts(evictableTiers, evictableTexts ??= new(ReferenceEqualityComparer.Instance));
        }
        // Phase 2: only when evictable pooled texts exist, collect unevictable/leased texts to exclude shared strings.
        if (evictableTexts is { Count: > 0 })
        {
            Interlocked.Increment(ref evictableTextWalks);
            HashSet<object>? unevictableTexts = null;
            foreach (var entry in entries)
            {
                var unit = entry.Unit;
                if (unit.PooledCount == 0) continue;
                if (IsUnitUnevictable(unit, excludeUnit))
                {
                    unit.AddPooledTexts(IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions,
                        unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
                    continue;
                }
                if (unit.HydratedOnly) continue;
                var leasedTiers = IndexLedgerTier.None;
                if (unit.IsHot(IndexLedgerTier.Names) && unit.Leased(IndexLedgerTier.Names)) leasedTiers |= IndexLedgerTier.Names;
                if (unit.IsHot(IndexLedgerTier.Children) && unit.Leased(IndexLedgerTier.Children)) leasedTiers |= IndexLedgerTier.Children;
                if (unit.IsHot(IndexLedgerTier.Definitions) && unit.Leased(IndexLedgerTier.Definitions)) leasedTiers |= IndexLedgerTier.Definitions;
                if (leasedTiers != IndexLedgerTier.None)
                    unit.AddPooledTexts(leasedTiers, unevictableTexts ??= new(ReferenceEqualityComparer.Instance));
            }
            foreach (var text in evictableTexts)
            {
                if (unevictableTexts is not null && unevictableTexts.Contains(text)) continue;
                var (_, _, forcedRefs) = pool.AllRefCounts(text);
                if (forcedRefs == 0) evictable += StringPool.Cost(text);
            }
        }
        return evictable;
    }

    /// <summary>
    /// Loads <paramref name="tiers"/> of <paramref name="unitKey"/> on <paramref name="connectionId"/> from the store by generation
    /// (through the charged load path, <c>SaveWhenHeld = false</c>), attaching only if the unit's read stamp still matches.
    /// <list type="bullet">
    /// <item>If the slot moved to a newer generation: adopts it whole (swapping Names so entry numbering matches; if the swap
    /// does not fit, drops to its stub and answers <see cref="PartLoadOutcome.Partial"/>).</item>
    /// <item>If marked: marks the unit and drops cold parts.</item>
    /// <item>If epoch-fenced (Clear, key reset, mode change, damaged-file replacement): drops and answers <see cref="PartLoadOutcome.Partial"/> without marking anything.</item>
    /// <item>If hint row, missing row, auth-failed block, or disk copy gone: applies the deleted-cold-part rule.</item>
    /// </list>
    /// </summary>
    internal async Task<PartLoadOutcome> LoadPartAsync(string connectionId, string unitKey, IndexLedgerTier tiers,
        IndexDbPool readerPool = IndexDbPool.Interactive, IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive,
        TimeSpan? reserveTimeout = null, CancellationToken token = default, bool allowDeletedReload = true, Action? onRoomDenied = null,
        IndexReservation? preReserved = null, long? keepFreeOverride = null, Action<IndexAdmissionTicket>? onTicket = null, Action? onDeferredFallback = null)
    {
        if (tiers == IndexLedgerTier.None || !states.TryGetValue(connectionId, out var state)) return PartLoadOutcome.NotFound;

        DatabaseIndex? unit;
        IndexStoreSink? sink;
        IndexUnitKind kind;
        long stamp;
        long expectedGen;
        IndexDiskCopy diskCopy;
        IndexStub stub;
        lock (state.Gate)
        {
            if (state.Closed) return PartLoadOutcome.NotFound;
            unit = state.Index.Get(unitKey);
            if (unit is null) return PartLoadOutcome.NotFound;
            sink = state.Index.Sink;
            kind = unit.Dataset is not null ? IndexUnitKind.Dataset : IndexUnitKind.Database;
            stamp = unit.Stamp;
            expectedGen = unit.Generation;
            diskCopy = unit.DiskCopy;
            stub = unit.Stub;
        }

        // A stub-only unit cannot attach Children/Definitions without attaching Names too.
        if (tiers != IndexLedgerTier.Listing && !unit.IsHot(IndexLedgerTier.Names))
            tiers |= IndexLedgerTier.Names;

        // Fast path: all requested tiers are already hot.
        if ((unit.HotTiers & tiers) == tiers)
        {
            ledger.Touch(unit, tiers);
            return PartLoadOutcome.Attached;
        }

        if (BeforePartLoadForChecks is { } beforeLoad)
            await beforeLoad(connectionId, unitKey, tiers, token).ConfigureAwait(false);

        // Listing is loaded directly when requested alone; Names/Children/Definitions go through the charged unit load path.
        var storeGivenUp = StoreGivenUpForChecks?.Invoke() ?? Store.Db.Terminal;
        // Check for BigQuery DDL mark before checking DiskCopy.Gone (OnUnitMarked may have already flipped DiskCopy = Gone),
        // only while saving is active (NoKeyStore/Disabled/Unavailable answers Partial without touching the unit).
        if (!storeGivenUp && sink is not null && Store.Saves && kind == IndexUnitKind.Dataset && Store.MarkedSince(sink.Scope, unit))
        {
            HandleMarkedUnit(state, unit);
            return PartLoadOutcome.Marked;
        }
        if (diskCopy == IndexDiskCopy.Gone || storeGivenUp)
        {
            if (!allowDeletedReload) return PartLoadOutcome.Partial;
            if (preReserved is not null) { onDeferredFallback?.Invoke(); return PartLoadOutcome.Partial; }
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, sink?.Scope, storeGivenUp, token).ConfigureAwait(false);
        }
        // When saving is off/unavailable/paused (and the unit is not Gone and store is not terminal), answer Partial without marking DiskCopy=Gone.
        if (sink is null || !Store.Saves)
            return PartLoadOutcome.Partial;

        var scope = sink.Scope;

        var epochBefore = Store.CurrentEpoch;
        if (epochBefore <= 0)
            return PartLoadOutcome.Partial;

        var saved = Store.Find(scope, kind, unit.Database, unit.Dataset, readerPool);
        // Check if epoch moved or saving stopped while probing (Clear, key reset, mode change, damaged-file replacement).
        if (Store.CurrentEpoch != epochBefore || !Store.Saves)
            return PartLoadOutcome.Partial;

        if (saved is null)
        {
            // Re-check mark vs hint/missing row.
            if (kind == IndexUnitKind.Dataset && Store.MarkedSince(scope, unit))
            {
                HandleMarkedUnit(state, unit);
                return PartLoadOutcome.Marked;
            }
            if (Store.CurrentEpoch != epochBefore || !Store.Saves)
                return PartLoadOutcome.Partial;
            // Row is gone or became a hint row (pushed out, expired, damaged): deleted-cold-part rule.
            unit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            if (!unit.FullyHot) unit.Stub.Raise(IndexLeftOutCause.DiskSpace);
            if (!allowDeletedReload) return PartLoadOutcome.Partial;
            if (preReserved is not null)
            {
                onDeferredFallback?.Invoke();
                return PartLoadOutcome.Partial;
            }
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);
        }

        // Compute adoptingNewer BEFORE the Listing fast path so a Listing request never attaches a newer generation's
        // SqlListing (entry indices for the newer ObjectTable) onto an older generation's DatabaseIndex.
        var adoptingNewer = expectedGen >= 0 && saved.Generation != expectedGen;
        if (tiers == IndexLedgerTier.Listing && !adoptingNewer)
            return await LoadListingPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, stamp, saved, epochBefore, readerPool, priority, reserveTimeout, token, allowDeletedReload, onRoomDenied, keepFreeOverride, onTicket).ConfigureAwait(false);

        for (var attempt = 0; attempt < 2; attempt++)
        {
            if (tiers != IndexLedgerTier.Listing && !unit.IsHot(IndexLedgerTier.Names))
                tiers |= IndexLedgerTier.Names;
            // When adopting a newer generation, load children and definitions if the saved generation has them so Put materializes
            // the true ChildrenLeftOut/Detailed/LeftOut flags and IndexStub before CompleteAdoption evicts any unrequested lower tiers.
            // On same-generation part loads, only decode Definitions when Definitions is requested or already hot so unrequested
            // definitions are never pooled, charged, or dropped under budget pressure (preserving Modules/Cut/LeftOut and BigQueryFacts).
            var needChildren = adoptingNewer ? saved.Summary.Children : ((tiers | unit.HotTiers) & IndexLedgerTier.Children) != 0;
            var needDefinitions = adoptingNewer || ((tiers | unit.HotTiers) & IndexLedgerTier.Definitions) != 0;
            var estimateTiers = tiers
                | (needChildren ? IndexLedgerTier.Children : IndexLedgerTier.None)
                | (needDefinitions && saved.Summary.Blocks[(int)IndexSection.Definitions] > 0 ? IndexLedgerTier.Definitions : IndexLedgerTier.None);
            var estimate = EstimateLoadBytes(saved, stub, estimateTiers, adoptingNewer);
            var keepFree = keepFreeOverride ?? (priority == IndexAdmissionPriority.Interactive ? 0 : Limits.Shares.HeldBack);

            // Reserve room through the single admission queue BEFORE acquiring any gate or loading blocks (no hold and wait).
            // When a caller already reserved for a multi-unit batch, consume from preReserved directly without re-entering the queue.
            IndexReservation? ownedReservation = null;
            IndexReservation reservation;
            if (preReserved is not null)
            {
                reservation = preReserved;
            }
            else if (estimate > 0)
            {
                var ticket = admission.Enqueue(estimate, keepFree, priority, reserveTimeout ?? PartLoadReserveTimeout, token);
                onTicket?.Invoke(ticket);
                ownedReservation = await ticket.Task.ConfigureAwait(false);
                if (ownedReservation is null)
                {
                    if (adoptingNewer)
                    {
                        // Plan: "If the swap does not fit, it drops to its stub and is adopted when room frees."
                        state.Index.Evict(unit, IndexLedgerTier.Names);
                    }
                    onRoomDenied?.Invoke();
                    return PartLoadOutcome.Partial;
                }
                reservation = ownedReservation;
            }
            else
            {
                reservation = IndexReservation.Empty;
            }

            IndexLoad<DatabaseIndex> loaded;
            try
            {
                var namesOnlyLoad = tiers == IndexLedgerTier.Names && !adoptingNewer
                    && !unit.IsHot(IndexLedgerTier.Children) && !unit.IsHot(IndexLedgerTier.Definitions);
                loaded = namesOnlyLoad
                    ? Store.LoadNames(saved, state.Index, Limits, pool, discovered: false,
                        token: token, readerPool: readerPool, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive)
                    : Store.Load(saved, state.Index, Limits, pool, credit: null, children: needChildren, discovered: false, childrenFallback: false,
                        token: token, readerPool: readerPool, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive, definitions: needDefinitions);
            }
            finally
            {
                // Release any unconsumed reservation bytes we own before returning, adopting a newer generation, or retrying from the server.
                ownedReservation?.Dispose();
            }

            // Epoch fenced during load: drop and answer partial without marking anything.
            if (Store.CurrentEpoch != epochBefore)
            {
                if (loaded.Value is { } fenced) state.Index.Abandon(fenced);
                return PartLoadOutcome.Partial;
            }

            if (loaded.Value is not { } read)
            {
                if (loaded.Problem == IndexFileProblem.Budget)
                {
                    if (adoptingNewer) state.Index.Evict(unit, IndexLedgerTier.Names);
                    onRoomDenied?.Invoke();
                    return PartLoadOutcome.Partial;
                }
                if (loaded.Problem == IndexFileProblem.Corrupt)
                {
                    unit.MarkDiskGone(IndexLeftOutCause.Damage);
                    unit.Stub.Raise(IndexLeftOutCause.Damage);
                    if (!allowDeletedReload) return PartLoadOutcome.Partial;
                    if (preReserved is not null)
                    {
                        onDeferredFallback?.Invoke();
                        return PartLoadOutcome.Partial;
                    }
                    return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);
                }
                // Missing block / I/O: re-check if slot moved to a newer generation or was marked before treating as deleted cold part.
                if (kind == IndexUnitKind.Dataset && Store.MarkedSince(scope, unit))
                {
                    HandleMarkedUnit(state, unit);
                    return PartLoadOutcome.Marked;
                }
                if (Store.CurrentEpoch != epochBefore || !Store.Saves) return PartLoadOutcome.Partial;
                if (preReserved is not null)
                {
                    // Defer AdoptNewerGenerationAsync / TryReadDeletedColdPartAsync until the caller disposes batchReservation (no hold-and-wait).
                    onDeferredFallback?.Invoke();
                    return PartLoadOutcome.Partial;
                }
                var retry = Store.Find(scope, kind, unit.Database, unit.Dataset, readerPool);
                if (retry is not null && retry.Generation != saved.Generation)
                    return await AdoptNewerGenerationAsync(connectionId, state, unit, kind, scope, storeGivenUp, stamp, retry, tiers, epochBefore, readerPool, priority, reserveTimeout, token, allowDeletedReload, onRoomDenied, keepFreeOverride, onTicket).ConfigureAwait(false);
                unit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
                if (!unit.FullyHot) unit.Stub.Raise(IndexLeftOutCause.DiskSpace);
                return allowDeletedReload
                    ? await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false)
                    : PartLoadOutcome.Partial;
            }

            // Load succeeded (SaveWhenHeld is already false from Store.Load).
            read.SaveWhenHeld = false;
            if (adoptingNewer)
            {
                // Never commit a definition-stripped adoption when decode dropped definitions for budget pressure.
                if (read.DecodeDroppedDefinitions || ((saved.Summary.Flags & IndexUnitSummary.Flag.LeftOut) == 0 && read.LeftOut > 0))
                {
                    state.Index.Abandon(read);
                    state.Index.Evict(unit, IndexLedgerTier.Names);
                    onRoomDenied?.Invoke();
                    return PartLoadOutcome.Partial;
                }
                return CompleteAdoption(connectionId, state, unit, stamp, saved, read, loaded.Extra, tiers);
            }

            if (needDefinitions && read.DecodeDroppedDefinitions)
            {
                state.Index.Abandon(read);
                onRoomDenied?.Invoke();
                return PartLoadOutcome.Partial;
            }

            if (state.Index.Attach(unit, stamp, read, tiers))
            {
                PartAttached?.Invoke(connectionId, unit, tiers);
                NotifyAttached(connectionId, unit);
                if (unit.Dataset is { } attachedDs && unit.FullyHot)
                    TriggerDeferredHydrateApply(ScopeHexOf(state), unit.Database, attachedDs);
                return PartLoadOutcome.Attached;
            }
            state.Index.Abandon(read);
            // If another thread concurrently attached the tiers we wanted, treat as attached.
            if (ReferenceEquals(state.Index.Get(unitKey), unit) && unit.Stamp == stamp && (unit.HotTiers & tiers) == tiers)
            {
                ledger.Touch(unit, tiers);
                return PartLoadOutcome.Attached;
            }
            // Retry once if Children or Definitions attached concurrently while we loaded without them, or if Names was evicted concurrently mid-load.
            var retryForConcurrentChild = !needChildren && unit.IsHot(IndexLedgerTier.Children);
            var retryForConcurrentDefs = !needDefinitions && unit.IsHot(IndexLedgerTier.Definitions);
            var retryForEvictedNames = (tiers & IndexLedgerTier.Names) == 0 && !unit.IsHot(IndexLedgerTier.Names);
            if (attempt == 0 && ReferenceEquals(state.Index.Get(unitKey), unit) && unit.Stamp == stamp
                && (retryForConcurrentChild || retryForConcurrentDefs || retryForEvictedNames))
                continue;
            return PartLoadOutcome.Partial;
        }
        return PartLoadOutcome.Partial;
    }

    private async Task<PartLoadOutcome> AdoptNewerGenerationAsync(string connectionId, State state, DatabaseIndex unit, IndexUnitKind kind,
        IndexStoreScope scope, bool storeGivenUp, long stamp, SavedUnit newer, IndexLedgerTier tiers, long epochBefore,
        IndexDbPool readerPool, IndexAdmissionPriority priority, TimeSpan? reserveTimeout, CancellationToken token,
        bool allowDeletedReload = true, Action? onRoomDenied = null, long? keepFreeOverride = null, Action<IndexAdmissionTicket>? onTicket = null)
    {
        var needChildren = newer.Summary.Children;
        var estimate = EstimateLoadBytes(newer, unit.Stub, tiers | IndexLedgerTier.Names | (needChildren ? IndexLedgerTier.Children : IndexLedgerTier.None), adoptingNewer: true);
        var keepFree = keepFreeOverride ?? (priority == IndexAdmissionPriority.Interactive ? 0 : Limits.Shares.HeldBack);
        IndexReservation? reservation;
        if (estimate > 0)
        {
            var ticket = admission.Enqueue(estimate, keepFree, priority, reserveTimeout ?? PartLoadReserveTimeout, token);
            onTicket?.Invoke(ticket);
            reservation = await ticket.Task.ConfigureAwait(false);
        }
        else
        {
            reservation = IndexReservation.Empty;
        }
        if (reservation is null)
        {
            state.Index.Evict(unit, IndexLedgerTier.Names);
            onRoomDenied?.Invoke();
            return PartLoadOutcome.Partial;
        }

        IndexLoad<DatabaseIndex> loaded;
        try
        {
            loaded = Store.Load(newer, state.Index, Limits, pool, credit: null, children: needChildren, discovered: false, childrenFallback: false,
                token: token, readerPool: readerPool, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive);
        }
        finally
        {
            reservation.Dispose();
        }

        if (Store.CurrentEpoch != epochBefore)
        {
            if (loaded.Value is { } fenced) state.Index.Abandon(fenced);
            return PartLoadOutcome.Partial;
        }
        if (loaded.Value is not { } read)
        {
            if (loaded.Problem == IndexFileProblem.Budget)
            {
                state.Index.Evict(unit, IndexLedgerTier.Names);
                onRoomDenied?.Invoke();
            }
            else if (loaded.Problem == IndexFileProblem.Corrupt)
            {
                unit.MarkDiskGone(IndexLeftOutCause.Damage);
                unit.Stub.Raise(IndexLeftOutCause.Damage);
                return allowDeletedReload
                    ? await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false)
                    : PartLoadOutcome.Partial;
            }
            return PartLoadOutcome.Partial;
        }
        read.SaveWhenHeld = false;
        if (read.DecodeDroppedDefinitions || ((newer.Summary.Flags & IndexUnitSummary.Flag.LeftOut) == 0 && read.LeftOut > 0))
        {
            state.Index.Abandon(read);
            state.Index.Evict(unit, IndexLedgerTier.Names);
            onRoomDenied?.Invoke();
            return PartLoadOutcome.Partial;
        }
        return CompleteAdoption(connectionId, state, unit, stamp, newer, read, loaded.Extra, tiers);
    }

    private PartLoadOutcome CompleteAdoption(string connectionId, State state, DatabaseIndex oldUnit, long expectedStamp, SavedUnit saved,
        DatabaseIndex adopted, byte[]? extra, IndexLedgerTier requestedTiers)
    {
        // Preserve Sync, StaleSeen, Number, BuiltByNumber and AppliedNumber from the adopted generation.
        if (adopted.Sync.IsEmpty && saved.Sync.Length > 0) adopted.Sync = saved.Sync;
        if (adopted.BuiltByNumber == 0) adopted.BuiltByNumber = saved.Listing > 0 ? saved.Listing : oldUnit.BuiltByNumber;
        adopted.AppliedNumber = Math.Max(saved.Applied, MaxDetailFetch(adopted.Facts));
        Store.SetCopyBuiltBy(adopted, adopted.BuiltByNumber);
        Store.RaiseCopyApplied(adopted, adopted.AppliedNumber);
        adopted.RefreshStub();
        if (adopted.Dataset is not null)
        {
            if (adopted.StaleSeen == long.MaxValue)
                adopted.StaleSeen = saved.Listing > 0 ? saved.Listing : Store.StaleSeq;
        }
        else if (adopted.Number == 0 && saved.Listing > 0)
        {
            adopted.Number = saved.Listing;
        }
        // Attach the new generation's Extra listing before Put when Listing was requested (Store.Load already charged ListingCharge);
        // otherwise leave Extra empty so ConnectionIndex.Unlisted returns ListingCharge.
        if ((requestedTiers & IndexLedgerTier.Listing) != 0 && extra is { Length: > 0 })
            adopted.Extra = extra;
        // Trim any lower tiers not requested so adopting a newer generation only keeps hot what was asked (plus Names).
        var keepChildren = (requestedTiers & IndexLedgerTier.Children) != 0;
        var keepDefs = (requestedTiers & IndexLedgerTier.Definitions) != 0;
        bool swapped;
        lock (state.Gate)
        {
            if (state.Closed || !ReferenceEquals(state.Index.Get(oldUnit.Key), oldUnit) || oldUnit.Stamp != expectedStamp)
            {
                swapped = false;
            }
            else
            {
                adopted.SaveWhenHeld = false;
                state.Index.Put(adopted);
                if (!keepChildren && adopted.IsHot(IndexLedgerTier.Children)) state.Index.Evict(adopted, IndexLedgerTier.Children);
                if (!keepDefs && adopted.IsHot(IndexLedgerTier.Definitions)) state.Index.Evict(adopted, IndexLedgerTier.Definitions);
                swapped = true;
            }
        }
        if (!swapped)
        {
            state.Index.Abandon(adopted);
            return PartLoadOutcome.Partial;
        }
        ledger.Touch(adopted, IndexLedgerTier.Names | requestedTiers);
        PartAttached?.Invoke(connectionId, adopted, IndexLedgerTier.Names | requestedTiers);
        NotifyAttached(connectionId, adopted);
        if (adopted.Dataset is { } adoptedDs && adopted.FullyHot)
            TriggerDeferredHydrateApply(ScopeHexOf(state), adopted.Database, adoptedDs);
        return PartLoadOutcome.Adopted;
    }

    private async Task<PartLoadOutcome> LoadListingPartAsync(string connectionId, State state, DatabaseIndex unit, IndexUnitKind kind,
        IndexStoreScope scope, bool storeGivenUp, long stamp, SavedUnit saved, long epochBefore,
        IndexDbPool readerPool, IndexAdmissionPriority priority, TimeSpan? reserveTimeout, CancellationToken token,
        bool allowDeletedReload = true, Action? onRoomDenied = null, long? keepFreeOverride = null, Action<IndexAdmissionTicket>? onTicket = null)
    {
        var estimate = Math.Max(0, saved.Summary.RawBytes[(int)IndexSection.Listing]);
        var keepFree = keepFreeOverride ?? (priority == IndexAdmissionPriority.Interactive ? 0 : Limits.Shares.HeldBack);
        IndexReservation? reservation;
        if (estimate > 0)
        {
            var ticket = admission.Enqueue(estimate, keepFree, priority, reserveTimeout ?? PartLoadReserveTimeout, token);
            onTicket?.Invoke(ticket);
            reservation = await ticket.Task.ConfigureAwait(false);
        }
        else
        {
            reservation = IndexReservation.Empty;
        }
        using var ownedReservation = reservation;
        if (reservation is null) { onRoomDenied?.Invoke(); return PartLoadOutcome.Partial; }

        var loaded = Store.LoadListing(saved, token, readerPool);
        if (Store.CurrentEpoch != epochBefore) return PartLoadOutcome.Partial;
        if (loaded.Problem == IndexFileProblem.Corrupt)
        {
            unit.MarkDiskGone(IndexLeftOutCause.Damage);
            unit.Stub.Raise(IndexLeftOutCause.Damage);
            return PartLoadOutcome.Partial;
        }
        if (loaded.Problem == IndexFileProblem.Io)
        {
            // Release the dead listing reservation before probing/adopting so AdoptNewerGenerationAsync does not double-charge.
            reservation.Dispose();
            if (!Store.Saves || Store.CurrentEpoch != epochBefore) return PartLoadOutcome.Partial;
            var retry = Store.Find(scope, kind, unit.Database, unit.Dataset, readerPool);
            if (retry is not null && retry.Generation != saved.Generation)
                return await AdoptNewerGenerationAsync(connectionId, state, unit, kind, scope, storeGivenUp, stamp, retry, IndexLedgerTier.Listing,
                    epochBefore, readerPool, priority, reserveTimeout, token, allowDeletedReload, onRoomDenied, keepFreeOverride, onTicket).ConfigureAwait(false);
            return PartLoadOutcome.Partial;
        }
        if (loaded.Value is not { Length: > 0 } bytes) return PartLoadOutcome.Partial;
        var fromRes = reservation.TryConsumeUpTo(bytes.Length);
        var delta = bytes.Length - fromRes;
        if (delta > 0 && !budget.TryTake(delta, keepFree))
        {
            if (fromRes > 0) reservation.Return(fromRes);
            onRoomDenied?.Invoke();
            return PartLoadOutcome.Partial;
        }

        if (!state.Index.AttachListing(unit, stamp, bytes))
        {
            budget.Release(bytes.Length);
            return PartLoadOutcome.Partial;
        }
        ledger.Touch(unit, IndexLedgerTier.Listing);
        return PartLoadOutcome.Attached;
    }

    private void HandleMarkedUnit(State state, DatabaseIndex unit)
    {
        // Mark copy immediately so it is never saved/re-offered before OnUnitMarked runs, drop lower tiers when saving/terminal, and mark stale.
        Store.MarkCopyMarked(unit);
        unit.SaveWhenHeld = false;
        if (Store.Saves || Store.Db.Terminal)
        {
            state.Index.Evict(unit, IndexLedgerTier.Children);
            state.Index.Evict(unit, IndexLedgerTier.Definitions);
            state.Index.Evict(unit, IndexLedgerTier.Listing);
            unit.MarkDiskGone(IndexLeftOutCause.None);
        }
        if (unit.Dataset is { } dataset)
            lock (state.Gate)
            {
                state.StaleMarks++;
                state.Stale[(unit.Database, dataset)] = state.StaleMarks;
                state.RemoteStaleSeq.Remove((unit.Database, dataset));
                state.Relist.Remove((unit.Database, dataset));
                state.Due.Remove(unit.Key);
            }
    }

    private static long EstimateLoadBytes(SavedUnit saved, IndexStub stub, IndexLedgerTier tiers, bool adoptingNewer)
    {
        if (adoptingNewer)
        {
            // Adoption runs Store.Load(..., children: saved.Summary.Children), decoding Names, Children, Definitions, and Listing
            // of the new generation together; size from the new generation's summary rather than the old stub.
            var baseBytes = Math.Max(saved.Summary.MemoryBytes, saved.Summary.NamesBytes);
            var defsBytes = saved.Summary.Definitions ? Math.Max(saved.FileBytes / 2, 4096) : 0;
            var listingBytes = Math.Max(0, saved.Summary.RawBytes[(int)IndexSection.Listing]);
            return Math.Max(baseBytes + defsBytes + listingBytes, 4096);
        }
        long bytes = 0;
        if ((tiers & IndexLedgerTier.Names) != 0)
            bytes += Math.Max(IndexUnitCodec.PureNamesBytes(saved.Summary), IndexStub.Bytes);
        if ((tiers & IndexLedgerTier.Children) != 0)
            bytes += Math.Max(stub.ChildEntries * IndexMemory.RecordBytes, 4096);
        if ((tiers & IndexLedgerTier.Definitions) != 0)
            bytes += Math.Max(saved.FileBytes / 2, 4096);
        if ((tiers & IndexLedgerTier.Listing) != 0)
            bytes += Math.Max(saved.Summary.RawBytes[(int)IndexSection.Listing], 4096);
        return Math.Max(bytes, 4096);
    }

    /// <summary>
    /// Deleted-cold-part rule (docs/search-index.md, Use and the sweep; Damage; Larger than disk limit):
    /// a cold part whose disk rows are gone stays left out until used. A use reads the unit whole from the server only when:
    /// <list type="number">
    /// <item>not flagged <c>names_too_large</c>;</item>
    /// <item>disk admission predicts room (from <c>last_bytes</c> or stub) — OR the unit is read for memory only (flagged <c>too_large</c> or store given up);</item>
    /// <item>free retry room exceeds any recorded memory need (<see cref="IndexStub.NeededBytes"/>);</item>
    /// <item>at most once every 10 minutes per unit (<see cref="DeletedColdReadCooldown"/>);</item>
    /// <item>for BigQuery, a build has captured <see cref="IBigQueryIndexSource"/> (before then, answers <see cref="PartLoadOutcome.Partial"/>).</item>
    /// </list>
    /// </summary>
    private async Task<PartLoadOutcome> TryReadDeletedColdPartAsync(string connectionId, State state, DatabaseIndex unit, IndexUnitKind kind,
        IndexStoreScope? scope, bool storeGivenUp, CancellationToken token)
    {
        var stub = unit.Stub;
        // names_too_large: admission predicts no room while the flag stands — never re-read on use.
        if (stub.LeftOutCause.HasFlag(IndexLeftOutCause.NamesBound) || unit.GoneCause.HasFlag(IndexLeftOutCause.NamesBound))
            return PartLoadOutcome.Partial;

        var flaggedDiskLimit = stub.LeftOutCause.HasFlag(IndexLeftOutCause.DiskLimit) || unit.GoneCause.HasFlag(IndexLeftOutCause.DiskLimit);
        var memoryOnly = storeGivenUp || flaggedDiskLimit;
        var memoryOnlyCause = flaggedDiskLimit ? IndexLeftOutCause.DiskLimit : IndexLeftOutCause.Damage;

        if (!memoryOnly)
        {
            if (scope is null || !Store.Configured) return PartLoadOutcome.Partial;
            var predictedBytes = unit.LastBytes > 0 ? unit.LastBytes : stub.LastBytes > 0 ? stub.LastBytes : Math.Max(unit.Bytes, IndexStub.Bytes);
            var hasDiskRoom = PredictDiskRoomForChecks is not null
                ? PredictDiskRoomForChecks(scope, kind, unit.Database, unit.Dataset, predictedBytes)
                : Store.PredictsDiskRoom(scope, kind, unit.Database, unit.Dataset, predictedBytes);
            if (!hasDiskRoom) return PartLoadOutcome.Partial;
        }

        // Recorded memory need gate: free room must have grown past NeededBytes (and a need > limit / 2 waits for limit to rise).
        var needed = Math.Max(stub.NeededBytes, unit.NeededBytes);
        if (needed > 0)
        {
            if (needed > Limits.MemoryBytes / 2) return PartLoadOutcome.Partial;
            if (FreeRetryRoomBytes() <= needed) return PartLoadOutcome.Partial;
        }

        // Check BigQuery source availability and 10-minute per-unit cooldown, coalescing concurrent uses of the same unit.
        // The shared read runs under the connection's shutdown token (detached from the first caller's token) so cancelling
        // one hover never aborts coalesced waiters or burns the 10-minute cooldown.
        IBigQueryIndexSource? bqSource = null;
        Task<PartLoadOutcome>? sharedTask = null;
        TaskCompletionSource<PartLoadOutcome>? tcs = null;
        CancellationToken readToken = default;
        var nowTicks = UtcNow().Ticks;
        lock (state.Gate)
        {
            if (state.Closed) return PartLoadOutcome.NotFound;
            if (state.SingleUnitReadsInFlight.TryGetValue(unit.Key, out sharedTask))
            {
                // Coalesce onto the active single-unit read.
            }
            else
            {
                if (kind == IndexUnitKind.Dataset && SingleUnitReaderForChecks is null)
                {
                    bqSource = state.BigQuerySource;
                    if (bqSource is null) return PartLoadOutcome.Partial;
                }
                if (state.DeletedColdReadAt.TryGetValue(unit.Key, out var lastTicks) && nowTicks - lastTicks < DeletedColdReadCooldown.Ticks)
                    return PartLoadOutcome.Partial;
                state.DeletedColdReadAt[unit.Key] = nowTicks;
                state.SingleUnitShutdown ??= new CancellationTokenSource();
                readToken = state.SingleUnitShutdown.Token;
                tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
                sharedTask = tcs.Task;
                state.SingleUnitReadsInFlight[unit.Key] = sharedTask;
            }
        }

        if (tcs is not null)
        {
            _ = RunSingleUnitReadAsync(connectionId, state, unit, kind, bqSource, memoryOnly, memoryOnlyCause, tcs, readToken);
        }
        return await sharedTask!.WaitAsync(token).ConfigureAwait(false);
    }

    private async Task RunSingleUnitReadAsync(string connectionId, State state, DatabaseIndex unit, IndexUnitKind kind,
        IBigQueryIndexSource? bqSource, bool memoryOnly, IndexLeftOutCause memoryOnlyCause,
        TaskCompletionSource<PartLoadOutcome> tcs, CancellationToken readToken)
    {
        var outcome = PartLoadOutcome.Partial;
        try
        {
            bool ok;
            if (SingleUnitReaderForChecks is not null)
            {
                ok = await SingleUnitReaderForChecks(connectionId, unit.Database, unit.Dataset, memoryOnly, readToken).ConfigureAwait(false);
                if (ok && memoryOnly)
                {
                    var refreshed = state.Index.Get(unit.Key);
                    if (refreshed is not null)
                    {
                        refreshed.SaveWhenHeld = false;
                        refreshed.MarkDiskGone(memoryOnlyCause);
                    }
                }
            }
            else if (kind == IndexUnitKind.Dataset)
            {
                ok = await ReadSingleBigQueryUnitAsync(connectionId, state, bqSource!, unit.Database, unit.Dataset!, memoryOnly, memoryOnlyCause, readToken).ConfigureAwait(false);
            }
            else
            {
                ok = await ReadSingleSqlUnitAsync(connectionId, state, unit.Database, memoryOnly, memoryOnlyCause, readToken).ConfigureAwait(false);
            }
            outcome = ok ? PartLoadOutcome.Reloaded : PartLoadOutcome.Partial;
            if (ok && state.Index.Get(unit.Key) is { } reloaded)
            {
                PartAttached?.Invoke(connectionId, reloaded, reloaded.HotTiers);
                NotifyAttached(connectionId, reloaded);
            }
        }
        catch
        {
            outcome = PartLoadOutcome.Partial;
        }
        finally
        {
            lock (state.Gate) state.SingleUnitReadsInFlight.Remove(unit.Key);
            tcs.TrySetResult(outcome);
        }
    }

    /// <summary>Dedicated single-unit whole reader for BigQuery deleted-cold-part recovery: never cancels an active full build,
    /// never short-circuits on an unchanged listing digest, sets <c>SaveWhenHeld</c>/<c>ForceSave</c>/cause before <c>Put</c>,
    /// and respects K19 floor folding.</summary>
    private async Task<bool> ReadSingleBigQueryUnitAsync(string connectionId, State state, IBigQueryIndexSource source,
        string project, string dataset, bool memoryOnly, IndexLeftOutCause memoryOnlyCause, CancellationToken token)
    {
        bool defs, discovered;
        long seenMark;
        lock (state.Gate)
        {
            if (state.Closed) return false;
            defs = state.Definitions;
            discovered = state.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
            seenMark = state.Stale.GetValueOrDefault((project, dataset));
        }
        var key = project + "\u0001" + dataset;
        var storeSeen = Store.StaleSeq;
        var old = state.Index.GetAndPin(key);
        try
        {
            for (var attempt = 0; attempt < 2; attempt++)
            {
                var readAlone = attempt > 0;
                using var lease = readAlone
                    ? await coordinator.EnterReadAloneAsync(old?.Bytes ?? 0, token).ConfigureAwait(false)
                    : await coordinator.EnterNormalAsync(old?.Bytes ?? 0, token).ConfigureAwait(false);
                using var readStop = CancellationTokenSource.CreateLinkedTokenSource(token, lease.OutgrownToken);
                var readToken = readStop.Token;
                try
                {
                    BigQueryListing listing;
                    try { listing = await source.ObjectsAsync(connectionId, project, dataset, readToken).ConfigureAwait(false); }
                    catch (Exception error) when (readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                    {
                        throw new OperationCanceledException(readToken);
                    }
                    var entries = BigQueryEntries.FromListing(listing);
                    var detailIndexes = new List<int>();
                    for (var i = 0; i < entries.Count; i++)
                        if (BigQueryEntries.HasDetails(entries[i])) detailIndexes.Add(i);

                    var failures = 0;
                    long firstBatchFetch = 0;
                    if (detailIndexes.Count > 0)
                    {
                        const int FetchBatchSize = 64;
                        using var slots = new SemaphoreSlim(BigQueryIndexLimits.Details);
                        for (var batchStart = 0; batchStart < detailIndexes.Count; batchStart += FetchBatchSize)
                        {
                            var batchEnd = Math.Min(batchStart + FetchBatchSize, detailIndexes.Count);
                            var batchFetch = Store.NextFetchNumber();
                            if (firstBatchFetch == 0) firstBatchFetch = batchFetch;
                            var taken = batchStart - 1;
                            var workers = Enumerable.Range(0, Math.Min(BigQueryIndexLimits.Details, batchEnd - batchStart)).Select(_ => Task.Run(async () =>
                            {
                                for (var next = Interlocked.Increment(ref taken); next < batchEnd; next = Interlocked.Increment(ref taken))
                                {
                                    var at = detailIndexes[next];
                                    var item = entries[at];
                                    await slots.WaitAsync(readToken).ConfigureAwait(false);
                                    try
                                    {
                                        var detail = item.Kind == "bqRoutine"
                                            ? BigQueryEntries.FromRoutine(await source.RoutineAsync(connectionId, project, dataset, item.Name, readToken).ConfigureAwait(false))
                                            : BigQueryEntries.FromTable(await source.TableAsync(connectionId, project, dataset, item.Name, readToken).ConfigureAwait(false));
                                        entries[at] = item with { Detail = detail with { DetailFetch = batchFetch, Unconfirmed = false, PutBack = false }, Unconfirmed = false, PutBack = false };
                                    }
                                    catch (Exception error) when (!readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        var mapped = source.Map(error, project, item.Kind == "bqRoutine" ? "bigquery.routines.get" : "bigquery.tables.get", readToken);
                                        if (mapped is RequestException { Code: "NOT_FOUND" }) entries[at] = item with { Detail = null };
                                        else
                                        {
                                            entries[at] = item with { Detail = null, Unconfirmed = true };
                                            Interlocked.Increment(ref failures);
                                        }
                                    }
                                    catch (Exception error) when (readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        throw new OperationCanceledException(readToken);
                                    }
                                    finally { slots.Release(); }
                                }
                            }, readToken)).ToArray();
                            await Task.WhenAll(workers).ConfigureAwait(false);
                        }
                    }
                    else
                    {
                        firstBatchFetch = Store.NextFetchNumber();
                    }

                    token.ThrowIfCancellationRequested();
                    var holdsDetails = old is { Detailed: true };
                    var namesFloor = BigQueryNamesFloor;
                    var detailsFloor = BigQueryDetailsFloor(discovered, holdsDetails);
                    var newDetailsFloor = BigQueryDetailsFloor(discovered, holds: false);
                    var heldDetailKeys = holdsDetails && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(old) : null;
                    var reader = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, lease, newDetailsFloor, heldDetailKeys);
                    var built = reader.Read(project, dataset, entries, children: true, definitions: defs);
                    var failedNeed = reader.NeededBytes;
                    var childrenLeftOut = false;
                    if (built is null)
                    {
                        reader = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, lease, newDetailsFloor, heldDetailKeys);
                        built = reader.Read(project, dataset, entries, children: false, definitions: defs);
                        childrenLeftOut = built is not null;
                        if (built is null) failedNeed = reader.NeededBytes;
                    }
                    if (built is null)
                    {
                        if (failedNeed > 0) RecordNeed(state, key, failedNeed);
                        return false;
                    }
                    if (childrenLeftOut && failedNeed > 0)
                        built.NeededBytes = Math.Max(built.NeededBytes, failedNeed);
                    built.QueueBytes = Math.Max(built.Bytes, lease.ChargedBytes + built.Credited);
                    built.Sync = new BigQuerySync(listing.Cut, 0, Volatile.Read(ref failures), 0, BigQueryEntries.ListingDigest(entries, listing.Cut)).ToBytes();
                    built.StaleSeen = storeSeen;
                    built.ForceSave = false;
                    built.BuiltByNumber = firstBatchFetch;
                    built.AppliedNumber = MaxDetailFetch(built.Facts);
                    built.ClearsDroppedAt = !listing.Cut;
                    built.FreshWholeRead = !childrenLeftOut && Volatile.Read(ref failures) == 0 && !listing.Cut && built.LeftOut == 0;
                    Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                    Store.RaiseCopyApplied(built, built.AppliedNumber);
                    built.RefreshStub();
                    if (old is not null) built.BuiltOn = old.VersionCell;

                    bool placed;
                    lock (state.Gate)
                    {
                        if (state.Closed) placed = false;
                        else
                        {
                            if (memoryOnly)
                            {
                                built.SaveWhenHeld = false;
                                built.MarkDiskGone(memoryOnlyCause);
                            }
                            else
                            {
                                built.SaveWhenHeld = !MarkedAfterReadLocked(state, project, dataset, seenMark, storeSeen);
                            }
                            if (lease.ReadAlone) built.ReadAloneRelease = lease.HandOffReadAlone();
                            state.Index.Put(built);
                            state.HydratedOnlyDatasets.Remove((project, dataset));
                            state.ExternalHydratedProjects.Remove(project);
                            CheckedLocked(state, built.Key);
                            if (!childrenLeftOut) state.DetailsAt[built.Key] = Utc(built.ReadAt).Ticks;
                            if (built.NeededBytes > 0) state.RecordedNeed[built.Key] = built.NeededBytes;
                            else state.RecordedNeed.Remove(built.Key);
                            if (state.Saved.Remove(key, out var replaced))
                            {
                                state.SavedOrder.Remove((replaced.Ticks, key));
                                SavedAtLocked(state);
                            }
                            placed = true;
                        }
                    }
                    if (!placed)
                    {
                        state.Index.Abandon(built);
                        return false;
                    }
                    Changed();
                    return built.FullyHot;
                }
                catch (OperationCanceledException) when (lease.Outgrown && !token.IsCancellationRequested && attempt == 0)
                {
                    continue;
                }
                catch (BuildOutgrownException) when (attempt == 0)
                {
                    continue;
                }
            }
            return false;
        }
        finally
        {
            state.Index.Unpin(old);
        }
    }

    /// <summary>Dedicated single-unit whole reader for SQL Server deleted-cold-part recovery: reads the database whole through
    /// <see cref="ReadAsync"/> without cancelling <c>state.Build</c> or short-circuiting on an unchanged <c>SqlSync</c>, setting
    /// <c>SaveWhenHeld</c>/<c>ForceSave</c>/cause before <c>Put</c>.</summary>
    private async Task<bool> ReadSingleSqlUnitAsync(string connectionId, State state, string database, bool memoryOnly,
        IndexLeftOutCause memoryOnlyCause, CancellationToken token)
    {
        bool defs;
        lock (state.Gate)
        {
            if (state.Closed) return false;
            defs = state.Definitions;
        }
        var profile = host.Profile(connectionId);
        var perDatabase = profile.Explorer(ExplorerCatalog.Current).Cloud;
        var render = IndexRender(profile);
        var cause = memoryOnly ? memoryOnlyCause : IndexLeftOutCause.None;
        ObjectIndexSkip? skip;
        try
        {
            skip = await ReadAsync(connectionId, state, database, render, defs, perDatabase, token,
                readAlone: false, forceSave: false, saveWhenHeld: !memoryOnly, memoryOnlyCause: cause, skipReload: true).ConfigureAwait(false);
        }
        catch (BuildOutgrownException)
        {
            skip = await ReadAsync(connectionId, state, database, render, defs, perDatabase, token,
                readAlone: true, forceSave: false, saveWhenHeld: !memoryOnly, memoryOnlyCause: cause, skipReload: true).ConfigureAwait(false);
        }
        if (skip is not null && skip.Code != ChildrenLeftOut) return false;
        var held = state.Index.Get(database);
        if (held is null || !held.FullyHot) return false;
        lock (state.Gate)
            if (!state.Closed) CheckedLocked(state, database);
        Changed();
        return true;
    }

    private void NotifyAttached(string connectionId, DatabaseIndex unit)
    {
        if (unit.Dataset is { } dataset)
        {
            IndexChanges?.Attached(connectionId, null, [(unit.Database, dataset)]);
            AttachedEventForNotifier?.Invoke(connectionId, null, [(unit.Database, dataset)]);
        }
        else
        {
            IndexChanges?.Attached(connectionId, [unit.Database], null);
            AttachedEventForNotifier?.Invoke(connectionId, [unit.Database], null);
        }
    }

    /// <summary>Optional test hook called alongside <c>IndexChanges?.Attached</c> when a tier attaches.</summary>
    internal Action<string, IEnumerable<string>?, IEnumerable<(string Project, string Dataset)>?>? AttachedEventForNotifier { get; set; }
}
