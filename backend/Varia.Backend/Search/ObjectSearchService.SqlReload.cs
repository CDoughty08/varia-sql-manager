using System.Data;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>How a SQL Server build used the saved index (the checks read them): databases whose fingerprint matched and that were
/// held as saved, databases read again only in part and the ids those reads named, and why a saved database was read whole
/// instead: a file with no fingerprint this version reads, saved in another mode (definitions or children), another database's
/// (identity), a fingerprint, listing or selective read that failed, timed out or was denied, a file that did not load (or was
/// rewritten meanwhile), too much changed (or the database cannot take OPENJSON, or the saved read left parts out) for a selective
/// read to pay, or the login's permissions changed.</summary>
internal readonly record struct SqlReloadCounts(long Unchanged, long Reread, long RereadIds, long Unverifiable, long Mode, long Identity, long Failed, long Refused, long Whole, long Permissions, long Stubs = 0);

internal sealed partial class ObjectSearchService
{
    private long reloadUnverified;

    /// <summary>Reads held with nothing to compare because the fingerprint after them differed or failed, or their post-read check
    /// did not match (the checks read it).</summary>
    internal long SqlUnverified => Interlocked.Read(ref reloadUnverified);

    private long reloadUnchanged, reloadReread, reloadRereadIds, reloadUnverifiable, reloadMode, reloadIdentity, reloadFailed, reloadRefused, reloadWhole, reloadPermissions, reloadStubs;

    internal SqlReloadCounts SqlReloads => new(Interlocked.Read(ref reloadUnchanged), Interlocked.Read(ref reloadReread), Interlocked.Read(ref reloadRereadIds),
        Interlocked.Read(ref reloadUnverifiable), Interlocked.Read(ref reloadMode), Interlocked.Read(ref reloadIdentity), Interlocked.Read(ref reloadFailed),
        Interlocked.Read(ref reloadRefused), Interlocked.Read(ref reloadWhole), Interlocked.Read(ref reloadPermissions), Interlocked.Read(ref reloadStubs));

    /// <summary>Clears the connection's index pools for a permissions change, so the whole read that follows signs in again: once
    /// per build or check for the server's shared pool (a change of the login's server permissions answers "permissions" for every
    /// database), or for an Azure SQL Database database's own, and not where the build or refresh already cleared it.</summary>
    private void ClearForPermissions(State state, string? database)
    {
        object? build;
        lock (state.Gate) build = state.Build;
        ClearOnce(host, state.Connection, state.PoolClears, build, database);
    }

    /// <summary>The index pools a build or check has cleared, so a permissions change it finds clears each at most once.</summary>
    internal sealed class PoolClears
    {
        private object? build;
        private bool all;
        private readonly HashSet<string> databases = new(StringComparer.OrdinalIgnoreCase);

        /// <summary>Records that <paramref name="by"/> cleared <paramref name="database"/>'s pool (every pool when null).</summary>
        public void Cleared(object by, string? database)
        {
            lock (this)
            {
                Own(by);
                if (database is null) all = true;
                else databases.Add(database);
            }
        }

        /// <summary>Under the lock: whether <paramref name="by"/> has cleared <paramref name="database"/>'s pool.</summary>
        internal bool Has(object by, string? database) => ReferenceEquals(build, by) && (all || database is not null && databases.Contains(database));

        internal void Own(object by)
        {
            if (ReferenceEquals(build, by)) return;
            build = by;
            all = false;
            databases.Clear();
        }
    }

    /// <summary>Clears <paramref name="connectionId"/>'s index pool (<paramref name="database"/>'s own, or the shared one when
    /// null) unless <paramref name="build"/> already cleared it, or every pool; a clear outside any build always. The clear runs
    /// under <paramref name="clears"/>' lock, so databases that find the change at once clear it once, and each waits for that
    /// clear before it reads, on sessions opened after it.</summary>
    internal static void ClearOnce(IObjectSearchHost host, string connectionId, PoolClears clears, object? build, string? database)
    {
        if (build is null)
        {
            host.ClearSearchPools(connectionId, database);
            return;
        }
        lock (clears)
        {
            if (clears.Has(build, database)) return;
            host.ClearSearchPools(connectionId, database);
            clears.Own(build);
            clears.Cleared(build, database);
        }
    }

    /// <summary>Ctrl+Shift+R on a SQL Server query: with nothing built yet, builds the connection's index; otherwise checks
    /// <paramref name="database"/> (marked stale), or every database it holds. Each signs in again first, so the read sees the
    /// login's Windows or Entra groups as they are now.</summary>
    internal async Task RefreshForLanguageAsync(string connectionId, string? database, bool named, CancellationToken token)
    {
        var status = IndexStatus(new ObjectIndexStatusArgs(connectionId)).Status;
        if (status.State == "none" && status.Databases == 0)
        {
            // A full build signs in again itself.
            await IndexAsync(new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString("D")), token);
        }
        else if (named && database is not null)
        {
            MarkSqlStale(connectionId, database);
            await IndexAsync(new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString("D"), Stale: true, Database: database), token);
        }
        else await IndexAsync(new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString("D"), Stale: true, CheckAll: true), token);
    }

    /// <summary>The fingerprint text, by render and whether the session has a server scope: every fingerprint (a reload's, a check's,
    /// and a whole read's before and after it) runs through it, so the live checks can swap it for one that fails or waits.</summary>
    internal Func<SqlRender, bool, string> ReloadFingerprint { get; set; } = ObjectSearchSql.Fingerprint;

    /// <summary>The smoke runs' capture hook (docs/testing.md, Smoke hooks): with the backend's test hooks on, this variable set to 1
    /// swaps the fingerprint for one that always fails, so while the saved index is on (only a saving store takes fingerprints) every
    /// database a build reads is held "not verified".</summary>
    internal const string FailingFingerprintVariable = "VARIA_TEST_FINGERPRINT_FAILS";

    /// <summary>The fingerprint <see cref="FailingFingerprintVariable"/> swaps in, or null where the hook is off: only a backend
    /// started with its test hooks honours it.</summary>
    internal static Func<SqlRender, bool, string>? TestFingerprint(bool hooks, string? value) => hooks && value == "1" ? (_, _) => FailingFingerprint : null;

    /// <summary>Fails at once with divide by zero, as the live checks' failing fingerprint does.</summary>
    internal const string FailingFingerprint = "SELECT 1/0;";

    /// <summary>The longest a reload's fingerprint (and, after a read, its post-read check with it) may take before the database
    /// is read whole instead (or the read held unverified).</summary>
    internal TimeSpan FingerprintBudget { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>
    /// Whether a whole read's post-read check sums its texts' lengths as well as counting its rows. Measured on the
    /// 300k-object database (docs/object-search.md, Cost of the checks): the counts take about 1.0 s and counts with lengths 7.5 s,
    /// past the 1-second bar the check is held to, so whole reads verify counts only. A selective re-read sums its lengths (about 0.1 s for 1,000 ids).
    /// </summary>
    internal const bool WholeLengths = false;

    /// <summary>Whether a post-read check over <paramref name="ids"/> (a selective re-read's; null for a whole read) sums lengths.</summary>
    internal static bool SumsLengths(string? ids) => ids is not null || WholeLengths;

    /// <summary>The longest a reload's listing and selective read may take before the database is read whole instead (a third of
    /// the database's budget when null).</summary>
    internal TimeSpan? SelectiveBudget { get; set; }

    /// <summary>Optional offline test seam: supplies a database's current <see cref="SqlFingerprint"/> during <see cref="ReloadAsync"/>
    /// without opening a live SQL Server connection.</summary>
    internal Func<string, CancellationToken, Task<SqlFingerprint?>>? SqlFingerprintForChecks { get; set; }

    /// <summary>Optional offline test seam: called just before <see cref="IndexStore.FetchNamesBlocks"/> on the SQL Server over-cap
    /// startup path so tests can simulate a concurrent generation replacement between header listing and block fetch.</summary>
    internal Action<IndexStoreScope>? BeforeStartupNamesFetchForChecks { get; set; }

    /// <summary>Pre-listed SQL Server startup plan for one full build (two-step tiered reload, docs/index-tiering-plan.md, Startup):
    /// holds the listed <see cref="SavedUnit"/>s, which databases fit the Names cap (<c>LoadNames</c>) versus staying stub-only,
    /// fetches over-cap <c>unit_names</c> lazily in bounded chunks of <see cref="OverCapBatchSize"/> as databases verify (never
    /// buffering an entire over-cap scope in uncharged RAM upfront), and owns all startup <see cref="IndexStore.NamesHold"/>
    /// reservations until consumed or disposed.</summary>
    private sealed class SqlStartupPlan : IDisposable
    {
        private const int OverCapBatchSize = 64;
        private readonly object entriesGate = new();
        private readonly Dictionary<string, (SavedUnit Unit, bool LoadNames, bool Damaged)> entries;
        private readonly IDisposable holding;
        private readonly IndexStore store;
        private readonly IndexBudget budget;
        private readonly IndexNamesCapTracker namesCap;
        private readonly bool definitions;
        private readonly Action<IndexStoreScope>? beforeFetchHook;
        private readonly List<SavedUnit> overCapPrefix;
        private readonly Dictionary<string, int> overCapIndex;
        private readonly List<IndexStore.NamesHold> extraHolds = [];
        private readonly bool[] chunkFetched;
        private readonly object[] chunkLocks;
        private int beforeFetchFired;

        public SqlStartupPlan(IndexStoreScope scope, Dictionary<string, (SavedUnit Unit, bool LoadNames, bool Damaged)> entries,
            IDisposable holding, bool overCap, IndexStore store, IndexBudget budget, IndexNamesCapTracker namesCap, bool definitions,
            Action<IndexStoreScope>? beforeFetchHook, List<SavedUnit> overCapPrefix, Dictionary<string, int> overCapIndex)
        {
            Scope = scope;
            this.entries = entries;
            this.holding = holding;
            OverCap = overCap;
            this.store = store;
            this.budget = budget;
            this.namesCap = namesCap;
            this.definitions = definitions;
            this.beforeFetchHook = beforeFetchHook;
            this.overCapPrefix = overCapPrefix;
            this.overCapIndex = overCapIndex;
            var chunks = (overCapPrefix.Count + OverCapBatchSize - 1) / OverCapBatchSize;
            chunkFetched = new bool[chunks];
            chunkLocks = new object[chunks];
            for (var i = 0; i < chunks; i++) chunkLocks[i] = new object();
        }

        public IndexStoreScope Scope { get; }
        public bool OverCap { get; }

        public DateTime UsedAtOf(string database)
        {
            lock (entriesGate) return entries.TryGetValue(database, out var e) ? e.Unit.UsedAt : DateTime.MinValue;
        }

        private void ReplaceEntryLocked(string database, (SavedUnit Unit, bool LoadNames, bool Damaged) next)
        {
            if (entries.TryGetValue(database, out var prior) && !ReferenceEquals(prior.Unit, next.Unit))
            {
                prior.Unit.TakeNamesBlock();
                prior.Unit.Hold?.Release();
            }
            entries[database] = next;
        }

        private void RemoveEntryLocked(string database)
        {
            if (entries.Remove(database, out var prior))
            {
                prior.Unit.TakeNamesBlock();
                prior.Unit.Hold?.Release();
            }
        }

        public bool TryGetEntry(string database, out SavedUnit unit, out bool loadNames, out bool damaged, CancellationToken token)
        {
            bool needChunkFetch;
            int idx = -1;
            lock (entriesGate)
            {
                if (!entries.TryGetValue(database, out var e))
                {
                    unit = null!;
                    loadNames = false;
                    damaged = false;
                    return false;
                }
                (unit, loadNames, damaged) = e;
                needChunkFetch = OverCap && loadNames && !damaged && overCapIndex.TryGetValue(database, out idx);
            }
            if (needChunkFetch)
            {
                var chunk = idx / OverCapBatchSize;
                lock (chunkLocks[chunk])
                {
                    if (!chunkFetched[chunk])
                    {
                        if (Interlocked.Exchange(ref beforeFetchFired, 1) == 0)
                            beforeFetchHook?.Invoke(Scope);
                        var start = chunk * OverCapBatchSize;
                        var end = Math.Min(start + OverCapBatchSize, overCapPrefix.Count);
                        var batch = new List<(int PrefixIndex, SavedUnit Unit)>(end - start);
                        for (var i = start; i < end; i++)
                        {
                            var u = overCapPrefix[i];
                            bool active;
                            lock (entriesGate)
                                active = entries.TryGetValue(u.Database, out var cur) && ReferenceEquals(cur.Unit, u) && cur.LoadNames && !cur.Damaged;
                            if (active && u.Summary.Blocks[(int)IndexSection.Names] == 1 && u.NamesBlock is null)
                                batch.Add((i, u));
                        }
                        if (batch.Count > 0)
                        {
                            var batchUnits = batch.Select(item => item.Unit).ToList();
                            var (_, damagedSet) = store.FetchNamesBlocks(batchUnits, token);
                            List<(int PrefixIndex, SavedUnit Unit)>? retryFetch = null;
                            for (var bi = 0; bi < batch.Count; bi++)
                            {
                                var (prefixIdx, u) = batch[bi];
                                if (damagedSet.Contains(bi))
                                {
                                    u.Hold?.Release();
                                    u.TakeNamesBlock();
                                    lock (entriesGate) ReplaceEntryLocked(u.Database, (u, false, true));
                                    continue;
                                }
                                if (u.NamesBlock is not null) continue;
                                // Generation was replaced between header listing and unit_names query: re-read the units row.
                                var fresh = store.ReReadRow(u);
                                u.Hold?.Release();
                                if (fresh is null)
                                {
                                    lock (entriesGate) RemoveEntryLocked(u.Database);
                                    continue;
                                }
                                overCapPrefix[prefixIdx] = fresh;
                                var newCost = IndexUnitCodec.StartupNamesEstimate(fresh.Summary);
                                var validFresh = SqlSync.From(fresh.Sync) is { } freshSync && freshSync.Definitions == definitions && freshSync.Children;
                                if (validFresh && namesCap.TryReserveStartup(newCost))
                                {
                                    var newHold = new IndexStore.NamesHold(budget, 0, namesCap, capBytes: newCost);
                                    fresh.SetHold(newHold);
                                    lock (entriesGate)
                                    {
                                        extraHolds.Add(newHold);
                                        ReplaceEntryLocked(u.Database, (fresh, true, false));
                                    }
                                    if (fresh.Summary.Blocks[(int)IndexSection.Names] == 1)
                                        (retryFetch ??= []).Add((prefixIdx, fresh));
                                }
                                else
                                {
                                    lock (entriesGate) ReplaceEntryLocked(u.Database, (fresh, false, false));
                                }
                            }
                            if (retryFetch is { Count: > 0 })
                            {
                                var retryUnits = retryFetch.Select(item => item.Unit).ToList();
                                var (_, retryDamaged) = store.FetchNamesBlocks(retryUnits, token);
                                for (var ri = 0; ri < retryFetch.Count; ri++)
                                {
                                    var fresh = retryFetch[ri].Unit;
                                    if (retryDamaged.Contains(ri))
                                    {
                                        fresh.Hold?.Release();
                                        fresh.TakeNamesBlock();
                                        lock (entriesGate) ReplaceEntryLocked(fresh.Database, (fresh, false, true));
                                    }
                                    else if (fresh.NamesBlock is null)
                                    {
                                        fresh.Hold?.Release();
                                        lock (entriesGate) ReplaceEntryLocked(fresh.Database, (fresh, false, false));
                                    }
                                }
                            }
                        }
                        chunkFetched[chunk] = true;
                    }
                }
                lock (entriesGate)
                {
                    if (!entries.TryGetValue(database, out var updated))
                    {
                        unit = null!;
                        loadNames = false;
                        damaged = false;
                        return false;
                    }
                    (unit, loadNames, damaged) = updated;
                }
            }
            return true;
        }

        public void Dispose()
        {
            holding.Dispose();
            lock (entriesGate)
            {
                foreach (var entry in entries.Values)
                {
                    entry.Unit.TakeNamesBlock();
                    entry.Unit.Hold?.Release();
                }
                foreach (var hold in extraHolds) hold.Release();
            }
        }
    }

    private async Task<SqlStartupPlan?> PrepareSqlStartupPlanAsync(string connectionId, State state, HashSet<string> listed, bool definitions, CancellationToken token)
    {
        if (!EvictionEnabled || state.Index.Sink?.Scope is not { Provider: IndexProvider.SqlServer } scope) return null;
        // Skip startup pre-listing completely when every listed database is already held in memory (e.g. "Rebuild Search Index"),
        // so rebuilds never pin unused NamesHold reservations or unit_names ciphertexts across ReadDatabasesAsync.
        var hasUnheld = false;
        foreach (var db in listed)
            if (state.Index.Get(db) is null) { hasUnheld = true; break; }
        if (!hasUnheld) return null;
        await Store.WaitAsync(token).ConfigureAwait(false);
        if (!Store.Saves) return null;
        var units = Store.List(scope, out _, out var overCap, token, tiered: true);
        var holding = IndexStore.Holding(units);
        var overCapPrefix = new List<SavedUnit>();
        try
        {
            var priority = host.PriorityDatabases(connectionId);
            var priorityRank = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < priority.Count; i++)
                priorityRank.TryAdd(priority[i], i);
            int Rank(string db) => priorityRank.TryGetValue(db, out var r) ? r : int.MaxValue;

            var relevant = new List<SavedUnit>();
            foreach (var unit in units)
            {
                if (unit.Kind == IndexUnitKind.Database && listed.Contains(unit.Database) && state.Index.Get(unit.Database) is null)
                    relevant.Add(unit);
                else
                {
                    unit.Hold?.Release();
                    unit.TakeNamesBlock();
                }
            }
            if (relevant.Count == 0)
            {
                holding.Dispose();
                return null;
            }
            relevant.Sort((a, b) =>
            {
                var cmp = Rank(a.Database).CompareTo(Rank(b.Database));
                if (cmp != 0) return cmp;
                cmp = b.UsedAt.CompareTo(a.UsedAt);
                if (cmp != 0) return cmp;
                return string.CompareOrdinal(a.Database, b.Database);
            });

            var entries = new Dictionary<string, (SavedUnit Unit, bool LoadNames, bool Damaged)>(StringComparer.Ordinal);
            var overCapIndex = new Dictionary<string, int>(StringComparer.Ordinal);
            if (!overCap)
            {
                // Fast path: Store.List already reserved startup room across all units in the scope.
                // Sum our own relevant units' reservations into `available` and release non-fitting lower-priority units'
                // holds upfront so lower-priority DBs' startup reservations never starve higher-priority DBs.
                long totalReserved = 0;
                foreach (var unit in relevant) totalReserved += unit.Hold?.CapBytes ?? 0;
                var available = namesCap.RemainingRoom + totalReserved;
                var prefixOpen = true;
                foreach (var unit in relevant)
                {
                    var validMode = SqlSync.From(unit.Sync) is { } sync && sync.Definitions == definitions && sync.Children;
                    if (!validMode)
                    {
                        unit.Hold?.Release();
                        unit.TakeNamesBlock();
                        entries[unit.Database] = (unit, false, false);
                        continue;
                    }
                    var cost = IndexUnitCodec.StartupNamesEstimate(unit.Summary);
                    var reservedForUnit = unit.Hold?.CapBytes ?? 0;
                    if (prefixOpen && cost <= available)
                    {
                        available -= cost;
                        entries[unit.Database] = (unit, true, false);
                    }
                    else
                    {
                        if (reservedForUnit > 0) prefixOpen = false;
                        unit.Hold?.Release();
                        unit.TakeNamesBlock();
                        entries[unit.Database] = (unit, false, false);
                    }
                }
            }
            else
            {
                // Over-cap path: headers alone were read; order by active/tab databases then UsedAt desc and reserve each
                // prefix unit's Names cap estimate upfront so parallel workers never steal cap room from higher-priority DBs.
                // unit_names blocks are fetched lazily in bounded chunks as ReloadAsync verifies databases.
                var stubsCost = (long)relevant.Count * IndexStub.Bytes;
                var remaining = Math.Max(0, namesCap.RemainingRoom - stubsCost);
                var prefixOpen = true;
                foreach (var unit in relevant)
                {
                    var validMode = SqlSync.From(unit.Sync) is { } sync && sync.Definitions == definitions && sync.Children;
                    if (!validMode)
                    {
                        entries[unit.Database] = (unit, false, false);
                        continue;
                    }
                    var cost = IndexUnitCodec.StartupNamesEstimate(unit.Summary);
                    if (prefixOpen && cost <= remaining && namesCap.TryReserveStartup(cost))
                    {
                        remaining -= cost;
                        unit.SetHold(new IndexStore.NamesHold(budget, 0, namesCap, capBytes: cost));
                        overCapIndex[unit.Database] = overCapPrefix.Count;
                        overCapPrefix.Add(unit);
                        entries[unit.Database] = (unit, true, false);
                    }
                    else
                    {
                        prefixOpen = false;
                        entries[unit.Database] = (unit, false, false);
                    }
                }
            }
            return new SqlStartupPlan(scope, entries, holding, overCap, Store, budget, namesCap, definitions, BeforeStartupNamesFetchForChecks, overCapPrefix, overCapIndex);
        }
        catch
        {
            foreach (var unit in overCapPrefix)
            {
                unit.TakeNamesBlock();
                unit.Hold?.Release();
            }
            holding.Dispose();
            throw;
        }
    }

    /// <summary>Phase-1 handoff from <see cref="ReloadAsync"/> to <see cref="ReadOnceAsync"/> so <see cref="IndexAdmissionQueue.ReserveAsync"/>,
    /// <see cref="IndexStore.Load"/> / <see cref="IndexStore.LoadNames"/>, and left-out definition recovery eviction run strictly outside
    /// <c>coordinator</c>, <c>total</c>, <c>SqlConnection</c>, and listing charges.</summary>
    private sealed record ReloadLoadRequest(SavedUnit Unit, bool Unchanged, long ListingEstimate = 0, bool NamesOnly = false,
        long RecoverReserveBytes = 0, long RecoverKeepFree = 0);

    /// <summary>Pre-loaded saved unit / listing carried from phase 1 into phase 2 of <see cref="ReadOnceAsync"/> (owned by the outer loop until consumed).</summary>
    private sealed class ReloadPreload
    {
        public SavedUnit? Unit;
        public IndexLoad<DatabaseIndex>? LoadedUnit;
        public byte[]? ListingBytes;
        public long ListingCharged;
        public bool ConsumedUnit;
    }

    /// <summary>A reload's answer when it held the database (or found it too large): the skip to report, or null. With
    /// <see cref="Reopen"/> it held nothing: the login's permissions changed, the pools are cleared, and the whole read that
    /// follows opens a session that signs in again.</summary>
    private sealed record Reloaded(ObjectIndexSkip? Skip, bool Reopen = false, long NeededBytes = 0, ReloadLoadRequest? NeedLoad = null);

    /// <summary>
    /// Holds the saved read of <paramref name="database"/> when its fingerprint (<see cref="ObjectSearchSql.Fingerprint"/>) still
    /// matches the file's (<see cref="SqlSync"/>), or reads again only what changed (<see cref="SqlReloadPlan"/>) beside the rest
    /// of it; null, having held nothing, when the database is to be read whole: no file, one this version cannot verify, another
    /// mode's, another database's, a failure on the way (counted, never thrown, but a stop or the database's own budget), or too
    /// much changed. A saved read is never searchable before one of these passes.
    /// </summary>
    private async Task<Reloaded?> ReloadAsync(SqlConnection? connection, State state, string database, SqlRender render, bool definitions, bool perDatabase, bool children,
        CancellationToken token, CancellationToken stop, IndexBuildLease? lease = null, ReloadPreload? preload = null, SqlStartupPlan? startupPlan = null)
    {
        // A restarted backend waits for its predecessor to let go of the store (at most the lock's 15 s, within the database's
        // budget), so the reload finds what was saved rather than reading the database whole.
        if (state.Index.Sink?.Scope is not { } scope) return null;
        SavedUnit? unit;
        var hasPlanEntry = false;
        var wantNames = true;
        if (startupPlan is not null && startupPlan.TryGetEntry(database, out var plannedUnit, out var plannedLoadNames, out var plannedDamaged, stop))
        {
            if (plannedDamaged) return Count(ref reloadRefused, database, "refused:Corrupt");
            unit = plannedUnit;
            wantNames = plannedLoadNames;
            hasPlanEntry = true;
        }
        else
        {
            unit = await Store.FindAsync(scope, IndexUnitKind.Database, database, token);
        }
        if (unit is null) return null;
        void ReleaseUnitHold()
        {
            unit.Hold?.Release();
            unit.TakeNamesBlock();
        }
        if (SqlSync.From(unit.Sync) is not { } saved) { ReleaseUnitHold(); return Count(ref reloadUnverifiable, database, "unverifiable"); }
        if (saved.Definitions != definitions || saved.Children != children) { ReleaseUnitHold(); return Count(ref reloadMode, database, "mode"); }
        SqlFingerprint? fingerprint;
        try
        {
            fingerprint = SqlFingerprintForChecks is { } fakeFp
                ? await fakeFp(database, token)
                : await FingerprintAsync(connection!, database, render, state.InMaster, perDatabase, token);
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && lease is { Outgrown: true } && !stop.IsCancellationRequested) { ReleaseUnitHold(); throw new BuildOutgrownException(); }
        catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !token.IsCancellationRequested) { ReleaseUnitHold(); return Count(ref reloadFailed, database, "failed"); }
        catch { ReleaseUnitHold(); throw; }
        if (fingerprint is not { } now) { ReleaseUnitHold(); return Count(ref reloadFailed, database, "failed"); }
        var compared = now.Compare(saved, definitions, children);
        if (compared == "identity") { ReleaseUnitHold(); return Count(ref reloadIdentity, database, "identity"); }
        // The login sees other objects now (a role, a grant, a group): read whole on a session that signs in again. A full build
        // cleared the pools as it began; a check (a database it does not hold) clears them now, once.
        if (compared == "permissions")
        {
            ReleaseUnitHold();
            ClearForPermissions(state, perDatabase ? database : null);
            Count(ref reloadPermissions, database, "permissions");
            return new(null, Reopen: true);
        }
        if (compared == "whole") { ReleaseUnitHold(); return Count(ref reloadWhole, database, "whole"); }
        if (compared == "unchanged")
        {
            // Check left-out definitions / children recovery from header + RecordedNeed BEFORE unpacking Names (admission rule).
            long recordedNeed;
            lock (state.Gate) recordedNeed = state.RecordedNeed.GetValueOrDefault(database);
            if (ShouldRecoverUnchanged(unit.Summary, recordedNeed))
            {
                ReleaseUnitHold();
                Count(ref reloadWhole, database, "whole");
                if (EvictionEnabled)
                {
                    var recoverReserve = EstimateSqlRecoveryReserveBytes(unit.Summary, held: null, recordedNeed);
                    var recoverKeepFree = (unit.Summary.Flags & IndexUnitSummary.Flag.LeftOut) != 0 ? Limits.NamesReserveBytes : 0L;
                    return new(null, NeedLoad: new(unit, Unchanged: true, RecoverReserveBytes: recoverReserve, RecoverKeepFree: recoverKeepFree));
                }
                return null;
            }

            if (EvictionEnabled)
            {
                IndexLoad<DatabaseIndex> unchangedLoad;
                var loadedUnit = unit;
                if (preload?.LoadedUnit is { Value: not null } pre && !preload.ConsumedUnit && preload.Unit?.Generation == unit.Generation)
                {
                    unchangedLoad = pre;
                    preload.ConsumedUnit = true;
                }
                else if (!wantNames)
                {
                    ReleaseUnitHold();
                    // Over Names cap: hold as stub-only without reading, decrypting, or unpacking any section blocks.
                    if (!Store.Current(loadedUnit))
                    {
                        var fresh = Store.ReReadRow(loadedUnit);
                        if (fresh is null || !fresh.Sync.AsSpan().SequenceEqual(unit.Sync))
                            return Count(ref reloadRefused, database, "refused:rewritten");
                        loadedUnit = fresh;
                    }
                    unchangedLoad = Store.LoadStub(loadedUnit, state.Index);
                    if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                    {
                        EvictLowerTiersForStartup(IndexStub.Bytes, token);
                        unchangedLoad = Store.LoadStub(loadedUnit, state.Index);
                    }
                }
                else if (hasPlanEntry)
                {
                    // Two-step startup path: unit_names already fetched (inline on fast path, batched on over-cap path, or multi-block in parts).
                    // Re-check runtime RemainingRoom (including StringPool.EntryBytes) regardless of OverCap so concurrent startup loads
                    // never overshoot NamesCap and evict a higher-priority database.
                    var runtimeCost = IndexUnitCodec.StartupNamesEstimate(loadedUnit.Summary);
                    var reservedCap = loadedUnit.Hold?.CapBytes ?? 0;
                    var downgradedToStub = runtimeCost > namesCap.RemainingRoom + reservedCap;
                    if (downgradedToStub)
                    {
                        loadedUnit.Hold?.Release();
                        loadedUnit.TakeNamesBlock();
                        unchangedLoad = Store.LoadStub(loadedUnit, state.Index);
                    }
                    else
                    {
                        unchangedLoad = Store.LoadNames(loadedUnit, state.Index, Limits, pool, token: token);
                    }
                    if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                    {
                        if (downgradedToStub)
                        {
                            EvictLowerTiersForStartup(IndexStub.Bytes, token);
                            unchangedLoad = Store.LoadStub(loadedUnit, state.Index);
                        }
                        else
                        {
                            EvictLowerTiersForStartup(runtimeCost, token);
                            unchangedLoad = Store.LoadNames(loadedUnit, state.Index, Limits, pool, token: token);
                            if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                            {
                                EvictLowerTiersForStartup(IndexStub.Bytes, token);
                                unchangedLoad = Store.LoadStub(loadedUnit, state.Index);
                            }
                        }
                    }
                    else if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Io)
                    {
                        // Generation replaced between startup fetch and load: re-read units row and verify sync + Names cap.
                        var fresh = Store.ReReadRow(loadedUnit);
                        if (fresh is null || !fresh.Sync.AsSpan().SequenceEqual(unit.Sync))
                            return Count(ref reloadRefused, database, "refused:rewritten");
                        loadedUnit = fresh;
                        var freshCost = IndexUnitCodec.StartupNamesEstimate(fresh.Summary);
                        if (freshCost <= namesCap.RemainingRoom)
                        {
                            unchangedLoad = Store.LoadNames(fresh, state.Index, Limits, pool, token: token);
                            if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                            {
                                EvictLowerTiersForStartup(freshCost, token);
                                unchangedLoad = Store.LoadNames(fresh, state.Index, Limits, pool, token: token);
                                if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                                {
                                    EvictLowerTiersForStartup(IndexStub.Bytes, token);
                                    unchangedLoad = Store.LoadStub(fresh, state.Index);
                                }
                            }
                        }
                        else
                        {
                            unchangedLoad = Store.LoadStub(fresh, state.Index);
                            if (unchangedLoad.Value is null && unchangedLoad.Problem == IndexFileProblem.Budget)
                            {
                                EvictLowerTiersForStartup(IndexStub.Bytes, token);
                                unchangedLoad = Store.LoadStub(fresh, state.Index);
                            }
                        }
                    }
                }
                else
                {
                    ReleaseUnitHold();
                    // Outside startup plan: run admission.ReserveAsync + Store.LoadNames/LoadStub outside coordinator/total/SqlConnection.
                    ReleasePreload(state, preload);
                    return new(null, NeedLoad: new(unit, Unchanged: true, NamesOnly: true));
                }

                if (unchangedLoad.Value is not { } loadedTiered) return Count(ref reloadRefused, database, "refused:" + unchangedLoad.Problem);
                if (!loadedTiered.StubOnly && (unchangedLoad.Header is not { } tieredHeader || !IndexStoreNames.TryReadSync(tieredHeader.Sync, out _, out _, out var ownSync) || !ownSync.AsSpan().SequenceEqual(loadedUnit.Sync)))
                {
                    state.Index.Abandon(loadedTiered);
                    return Count(ref reloadRefused, database, "refused:rewritten");
                }
                // Names-only / Stub-only reload: Children, Definitions, and Listing stay cold on disk (Extra is NOT attached).
                loadedTiered.Sync = loadedUnit.Sync;
                loadedTiered.BuiltByNumber = loadedUnit.Listing;
                loadedTiered.Number = loadedUnit.Listing;
                Store.SetCopyBuiltBy(loadedTiered, loadedTiered.BuiltByNumber);
                loadedTiered.RefreshStub();
                Holding(state.Index, children)(loadedTiered);
                state.Index.Sink?.Used(loadedTiered);
                RecordNeed(state, database, loadedTiered.NeededBytes);
                Interlocked.Increment(ref reloadUnchanged);
                if (loadedTiered.StubOnly) Interlocked.Increment(ref reloadStubs);
                ReloadOutcome?.Invoke(database, "unchanged");
                return new(null);
            }

            // Legacy non-eviction fallback: whole-unit reload.
            ReleaseUnitHold();
            var unchangedLoadLegacy = Store.Load(unit, state.Index, Limits, pool, children: children, token: token);
            if (unchangedLoadLegacy.Value is not { } loadedUnchanged) return Count(ref reloadRefused, database, "refused:" + unchangedLoadLegacy.Problem);
            if (unchangedLoadLegacy.Header is not { } unchangedHeader || !IndexStoreNames.TryReadSync(unchangedHeader.Sync, out _, out _, out var own) || !own.AsSpan().SequenceEqual(unit.Sync))
            {
                state.Index.Abandon(loadedUnchanged);
                return Count(ref reloadRefused, database, "refused:rewritten");
            }
            if (ShouldRecoverUnchanged(loadedUnchanged))
            {
                state.Index.Abandon(loadedUnchanged);
                return Count(ref reloadWhole, database, "whole");
            }
            loadedUnchanged.Sync = unit.Sync;
            loadedUnchanged.Extra = unchangedLoadLegacy.Extra ?? default(ReadOnlyMemory<byte>);
            Holding(state.Index, children)(loadedUnchanged);
            RecordNeed(state, database, loadedUnchanged.NeededBytes);
            Interlocked.Increment(ref reloadUnchanged);
            ReloadOutcome?.Invoke(database, "unchanged");
            return new(null);
        }

        // Release any startup Names reservation before falling through to selective re-read or whole read.
        ReleaseUnitHold();
        if (connection is null) return Count(ref reloadWhole, database, "whole");

        // K22: For a selective re-read, check the summary flags and merge recorded-need gate first, then reserve saved Listing
        // bytes BEFORE decoding Listing blocks, merge against current listing, and check Worth BEFORE loading Names/Children/Definitions.
        if ((unit.Summary.Flags & IndexUnitSummary.Flag.LeftOut) != 0 || unit.Summary.Blocks[(int)IndexSection.Listing] == 0)
            return Count(ref reloadWhole, database, "whole");
        long priorMergeNeed;
        lock (state.Gate) priorMergeNeed = state.RecordedNeed.GetValueOrDefault(database);
        if (priorMergeNeed > 0 && (priorMergeNeed > Limits.MemoryBytes / 2
            || FreeRetryRoomBytes() <= priorMergeNeed))
            return Count(ref reloadWhole, database, "whole");

        DatabaseIndex? loaded = null;
        DatabaseReader? reader = null;
        DatabaseIndex? kept = null;
        long listingCharged = 0;
        long savedListingCharged = 0;
        void ReleaseListingCharge(bool releasePreloadListing = false)
        {
            if (listingCharged > 0)
            {
                budget.Release(listingCharged);
                lease?.ReleaseBytes(listingCharged);
                listingCharged = 0;
            }
            if (savedListingCharged > 0)
            {
                budget.Release(savedListingCharged);
                lease?.ReleaseBytes(savedListingCharged);
                savedListingCharged = 0;
            }
            if (releasePreloadListing && preload is { ListingCharged: > 0 })
            {
                budget.Release(preload.ListingCharged);
                preload.ListingCharged = 0;
                preload.ListingBytes = null;
            }
        }
        // Abandons any unheld merged read, leftover adopted/reader charges, and lease charges so a fallback whole read on the
        // same lease starts cleanly with zero zombie ChargedBytes and zero leaked budget/slots.
        void AbandonKeptAndLease()
        {
            if (kept is not null) { state.Index.Abandon(kept); kept = null; }
            reader?.Abandon();
            if (lease is { ChargedBytes: > 0 }) lease.ReleaseBytes(lease.ChargedBytes);
        }
        // The loaded read is never held: until the reader takes its charge over, giving it up gives its charge back; after, only
        // its references go, since the reader's own charge (spent, or given back by the reader) is what it was.
        void DropLoaded()
        {
            if (loaded is null) return;
            if (reader is null) state.Index.Abandon(loaded);
            else state.Index.Disown(loaded);
            loaded = null;
        }
        // The listing and selective read have a deadline of their own: past it the database is read whole, within its budget.
        using var selective = CancellationTokenSource.CreateLinkedTokenSource(token);
        selective.CancelAfter(SelectiveBudget ?? Limits.DatabaseBudget / 3);
        // The reload's number as its listing begins; it builds on the loaded copy, whose slot version it carries.
        var number = Store.ReadNumber();
        try
        {
            byte[]? savedListingBytes;
            if (preload?.ListingBytes is { } preListing && preload.Unit?.Generation == unit.Generation)
            {
                savedListingBytes = preListing;
            }
            else
            {
                // Reserve saved listing bytes BEFORE loading saved listing blocks from disk (K22).
                var savedRawLen = Math.Max(0, unit.Summary.RawBytes[(int)IndexSection.Listing]);
                if (savedRawLen > 0)
                {
                    var ok = lease is not null ? lease.TryChargeBudget(savedRawLen, 0, allowOutgrow: true) : budget.TryTake(savedRawLen, 0);
                    if (!ok)
                    {
                        if (EvictionEnabled && (preload is null || preload.ListingBytes is null || preload.Unit?.Generation != unit.Generation))
                        {
                            ReleasePreload(state, preload);
                            return new(null, NeedLoad: new(unit, Unchanged: false, ListingEstimate: savedRawLen));
                        }
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RecordNeed(state, database, savedRawLen);
                        RebuildFallbackForChecks?.Invoke(database, "listing-room");
                        return Count(ref reloadWhole, database, "whole");
                    }
                    savedListingCharged = savedRawLen;
                }
                var listingLoad = Store.LoadListing(unit, selective.Token);
                if (listingLoad.Value is not { } loadedListingBytes)
                {
                    if (listingLoad.Problem == IndexFileProblem.Cancelled)
                    {
                        if (lease is { Outgrown: true } && !stop.IsCancellationRequested) throw new BuildOutgrownException();
                        token.ThrowIfCancellationRequested();
                        return Count(ref reloadFailed, database, "failed");
                    }
                    return Count(ref reloadRefused, database, "refused:" + listingLoad.Problem);
                }
                savedListingBytes = loadedListingBytes;
            }
            if (SqlListing.View(savedListingBytes, unit.Summary.Objects) is not { } listing)
                return Count(ref reloadWhole, database, "whole");

            var rows = await ListingAsync(connection, database, perDatabase, selective.Token, addBytes =>
            {
                var ok = lease is not null ? lease.TryChargeBudget(addBytes, 0, allowOutgrow: true) : budget.TryTake(addBytes, 0);
                if (!ok) return false;
                listingCharged += addBytes;
                return true;
            });
            if (rows is null)
            {
                Interlocked.Increment(ref rebuildWholeFallbacks);
                RecordNeed(state, database, savedListingCharged + listingCharged);
                RebuildFallbackForChecks?.Invoke(database, "listing-room");
                return Count(ref reloadWhole, database, "whole");
            }
            var plan = SqlReloadPlan.Of(listing, rows);
            // Check Worth BEFORE loading cold Names/Children/Definitions (K22).
            if (!plan.Worth(rows.Count))
                return Count(ref reloadWhole, database, "whole");

            // Load the saved unit's Names/Children/Definitions (when EvictionEnabled, return to phase 1 so admission.ReserveAsync
            // + Store.Load run outside coordinator/total/SqlConnection/listingCharged — zero hold-and-wait).
            IndexLoad<DatabaseIndex> load;
            if (preload?.LoadedUnit is { Value: not null } preUnit && !preload.ConsumedUnit && preload.Unit?.Generation == unit.Generation)
            {
                load = preUnit;
                preload.ConsumedUnit = true;
            }
            else if (EvictionEnabled && (preload is null || preload.LoadedUnit is null || preload.Unit?.Generation != unit.Generation))
            {
                if (preload?.Unit is not null && preload.Unit.Generation != unit.Generation)
                    ReleasePreload(state, preload);
                return new(null, NeedLoad: new(unit, Unchanged: false));
            }
            else
            {
                load = Store.Load(unit, state.Index, Limits, pool, children: children, token: selective.Token);
            }
            if (load.Value is not { } unitLoaded)
            {
                if (load.Problem == IndexFileProblem.Cancelled)
                {
                    if (lease is { Outgrown: true } && !stop.IsCancellationRequested) throw new BuildOutgrownException();
                    token.ThrowIfCancellationRequested();
                    return Count(ref reloadFailed, database, "failed");
                }
                if (load.Problem == IndexFileProblem.Budget)
                {
                    var unitEstimate = Math.Max(unit.Summary.MemoryBytes, unit.Summary.NamesBytes)
                        + (unit.Summary.Definitions ? Math.Max(unit.FileBytes / 2, 4096) : 0);
                    Interlocked.Increment(ref rebuildWholeFallbacks);
                    RecordNeed(state, database, unitEstimate);
                    RebuildFallbackForChecks?.Invoke(database, "room");
                }
                return Count(ref reloadRefused, database, "refused:" + load.Problem);
            }
            loaded = unitLoaded;
            // Rewritten since it was found: its sync state is not the one compared.
            if (load.Header is not { } header || !IndexStoreNames.TryReadSync(header.Sync, out _, out _, out var ownSync) || !ownSync.AsSpan().SequenceEqual(unit.Sync))
            {
                DropLoaded();
                return Count(ref reloadRefused, database, "refused:rewritten");
            }
            if (loaded.LeftOut > 0)
            {
                DropLoaded();
                return Count(ref reloadWhole, database, "whole");
            }
            EnsureNotPartialForRebuild(loaded, "ReloadAsync");
            plan = await WidenAsync(connection, database, render, perDatabase, plan, listing, loaded.Table, rows, selective.Token);
            if (!plan.Worth(rows.Count))
            {
                DropLoaded();
                return Count(ref reloadWhole, database, "whole");
            }
            // No credit from a read that was never held: its charge becomes the reader's own, which the copies below spend first.
            reader = new DatabaseReader(database, Limits, pool, lease: lease) { Number = number, BuiltOnVersion = loaded.Version };
            reader.Adopt(loaded.Bytes - loaded.Credited);
            if (!reader.Seed(loaded, listing, plan.Keeps))
            {
                var need = reader.NeededBytes;
                DropLoaded();
                return new(new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."), NeededBytes: need);
            }
            // Current listing rows and saved listing view are no longer needed once Seed has copied kept entries and ids.
            ReleaseListingCharge(releasePreloadListing: true);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            var ids = Ids(plan.Reread);
            if (BeforeRead is { } before) await before(database);
            InDatabase(command, database, perDatabase, ObjectSearchSql.Batch(render, definitions, children, only: true), ids);
            var merged = await ReadBatchAsync(command, rows => reader.ReadAsync(rows, definitions, selective.Token, children), read => kept = read, selective.Token);
            if (merged is null)
            {
                var need = reader.NeededBytes;
                DropLoaded();
                return new(new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."), NeededBytes: need);
            }
            kept = null;
            void PutMerged(DatabaseIndex read)
            {
                if (lease is { ReadAlone: true }) read.ReadAloneRelease = lease.HandOffReadAlone();
                read.QueueBytes = lease is not null ? Math.Max(read.Bytes, lease.ChargedBytes + read.Credited) : read.Bytes;
                Holding(state.Index, children)(read);
                RecordNeed(state, database, read.NeededBytes);
            }
            // Verified against the fingerprint taken before the listing (now), as a whole read is against its own.
            await HoldVerifiedAsync(connection, state, database, render, perDatabase, now, merged, reader, definitions, children, ids, PutMerged, stop);
            reader.ReleaseAdopted();
            DropLoaded();
            Interlocked.Increment(ref reloadReread);
            Interlocked.Add(ref reloadRereadIds, plan.Reread.Count);
            ReloadOutcome?.Invoke(database, "reread:" + plan.Reread.Count.ToString(CultureInfo.InvariantCulture) + ":" + reader.Listed.ToString(CultureInfo.InvariantCulture));
            return new(null);
        }
        catch (BuildOutgrownException)
        {
            AbandonKeptAndLease();
            DropLoaded();
            throw;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && lease is { Outgrown: true } && !stop.IsCancellationRequested)
        {
            AbandonKeptAndLease();
            DropLoaded();
            throw new BuildOutgrownException();
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException && !token.IsCancellationRequested)
        {
            AbandonKeptAndLease();
            DropLoaded();
            return Count(ref reloadFailed, database, "failed");
        }
        catch
        {
            AbandonKeptAndLease();
            DropLoaded();
            throw;
        }
        finally
        {
            ReleaseListingCharge();
        }
    }

    /// <summary>A selective re-read's ids as the JSON array its batch, related query and post-read check name (@ids).</summary>
    private static string Ids(IEnumerable<int> ids) => "[" + string.Join(",", ids.Order().Select(id => id.ToString(CultureInfo.InvariantCulture))) + "]";

    /// <summary>The plan with what follows the visibility of what it reads again (<see cref="SqlReloadPlan.Widen"/>): the server's
    /// related ids (<see cref="ObjectSearchSql.Related"/>) and the saved read's own history links.</summary>
    private static async Task<SqlReloadPlan> WidenAsync(SqlConnection connection, string database, SqlRender render, bool perDatabase, SqlReloadPlan plan,
        SqlListingView saved, ObjectTable table, IReadOnlyList<SqlListingRow> rows, CancellationToken token)
    {
        if (plan.Reread.Count == 0 || plan.Reread.Count > SqlReloadPlan.MostReread) return plan;
        var related = new List<int>();
        await using (var command = connection.CreateCommand())
        {
            command.CommandTimeout = 0;
            InDatabase(command, database, perDatabase, ObjectSearchSql.Related(render), Ids(plan.Reread));
            await using var reader = await command.ExecuteReaderAsync(token);
            while (await reader.ReadAsync(token))
                if (!reader.IsDBNull(0)) related.Add(reader.GetInt32(0));
        }
        return plan.Widen(related, saved, table, rows);
    }

    private Reloaded? Count(ref long counter, string database, string outcome)
    {
        Interlocked.Increment(ref counter);
        ReloadOutcome?.Invoke(database, outcome);
        return null;
    }

    /// <summary>A check's hook: called with a database and what its reload did (unchanged, reread, or why it read it whole).</summary>
    internal Action<string, string>? ReloadOutcome { get; set; }

    /// <summary>A check's hook: called with a database and why a read was held unverified ("fingerprint": the fingerprint after it
    /// differed or failed; "objects": its objects' summed hashes are not the committed ones; "counts": its rows or lengths are not).</summary>
    internal Action<string, string>? VerifyOutcome { get; set; }

    /// <summary>What a post-read check compares: the read's mode, a selective re-read's ids (null for a whole read), and
    /// whether it sums lengths.</summary>
    private readonly record struct VerifyMode(bool Definitions, bool Children, string? Ids, bool Lengths);

    /// <summary>The database's fingerprint now, or null where sys.databases shows the login no row for it; within
    /// <see cref="FingerprintBudget"/>, past which it throws OperationCanceledException (the caller reads the database whole).</summary>
    private async Task<SqlFingerprint?> FingerprintAsync(SqlConnection connection, string database, SqlRender render, bool serverScope, bool perDatabase, CancellationToken token) =>
        (await CheckAsync(connection, database, render, serverScope, perDatabase, null, token)).Fingerprint;

    /// <summary>The fingerprint and, with <paramref name="verify"/>, the post-read check's committed counts after it
    /// (<see cref="ObjectSearchSql.Verify"/>), in one round trip under READ COMMITTED, within <see cref="FingerprintBudget"/>.</summary>
    private async Task<(SqlFingerprint? Fingerprint, SqlReadCounts? Counts)> CheckAsync(SqlConnection connection, string database, SqlRender render, bool serverScope, bool perDatabase,
        VerifyMode? verify, CancellationToken token)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(FingerprintBudget);
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        var text = ObjectSearchSql.Committed + ReloadFingerprint(render, serverScope);
        if (verify is { } mode) text += ObjectSearchSql.Verify(render, mode.Definitions, mode.Children, mode.Ids is not null, mode.Lengths);
        InDatabase(command, database, perDatabase, text, verify?.Ids);
        await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, limit.Token);
        var fingerprint = await SqlFingerprint.ReadAsync(rows, limit.Token);
        SqlReadCounts? counts = null;
        if (verify is { } asked && fingerprint is not null && await rows.NextResultAsync(limit.Token) && await rows.ReadAsync(limit.Token))
            counts = SqlReadCounts.Read(rows, asked.Definitions, asked.Children, asked.Lengths);
        return (fingerprint, counts);
    }

    /// <summary>The fingerprint a whole read saves beside it, or null where it failed, timed out or was denied (the read goes on
    /// as it would without one, and the next build reads the database whole again); a stop of the build itself still throws.</summary>
    private async Task<SqlFingerprint?> TryFingerprintAsync(SqlConnection connection, string database, SqlRender render, bool serverScope, bool perDatabase, CancellationToken token)
    {
        try { return await FingerprintAsync(connection, database, render, serverScope, perDatabase, token); }
        catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !token.IsCancellationRequested) { return null; }
    }

    /// <summary>A check's hook: runs after a read and before the fingerprint that verifies it (the live checks change the database there).</summary>
    internal Func<string, Task>? AfterRead { get; set; }

    /// <summary>A check's hook: runs after the fingerprint before a whole or selective read and before its batch (the live checks
    /// open DDL there that the read sees uncommitted and <see cref="AfterRead"/> rolls back).</summary>
    internal Func<string, Task>? BeforeRead { get; set; }

    /// <summary>Holds <paramref name="read"/> with the fingerprint taken before it (and its listing) only where one taken after it
    /// is the same and the post-read check matches: the summed hashes of the objects the read holds (kept and read again) are
    /// the committed ones, and so are the raw rows (and, on a selective re-read or with <see cref="WholeLengths"/>, the texts'
    /// lengths) its batch streamed. A change that landed meanwhile, committed or still open (the read sees uncommitted DDL; the
    /// fingerprint waits on it), or one to the objects or counted rows it saw that was then rolled back (not to named objects, types
    /// or DDL triggers read without definitions, which nothing counts), leaves the read held with nothing to compare, so the next
    /// build reads the database whole. Held whatever happens. <paramref name="stop"/> is the build's own stop, not the database's
    /// budget: a read already made is never turned into a timeout by the check after it, which has its own budget
    /// (<see cref="FingerprintBudget"/>).</summary>
    private async Task HoldVerifiedAsync(SqlConnection connection, State state, string database, SqlRender render, bool perDatabase, SqlFingerprint? before, DatabaseIndex read,
        DatabaseReader reader, bool definitions, bool children, string? ids, Action<DatabaseIndex> put, CancellationToken stop)
    {
        SqlFingerprint? after = null;
        SqlReadCounts? committed = null;
        var mode = new VerifyMode(definitions, children, ids, SumsLengths(ids));
        try
        {
            if (before is not null)
            {
                if (AfterRead is { } hook) await hook(database);
                try { (after, committed) = await CheckAsync(connection, database, render, state.InMaster, perDatabase, mode, stop); }
                catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !stop.IsCancellationRequested) { }
            }
        }
        finally
        {
            var listing = reader.Listing;
            var same = before is { } was && after is { } now && now.Sync(definitions, children).Unchanged(was.Sync(definitions, children));
            var why = same ? null : "fingerprint";
            if (same && (reader.ObjectSums is not { } sums || sums != after!.Value.Objects)) (same, why) = (false, "objects");
            if (same && (committed is null || !reader.Counts.Matches(committed, definitions, children, mode.Lengths))) (same, why) = (false, "counts");
            read.Sync = same ? before!.Value.Verified(definitions, children, read.LeftOut).ToBytes() : default(ReadOnlyMemory<byte>);
            // The listing was charged with the read (DatabaseReader.KeptListing): one left out gives its charge back as it is held.
            read.Extra = same && listing is not null ? listing : default(ReadOnlyMemory<byte>);
            if (!same && before is not null)
            {
                Interlocked.Increment(ref reloadUnverified);
                VerifyOutcome?.Invoke(database, why!);
            }
            put(read);
        }
    }

    /// <summary>The database's indexed sys.objects rows now (<see cref="ObjectSearchSql.Listing"/>), at most as many as a listing holds.
    /// When <paramref name="chargeRow"/> is given, charges <see cref="SqlListing.MemoryRowBytes"/> per row in small chunks and returns null if refused (K22).</summary>
    private static async Task<List<SqlListingRow>?> ListingAsync(SqlConnection connection, string database, bool perDatabase, CancellationToken token, Func<long, bool>? chargeRow = null)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        InDatabase(command, database, perDatabase, ObjectSearchSql.Listing);
        await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, token);
        var listed = new List<SqlListingRow>();
        const int ChargeBatch = 256;
        var uncharged = 0;
        while (await rows.ReadAsync(token))
        {
            if (listed.Count >= SqlListing.MostRows) throw new InvalidOperationException("The listing is longer than a saved listing holds.");
            listed.Add(new(rows.GetInt32(0), rows.GetInt32(1), rows.GetDateTime(2).Ticks, rows.IsDBNull(3) ? 0 : rows.GetInt64(3), -1));
            if (chargeRow is not null && ++uncharged == ChargeBatch)
            {
                if (!chargeRow(uncharged * SqlListing.MemoryRowBytes)) return null;
                uncharged = 0;
            }
        }
        if (chargeRow is not null && uncharged > 0 && !chargeRow(uncharged * SqlListing.MemoryRowBytes)) return null;
        return listed;
    }
}
