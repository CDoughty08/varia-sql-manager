using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Data.Sqlite;

namespace Varia.Backend.Search;

/// <summary>
/// Manages live on-disk cold searches for <see cref="ObjectSearchService"/> (docs/index-tiering-plan.md, Searching cold parts).
/// Live searches exist only for <c>tab:</c> surfaces, are keyed by <c>(connectionId, surface)</c>, capped at 4 per connection
/// (closing oldest), share at most 2 global cold scan slots (each with 8 MiB scratch, granted in arrival order per ~100 ms
/// slice), and end on scan deadline, 10 s idle timer (running only between <c>explorer.search.more</c> calls), explicit
/// <c>explorer.search.close</c>, disconnect, <c>invalidated</c>, or backend disposal.
/// </summary>
internal sealed class ColdSearchManager : IDisposable
{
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
    private const int ScopeChildScanThreshold = 32;
    private const int MaxStubNamesRawBytes = 64 * 1024 * 1024;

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

        // Multi-slice continuation for oversized stub-only Names sections and pending blocks waiting on Names:
        public StubNamesCursor? NamesCursor;
        public PendingChildNamesBlock? PendingChildBlock;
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
        fuzzy = query.Fuzzy && query.Names && !query.Regex ? FuzzyName.Create(query.Text, query.WholeWord) : null;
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
            // Stub skip: kind mask rules out the unit without any disk read.
            if (!stub.Holds(query.Kinds)) continue;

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
                return new(batchHits, batchPatches, totalAdded, partial, finished, totalWatch.ElapsedMilliseconds, unitsDone, units.Count);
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
            if (u.Skipped)
            {
                u.NamesCursor = null;
                u.PendingChildBlock = null;
                u.PendingDefBlock = null;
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
                    u.Skipped = true;
                    u.Stage = UnitStage.Done;
                    partial = true;
                    unitsDone++;
                    unitIndex++;
                    continue;
                }
            }

            // Cache hot Names lease OR stub-only Names resolution for this unit during this slice only (never held across slices!).
            IndexTierLease? namesLease = null;
            ColdStubNames? sliceStubNames = null;
            using var opener = snapshot.Keys.For(snapshot.Db.StoreId, u.UnitId, u.PinnedGeneration, u.Salt!).CreateBlockOpener();
            try
            {
                if (u.Unit.Stamp == u.Stamp && u.Unit.IsHot(IndexLedgerTier.Names))
                {
                    var lease = u.Unit.Lease(IndexLedgerTier.Names | (u.HotSearched.HasFlag(IndexLedgerTier.Children) ? IndexLedgerTier.Children : IndexLedgerTier.None));
                    if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0) namesLease = lease;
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
                    u.Stage = (u.ScanChildNames && !u.ScopeChildComplete) ? UnitStage.ChildNames : u.ScanDefinitions ? UnitStage.Definitions : UnitStage.Done;
                }

                // 2. Cold ChildNames (per-unit when scope scan wasn't used).
                if (u.Stage == UnitStage.ChildNames)
                {
                    var doneChildren = ScanUnitChildNamesStep(dbSlice, slot, opener, u, namesLease, ref sliceStubNames, ref sliceBytes, BudgetLeft, batchHits, ref totalAdded, token);
                    if (!doneChildren) return;
                    u.NextBlock = 0;
                    u.Stage = u.ScanDefinitions ? UnitStage.Definitions : UnitStage.Done;
                }

                // 3. Cold Definitions.
                if (u.Stage == UnitStage.Definitions)
                {
                    var doneDefs = ScanUnitDefinitionsStep(dbSlice, slot, opener, u, namesLease, ref sliceStubNames, ref sliceBytes, BudgetLeft, batchHits, batchPatches, ref totalAdded, token);
                    if (!doneDefs) return;
                    u.NextBlock = 0;
                    u.Stage = UnitStage.Done;
                }

                if (u.Stage == UnitStage.Done)
                {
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

    // ---- Metadata loading (pinned generation verification) ----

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
        if (currentGen != u.PinnedGeneration) return false;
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
                scopeHeaderRowId = reader.GetInt64(0);
                var gen = reader.GetInt64(2);
                scopeHeaderGen = gen;
                scopeHeaderNamesBytes = reader.GetInt64(6);
                var id = BoundedBlob(reader, 1, 13, IndexStoreKeys.HashBytes);
                if (id is null || !unitById.TryGetValue(new UnitIdKey(id), out var u)) continue;
                u.MetadataLoaded = true;
                if (gen != u.PinnedGeneration)
                {
                    u.Skipped = true;
                    partial = true;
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
        ColdStubNames? currentStubNames = null;
        try
        {
            if (pendingScopeChildUnit is { } pendingUnit && pendingUnit.PendingChildBlock is { } pendingBlock)
            {
                if (!budgetLeft()) return;
                currentUnit = pendingUnit;
                currentOpener = snapshot.Keys.For(snapshot.Db.StoreId, pendingUnit.UnitId, pendingUnit.PinnedGeneration, pendingUnit.Salt!).CreateBlockOpener();
                var pendingOutcome = ResumePendingChildNamesBlock(dbSlice, slot, currentOpener, pendingUnit, pendingBlock, ref currentStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
                if (pendingOutcome == BlockOutcome.YieldForNames) return;
                pendingUnit.PendingChildBlock = null;
                pendingScopeChildUnit = null;
                if (pendingOutcome == BlockOutcome.Damaged)
                {
                    store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, pendingUnit.UnitId, pendingUnit.PinnedGeneration);
                    pendingUnit.Skipped = true;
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
                cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedBlock);
                cmd.Parameters.AddWithValue("@count", (long)ScopeChildBatchLimit);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    var id = BoundedBlob(reader, 0, 5, IndexStoreKeys.HashBytes);
                    if (id is null)
                    {
                        // Cannot advance keyset cursor past a corrupt or overlong unit id.
                        partial = true;
                        scopeChildDone = true;
                        return;
                    }
                    var gen = reader.GetInt64(1);
                    var blockNo = (int)reader.GetInt64(2);
                    scopeChildCursorUnit = id;
                    scopeChildCursorGen = gen;
                    scopeChildCursorBlock = blockNo;
                    if (!unitById.TryGetValue(new UnitIdKey(id), out var u)) continue;
                    if (!u.ScanChildNames || u.Skipped || u.Salt is null || u.Summary is null || gen != u.PinnedGeneration) continue;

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
                            if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Table.Count > 0) currentLease = lease;
                            else lease.Dispose();
                        }
                    }

                    var blobLen = ReadBlobIntoScratch(reader, 3, 4, slot.BufferA);
                    if (blobLen < 0)
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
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
                        if (!u.Skipped && u.Summary is not null && u.ScopeChildBlocksSeen < u.Summary.Blocks[(int)IndexSection.ChildNames])
                            partial = true;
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
        ref ColdStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        // Load Names section into slice scratch (continuing across slices if Names exceeds MaxNamesBlocksPerSlice).
        var names = LoadOrContinueStubNames(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, token);
        if (names is null)
        {
            if (u.Skipped) return true;
            return false; // Continue in next slice.
        }

        // Scan all Names entries [0..NamesCount).
        var shapes = names.Shapes;
        var kept = query.Kinds is null ? null : shapes.Select(query.Keeps).ToArray();
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent ? null : u.Unit.Database;
        var nameScratch = ColdSearchSlot.TailNameScratch(slot.BufferA);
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

            // Byte pre-filter check before transcoding name/schema if we have raw UTF-8 offsets.
            if (namesPreFilter.Active && !u.DbNameMatchesPreFilter)
            {
                var may = names.TextMayMatch(nameId, namesPreFilter)
                    || (schemaId >= 0 && names.TextMayMatch(schemaId, namesPreFilter))
                    || (parent >= 0 && (names.TextMayMatch(names.NameId[parent], namesPreFilter)
                        || (names.SchemaId[parent] >= 0 && names.TextMayMatch(names.SchemaId[parent], namesPreFilter))));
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

        return true;
    }

    // ---- Per-unit Cold ChildNames scanning ----

    private sealed record PendingChildNamesBlock(byte[] RawCopy, int First, int N, int M, int[] StrOffsets, int[] StrLengths, byte[] StrForms, bool NeedsDottedParentCheck);

    private bool ScanUnitChildNamesStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        IndexTierLease? namesLease, ref ColdStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        if (u.PendingChildBlock is { } pending)
        {
            if (!budgetLeft()) return false;
            var outcome = ResumePendingChildNamesBlock(dbSlice, slot, opener, u, pending, ref sliceStubNames, ref sliceBytes, batchHits, ref totalAdded, token);
            if (outcome == BlockOutcome.YieldForNames) return false;
            u.PendingChildBlock = null;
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
            using var cmd = dbSlice.Command(IndexDbSql.SelectChildNames);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@from", (long)u.NextBlock);
            cmd.Parameters.AddWithValue("@count", (long)PerUnitBlockBatchLimit);
            cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedBlock);
            using var reader = cmd.ExecuteReader();
            var rows = 0;
            while (reader.Read())
            {
                rows++;
                var blockNo = (int)reader.GetInt64(0);
                if (blockNo != u.NextBlock)
                {
                    // Missing block (replaced generation or damage): skip unit and mark partial.
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                var blobLen = ReadBlobIntoScratch(reader, 1, 2, slot.BufferA);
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
                u.NextBlock++;
                if (!budgetLeft()) return false;
            }
            if (rows == 0)
            {
                // Generation replaced & deleted mid-scan: skip unit and mark partial.
                u.Skipped = true;
                partial = true;
                return true;
            }
        }
        return true;
    }

    private BlockOutcome ResumePendingChildNamesBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        PendingChildNamesBlock pending, ref ColdStubNames? sliceStubNames, ref long sliceBytes,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        var stubNames = LoadOrContinueStubNames(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, token);
        if (stubNames is null) return u.Skipped ? BlockOutcome.Ok : BlockOutcome.YieldForNames;
        if (pending.NeedsDottedParentCheck)
        {
            var ownerOffset = 8 + pending.N * 3;
            var mayMatch = false;
            var lastOwner = -1;
            for (var item = 0; item < pending.N; item++)
            {
                var owner = BinaryPrimitives.ReadInt32LittleEndian(pending.RawCopy.AsSpan(ownerOffset + item * 4, 4));
                if (owner == lastOwner) continue;
                lastOwner = owner;
                if ((uint)owner < (uint)stubNames.NamesCount
                    && (stubNames.TextMayMatch(stubNames.NameId[owner], namesPreFilter)
                        || (stubNames.SchemaId[owner] >= 0 && stubNames.TextMayMatch(stubNames.SchemaId[owner], namesPreFilter))))
                {
                    mayMatch = true;
                    break;
                }
            }
            if (!mayMatch) { BlocksPreFilterSkipped++; return BlockOutcome.Ok; }
        }
        u.DiskShapes = stubNames.Shapes;
        return DecodeAndMatchChildNamesBlock(pending.RawCopy, pending.First, pending.N, pending.M, pending.StrOffsets, pending.StrLengths, pending.StrForms,
            u, null, stubNames, stubNames.Shapes, slot, rawInBufferA: false, batchHits, ref totalAdded, token)
            ? BlockOutcome.Ok : BlockOutcome.Damaged;
    }

    private enum BlockOutcome { Ok, YieldForNames, Damaged }

    private BlockOutcome ScanChildNamesBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int blockNo, int blobLen, IndexTierLease? namesLease, ref ColdStubNames? sliceStubNames, ref long sliceBytes,
        List<ObjectSearchHit> batchHits, ref int totalAdded, CancellationToken token)
    {
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.ChildNames, blockNo, slot.BufferA, blobLen, out var plainLen))
            return BlockOutcome.Damaged;
        BytesDecrypted += plainLen;
        if (!IndexUnitCodec.TryUnframeInto(slot.BufferA.AsSpan(0, plainLen), slot.BufferB, out var rawLen, out var inPlace))
            return BlockOutcome.Damaged;

        var raw = inPlace ? slot.BufferA.AsSpan(5, rawLen) : slot.BufferB.AsSpan(0, rawLen);
        if (raw.Length < 12) return BlockOutcome.Damaged;
        var first = BinaryPrimitives.ReadInt32LittleEndian(raw);
        var n = BinaryPrimitives.ReadInt32LittleEndian(raw[4..]);
        var strTableOffset = 8 + n * 27;
        if (n <= 0 || strTableOffset + 4 > raw.Length) return BlockOutcome.Damaged;
        var m = BinaryPrimitives.ReadInt32LittleEndian(raw[strTableOffset..]);
        if (m <= 0) return BlockOutcome.Damaged;

        // Parse local string byte slices without allocating any UTF-16 strings yet.
        var strOffsets = new int[m];
        var strLengths = new int[m];
        var strForms = new byte[m];
        var pos = strTableOffset + 4;
        var mayMatch = !namesPreFilter.Active || u.DbNameMatchesPreFilter;
        for (var i = 0; i < m; i++)
        {
            if (pos + 10 > raw.Length) return BlockOutcome.Damaged;
            pos += 5; // globalId (4) + use (1)
            var form = raw[pos++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]);
            pos += 4;
            if (form > 1 || len < 0 || pos + len > raw.Length) return BlockOutcome.Damaged;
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
        if (pos != raw.Length) return BlockOutcome.Damaged;

        var ownerOffset = 8 + n * 3;
        // Dotted searches: check parent entries' names and schemas so e.g. Customers.Id is never dropped!
        if (!mayMatch && dotted)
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
                // Stub-only unit: resolve parent names from Names block(s) in scratch (finishing in next slice if needed without re-decrypting).
                var rawCopy = raw.ToArray();
                var stubNames = LoadOrContinueStubNames(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, token);
                if (stubNames is null)
                {
                    if (u.Skipped) return BlockOutcome.Ok;
                    u.PendingChildBlock = new PendingChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, NeedsDottedParentCheck: true);
                    return BlockOutcome.YieldForNames;
                }
                var lastOwner = -1;
                for (var item = 0; item < n; item++)
                {
                    var owner = BinaryPrimitives.ReadInt32LittleEndian(rawCopy.AsSpan(ownerOffset + item * 4, 4));
                    if (owner == lastOwner) continue;
                    lastOwner = owner;
                    if ((uint)owner < (uint)stubNames.NamesCount
                        && (stubNames.TextMayMatch(stubNames.NameId[owner], namesPreFilter)
                            || (stubNames.SchemaId[owner] >= 0 && stubNames.TextMayMatch(stubNames.SchemaId[owner], namesPreFilter))))
                    {
                        mayMatch = true;
                        break;
                    }
                }
                if (!mayMatch) { BlocksPreFilterSkipped++; return BlockOutcome.Ok; }
                u.DiskShapes = stubNames.Shapes;
                return DecodeAndMatchChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, u, namesLease, stubNames, stubNames.Shapes, slot, rawInBufferA: false, batchHits, ref totalAdded, token)
                    ? BlockOutcome.Ok : BlockOutcome.Damaged;
            }
        }

        if (!mayMatch)
        {
            BlocksPreFilterSkipped++;
            return BlockOutcome.Ok;
        }

        ColdStubNames? resolvedStubNames = sliceStubNames;
        if (namesLease is null && resolvedStubNames is null)
        {
            var rawCopy = raw.ToArray();
            resolvedStubNames = LoadOrContinueStubNames(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, token);
            if (resolvedStubNames is null)
            {
                if (u.Skipped) return BlockOutcome.Ok;
                u.PendingChildBlock = new PendingChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, NeedsDottedParentCheck: false);
                return BlockOutcome.YieldForNames;
            }
            u.DiskShapes = resolvedStubNames.Shapes;
            return DecodeAndMatchChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, u, null, resolvedStubNames, resolvedStubNames.Shapes, slot, rawInBufferA: false, batchHits, ref totalAdded, token)
                ? BlockOutcome.Ok : BlockOutcome.Damaged;
        }

        IReadOnlyList<ObjectShapes.Shape> diskShapes;
        if (u.DiskShapes is not null) diskShapes = u.DiskShapes;
        else if (resolvedStubNames is not null) diskShapes = u.DiskShapes = resolvedStubNames.Shapes;
        else if (namesLease is not null && u.Unit.Loaded) diskShapes = namesLease.Table.Shapes;
        else
        {
            var rawCopy = raw.ToArray();
            var loadedShapes = LoadDiskShapesFromBlock0(dbSlice, slot, opener, u, ref sliceBytes);
            if (loadedShapes is null) return BlockOutcome.Damaged;
            u.DiskShapes = loadedShapes;
            return DecodeAndMatchChildNamesBlock(rawCopy, first, n, m, strOffsets, strLengths, strForms, u, namesLease, resolvedStubNames, loadedShapes, slot, rawInBufferA: false, batchHits, ref totalAdded, token)
                ? BlockOutcome.Ok : BlockOutcome.Damaged;
        }

        return DecodeAndMatchChildNamesBlock(raw, first, n, m, strOffsets, strLengths, strForms, u, namesLease, resolvedStubNames, diskShapes, slot, rawInBufferA: inPlace, batchHits, ref totalAdded, token)
            ? BlockOutcome.Ok : BlockOutcome.Damaged;
    }

    private bool DecodeAndMatchChildNamesBlock(ReadOnlySpan<byte> raw, int first, int n, int m, int[] strOffsets, int[] strLengths, byte[] strForms,
        ScanUnit u, IndexTierLease? namesLease, ColdStubNames? stubNames, IReadOnlyList<ObjectShapes.Shape> diskShapes, ColdSearchSlot slot, bool rawInBufferA,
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
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent ? null : u.Unit.Database;
        // Pick the scratch half that does NOT hold raw so Whole Word padding can never alias raw bytes.
        var nameScratch = ColdSearchSlot.TailNameScratch(rawInBufferA ? slot.BufferB : slot.BufferA);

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
                    if ((uint)parent >= (uint)stubNames.NamesCount) return false;
                    var pShape = shapes[stubNames.ShapesByEntry[parent]];
                    parentKind = pShape.Kind;
                    parentSchema = stubNames.SchemaId[parent] >= 0 ? stubNames.GetText(stubNames.SchemaId[parent]) : null;
                    parentName = stubNames.GetText(stubNames.NameId[parent]);
                    parentFolder = pShape.Folder;
                    var viaIdx = stubNames.Owner[parent];
                    if (viaIdx >= 0 && viaIdx < stubNames.NamesCount && stubNames.SchemaId[viaIdx] >= 0)
                        via = new ViaRefDto(stubNames.GetText(stubNames.SchemaId[viaIdx]), stubNames.GetText(stubNames.NameId[viaIdx]), shapes[stubNames.ShapesByEntry[viaIdx]].Folder);
                }
            }

            var label = BuildLabel(name, schema, parentSchema, parentName);
            if (!IndexSearch.MatchNameParts(unitDb, name, schema, parentSchema, parentName, label, query, matcher, fuzzy, dotted, nameScratch,
                out var rank, out _, out var from, out var span, out var approximate))
                continue;

            (u.ColdChildrenMatched ??= []).Add(at);
            var shape = shapes[shapeId];
            var colType = bq && shape.Kind == "bqColumn" && localType >= 0 && localType < m ? GetLocal(localType, raw) : null;
            var modified = FormatModified(modVal, at, namesLease is not null ? namesLease.Table.Dates : stubNames?.Dates);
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
    private sealed record PendingDefinitionsBlock(List<(DefRecord Record, DefinitionMatch Match)> Matched, List<DefOwner> Owners);

    private bool ScanUnitDefinitionsStep(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        IndexTierLease? namesLease, ref ColdStubNames? sliceStubNames, ref long sliceBytes, Func<bool> budgetLeft,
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
            using var cmd = dbSlice.Command(IndexDbSql.SelectParts);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@section", (long)IndexSection.Definitions);
            cmd.Parameters.AddWithValue("@from", (long)u.NextBlock);
            cmd.Parameters.AddWithValue("@count", (long)PerUnitBlockBatchLimit);
            cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedBlock);
            using var reader = cmd.ExecuteReader();
            var rows = 0;
            while (reader.Read())
            {
                rows++;
                var blockNo = (int)reader.GetInt64(0);
                if (blockNo != u.NextBlock)
                {
                    u.Skipped = true;
                    partial = true;
                    return true;
                }
                var blobLen = ReadBlobIntoScratch(reader, 1, 2, slot.BufferA);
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
                u.Skipped = true;
                partial = true;
                return true;
            }
        }
        return true;
    }

    private BlockOutcome ScanDefinitionsBlock(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        int blockNo, int blobLen, IndexTierLease? namesLease, ref ColdStubNames? sliceStubNames, ref long sliceBytes,
        List<DefRecord> records, List<DefOwner> owners, List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.Definitions, blockNo, slot.BufferA, blobLen, out var plainLen))
            return BlockOutcome.Damaged;
        BytesDecrypted += plainLen;
        if (!IndexUnitCodec.TryUnframeInto(slot.BufferA.AsSpan(0, plainLen), slot.BufferB, out var rawLen, out var inPlace))
            return BlockOutcome.Damaged;

        // Ensure raw block sits in BufferA (for stored form-3 blocks inPlace is already true at offset 5).
        byte[] blockBuf;
        int blockStart;
        if (inPlace)
        {
            blockBuf = slot.BufferA;
            blockStart = 5;
        }
        else
        {
            // Compressed Definitions block (rare / bench): copy unpacked block into BufferA so BufferB is free for per-text work.
            Buffer.BlockCopy(slot.BufferB, 0, slot.BufferA, 0, rawLen);
            blockBuf = slot.BufferA;
            blockStart = 0;
        }

        var raw = blockBuf.AsSpan(blockStart, rawLen);
        if (raw.Length < 4) return BlockOutcome.Damaged;
        var n = BinaryPrimitives.ReadInt32LittleEndian(raw);
        if (n <= 0) return BlockOutcome.Damaged;

        records.Clear();
        owners.Clear();
        var pos = 4;
        for (var i = 0; i < n; i++)
        {
            if (pos + 18 > raw.Length) return BlockOutcome.Damaged;
            var id = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var use = raw[pos++];
            var form = raw[pos++];
            var chars = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var bytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            var frameBytes = 0;
            if (form == 3)
            {
                if (pos + 4 > raw.Length) return BlockOutcome.Damaged;
                frameBytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                if (frameBytes <= 0) return BlockOutcome.Damaged;
            }
            if (pos + 4 > raw.Length) return BlockOutcome.Damaged;
            var ownerCount = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
            if (ownerCount < 0 || form > 3 || chars < 0 || chars > IndexFileLimits.TextChars || bytes < 0) return BlockOutcome.Damaged;
            var ownerStart = owners.Count;
            for (var j = 0; j < ownerCount; j++)
            {
                if (pos + 5 > raw.Length) return BlockOutcome.Damaged;
                var entry = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                var detail = raw[pos++];
                if (detail > 1) return BlockOutcome.Damaged;
                if (detail == 0)
                {
                    owners.Add(new DefOwner(entry, false, null, 0, -1));
                }
                else
                {
                    if (pos + 5 > raw.Length) return BlockOutcome.Damaged;
                    var textForm = raw[pos++];
                    var textBytes = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
                    if (textForm > 1 || textBytes < 0 || pos + textBytes + 6 > raw.Length) return BlockOutcome.Damaged;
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

        // Compute payload offsets and validate total block length.
        for (var i = 0; i < records.Count; i++)
        {
            var r = records[i];
            if (r.PayloadLength < 0 || pos + r.PayloadLength > raw.Length) return BlockOutcome.Damaged;
            records[i] = r with { PayloadOffset = pos };
            pos += r.PayloadLength;
        }
        if (pos != raw.Length) return BlockOutcome.Damaged;

        var rawEndAligned = (blockStart + rawLen + 7) & ~7;
        // Collect matched records first so if a stub-only unit needs Names resolution (which reuses BufferA/BufferB),
        // we don't clobber BufferA while still reading remaining records of this block!
        List<(DefRecord Record, DefinitionMatch Match)>? matchedRecords = null;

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

            var payload = blockBuf.AsSpan(blockStart + r.PayloadOffset, r.PayloadLength);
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
                    if (!ZstandardDecoder.TryDecompress(payload[..r.FrameBytes], slot.BufferB.AsSpan(0, r.Bytes), out var unpacked) || unpacked != r.Bytes)
                        return BlockOutcome.Damaged;
                    var utf8 = slot.BufferB.AsSpan(0, r.Bytes);
                    if (!defsPreFilter.MayMatchUtf8(utf8)) { BlocksPreFilterSkipped++; continue; }
                    BlocksDecoded++;

                    // Transcode UTF-8 -> UTF-16 directly into scratch (never overlapping the remaining raw records in BufferA).
                    Span<char> charDest;
                    if (records.Count == 1)
                    {
                        // Oversized or single-record block: BufferA is completely free now (headers & owners already parsed!).
                        charDest = ColdSearchSlot.FirstHalfChars(slot.BufferA);
                        boundedScratch = ColdSearchSlot.SecondHalfChars(slot.BufferA);
                    }
                    else if (rawEndAligned + r.Chars * 2 <= slot.BufferA.Length)
                    {
                        charDest = MemoryMarshal.Cast<byte, char>(slot.BufferA.AsSpan(rawEndAligned, slot.BufferA.Length - rawEndAligned));
                        // Once transcoded into BufferA's tail, BufferB is completely free for boundedInput!
                        boundedScratch = ColdSearchSlot.FirstHalfChars(slot.BufferB);
                    }
                    else
                    {
                        // Rare multi-record block with large text: transcode into tail of BufferB if it fits, else fallback.
                        var utf8Aligned = (r.Bytes + 7) & ~7;
                        var remainB = slot.BufferB.Length - utf8Aligned;
                        var freeA = slot.BufferA.Length - rawEndAligned;
                        if (r.Chars * 2 <= remainB)
                        {
                            charDest = MemoryMarshal.Cast<byte, char>(slot.BufferB.AsSpan(utf8Aligned, remainB));
                            // Once utf8 is transcoded into BufferB[utf8Aligned..], BufferB[0..utf8Aligned] and BufferA[rawEndAligned..] are both disjoint from blockBuf and charDest.
                            boundedScratch = utf8Aligned >= (r.Chars + 2) * 2
                                ? MemoryMarshal.Cast<byte, char>(slot.BufferB.AsSpan(0, utf8Aligned))
                                : freeA >= (r.Chars + 2) * 2
                                    ? MemoryMarshal.Cast<byte, char>(slot.BufferA.AsSpan(rawEndAligned, freeA))
                                    : default;
                        }
                        else
                        {
                            charDest = new char[r.Chars];
                            boundedScratch = default;
                        }
                    }

                    if (r.Chars > charDest.Length || !ColdSearchSlot.TryUtf8ToChars(utf8, charDest, out var c3) || c3 != r.Chars) return BlockOutcome.Damaged;
                    textChars = charDest[..c3];
                    break;

                default:
                    return BlockOutcome.Damaged;
            }

            var prepared = matcher.Prepare(textChars, boundedScratch);
            if (!matcher.FindPrepared(prepared, 0, out var first, out var size)) continue;

            // Count matches in this definition up to limits.MatchesCounted (matching IndexSearch.Build).
            var count = 1;
            var next = first + Math.Max(1, size);
            var late = false;
            for (; !late && count < limits.MatchesCounted && next <= textChars.Length && matcher.FindPrepared(prepared, next, out var again, out var width); count++)
            {
                next = again + Math.Max(1, width);
                token.ThrowIfCancellationRequested();
                late = totalWatch.Elapsed >= limits.ColdScanBudget;
            }
            var uncounted = late && count < limits.MatchesCounted && next < textChars.Length;
            var defMatch = IndexSearch.Preview(textChars, first, size, count, limits.PreviewChars, cut: false) with { Uncounted = uncounted ? true : null };
            (matchedRecords ??= []).Add((r, defMatch));
        }

        if (matchedRecords is null) return BlockOutcome.Ok;
        return EmitMatchedDefinitions(dbSlice, slot, opener, u, matchedRecords, owners, namesLease, ref sliceStubNames, ref sliceBytes, batchHits, batchPatches, ref totalAdded, token);
    }

    private BlockOutcome EmitMatchedDefinitions(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        List<(DefRecord Record, DefinitionMatch Match)> matchedRecords, List<DefOwner> owners,
        IndexTierLease? namesLease, ref ColdStubNames? sliceStubNames, ref long sliceBytes,
        List<ObjectSearchHit> batchHits, List<ObjectSearchPatch> batchPatches, ref int totalAdded, CancellationToken token)
    {
        // Resolve Names for stub-only units ONCE per unit per slice (never pooled), yielding across slices if Names exceeds slice share.
        ColdStubNames? stubNames = sliceStubNames;
        if (namesLease is null && stubNames is null)
        {
            stubNames = LoadOrContinueStubNames(dbSlice, slot, opener, u, ref sliceStubNames, ref sliceBytes, token);
            if (stubNames is null)
            {
                if (u.Skipped) return BlockOutcome.Ok;
                u.PendingDefBlock ??= new PendingDefinitionsBlock(matchedRecords, [.. owners]);
                return BlockOutcome.YieldForNames;
            }
            u.DiskShapes = stubNames.Shapes;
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
                var loadedShapes = LoadDiskShapesFromBlock0(dbSlice, slot, opener, u, ref sliceBytes);
                if (loadedShapes is null) return BlockOutcome.Damaged;
                diskShapes = u.DiskShapes = loadedShapes;
            }
            else
            {
                diskShapes = namesLease!.Table.Shapes;
            }
        }

        var bq = u.Kind == IndexUnitKind.Dataset;
        var unitDb = u.Kind is IndexUnitKind.Server or IndexUnitKind.Agent ? null : u.Unit.Database;
        IReadOnlyList<ObjectShapes.Shape> shapes = diskShapes;
        var nameScratch = ColdSearchSlot.TailNameScratch(slot.BufferA);

        foreach (var (r, baseMatch) in matchedRecords)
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
                        if ((uint)at >= (uint)stubNames!.NamesCount) continue;
                        shape = shapes[stubNames.ShapesByEntry[at]];
                        if (!query.Keeps(shape)) continue;
                        name = stubNames.GetText(stubNames.NameId[at]);
                        schema = stubNames.SchemaId[at] >= 0 ? stubNames.GetText(stubNames.SchemaId[at]) : null;
                        var isChild = (stubNames.Flags[at] & ObjectTable.ChildFlag) != 0;
                        var parent = isChild ? stubNames.Owner[at] : -1;
                        if (parent >= 0 && parent < stubNames.NamesCount)
                        {
                            var pShape = shapes[stubNames.ShapesByEntry[parent]];
                            parentKind = pShape.Kind;
                            parentSchema = stubNames.SchemaId[parent] >= 0 ? stubNames.GetText(stubNames.SchemaId[parent]) : null;
                            parentName = stubNames.GetText(stubNames.NameId[parent]);
                            parentFolder = pShape.Folder;
                        }
                        label = BuildLabel(name, schema, parentSchema, parentName);
                        var viaIdx = isChild ? (parent >= 0 ? stubNames.Owner[parent] : -1) : stubNames.Owner[at];
                        if (viaIdx >= 0 && viaIdx < stubNames.NamesCount && stubNames.SchemaId[viaIdx] >= 0)
                            via = new ViaRefDto(stubNames.GetText(stubNames.SchemaId[viaIdx]), stubNames.GetText(stubNames.NameId[viaIdx]), shapes[stubNames.ShapesByEntry[viaIdx]].Folder);
                        modified = FormatModified(stubNames.Modified[at], at, stubNames.Dates);
                        shards = bq && stubNames.Shards is not null && stubNames.Shards.TryGetValue(at, out var s) ? s : null;
                        cut = (stubNames.Flags[at] & ObjectTable.CutFlag) != 0;
                    }

                    var defMatch = cut ? baseMatch with { Cut = true } : baseMatch;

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
                            if ((uint)parent >= (uint)stubNames!.NamesCount) continue;
                            var pShape = shapes[stubNames.ShapesByEntry[parent]];
                            parentKind = pShape.Kind;
                            parentSchema = stubNames.SchemaId[parent] >= 0 ? stubNames.GetText(stubNames.SchemaId[parent]) : null;
                            parentName = stubNames.GetText(stubNames.NameId[parent]);
                            parentFolder = pShape.Folder;
                            var viaIdx = stubNames.Owner[parent];
                            if (viaIdx >= 0 && viaIdx < stubNames.NamesCount && stubNames.SchemaId[viaIdx] >= 0)
                                via = new ViaRefDto(stubNames.GetText(stubNames.SchemaId[viaIdx]), stubNames.GetText(stubNames.NameId[viaIdx]), shapes[stubNames.ShapesByEntry[viaIdx]].Folder);
                        }
                    }

                    var label = BuildLabel(name, null, parentSchema, parentName);
                    var cut = r.Chars >= limits.DefinitionChars;
                    var defMatch = cut ? baseMatch with { Cut = true } : baseMatch;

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

    // ---- Stub-only Names reader (in slice scratch, never pooled, multi-slice capable) ----

    private sealed class StubNamesCursor(int initialCapacity)
    {
        public int NextBlock;
        public readonly MemoryStream Buffer = new(Math.Clamp(initialCapacity, 0, MaxStubNamesRawBytes));
    }

    private sealed class ColdStubNames
    {
        public required ObjectShapes.Shape[] Shapes { get; init; }
        public required int NamesCount { get; init; }
        public required byte[] Flags { get; init; }
        public required ushort[] ShapesByEntry { get; init; }
        public required int[] NameId { get; init; }
        public required int[] SchemaId { get; init; }
        public required int[] Owner { get; init; }
        public required uint[] Modified { get; init; }
        public required Dictionary<int, DateTime>? Dates { get; init; }
        public required Dictionary<int, BigQueryShardsDto>? Shards { get; init; }
        public required byte[] RawStream { get; init; }
        public required int[] TextOffset { get; init; }
        public required int[] TextLength { get; init; }
        public required byte[] TextForm { get; init; }
        private readonly string?[] decoded;

        public ColdStubNames(int textCount) => decoded = new string?[textCount];

        public bool TextMayMatch(int id, ColdSearchPreFilter filter)
        {
            if ((uint)id >= (uint)TextForm.Length) return false;
            if (TextForm[id] == 1) return true; // Raw UTF-16 bypasses pre-filter.
            return filter.MayMatchUtf8(RawStream.AsSpan(TextOffset[id], TextLength[id]));
        }

        public string GetText(int id) =>
            decoded[id] ??= DecodeTextBytes(TextForm[id], RawStream.AsSpan(TextOffset[id], TextLength[id]));
    }

    /// <summary>Reads up to <see cref="MaxNamesBlocksPerSlice"/> Names blocks into scratch; returns null if more slices are needed or on damage.</summary>
    private ColdStubNames? LoadOrContinueStubNames(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u,
        ref ColdStubNames? sliceStubNames, ref long sliceBytes, CancellationToken token)
    {
        if (sliceStubNames is not null) return sliceStubNames;
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        var expectedRaw = summary.RawBytes[(int)IndexSection.Names];
        if (totalBlocks <= 0 || expectedRaw < 0 || expectedRaw > MaxStubNamesRawBytes)
        {
            store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
            u.Skipped = true;
            partial = true;
            u.NamesCursor = null;
            return null;
        }

        var cursor = u.NamesCursor ??= new StubNamesCursor((int)expectedRaw);
        var readThisSlice = 0;

        if (totalBlocks == 1)
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlock);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedNamesBlock);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read()) { u.Skipped = true; partial = true; u.NamesCursor = null; return null; }
            var blobLen = ReadBlobIntoScratch(reader, 0, 1, slot.BufferA);
            if (blobLen < 0 || !AppendUnframedNamesBlock(slot, opener, u, 0, blobLen, cursor))
            {
                store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                u.Skipped = true;
                partial = true;
                u.NamesCursor = null;
                return null;
            }
            sliceBytes += blobLen;
            cursor.NextBlock = 1;
        }
        else
        {
            while (cursor.NextBlock < totalBlocks && readThisSlice < MaxNamesBlocksPerSlice)
            {
                token.ThrowIfCancellationRequested();
                var batch = Math.Min(MaxNamesBlocksPerSlice - readThisSlice, totalBlocks - cursor.NextBlock);
                using var cmd = dbSlice.Command(IndexDbSql.SelectParts);
                cmd.Parameters.AddWithValue("@unit", u.UnitId);
                cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
                cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
                cmd.Parameters.AddWithValue("@from", (long)cursor.NextBlock);
                cmd.Parameters.AddWithValue("@count", (long)batch);
                cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedNamesBlock);
                using var reader = cmd.ExecuteReader();
                var rows = 0;
                while (reader.Read())
                {
                    rows++;
                    var blockNo = (int)reader.GetInt64(0);
                    if (blockNo != cursor.NextBlock) { u.Skipped = true; partial = true; u.NamesCursor = null; return null; }
                    var blobLen = ReadBlobIntoScratch(reader, 1, 2, slot.BufferA);
                    if (blobLen < 0 || !AppendUnframedNamesBlock(slot, opener, u, blockNo, blobLen, cursor))
                    {
                        store.ReportColdDamage(snapshot.Epoch, snapshot.ScopeId, u.UnitId, u.PinnedGeneration);
                        u.Skipped = true;
                        partial = true;
                        u.NamesCursor = null;
                        return null;
                    }
                    sliceBytes += blobLen;
                    cursor.NextBlock++;
                    readThisSlice++;
                }
                if (rows == 0) { u.Skipped = true; partial = true; u.NamesCursor = null; return null; }
            }
        }

        if (cursor.NextBlock < totalBlocks) return null; // Finish remaining Names blocks in next slice!

        var rawBuf = cursor.Buffer.GetBuffer();
        var rawLen = (int)cursor.Buffer.Length;
        u.NamesCursor = null;
        var parsed = ParseStubNamesStream(rawBuf, rawLen, summary);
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

    /// <summary>Reads only the compact disk shape table from the prefix of Names block 0 (for freshly-built units whose hot Names table uses ObjectShapes.Snapshot).</summary>
    private ObjectShapes.Shape[]? LoadDiskShapesFromBlock0(IndexDb.IndexDbSlice dbSlice, ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u, ref long sliceBytes)
    {
        var summary = u.Summary!;
        var totalBlocks = summary.Blocks[(int)IndexSection.Names];
        if (totalBlocks <= 0) return null;
        int blobLen;
        if (totalBlocks == 1)
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectNamesBlock);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedNamesBlock);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read()) return null;
            blobLen = ReadBlobIntoScratch(reader, 0, 1, slot.BufferA);
        }
        else
        {
            using var cmd = dbSlice.Command(IndexDbSql.SelectParts);
            cmd.Parameters.AddWithValue("@unit", u.UnitId);
            cmd.Parameters.AddWithValue("@generation", u.PinnedGeneration);
            cmd.Parameters.AddWithValue("@section", (long)IndexSection.Names);
            cmd.Parameters.AddWithValue("@from", 0L);
            cmd.Parameters.AddWithValue("@count", 1L);
            cmd.Parameters.AddWithValue("@most", IndexStore.MostSealedNamesBlock);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read() || reader.GetInt64(0) != 0) return null;
            blobLen = ReadBlobIntoScratch(reader, 1, 2, slot.BufferA);
        }
        if (blobLen < 0) return null;
        sliceBytes += blobLen;
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.Names, 0, slot.BufferA, blobLen, out var plainLen)) return null;
        BytesDecrypted += plainLen;
        if (!IndexUnitCodec.TryUnframeInto(slot.BufferA.AsSpan(0, plainLen), slot.BufferB, out var rawLen, out var inPlace)) return null;
        var raw = inPlace ? slot.BufferA.AsSpan(5, rawLen) : slot.BufferB.AsSpan(0, rawLen);
        return ParseDiskShapesPrefix(raw, summary);
    }

    private static ObjectShapes.Shape[]? ParseDiskShapesPrefix(ReadOnlySpan<byte> raw, IndexUnitSummary summary)
    {
        var pos = 0;
        static bool SkipText(ReadOnlySpan<byte> buf, ref int p)
        {
            if (p + 5 > buf.Length) return false;
            var form = buf[p++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(buf[p..]); p += 4;
            if (form > 1 || len < 0 || p + len > buf.Length) return false;
            p += len;
            return true;
        }
        static bool ReadText(ReadOnlySpan<byte> buf, ref int p, out string value)
        {
            value = "";
            if (p + 5 > buf.Length) return false;
            var form = buf[p++];
            var len = BinaryPrimitives.ReadInt32LittleEndian(buf[p..]); p += 4;
            if (form > 1 || len < 0 || p + len > buf.Length) return false;
            value = DecodeTextBytes(form, buf.Slice(p, len));
            p += len;
            return true;
        }
        if (pos + 2 > raw.Length) return null;
        pos += 2; // unitFlags
        if (!SkipText(raw, ref pos)) return null; // name
        if (summary.Kind == IndexUnitKind.Dataset && !SkipText(raw, ref pos)) return null; // datasetName
        if (pos + 12 > raw.Length) return null;
        pos += 12; // modules, cut, leftOut
        if (summary.Kind == IndexUnitKind.Resource)
        {
            if (pos + 25 > raw.Length) return null;
            pos += 25;
        }
        if (pos + 4 > raw.Length) return null;
        var shapeCount = BinaryPrimitives.ReadInt32LittleEndian(raw[pos..]); pos += 4;
        if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return null;
        var shapes = new ObjectShapes.Shape[shapeCount];
        for (var i = 0; i < shapeCount; i++)
        {
            if (!ReadText(raw, ref pos, out var kind) || !ReadText(raw, ref pos, out var folder) || pos + 1 > raw.Length) return null;
            var hasSub = raw[pos++];
            string? subtype = null;
            if (hasSub == 1) { if (!ReadText(raw, ref pos, out subtype)) return null; }
            else if (hasSub != 0) return null;
            shapes[i] = IndexFileUnit.Shape(kind, folder, subtype);
        }
        return shapes;
    }

    private bool AppendUnframedNamesBlock(ColdSearchSlot slot, IndexStoreKeys.Generation.BlockOpener opener, ScanUnit u, int blockNo, int blobLen, StubNamesCursor cursor)
    {
        BlocksRead++;
        if (!opener.TryOpenInPlace(IndexSection.Names, blockNo, slot.BufferA, blobLen, out var plainLen)) return false;
        BytesDecrypted += plainLen;
        if (!IndexUnitCodec.TryUnframeInto(slot.BufferA.AsSpan(0, plainLen), slot.BufferB, out var rawLen, out var inPlace)) return false;
        var raw = inPlace ? slot.BufferA.AsSpan(5, rawLen) : slot.BufferB.AsSpan(0, rawLen);
        if (cursor.Buffer.Length + rawLen > MaxStubNamesRawBytes) return false;
        cursor.Buffer.Write(raw);
        return true;
    }

    private static ColdStubNames? ParseStubNamesStream(byte[] rawBytes, int rawLength, IndexUnitSummary summary)
    {
        var pos = 0;
        bool Need(long count) => count >= 0 && (long)pos + count <= rawLength;
        byte ReadByte() => rawBytes[pos++];
        ushort ReadUInt16() { var v = BinaryPrimitives.ReadUInt16LittleEndian(rawBytes.AsSpan(pos)); pos += 2; return v; }
        int ReadInt32() { var v = BinaryPrimitives.ReadInt32LittleEndian(rawBytes.AsSpan(pos)); pos += 4; return v; }
        uint ReadUInt32() { var v = BinaryPrimitives.ReadUInt32LittleEndian(rawBytes.AsSpan(pos)); pos += 4; return v; }
        long ReadInt64() { var v = BinaryPrimitives.ReadInt64LittleEndian(rawBytes.AsSpan(pos)); pos += 8; return v; }
        bool TryReadText(out string value)
        {
            value = "";
            if (!Need(5)) return false;
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || !Need(len)) return false;
            value = DecodeTextBytes(form, rawBytes.AsSpan(pos, len));
            pos += len;
            return true;
        }
        bool TrySkipText()
        {
            if (!Need(5)) return false;
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || !Need(len)) return false;
            pos += len;
            return true;
        }

        if (!Need(2)) return null;
        var unitFlags = ReadUInt16();
        var dataset = summary.Kind == IndexUnitKind.Dataset;
        var resource = summary.Kind == IndexUnitKind.Resource;
        if (!TrySkipText()) return null; // name
        if (dataset && !TrySkipText()) return null; // datasetName
        if (!Need(12)) return null;
        pos += 12; // modules, cut, leftOut
        if (resource)
        {
            if (!Need(25)) return null;
            pos += 25;
        }

        if (!Need(4)) return null;
        var shapeCount = ReadInt32();
        if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return null;
        var shapes = new ObjectShapes.Shape[shapeCount];
        for (var i = 0; i < shapeCount; i++)
        {
            if (!TryReadText(out var kind) || !TryReadText(out var folder) || !Need(1)) return null;
            var hasSub = ReadByte();
            string? subtype = null;
            if (hasSub == 1) { if (!TryReadText(out subtype)) return null; }
            else if (hasSub != 0) return null;
            shapes[i] = IndexFileUnit.Shape(kind, folder, subtype);
        }

        // 10 int counts + 1 long + 2 int counts = 56 bytes
        if (!Need(56)) return null;
        var totalEntries = ReadInt32();
        var namesCount = ReadInt32();
        var nt = ReadInt32();
        pos += 7 * 4 + 8 + 8; // ct, dt, typeCount, typedCount, keyCount, keyColCount, descCount, descBytes, childDefs, childCut
        if (totalEntries != summary.Objects || namesCount != summary.NamesEntries
            || namesCount < 0 || namesCount > IndexFileLimits.Objects || namesCount > totalEntries
            || nt < 0 || nt > IndexFileLimits.Texts) return null;

        if (!Need((long)namesCount * 3L)) return null;
        var flags = new byte[namesCount];
        var shapesByEntry = new ushort[namesCount];
        for (var i = 0; i < namesCount; i++)
        {
            flags[i] = ReadByte();
            shapesByEntry[i] = ReadUInt16();
            if (shapesByEntry[i] >= shapeCount) return null;
        }

        if (!Need((long)namesCount * 20L)) return null;
        var nameId = new int[namesCount];
        var schemaId = new int[namesCount];
        var owner = new int[namesCount];
        var modified = new uint[namesCount];
        for (var i = 0; i < namesCount; i++) nameId[i] = ReadInt32();
        for (var i = 0; i < namesCount; i++) schemaId[i] = ReadInt32();
        for (var i = 0; i < namesCount; i++) owner[i] = ReadInt32();
        pos += namesCount * 4; // definition ids
        for (var i = 0; i < namesCount; i++) modified[i] = ReadUInt32();

        for (var i = 0; i < namesCount; i++)
        {
            if ((uint)nameId[i] >= (uint)nt) return null;
            if (schemaId[i] < -1 || schemaId[i] >= nt) return null;
            if (owner[i] < -1 || owner[i] >= namesCount) return null;
        }

        if (!Need(4)) return null;
        var dateCount = ReadInt32();
        if (dateCount < 0 || dateCount > IndexFileLimits.Dates || !Need((long)dateCount * 12L)) return null;
        Dictionary<int, DateTime>? dates = dateCount > 0 ? new Dictionary<int, DateTime>(dateCount) : null;
        for (var i = 0; i < dateCount; i++)
        {
            var at = ReadInt32();
            var packed = ReadInt64();
            if (at < 0 || at >= totalEntries) return null;
            dates![at] = IndexFileUnit.Unpack(packed);
        }

        Dictionary<int, BigQueryShardsDto>? shards = null;
        if (dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0)
        {
            if (!Need((long)namesCount * 61L)) return null;
            pos += namesCount * 61;
            if (!Need(4)) return null;
            var shardCount = ReadInt32();
            if (shardCount < 0 || shardCount > namesCount) return null;
            if (shardCount > 0) shards = new Dictionary<int, BigQueryShardsDto>(shardCount);
            for (var i = 0; i < shardCount; i++)
            {
                if (!Need(4)) return null;
                var at = ReadInt32();
                if (at < 0 || at >= namesCount) return null;
                if (!TryReadText(out var prefix) || !Need(4)) return null;
                var cnt = ReadInt32();
                if (!TryReadText(out var first) || !TryReadText(out var last)) return null;
                shards![at] = new BigQueryShardsDto(prefix, cnt, first, last);
            }
        }

        var textOff = new int[nt];
        var textLen = new int[nt];
        var textForm = new byte[nt];
        for (var i = 0; i < nt; i++)
        {
            if (!Need(6)) return null;
            pos++; // use
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || !Need(len)) return null;
            textForm[i] = form;
            textOff[i] = pos;
            textLen[i] = len;
            pos += len;
        }

        if (pos != rawLength) return null;
        return new ColdStubNames(nt)
        {
            Shapes = shapes,
            NamesCount = namesCount,
            Flags = flags,
            ShapesByEntry = shapesByEntry,
            NameId = nameId,
            SchemaId = schemaId,
            Owner = owner,
            Modified = modified,
            Dates = dates,
            Shards = shards,
            RawStream = rawBytes,
            TextOffset = textOff,
            TextLength = textLen,
            TextForm = textForm
        };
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

    private static string BuildLabel(string name, string? schema, string? parentSchema, string? parentName) =>
        schema is not null ? schema + "." + name : parentName is not null ? parentSchema + "." + parentName + "." + name : name;

    private static string? FormatModified(uint value, int at, IReadOnlyDictionary<int, DateTime>? dates)
    {
        DateTime? dt = value switch
        {
            0 => null,
            uint.MaxValue => dates is not null && dates.TryGetValue(at, out var found) ? found : null,
            _ => DateTime.UnixEpoch.AddSeconds(value - 1)
        };
        return dt?.ToString("yyyy-MM-ddTHH:mm:ss", CultureInfo.InvariantCulture);
    }

    private static ObjectSearchHit BuildHit(bool bigQuery, string? database, ObjectShapes.Shape shape, string name, string? schema,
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
        }
        else
        {
            obj = new ObjectRefDto(shape.Kind, database, schema, name,
                parentName is not null ? new ParentRefDto(parentKind!, parentSchema!, parentName) : null);
        }
        return new ObjectSearchHit(obj, shape.Folder, label, range, modified, definition, shape.Subtype, parentFolder,
            bigQuery ? null : via, approximate ? true : null, colType, shards, patchKey, exact ? true : null);
    }

    private static string DecodeTextBytes(byte form, ReadOnlySpan<byte> bytes) =>
        form == 0 ? Encoding.UTF8.GetString(bytes) : new string(MemoryMarshal.Cast<byte, char>(bytes));

    private static byte[]? BoundedBlob(SqliteDataReader reader, int column, int lengthColumn, long most) =>
        reader.IsDBNull(column) || reader.IsDBNull(lengthColumn) || reader.GetInt64(lengthColumn) > most || reader.GetFieldType(column) != typeof(byte[])
            ? null : (byte[])reader.GetValue(column);

    private static int ReadBlobIntoScratch(SqliteDataReader reader, int column, int lengthColumn, byte[] scratch)
    {
        if (reader.IsDBNull(column) || reader.IsDBNull(lengthColumn) || reader.GetFieldType(column) != typeof(byte[])) return -1;
        var len = reader.GetInt64(lengthColumn);
        if (len <= 0 || len > scratch.Length) return -1;
        // Read via GetValue (sqlite3_column_blob) rather than GetBytes/GetStream: computed CASE WHEN columns have no
        // origin table/column, which crashes Microsoft.Data.Sqlite's incremental blob metadata lookup.
        if (reader.GetValue(column) is not byte[] bytes || bytes.Length != len) return -1;
        Buffer.BlockCopy(bytes, 0, scratch, 0, bytes.Length);
        return bytes.Length;
    }
}
