using System.Diagnostics;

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
/// single-unit read coordinator (docs/index-tiering-plan.md, Evicting and loading parts, Storage -> Generations / Use and the sweep).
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

    /// <summary>Captures a BigQuery connection's <see cref="IBigQueryIndexSource"/> for single-unit deleted-cold-part reads.</summary>
    internal void CaptureBigQuerySource(string connectionId, IBigQueryIndexSource source)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate)
            if (!state.Closed) state.BigQuerySource = source;
    }

    /// <summary>Clears a connection's captured BigQuery source and single-unit tracking (on disconnect).</summary>
    private static void ClearPartReadStateLocked(State state)
    {
        state.BigQuerySource = null;
        state.DeletedColdReadAt.Clear();
        state.SingleUnitReadsInFlight.Clear();
    }

    /// <summary>
    /// Computes the free room admission can make by evicting, for memory-retry gates (docs/index-tiering-plan.md, Work that needs
    /// a cold part): <c>min(limit / 2, limit - reserve - scratch - pendingDetailsHoldBack - stubs - forced - unevictable -
    /// buildsInFlight - queuedWrites)</c>. A recorded need above <c>limit / 2</c> waits for the limit to rise.
    /// </summary>
    internal long FreeRetryRoomBytes()
    {
        var shares = Limits.Shares;
        var forced = resources.ForcedBytes;
        long stubs = 0, unevictable = 0;
        var evictOn = EvictionEnabled;
        foreach (var entry in ledger.Snapshot())
        {
            var unit = entry.Unit;
            stubs += IndexStub.Bytes;
            if (!evictOn || unit.PendingPass2 || unit.Pins > 0 || (unit.DiskCopy == IndexDiskCopy.None && !unit.HydratedOnly))
            {
                unevictable += Math.Max(0, unit.Bytes + unit.LookupBytes - IndexStub.Bytes);
                continue;
            }
            var charges = unit.TierCharges;
            if (unit.IsHot(IndexLedgerTier.Names) && unit.Leased(IndexLedgerTier.Names))
                unevictable += Math.Max(0, charges.Names - IndexStub.Bytes);
            if (unit.IsHot(IndexLedgerTier.Children) && unit.Leased(IndexLedgerTier.Children))
                unevictable += Math.Max(0, charges.Children);
            if (unit.IsHot(IndexLedgerTier.Definitions) && unit.Leased(IndexLedgerTier.Definitions))
                unevictable += Math.Max(0, charges.Definitions);
            if (unit.IsHot(IndexLedgerTier.Listing) && unit.Leased(IndexLedgerTier.Listing))
                unevictable += Math.Max(0, charges.Listing);
        }
        return shares.ReadAloneBound(stubs, forced, unevictable, coordinator.ActiveBuildBytes, Store.QueuedWriteBytes);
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
        TimeSpan? reserveTimeout = null, CancellationToken token = default)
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

        // Fast path: all requested tiers are already hot.
        if ((unit.HotTiers & tiers) == tiers)
        {
            ledger.Touch(unit, tiers);
            return PartLoadOutcome.Attached;
        }

        // Listing is loaded directly when requested alone; Names/Children/Definitions go through the charged unit load path.
        var storeGivenUp = StoreGivenUpForChecks?.Invoke() ?? Store.Db.State == IndexDbHostState.Damaged;
        if (diskCopy == IndexDiskCopy.Gone || storeGivenUp || sink is null || !Store.Configured)
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, sink?.Scope, storeGivenUp, token).ConfigureAwait(false);

        var scope = sink.Scope;
        // Check for BigQuery DDL mark before touching disk.
        if (kind == IndexUnitKind.Dataset && Store.MarkedSince(scope, unit))
        {
            HandleMarkedUnit(state, unit);
            return PartLoadOutcome.Marked;
        }

        var epochBefore = Store.CurrentEpoch;
        if (epochBefore <= 0)
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);

        var saved = Store.Find(scope, kind, unit.Database, unit.Dataset);
        // Check if epoch moved while probing (Clear, key reset, mode change, damaged-file replacement).
        if (Store.CurrentEpoch != epochBefore)
            return PartLoadOutcome.Partial;

        if (saved is null)
        {
            // Re-check mark vs hint/missing row.
            if (kind == IndexUnitKind.Dataset && Store.MarkedSince(scope, unit))
            {
                HandleMarkedUnit(state, unit);
                return PartLoadOutcome.Marked;
            }
            if (Store.CurrentEpoch != epochBefore)
                return PartLoadOutcome.Partial;
            // Row is gone or became a hint row (pushed out, expired, damaged): deleted-cold-part rule.
            unit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);
        }

        // Listing-only load: decode listing blocks alone and attach under stamp check.
        if (tiers == IndexLedgerTier.Listing)
            return await LoadListingPartAsync(state, unit, stamp, saved, epochBefore, priority, reserveTimeout, token).ConfigureAwait(false);

        var adoptingNewer = expectedGen >= 0 && saved.Generation != expectedGen;
        var needChildren = ((tiers | unit.HotTiers) & IndexLedgerTier.Children) != 0 || adoptingNewer && (tiers & IndexLedgerTier.Children) != 0;
        var estimate = EstimateLoadBytes(saved, stub, tiers, adoptingNewer);
        var keepFree = priority == IndexAdmissionPriority.Interactive ? 0 : Limits.Shares.HeldBack;

        // Reserve room through the single admission queue BEFORE acquiring any gate or loading blocks (no hold and wait).
        using var reservation = estimate > 0
            ? await admission.ReserveAsync(estimate, keepFree, priority, reserveTimeout ?? TimeSpan.FromSeconds(5), token).ConfigureAwait(false)
            : IndexReservation.Empty;
        if (reservation is null)
        {
            if (adoptingNewer)
            {
                // Plan: "If the swap does not fit, it drops to its stub and is adopted when room frees."
                state.Index.Evict(unit, IndexLedgerTier.Names);
            }
            return PartLoadOutcome.Partial;
        }

        var loaded = Store.Load(saved, state.Index, Limits, pool, credit: null, children: needChildren, discovered: false, childrenFallback: false, token: token, readerPool: readerPool, reservation: reservation);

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
                return PartLoadOutcome.Partial;
            }
            if (loaded.Problem == IndexFileProblem.Corrupt)
            {
                unit.MarkDiskGone(IndexLeftOutCause.Damage);
                unit.Stub.Raise(IndexLeftOutCause.Damage);
                return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);
            }
            // Missing block / I/O: re-check if slot moved to a newer generation or was marked before treating as deleted cold part.
            if (kind == IndexUnitKind.Dataset && Store.MarkedSince(scope, unit))
            {
                HandleMarkedUnit(state, unit);
                return PartLoadOutcome.Marked;
            }
            if (Store.CurrentEpoch != epochBefore) return PartLoadOutcome.Partial;
            var retry = Store.Find(scope, kind, unit.Database, unit.Dataset);
            if (retry is not null && retry.Generation != saved.Generation)
                return await AdoptNewerGenerationAsync(connectionId, state, unit, stamp, retry, tiers, epochBefore, readerPool, token).ConfigureAwait(false);
            unit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            return await TryReadDeletedColdPartAsync(connectionId, state, unit, kind, scope, storeGivenUp, token).ConfigureAwait(false);
        }

        // Load succeeded (SaveWhenHeld is already false from Store.Load).
        read.SaveWhenHeld = false;
        if (adoptingNewer)
            return CompleteAdoption(connectionId, state, unit, stamp, read, tiers);

        if (!state.Index.Attach(unit, stamp, read, tiers))
        {
            state.Index.Abandon(read);
            return PartLoadOutcome.Partial;
        }
        PartAttached?.Invoke(connectionId, unit, tiers);
        NotifyAttached(connectionId, unit);
        return PartLoadOutcome.Attached;
    }

    private async Task<PartLoadOutcome> AdoptNewerGenerationAsync(string connectionId, State state, DatabaseIndex unit, long stamp,
        SavedUnit newer, IndexLedgerTier tiers, long epochBefore, IndexDbPool readerPool, CancellationToken token)
    {
        var needChildren = (tiers & IndexLedgerTier.Children) != 0;
        var loaded = Store.Load(newer, state.Index, Limits, pool, credit: null, children: needChildren, discovered: false, childrenFallback: false, token: token, readerPool: readerPool);
        if (Store.CurrentEpoch != epochBefore)
        {
            if (loaded.Value is { } fenced) state.Index.Abandon(fenced);
            return PartLoadOutcome.Partial;
        }
        if (loaded.Value is not { } read)
        {
            if (loaded.Problem == IndexFileProblem.Budget) state.Index.Evict(unit, IndexLedgerTier.Names);
            return PartLoadOutcome.Partial;
        }
        read.SaveWhenHeld = false;
        return CompleteAdoption(connectionId, state, unit, stamp, read, tiers);
    }

    private PartLoadOutcome CompleteAdoption(string connectionId, State state, DatabaseIndex oldUnit, long expectedStamp, DatabaseIndex adopted, IndexLedgerTier requestedTiers)
    {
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
        return PartLoadOutcome.Adopted;
    }

    private async Task<PartLoadOutcome> LoadListingPartAsync(State state, DatabaseIndex unit, long stamp, SavedUnit saved, long epochBefore,
        IndexAdmissionPriority priority, TimeSpan? reserveTimeout, CancellationToken token)
    {
        var estimate = Math.Max(0, saved.Summary.RawBytes[(int)IndexSection.Listing]);
        var keepFree = priority == IndexAdmissionPriority.Interactive ? 0 : Limits.Shares.HeldBack;
        using var reservation = estimate > 0
            ? await admission.ReserveAsync(estimate, keepFree, priority, reserveTimeout ?? TimeSpan.FromSeconds(5), token).ConfigureAwait(false)
            : IndexReservation.Empty;
        if (reservation is null) return PartLoadOutcome.Partial;

        var loaded = Store.LoadListing(saved, token);
        if (Store.CurrentEpoch != epochBefore) return PartLoadOutcome.Partial;
        if (loaded.Problem == IndexFileProblem.Corrupt)
        {
            unit.MarkDiskGone(IndexLeftOutCause.Damage);
            unit.Stub.Raise(IndexLeftOutCause.Damage);
            return PartLoadOutcome.Partial;
        }
        if (loaded.Value is not { Length: > 0 } bytes) return PartLoadOutcome.Partial;
        if (!reservation.TryConsume(bytes.Length) && !budget.TryTake(bytes.Length, keepFree)) return PartLoadOutcome.Partial;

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
        // Drop cold/lower parts and mark the unit for a whole read at the next check.
        state.Index.Evict(unit, IndexLedgerTier.Children);
        state.Index.Evict(unit, IndexLedgerTier.Definitions);
        state.Index.Evict(unit, IndexLedgerTier.Listing);
        unit.MarkDiskGone(IndexLeftOutCause.None);
        if (unit.Dataset is { } dataset)
            lock (state.Gate)
            {
                state.StaleMarks++;
                state.Stale[(unit.Database, dataset)] = state.StaleMarks;
                state.Due.Remove(unit.Key);
            }
    }

    private static long EstimateLoadBytes(SavedUnit saved, IndexStub stub, IndexLedgerTier tiers, bool adoptingNewer)
    {
        long bytes = 0;
        if (adoptingNewer || (tiers & IndexLedgerTier.Names) != 0)
            bytes += Math.Max(saved.Summary.NamesBytes, IndexStub.Bytes);
        if ((tiers & IndexLedgerTier.Children) != 0)
            bytes += Math.Max(stub.ChildEntries * IndexMemory.RecordBytes, 4096);
        if ((tiers & IndexLedgerTier.Definitions) != 0)
            bytes += Math.Max(saved.FileBytes / 2, 4096);
        return Math.Max(bytes, 4096);
    }

    /// <summary>
    /// Deleted-cold-part rule (docs/index-tiering-plan.md, Use and the sweep; Damage; Larger than disk limit):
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

        if (!memoryOnly)
        {
            if (scope is null || !Store.Configured) return PartLoadOutcome.Partial;
            var predictedBytes = stub.LastBytes > 0 ? stub.LastBytes : Math.Max(unit.Bytes, IndexStub.Bytes);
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
        IBigQueryIndexSource? bqSource = null;
        Task<PartLoadOutcome>? existing = null;
        TaskCompletionSource<PartLoadOutcome>? tcs = null;
        var nowTicks = UtcNow().Ticks;
        lock (state.Gate)
        {
            if (state.Closed) return PartLoadOutcome.NotFound;
            if (state.SingleUnitReadsInFlight.TryGetValue(unit.Key, out existing))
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
                tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
                state.SingleUnitReadsInFlight[unit.Key] = tcs.Task;
            }
        }

        if (existing is not null)
            return await existing.WaitAsync(token).ConfigureAwait(false);

        var outcome = PartLoadOutcome.Partial;
        try
        {
            bool ok;
            if (SingleUnitReaderForChecks is not null)
            {
                ok = await SingleUnitReaderForChecks(connectionId, unit.Database, unit.Dataset, memoryOnly, token).ConfigureAwait(false);
            }
            else if (kind == IndexUnitKind.Dataset)
            {
                ok = await ReadSingleBigQueryUnitAsync(connectionId, state, bqSource!, unit.Database, unit.Dataset!, memoryOnly, token).ConfigureAwait(false);
            }
            else
            {
                ok = await ReadSingleSqlUnitAsync(connectionId, state, unit.Database, memoryOnly, token).ConfigureAwait(false);
            }

            if (ok && memoryOnly)
            {
                // Memory-only reads (flagged too_large or store given up) stay evictable and are never saved.
                var refreshed = state.Index.Get(unit.Key);
                if (refreshed is not null)
                {
                    refreshed.SaveWhenHeld = false;
                    refreshed.MarkDiskGone(flaggedDiskLimit ? IndexLeftOutCause.DiskLimit : IndexLeftOutCause.Damage);
                }
            }
            outcome = ok ? PartLoadOutcome.Reloaded : PartLoadOutcome.Partial;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            outcome = PartLoadOutcome.Partial;
            throw;
        }
        catch
        {
            outcome = PartLoadOutcome.Partial;
        }
        finally
        {
            lock (state.Gate) state.SingleUnitReadsInFlight.Remove(unit.Key);
            tcs!.TrySetResult(outcome);
        }
        return outcome;
    }

    private async Task<bool> ReadSingleBigQueryUnitAsync(string connectionId, State state, IBigQueryIndexSource source,
        string project, string dataset, bool memoryOnly, CancellationToken token)
    {
        bool defs;
        lock (state.Gate) defs = state.Definitions;
        var args = new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString("D"), Definitions: defs,
            Scope: new BigQueryIndexScope(project, dataset));
        await IndexBigQueryAsync(args, source, token).ConfigureAwait(false);
        var held = state.Index.Get(project + "\u0001" + dataset);
        if (held is not null && memoryOnly)
        {
            held.SaveWhenHeld = false;
            held.MarkDiskGone(IndexLeftOutCause.Damage);
        }
        return held is not null && held.FullyHot;
    }

    private async Task<bool> ReadSingleSqlUnitAsync(string connectionId, State state, string database, bool memoryOnly, CancellationToken token)
    {
        bool defs;
        lock (state.Gate) defs = state.Definitions;
        var args = new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString("D"), Definitions: defs, Stale: true, Database: database);
        await IndexAsync(args, token).ConfigureAwait(false);
        var held = state.Index.Get(database);
        if (held is not null && memoryOnly)
        {
            held.SaveWhenHeld = false;
            held.MarkDiskGone(IndexLeftOutCause.Damage);
        }
        return held is not null && held.FullyHot;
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

    /// <summary>Wired to <c>IndexChangedNotifier.Attached</c> once the notifier merges.</summary>
    internal Action<string, IEnumerable<string>?, IEnumerable<(string Project, string Dataset)>?>? AttachedEventForNotifier { get; set; }
}
