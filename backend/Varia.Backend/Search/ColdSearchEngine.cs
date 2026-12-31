using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Data.Sqlite;

namespace Varia.Backend.Search;

/// <summary>
/// Manages live on-disk cold searches for <see cref="ObjectSearchService"/> (docs/search-index.md, Searching cold parts).
/// Live searches exist only for <c>tab:</c> surfaces, are keyed by <c>(connectionId, surface)</c>, capped at 4 per connection
/// (closing oldest), share at most 2 global cold scan slots (each with 8 MiB scratch, granted in arrival order per ~100 ms
/// slice), and end on scan deadline, 10 s idle timer (running only between <c>explorer.search.more</c> calls), explicit
/// <c>explorer.search.close</c>, disconnect, <c>invalidated</c>, or backend disposal.
/// </summary>
internal sealed class ColdSearchManager(Func<string, DatabaseIndex, long, long, long?> markChanged) : IDisposable
{
    internal long? MarkChanged(string connectionId, DatabaseIndex unit, long pinned, long newer) =>
        markChanged(connectionId, unit, pinned, newer);

    private readonly object gate = new();
    private readonly ColdSearchPool pool = new();
    private readonly Dictionary<(string ConnectionId, string Surface), ColdSearchSession> bySurface = new();
    private readonly Dictionary<(string ConnectionId, string SearchId), ColdSearchSession> byId = new();
    private readonly Dictionary<string, LinkedList<ColdSearchSession>> perConnection = new(StringComparer.Ordinal);
    private bool disposed;

    /// <summary>Global 2-slot cold scan pool (for tests and memory reporting).</summary>
    internal ColdSearchPool Pool => pool;

    /// <summary>Active live search count across all connections (for tests).</summary>
    internal int ActiveCount { get { lock (gate) return byId.Count; } }

    /// <summary>Active live search count on <paramref name="connectionId"/> (for tests).</summary>
    internal int ActiveCountFor(string connectionId) { lock (gate) return perConnection.TryGetValue(connectionId, out var list) ? list.Count : 0; }

    /// <summary>Starts a live cold search for a <c>tab:</c> surface when any in-scope unit has cold work to scan. Returns null when nothing needs scanning.</summary>
    public ObjectSearchColdState? Start(string connectionId, string surface, string searchId, SearchQuery query, SearchMatcher matcher,
        HotSearchReport report, IndexStore store, IndexStoreScope scope, ObjectIndexLimits limits, bool bypassPreFilter = false)
    {
        var snapshot = store.OpenColdScan(scope);
        if (snapshot is null) return null;

        var session = ColdSearchSession.TryCreate(this, connectionId, surface, searchId, query, matcher, report, store, snapshot, limits, bypassPreFilter);
        if (session is null) return null;

        List<ColdSearchSession>? toDispose = null;
        lock (gate)
        {
            if (disposed)
            {
                session.CancelAndDispose();
                return null;
            }
            if (bySurface.TryGetValue((connectionId, surface), out var previous))
            {
                RemoveLocked(previous);
                (toDispose ??= []).Add(previous);
            }
            if (byId.TryGetValue((connectionId, searchId), out var duplicate))
            {
                RemoveLocked(duplicate);
                (toDispose ??= []).Add(duplicate);
            }
            if (!perConnection.TryGetValue(connectionId, out var list))
                perConnection[connectionId] = list = new LinkedList<ColdSearchSession>();
            var cap = Math.Max(1, limits.MaxLiveSearchesPerConnection);
            while (list.Count >= cap && list.First is { } oldest)
            {
                RemoveLocked(oldest.Value);
                (toDispose ??= []).Add(oldest.Value);
            }
            session.ConnectionNode = list.AddLast(session);
            bySurface[(connectionId, surface)] = session;
            byId[(connectionId, searchId)] = session;
            session.ArmIdleTimer();
        }
        if (toDispose is not null)
            foreach (var old in toDispose) old.CancelAndDispose();

        return new ObjectSearchColdState(searchId, 0, session.UnitsTotal, false);
    }

    public async Task<ObjectSearchMoreResult> MoreAsync(string connectionId, string searchId, CancellationToken token)
    {
        ColdSearchSession? session;
        lock (gate) byId.TryGetValue((connectionId, searchId), out session);
        if (session is null)
            return new([], [], 0, false, true, 0, 0, 0);

        var result = await session.RunBatchAsync(pool, token).ConfigureAwait(false);
        if (result.Done) RemoveAndDispose(session);
        return result;
    }

    public ObjectSearchCloseResult Close(string connectionId, string searchId)
    {
        ColdSearchSession? session;
        lock (gate)
        {
            if (!byId.TryGetValue((connectionId, searchId), out session))
                return new(false);
            RemoveLocked(session);
        }
        session.CancelAndDispose();
        return new(true);
    }

    public void CloseSurface(string connectionId, string surface)
    {
        ColdSearchSession? session;
        lock (gate)
        {
            if (!bySurface.TryGetValue((connectionId, surface), out session)) return;
            RemoveLocked(session);
        }
        session.CancelAndDispose();
    }

    public void CloseConnection(string connectionId)
    {
        List<ColdSearchSession>? removed = null;
        lock (gate)
        {
            if (!perConnection.TryGetValue(connectionId, out var list)) return;
            removed = [.. list];
            foreach (var session in removed) RemoveLocked(session);
        }
        foreach (var session in removed) session.CancelAndDispose();
    }

    public void CloseAll()
    {
        List<ColdSearchSession> removed;
        lock (gate)
        {
            if (byId.Count == 0) return;
            removed = [.. byId.Values];
            byId.Clear();
            bySurface.Clear();
            perConnection.Clear();
        }
        foreach (var session in removed) session.CancelAndDispose();
    }

    internal void RemoveAndDispose(ColdSearchSession session)
    {
        var removed = false;
        lock (gate)
        {
            if (byId.TryGetValue((session.ConnectionId, session.SearchId), out var current) && ReferenceEquals(current, session))
            {
                RemoveLocked(session);
                removed = true;
            }
        }
        if (removed) session.CancelAndDispose();
    }

    private void RemoveLocked(ColdSearchSession session)
    {
        byId.Remove((session.ConnectionId, session.SearchId));
        if (bySurface.TryGetValue((session.ConnectionId, session.Surface), out var current) && ReferenceEquals(current, session))
            bySurface.Remove((session.ConnectionId, session.Surface));
        if (session.ConnectionNode is { } node && node.List is { } list)
        {
            list.Remove(node);
            if (list.Count == 0) perConnection.Remove(session.ConnectionId);
        }
        session.ConnectionNode = null;
    }

    public void Dispose()
    {
        lock (gate) disposed = true;
        CloseAll();
    }
}

/// <summary>One live on-disk cold search session driven by <c>explorer.search.more</c> and ended by <c>explorer.search.close</c>,
/// scan deadline, 10 s idle timer (between calls only), disconnect, or store invalidation.</summary>
internal sealed class ColdSearchSession
{
    private const int ScopeChildBatchLimit = 64;
    private const int PerUnitBlockBatchLimit = 8;
    private const int MaxNamesBlocksPerSlice = 8;
    private const int MaxStreamedNamesResolveBatch = 8_192;
    private const int ScopeChildScanThreshold = 32;
    /// <summary>Temp scratch reserved at the start of <see cref="ColdSearchSlot.Scratch"/> while assembling in-slot stub Names (512 KiB + 128 B).</summary>
    private const int InSlotNamesTempBytes = 512 * 1024 + 128;
    /// <summary>Max raw Names size assembled directly inside <see cref="ColdSearchSlot.Scratch"/> during Names/Definitions (~7.5 MiB).</summary>
    private const int InSlotNamesFullCapacity = ColdSearchPool.SlotScratchBytes - InSlotNamesTempBytes;
    /// <summary>Offset/capacity inside <see cref="ColdSearchSlot.Scratch"/> for assembling stub Names alongside a live &lt;= 256 KiB ChildNames block (3.5 MiB).</summary>
    private const int InSlotNamesChildOffset = ColdSearchPool.HalfScratchBytes + 512 * 1024;
    private const int InSlotNamesChildCapacity = ColdSearchPool.SlotScratchBytes - InSlotNamesChildOffset;

    private readonly ColdSearchManager manager;
    private readonly SearchQuery query;
    private readonly SearchMatcher matcher;
    private readonly FuzzyName? fuzzy;
    private readonly bool dotted;
    private readonly ColdSearchPreFilter namesPreFilter;
    private readonly ColdSearchPreFilter defsPreFilter;
    private readonly IndexStore store;
    private readonly IndexStore.ColdScanSnapshot snapshot;
    private readonly ObjectIndexLimits limits;
    private readonly Stopwatch totalWatch = Stopwatch.StartNew();
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim batchGate = new(1, 1);
    private readonly object callGate = new();
    private Timer? idleTimer;
    private int inFlight;
    private int closed;
    private bool resourcesDisposed;

    private readonly List<ScanUnit> units;
    private readonly Dictionary<UnitIdKey, ScanUnit> unitById;
    private readonly HashSet<(string UnitKey, long Stamp, int Entry)> sentHotKeys;
    private readonly HashSet<string> seenHitKeys;
    private readonly HashSet<(string UnitKey, long Stamp, int Entry)> emittedColdRows = [];
    private readonly int coldLimit;

    // Cursor state across slices and explorer.search.more calls:
    private readonly bool useScopeChildScan;
    private bool scopeHeadersLoaded;
    private long scopeHeaderNamesBytes = long.MinValue;
    private long scopeHeaderGen = long.MinValue;
    private long scopeHeaderRowId = long.MinValue;
    private bool scopeChildDone;
    private byte[] scopeChildCursorUnit = [];
    private long scopeChildCursorGen = -1;
    private int scopeChildCursorBlock = -1;
    private ScanUnit? pendingScopeChildUnit;

    private int unitIndex;
    private int emittedColdCount;
    private int unitsDone;
    private bool partial;
    private Dictionary<ScanUnit, long>? changed;
    private volatile bool finished;

    // Diagnostics counters (for benchmarks and tests).
    internal long BlocksRead;
    internal long BlocksPreFilterSkipped;
    internal long BlocksDecoded;
    internal long BytesDecrypted;

    public string ConnectionId { get; }
    public string Surface { get; }
    public string SearchId { get; }
    public int UnitsTotal => units.Count;
    internal LinkedListNode<ColdSearchSession>? ConnectionNode;

    private enum UnitStage : byte { Init, Names, ChildNames, Definitions, Done }

    private sealed class ScanUnit
    {
        public required IndexUnitKind Kind { get; init; }
        public required DatabaseIndex Unit { get; init; }
        public required IndexStub Stub { get; init; }
        public required byte[] UnitId { get; init; }
        public required long PinnedGeneration { get; init; }
        public required long Stamp { get; init; }
        public required IndexLedgerTier HotSearched { get; init; }
        public required int HotScannedEntries { get; init; }
        public required bool HotDefinitionsScanned { get; init; }
        public required bool ScanNames { get; init; }
        public required bool ScanChildNames { get; init; }
        public required bool ScanDefinitions { get; init; }
        public required bool DbNameMatchesPreFilter { get; init; }

        public bool MetadataLoaded;
        public bool Skipped;
        public byte[]? Salt;
        public IndexUnitSummary? Summary;
        public UnitStage Stage = UnitStage.Init;
        public int NextBlock;
        public bool ScopeChildComplete;
        public int ScopeChildBlocksSeen;
        public bool UsedRecorded;

        // Deduplication for stub-only Names and cold Children -> cold Definitions:
        public HashSet<int>? ColdNamesMatched;
        public HashSet<int>? ColdChildrenMatched;

        // Multi-slice continuation for stub-only Names resolution (holds ONLY compact cursor + needed entries, never raw streams/blocks!):
        public StubNamesStreamer? NamesStreamer;
        public StubNamesScanFilter? NamesScanFilter;
        public List<int>? StreamedNamesBatch;
        public int StreamedNamesCursor;
        public PendingChildResolution? PendingChild;
        public PendingDefinitionsBlock? PendingDefBlock;
        // Disk shape table for freshly-built units whose hot Names table uses ObjectShapes.Snapshot while disk blocks use compact file.Shapes:
        public ObjectShapes.Shape[]? DiskShapes;
    }

    private readonly struct UnitIdKey(byte[] bytes) : IEquatable<UnitIdKey>
    {
        public readonly byte[] Bytes = bytes;
        public bool Equals(UnitIdKey other) => Bytes.AsSpan().SequenceEqual(other.Bytes);
        public override bool Equals(object? obj) => obj is UnitIdKey other && Equals(other);
        public override int GetHashCode() => Bytes.Length >= 8 ? HashCode.Combine(BinaryPrimitives.ReadInt32LittleEndian(Bytes), BinaryPrimitives.ReadInt32LittleEndian(Bytes.AsSpan(4))) : 0;
    }

    private ColdSearchSession(ColdSearchManager manager, string connectionId, string surface, string searchId, SearchQuery query, SearchMatcher matcher,
        ColdSearchPreFilter namesPreFilter, ColdSearchPreFilter defsPreFilter, HotSearchReport report, IndexStore store, IndexStore.ColdScanSnapshot snapshot,
        ObjectIndexLimits limits, List<ScanUnit> units, bool useScopeChildScan)
    {
        this.manager = manager;
        ConnectionId = connectionId;
        Surface = surface;
        SearchId = searchId;
        this.query = query;
        this.matcher = matcher;
        fuzzy = IndexSearch.CreateFuzzy(query);
        dotted = query.Text.Contains('.');
        this.namesPreFilter = namesPreFilter;
        this.defsPreFilter = defsPreFilter;
        this.store = store;
        this.snapshot = snapshot;
        this.limits = limits;
        this.units = units;
        this.useScopeChildScan = useScopeChildScan;
        unitById = new Dictionary<UnitIdKey, ScanUnit>(units.Count);
        foreach (var unit in units) unitById[new UnitIdKey(unit.UnitId)] = unit;
        sentHotKeys = report.SentHotKeys;
        seenHitKeys = report.SeenHitKeys;
        coldLimit = query.Limit;
        scopeChildDone = !useScopeChildScan;
    }

    public static ColdSearchSession? TryCreate(ColdSearchManager manager, string connectionId, string surface, string searchId, SearchQuery query,
        SearchMatcher matcher, HotSearchReport report, IndexStore store, IndexStore.ColdScanSnapshot snapshot, ObjectIndexLimits limits, bool bypassPreFilter)
    {
        var (namesPre, defsPre) = bypassPreFilter ? (ColdSearchPreFilter.Bypass, ColdSearchPreFilter.Bypass) : ColdSearchPreFilter.Create(query);
        var allowsDetailChildren = query.Kinds is null || query.Kinds.Any(IndexTiers.DetailChild);
        var scanUnits = new List<ScanUnit>();
        var childNameCount = 0;

        foreach (var scanned in report.Units)
        {
            var unit = scanned.Unit;
            if (unit.DiskCopy != IndexDiskCopy.Saved || scanned.PinnedGeneration <= 0) continue;
            var stub = unit.Stub;
            // Stub skip: empty units or kind mask rule out the unit without any disk read.
            if (stub.Objects == 0 || !stub.Holds(query.Kinds)) continue;

            var needNames = query.Names && (scanned.HotSearched & IndexLedgerTier.Names) == 0;
            var needChildNames = query.Names && allowsDetailChildren && stub.HasDetailChildren && !stub.ChildrenLeftOut
                && (scanned.HotSearched & IndexLedgerTier.Children) == 0;
            var needDefs = query.Definitions && stub.HasDefinitions && !stub.DefinitionsLeftOut
                && (scanned.HotSearched & IndexLedgerTier.Definitions) == 0;

            if (!needNames && !needChildNames && !needDefs) continue;

            var unitId = IndexStore.ColdUnitId(snapshot.Keys, snapshot.ScopeId, scanned.Kind, unit.Database, unit.Dataset);
            var dbMatches = !string.IsNullOrEmpty(unit.Database) && namesPre.MatchesString(unit.Database);
            scanUnits.Add(new ScanUnit
            {
                Kind = scanned.Kind,
                Unit = unit,
                Stub = stub,
                UnitId = unitId,
                PinnedGeneration = scanned.PinnedGeneration,
                Stamp = scanned.Stamp,
                HotSearched = scanned.HotSearched,
                HotScannedEntries = scanned.HotScannedEntries,
                HotDefinitionsScanned = scanned.HotDefinitionsScanned,
                ScanNames = needNames,
                ScanChildNames = needChildNames,
                ScanDefinitions = needDefs,
                DbNameMatchesPreFilter = dbMatches
            });
            if (needChildNames) childNameCount++;
        }

        if (scanUnits.Count == 0) return null;

        // With a database, project or dataset filter chip active, walk only the matching stubs, never the whole scope.
        var hasScopeChip = query.Database is not null || query.Project is not null || query.Dataset is not null;
        var useScopeChildScan = !hasScopeChip && childNameCount > ScopeChildScanThreshold;
        return new ColdSearchSession(manager, connectionId, surface, searchId, query, matcher, namesPre, defsPre, report, store, snapshot, limits, scanUnits, useScopeChildScan);
    }

    /// <summary>Starts or resets the idle timer (runs ONLY between explorer.search.more calls).</summary>
    internal void ArmIdleTimer()
    {
        lock (callGate)
        {
            if (Volatile.Read(ref closed) != 0 || inFlight > 0 || finished) return;
            var delay = limits.ColdIdleTimeout;
            if (delay <= TimeSpan.Zero) return;
            idleTimer ??= new Timer(_ => manager.RemoveAndDispose(this), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            idleTimer.Change(delay, Timeout.InfiniteTimeSpan);
        }
    }

    internal void CancelAndDispose()
    {
        if (Interlocked.Exchange(ref closed, 1) != 0) return;
        Timer? timer;
        var disposeNow = false;
        lock (callGate)
        {
            timer = idleTimer;
            idleTimer = null;
            if (inFlight == 0 && !resourcesDisposed)
            {
                resourcesDisposed = true;
                disposeNow = true;
            }
        }
        timer?.Dispose();
        try { lifetime.Cancel(); } catch (ObjectDisposedException) { }
        if (disposeNow)
        {
            lifetime.Dispose();
            batchGate.Dispose();
        }
    }

    /// <summary>Runs one bounded batch for <c>explorer.search.more</c>. Stops the idle timer on entry and restarts it on return if not done.</summary>
    public async Task<ObjectSearchMoreResult> RunBatchAsync(ColdSearchPool pool, CancellationToken callToken)
    {
        lock (callGate)
        {
            if (Volatile.Read(ref closed) != 0 || finished)
                return new([], [], 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
            inFlight++;
            idleTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }

        var batchHits = new List<ObjectSearchHit>();
        var batchPatches = new List<ObjectSearchPatch>();
        var totalAdded = 0;

        try
        {
            var remainingScan = limits.ColdScanBudget - totalWatch.Elapsed;
            if (remainingScan <= TimeSpan.Zero)
            {
                finished = true;
                partial = true;
                return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
            }

            var callBudget = remainingScan < limits.ColdMoreBudget ? remainingScan : limits.ColdMoreBudget;
            var callWatch = Stopwatch.StartNew();

            using var linked = CancellationTokenSource.CreateLinkedTokenSource(callToken, lifetime.Token);
            var token = linked.Token;

            // Serialize concurrent explorer.search.more calls for the same session so mutable cursor/unit state is never raced.
            var gateAcquired = false;
            try
            {
                try
                {
                    gateAcquired = await batchGate.WaitAsync(callBudget, token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
                {
                    finished = true;
                    return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
                }

                if (!gateAcquired)
                    return new(batchHits, batchPatches, 0, partial, false, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);

                if (Volatile.Read(ref closed) != 0 || finished)
                    return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);

                if (store.CurrentEpoch != snapshot.Epoch || snapshot.Db.Closing)
                {
                    finished = true;
                    partial = true;
                    return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
                }

                var remainingForPool = callBudget - callWatch.Elapsed;
                if (remainingForPool <= TimeSpan.Zero)
                    return new(batchHits, batchPatches, 0, partial, false, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);

                // Acquire 1 of the 2 global cold scan slots in strict arrival order (with its 8 MiB scratch).
                // If waiting for a slot uses up the call budget, answer with no new hits rather than failing.
                ColdSearchSlot? slot;
                try
                {
                    slot = await pool.AcquireAsync(remainingForPool, token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
                {
                    finished = true;
                    return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
                }

                if (slot is null)
                {
                    // Waited for a slot until callBudget expired: answer empty batch cleanly (done: false).
                    return new(batchHits, batchPatches, 0, partial, false, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
                }

                using (slot)
                {
                    if (store.CurrentEpoch != snapshot.Epoch || snapshot.Db.Closing)
                    {
                        finished = true;
                        partial = true;
                        return new(batchHits, batchPatches, 0, partial, true, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
                    }

                    var remainingCall = callBudget - callWatch.Elapsed;
                    if (remainingCall <= TimeSpan.Zero)
                        return new(batchHits, batchPatches, 0, partial, false, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);

                    var effectiveSlice = remainingCall < limits.ColdSliceBudget ? remainingCall : limits.ColdSliceBudget;
                    var sliceDeadline = Stopwatch.GetTimestamp() + (long)(effectiveSlice.TotalSeconds * Stopwatch.Frequency);
                    var scanDeadline = totalWatch.Elapsed >= limits.ColdScanBudget;
                    if (!scanDeadline)
                    {
                        try
                        {
                            await snapshot.Db.ReadAsync(IndexDbPool.Scan, dbSlice =>
                            {
                                RunSlice(dbSlice, slot, sliceDeadline, batchHits, batchPatches, ref totalAdded, token);
                                return true;
                            }, token).ConfigureAwait(false);
                        }
                        catch (IndexDbException)
                        {
                            finished = true;
                            partial = true;
                        }
                        catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
                        {
                            finished = true;
                        }
                        catch (System.Text.RegularExpressions.RegexMatchTimeoutException)
                        {
                            finished = true;
                            partial = true;
                        }
                    }
                    else
                    {
                        finished = true;
                        partial = true;
                    }
                }

                if (totalWatch.Elapsed >= limits.ColdScanBudget && !finished)
                {
                    finished = true;
                    partial = true;
                }
                // Report replacements only after releasing the SQLite reader and scan slot, never under their locks.
                int? changedDatabases = null;
                long? staleMark = null;
                if (finished && changed is { Count: > 0 })
                {
                    foreach (var (unit, generation) in changed)
                    {
                        if (manager.MarkChanged(ConnectionId, unit.Unit, unit.PinnedGeneration, generation) is not { } mark)
                        {
                            // This connection itself replaced the pinned copy while we were scanning.
                            partial = true;
                            continue;
                        }
                        changedDatabases = (changedDatabases ?? 0) + 1;
                        if (mark > (staleMark ?? 0)) staleMark = mark;
                    }
                    changed.Clear();
                }
                return new(batchHits, batchPatches, totalAdded, partial, finished, totalWatch.ElapsedMilliseconds, unitsDone, units.Count,
                    changedDatabases, staleMark);
            }
            finally
            {
                if (gateAcquired) batchGate.Release();
            }
        }
        finally
        {
            var disposeNow = false;
            lock (callGate)
            {
                inFlight--;
                if (inFlight == 0)
                {
                    if (Volatile.Read(ref closed) != 0 && !resourcesDisposed)
                    {
                        resourcesDisposed = true;
                        disposeNow = true;
                    }
                    else if (!finished && Volatile.Read(ref closed) == 0)
                    {
                        ArmIdleTimer();
                    }
                }
            }
            if (disposeNow)
            {
                lifetime.Dispose();
                batchGate.Dispose();
            }
        }
    }

    private void RunSlice(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, long sliceDeadline,
        List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        long sliceBytes = 0;
        var byteLimit = limits.ColdSliceBytes;

        bool BudgetLeft()
        {
            token.ThrowIfCancellationRequested();
            if (store.CurrentEpoch != snapshot.Epoch) { finished = true; partial = true; return false; }
            if (totalWatch.Elapsed >= limits.ColdScanBudget) { finished = true; partial = true; return false; }
            return !dbSlice.Expired && Stopwatch.GetTimestamp() < sliceDeadline && sliceBytes < byteLimit;
        }

        // Phase A (optional): sequential scope-wide Children range 1 scan over unit_child_names for large scopes without a chip.
        if (useScopeChildScan && !scopeChildDone)
        {
            if (!scopeHeadersLoaded)
            {
                LoadScopeHeadersStep(dbSlice, ref sliceBytes, BudgetLeft, token);
                if (!scopeHeadersLoaded) return;
            }
            RunScopeChildNamesStep(dbSlice, slot, ref sliceBytes, BudgetLeft, batchHits, ref totalAdded, token);
            if (!scopeChildDone) return;
        }

        // Phase B: walk each unit's remaining sections (Names, ChildNames if not scope-scanned, Definitions).
        while (unitIndex < units.Count)
        {
            if (!BudgetLeft()) return;
            var u = units[unitIndex];

            if (u.Stage == UnitStage.Done)
            {
                unitIndex++;
                continue;
            }
            if (u.Stage == UnitStage.Init && u.ScopeChildComplete && !u.Skipped && u.Summary is not null
                && u.ScopeChildBlocksSeen < u.Summary.Blocks[(int)IndexSection.ChildNames] && !TrySkipNewer(dbSlice, u))
                partial = true;
            if (u.Skipped)
            {
                ClearUnitPending(u);
                u.Stage = UnitStage.Done;
                unitsDone++;
                unitIndex++;
                continue;
            }

            // Ensure unit metadata (salt + summary) is loaded and verify pinned generation.
            if (!u.MetadataLoaded)
            {
                if (!LoadSingleUnitMetadata(dbSlice, u))
                {
                    if (!u.Skipped) partial = true;
                    u.Skipped = true;
                    ClearUnitPending(u);
                    u.Stage = UnitStage.Done;
                    unitsDone++;
                    unitIndex++;
                    continue;
                }
            }

            // Cache hot Names lease OR in-slot stub-only Names for this unit during this slice only (never held across slices!).
            IndexTierLease? namesLease = null;
            InSlotStubNames? sliceStubNames = null;
            using var opener = snapshot.Keys.For(snapshot.Db.StoreId, u.UnitId, u.PinnedGeneration, u.Salt!).CreateBlockOpener();
            try
            {
                if (u.Unit.Stamp == u.Stamp && u.Unit.IsHot(IndexLedgerTier.Names))
                {
                    var lease = u.Unit.Lease(IndexLedgerTier.Names | (u.HotSearched.HasFlag(IndexLedgerTier.Children) ? IndexLedgerTier.Children : IndexLedgerTier.None));
                    if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0)
                    {
                        namesLease = lease;
                        // If Names reloaded hot between slices, drop any stale stub Names streaming/pending child state immediately.
                        u.NamesStreamer = null;
                        u.PendingChild = null;
                    }
                    else lease.Dispose();
                }

                if (u.Stage == UnitStage.Init)
                    u.Stage = u.ScanNames ? UnitStage.Names : (u.ScanChildNames && !u.ScopeChildComplete) ? UnitStage.ChildNames : u.ScanDefinitions ? UnitStage.Definitions : UnitStage.Done;

                // 1. Cold Names (stub-only units, or units never reached by the 5 s hot budget).
                if (u.Stage == UnitStage.Names)
                {
                    var doneNames = ScanUnitNamesStep(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, BudgetLeft, batchHits, ref totalAdded, token);
                    if (!doneNames) return;
                    u.NextBlock = 0;
                    if (u.Skipped) { ClearUnitPending(u); u.Stage = UnitStage.Done; }
                    else u.Stage = (u.ScanChildNames && !u.ScopeChildComplete) ? UnitStage.ChildNames : u.ScanDefinitions ? UnitStage.Definitions : UnitStage.Done;
                }

                // 2. Cold ChildNames (per-unit when scope scan wasn't used).
                if (u.Stage == UnitStage.ChildNames)
                {
                    var doneChildren = ScanUnitChildNamesStep(dbSlice, slot, opener, u, namesLease, ref sliceStubNames, ref sliceBytes, BudgetLeft, batchHits, ref totalAdded, token);
                    if (!doneChildren) return;
                    u.NextBlock = 0;
                    if (u.Skipped) { ClearUnitPending(u); u.Stage = UnitStage.Done; }
                    else u.Stage = u.ScanDefinitions ? UnitStage.Definitions : UnitStage.Done;
                }

                // 3. Cold Definitions.
                if (u.Stage == UnitStage.Definitions)
                {
                    var doneDefs = ScanUnitDefinitionsStep(dbSlice, slot, opener, u, namesLease, ref sliceStubNames, ref sliceBytes, BudgetLeft, batchHits, batchPatches, ref totalAdded, token);
                    if (!doneDefs) return;
                    u.NextBlock = 0;
                    if (u.Skipped) ClearUnitPending(u);
                    u.Stage = UnitStage.Done;
                }

                if (u.Stage == UnitStage.Done)
                {
                    ClearUnitPending(u);
                    unitsDone++;
                    unitIndex++;
                }
            }
            finally
            {
                namesLease?.Dispose();
            }
        }

        if (unitIndex >= units.Count) finished = true;
    }

    private static void ClearUnitPending(ScanUnit u)
    {
        u.NamesStreamer = null;
        u.NamesScanFilter = null;
        u.StreamedNamesBatch = null;
        u.StreamedNamesCursor = 0;
        u.PendingChild = null;
        u.PendingDefBlock = null;
    }

    // ---- Metadata loading (pinned generation verification) ----

    private void SkipReplaced(ScanUnit unit, long generation)
    {
        unit.Skipped = true;
        if (unit.Kind == IndexUnitKind.Database && generation > unit.PinnedGeneration)
            (changed ??= [])[unit] = generation;
        else partial = true;
    }

    // Blocks can disappear between slices. Conversely a new save writes blocks before it replaces
    // the header, so a larger generation on a child row alone does not mean it is current yet.
    private bool TrySkipNewer(IndexDb.IndexDbSlice dbSlice, ScanUnit unit)
    {
        if (unit.Kind != IndexUnitKind.Database) return false;
        using var cmd = dbSlice.Command(IndexDbSql.UnitGeneration);
        cmd.Parameters.AddWithValue("@id", unit.UnitId);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read() || !TryReadInt64(reader, 0, out var generation) || generation <= unit.PinnedGeneration)
            return false;
        SkipReplaced(unit, generation);
        return true;
    }

    private void SkipMissingBlock(IndexDb.IndexDbSlice dbSlice, ScanUnit unit)
    {
        if (!TrySkipNewer(dbSlice, unit))
        {
            unit.Skipped = true;
            partial = true;
        }
    }

    private bool LoadSingleUnitMetadata(IndexDb.IndexDbSlice dbSlice, ScanUnit u)
    {
        u.MetadataLoaded = true;
        using var cmd = dbSlice.Command(IndexDbSql.SelectUnit);
        cmd.Parameters.AddWithValue("@id", u.UnitId);
        cmd.Parameters.AddWithValue("@mostSalt", (long)IndexStoreKeys.SaltBytes);
        cmd.Parameters.AddWithValue("@mostHeader", IndexStore.MostSealedHeader);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read() || reader.IsDBNull(0) || reader.GetFieldType(0) != typeof(long)) return false;
        var currentGen = reader.GetInt64(0);
        if (currentGen != u.PinnedGeneration)
        {
            SkipReplaced(u, currentGen);
            return false;
        }
        var salt = BoundedBlob(reader, 1, 14, IndexStoreKeys.SaltBytes);
        var header = BoundedBlob(reader, 2, 13, IndexStore.MostSealedHeader);
        if (salt is not { Length: IndexStoreKeys.SaltBytes } || header is null)
        {
            store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
            return false;
        }
        var seal = snapshot.Keys.For(snapshot.Db.StoreId, u.UnitId, u.PinnedGeneration, salt);
        var summary = IndexStore.OpenColdSummary(seal, header);
        if (summary is null)
        {
            store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
            return false;
        }
        u.Salt = salt;
        u.Summary = summary;
        return true;
    }

    private void LoadScopeHeadersStep(IndexDb.IndexDbSlice dbSlice, ref long sliceBytes, Func<bool> budgetLeft, CancellationToken token)
    {
        while (budgetLeft())
        {
            using var cmd = dbSlice.Command(IndexDbSql.ScopeHeaders);
            cmd.Parameters.AddWithValue("@scope", snapshot.ScopeId);
            cmd.Parameters.AddWithValue("@namesBytes", scopeHeaderNamesBytes);
            cmd.Parameters.AddWithValue("@generation", scopeHeaderGen);
            cmd.Parameters.AddWithValue("@rowid", scopeHeaderRowId);
            cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
            cmd.Parameters.AddWithValue("@since", 0L);
            cmd.Parameters.AddWithValue("@mostId", (long)IndexStoreKeys.HashBytes);
            cmd.Parameters.AddWithValue("@mostSalt", (long)IndexStoreKeys.SaltBytes);
            cmd.Parameters.AddWithValue("@mostHeader", IndexStore.MostSealedHeader);
            using var reader = cmd.ExecuteReader();
            var rows = 0;
            while (reader.Read())
            {
                rows++;
                if (!TryReadInt64(reader, 0, out var rowId) || !TryReadInt64(reader, 2, out var gen) || !TryReadInt64(reader, 6, out var namesBytes))
                {
                    partial = true;
                    scopeHeadersLoaded = true;
                    return;
                }
                scopeHeaderRowId = rowId;
                scopeHeaderGen = gen;
                scopeHeaderNamesBytes = namesBytes;
                var id = BoundedBlob(reader, 1, 13, IndexStoreKeys.HashBytes);
                if (id is null || !unitById.TryGetValue(new UnitIdKey(id), out var u)) continue;
                u.MetadataLoaded = true;
                if (gen != u.PinnedGeneration)
                {
                    SkipReplaced(u, gen);
                    continue;
                }
                var salt = BoundedBlob(reader, 3, 14, IndexStoreKeys.SaltBytes);
                var header = BoundedBlob(reader, 4, 12, IndexStore.MostSealedHeader);
                if (salt is not { Length: IndexStoreKeys.SaltBytes } || header is null)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    continue;
                }
                var seal = snapshot.Keys.For(snapshot.Db.StoreId, u.UnitId, u.PinnedGeneration, salt);
                var summary = IndexStore.OpenColdSummary(seal, header);
                if (summary is null)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    continue;
                }
                u.Salt = salt;
                u.Summary = summary;
                sliceBytes += header.Length + 64;
            }
            if (rows < 256)
            {
                // Any unit not seen in live rows was deleted or turned into a hint row.
                foreach (var u in units)
                {
                    if (!u.MetadataLoaded)
                    {
                        u.MetadataLoaded = true;
                        u.Skipped = true;
                        partial = true;
                    }
                }
                scopeHeadersLoaded = true;
                return;
            }
            token.ThrowIfCancellationRequested();
        }
    }

    // ---- Scope-wide sequential ChildNames scan (5,000-unit fast path) ----

    private void RunScopeChildNamesStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        ScanUnit? currentUnit = null;
        IndexStoreKeys.Generation.BlockOpener? currentOpener = null;
        IndexTierLease? currentLease = null;
        InSlotStubNames? currentStubNames = null;
        try
        {
            if (pendingScopeChildUnit is { } pendingUnit && pendingUnit.PendingChild is { } pendingChild)
            {
                if (!budgetLeft()) return;
                currentUnit = pendingUnit;
                currentOpener = snapshot.Keys.For(snapshot.Db.StoreId, pendingUnit.UnitId, pendingUnit.PinnedGeneration, pendingUnit.Salt!).CreateBlockOpener();
                var pendingOutcome = ResumePendingChildNamesBlock(dbSlice, slot, currentOpener, pendingUnit, pendingChild, ref sliceBytes, batchHits, ref totalAdded, token);
                if (pendingOutcome == BlockOutcome.YieldForNames) return;
                pendingUnit.PendingChild = null;
                pendingScopeChildUnit = null;
                if (pendingOutcome == BlockOutcome.Damaged)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, pendingUnit.UnitId, pendingUnit.PinnedGeneration);
                    pendingUnit.Skipped = true;
                    ClearUnitPending(pendingUnit);
                    partial = true;
                }
                else if (!pendingUnit.Skipped)
                {
                    pendingUnit.ScopeChildBlocksSeen++;
                }
                if (!budgetLeft()) return;
            }

            while (budgetLeft())
            {
                using var cmd = dbSlice.Command(IndexDbSql.SelectScopeChildNames);
                cmd.Parameters.AddWithValue("@scope", snapshot.ScopeId);
                cmd.Parameters.AddWithValue("@unit", scopeChildCursorUnit);
                cmd.Parameters.AddWithValue("@generation", scopeChildCursorGen);
                cmd.Parameters.AddWithValue("@blockNo", scopeChildCursorBlock);
                cmd.Parameters.AddWithValue("@mostId", (long)IndexStoreKeys.HashBytes);
                cmd.Parameters.AddWithValue("@count", (long)ScopeChildBatchLimit);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    var id = BoundedBlob(reader, 0, 5, IndexStoreKeys.HashBytes);
                    if (id is null || !TryReadInt64(reader, 1, out var gen) || !TryReadInt64(reader, 2, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue)
                    {
                        // Cannot advance keyset cursor past a corrupt or overlong row.
                        partial = true;
                        scopeChildDone = true;
                        return;
                    }
                    var blockNo = (int)blockNoLong;
                    scopeChildCursorUnit = id;
                    scopeChildCursorGen = gen;
                    scopeChildCursorBlock = blockNo;
                    if (!unitById.TryGetValue(new UnitIdKey(id), out var u)) continue;
                    if (!u.ScanChildNames || u.Skipped || u.Salt is null || u.Summary is null) continue;
                    if (gen != u.PinnedGeneration)
                    {
                        if (gen > u.PinnedGeneration && blockNo == 0) TrySkipNewer(dbSlice, u);
                        continue;
                    }

                    if (!ReferenceEquals(currentUnit, u))
                    {
                        currentOpener?.Dispose();
                        currentLease?.Dispose();
                        currentOpener = null;
                        currentLease = null;
                        currentStubNames = null;
                        currentUnit = u;
                        currentOpener = snapshot.Keys.For(snapshot.Db.StoreId, u.UnitId, u.PinnedGeneration, u.Salt).CreateBlockOpener();
                        if (u.Unit.Stamp == u.Stamp && u.Unit.IsHot(IndexLedgerTier.Names))
                        {
                            var lease = u.Unit.Lease(IndexLedgerTier.Names);
                            if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0)
                            {
                                currentLease = lease;
                                u.NamesStreamer = null;
                            }
                            else lease.Dispose();
                        }
                    }

                    var blobLen = ReadBlobIntoScratch(dbSlice, "unit_child_names", reader, 3, 4, 6, IndexStore.MostSealedBlock, slot.BufferA);
                    if (blobLen < 0)
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
                        ClearUnitPending(u);
                        partial = true;
                        continue;
                    }
                    sliceBytes += blobLen;
                    var outcome = ScanChildNamesBlock(dbSlice, slot, currentOpener!, u, blockNo, blobLen, currentLease, ref currentStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
                    if (outcome == BlockOutcome.YieldForNames)
                    {
                        pendingScopeChildUnit = u;
                        return;
                    }
                    if (outcome == BlockOutcome.Damaged)
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
                        ClearUnitPending(u);
                        partial = true;
                    }
                    else if (!u.Skipped)
                    {
                        u.ScopeChildBlocksSeen++;
                    }
                    if (!budgetLeft()) return;
                }
                if (rows < ScopeChildBatchLimit)
                {
                    foreach (var u in units)
                    {
                        if (!u.ScanChildNames) continue;
                        u.ScopeChildComplete = true;
                    }
                    scopeChildDone = true;
                    return;
                }
            }
        }
        finally
        {
            currentOpener?.Dispose();
            currentLease?.Dispose();
        }
    }

    // ---- Per-unit Cold Names scanning (stub-only units & unreached hot units) ----

    private bool ScanUnitNamesStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        ref InSlotStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        var expectedRaw = summary.RawBytes[(int)IndexSection.Names];
        if (totalBlocks <= 0 || expectedRaw < 0 || expectedRaw > (long)totalBlocks * IndexUnitCodec.MaxBlockBytes)
        {
            store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
            u.Skipped = true;
            partial = true;
            return true;
        }
        if (expectedRaw > InSlotNamesFullCapacity)
        {
            // Healthy unit whose Names section exceeds the 8 MiB slot scratch: stream via StubNamesScanFilter + StubNamesStreamer
            // across slices without retaining any multi-MiB raw stream or marking partial!
            sliceStubNames = null;
            return ScanUnitLargeNamesStep(dbSlice, slot, opener, u, ref sliceBytes, budgetLeft, batchHits, ref totalAdded, token);
        }

        // Load Names section directly into slot.Scratch[InSlotNamesTempBytes..] (zero heap MemoryStream, dropped at slice end).
        var names = LoadInSlotStubNames(dbSlice, slot, opener, u, InSlotNamesTempBytes, InSlotNamesFullCapacity, ref sliceStubNames, ref sliceBytes, token);
        if (names is null) return true; // u.Skipped / partial already set.

        // Scan all Names entries [0..NamesCount).
        var shapes = names.Shapes;
        var kept = query.Kinds is null ? null : shapes.Select(query.Keeps).ToArray();
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent or IndexUnitKind.Ssis ? null : u.Unit.Database;
        // Temp region [0..InSlotNamesTempBytes) is disjoint from InSlotStubNames at [InSlotNamesTempBytes..].
        var nameScratch = ColdSearchSlot.TailNameScratch(slot.Scratch.AsSpan(0, InSlotNamesTempBytes));
        var bq = u.Kind == IndexUnitKind.Dataset;

        for (var at = 0; at < names.NamesCount; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            if (u.HotScannedEntries > 0 && at < u.HotScannedEntries) continue;
            var shapeId = names.ShapesByEntry[at];
            if (kept is not null && !kept[shapeId]) continue;

            var nameId = names.NameId[at];
            var schemaId = names.SchemaId[at];
            var flags = names.Flags[at];
            var owner = names.Owner[at];
            var isChild = (flags & ObjectTable.ChildFlag) != 0;
            var parent = isChild ? owner : -1;

            // Byte pre-filter check before transcoding name/schema using raw UTF-8 offsets in slot.Scratch.
            if (namesPreFilter.Active && !u.DbNameMatchesPreFilter)
            {
                var may = names.TextMayMatchId(nameId, namesPreFilter)
                    || (schemaId >= 0 && names.TextMayMatchId(schemaId, namesPreFilter))
                    || (parent >= 0 && (names.TextMayMatchId(names.NameId[parent], namesPreFilter)
                        || (names.SchemaId[parent] >= 0 && names.TextMayMatchId(names.SchemaId[parent], namesPreFilter))));
                if (!may) continue;
            }

            var name = names.GetText(nameId);
            var schema = schemaId >= 0 ? names.GetText(schemaId) : null;
            var parentSchema = parent >= 0 && names.SchemaId[parent] >= 0 ? names.GetText(names.SchemaId[parent]) : null;
            var parentName = parent >= 0 ? names.GetText(names.NameId[parent]) : null;
            var label = BuildLabel(name, schema, parentSchema, parentName);

            if (!IndexSearch.MatchNameParts(unitDb, name, schema, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                out var rank, out _, out var from, out var span, out var approximate))
                continue;

            (u.ColdNamesMatched ??= []).Add(at);
            var shape = shapes[shapeId];
            var parentFolder = parent >= 0 ? shapes[names.ShapesByEntry[parent]].Folder : null;
            var parentKind = parent >= 0 ? shapes[names.ShapesByEntry[parent]].Kind : null;
            var viaIdx = isChild ? (parent >= 0 ? names.Owner[parent] : -1) : owner;
            ViaRefDto? via = viaIdx >= 0 && viaIdx < names.NamesCount && names.SchemaId[viaIdx] >= 0
                ? new ViaRefDto(names.GetText(names.SchemaId[viaIdx]), names.GetText(names.NameId[viaIdx]), shapes[names.ShapesByEntry[viaIdx]].Folder)
                : null;
            var modified = FormatModified(names.Modified[at], at, names.Dates);
            var shards = bq && names.Shards is not null && names.Shards.TryGetValue(at, out var s) ? s : null;
            var patchKey = u.ScanDefinitions ? new SearchHitKey(u.Unit.Key, u.Stamp, at) : null;
            var hit = BuildHit(bq, unitDb, shape, name, schema, parentKind, parentSchema, parentName, parentFolder, label,
                [from, span], modified, null, via, approximate, null, shards, patchKey, rank == 0);
            EmitColdHit(u, at, hit, batchHits, ref totalAdded);
        }

        // Clear sliceStubNames if its buffer region overlaps later ChildNames/Definitions scratch (InSlotNamesTempBytes overlaps BufferA/BufferB).
        sliceStubNames = null;
        return true;
    }

    private bool ScanUnitLargeNamesStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        ref long sliceBytes, Func<bool> budgetLeft, List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        var summary = u.Summary!;
        u.NamesScanFilter ??= new StubNamesScanFilter(summary, namesPreFilter, u.DbNameMatchesPreFilter, query, u.HotScannedEntries);
        var filter = u.NamesScanFilter;
        if (!filter.Finished)
        {
            var outcome = AdvanceStubNamesScanFilter(dbSlice, slot, opener, u, filter, ref sliceBytes, token);
            if (outcome == BlockOutcome.YieldForNames) return false;
            if (outcome == BlockOutcome.Damaged)
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                ClearUnitPending(u);
                return true;
            }
            if (u.Skipped) { ClearUnitPending(u); return true; }
            u.DiskShapes = filter.Shapes;
            if (!budgetLeft()) return false;
        }

        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent or IndexUnitKind.Ssis ? null : u.Unit.Database;
        var bq = u.Kind == IndexUnitKind.Dataset;

        while (true)
        {
            if (u.NamesStreamer is null)
            {
                u.StreamedNamesBatch ??= new List<int>();
                var count = filter.CollectNextBatch(ref u.StreamedNamesCursor, u.StreamedNamesBatch, MaxStreamedNamesResolveBatch);
                if (count == 0)
                {
                    u.NamesScanFilter = null;
                    u.StreamedNamesBatch = null;
                    u.StreamedNamesCursor = 0;
                    return true;
                }
                u.NamesStreamer = new StubNamesStreamer(summary, u.StreamedNamesBatch);
            }

            var (status, resolved) = AdvanceStubNamesStreamer(dbSlice, slot, opener, u, ref sliceBytes, token);
            if (status == BlockOutcome.YieldForNames) return false;
            if (status == BlockOutcome.Damaged)
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                ClearUnitPending(u);
                return true;
            }
            if (resolved is null) { ClearUnitPending(u); return true; }

            var shapes = resolved.Shapes;
            var nameScratch = ColdSearchSlot.TailNameScratch(slot.Scratch.AsSpan(0, InSlotNamesTempBytes));
            var checkedCount = 0;
            foreach (var at in u.StreamedNamesBatch!)
            {
                if ((checkedCount++ & 255) == 0) token.ThrowIfCancellationRequested();
                if (!resolved.TryGetEntry(at, out var eData)) continue;
                var shape = shapes[eData.Shape];
                var name = resolved.GetName(at);
                var schema = resolved.GetSchema(at);
                var isChild = (eData.Flags & ObjectTable.ChildFlag) != 0;
                var parent = isChild ? eData.Owner : -1;
                string? parentKind = null, parentSchema = null, parentName = null, parentFolder = null;
                var viaIdx = isChild ? -1 : eData.Owner;
                if (parent >= 0 && resolved.TryGetEntry(parent, out var pData))
                {
                    var pShape = shapes[pData.Shape];
                    parentKind = pShape.Kind;
                    parentSchema = resolved.GetSchema(parent);
                    parentName = resolved.GetName(parent);
                    parentFolder = pShape.Folder;
                    viaIdx = pData.Owner;
                }
                var label = BuildLabel(name, schema, parentSchema, parentName);
                if (!IndexSearch.MatchNameParts(unitDb, name, schema, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                    out var rank, out _, out var from, out var span, out var approximate))
                    continue;

                (u.ColdNamesMatched ??= []).Add(at);
                ViaRefDto? via = viaIdx >= 0 && resolved.TryGetEntry(viaIdx, out var vData) && resolved.GetSchema(viaIdx) is { } vSchema
                    ? new ViaRefDto(vSchema, resolved.GetName(viaIdx), shapes[vData.Shape].Folder)
                    : null;
                var modified = FormatModified(eData.Modified, eData.OverflowDate);
                var shards = bq ? eData.Shards : null;
                var patchKey = u.ScanDefinitions ? new SearchHitKey(u.Unit.Key, u.Stamp, at) : null;
                var hit = BuildHit(bq, unitDb, shape, name, schema, parentKind, parentSchema, parentName, parentFolder, label,
                    [from, span], modified, null, via, approximate, null, shards, patchKey, rank == 0);
                EmitColdHit(u, at, hit, batchHits, ref totalAdded);
            }
            u.StreamedNamesBatch.Clear();
            if (!budgetLeft()) return false;
        }
    }

    private BlockOutcome AdvanceStubNamesScanFilter(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot,
        IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u, StubNamesScanFilter filter, ref long sliceBytes, CancellationToken token)
    {
        var totalBlocks = u.Summary!.Blocks[(int)IndexSection.Names];
        if (totalBlocks <= 0) return BlockOutcome.Damaged;

        var readThisSlice = 0;
        while (!filter.Finished && readThisSlice < MaxNamesBlocksPerSlice)
        {
            token.ThrowIfCancellationRequested();
            if (totalBlocks == 1)
            {
                using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlockStream);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                using var reader = cmd.ExecuteReader();
                if (!reader.Read()) { SkipMissingBlock(dbSlice, u); return BlockOutcome.Ok; }
                var blobLen = ReadBlobIntoScratch(dbSlice, "unit_names", reader, 0, 1, 2, IndexStore.MostSealedNamesBlock, slot.BufferA);
                if (blobLen < 0) return BlockOutcome.Damaged;
                sliceBytes += blobLen;
                BlocksRead++;
                if (!opener.TryOpenInPlace(IndexSection.Names, 0, slot.BufferA, blobLen, out var plainLen)) return BlockOutcome.Damaged;
                BytesDecrypted += plainLen;
                if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out _)) return BlockOutcome.Damaged;
                filter.NextBlock = 1;
                readThisSlice++;
                if (!filter.FeedBlock(slot.Scratch.AsSpan(rawOffset, rawLen), isLastBlock: true)) return BlockOutcome.Damaged;
            }
            else
            {
                var batch = Math.Min(MaxNamesBlocksPerSlice - readThisSlice, totalBlocks - filter.NextBlock);
                using var cmd = dbSlice.Command(IndexDbSql.SelectPartsStream);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
                cmd.Parameters.AddWithValue("@from", (long)filter.NextBlock);
                cmd.Parameters.AddWithValue("@count", (long)batch);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    if (!TryReadInt64(reader, 0, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue) return BlockOutcome.Damaged;
                    var blockNo = (int)blockNoLong;
                    if (blockNo != filter.NextBlock) { SkipMissingBlock(dbSlice, u); return BlockOutcome.Ok; }
                    var blobLen = ReadBlobIntoScratch(dbSlice, "parts", reader, 1, 2, 3, IndexStore.MostSealedNamesBlock, slot.BufferA);
                    if (blobLen < 0) return BlockOutcome.Damaged;
                    sliceBytes += blobLen;
                    BlocksRead++;
                    if (!opener.TryOpenInPlace(IndexSection.Names, blockNo, slot.BufferA, blobLen, out var plainLen)) return BlockOutcome.Damaged;
                    BytesDecrypted += plainLen;
                    if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out _)) return BlockOutcome.Damaged;
                    var isLast = blockNo == totalBlocks - 1;
                    filter.NextBlock = blockNo + 1;
                    readThisSlice++;
                    if (!filter.FeedBlock(slot.Scratch.AsSpan(rawOffset, rawLen), isLast)) return BlockOutcome.Damaged;
                    if (filter.Finished || readThisSlice >= MaxNamesBlocksPerSlice) break;
                }
                if (rows == 0) { SkipMissingBlock(dbSlice, u); return BlockOutcome.Ok; }
            }
        }
        return filter.Finished ? BlockOutcome.Ok : BlockOutcome.YieldForNames;
    }

    // ---- Per-unit Cold ChildNames scanning ----

    /// <summary>Tiny cross-slice marker for a ChildNames block waiting on <see cref="StubNamesStreamer"/> (zero raw block bytes retained).</summary>
    private sealed record PendingChildResolution(int BlockNo, bool NeedsDottedParentCheck);

    private bool ScanUnitChildNamesStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        IndexTierLease? namesLease, ref InSlotStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        if (namesLease is not null) u.PendingChild = null;
        if (u.PendingChild is { } pending)
        {
            if (!budgetLeft()) return false;
            var outcome = ResumePendingChildNamesBlock(dbSlice, slot, opener, u, pending, ref sliceBytes, batchHits, ref totalAdded, token);
            if (outcome == BlockOutcome.YieldForNames) return false;
            u.PendingChild = null;
            if (outcome == BlockOutcome.Damaged)
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                return true;
            }
            if (u.Skipped) return true;
            u.NextBlock++;
            if (!budgetLeft()) return false;
        }

        var totalBlocks = u.Summary!.Blocks[(int)IndexSection.ChildNames];
        while (u.NextBlock < totalBlocks)
        {
            if (!budgetLeft()) return false;
            using var cmd = dbSlice.Command(IndexDbSql.SelectChildNamesStream);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@from", (long)u.NextBlock);
            cmd.Parameters.AddWithValue("@count", (long)PerUnitBlockBatchLimit);
            using var reader = cmd.ExecuteReader();
            var rows = 0;
            while (reader.Read())
            {
                rows++;
                if (!TryReadInt64(reader, 0, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                var blockNo = (int)blockNoLong;
                if (blockNo != u.NextBlock)
                {
                    SkipMissingBlock(dbSlice, u);
                    return true;
                }
                var blobLen = ReadBlobIntoScratch(dbSlice, "unit_child_names", reader, 1, 2, 3, IndexStore.MostSealedBlock, slot.BufferA);
                if (blobLen < 0)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                sliceBytes += blobLen;
                var outcome = ScanChildNamesBlock(dbSlice, slot, opener, u, blockNo, blobLen, namesLease, ref sliceStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
                if (outcome == BlockOutcome.YieldForNames) return false;
                if (outcome == BlockOutcome.Damaged)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                if (u.Skipped) return true;
                u.NextBlock++;
                if (!budgetLeft()) return false;
            }
            if (rows == 0)
            {
                SkipMissingBlock(dbSlice, u);
                return true;
            }
        }
        return true;
    }

    private BlockOutcome ResumePendingChildNamesBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        PendingChildResolution pending, ref long sliceBytes, List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        var (status, resolved) = AdvanceStubNamesStreamer(dbSlice, slot, opener, u, ref sliceBytes, token);
        if (status == BlockOutcome.YieldForNames) return BlockOutcome.YieldForNames;
        if (status == BlockOutcome.Damaged) return BlockOutcome.Damaged;
        if (resolved is null) return BlockOutcome.Ok; // u.Skipped / replaced generation

        u.DiskShapes = resolved.Shapes;
        if (pending.NeedsDottedParentCheck)
        {
            var mayMatch = false;
            foreach (var parentId in resolved.Entries.Keys)
            {
                if (resolved.TextMayMatch(parentId, schema: false, namesPreFilter) || resolved.TextMayMatch(parentId, schema: true, namesPreFilter))
                {
                    mayMatch = true;
                    break;
                }
            }
            if (!mayMatch) { BlocksPreFilterSkipped++; return BlockOutcome.Ok; }
        }

        // Re-read this single ChildNames block ONCE now that the compact resolved parent entries are ready.
        using var cmd = dbSlice.Command(IndexDbSql.SelectChildNamesStream);
        cmd.Parameters.AddWithValue("@unit", u.UnitId);
        cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
        cmd.Parameters.AddWithValue("@from", (long)pending.BlockNo);
        cmd.Parameters.AddWithValue("@count", 1L);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read() || !TryReadInt64(reader, 0, out var readBlockNo) || readBlockNo != pending.BlockNo)
        {
            SkipMissingBlock(dbSlice, u);
            return BlockOutcome.Ok;
        }
        var blobLen = ReadBlobIntoScratch(dbSlice, "unit_child_names", reader, 1, 2, 3, IndexStore.MostSealedBlock, slot.BufferA);
        if (blobLen < 0) return BlockOutcome.Damaged;
        sliceBytes += blobLen;
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.ChildNames, pending.BlockNo, slot.BufferA, blobLen, out var plainLen))
            return BlockOutcome.Damaged;
        BytesDecrypted += plainLen;
        if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out var inPlace))
            return BlockOutcome.Damaged;

        var raw = slot.Scratch.AsSpan(rawOffset, rawLen);
        if (!TryParseChildNamesHeader(raw, u.Summary!.Objects, out var first, out var n, out var m, out var strOffsets, out var strLengths, out var strForms, out _))
            return BlockOutcome.Damaged;
        return DecodeAndMatchChildNamesBlock(raw, first, n, m, strOffsets, strLengths, strForms, u, null, resolved, resolved.Shapes, slot, rawInFirstHalf: inPlace, batchHits, ref totalAdded, token)
            ? BlockOutcome.Ok : BlockOutcome.Damaged;
    }

    private enum BlockOutcome { Ok, YieldForNames, Damaged }

    private bool TryParseChildNamesHeader(ReadOnlySpan<byte> raw, int summaryObjects, out int first, out int n, out int m,
        out int[] strOffsets, out int[] strLengths, out byte[] strForms, out bool mayMatch)
    {
        first = n = m = 0;
        strOffsets = [];
        strLengths = [];
        strForms = [];
        mayMatch = !namesPreFilter.Active;
        if (raw.Length < 12) return false;
        first = BinaryPrimitives.ReadInt32LittleEndian(raw);
        n = BinaryPrimitives.ReadInt32LittleEndian(raw[4..]);
        if (first < 0 || n <= 0 || (long)first + n > summaryObjects || (long)n * 27L > raw.Length - 12L) return false;
        var strTableOffset = 8 + n * 27;
        m = BinaryPrimitives.ReadInt32LittleEndian(raw[strTableOffset..]);
        if (m <= 0 || (long)m * 10L > raw.Length - (strTableOffset + 4L)) return false;

        strOffsets = new int[m];
        strLengths = new int[m];
        strForms = new byte[m];
        var pos = strTableOffset + 4;
        for (var i = 0; i < m; i++)
        {
            if (pos > raw.Length - 10) return false;
            pos += 5; // globalId (4) + use (1)
            var form = raw[pos++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]);
            pos += 4;
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || len > raw.Length - pos) return false;
            strForms[i] = form;
            strOffsets[i] = pos;
            strLengths[i] = len;
            if (!mayMatch)
            {
                if (form == 1) mayMatch = true; // Raw UTF-16 bypasses pre-filter.
                else if (namesPreFilter.MayMatchUtf8(raw.Slice(pos, len))) mayMatch = true;
            }
            pos += len;
        }
        return pos == raw.Length;
    }

    private BlockOutcome ScanChildNamesBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int blockNo, int blobLen, IndexTierLease? namesLease, ref InSlotStubNames? sliceStubNames, ref long sliceBytes,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.ChildNames, blockNo, slot.BufferA, blobLen, out var plainLen))
            return BlockOutcome.Damaged;
        BytesDecrypted += plainLen;
        if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out var inPlace))
            return BlockOutcome.Damaged;
        if (sliceStubNames is not null && rawOffset + rawLen > sliceStubNames.RawOffset)
            sliceStubNames = null;

        var raw = slot.Scratch.AsSpan(rawOffset, rawLen);
        if (!TryParseChildNamesHeader(raw, u.Summary!.Objects, out var first, out var n, out var m, out var strOffsets, out var strLengths, out var strForms, out var localMayMatch))
            return BlockOutcome.Damaged;
        var mayMatch = localMayMatch || u.DbNameMatchesPreFilter;

        var ownerOffset = 8 + n * 3;
        // Dotted or regex searches: check parent entries' names and schemas so e.g. Customers.Id or ^Sales is never dropped!
        if (!mayMatch && (dotted || query.Regex))
        {
            if (namesLease is not null)
            {
                var table = namesLease.Table;
                var lastOwner = -1;
                for (var item = 0; item < n; item++)
                {
                    var owner = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(ownerOffset + item * 4, 4));
                    if (owner == lastOwner) continue;
                    lastOwner = owner;
                    if ((uint)owner < (uint)table.NamesCount
                        && (namesPreFilter.MatchesString(table.Name(owner)) || namesPreFilter.MatchesString(table.Schema(owner))))
                    {
                        mayMatch = true;
                        break;
                    }
                }
            }
            else
            {
                return ResolveStubChildNamesBlock(dbSlice, slot, opener, u, blockNo, rawOffset, rawLen, inPlace, first, n, m, strOffsets, strLengths, strForms,
                    needsDottedParentCheck: true, ref sliceStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
            }
        }

        if (!mayMatch)
        {
            BlocksPreFilterSkipped++;
            return BlockOutcome.Ok;
        }

        if (namesLease is null)
        {
            return ResolveStubChildNamesBlock(dbSlice, slot, opener, u, blockNo, rawOffset, rawLen, inPlace, first, n, m, strOffsets, strLengths, strForms,
                needsDottedParentCheck: false, ref sliceStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
        }

        IReadOnlyList<ObjectShapes.Shape> diskShapes;
        if (u.DiskShapes is not null) diskShapes = u.DiskShapes;
        else if (u.Unit.Loaded) diskShapes = namesLease.Table.Shapes;
        else
        {
            // Keep raw in the second half while reading block 0 shapes in the first half (zero heap copy when raw <= 3.5 MiB).
            var savedAt = ColdSearchPool.HalfScratchBytes;
            if (rawLen <= ColdSearchPool.HalfScratchBytes)
            {
                if (rawOffset != savedAt) Buffer.BlockCopy(slot.Scratch, rawOffset, slot.Scratch, savedAt, rawLen);
                var loadedShapes = LoadDiskShapesFromBlock0(dbSlice, slot, opener, u, maxTempBytes: ColdSearchPool.HalfScratchBytes, ref sliceBytes);
                if (loadedShapes is null) return TrySkipNewer(dbSlice, u) ? BlockOutcome.Ok : BlockOutcome.Damaged;
                u.DiskShapes = loadedShapes;
                return DecodeAndMatchChildNamesBlock(slot.Scratch.AsSpan(savedAt, rawLen), first, n, m, strOffsets, strLengths, strForms,
                    u, namesLease, null, loadedShapes, slot, rawInFirstHalf: false, batchHits, ref totalAdded, token)
                    ? BlockOutcome.Ok : BlockOutcome.Damaged;
            }
            var rawCopy = raw.ToArray();
            var fallbackShapes = LoadDiskShapesFromBlock0(dbSlice, slot, opener, u, maxTempBytes: ColdSearchPool.SlotScratchBytes, ref sliceBytes);
            if (fallbackShapes is null) return TrySkipNewer(dbSlice, u) ? BlockOutcome.Ok : BlockOutcome.Damaged;
            u.DiskShapes = fallbackShapes;
            return DecodeAndMatchChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, u, namesLease, null, fallbackShapes, slot, rawInFirstHalf: false, batchHits, ref totalAdded, token)
                ? BlockOutcome.Ok : BlockOutcome.Damaged;
        }

        return DecodeAndMatchChildNamesBlock(raw, first, n, m, strOffsets, strLengths, strForms, u, namesLease, null, diskShapes, slot, rawInFirstHalf: inPlace, batchHits, ref totalAdded, token)
            ? BlockOutcome.Ok : BlockOutcome.Damaged;
    }

    private BlockOutcome ResolveStubChildNamesBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int blockNo, int rawOffset, int rawLen, bool inPlace, int first, int n, int m, int[] strOffsets, int[] strLengths, byte[] strForms,
        bool needsDottedParentCheck, ref InSlotStubNames? sliceStubNames, ref long sliceBytes, List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        var ownerOffset = 8 + n * 3;
        var summary = u.Summary!;
        var totalNamesBlocks = summary.Blocks[(int)IndexSection.Names];
        var expectedNamesRaw = summary.RawBytes[(int)IndexSection.Names];
        if (totalNamesBlocks <= 0 || expectedNamesRaw < 0 || expectedNamesRaw > (long)totalNamesBlocks * IndexUnitCodec.MaxBlockBytes)
            return BlockOutcome.Damaged;

        // Fast in-slot path: ChildNames block fits in [4 MiB..4.5 MiB] and Names fits in [4.5 MiB..8 MiB] within <= MaxNamesBlocksPerSlice blocks.
        if (sliceStubNames is not null && sliceStubNames.RawOffset == InSlotNamesChildOffset && rawOffset + rawLen <= InSlotNamesChildOffset)
        {
            return MatchStubChildNamesInPlace(slot.Scratch.AsSpan(rawOffset, rawLen), first, n, m, strOffsets, strLengths, strForms,
                needsDottedParentCheck, u, sliceStubNames, slot, rawInFirstHalf: inPlace, batchHits, ref totalAdded, token);
        }

        if (rawLen <= 512 * 1024 && expectedNamesRaw <= InSlotNamesChildCapacity && totalNamesBlocks <= MaxNamesBlocksPerSlice)
        {
            var childOffset = ColdSearchPool.HalfScratchBytes;
            if (rawOffset != childOffset) Buffer.BlockCopy(slot.Scratch, rawOffset, slot.Scratch, childOffset, rawLen);
            var loaded = LoadInSlotStubNames(dbSlice, slot, opener, u, InSlotNamesChildOffset, InSlotNamesChildCapacity, ref sliceStubNames, ref sliceBytes, token);
            if (loaded is null) return BlockOutcome.Ok; // u.Skipped already set
            u.DiskShapes = loaded.Shapes;
            return MatchStubChildNamesInPlace(slot.Scratch.AsSpan(childOffset, rawLen), first, n, m, strOffsets, strLengths, strForms,
                needsDottedParentCheck, u, loaded, slot, rawInFirstHalf: false, batchHits, ref totalAdded, token);
        }

        // Streaming needed-entries path (zero RawCopy / zero MemoryStream across slices!):
        sliceStubNames = null;
        var raw = slot.Scratch.AsSpan(rawOffset, rawLen);
        var neededParents = new HashSet<int>();
        var lastOwner = -1;
        for (var item = 0; item < n; item++)
        {
            var owner = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(ownerOffset + item * 4, 4));
            if (owner == lastOwner || owner < 0) continue;
            lastOwner = owner;
            neededParents.Add(owner);
        }
        u.NamesStreamer = new StubNamesStreamer(summary, neededParents, captureChildDates: true);
        u.PendingChild = new PendingChildResolution(blockNo, needsDottedParentCheck);
        var outcome = ResumePendingChildNamesBlock(dbSlice, slot, opener, u, u.PendingChild, ref sliceBytes, batchHits, ref totalAdded, token);
        if (outcome != BlockOutcome.YieldForNames) u.PendingChild = null;
        return outcome;
    }

    private BlockOutcome MatchStubChildNamesInPlace(ReadOnlySpan<byte> raw, int first, int n, int m, int[] strOffsets, int[] strLengths, byte[] strForms,
        bool needsDottedParentCheck, ScanUnit u, IStubNamesView stubNames, ColdSearchSlot slot, bool rawInFirstHalf,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        if (needsDottedParentCheck)
        {
            var ownerOffset = 8 + n * 3;
            var mayMatch = false;
            var lastOwner = -1;
            for (var item = 0; item < n; item++)
            {
                var owner = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(ownerOffset + item * 4, 4));
                if (owner == lastOwner) continue;
                lastOwner = owner;
                if (stubNames.TextMayMatch(owner, schema: false, namesPreFilter) || stubNames.TextMayMatch(owner, schema: true, namesPreFilter))
                {
                    mayMatch = true;
                    break;
                }
            }
            if (!mayMatch) { BlocksPreFilterSkipped++; return BlockOutcome.Ok; }
        }
        u.DiskShapes = stubNames.Shapes;
        return DecodeAndMatchChildNamesBlock(raw, first, n, m, strOffsets, strLengths, strForms, u, null, stubNames, stubNames.Shapes, slot, rawInFirstHalf, batchHits, ref totalAdded, token)
            ? BlockOutcome.Ok : BlockOutcome.Damaged;
    }

    private bool DecodeAndMatchChildNamesBlock(ReadOnlySpan<byte> raw, int first, int n, int m, int[] strOffsets, int[] strLengths, byte[] strForms,
        ScanUnit u, IndexTierLease? namesLease, IStubNamesView? stubNames, IReadOnlyList<ObjectShapes.Shape> diskShapes, ColdSearchSlot slot, bool rawInFirstHalf,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        BlocksDecoded++;
        var shapes = diskShapes;
        var kept = query.Kinds is null ? null : shapes.Select(query.Keeps).ToArray();
        var decodedStrings = new string?[m];
        string GetLocal(int idx, ReadOnlySpan<byte> buf) => decodedStrings[idx] ??= DecodeTextBytes(strForms[idx], buf.Slice(strOffsets[idx], strLengths[idx]));

        var ownerOff = 8 + n * 3;
        var nameOff = ownerOff + n * 4;
        var schemaOff = nameOff + n * 4;
        var defOff = schemaOff + n * 4;
        var modOff = defOff + n * 4;
        var typeOff = modOff + n * 4;

        var bq = u.Kind == IndexUnitKind.Dataset;
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent or IndexUnitKind.Ssis ? null : u.Unit.Database;
        // Pick a scratch slice that NEVER aliases raw (nor InSlotStubNames at InSlotNamesChildOffset).
        var nameScratch = stubNames is InSlotStubNames
            ? rawInFirstHalf
                ? ColdSearchSlot.TailNameScratch(slot.Scratch.AsSpan(ColdSearchPool.BufferABytes, InSlotNamesChildOffset - ColdSearchPool.BufferABytes))
                : ColdSearchSlot.TailNameScratch(slot.Scratch.AsSpan(0, InSlotNamesTempBytes))
            : ColdSearchSlot.TailNameScratch(rawInFirstHalf ? slot.BufferB : slot.Scratch.AsSpan(0, ColdSearchPool.HalfScratchBytes));
        var childDates = namesLease is not null
            ? namesLease.Table.Dates
            : stubNames is InSlotStubNames inSlot ? inSlot.Dates : (stubNames as ResolvedStubNames)?.ChildDates;

        for (var item = 0; item < n; item++)
        {
            if ((item & 255) == 0) token.ThrowIfCancellationRequested();
            var at = first + item;
            if (u.HotScannedEntries > 0 && at < u.HotScannedEntries) continue;
            var shapeId = BinaryPrimitives.ReadUInt16LittleEndian(raw.Slice(8 + item * 3 + 1, 2));
            if (shapeId >= shapes.Count) return false;
            if (kept is not null && !kept[shapeId]) continue;

            var parent = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(ownerOff + item * 4, 4));
            var localName = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(nameOff + item * 4, 4));
            var localSchema = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(schemaOff + item * 4, 4));
            var localType = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(typeOff + item * 4, 4));
            var modVal = BinaryPrimitives.ReadUInt32LittleEndian(raw.Slice(modOff + item * 4, 4));
            if ((uint)localName >= (uint)m) return false;

            var name = GetLocal(localName, raw);
            var schema = localSchema >= 0 && localSchema < m ? GetLocal(localSchema, raw) : null;
            string? parentKind = null, parentSchema = null, parentName = null, parentFolder = null;
            ViaRefDto? via = null;
            if (parent >= 0)
            {
                if (namesLease is not null)
                {
                    var table = namesLease.Table;
                    if ((uint)parent >= (uint)table.NamesCount) return false;
                    parentKind = table.Kind(parent);
                    parentSchema = table.Schema(parent);
                    parentName = table.Name(parent);
                    parentFolder = table.Folder(parent);
                    var viaIdx = table.Via(parent);
                    if (viaIdx >= 0) via = new ViaRefDto(table.Schema(viaIdx)!, table.Name(viaIdx), table.Folder(viaIdx));
                }
                else if (stubNames is not null)
                {
                    if (!stubNames.TryGetEntry(parent, out var pData)) return false;
                    var pShape = shapes[pData.Shape];
                    parentKind = pShape.Kind;
                    parentSchema = stubNames.GetSchema(parent);
                    parentName = stubNames.GetName(parent);
                    parentFolder = pShape.Folder;
                    var viaIdx = pData.Owner;
                    if (viaIdx >= 0 && stubNames.TryGetEntry(viaIdx, out var vData) && stubNames.GetSchema(viaIdx) is { } vSchema)
                        via = new ViaRefDto(vSchema, stubNames.GetName(viaIdx), shapes[vData.Shape].Folder);
                }
            }

            var label = BuildLabel(name, schema, parentSchema, parentName);
            if (!IndexSearch.MatchNameParts(unitDb, name, schema, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                out var rank, out _, out var from, out var span, out var approximate))
                continue;

            (u.ColdChildrenMatched ??= []).Add(at);
            var shape = shapes[shapeId];
            var colType = bq && shape.Kind == "bqColumn" && localType >= 0 && localType < m ? GetLocal(localType, raw) : null;
            var modified = FormatModified(modVal, at, childDates);
            var patchKey = u.ScanDefinitions ? new SearchHitKey(u.Unit.Key, u.Stamp, at) : null;
            var hit = BuildHit(bq, unitDb, shape, name, schema, parentKind, parentSchema, parentName, parentFolder, label,
                [from, span], modified, null, via, approximate, colType, null, patchKey, rank == 0);
            EmitColdHit(u, at, hit, batchHits, ref totalAdded);
        }
        return true;
    }

    // ---- Per-unit Cold Definitions scanning ----

    private readonly record struct DefRecord(int Id, byte Use, byte Form, int Chars, int Bytes, int FrameBytes, int OwnerStart, int OwnerCount, int PayloadOffset, int PayloadLength);
    private readonly record struct DefOwner(int Entry, bool Detail, string? ChildName, ushort ChildShape, int ChildParent);
    private sealed record PendingDefinitionsBlock(List<(DefRecord Record, DefinitionMatch? ModuleMatch, DefinitionMatch? RawMatch)> Matched, List<DefOwner> Owners);

    private bool ScanUnitDefinitionsStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        IndexTierLease? namesLease, ref InSlotStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        if (u.PendingDefBlock is { } pending)
        {
            if (!budgetLeft()) return false;
            var outcome = EmitMatchedDefinitions(dbSlice, slot, opener, u, pending.Matched, pending.Owners, namesLease, ref sliceStubNames, ref sliceBytes, batchHits, batchPatches, ref totalAdded, token);
            if (outcome == BlockOutcome.YieldForNames) return false;
            u.PendingDefBlock = null;
            if (outcome == BlockOutcome.Damaged)
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                return true;
            }
            if (u.Skipped) return true;
            u.NextBlock++;
            if (!budgetLeft()) return false;
        }

        var totalBlocks = u.Summary!.Blocks[(int)IndexSection.Definitions];
        var records = new List<DefRecord>();
        var owners = new List<DefOwner>();

        while (u.NextBlock < totalBlocks)
        {
            if (!budgetLeft()) return false;
            using var cmd = dbSlice.Command(IndexDbSql.SelectPartsStream);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@section", (long)IndexSection.Definitions);
            cmd.Parameters.AddWithValue("@from", (long)u.NextBlock);
            cmd.Parameters.AddWithValue("@count", (long)PerUnitBlockBatchLimit);
            using var reader = cmd.ExecuteReader();
            var rows = 0;
            while (reader.Read())
            {
                rows++;
                if (!TryReadInt64(reader, 0, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                var blockNo = (int)blockNoLong;
                if (blockNo != u.NextBlock)
                {
                    SkipMissingBlock(dbSlice, u);
                    return true;
                }
                // Drop any prior in-slot stub Names reference because reading this Definitions block reuses slot.Scratch.
                sliceStubNames = null;
                var blobLen = ReadBlobIntoScratch(dbSlice, "parts", reader, 1, 2, 3, IndexStore.MostSealedBlock, slot.BufferA);
                if (blobLen < 0)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                sliceBytes += blobLen;
                var outcome = ScanDefinitionsBlock(dbSlice, slot, opener, u, blockNo, blobLen, namesLease, ref sliceStubNames, ref sliceBytes, records, owners, batchHits, batchPatches, ref totalAdded, token);
                if (outcome == BlockOutcome.YieldForNames) return false;
                if (outcome == BlockOutcome.Damaged)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                if (u.Skipped) return true;
                u.NextBlock++;
                if (!budgetLeft()) return false;
            }
            if (rows == 0)
            {
                SkipMissingBlock(dbSlice, u);
                return true;
            }
        }
        return true;
    }

    private BlockOutcome ScanDefinitionsBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int blockNo, int blobLen, IndexTierLease? namesLease, ref InSlotStubNames? sliceStubNames, ref long sliceBytes,
        List<DefRecord> records, List<DefOwner> owners, List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.Definitions, blockNo, slot.BufferA, blobLen, out var plainLen))
            return BlockOutcome.Damaged;
        BytesDecrypted += plainLen;
        if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out var inPlace))
            return BlockOutcome.Damaged;
        if (sliceStubNames is not null && rawOffset + rawLen > sliceStubNames.RawOffset)
            sliceStubNames = null;

        // Ensure raw block sits at the start of Scratch (BufferA region) so BufferB is free for per-text work.
        int blockStart;
        if (inPlace)
        {
            blockStart = rawOffset; // 5
        }
        else
        {
            // Compressed Definitions block (rare / bench): move unpacked block (<= 4 MiB) to offset 0 so BufferB is free.
            Buffer.BlockCopy(slot.Scratch, rawOffset, slot.Scratch, 0, rawLen);
            blockStart = 0;
        }

        var raw = slot.Scratch.AsSpan(blockStart, rawLen);
        if (raw.Length < 4) return BlockOutcome.Damaged;
        var n = BinaryPrimitives.ReadInt32LittleEndian(raw);
        if (n <= 0) return BlockOutcome.Damaged;

        records.Clear();
        owners.Clear();
        var pos = 4;
        for (var i = 0; i < n; i++)
        {
            if (pos > raw.Length - 18) return BlockOutcome.Damaged;
            var id = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var use = raw[pos++];
            var form = raw[pos++];
            var chars = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var bytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var frameBytes = 0;
            if (form == 3)
            {
                if (pos > raw.Length - 4) return BlockOutcome.Damaged;
                frameBytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                if (frameBytes <= 0) return BlockOutcome.Damaged;
            }
            if (pos > raw.Length - 4) return BlockOutcome.Damaged;
            var ownerCount = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            if (ownerCount < 0 || form > 3 || chars < 0 || chars > IndexFileLimits.TextChars || bytes < 0) return BlockOutcome.Damaged;
            var ownerStart = owners.Count;
            for (var j = 0; j < ownerCount; j++)
            {
                if (pos > raw.Length - 5) return BlockOutcome.Damaged;
                var entry = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                var detail = raw[pos++];
                if (detail > 1) return BlockOutcome.Damaged;
                if (detail == 0)
                {
                    owners.Add(new DefOwner(entry, false, null, 0, -1));
                }
                else
                {
                    if (pos > raw.Length - 5) return BlockOutcome.Damaged;
                    var textForm = raw[pos++];
                    var textBytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                    if (textForm > 1 || textBytes < 0 || (textForm == 1 && (textBytes & 1) != 0) || (long)raw.Length - pos < 6L + textBytes) return BlockOutcome.Damaged;
                    var childName = DecodeTextBytes(textForm, raw.Slice(pos, textBytes));
                    pos += textBytes;
                    var childShape = BinaryPrimitives.ReadUInt16LittleEndian(raw[pos..]); pos += 2;
                    var childParent = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                    owners.Add(new DefOwner(entry, true, childName, childShape, childParent));
                }
            }
            long payloadLenLong = form == 3 ? (long)frameBytes + IndexFileContainer.Padding((uint)bytes, (uint)frameBytes) : bytes;
            if (payloadLenLong < 0 || payloadLenLong > int.MaxValue) return BlockOutcome.Damaged;
            records.Add(new DefRecord(id, use, form, chars, bytes, frameBytes, ownerStart, ownerCount, 0, (int)payloadLenLong));
        }

        // Compute payload offsets and validate total block length (subtraction form prevents int overflow).
        for (var i = 0; i < records.Count; i++)
        {
            var r = records[i];
            if (r.PayloadLength < 0 || r.PayloadLength > raw.Length - pos) return BlockOutcome.Damaged;
            records[i] = r with { PayloadOffset = pos };
            pos += r.PayloadLength;
        }
        if (pos != raw.Length) return BlockOutcome.Damaged;

        var rawEndAligned = (blockStart + rawLen + 7) & ~7;
        // Collect matched records first so if a stub-only unit needs Names resolution (which reuses slot.Scratch),
        // we don't clobber raw while still reading remaining records of this block!
        List<(DefRecord Record, DefinitionMatch? ModuleMatch, DefinitionMatch? RawMatch)>? matchedRecords = null;

        for (var i = 0; i < records.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            var r = records[i];
            if (r.OwnerCount == 0) continue;

            // Fast shape skip when Names is hot: if no owner's kind passes query.Kinds, skip decompressing!
            if (namesLease is not null && query.Kinds is not null)
            {
                var anyKept = false;
                var table = namesLease.Table;
                var detailShapes = u.DiskShapes ?? (u.Unit.Loaded ? table.Shapes : null);
                for (var o = r.OwnerStart; o < r.OwnerStart + r.OwnerCount; o++)
                {
                    var ow = owners[o];
                    if (ow.Detail)
                    {
                        if (detailShapes is null || (ow.ChildShape < detailShapes.Count && query.Keeps(detailShapes[ow.ChildShape]))) { anyKept = true; break; }
                    }
                    else
                    {
                        var shapeId = (uint)ow.Entry < (uint)table.NamesCount ? table.ShapeOf(ow.Entry) : ushort.MaxValue;
                        if (shapeId < table.Shapes.Count && query.Keeps(table.Shapes[shapeId])) { anyKept = true; break; }
                    }
                }
                if (!anyKept) continue;
            }

            var payload = slot.Scratch.AsSpan(blockStart + r.PayloadOffset, r.PayloadLength);
            ReadOnlySpan<char> textChars;
            Span<char> boundedScratch;

            switch (r.Form)
            {
                case 0: // UTF-8 uncompressed
                    if (!defsPreFilter.MayMatchUtf8(payload)) { BlocksPreFilterSkipped++; continue; }
                    BlocksDecoded++;
                    var dest0 = ColdSearchSlot.FirstHalfChars(slot.BufferB);
                    if (r.Chars > dest0.Length || !ColdSearchSlot.TryUtf8ToChars(payload, dest0, out var c0) || c0 != r.Chars) return BlockOutcome.Damaged;
                    textChars = dest0[..c0];
                    boundedScratch = ColdSearchSlot.SecondHalfChars(slot.BufferB);
                    break;

                case 2: // Raw UTF-16: bypasses UTF-8 pre-filter!
                    BlocksDecoded++;
                    if ((payload.Length & 1) != 0 || payload.Length != r.Chars * 2) return BlockOutcome.Damaged;
                    textChars = MemoryMarshal.Cast<byte, char>(payload);
                    boundedScratch = ColdSearchSlot.FirstHalfChars(slot.BufferB);
                    break;

                case 3: // PackedText zstd frame
                    if (r.FrameBytes <= 0 || r.FrameBytes > payload.Length || payload[r.FrameBytes..].IndexOfAnyExcept((byte)0) >= 0) return BlockOutcome.Damaged;
                    if (r.Bytes > slot.BufferB.Length) return BlockOutcome.Damaged;
                    var utf8Dest = slot.BufferB[..r.Bytes];
                    if (!ZstandardDecoder.TryDecompress(payload[..r.FrameBytes], utf8Dest, out var unpacked) || unpacked != r.Bytes)
                        return BlockOutcome.Damaged;
                    if (!defsPreFilter.MayMatchUtf8(utf8Dest)) { BlocksPreFilterSkipped++; continue; }
                    BlocksDecoded++;

                    // Transcode UTF-8 -> UTF-16 directly into scratch (never overlapping remaining raw records in BufferA).
                    Span<char> charDest;
                    if (records.Count == 1)
                    {
                        // Oversized or single-record block: BufferA is completely free now (headers & owners already parsed!).
                        charDest = ColdSearchSlot.FirstHalfChars(slot.BufferA);
                        boundedScratch = ColdSearchSlot.SecondHalfChars(slot.BufferA);
                    }
                    else if (rawEndAligned + r.Chars * 2 <= ColdSearchPool.BufferABytes)
                    {
                        charDest = MemoryMarshal.Cast<byte, char>(slot.BufferA[rawEndAligned..]);
                        // Once transcoded into BufferA's tail, BufferB is completely free for boundedInput!
                        boundedScratch = ColdSearchSlot.FirstHalfChars(slot.BufferB);
                    }
                    else
                    {
                        // Rare multi-record block with large text: transcode into tail of BufferB if it fits, else fallback.
                        var utf8Aligned = (r.Bytes + 7) & ~7;
                        var remainB = slot.BufferB.Length - utf8Aligned;
                        var freeA = ColdSearchPool.BufferABytes - rawEndAligned;
                        if (r.Chars * 2 <= remainB)
                        {
                            charDest = MemoryMarshal.Cast<byte, char>(slot.BufferB.Slice(utf8Aligned, remainB));
                            // Once utf8Dest is transcoded into BufferB[utf8Aligned..], BufferB[0..utf8Aligned] and BufferA[rawEndAligned..] are disjoint from raw and charDest.
                            boundedScratch = utf8Aligned >= (r.Chars + 2) * 2
                                ? MemoryMarshal.Cast<byte, char>(slot.BufferB[..utf8Aligned])
                                : freeA >= (r.Chars + 2) * 2
                                    ? MemoryMarshal.Cast<byte, char>(slot.BufferA.Slice(rawEndAligned, freeA))
                                    : default;
                        }
                        else
                        {
                            charDest = new char[r.Chars];
                            boundedScratch = default;
                        }
                    }

                    if (r.Chars > charDest.Length || !ColdSearchSlot.TryUtf8ToChars(utf8Dest, charDest, out var c3) || c3 != r.Chars) return BlockOutcome.Damaged;
                    textChars = charDest[..c3];
                    break;

                default:
                    return BlockOutcome.Damaged;
            }

            var prepared = matcher.Prepare(textChars, boundedScratch);
            if (!matcher.FindPrepared(prepared, 0, out var rawFirst, out var rawSize)) continue;

            if (query.IgnoreDeclaration && u.Kind is IndexUnitKind.Database or IndexUnitKind.Server
                && ModuleDeclaration.TryFindNameSpan(textChars, out var skipStart, out var skipEnd))
            {
                var modFirst = rawFirst;
                var modSize = rawSize;
                var modFound = true;
                while (modFound && IndexSearch.IsInsideSpan(modFirst, modSize, skipStart, skipEnd))
                {
                    var advance = modFirst + Math.Max(1, modSize);
                    modFound = advance <= textChars.Length && matcher.FindPrepared(prepared, advance, out modFirst, out modSize);
                }
                DefinitionMatch? modMatch = modFound ? BuildColdDefinitionMatch(textChars, prepared, modFirst, modSize, skipStart, skipEnd, token) : null;

                var mayHaveNonModule = namesLease is null;
                if (!mayHaveNonModule)
                {
                    var table = namesLease!.Table;
                    var detailShapes = u.DiskShapes ?? (u.Unit.Loaded ? table.Shapes : null);
                    for (var o = r.OwnerStart; o < r.OwnerStart + r.OwnerCount; o++)
                    {
                        var ow = owners[o];
                        if (ow.Detail)
                        {
                            if (detailShapes is null || ow.ChildShape >= detailShapes.Count || !ModuleDeclaration.IsModuleKind(detailShapes[ow.ChildShape].Kind)) { mayHaveNonModule = true; break; }
                        }
                        else if ((uint)ow.Entry < (uint)table.NamesCount)
                        {
                            var shapeId = table.ShapeOf(ow.Entry);
                            if (shapeId >= table.Shapes.Count || !ModuleDeclaration.IsModuleKind(table.Shapes[shapeId].Kind)) { mayHaveNonModule = true; break; }
                        }
                    }
                }
                var rawMatch = mayHaveNonModule ? BuildColdDefinitionMatch(textChars, prepared, rawFirst, rawSize, 0, 0, token) : null;
                if (modMatch is null && rawMatch is null) continue;
                (matchedRecords ??= []).Add((r, modMatch, rawMatch));
            }
            else
            {
                var defMatch = BuildColdDefinitionMatch(textChars, prepared, rawFirst, rawSize, 0, 0, token);
                (matchedRecords ??= []).Add((r, defMatch, defMatch));
            }
        }

        if (matchedRecords is null) return BlockOutcome.Ok;
        return EmitMatchedDefinitions(dbSlice, slot, opener, u, matchedRecords, owners, namesLease, ref sliceStubNames, ref sliceBytes, batchHits, batchPatches, ref totalAdded, token);
    }

    private DefinitionMatch BuildColdDefinitionMatch(ReadOnlySpan<char> textChars, ReadOnlySpan<char> prepared, int first, int size, int skipStart, int skipEnd, CancellationToken token)
    {
        var count = 1;
        var next = first + Math.Max(1, size);
        var late = false;
        while (!late && count < limits.MatchesCounted && next <= textChars.Length && matcher.FindPrepared(prepared, next, out var again, out var width))
        {
            if (skipEnd > skipStart && IndexSearch.IsInsideSpan(again, width, skipStart, skipEnd))
            {
                next = again + Math.Max(1, width);
                continue;
            }
            count++;
            next = again + Math.Max(1, width);
            token.ThrowIfCancellationRequested();
            late = totalWatch.Elapsed >= limits.ColdScanBudget;
        }
        var uncounted = late && count < limits.MatchesCounted && next < textChars.Length;
        return IndexSearch.Preview(textChars, first, size, count, limits.PreviewChars, cut: false) with { Uncounted = uncounted ? true : null };
    }

    private BlockOutcome EmitMatchedDefinitions(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        List<(DefRecord Record, DefinitionMatch? ModuleMatch, DefinitionMatch? RawMatch)> matchedRecords, List<DefOwner> owners,
        IndexTierLease? namesLease, ref InSlotStubNames? sliceStubNames, ref long sliceBytes,
        List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        // Resolve Names for stub-only units ONCE per slice without pooling (streaming only needed entries across slices when > MaxNamesBlocksPerSlice or > slot capacity).
        IStubNamesView? stubNames = sliceStubNames;
        if (namesLease is null && stubNames is null)
        {
            var summary = u.Summary!;
            var totalBlocks = summary.Blocks[(int)IndexSection.Names];
            var expectedRaw = summary.RawBytes[(int)IndexSection.Names];
            if (totalBlocks <= 0 || expectedRaw < 0 || expectedRaw > (long)totalBlocks * IndexUnitCodec.MaxBlockBytes)
                return BlockOutcome.Damaged;

            if (u.NamesStreamer is null && totalBlocks <= MaxNamesBlocksPerSlice && expectedRaw <= InSlotNamesFullCapacity)
            {
                stubNames = LoadInSlotStubNames(dbSlice, slot, opener, u, InSlotNamesTempBytes, InSlotNamesFullCapacity, ref sliceStubNames, ref sliceBytes, token);
                if (stubNames is null) return BlockOutcome.Ok; // u.Skipped already set
                u.DiskShapes = stubNames.Shapes;
            }
            else
            {
                if (u.NamesStreamer is null)
                {
                    var needed = new HashSet<int>();
                    foreach (var (r, _, _) in matchedRecords)
                    {
                        for (var o = r.OwnerStart; o < r.OwnerStart + r.OwnerCount; o++)
                        {
                            var ow = owners[o];
                            var entryId = ow.Detail ? ow.ChildParent : ow.Entry;
                            if (entryId >= 0) needed.Add(entryId);
                        }
                    }
                    u.NamesStreamer = new StubNamesStreamer(summary, needed);
                }
                var (status, resolved) = AdvanceStubNamesStreamer(dbSlice, slot, opener, u, ref sliceBytes, token);
                if (status == BlockOutcome.YieldForNames)
                {
                    u.PendingDefBlock ??= new PendingDefinitionsBlock(matchedRecords, [.. owners]);
                    return BlockOutcome.YieldForNames;
                }
                if (status == BlockOutcome.Damaged) return BlockOutcome.Damaged;
                if (resolved is null) return BlockOutcome.Ok; // u.Skipped / replaced generation
                stubNames = resolved;
                u.DiskShapes = resolved.Shapes;
            }
        }

        // Resolve disk shapes if any matched detail child owner needs them on a freshly-built unit.
        IReadOnlyList<ObjectShapes.Shape> diskShapes;
        if (u.DiskShapes is not null) diskShapes = u.DiskShapes;
        else if (stubNames is not null) diskShapes = u.DiskShapes = stubNames.Shapes;
        else if (namesLease is not null && u.Unit.Loaded) diskShapes = namesLease.Table.Shapes;
        else
        {
            var needsDetailShapes = matchedRecords.Any(m =>
            {
                for (var o = m.Record.OwnerStart; o < m.Record.OwnerStart + m.Record.OwnerCount; o++)
                    if (owners[o].Detail) return true;
                return false;
            });
            if (needsDetailShapes)
            {
                var loadedShapes = LoadDiskShapesFromBlock0(dbSlice, slot, opener, u, maxTempBytes: ColdSearchPool.SlotScratchBytes, ref sliceBytes);
                if (loadedShapes is null) return TrySkipNewer(dbSlice, u) ? BlockOutcome.Ok : BlockOutcome.Damaged;
                diskShapes = u.DiskShapes = loadedShapes;
            }
            else
            {
                diskShapes = namesLease!.Table.Shapes;
            }
        }

        var bq = u.Kind == IndexUnitKind.Dataset;
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent or IndexUnitKind.Ssis ? null : u.Unit.Database;
        IReadOnlyList<ObjectShapes.Shape> shapes = diskShapes;
        // Temp region [0..InSlotNamesTempBytes) is always disjoint from InSlotStubNames at [InSlotNamesTempBytes..].
        var nameScratch = ColdSearchSlot.TailNameScratch(slot.Scratch.AsSpan(0, InSlotNamesTempBytes));

        foreach (var (r, moduleMatch, rawMatch) in matchedRecords)
        {
            for (var o = r.OwnerStart; o < r.OwnerStart + r.OwnerCount; o++)
            {
                var ow = owners[o];
                var at = ow.Entry;
                // Skip entries whose definitions were already scanned in RAM during a partial hot phase.
                if (u.HotDefinitionsScanned && u.HotScannedEntries > 0 && at < u.HotScannedEntries) continue;
                if (!ow.Detail)
                {
                    // Names-tier entry owner.
                    ObjectShapes.Shape shape;
                    string name, label;
                    string? schema, parentKind = null, parentSchema = null, parentName = null, parentFolder = null, modified;
                    ViaRefDto? via = null;
                    BigQueryShardsDto? shards = null;
                    bool cut;

                    if (namesLease is not null)
                    {
                        var table = namesLease.Table;
                        if ((uint)at >= (uint)table.NamesCount) continue;
                        shape = table.Shapes[table.ShapeOf(at)];
                        if (!query.Keeps(shape)) continue;
                        name = table.Name(at);
                        schema = table.Schema(at);
                        var parent = table.Parent(at);
                        if (parent >= 0) { parentKind = table.Kind(parent); parentSchema = table.Schema(parent); parentName = table.Name(parent); parentFolder = table.Folder(parent); }
                        label = table.Label(at);
                        var viaIdx = table.Via(at);
                        if (viaIdx >= 0) via = new ViaRefDto(table.Schema(viaIdx)!, table.Name(viaIdx), table.Folder(viaIdx));
                        modified = table.Modified(at)?.ToString("yyyy-MM-ddTHH:mm:ss", CultureInfo.InvariantCulture);
                        shards = namesLease.Facts?.Shards(at);
                        cut = table.DefinitionCut(at);
                    }
                    else
                    {
                        if (!stubNames!.TryGetEntry(at, out var eData)) continue;
                        shape = shapes[eData.Shape];
                        if (!query.Keeps(shape)) continue;
                        name = stubNames.GetName(at);
                        schema = stubNames.GetSchema(at);
                        var isChild = (eData.Flags & ObjectTable.ChildFlag) != 0;
                        var parent = isChild ? eData.Owner : -1;
                        var viaIdx = isChild ? -1 : eData.Owner;
                        if (parent >= 0 && stubNames.TryGetEntry(parent, out var pData))
                        {
                            var pShape = shapes[pData.Shape];
                            parentKind = pShape.Kind;
                            parentSchema = stubNames.GetSchema(parent);
                            parentName = stubNames.GetName(parent);
                            parentFolder = pShape.Folder;
                            viaIdx = pData.Owner;
                        }
                        label = BuildLabel(name, schema, parentSchema, parentName);
                        if (viaIdx >= 0 && stubNames.TryGetEntry(viaIdx, out var vData) && stubNames.GetSchema(viaIdx) is { } vSchema)
                            via = new ViaRefDto(vSchema, stubNames.GetName(viaIdx), shapes[vData.Shape].Folder);
                        modified = FormatModified(eData.Modified, eData.OverflowDate);
                        shards = bq ? eData.Shards : null;
                        cut = (eData.Flags & ObjectTable.CutFlag) != 0;
                    }

                    var selectedMatch = ModuleDeclaration.IsModuleKind(shape.Kind) ? moduleMatch : rawMatch;
                    if (selectedMatch is null) continue;
                    var defMatch = cut ? selectedMatch with { Cut = true } : selectedMatch;

                    // No hit twice: check hot Names (whole rule) or cold Names!
                    var wasHotNames = (u.HotSearched & IndexLedgerTier.Names) != 0 || (u.HotScannedEntries > 0 && at < u.HotScannedEntries);
                    if (wasHotNames)
                    {
                        if (IndexSearch.MatchNameParts(unitDb, name, schema, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                            out _, out _, out _, out _, out _))
                        {
                            if (sentHotKeys.Contains((u.Unit.Key, u.Stamp, at)))
                                batchPatches.Add(new ObjectSearchPatch(new SearchHitKey(u.Unit.Key, u.Stamp, at), defMatch));
                            continue;
                        }
                    }
                    else if (u.ColdNamesMatched is not null && u.ColdNamesMatched.Contains(at))
                    {
                        if (emittedColdRows.Contains((u.Unit.Key, u.Stamp, at)))
                            batchPatches.Add(new ObjectSearchPatch(new SearchHitKey(u.Unit.Key, u.Stamp, at), defMatch));
                        continue;
                    }

                    var hit = BuildHit(bq, unitDb, shape, name, schema, parentKind, parentSchema, parentName, parentFolder, label,
                        null, modified, defMatch, via, false, null, shards, null, false);
                    EmitColdHit(u, at, hit, batchHits, ref totalAdded);
                }
                else
                {
                    // Detail child owner (e.g., computed column): name, shape and parent come from ownership map!
                    if (ow.ChildShape >= shapes.Count) continue;
                    var shape = shapes[ow.ChildShape];
                    if (!query.Keeps(shape)) continue;
                    var name = ow.ChildName!;
                    var parent = ow.ChildParent;
                    string? parentKind = null, parentSchema = null, parentName = null, parentFolder = null;
                    ViaRefDto? via = null;
                    if (parent >= 0)
                    {
                        if (namesLease is not null)
                        {
                            var table = namesLease.Table;
                            if ((uint)parent >= (uint)table.NamesCount) continue;
                            parentKind = table.Kind(parent);
                            parentSchema = table.Schema(parent);
                            parentName = table.Name(parent);
                            parentFolder = table.Folder(parent);
                            var viaIdx = table.Via(parent);
                            if (viaIdx >= 0) via = new ViaRefDto(table.Schema(viaIdx)!, table.Name(viaIdx), table.Folder(viaIdx));
                        }
                        else
                        {
                            if (!stubNames!.TryGetEntry(parent, out var pData)) continue;
                            var pShape = shapes[pData.Shape];
                            parentKind = pShape.Kind;
                            parentSchema = stubNames.GetSchema(parent);
                            parentName = stubNames.GetName(parent);
                            parentFolder = pShape.Folder;
                            var viaIdx = pData.Owner;
                            if (viaIdx >= 0 && stubNames.TryGetEntry(viaIdx, out var vData) && stubNames.GetSchema(viaIdx) is { } vSchema)
                                via = new ViaRefDto(vSchema, stubNames.GetName(viaIdx), shapes[vData.Shape].Folder);
                        }
                    }

                    var label = BuildLabel(name, null, parentSchema, parentName);
                    var selectedMatch = ModuleDeclaration.IsModuleKind(shape.Kind) ? moduleMatch : rawMatch;
                    if (selectedMatch is null) continue;
                    var cut = r.Chars >= limits.DefinitionChars;
                    var defMatch = cut ? selectedMatch with { Cut = true } : selectedMatch;

                    // No hit twice: computed column checked against hot Children OR cold Children!
                    var wasHotChildren = (u.HotSearched & IndexLedgerTier.Children) != 0 || (u.HotScannedEntries > 0 && at < u.HotScannedEntries);
                    if (wasHotChildren)
                    {
                        if (IndexSearch.MatchNameParts(unitDb, name, null, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                            out _, out _, out _, out _, out _))
                        {
                            if (sentHotKeys.Contains((u.Unit.Key, u.Stamp, at)))
                                batchPatches.Add(new ObjectSearchPatch(new SearchHitKey(u.Unit.Key, u.Stamp, at), defMatch));
                            continue;
                        }
                    }
                    else if (u.ColdChildrenMatched is not null && u.ColdChildrenMatched.Contains(at))
                    {
                        if (emittedColdRows.Contains((u.Unit.Key, u.Stamp, at)))
                            batchPatches.Add(new ObjectSearchPatch(new SearchHitKey(u.Unit.Key, u.Stamp, at), defMatch));
                        continue;
                    }

                    var hit = BuildHit(bq, unitDb, shape, name, null, parentKind, parentSchema, parentName, parentFolder, label,
                        null, null, defMatch, via, false, null, null, null, false);
                    EmitColdHit(u, at, hit, batchHits, ref totalAdded);
                }
            }
        }
        return BlockOutcome.Ok;
    }

    // ---- Stub-only Names readers (in-slot scratch or zero-scratch streaming, never pooled) ----

    /// <summary>Assembles a unit's Names blocks directly inside <see cref="ColdSearchSlot.Scratch"/>[<paramref name="destOffset"/>..] without any heap stream copy.</summary>
    private InSlotStubNames? LoadInSlotStubNames(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int destOffset, int destCapacity, ref InSlotStubNames? sliceStubNames, ref long sliceBytes, CancellationToken token)
    {
        if (sliceStubNames is not null && sliceStubNames.RawOffset == destOffset) return sliceStubNames;
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        var written = 0;

        bool AppendNamesBlock(int blockNo, int blobLen)
        {
            BlocksRead++;
            var tempSpan = slot.Scratch.AsSpan(0, destOffset);
            if (!opener.TryOpenInPlace(IndexSection.Names, blockNo, tempSpan, blobLen, out var plainLen)) return false;
            BytesDecrypted += plainLen;
            var unframeStart = (plainLen + 7) & ~7;
            if (unframeStart > destOffset) return false;
            var unframeDest = slot.Scratch.AsSpan(unframeStart, destOffset - unframeStart);
            if (!IndexUnitCodec.TryUnframeInto(tempSpan[..plainLen], unframeDest, out var rawLen, out var inPlace)) return false;
            if (rawLen < 0 || rawLen > destCapacity - written) return false;
            var src = inPlace ? tempSpan.Slice(5, rawLen) : unframeDest[..rawLen];
            src.CopyTo(slot.Scratch.AsSpan(destOffset + written, rawLen));
            written += rawLen;
            return true;
        }

        var readLimit = Math.Min(destOffset, (int)IndexStore.MostSealedNamesBlock);
        if (totalBlocks == 1)
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlockStream);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read()) { SkipMissingBlock(dbSlice, u); return null; }
            var blobLen = ReadBlobIntoScratch(dbSlice, "unit_names", reader, 0, 1, 2, IndexStore.MostSealedNamesBlock, slot.Scratch.AsSpan(0, readLimit));
            if (blobLen < 0 || !AppendNamesBlock(0, blobLen))
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                return null;
            }
            sliceBytes += blobLen;
        }
        else
        {
            var nextBlock = 0;
            while (nextBlock < totalBlocks)
            {
                token.ThrowIfCancellationRequested();
                var batch = Math.Min(MaxNamesBlocksPerSlice, totalBlocks - nextBlock);
                using var cmd = dbSlice.Command(IndexDbSql.SelectPartsStream);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
                cmd.Parameters.AddWithValue("@from", (long)nextBlock);
                cmd.Parameters.AddWithValue("@count", (long)batch);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    if (!TryReadInt64(reader, 0, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue)
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
                        partial = true;
                        return null;
                    }
                    var blockNo = (int)blockNoLong;
                    if (blockNo != nextBlock) { SkipMissingBlock(dbSlice, u); return null; }
                    var blobLen = ReadBlobIntoScratch(dbSlice, "parts", reader, 1, 2, 3, IndexStore.MostSealedNamesBlock, slot.Scratch.AsSpan(0, readLimit));
                    if (blobLen < 0 || !AppendNamesBlock(blockNo, blobLen))
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
                        partial = true;
                        return null;
                    }
                    sliceBytes += blobLen;
                    nextBlock++;
                }
                if (rows == 0) { SkipMissingBlock(dbSlice, u); return null; }
            }
        }

        var parsed = InSlotStubNames.Parse(slot.Scratch, destOffset, written, summary);
        if (parsed is null)
        {
            store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
            u.Skipped = true;
            partial = true;
            return null;
        }
        sliceStubNames = parsed;
        return parsed;
    }

    /// <summary>Advances <see cref="ScanUnit.NamesStreamer"/> by up to <see cref="MaxNamesBlocksPerSlice"/> blocks using only <see cref="ColdSearchSlot.Scratch"/> (zero raw buffers retained between slices).</summary>
    private (BlockOutcome Status, ResolvedStubNames? Resolved) AdvanceStubNamesStreamer(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot,
        IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u, ref long sliceBytes, CancellationToken token)
    {
        var streamer = u.NamesStreamer!;
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        if (totalBlocks <= 0) return (BlockOutcome.Damaged, null);

        var readThisSlice = 0;
        while (!streamer.Finished && readThisSlice < MaxNamesBlocksPerSlice)
        {
            token.ThrowIfCancellationRequested();
            if (totalBlocks == 1)
            {
                using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlockStream);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                using var reader = cmd.ExecuteReader();
                if (!reader.Read()) { SkipMissingBlock(dbSlice, u); u.NamesStreamer = null; return (BlockOutcome.Ok, null); }
                var blobLen = ReadBlobIntoScratch(dbSlice, "unit_names", reader, 0, 1, 2, IndexStore.MostSealedNamesBlock, slot.BufferA);
                if (blobLen < 0) return (BlockOutcome.Damaged, null);
                sliceBytes += blobLen;
                BlocksRead++;
                if (!opener.TryOpenInPlace(IndexSection.Names, 0, slot.BufferA, blobLen, out var plainLen)) return (BlockOutcome.Damaged, null);
                BytesDecrypted += plainLen;
                if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out _)) return (BlockOutcome.Damaged, null);
                streamer.NextBlock = 1;
                readThisSlice++;
                if (!streamer.FeedBlock(slot.Scratch.AsSpan(rawOffset, rawLen), isLastBlock: true)) return (BlockOutcome.Damaged, null);
            }
            else
            {
                var batch = Math.Min(MaxNamesBlocksPerSlice - readThisSlice, totalBlocks - streamer.NextBlock);
                using var cmd = dbSlice.Command(IndexDbSql.SelectPartsStream);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
                cmd.Parameters.AddWithValue("@from", (long)streamer.NextBlock);
                cmd.Parameters.AddWithValue("@count", (long)batch);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    if (!TryReadInt64(reader, 0, out var blockNoLong) || blockNoLong < 0 || blockNoLong > int.MaxValue) return (BlockOutcome.Damaged, null);
                    var blockNo = (int)blockNoLong;
                    if (blockNo != streamer.NextBlock) { SkipMissingBlock(dbSlice, u); u.NamesStreamer = null; return (BlockOutcome.Ok, null); }
                    var blobLen = ReadBlobIntoScratch(dbSlice, "parts", reader, 1, 2, 3, IndexStore.MostSealedNamesBlock, slot.BufferA);
                    if (blobLen < 0) return (BlockOutcome.Damaged, null);
                    sliceBytes += blobLen;
                    BlocksRead++;
                    if (!opener.TryOpenInPlace(IndexSection.Names, blockNo, slot.BufferA, blobLen, out var plainLen)) return (BlockOutcome.Damaged, null);
                    BytesDecrypted += plainLen;
                    if (!TryUnframeInSlot(slot, plainLen, out var rawOffset, out var rawLen, out _)) return (BlockOutcome.Damaged, null);
                    var isLast = blockNo == totalBlocks - 1;
                    streamer.NextBlock = blockNo + 1;
                    readThisSlice++;
                    if (!streamer.FeedBlock(slot.Scratch.AsSpan(rawOffset, rawLen), isLast)) return (BlockOutcome.Damaged, null);
                    if (streamer.Finished || readThisSlice >= MaxNamesBlocksPerSlice) break;
                }
                if (rows == 0) { SkipMissingBlock(dbSlice, u); u.NamesStreamer = null; return (BlockOutcome.Ok, null); }
            }
        }

        if (!streamer.Finished) return (BlockOutcome.YieldForNames, null);
        var result = streamer.BuildResult();
        u.NamesStreamer = null;
        return (BlockOutcome.Ok, result);
    }

    private static bool TryUnframeInSlot(ColdSearchSlot slot, int plainLen, out int rawOffset, out int rawLen, out bool inPlace)
    {
        var dest = slot.UnframeDestFor(plainLen, out var destStart);
        var payload = slot.Scratch.AsSpan(0, plainLen);
        if (IndexUnitCodec.TryUnframeInto(payload, dest, out rawLen, out inPlace))
        {
            rawOffset = inPlace ? 5 : destStart;
            return true;
        }
        // Handle the theoretical 4-byte edge where a codec==1 block has plainLen in [4 MiB+1..4 MiB+4] and rawLen > Scratch.Length - plainLen.
        if (plainLen > ColdSearchPool.HalfScratchBytes && plainLen >= 9 && payload[0] == 1)
        {
            var raw = BinaryPrimitives.ReadUInt32LittleEndian(payload[1..]);
            if (raw is > 0 and <= IndexUnitCodec.MaxBlockBytes && raw > (uint)dest.Length)
            {
                var temp = new byte[raw];
                if (IndexUnitCodec.TryUnframeInto(payload, temp, out rawLen, out _))
                {
                    Buffer.BlockCopy(temp, 0, slot.Scratch, 0, rawLen);
                    rawOffset = 0;
                    inPlace = true;
                    return true;
                }
            }
        }
        rawOffset = 0;
        rawLen = 0;
        inPlace = false;
        return false;
    }

    /// <summary>Reads only the compact disk shape table from the prefix of Names block 0 (for freshly-built units whose hot Names table uses ObjectShapes.Snapshot).</summary>
    private ObjectShapes.Shape[]? LoadDiskShapesFromBlock0(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u, int maxTempBytes, ref long sliceBytes)
    {
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        if (totalBlocks <= 0) return null;
        var tempCap = Math.Min(maxTempBytes, (int)IndexStore.MostSealedNamesBlock);
        int blobLen;
        if (totalBlocks == 1)
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlockStream);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read()) return null;
            blobLen = ReadBlobIntoScratch(dbSlice, "unit_names", reader, 0, 1, 2, IndexStore.MostSealedNamesBlock, slot.Scratch.AsSpan(0, tempCap));
        }
        else
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectPartsStream);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
            cmd.Parameters.AddWithValue("@from", 0L);
            cmd.Parameters.AddWithValue("@count", 1L);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read() || !TryReadInt64(reader, 0, out var blockNo) || blockNo != 0) return null;
            blobLen = ReadBlobIntoScratch(dbSlice, "parts", reader, 1, 2, 3, IndexStore.MostSealedNamesBlock, slot.Scratch.AsSpan(0, tempCap));
        }
        if (blobLen < 0) return null;
        sliceBytes += blobLen;
        BlocksRead++;
        var tempSpan = slot.Scratch.AsSpan(0, maxTempBytes);
        if (!opener.TryOpenInPlace(IndexSection.Names, 0, tempSpan, blobLen, out var plainLen)) return null;
        BytesDecrypted += plainLen;
        var destStart = (plainLen + 7) & ~7;
        if (destStart > maxTempBytes) return null;
        var dest = tempSpan[destStart..];
        if (!IndexUnitCodec.TryUnframeInto(tempSpan[..plainLen], dest, out var rawLen, out var inPlace)) return null;
        var raw = inPlace ? tempSpan.Slice(5, rawLen) : dest[..rawLen];
        return ParseDiskShapesPrefix(raw, summary);
    }

    private static ObjectShapes.Shape[]? ParseDiskShapesPrefix(ReadOnlySpan<byte> raw, IndexUnitSummary summary)
    {
        var pos = 0;
        static bool SkipText(ReadOnlySpan<byte> buf, ref int p)
        {
            if (p > buf.Length - 5) return false;
            var form = buf[p++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(buf[p..]); p += 4;
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || len > buf.Length - p) return false;
            p += len;
            return true;
        }
        static bool ReadText(ReadOnlySpan<byte> buf, ref int p, out string value)
        {
            value = "";
            if (p > buf.Length - 5) return false;
            var form = buf[p++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(buf[p..]); p += 4;
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || len > buf.Length - p) return false;
            value = DecodeTextBytes(form, buf.Slice(p, len));
            p += len;
            return true;
        }
        if (pos > raw.Length - 2) return null;
        pos += 2; // unitFlags
        if (!SkipText(raw, ref pos)) return null; // name
        if (summary.Kind == IndexUnitKind.Dataset && !SkipText(raw, ref pos)) return null; // datasetName
        if (pos > raw.Length - 12) return null;
        pos += 12; // modules, cut, leftOut
        if (summary.Kind == IndexUnitKind.Resource)
        {
            if (pos > raw.Length - 25) return null;
            pos += 25;
        }
        if (pos > raw.Length - 4) return null;
        var shapeCount = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
        if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return null;
        var shapes = new ObjectShapes.Shape[shapeCount];
        for (var i = 0; i < shapeCount; i++)
        {
            if (!ReadText(raw, ref pos, out var kind) || !ReadText(raw, ref pos, out var folder) || pos >= raw.Length) return null;
            var hasSub = raw[pos++];
            string? subtype = null;
            if (hasSub == 1) { if (!ReadText(raw, ref pos, out subtype)) return null; }
            else if (hasSub != 0) return null;
            shapes[i] = IndexFileUnit.Shape(kind, folder, subtype);
        }
        return shapes;
    }

    // ---- Hit emission & deduplication ----

    private void EmitColdHit(ScanUnit u, int entry, ObjectSearchHit hit, List<ObjectSearchHit> batchHits, ref int totalAdded)
    {
        var idKey = IndexSearch.HitIdentityKey(hit);
        if (!seenHitKeys.Add(idKey)) return;

        totalAdded++;
        if (!u.UsedRecorded)
        {
            u.UsedRecorded = true;
            store.RecordColdUse(snapshot.Epoch, u.UnitId);
        }

        // Own On disk top-N cap strictly equal to hot cap (coldLimit): never displace already-sent hits.
        if (emittedColdCount < coldLimit)
        {
            batchHits.Add(hit);
            emittedColdCount++;
            if (hit.PatchKey is not null) emittedColdRows.Add((u.Unit.Key, u.Stamp, entry));
        }
    }

    internal static string BuildLabel(string name, string? schema, string? parentSchema, string? parentName) =>
        parentName is not null
            ? (parentSchema is not null ? parentSchema + "." : "") + parentName + "." + (schema is not null ? schema + "." : "") + name
            : schema is not null ? schema + "." + name : name;

    private static string? FormatModified(uint value, int at, IReadOnlyDictionary<int, DateTime>? dates) =>
        FormatModified(value, value == uint.MaxValue && dates is not null && dates.TryGetValue(at, out var found) ? found : null);

    private static string? FormatModified(uint value, DateTime? overflowDate)
    {
        DateTime? dt = value switch
        {
            0 => null,
            uint.MaxValue => overflowDate,
            _ => DateTime.UnixEpoch.AddSeconds(value - 1)
        };
        return dt?.ToString("yyyy-MM-ddTHH:mm:ss", CultureInfo.InvariantCulture);
    }

    internal static ObjectSearchHit BuildHit(bool bigQuery, string? database, ObjectShapes.Shape shape, string name, string? schema,
        string? parentKind, string? parentSchema, string? parentName, string? parentFolder, string label,
        int[]? range, string? modified, DefinitionMatch? definition, ViaRefDto? via, bool approximate,
        string? colType, BigQueryShardsDto? shards, SearchHitKey? patchKey, bool exact)
    {
        ObjectRefDto obj;
        if (bigQuery)
        {
            obj = shape.Kind == "bqDataset"
                ? new ObjectRefDto(shape.Kind, Name: name, Project: database)
                : parentName is not null
                    ? new ObjectRefDto(shape.Kind, Name: name, Project: database, Dataset: parentSchema, Table: parentName)
                    : new ObjectRefDto(shape.Kind, Name: name, Project: database, Dataset: schema);
            via = null;
        }
        else if (shape.Kind.StartsWith("ssis", StringComparison.Ordinal))
        {
            obj = shape.Kind switch
            {
                "ssisFolder" => new ObjectRefDto(shape.Kind, Name: name),
                "ssisProject" or "ssisEnvironment" => new ObjectRefDto(shape.Kind, Name: name, SsisFolder: schema),
                "ssisPackage" => new ObjectRefDto(shape.Kind, Name: name, SsisFolder: parentName is not null ? parentSchema : null, SsisProject: parentName),
                "ssisParameter" => new ObjectRefDto(shape.Kind, Schema: schema, Name: name, SsisFolder: parentName is not null ? parentSchema : null, SsisProject: parentName),
                "ssisEnvironmentVariable" => new ObjectRefDto(shape.Kind, Schema: parentName, Name: name, SsisFolder: parentName is not null ? parentSchema : null),
                _ => new ObjectRefDto(shape.Kind, Name: name)
            };
            via = null;
        }
        else
        {
            obj = new ObjectRefDto(shape.Kind, database, schema, name,
                parentName is not null && parentSchema is not null ? new ParentRefDto(parentKind!, parentSchema, parentName) : null);
        }
        return new ObjectSearchHit(obj, shape.Folder, label, range, modified, definition, shape.Subtype, parentFolder,
            via, approximate ? true : null, colType, shards, patchKey, exact ? true : null);
    }

    private static string DecodeTextBytes(byte form, ReadOnlySpan<byte> bytes) =>
        form == 0 ? Encoding.UTF8.GetString(bytes) : new string(MemoryMarshal.Cast<byte, char>(bytes));

    private static bool TryReadInt64(SqliteDataReader reader, int column, out long value)
    {
        if (reader.IsDBNull(column) || reader.GetFieldType(column) != typeof(long)) { value = 0; return false; }
        value = reader.GetInt64(column);
        return true;
    }

    private static byte[]? BoundedBlob(SqliteDataReader reader, int column, int lengthColumn, long most) =>
        reader.IsDBNull(column) || !TryReadInt64(reader, lengthColumn, out var len) || len < 0 || len > most || reader.GetFieldType(column) != typeof(byte[])
            ? null : (byte[])reader.GetValue(column);

    private static int ReadBlobIntoScratch(IndexDb.IndexDbSlice dbSlice, string table, SqliteDataReader reader,
        int rowidColumn, int lengthColumn, int typeColumn, long most, Span<byte> scratch)
    {
        if (!TryReadInt64(reader, rowidColumn, out var rowid) || !TryReadInt64(reader, lengthColumn, out var len)) return -1;
        if (reader.IsDBNull(typeColumn) || !string.Equals(reader.GetString(typeColumn), "blob", StringComparison.Ordinal)) return -1;
        if (len <= 0 || len > most || len > scratch.Length) return -1;
        return dbSlice.ReadBlob(table, "block", rowid, (int)len, scratch);
    }
}
