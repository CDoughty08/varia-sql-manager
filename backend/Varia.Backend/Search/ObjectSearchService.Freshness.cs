using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>How a SQL Server check (a stale-only build, ObjectSearchService.Freshness) left each database it looked at: held as it
/// was (its fingerprint matched), read again in part, read whole, or not checked (the fingerprint failed, timed out or was denied, so
/// the held read stays and so does its mark).</summary>
internal readonly record struct SqlCheckCounts(long Kept, long Reread, long Whole, long Failed);

internal sealed partial class ObjectSearchService
{
    /// <summary>How long a SQL Server database's read is trusted before a search that uses it checks it again (its fingerprint,
    /// about a tenth of a second a database).</summary>
    internal static readonly TimeSpan SqlCheckAfter = TimeSpan.FromMinutes(15);
    /// <summary>Default maximum number of SQL Server databases marked or verified due-by-age in a single check cycle,
    /// so whole-server searches on servers with hundreds or thousands of databases bound background fingerprint load and
    /// advance fairly across subsequent cycles.</summary>
    internal const int DefaultSqlDueCheckCap = 20;
    /// <summary>Maximum number of due-by-age SQL Server databases per check cycle (configurable for offline checks).</summary>
    internal int SqlDueCheckCap { get; set; } = DefaultSqlDueCheckCap;
    /// <summary>How long a BigQuery dataset's read is trusted before a search that uses it lists it again (three free list calls,
    /// and a get for each object created or changed since).</summary>
    internal static readonly TimeSpan BigQueryCheckAfter = TimeSpan.FromHours(1);

    /// <summary>The checks' clock (UTC), which they move forward.</summary>
    internal Func<DateTime> UtcNow { get; set; } = () => DateTime.UtcNow;

    private sealed partial class State
    {
        /// <summary>The connection's id, which its index pools are cleared by, and whether its server's own objects are read in
        /// master, where the fingerprint hashes the login's server permissions too (set by every build and check).</summary>
        public string Connection = "";
        public bool InMaster;
        /// <summary>The pools the current build or check (its <see cref="Build"/> source) has cleared: one change of the login's server
        /// permissions answers "permissions" for every database, and each pool is cleared once for them all.</summary>
        public readonly PoolClears PoolClears = new();
        /// <summary>SQL Server databases DDL from one of Varia's query tabs, object actions or Table Designer may have changed, by name
        /// (<see cref="ServerScope"/> for the server's own objects), each with its mark (under Gate): the next check reads them.</summary>
        public readonly Dictionary<string, long> SqlStale = new(StringComparer.Ordinal);
        /// <summary>Units a search used after they were last checked longer ago than the provider's threshold, by key, each with its
        /// mark (under Gate): the next check verifies them (a fingerprint, or a re-list that reuses what is unchanged).</summary>
        public readonly Dictionary<string, long> Due = new(StringComparer.Ordinal);
        /// <summary>When each held unit was last confirmed against its source, by key (UTC ticks, under Gate).</summary>
        public readonly Dictionary<string, long> Checked = new(StringComparer.Ordinal);
        /// <summary>When each unit was last checked or tried (UTC ticks, under Gate): a check that failed is not asked again before the
        /// threshold has passed once more.</summary>
        public readonly Dictionary<string, long> Tried = new(StringComparer.Ordinal);
        /// <summary>A check (a stale-only build) is running, rather than a full build (under Gate).</summary>
        public bool Checking;
        /// <summary>The databases the last full build listed (under Gate): a check reads a database that is new since in whole.</summary>
        public HashSet<string> Listed = new(StringComparer.Ordinal);
        /// <summary>Online databases excluded from bulk indexing because AUTO_CLOSE is on or access is SINGLE_USER (under Gate).</summary>
        public Dictionary<string, ExcludedDatabase> Excluded = new(StringComparer.Ordinal);
        /// <summary>Distinct SQL Server databases that produced hits on the most recent whole-server search, in rank order (under Gate),
        /// used to prioritize freshness checks ahead of inactive databases.</summary>
        public List<string> LastHitDatabases = [];
    }

    private long checkKept, checkReread, checkWhole, checkFailed;

    /// <summary>What SQL Server checks did (the checks read them).</summary>
    internal SqlCheckCounts SqlChecks => new(Interlocked.Read(ref checkKept), Interlocked.Read(ref checkReread), Interlocked.Read(ref checkWhole), Interlocked.Read(ref checkFailed));

    /// <summary>A check's hook: called with a database and what its check did (kept, reread, whole, permissions or failed;
    /// <see cref="SqlChecks"/> counts permissions as whole).</summary>
    internal Action<string, string>? CheckOutcome { get; set; }
    /// <summary>A check's hook: awaited with the database's name once a check's selective re-read has read its listing.</summary>
    internal Func<string, Task>? AfterListing { get; set; }

    /// <summary>
    /// DDL from one of Varia's query tabs, an object action or Table Designer ran in <paramref name="database"/> (null: on the server's
    /// own objects): the database is checked at the next use of the index (a search, or Refresh) rather than its held read served as
    /// it is. A connection with no SQL Server index keeps no mark. Free: nothing is read here.
    /// </summary>
    public void MarkSqlStale(string connectionId, string? database) => MarkSqlStaleIn(connectionId, [database]);

    /// <summary>
    /// <see cref="MarkSqlStale(string, string?)"/> for several databases at once, under one turn of the gate. A name the index neither
    /// holds nor listed exactly is matched without case (a script's <c>USE sales</c> for <c>Sales</c>), marking every held or listed
    /// name it matches (two that differ only by case, on a case-sensitive server); one that matches none keeps no mark, which no
    /// check would ever spend. <paramref name="everywhere"/> marks every database the index holds or listed, and the server's own
    /// objects (a script that changed a database it does not name readably).
    /// </summary>
    public void MarkSqlStaleIn(string connectionId, IEnumerable<string?> databases, bool everywhere = false)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (state.BigQuery) return;
            if (everywhere)
            {
                MarkLocked(state, ServerScope);
                foreach (var name in KnownNamesLocked(state))
                    if (!state.Excluded.ContainsKey(name)) MarkLocked(state, name);
            }
            ILookup<string, string>? known = null;
            foreach (var database in databases)
            {
                var key = database ?? ServerScope;
                if (key.Length > 0 && state.Excluded.ContainsKey(key)) continue;
                if (key.Length == 0 || state.Index.Get(key) is not null || state.Listed.Contains(key)) MarkLocked(state, key);
                else
                {
                    known ??= KnownNamesLocked(state).ToLookup(name => name, StringComparer.OrdinalIgnoreCase);
                    foreach (var name in known[key])
                        if (!state.Excluded.ContainsKey(name)) MarkLocked(state, name);
                }
            }
        }
    }

    /// <summary>The databases a check reads, in list order: each target the list names, and each new one (<paramref name="isNew"/>).
    /// A target the list names only without case (a Refresh of a database spelled otherwise) is each name it matches.</summary>
    internal static List<string> CheckList(IReadOnlyList<string> names, IEnumerable<string> targets, Func<string, bool> isNew)
    {
        var listed = names.ToHashSet(StringComparer.Ordinal);
        ILookup<string, string>? folded = null;
        var resolved = new HashSet<string>(StringComparer.Ordinal);
        foreach (var target in targets)
            if (listed.Contains(target)) resolved.Add(target);
            else resolved.UnionWith((folded ??= names.ToLookup(name => name, StringComparer.OrdinalIgnoreCase))[target]);
        return [.. names.Where(name => resolved.Contains(name) || isNew(name))];
    }

    /// <summary>Under Gate: the SQL Server database names the index holds or listed, each once.</summary>
    private static HashSet<string> KnownNamesLocked(State state)
    {
        var names = new HashSet<string>(state.Listed, StringComparer.Ordinal);
        foreach (var read in state.Index.Databases)
            if (read.Dataset is null) names.Add(read.Database);
        return names;
    }

    /// <summary>Under Gate: one database (or the server's own objects) marked for DDL.</summary>
    private void MarkLocked(State state, string key)
    {
        state.SqlStale[key] = ++state.StaleMarks;
        // Marked for DDL now, so no longer only due by age: one database is counted once.
        state.Due.Remove(key);
        // Asked now: a check that fails is asked again once the threshold has passed since (DueOnUseLocked).
        state.Tried[key] = UtcNow().Ticks;
    }

    /// <summary>A newer saved generation makes a database due even inside its normal freshness window. Repeated
    /// scans of the same generation reuse the mark, including after a failed or stopped check.</summary>
    private long? MarkChangedDatabase(string connectionId, DatabaseIndex unit, long pinned, long newer)
    {
        if (!states.TryGetValue(connectionId, out var state)) return null;
        lock (state.Gate)
        {
            if (state.Closed || state.BigQuery || state.Excluded.ContainsKey(unit.Database)
                || !ReferenceEquals(state.Index.Get(unit.Database), unit) || unit.Generation != pinned) return null;
            if (newer > unit.SupersededBy)
            {
                unit.SupersededBy = newer;
                state.Due[unit.Database] = ++state.StaleMarks;
                state.Tried[unit.Database] = UtcNow().Ticks;
            }
            return Math.Max(state.Due.GetValueOrDefault(unit.Database), state.SqlStale.GetValueOrDefault(unit.Database));
        }
    }

    internal bool SqlHintsStale(string connectionId, DatabaseIndex read)
    {
        if (!states.TryGetValue(connectionId, out var state)) return true;
        lock (state.Gate) return !ReferenceEquals(state.Index.Get(read.Database), read) ||
            state.SqlStale.ContainsKey(read.Database) || state.Due.ContainsKey(read.Database);
    }

    /// <summary>The SQL Server databases marked stale on a connection (the checks read them).</summary>
    internal List<string> SqlStaleOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.SqlStale.Keys];
    }

    /// <summary>The units due for a check on a connection (the checks read them).</summary>
    internal List<string> DueOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.Due.Keys];
    }

    /// <summary>Records a cut/TOO_LARGE unit's needed bytes on <paramref name="connectionId"/> (for offline checks).</summary>
    internal void RecordNeedForChecks(string connectionId, string key, long needed) =>
        RecordNeed(GetOrAddState(connectionId), key, needed);

    /// <summary>Under Gate, as a build or check ends: drops what is kept per unit (due, checked, tried, details' age) for units the
    /// index no longer holds (a database or dataset found gone, a project that left the index), so a mark nothing could spend never
    /// keeps the line saying something may have changed. DDL marks stay: their own build spends them.</summary>
    private static void PruneLocked(State state)
    {
        bool Held(string key) => key.Length == 0 && !state.BigQuery || state.Index.Get(key) is not null;
        foreach (var map in new[] { state.Due, state.Checked, state.Tried, state.DetailsAt })
            foreach (var key in map.Keys.Where(key => !Held(key) && !(map == state.Tried && MarkedLocked(state, key))).ToList()) map.Remove(key);
    }

    /// <summary>The key a BigQuery project's own DDL mark keeps its last try under in <see cref="State.Tried"/>: the project and the
    /// separator with no dataset, which no dataset's key (<see cref="DatabaseIndex.Key"/>) ever is.</summary>
    internal static string ProjectMarkKey(string project) => project + "\u0001";

    /// <summary>Under Gate: whether a key of <see cref="State.Tried"/> names a DDL mark not yet spent (SQL Server's database or server
    /// scope; a BigQuery dataset, or a project marked whole), whose next try waits for the threshold whether or not a read is held.</summary>
    private static bool MarkedLocked(State state, string key)
    {
        if (!state.BigQuery) return state.SqlStale.ContainsKey(key);
        var cut = key.IndexOf('\u0001', StringComparison.Ordinal);
        if (cut <= 0) return false;
        if (cut == key.Length - 1) return state.StaleProjects.ContainsKey(key[..cut]);
        var pair = (key[..cut], key[(cut + 1)..]);
        return state.Stale.ContainsKey(pair) || state.Relist.ContainsKey(pair);
    }

    /// <summary>Under Gate: a BigQuery DDL mark on a dataset, or (with no dataset) on a project whole, was made or tried now: the
    /// unit is counted once (no longer due by age as well), and a try that fails is asked again once the threshold has passed
    /// since (DueOnUseLocked).</summary>
    private void MarkedNowLocked(State state, string project, string? dataset)
    {
        var now = UtcNow().Ticks;
        if (dataset is not null)
        {
            var key = project + "\u0001" + dataset;
            state.Due.Remove(key);
            state.Tried[key] = now;
            return;
        }
        state.Tried[ProjectMarkKey(project)] = now;
        // The project's mark covers each of its datasets: none of them is due on its own.
        var prefix = ProjectMarkKey(project);
        foreach (var key in state.Due.Keys.Where(key => key.StartsWith(prefix, StringComparison.Ordinal)).ToList()) state.Due.Remove(key);
    }

    /// <summary>Under Gate: a unit was confirmed against its source now (and tried).</summary>
    private void CheckedLocked(State state, string key)
    {
        var now = UtcNow().Ticks;
        state.Checked[key] = now;
        state.Tried[key] = now;
        // Due only for its age, which a check has just reset; a DDL mark stays until the read it asks for.
        state.Due.Remove(key);
    }

    /// <summary>
    /// Under Gate, as a search uses the index: marks each held unit it reads (one database, one project or dataset, or every one) whose
    /// last check (or try) is older than the provider's threshold as due, with a new mark, so the status the search answers names the
    /// mark and the renderer asks one check for it. Nothing is marked while a full build runs, which reads them all anyway. A unit
    /// held before anything checked it (a check's own Held read) starts its clock now.
    /// <para>
    /// On SQL Server whole-server searches, due-by-age databases are prioritized (search hit databases first, then active/tab
    /// databases, then oldest-checked databases for fair round-robin advancement) and capped at <see cref="SqlDueCheckCap"/> pending
    /// due databases per cycle; deferred databases keep their older try timestamp so the next pass picks them up fairly. DDL marks,
    /// single-database searches, and the server's own objects are never capped. Excluded AUTO_CLOSE / SINGLE_USER databases are never
    /// marked due by age.
    /// </para>
    /// </summary>
    private void DueOnUseLocked(State state, string? database, string? project, string? dataset,
        IReadOnlyList<string>? hitDatabases = null, IReadOnlyList<string>? priorityDatabases = null)
    {
        if (state.Building && !state.Checking) return;
        var now = UtcNow().Ticks;
        var after = (state.BigQuery ? BigQueryCheckAfter : SqlCheckAfter).Ticks;
        // Whether a unit's last check or try is older than the threshold (a first sight starts its clock without marking due).
        bool IsDueToRetry(string key)
        {
            if (!state.Tried.TryGetValue(key, out var tried)) { state.Tried[key] = now; return false; }
            return now - tried >= after;
        }
        // Whether a unit's last check or try is older than the threshold: then it is tried again now (a first sight starts its clock).
        bool Retry(string key)
        {
            if (!IsDueToRetry(key)) return false;
            state.Tried[key] = now;
            return true;
        }
        FreeRetryRoomSnapshot? retryRoom = null;
        var halfLimit = Limits.Shares.Limit / 2;
        long GetFreeRetryRoom(long floor, DatabaseIndex? creditUnit = null) =>
            (retryRoom ??= CaptureFreeRetryRoomSnapshot()).Compute(floor, creditUnit);
        // Not while a stale-only build runs: it took the marks it reads at its start, and a new number would outlive the read it spends.
        if (state.BigQuery && !state.Building)
        {
            // BigQuery's DDL marks the search covers, held or not (a dataset just created is marked before any read holds it): one
            // whose read failed is asked again with a new number once the threshold has passed, as SQL Server's are. A project's
            // mark covers its datasets' marks, so only it is asked again.
            foreach (var marked in state.StaleProjects.Keys.Where(key => project is null || key == project).ToList())
                if (Retry(ProjectMarkKey(marked))) state.StaleProjects[marked] = ++state.StaleMarks;
            foreach (var (markedProject, markedDataset) in state.Stale.Keys.Where(key => (project is null || key.Project == project) && (dataset is null || key.Dataset == dataset)
                && !state.StaleProjects.ContainsKey(key.Project)).ToList())
                if (Retry(markedProject + "\u0001" + markedDataset)) state.Stale[(markedProject, markedDataset)] = ++state.StaleMarks;
            foreach (var (relistProject, relistDataset) in state.Relist.Keys.Where(key => (project is null || key.Project == project) && (dataset is null || key.Dataset == dataset)
                && !state.StaleProjects.ContainsKey(key.Project) && !state.Stale.ContainsKey(key)).ToList())
                if (Retry(relistProject + "\u0001" + relistDataset)) state.Relist[(relistProject, relistDataset)] = ++state.StaleMarks;
        }
        var capSqlDue = !state.BigQuery && database is null;
        List<(string Key, DatabaseIndex? Read, long RecordedNeed, long Floor, bool AlreadyDue)>? sqlDueCandidates = null;
        // The server's own objects (and Agent's, read with them) are a unit too, used by a search of every database.
        IEnumerable<DatabaseIndex> reads = state.Index.Databases;
        if (!state.BigQuery && database is null && state.Index.Server is { } server) reads = reads.Append(server);
        foreach (var read in reads)
        {
            var isServer = !state.BigQuery && ReferenceEquals(read, state.Index.Server);
            if (isServer) goto Unit;
            if (state.BigQuery ? read.Dataset is null || project is not null && read.Database != project || dataset is not null && read.Dataset != dataset
                : read.Dataset is not null || database is not null && read.Database != database) continue;
            // AUTO_CLOSE and SINGLE_USER databases are excluded from bulk age checks (only explicit Refresh checks them).
            if (!state.BigQuery && state.Excluded.ContainsKey(read.Database)) continue;
            Unit:
            var key = isServer ? ServerScope : read.Key;
            // A loaded read no listing has checked yet is the running (or a failed) full build's: the status already says so.
            if (state.BigQuery && state.Saved.ContainsKey(key)) continue;
            // A BigQuery dataset DDL marked or re-list marked was asked again above, with its mark: it is never due by age as well.
            if (state.BigQuery && (state.Stale.ContainsKey((read.Database, read.Dataset!)) || state.Relist.ContainsKey((read.Database, read.Dataset!)) || state.StaleProjects.ContainsKey(read.Database))) continue;
            // Flagged units (too_large / names_too_large) are never checked by age; only DDL marks retry them.
            if (state.Index.Sink is { } flaggedSink && flaggedSink.IsFlagged(isServer ? IndexUnitKind.Server : state.BigQuery ? IndexUnitKind.Dataset : IndexUnitKind.Database, read.Database, read.Dataset))
            {
                if (!state.BigQuery && state.SqlStale.ContainsKey(key) && Retry(key)) state.SqlStale[key] = ++state.StaleMarks;
                continue;
            }
            // Check retry eligibility before computing free retry room so searches inside the check interval never walk the ledger/pool.
            if (!IsDueToRetry(key)) continue;
            // A unit that came out cut records the room it needed and gets a due mark only once free room above its cutoff floor has grown past that (D4).
            var recordedNeed = read.NeededBytes > 0 ? read.NeededBytes : state.RecordedNeed.GetValueOrDefault(key);
            long floor = 0;
            if (recordedNeed > 0)
            {
                if (recordedNeed >= halfLimit) continue;
                if (state.BigQuery)
                {
                    var discovered = state.DiscoveredProjects.Contains(read.Database, StringComparer.Ordinal);
                    floor = BigQueryDetailsFloor(discovered, read.Detailed);
                    if (read.LeftOut > 0) floor = Math.Max(floor, Limits.NamesReserveBytes);
                }
                else if (read.LeftOut > 0)
                {
                    floor = Limits.NamesReserveBytes;
                }
            }
            if (capSqlDue && !isServer && !state.SqlStale.ContainsKey(key))
            {
                (sqlDueCandidates ??= []).Add((key, read, recordedNeed, floor, state.Due.ContainsKey(key)));
                continue;
            }
            if (recordedNeed > 0 && GetFreeRetryRoom(floor, read) <= recordedNeed) continue;
            state.Tried[key] = now;
            // Marked, or due, and its check has not passed within the threshold (it failed, or nothing asked it): a new number, so
            // the renderer asks one check again; otherwise due now.
            if (!state.BigQuery && state.SqlStale.ContainsKey(key)) state.SqlStale[key] = ++state.StaleMarks;
            else state.Due[key] = ++state.StaleMarks;
        }
        // A unit skipped as TOO_LARGE (not currently held) also gets a due mark once free room above its floor has grown past what it needed.
        if (state.RecordedNeed.Count > 0)
        {
            foreach (var (needKey, needed) in state.RecordedNeed)
            {
                if (needed <= 0 || state.Index.Get(needKey) is not null) continue;
                if (!state.BigQuery)
                {
                    if (needKey == ServerScope || (database is not null && needKey != database)) continue;
                    if (!state.Listed.Contains(needKey) || state.Excluded.ContainsKey(needKey)) continue;
                }
                else
                {
                    var sep = needKey.IndexOf('\u0001', StringComparison.Ordinal);
                    if (sep <= 0) continue;
                    var p = needKey[..sep];
                    var d = needKey[(sep + 1)..];
                    if (project is not null && p != project || dataset is not null && d != dataset) continue;
                    if (state.Stale.ContainsKey((p, d)) || state.Relist.ContainsKey((p, d)) || state.StaleProjects.ContainsKey(p)) continue;
                }
                if (!IsDueToRetry(needKey)) continue;
                if (needed >= halfLimit) continue;
                var unheldFloor = state.BigQuery ? BigQueryNamesFloor : 0;
                if (capSqlDue && !state.SqlStale.ContainsKey(needKey))
                {
                    (sqlDueCandidates ??= []).Add((needKey, null, needed, unheldFloor, state.Due.ContainsKey(needKey)));
                    continue;
                }
                var freeUnheld = GetFreeRetryRoom(unheldFloor);
                if (freeUnheld <= needed) continue;
                state.Tried[needKey] = now;
                if (!state.BigQuery && state.SqlStale.ContainsKey(needKey)) state.SqlStale[needKey] = ++state.StaleMarks;
                else state.Due[needKey] = ++state.StaleMarks;
            }
        }
        if (sqlDueCandidates is { Count: > 0 })
        {
            var cap = Math.Max(1, SqlDueCheckCap);
            var pendingDue = state.Due.Keys.Count(k => k.Length > 0);
            var hitOrder = BuildRankMap(hitDatabases, StringComparer.Ordinal);
            var priorityOrder = BuildRankMap(priorityDatabases, StringComparer.OrdinalIgnoreCase);
            sqlDueCandidates.Sort((a, b) => CompareSqlDuePriority(a.Key, b.Key, hitOrder, priorityOrder, state.Checked, state.Tried));
            foreach (var candidate in sqlDueCandidates)
            {
                if (!candidate.AlreadyDue && pendingDue >= cap) continue;
                if (candidate.RecordedNeed > 0 && GetFreeRetryRoom(candidate.Floor, candidate.Read) <= candidate.RecordedNeed) continue;
                state.Tried[candidate.Key] = now;
                state.Due[candidate.Key] = ++state.StaleMarks;
                if (!candidate.AlreadyDue) pendingDue++;
            }
        }
    }

    private static Dictionary<string, int>? BuildRankMap(IReadOnlyList<string>? names, StringComparer comparer)
    {
        if (names is null || names.Count == 0) return null;
        var map = new Dictionary<string, int>(names.Count, comparer);
        for (var i = 0; i < names.Count; i++) map.TryAdd(names[i], i);
        return map;
    }

    /// <summary>Orders SQL Server due-by-age databases: search hit databases first, then active/tab priority databases,
    /// then oldest-checked (for fair round-robin advancement), then oldest-tried, then ordinal name.</summary>
    private static int CompareSqlDuePriority(string a, string b, Dictionary<string, int>? hitOrder, Dictionary<string, int>? priorityOrder,
        IReadOnlyDictionary<string, long> checkedMap, IReadOnlyDictionary<string, long> triedMap)
    {
        var ha = hitOrder is not null && hitOrder.TryGetValue(a, out var hrA) ? hrA : int.MaxValue;
        var hb = hitOrder is not null && hitOrder.TryGetValue(b, out var hrB) ? hrB : int.MaxValue;
        var cmp = ha.CompareTo(hb);
        if (cmp != 0) return cmp;
        var pa = priorityOrder is not null && priorityOrder.TryGetValue(a, out var prA) ? prA : int.MaxValue;
        var pb = priorityOrder is not null && priorityOrder.TryGetValue(b, out var prB) ? prB : int.MaxValue;
        cmp = pa.CompareTo(pb);
        if (cmp != 0) return cmp;
        var ca = checkedMap.TryGetValue(a, out var ckA) ? ckA : long.MinValue;
        var cb = checkedMap.TryGetValue(b, out var ckB) ? ckB : long.MinValue;
        cmp = ca.CompareTo(cb);
        if (cmp != 0) return cmp;
        var ta = triedMap.TryGetValue(a, out var trA) ? trA : long.MinValue;
        var tb = triedMap.TryGetValue(b, out var trB) ? trB : long.MinValue;
        cmp = ta.CompareTo(tb);
        if (cmp != 0) return cmp;
        return StringComparer.Ordinal.Compare(a, b);
    }

    /// <summary>Under Gate: what the status says of how fresh the index is (docs/object-search.md, Freshness): when the oldest held
    /// unit was read and whether it came from the saved index, when the one checked longest ago was last checked, how many units are
    /// marked and not yet checked, and how many could not be verified (a SQL Server read with no fingerprint, or a unit flagged
    /// <c>too_large</c> / <c>names_too_large</c> on disk on either SQL Server or BigQuery; loaded-unchecked BigQuery datasets use
    /// <c>SavedAt</c>).</summary>
    private (string? ReadAt, bool? Saved, string? CheckedAt, int? Stale, int? Unverified) FreshnessLocked(State state, IReadOnlyCollection<DatabaseIndex> databases)
    {
        DatabaseIndex? oldest = null;
        long? checkedAt = null;
        var unverified = 0;
        var sink = state.Index.Sink;
        // Only a saving store takes fingerprints: without one, a check reads a database whole, which needs none.
        var fingerprints = sink?.Scope is not null && Store.Saves;
        foreach (var read in databases)
        {
            if (state.BigQuery != read.Dataset is not null) continue;
            if (oldest is null || read.ReadAt < oldest.ReadAt) oldest = read;
            var flagged = sink is not null && sink.IsFlagged(state.BigQuery ? IndexUnitKind.Dataset : IndexUnitKind.Database, read.Database, read.Dataset);
            // Loaded-unchecked BigQuery datasets are already reported via SavedAt ("saved … ago, not checked"); only flagged
            // datasets (too_large / names_too_large) count in Unverified for BigQuery so the index line surfaces them cleanly.
            if (flagged) unverified++;
            else if (state.BigQuery)
            {
                if (!state.Saved.ContainsKey(read.Key) && state.Checked.TryGetValue(read.Key, out var ticks) && (checkedAt is null || ticks < checkedAt)) checkedAt = ticks;
            }
            else if (fingerprints && read.Sync.IsEmpty) unverified++;
            else if (state.Checked.TryGetValue(read.Key, out var ticks) && (checkedAt is null || ticks < checkedAt)) checkedAt = ticks;
        }
        // The server's own objects are marked too (ServerScope), but they are not a database: the line counts databases.
        // Each unit once, whether DDL marked, due by age or both; on BigQuery a project marked whole counts once and covers its
        // datasets' marks.
        int stale;
        if (state.BigQuery)
        {
            var datasets = new HashSet<(string, string)>(state.Stale.Keys.Where(key => !state.StaleProjects.ContainsKey(key.Project)));
            foreach (var key in state.Relist.Keys)
                if (!state.StaleProjects.ContainsKey(key.Project)) datasets.Add(key);
            foreach (var key in state.Due.Keys)
                if (key.IndexOf('\u0001', StringComparison.Ordinal) is var cut and > 0 && !state.StaleProjects.ContainsKey(key[..cut])) datasets.Add((key[..cut], key[(cut + 1)..]));
            stale = datasets.Count + state.StaleProjects.Count;
        }
        else stale = state.SqlStale.Keys.Union(state.Due.Keys, StringComparer.Ordinal).Count(key => key.Length > 0);
        return (SavedAtText(oldest is null ? null : Utc(oldest.ReadAt)), oldest is { Loaded: true } ? true : null, checkedAt is { } at ? SavedAtText(new DateTime(at, DateTimeKind.Utc)) : null,
            stale > 0 ? stale : null, unverified > 0 ? unverified : null);
    }

    /// <summary>
    /// A SQL Server check (explorer.index with stale, docs/object-search.md, Freshness): lists the databases again, drops those gone,
    /// and verifies each database DDL marked stale, a search found due, or <paramref name="database"/> names (Object Explorer's
    /// Refresh, whatever its age), and each database new since the last full build: a held read with a fingerprint is held as it is
    /// when the fingerprint still matches, and otherwise only what changed is read again (PR 5's tiers, from the held read rather than a
    /// file); one with none is read whole. A check never replaces a running full build, which reads everything anyway; a full build
    /// replaces a running check.
    /// </summary>
    private async Task<ObjectIndexResult> CheckSqlAsync(ObjectIndexArgs args, State state, ServerProfile profile, CancellationToken token, Action<object>? progress)
    {
        var watch = Stopwatch.StartNew();
        var explorer = profile.Explorer(ExplorerCatalog.Current);
        var perDatabase = explorer.Cloud;
        var render = IndexRender(profile);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        HashSet<string> targets;
        HashSet<string> forcedTargets;
        HashSet<string> ddlTargets;
        List<string> lastHits;
        var forceAll = args.CheckAll == true;
        long seen;
        bool definitions;
        var priorityDbs = host.PriorityDatabases(args.ConnectionId);
        // Registered before the state is touched: a request the registry refuses (BUSY, a duplicate id) leaves the running build
        // or check, and the state, as they were.
        var entry = running.Register(args.RequestId, args.ConnectionId, source);
        ObjectIndexResult Early()
        {
            running.Unregister(args.RequestId, entry);
            return new(Status(state), watch.ElapsedMilliseconds);
        }
        // An explicit refresh (a database's, or every one's) reads on sessions that sign in again, so a Windows or Entra group change
        // the pooled sessions' tokens predate is seen at once; a full build it finds running reads on new sessions only the databases
        // it has not reached, and one it read before is seen at its next check. On Azure SQL Database (a pool per database) a database's refresh
        // clears only its own. Outside the gate: clearing waits on the pool, not the index.
        if (args.Database is { } refreshed) host.ClearSearchPools(args.ConnectionId, perDatabase ? refreshed : null);
        else if (args.CheckAll == true) host.ClearSearchPools(args.ConnectionId, null);
        lock (state.Gate)
        {
            if (state.Building && !state.Checking || !state.Built && state.Index.Databases.Count == 0) return Early();
            targets = [.. state.SqlStale.Keys, .. state.Due.Keys];
            ddlTargets = new HashSet<string>(state.SqlStale.Keys, StringComparer.Ordinal);
            forcedTargets = new HashSet<string>(state.SqlStale.Keys, StringComparer.OrdinalIgnoreCase);
            lastHits = [.. state.LastHitDatabases];
            state.LastHitDatabases = [];
            if (args.Database is { } asked)
            {
                targets.Add(asked);
                forcedTargets.Add(asked);
            }
            else if (args.CheckAll == true)
            {
                targets.Add(ServerScope);
                foreach (var read in state.Index.Databases) targets.Add(read.Database);
            }
            if (targets.Count == 0) return Early();
            seen = state.StaleMarks;
            definitions = state.Definitions;
            try { state.Build?.Cancel(); } catch (ObjectDisposedException) { }
            state.Build = source;
            state.Building = true;
            state.Checking = true;
            // The explicit refresh's clear above stands for this check's: a permissions change it finds reads on sessions opened since.
            if (args.CheckAll == true) state.PoolClears.Cleared(source, null);
            else if (args.Database is { } cleared) state.PoolClears.Cleared(source, perDatabase ? cleared : null);
        }
        bool Current() => ReferenceEquals(state.Build, source);
        // The check's answer: its status once it has ended, so the status it answers is not still building or checking.
        ObjectIndexResult Answer()
        {
            lock (state.Gate)
                if (Current()) { state.Build = null; state.Building = false; state.Checking = false; PruneLocked(state); PulseLocked(state); }
            return new(Status(state), watch.ElapsedMilliseconds);
        }
        // Spends a target's marks made before the check began: DDL that lands while it reads stays marked.
        void Spend(string key, bool checkedNow)
        {
            lock (state.Gate)
            {
                if (!Current()) return;
                if (state.SqlStale.TryGetValue(key, out var mark) && mark <= seen) state.SqlStale.Remove(key);
                if (state.Due.TryGetValue(key, out var due) && due <= seen) state.Due.Remove(key);
                if (checkedNow) CheckedLocked(state, key);
                else state.Tried[key] = UtcNow().Ticks;
            }
        }
        try
        {
            var listing = await ListDatabasesAsync(args.ConnectionId, source.Token);
            var names = listing.Names;
            var excluded = listing.Excluded;
            var listed = names.ToHashSet(StringComparer.Ordinal);
            var excludedMap = new Dictionary<string, ExcludedDatabase>(excluded.Count, StringComparer.Ordinal);
            foreach (var ex in excluded) excludedMap[ex.Name] = ex;
            var skipOrder = BuildSkipOrder(names, excluded);
            List<string> databases;
            HashSet<string> keepSet;
            lock (state.Gate)
            {
                if (!Current()) throw new OperationCanceledException(source.Token);
                var previousExcluded = state.Excluded;
                // New since the last full build: read whole, as a full build would. Gone: dropped, with their marks.
                var newDatabases = new HashSet<string>(names.Where(name => !state.Listed.Contains(name) && state.Index.Get(name) is null), StringComparer.Ordinal);
                databases = CheckList(names, targets, newDatabases.Contains);
                var explicitResolved = new HashSet<string>(StringComparer.Ordinal);
                if (args.Database is { } explicitDb)
                {
                    foreach (var match in CheckList(names, [explicitDb], _ => false)) explicitResolved.Add(match);
                    if (excluded.Count > 0)
                    {
                        var excludedNames = excluded.Select(ex => ex.Name).ToList();
                        foreach (var match in CheckList(excludedNames, [explicitDb], _ => false))
                        {
                            explicitResolved.Add(match);
                            if (!databases.Contains(match, StringComparer.Ordinal)) databases.Add(match);
                        }
                    }
                }
                // Prioritize hit/active databases first and cap pure due-by-age checks per cycle (explicit refresh, DDL, new DBs and CheckAll are uncapped).
                if (!forceAll && databases.Count > 1)
                {
                    var hitOrder = BuildRankMap(lastHits, StringComparer.Ordinal);
                    var priorityOrder = BuildRankMap(priorityDbs, StringComparer.OrdinalIgnoreCase);
                    var mandatory = new List<string>();
                    var dueOnly = new List<string>();
                    foreach (var db in databases)
                    {
                        if (explicitResolved.Contains(db) || ddlTargets.Contains(db) || newDatabases.Contains(db)
                            || state.Index.Get(db) is { Superseded: true }) mandatory.Add(db);
                        else dueOnly.Add(db);
                    }
                    dueOnly.Sort((a, b) => CompareSqlDuePriority(a, b, hitOrder, priorityOrder, state.Checked, state.Tried));
                    var cap = Math.Max(1, SqlDueCheckCap);
                    if (dueOnly.Count > cap) dueOnly.RemoveRange(cap, dueOnly.Count - cap);
                    mandatory.Sort((a, b) =>
                    {
                        var ea = explicitResolved.Contains(a) ? 0 : 1;
                        var eb = explicitResolved.Contains(b) ? 0 : 1;
                        var cmp = ea.CompareTo(eb);
                        if (cmp != 0) return cmp;
                        return CompareSqlDuePriority(a, b, hitOrder, priorityOrder, state.Checked, state.Tried);
                    });
                    databases = [.. mandatory, .. dueOnly];
                }
                foreach (var gone in targets.Where(name => name.Length > 0 && !listed.Contains(name) && !explicitResolved.Contains(name)))
                {
                    state.SqlStale.Remove(gone);
                    state.Due.Remove(gone);
                }
                foreach (var oldEx in previousExcluded.Keys)
                    if (!listed.Contains(oldEx) && !excludedMap.ContainsKey(oldEx))
                    {
                        state.Skipped.Remove(oldEx);
                        state.Ledger.Done(oldEx, null);
                    }
                var checkingSet = databases.ToHashSet(StringComparer.Ordinal);
                foreach (var ex in excluded)
                {
                    if (checkingSet.Contains(ex.Name) || state.Index.Get(ex.Name) is not null) continue;
                    state.Skipped.Remove(ex.Name);
                    var exSkip = ExcludedSkip(ex);
                    state.Skipped.Add(skipOrder[ex.Name], exSkip);
                    state.Ledger.Done(ex.Name, exSkip);
                }
                state.Listed = listed;
                state.Excluded = excludedMap;
                keepSet = new HashSet<string>(listed, StringComparer.Ordinal);
                foreach (var ex in excluded)
                    if (state.Index.Get(ex.Name) is not null) keepSet.Add(ex.Name);
                // The database list answered: a failure an earlier list reported is over.
                state.Skipped.RemoveFixed(SkipList.Server, skip => skip.Code == "CATALOG_ERROR");
            }
            state.Index.Keep(keepSet);
            var ssisDb = SsisDatabase(explorer, names);
            if (ssisDb is null && Current())
            {
                state.Index.ClearSsis();
                lock (state.Gate) if (Current()) state.Skipped.RemoveFixed(SkipList.Ssis);
            }
            var refreshAgent = targets.Contains(ServerScope) || databases.Any(name => string.Equals(name, "msdb", StringComparison.OrdinalIgnoreCase));
            var refreshSsis = ssisDb is not null && (targets.Contains(ServerScope) || databases.Any(name => string.Equals(name, "SSISDB", StringComparison.OrdinalIgnoreCase)));
            var forceServer = forceAll || forcedTargets.Contains(ServerScope);
            if (SqlListDatabasesForChecks is null)
            {
                if (targets.Contains(ServerScope))
                {
                    var serverSkip = await ReadServerAsync(args.ConnectionId, state, !explorer.Cloud, definitions, source.Token, forceServer);
                    // This read's outcome replaces the earlier reads' (never added to them, so the list stays bounded).
                    lock (state.Gate)
                    {
                        if (Current())
                        {
                            state.Skipped.RemoveFixed(SkipList.Server, skip => skip.Code != "CATALOG_ERROR");
                            if (serverSkip is not null) state.Skipped.Add(SkipList.Server, serverSkip);
                        }
                    }
                    Spend(ServerScope, checkedNow: serverSkip is null);
                }
                if (refreshAgent && explorer.Agent is { } platform)
                {
                    var forceAgent = forceServer || forceAll || forcedTargets.Contains("msdb");
                    lock (state.Gate) if (Current()) state.Skipped.RemoveFixed(SkipList.Agent);
                    if (await ReadAgentAsync(args.ConnectionId, state, Varia.Backend.Agent.AgentCatalog.Current.Offers("alerts", platform), Varia.Backend.Agent.AgentCatalog.Current.Offers("proxies", platform), definitions, source.Token, forceAgent) is { } agentSkip)
                        lock (state.Gate) if (Current()) state.Skipped.Add(SkipList.Agent, agentSkip);
                }
                if (refreshSsis)
                {
                    var forceSsis = forceServer || forceAll || forcedTargets.Contains(ssisDb!);
                    lock (state.Gate) if (Current()) state.Skipped.RemoveFixed(SkipList.Ssis);
                    if (await ReadSsisAsync(args.ConnectionId, state, ssisDb!, definitions, perDatabase, source.Token, forceSsis) is { } ssisSkip)
                        lock (state.Gate) if (Current()) state.Skipped.Add(SkipList.Ssis, ssisSkip);
                }
            }
            else if (targets.Contains(ServerScope))
            {
                Spend(ServerScope, checkedNow: true);
            }
            await ReadDatabasesAsync(databases, Limits.Total, (name, loop) => CheckDatabaseAsync(args.ConnectionId, state, name, render, definitions, perDatabase, loop, readAlone: false, forced: forceAll || forcedTargets.Contains(name)), (at, outcome) =>
            {
                lock (state.Gate)
                {
                    if (!Current()) return;
                    var name = databases[at];
                    // The check's outcome replaces the database's earlier skip (a read that failed before and passes now).
                    state.Skipped.Remove(name);
                    if (outcome is { Skip: { } skip }) state.Skipped.Add(skipOrder.GetValueOrDefault(name, Math.Max(0, names.IndexOf(name))), skip);
                    state.Ledger.Done(name, outcome?.Skip);
                    PulseLocked(state);
                }
                // A check whose fingerprint failed leaves the database marked: its next use shows it is still not checked.
                if (outcome is { Unchecked: true }) { lock (state.Gate) if (Current()) state.Tried[databases[at]] = UtcNow().Ticks; }
                else Spend(databases[at], checkedNow: outcome is not { FlaggedSkip: true } && outcome?.Skip is null or { Code: ChildrenLeftOut });
            }, progress is null ? null : done => progress(new { Type = "explorer.index.progress", Done = done, Total = databases.Count, Objects = state.Index.Objects }), source.Token,
                readAlone: (name, loop) => CheckDatabaseAsync(args.ConnectionId, state, name, render, definitions, perDatabase, loop, readAlone: true, forced: forceAll || forcedTargets.Contains(name)));
            return Answer();
        }
        catch (Exception error) when (error is OperationCanceledException || (error is SqlException && source.IsCancellationRequested))
        {
            throw new RequestException("CANCELLED", "The object index check was stopped.");
        }
        catch (SqlException error)
        {
            // The database list itself failed: the index keeps what it had and its marks, and the check answers as a value.
            lock (state.Gate)
            {
                state.Skipped.RemoveFixed(SkipList.Server, skip => skip.Code == "CATALOG_ERROR");
                state.Skipped.Add(SkipList.Server, new("", "CATALOG_ERROR", ExplorerErrors.From(error, ErrorPhase.Statement, "Databases", null).Message));
            }
            return Answer();
        }
        finally
        {
            lock (state.Gate)
                if (Current()) { state.Build = null; state.Building = false; state.Checking = false; PulseLocked(state); }
            Ended();
            running.Unregister(args.RequestId, entry);
        }
    }

    /// <summary>What a check did with one database: the skip to report, and whether it left the database unchecked.</summary>
    private sealed record CheckedDatabase(ObjectIndexSkip? Skip, bool Unchecked = false, bool FlaggedSkip = false);

    /// <summary>Test seam: invokes <see cref="CheckDatabaseAsync"/> for a held database without needing a live database listing.</summary>
    internal async Task<bool> CheckHeldDatabaseForTestsAsync(string connectionId, string database, CancellationToken token, bool readAlone = false)
    {
        var state = GetOrAddState(connectionId);
        var result = await CheckDatabaseAsync(connectionId, state, database, IndexRender(host.Profile(connectionId)), definitions: true, perDatabase: false, token, readAlone);
        return result is { Unchecked: true };
    }

    /// <summary>Test seam: invokes <see cref="ReadOnceAsync"/> directly for concurrency/deadlock/recovery regression tests.</summary>
    internal async Task<ObjectIndexSkip?> ReadOnceForTestsAsync(string connectionId, string database, CancellationToken token, bool readAlone = false,
        long recoverReserveBytes = 0, long recoverKeepFree = 0)
    {
        var state = GetOrAddState(connectionId);
        var (skip, _) = await ReadOnceAsync(connectionId, state, database, IndexRender(host.Profile(connectionId)), definitions: true, perDatabase: false, children: true, token, readAlone,
            recoverReserveBytes: recoverReserveBytes, recoverKeepFree: recoverKeepFree);
        return skip;
    }

    /// <summary>Checks one database: a held read with a fingerprint of the same mode is verified against the server (<see cref="RecheckAsync"/>);
    /// any other (none held, no fingerprint, or one the check could not use) is read as a full build reads it.</summary>
    private async Task<CheckedDatabase?> CheckDatabaseAsync(string connectionId, State state, string database, SqlRender render, bool definitions, bool perDatabase, CancellationToken token, bool readAlone = false, bool forced = false)
    {
        var flagged = state.Index.Sink?.IsFlagged(IndexUnitKind.Database, database) == true;
        // Flagged units (too_large / names_too_large) are never checked by age; only Ctrl+Shift+R or a DDL mark reads them whole once.
        if (flagged && !forced) return new(null, FlaggedSkip: true);
        if (flagged && forced)
        {
            Interlocked.Increment(ref checkWhole);
            CheckOutcome?.Invoke(database, "whole");
            return new(await ReadAsync(connectionId, state, database, render, definitions, perDatabase, token, readAlone: readAlone, forceSave: true));
        }
        // Pinned with the lookup: the selective re-read takes its share as credit, which a listing that drops it meanwhile holds back.
        var held = state.Index.GetAndPin(database);
        long recoverReserveBytes = 0;
        long recoverKeepFree = 0;
        try
        {
            if (held is { Superseded: false } && SqlSync.From(held.Sync.Span) is { } saved && saved.Definitions == definitions && saved.Children == !held.ChildrenLeftOut)
            {
                string outcome = "whole";
                for (var phase = 0; phase < 3; phase++)
                {
                    // Strict global wait order: coordinator -> total (matches ReadOnceAsync; never holds total while waiting on coordinator).
                    using (var lease = readAlone
                        ? await coordinator.EnterReadAloneAsync(held.Bytes, token, creditUnit: held)
                        : await coordinator.EnterNormalAsync(held.Bytes, token))
                    {
                        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
                        using var readTokenSource = CancellationTokenSource.CreateLinkedTokenSource(budgetSource.Token, lease.OutgrownToken);
                        var readToken = readTokenSource.Token;
                        var acquiredTotal = false;
                        try
                        {
                            await total.WaitAsync(readToken);
                            acquiredTotal = true;
                            budgetSource.CancelAfter(Limits.DatabaseBudget);
                            await using var connection = host.Connection(connectionId, perDatabase ? database : null);
                            await host.OpenAsync(connection, readToken);
                            outcome = await RecheckAsync(connection, state, database, held, render, definitions, perDatabase, saved.Children, readToken, token, lease);
                        }
                        catch (BuildOutgrownException) { throw; }
                        catch (Exception error) when (error is OperationCanceledException or SqlException && lease.Outgrown && !token.IsCancellationRequested) { throw new BuildOutgrownException(); }
                        catch (Exception error) when (error is OperationCanceledException or SqlException or InvalidOperationException && !token.IsCancellationRequested) { outcome = "failed"; }
                        finally { if (acquiredTotal) total.Release(); }
                    }
                    // Cold Listing or cold Names/Children/Definitions loads happen strictly OUTSIDE coordinator, total, SqlConnection, and listing charges (no hold-and-wait).
                    if (outcome is not ("load-listing" or "load-parts")) break;
                    long mergeNeed;
                    lock (state.Gate) mergeNeed = state.RecordedNeed.GetValueOrDefault(database);
                    if (mergeNeed > 0 && (mergeNeed > Limits.MemoryBytes / 2
                        || FreeRetryRoomBytes(0, held) <= mergeNeed))
                    {
                        outcome = "whole";
                        break;
                    }
                    if (outcome == "load-listing")
                    {
                        var roomDenied = false;
                        var listOutcome = await LoadPartAsync(connectionId, database, IndexLedgerTier.Listing,
                            IndexDbPool.Background, IndexAdmissionPriority.Background,
                            reserveTimeout: TimeSpan.FromSeconds(5), token: token, allowDeletedReload: false,
                            onRoomDenied: () => roomDenied = true).ConfigureAwait(false);
                        if (listOutcome is PartLoadOutcome.Attached or PartLoadOutcome.Adopted)
                        {
                            var nextHeld = state.Index.GetAndPin(database);
                            if (nextHeld is not null && !nextHeld.Extra.IsEmpty && SqlSync.From(nextHeld.Sync.Span) is { } nextSync && nextSync.Unchanged(saved))
                            {
                                state.Index.Unpin(held);
                                held = nextHeld;
                                continue;
                            }
                            if (nextHeld is not null) state.Index.Unpin(nextHeld);
                        }
                        if (roomDenied)
                        {
                            Interlocked.Increment(ref rebuildWholeFallbacks);
                            var est = Math.Max(held.Stub.LastBytes, 4096);
                            RecordNeed(state, database, est);
                            RebuildFallbackForChecks?.Invoke(database, "listing-room");
                        }
                        outcome = "whole";
                        break;
                    }
                    else // load-parts
                    {
                        var hot = await EnsureAllPartsHotForRebuildAsync(connectionId, state, database, needListing: true, token).ConfigureAwait(false);
                        if (hot.Ready && hot.Unit is not null)
                        {
                            var nextHeld = state.Index.GetAndPin(database);
                            if (nextHeld is not null && nextHeld.FullyHot && !nextHeld.Extra.IsEmpty
                                && SqlSync.From(nextHeld.Sync.Span) is { } nextSync && nextSync.Unchanged(saved))
                            {
                                state.Index.Unpin(held);
                                held = nextHeld;
                                continue;
                            }
                            if (nextHeld is not null) state.Index.Unpin(nextHeld);
                        }
                        outcome = "whole";
                        break;
                    }
                }
                if (outcome == "kept") { Interlocked.Increment(ref checkKept); state.Index.Sink?.Used(held); }
                else if (outcome == "reread") Interlocked.Increment(ref checkReread);
                else if (outcome == "failed") Interlocked.Increment(ref checkFailed);
                else Interlocked.Increment(ref checkWhole);
                CheckOutcome?.Invoke(database, outcome);
                if (outcome == "failed") return new(null, Unchecked: true);
                // A permissions change reads the database whole, as "whole" does, on the pools it cleared.
                if (outcome is not ("whole" or "permissions")) return new(null);
                if (EvictionEnabled && outcome == "whole" && (held.LeftOut > 0 || held.ChildrenLeftOut || held.Stub.ChildrenLeftOut))
                {
                    recoverReserveBytes = EstimateSqlRecoveryReserveBytes(held.SavedSummary, held, recordedNeed: 0);
                    recoverKeepFree = held.LeftOut > 0 ? Limits.NamesReserveBytes : 0L;
                }
            }
            else
            {
                Interlocked.Increment(ref checkWhole);
                CheckOutcome?.Invoke(database, "whole");
            }
        }
        finally { state.Index.Unpin(held); }
        return new(await ReadAsync(connectionId, state, database, render, definitions, perDatabase, token, readAlone: readAlone, forceSave: forced,
            recoverReserveBytes: recoverReserveBytes, recoverKeepFree: recoverKeepFree));
    }

    /// <summary>
    /// Verifies a held read against the server: "kept" when its fingerprint still matches; "reread" when only what changed since was
    /// read again beside the rest of it and held (verified as a whole read is); "whole" when it is to be read whole (another database
    /// under the name, too much changed, no listing beside it, definitions left out that now fit, or a selective read that failed or
    /// ran past its deadline); "permissions" when the login sees other objects now, its pools cleared and the database to be read whole;
    /// "failed" when the fingerprint failed, timed out or was denied, so the held read stays as it is. The held
    /// read is never given up here: a merged read replaces it only when held.
    /// </summary>
    /// <summary>Whether an unchanged held/reloaded SQL Server unit that left definitions or children out for memory now has
    /// enough room above its cutoff floor to read whole again (matching <see cref="DueOnUseLocked"/> so due marks never loop).</summary>
    internal bool ShouldRecoverUnchanged(DatabaseIndex unit)
    {
        var needed = Math.Max(unit.NeededBytes, unit.Stub.NeededBytes);
        if (unit.LeftOut > 0)
        {
            if (needed > 0)
            {
                if (needed > Limits.MemoryBytes / 2) return false;
                return FreeRetryRoomBytes(Limits.NamesReserveBytes, unit) > needed;
            }
            if (!EvictionEnabled) return budget.Free >= Limits.NamesReserveBytes + unit.Bytes;
            var size = Math.Max(unit.Bytes, Math.Max(unit.Stub.LastBytes, unit.SavedSummary?.MemoryBytes ?? 0));
            if (size >= Limits.MemoryBytes / 2) return false;
            var required = Math.Min(Limits.MemoryBytes / 2, size + Math.Max(size, 4096L));
            return FreeRetryRoomBytes(Limits.NamesReserveBytes, unit) >= required;
        }
        if (unit.ChildrenLeftOut || unit.Stub.ChildrenLeftOut)
        {
            if (needed == 0) return true;
            if (needed > Limits.MemoryBytes / 2) return false;
            return FreeRetryRoomBytes(0, unit) > needed;
        }
        return false;
    }

    /// <summary>Whether an unchanged saved SQL Server unit (evaluated from its sealed header before unpacking Names) that left
    /// definitions or children out for memory now has enough room under the admission rule to read whole again.</summary>
    internal bool ShouldRecoverUnchanged(IndexUnitSummary summary, long recordedNeed)
    {
        var needed = Math.Max(recordedNeed, summary.NeededBytes);
        if ((summary.Flags & IndexUnitSummary.Flag.LeftOut) != 0)
        {
            if (needed > 0)
            {
                if (needed > Limits.MemoryBytes / 2) return false;
                return FreeRetryRoomBytes(Limits.NamesReserveBytes) > needed;
            }
            if (!EvictionEnabled) return budget.Free >= Limits.NamesReserveBytes + summary.MemoryBytes;
            var size = Math.Max(summary.MemoryBytes, IndexStub.Bytes);
            if (size >= Limits.MemoryBytes / 2) return false;
            var required = Math.Min(Limits.MemoryBytes / 2, size + Math.Max(size, 4096L));
            return FreeRetryRoomBytes(Limits.NamesReserveBytes) >= required;
        }
        if (!summary.Children)
        {
            if (needed == 0) return true;
            if (needed > Limits.MemoryBytes / 2) return false;
            return FreeRetryRoomBytes(0) > needed;
        }
        return false;
    }

    /// <summary>Estimates the total recovery reservation bytes for a SQL Server left-out database recovery, aligned with
    /// <see cref="ShouldRecoverUnchanged"/>: includes unpooled <see cref="StringPool"/> text bytes on cold/stub/cold-children
    /// units and uses the 2x size baseline when legacy <c>NeededBytes == 0</c>.</summary>
    private long EstimateSqlRecoveryReserveBytes(IndexUnitSummary? summary, DatabaseIndex? held, long recordedNeed)
    {
        var maxHalf = Math.Max(4096L, Limits.MemoryBytes / 2);
        long unpooledTexts = 0;
        if (summary is not null)
        {
            if (held is null || held.StubOnly)
                unpooledTexts += Math.Max(0, IndexUnitCodec.PureNamesBytes(summary) - (long)summary.NamesEntries * IndexMemory.RecordBytes)
                    + (long)summary.NamesEntries * StringPool.EntryBytes;
            if (held is null || !held.IsHot(IndexLedgerTier.Children))
                unpooledTexts += Math.Max(0, summary.RawBytes[(int)IndexSection.ChildNames]);
        }
        else if (held is { StubOnly: true })
        {
            unpooledTexts += Math.Max(0, held.Stub.LastBytes);
        }
        var needed = Math.Max(recordedNeed, Math.Max(summary?.NeededBytes ?? 0, held is not null ? Math.Max(held.NeededBytes, held.Stub.NeededBytes) : 0));
        long recover;
        if (needed > 0)
        {
            recover = Math.Min(maxHalf, Math.Max(needed + unpooledTexts, summary?.MemoryBytes ?? 0));
        }
        else
        {
            var size = Math.Max(held?.Bytes ?? 0, Math.Max(held?.Stub.LastBytes ?? 0, Math.Max(summary?.MemoryBytes ?? 0, IndexStub.Bytes)));
            var required = Math.Min(maxHalf, size + Math.Max(size, 4096L));
            recover = Math.Min(maxHalf, required + unpooledTexts);
        }
        return Math.Max(recover, 4096L);
    }

    private async Task<string> RecheckAsync(SqlConnection connection, State state, string database, DatabaseIndex held, SqlRender render, bool definitions, bool perDatabase, bool children,
        CancellationToken token, CancellationToken stop, IndexBuildLease? lease = null)
    {
        var saved = SqlSync.From(held.Sync.Span)!.Value;
        // A selective re-read carries its fingerprint check's number, taken before anything is read, and is built on the held
        // copy's version: a save another connection makes meanwhile (D17) is newer than what this one listed, so it wins.
        var number = Store.ReadNumber();
        SqlFingerprint? fingerprint;
        try { fingerprint = await FingerprintAsync(connection, database, render, state.InMaster, perDatabase, token); }
        catch (Exception error) when (error is OperationCanceledException or SqlException && lease is { Outgrown: true } && !stop.IsCancellationRequested) { throw new BuildOutgrownException(); }
        catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !stop.IsCancellationRequested) { return "failed"; }
        if (fingerprint is not { } now) return "whole";
        var compared = now.Compare(saved, definitions, children);
        if (compared is "identity" or "whole") return "whole";
        // The login sees other objects now: its pools are cleared, so the whole read that follows signs in again.
        if (compared == "permissions")
        {
            ClearForPermissions(state, perDatabase ? database : null);
            return "permissions";
        }
        if (compared == "unchanged")
            // Definitions or children left out for memory come back once free room has grown past NeededBytes, matching DueOnUseLocked.
            return ShouldRecoverUnchanged(held) ? "whole" : "kept";
        if (held.LeftOut > 0) return "whole";
        DatabaseReader? reader = null;
        DatabaseIndex? kept = null;
        long listingCharged = 0;
        void ReleaseListingCharge()
        {
            if (listingCharged <= 0) return;
            budget.Release(listingCharged);
            lease?.ReleaseBytes(listingCharged);
            listingCharged = 0;
        }
        using var selective = CancellationTokenSource.CreateLinkedTokenSource(token);
        selective.CancelAfter(SelectiveBudget ?? Limits.DatabaseBudget / 3);
        try
        {
            // Cold Listing is loaded outside coordinator/total/SqlConnection in CheckOneAsync (no hold-and-wait).
            if (held.Extra.IsEmpty)
                return held.DiskCopy == IndexDiskCopy.Saved && Store.Saves ? "load-listing" : "whole";
            var entryCount = held.Table.Count > 0 ? held.Table.Count : held.Stub.Objects;
            if (SqlListing.View(held.Extra, entryCount) is not { } listing) return "whole";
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
                RecordNeed(state, database, listingCharged);
                RebuildFallbackForChecks?.Invoke(database, "listing-room");
                return "whole";
            }
            var basePlan = SqlReloadPlan.Of(listing, rows);
            if (!basePlan.Worth(rows.Count)) return "whole";
            // Cold Names/Children/Definitions are loaded outside coordinator/total/SqlConnection/listingCharged in CheckOneAsync.
            if (!held.FullyHot)
                return held.DiskCopy == IndexDiskCopy.Saved && Store.Saves ? "load-parts" : "whole";
            EnsureNotPartialForRebuild(held, "RecheckAsync");
            var plan = await WidenAsync(connection, database, render, perDatabase, basePlan, listing, held.Table, rows, selective.Token);
            if (AfterListing is { } listed) await listed(database);
            if (!plan.Worth(rows.Count)) return "whole";
            reader = new DatabaseReader(database, Limits, pool, held, lease) { Number = number, BuiltOnVersion = held.Version };
            if (!reader.Seed(held, listing, plan.Keeps)) return "whole";
            ReleaseListingCharge();
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            var ids = Ids(plan.Reread);
            if (BeforeRead is { } before) await before(database);
            InDatabase(command, database, perDatabase, ObjectSearchSql.Batch(render, definitions, children, only: true), ids);
            var merged = await ReadBatchAsync(command, rows => reader.ReadAsync(rows, definitions, selective.Token, children), read => kept = read, selective.Token);
            if (merged is null) return "whole";
            kept = null;
            void PutMerged(DatabaseIndex read)
            {
                if (lease is { ReadAlone: true }) read.ReadAloneRelease = lease.HandOffReadAlone();
                read.QueueBytes = lease is not null ? Math.Max(read.Bytes, lease.ChargedBytes + read.Credited) : read.Bytes;
                Holding(state.Index, children)(read);
                RecordNeed(state, database, read.NeededBytes);
            }
            await HoldVerifiedAsync(connection, state, database, render, perDatabase, now, merged, reader, definitions, children, ids, PutMerged, stop);
            return "reread";
        }
        catch (BuildOutgrownException)
        {
            if (kept is not null) { state.Index.Abandon(kept); kept = null; }
            reader?.Abandon();
            if (lease is { ChargedBytes: > 0 }) lease.ReleaseBytes(lease.ChargedBytes);
            throw;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && lease is { Outgrown: true } && !stop.IsCancellationRequested)
        {
            if (kept is not null) { state.Index.Abandon(kept); kept = null; }
            reader?.Abandon();
            if (lease is { ChargedBytes: > 0 }) lease.ReleaseBytes(lease.ChargedBytes);
            throw new BuildOutgrownException();
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException && !stop.IsCancellationRequested)
        {
            // Returning "whole" immediately falls through to ReadAsync while state.Index still holds `held`: abandon any partial
            // `kept` cleanly so no unverified save or zombie lease charge / read-alone slot is leaked.
            if (kept is not null) { state.Index.Abandon(kept); kept = null; }
            reader?.Abandon();
            if (lease is { ChargedBytes: > 0 }) lease.ReleaseBytes(lease.ChargedBytes);
            return "whole";
        }
        catch
        {
            if (kept is not null) { state.Index.Abandon(kept); kept = null; }
            reader?.Abandon();
            if (lease is { ChargedBytes: > 0 }) lease.ReleaseBytes(lease.ChargedBytes);
            throw;
        }
        finally
        {
            ReleaseListingCharge();
        }
    }
}
