using System.Runtime.CompilerServices;

namespace Varia.Backend.Search;

/// <summary>Why the store's epoch bumped (Generations, Checked again at the commit).</summary>
internal enum IndexEpochCause : byte
{
    None = 0,
    Configure = 1,
    Clear = 2,
    Damage = 3
}

/// <summary>Outcome of saving a unit while holding its write turn (<see cref="IndexStore.SaveUnderTurnAsync"/>).</summary>
internal enum ApplySaveOutcome : byte
{
    Committed = 0,
    RefusedDisk = 1,
    Marked = 2,
    VersionMoved = 3,
    FencedByDamage = 4,
    FencedByClear = 5,
    Skipped = 6
}

/// <summary>Holds a unit's exclusive write turn across async <c>Apply</c> or merge work without blocking the writer thread.</summary>
internal sealed class UnitWriteTurn : IDisposable
{
    private readonly IndexStore store;
    private readonly IndexStore.UnitCoord coord;
    private int disposed;

    internal UnitWriteTurn(IndexStore store, IndexStore.UnitCoord coord)
    {
        this.store = store;
        this.coord = coord;
    }

    internal IndexStore.UnitCoord Coord => coord;

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        store.ReleaseUnitTurn(coord);
    }
}

/// <summary>Off-gate notice when any unit save commits (or moves the slot on refusal), used by <c>Apply</c> to drop saved pending
/// details and re-trigger kept hydrate details.</summary>
internal readonly record struct IndexCommitNotice(IndexStoreScope Scope, IndexUnitKind Kind, string Database, string? Dataset,
    long Generation, int Version, long ListingSeq, long Applied, bool Refused, DatabaseIndex? Read);

/// <summary>Off-gate notice when a slower BigQuery read arrived below <c>slot.Applied</c> and must merge off the writer thread.</summary>
internal readonly record struct IndexBelowAppliedNotice(IndexStoreScope Scope, DatabaseIndex Slower, long SlotApplied);

internal sealed partial class IndexStore
{
    internal readonly record struct UnitCoordKey(string ScopeHex, IndexUnitKind Kind, string Database, string? Dataset);

    /// <summary>Logical per-unit coordinator state shared across connections and surviving store-less periods and file replacements.
    /// <see cref="Lock"/> is a leaf lock below <c>IndexStore.gate</c>.</summary>
    internal sealed class UnitCoord(UnitCoordKey key)
    {
        public UnitCoordKey Key { get; } = key;
        public readonly object Lock = new();
        public readonly SemaphoreSlim Turn = new(1, 1);
        public long Listing, Applied, LastMark, DroppedAt;
        public int Version;
        public bool ExternalTurnHeld;
        public bool DroppedAtStoreless;
        public bool HasDiskCopy;
        public readonly List<WeakReference<DatabaseIndex>> Copies = [];
    }

    private sealed record DroppedAtWork(long Epoch, string Name, byte[] UnitId, long DroppedAt) : Work(Epoch);

    private readonly Dictionary<UnitCoordKey, UnitCoord> unitCoords = [];
    private readonly Dictionary<UnitCoordKey, List<SaveWork>> deferredTurnSaves = [];
    private IndexEpochCause lastEpochCause;

    /// <summary>The cause of the most recent epoch bump (Damage vs Clear/Configure).</summary>
    internal IndexEpochCause LastEpochCause { get { lock (gate) return lastEpochCause; } }

    /// <summary>Off-gate notice delivered whenever a save commits or moves the slot on disk refusal.</summary>
    internal Action<IndexCommitNotice>? UnitCommitted { get; set; }

    /// <summary>Callback invoked off the writer lock when a BigQuery save's snapshot is behind <c>slot.Applied</c> (a slower read
    /// below <c>applied</c>) so it merges the current version's newer details before saving.</summary>
    /// <summary>Off-gate callback invoked when a slower BigQuery save arrives below <c>slot.Applied</c>, so merging newer
    /// details runs asynchronously off the store writer thread with proper admission reservation and held-copy adoption.</summary>
    internal Action<IndexBelowAppliedNotice>? DeferMergeBelowApplied { get; set; }

    /// <summary>Takes the next per-object detail fetch number from the backend's single counter (0 for objects only listed).</summary>
    public long NextFetchNumber() => Db.Counter.Next();

    /// <summary>Sets a copy's <c>BuiltBy</c> number on its interlocked metadata handle.</summary>
    internal void SetCopyBuiltBy(DatabaseIndex read, long builtBy) => Interlocked.Exchange(ref MetaOf(read).BuiltBy, Math.Max(0, builtBy));
    internal long CopyBuiltBy(DatabaseIndex read) => copyMeta.TryGetValue(read, out var meta) ? Interlocked.Read(ref meta.BuiltBy) : read.BuiltByNumber;

    /// <summary>Sets or raises a copy's <c>Applied</c> number on its interlocked metadata handle.</summary>
    internal void RaiseCopyApplied(DatabaseIndex read, long applied)
    {
        if (applied <= 0) return;
        var meta = MetaOf(read);
        long cur;
        while (applied > (cur = Interlocked.Read(ref meta.Applied)))
            if (Interlocked.CompareExchange(ref meta.Applied, applied, cur) == cur) break;
        if (applied > read.AppliedNumber) read.AppliedNumber = applied;
    }

    internal long CopyApplied(DatabaseIndex read) =>
        Math.Max(read.AppliedNumber, copyMeta.TryGetValue(read, out var meta) ? Interlocked.Read(ref meta.Applied) : 0);

    /// <summary>Atomically raises a copy's own <c>droppedAt</c> (never lowering it).</summary>
    internal void RaiseCopyDroppedAt(DatabaseIndex read, long droppedAt)
    {
        if (droppedAt <= 0) return;
        var meta = MetaOf(read);
        long cur;
        while (droppedAt > (cur = Interlocked.Read(ref meta.DroppedAt)))
            if (Interlocked.CompareExchange(ref meta.DroppedAt, droppedAt, cur) == cur) break;
    }

    /// <summary>Clears a copy's own <c>droppedAt</c> only if <paramref name="clearingPassBuiltBy"/> is strictly above it.</summary>
    internal void ClearCopyDroppedAtIfBelow(DatabaseIndex read, long clearingPassBuiltBy)
    {
        if (clearingPassBuiltBy <= 0 || !copyMeta.TryGetValue(read, out var meta)) return;
        while (true)
        {
            var cur = Interlocked.Read(ref meta.DroppedAt);
            if (cur == 0 || clearingPassBuiltBy <= cur) return;
            if (Interlocked.CompareExchange(ref meta.DroppedAt, 0, cur) == cur) return;
        }
    }

    private static UnitCoordKey CoordKeyOf(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset) =>
        new(scope?.SeedHex ?? "", kind, database, dataset);

    private UnitCoord GetOrAddCoord(UnitCoordKey key)
    {
        lock (gate)
        {
            if (!unitCoords.TryGetValue(key, out var coord))
                unitCoords[key] = coord = new UnitCoord(key);
            return coord;
        }
    }

    private UnitCoord? TryGetCoord(UnitCoordKey key)
    {
        lock (gate) return unitCoords.GetValueOrDefault(key);
    }

    /// <summary>Registers a held copy in its unit coordinator handle list (pruning dead references opportunistically).</summary>
    internal void RegisterCopy(IndexStoreScope? scope, IndexUnitKind kind, DatabaseIndex copy)
    {
        if (copy.BuiltByNumber > 0) SetCopyBuiltBy(copy, copy.BuiltByNumber);
        if (copy.AppliedNumber > 0) RaiseCopyApplied(copy, copy.AppliedNumber);
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, copy.Database, copy.Dataset));
        lock (coord.Lock)
        {
            var found = false;
            for (var i = coord.Copies.Count - 1; i >= 0; i--)
            {
                if (!coord.Copies[i].TryGetTarget(out var target)) { coord.Copies.RemoveAt(i); continue; }
                if (ReferenceEquals(target, copy)) found = true;
            }
            if (!found) coord.Copies.Add(new WeakReference<DatabaseIndex>(copy));
        }
    }

    /// <summary>Returns the unit slot's current <c>droppedAt</c> (combining logical coordinator and store slot if open).</summary>
    internal long GetSlotDroppedAt(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset)
    {
        long dropped = 0;
        if (TryGetCoord(CoordKeyOf(scope, kind, database, dataset)) is { } coord)
            lock (coord.Lock) dropped = coord.DroppedAt;
        if (scope is not null)
        {
            lock (gate)
            {
                if (open is { Saves: true } at)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    if (slots.TryGetValue(NameOf(unitId), out var slot) && slot.Row)
                        dropped = Math.Max(dropped, slot.DroppedAt);
                }
            }
        }
        return dropped;
    }

    /// <summary>Returns the effective <c>droppedAt</c> for a held copy: max of its unit slot's and its own.</summary>
    internal long GetEffectiveDroppedAt(IndexStoreScope? scope, IndexUnitKind kind, DatabaseIndex copy) =>
        Math.Max(GetSlotDroppedAt(scope, kind, copy.Database, copy.Dataset), CopyDroppedAt(copy));

    internal long GetSlotApplied(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset)
    {
        long applied = 0;
        if (TryGetCoord(CoordKeyOf(scope, kind, database, dataset)) is { } coord)
            lock (coord.Lock) applied = coord.Applied;
        if (scope is not null)
        {
            lock (gate)
            {
                if (open is { Saves: true } at)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    if (slots.TryGetValue(NameOf(unitId), out var slot))
                        applied = Math.Max(applied, slot.Applied);
                }
            }
        }
        return applied;
    }

    internal long GetSlotListing(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset)
    {
        long listing = 0;
        if (TryGetCoord(CoordKeyOf(scope, kind, database, dataset)) is { } coord)
            lock (coord.Lock) listing = coord.Listing;
        if (scope is not null)
        {
            lock (gate)
            {
                if (open is { Saves: true } at)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    if (slots.TryGetValue(NameOf(unitId), out var slot))
                        listing = Math.Max(listing, slot.Listing);
                }
            }
        }
        return listing;
    }

    internal long GetSlotLastMark(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset)
    {
        long mark = 0;
        if (TryGetCoord(CoordKeyOf(scope, kind, database, dataset)) is { } coord)
            lock (coord.Lock) mark = coord.LastMark;
        if (scope is not null)
        {
            lock (gate)
            {
                if (open is { Saves: true } at)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    if (slots.TryGetValue(NameOf(unitId), out var slot))
                        mark = Math.Max(mark, slot.LastMark);
                }
                if (kind == IndexUnitKind.Dataset && dataset is not null && staleMarks.TryGetValue(StaleKey(scope, database, dataset), out var sm))
                    mark = Math.Max(mark, sm);
            }
        }
        return mark;
    }

    internal int GetSlotVersion(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset)
    {
        var version = 0;
        if (TryGetCoord(CoordKeyOf(scope, kind, database, dataset)) is { } coord)
            lock (coord.Lock) version = coord.Version;
        if (scope is not null)
        {
            lock (gate)
            {
                if (open is { Saves: true } at)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    if (slots.TryGetValue(NameOf(unitId), out var slot))
                        version = Math.Max(version, slot.Version);
                }
            }
        }
        return version;
    }

    /// <summary>Raises the unit slot's <c>droppedAt</c> to <paramref name="detailFetch"/> (never lowering it), and queues a small
    /// <see cref="DroppedAtWork"/> writer item to persist it in SQLite when the store is saving.</summary>
    internal void RaiseDroppedAt(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset, long detailFetch)
    {
        if (detailFetch <= 0) return;
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, database, dataset));
        long updated;
        lock (coord.Lock)
        {
            if (detailFetch <= coord.DroppedAt) return;
            coord.DroppedAt = detailFetch;
            if (!Db.Counter.HasAdoptedStore) coord.DroppedAtStoreless = true;
            updated = coord.DroppedAt;
        }
        if (scope is null) return;
        lock (gate)
        {
            if (disposed || open is not { Saves: true } at || epochDb is null) return;
            var (_, unitId) = Ids(at, scope, kind, database, dataset);
            var name = NameOf(unitId);
            var slot = SlotLocked(name);
            if (updated > slot.DroppedAt)
            {
                slot.DroppedAt = updated;
                Control(new DroppedAtWork(at.Epoch, name, unitId, updated));
            }
        }
    }

    /// <summary>Raises <c>applied</c> on the unit slot (and optionally on <paramref name="copy"/>) for an in-memory merge without
    /// moving <c>Version</c> (Generations: A save moves the slot only when it ends).</summary>
    internal void RaiseAppliedInMemory(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset, long detailFetch, DatabaseIndex? copy = null)
    {
        if (detailFetch <= 0) return;
        if (copy is not null) RaiseCopyApplied(copy, detailFetch);
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, database, dataset));
        lock (coord.Lock)
            if (detailFetch > coord.Applied) coord.Applied = detailFetch;
        if (scope is null) return;
        lock (gate)
        {
            if (disposed || open is not { Saves: true } at) return;
            var (_, unitId) = Ids(at, scope, kind, database, dataset);
            var slot = SlotLocked(NameOf(unitId));
            if (detailFetch > slot.Applied) slot.Applied = detailFetch;
        }
    }

    /// <summary>
    /// Clears the unit slot's <c>droppedAt</c> when a full pass (pass 2 or 4 h pass, <see cref="DatabaseIndex.ClearsDroppedAt"/>)
    /// whose <see cref="DatabaseIndex.BuiltByNumber"/> is strictly above <c>droppedAt</c> commits, refuses as the current version,
    /// or is put with no store (docs/search-index.md, Dropped details). Just before clearing, raises the own <c>droppedAt</c>
    /// of every other held copy not built by a pass numbered above it so the value never bounces between connections.
    /// Returns the <c>droppedAt</c> value to write into the slot/row (0 unless the clearing copy's own <c>droppedAt</c> is at or
    /// above its <c>BuiltByNumber</c>).
    /// </summary>
    internal long ClearDroppedAtOnPass(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset, DatabaseIndex clearingCopy, bool persistIfOpen = false)
    {
        var builtBy = Math.Max(clearingCopy.BuiltByNumber, CopyBuiltBy(clearingCopy));
        var copyDropped = CopyDroppedAt(clearingCopy);
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, database, dataset));
        long writeDropped;
        var clearedSlot = false;
        lock (coord.Lock)
        {
            var slotDropped = coord.DroppedAt;
            if (clearingCopy.ClearsDroppedAt && builtBy > 0 && (slotDropped == 0 || builtBy > slotDropped))
            {
                if (slotDropped > 0)
                {
                    for (var i = coord.Copies.Count - 1; i >= 0; i--)
                    {
                        if (!coord.Copies[i].TryGetTarget(out var other)) { coord.Copies.RemoveAt(i); continue; }
                        if (ReferenceEquals(other, clearingCopy)) continue;
                        var otherBuiltBy = Math.Max(other.BuiltByNumber, CopyBuiltBy(other));
                        if (otherBuiltBy <= slotDropped) RaiseCopyDroppedAt(other, slotDropped);
                    }
                    clearedSlot = true;
                }
                if (copyDropped > 0 && builtBy > copyDropped)
                {
                    ClearCopyDroppedAtIfBelow(clearingCopy, builtBy);
                    copyDropped = 0;
                }
                writeDropped = copyDropped >= builtBy ? copyDropped : 0L;
                coord.DroppedAt = writeDropped;
                coord.DroppedAtStoreless = false;
            }
            else
            {
                writeDropped = Math.Max(slotDropped, copyDropped);
                if (writeDropped > coord.DroppedAt) coord.DroppedAt = writeDropped;
            }
        }
        if (persistIfOpen && clearedSlot && scope is not null)
        {
            lock (gate)
            {
                if (!disposed && open is { Saves: true } at && epochDb is not null)
                {
                    var (_, unitId) = Ids(at, scope, kind, database, dataset);
                    var name = NameOf(unitId);
                    var slot = SlotLocked(name);
                    slot.DroppedAt = writeDropped;
                    Control(new DroppedAtWork(at.Epoch, name, unitId, writeDropped));
                }
            }
        }
        return writeDropped;
    }

    /// <summary>When a store opens, normalizes any store-less <c>droppedAt</c> to 1 (never 0) so it stays set until a pass begun
    /// after configure clears it (Storage, The unit coordinator).</summary>
    private void NormalizeStorelessCoordsLocked()
    {
        foreach (var coord in unitCoords.Values)
        {
            lock (coord.Lock)
            {
                if (coord.DroppedAtStoreless && coord.DroppedAt > 0)
                {
                    coord.DroppedAt = 1;
                    coord.DroppedAtStoreless = false;
                }
            }
        }
    }

    /// <summary>Acquires the unit's exclusive write turn asynchronously (holding no index gate or lease).</summary>
    internal async Task<UnitWriteTurn> AcquireUnitTurnAsync(IndexStoreScope? scope, IndexUnitKind kind, string database, string? dataset, CancellationToken token)
    {
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, database, dataset));
        await coord.Turn.WaitAsync(token).ConfigureAwait(false);
        lock (gate) coord.ExternalTurnHeld = true;
        return new UnitWriteTurn(this, coord);
    }

    internal void ReleaseUnitTurn(UnitCoord coord)
    {
        List<SaveTracker>? toComplete = null;
        lock (gate)
        {
            coord.ExternalTurnHeld = false;
            if (deferredTurnSaves.Remove(coord.Key, out var queued) && queued.Count > 0)
            {
                var fence = lastEpochCause == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear;
                var active = !disposed && open is { Saves: true } ? open : null;
                foreach (var work in queued)
                {
                    if (active is not null && work.Epoch == active.Epoch)
                    {
                        if (QueueLocked(active, work.Name, work) is { } replaced)
                            (toComplete ??= []).Add(replaced);
                    }
                    else
                    {
                        work.Outcome?.TrySetResult(fence);
                        if (work.Tracker is { } tracker) (toComplete ??= []).Add(tracker);
                    }
                }
            }
        }
        coord.Turn.Release();
        CompleteTrackers(toComplete);
    }

    /// <summary>Records a store-less BigQuery dataset <c>Put</c> on the logical coordinator (advancing <c>Listing</c>,
    /// <c>Applied</c>, and <c>Version</c>) and dispatches an off-gate commit notice so pending overlay/cut-unit rules run
    /// even when saving is off.</summary>
    internal void NotifyStorelessPut(IndexStoreScope scope, IndexUnitKind kind, DatabaseIndex read)
    {
        if (kind != IndexUnitKind.Dataset || read.Dataset is null || read.PendingPass2) return;
        var listingSeq = read.StaleSeen != long.MaxValue ? read.StaleSeen : Db.Counter.Next();
        var applied = Math.Max(listingSeq, Math.Max(read.AppliedNumber, CopyApplied(read)));
        var coord = GetOrAddCoord(CoordKeyOf(scope, kind, read.Database, read.Dataset));
        int version;
        long nextListing, nextApplied;
        lock (coord.Lock)
        {
            coord.Version++;
            coord.Listing = Math.Max(coord.Listing, listingSeq);
            coord.Applied = Math.Max(coord.Applied, applied);
            version = coord.Version;
            nextListing = coord.Listing;
            nextApplied = coord.Applied;
        }
        if (read.ClearsDroppedAt && read.BuiltByNumber > 0)
            ClearDroppedAtOnPass(scope, kind, read.Database, read.Dataset, read);
        if (UnitCommitted is not null)
            EnqueueNotice(new IndexCommitNotice(scope, kind, read.Database, read.Dataset, Generation: 0, version, nextListing, nextApplied, Refused: false, read));
    }

    /// <summary>Submits a unit save while holding its <see cref="UnitWriteTurn"/> and awaits its exact coordinator outcome.</summary>
    internal async Task<ApplySaveOutcome> SaveUnderTurnAsync(IndexStoreScope scope, IndexUnitKind kind, DatabaseIndex read, UnitWriteTurn turn, CancellationToken token)
    {
        var tcs = new TaskCompletionSource<ApplySaveOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        SaveTracker? replaced = null;
        lock (gate)
        {
            if (disposed) return ApplySaveOutcome.FencedByClear;
            if (open is not { Saves: true } at || epochDb is null)
                return lastEpochCause == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear;
            if (Stale(scope, read)) return ApplySaveOutcome.Marked;
            var (scopeId, unitId) = Ids(at, scope, kind, read.Database, read.Dataset);
            var name = NameOf(unitId);
            var number = kind == IndexUnitKind.Dataset
                ? (read.StaleSeen == long.MaxValue ? Db.Counter.Next() : read.StaleSeen)
                : read.Number;
            var queueBytes = Math.Max(0, read.QueueBytes > 0 ? read.QueueBytes : read.Bytes);
            if (queueBytes > 0) Interlocked.Add(ref queuedWriteBytes, queueBytes);
            var tracker = new SaveTracker(this, queueBytes, read.TakeReadAloneRelease());
            var work = new SaveWork(at.Epoch, name, kind, read, null, unitId, scopeId, IndexStoreNames.Sync(read.Database, read.Dataset, read.Sync.Span), read.Extra, scope,
                number, read.BuiltOnVersion, Tracker: tracker, ForceSave: read.ForceSave, NotifySaved: true, ExternalTurn: turn, Outcome: tcs);
            replaced = QueueLocked(at, name, work);
        }
        replaced?.Complete();
        return await tcs.Task.WaitAsync(token).ConfigureAwait(false);
    }

    /// <summary>Writes <c>units.dropped_at</c> for a unit whose <c>droppedAt</c> rose or cleared (small writer item).</summary>
    private void WriteDroppedAt(Open at, IndexDb db, DroppedAtWork work)
    {
        try
        {
            db.WriteAsync(IndexDbWork.Mark, writer =>
            {
                Fence(at);
                return writer.Transaction(() =>
                {
                    using var command = writer.Command(IndexDbSql.DroppedAt);
                    command.Parameters.AddWithValue("@id", work.UnitId);
                    command.Parameters.AddWithValue("@droppedAt", work.DroppedAt);
                    command.ExecuteNonQuery();
                    writer.Wrote(64);
                    return 0;
                });
            }).GetAwaiter().GetResult();
        }
        catch (Exception error) when (Abandoned(error) || error is IndexDbException || IsIo(error)) { }
    }

    /// <summary>Zeros out pre-configure store-less <c>DetailFetch</c> numbers on a copy of BigQuery fact slots before encoding to disk
    /// (Work that needs a cold part: Without a store).</summary>
    internal BigQueryFacts? SanitizeFactsForSave(BigQueryFacts? facts, ObjectTable table)
    {
        if (facts is null || !Db.Counter.HasAdoptedStore) return facts;
        var ceiling = Db.Counter.PreStoreCeiling;
        if (ceiling <= 0) return facts;
        var slotsSpan = facts.Slots;
        var needsCopy = false;
        for (var i = 0; i < slotsSpan.Length; i++)
            if (slotsSpan[i].DetailFetch > 0 && slotsSpan[i].DetailFetch <= ceiling) { needsCopy = true; break; }
        if (!needsCopy) return facts;
        var copy = slotsSpan.ToArray();
        for (var i = 0; i < copy.Length; i++)
            if (copy[i].DetailFetch > 0 && copy[i].DetailFetch <= ceiling) copy[i].DetailFetch = 0;
        var descs = new Dictionary<int, string>(facts.Descriptions);
        var shards = new Dictionary<int, BigQueryShardsDto>(facts.ShardGroups);
        return new BigQueryFacts(table, copy, descs, shards, new(facts.Metadata));
    }
}
