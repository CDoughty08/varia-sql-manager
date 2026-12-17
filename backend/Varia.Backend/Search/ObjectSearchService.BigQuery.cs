using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Threading.Channels;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Search;

/// <summary>
/// explorer.index for BigQuery handles (docs/object-search.md, BigQuery): the same per-connection index, budget and search as SQL
/// Server's, with one read per dataset (Database the project, Dataset the dataset) built from free REST calls in three prioritized
/// waves. Wave 1 lists and details the billing project whole so IntelliSense and Search Objects are ready immediately; wave 2
/// discovers accessible projects (unless AllProjects is false) and lists names across starred and discovered projects; wave 3
/// reads details (columns and definitions) for starred projects first, then discovered projects, stopping early if memory gets
/// tight. An object an earlier read already detailed is reused while its creation time (and, for routines and models, its last
/// change) is the same, unless the build re-reads its scope (Object Explorer's Refresh) or DDL marked its dataset stale.
/// </summary>
internal sealed partial class ObjectSearchService
{
    /// <summary>The BigQuery kinds the index holds and the subtype variants a search's kinds may name (src/shared/explorer/search.ts).</summary>
    public static readonly string[] BigQueryKinds = ["bqDataset", "bqTable", "bqView", "bqMaterializedView", "bqExternalTable", "bqRoutine", "bqModel", "bqColumn", .. SearchQuery.Variants];

    private const int MaxRecentProjects = 64;
    /// <summary>Maximum number of BigQuery pass-1 datasets kept in <c>pendingPass2</c> before flushing the oldest batch of up to 100 (D14).</summary>
    internal const int MaxPendingPass2 = 100;
    private readonly object pendingPass2Gate = new();
    private readonly LinkedList<PendingPass2Entry> pendingPass2Order = new();
    private readonly Dictionary<(State State, string Key), LinkedListNode<PendingPass2Entry>> pendingPass2Map = [];

    private sealed record PendingPass2Entry(State State, IndexStoreScope Scope, string Key, DatabaseIndex Read, long Bytes);

    /// <summary>How many BigQuery datasets had both a pass-1 save and a pass-2 save committed to the store (D14 metric).</summary>
    internal long DatasetsWrittenTwice => Store.DatasetsWrittenTwice;
    /// <summary>Number of BigQuery pass-1 datasets currently awaiting pass 2 without a save yet.</summary>
    internal int PendingPass2Count { get { lock (pendingPass2Gate) return pendingPass2Map.Count; } }

    /// <summary>Test seam: flushes up to <see cref="MaxPendingPass2"/> oldest <c>pendingPass2</c> datasets immediately.</summary>
    internal Task<bool> FlushPendingPass2ForTestsAsync() => FlushPendingPass2Async(CancellationToken.None);

    /// <summary>Test seam: invokes <see cref="TrackPendingPass2Locked"/> and <see cref="DispatchPendingPass2Flushes"/> for a connection's held read.</summary>
    internal void TrackPendingPass2ForTests(string connectionId, IndexStoreScope scope, DatabaseIndex read, long bytes)
    {
        var state = GetOrAddState(connectionId);
        long replacedBytes;
        List<(IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)>? flushes;
        lock (state.Gate) TrackPendingPass2Locked(state, scope, read, bytes, out replacedBytes, out flushes);
        if (replacedBytes > 0) coordinator.RemovePendingPass2(replacedBytes);
        DispatchPendingPass2Flushes(flushes);
    }

    /// <summary>Under <c>state.Gate</c>: tracks a pass-1 BigQuery dataset in the bounded <c>pendingPass2</c> window (at most
    /// <see cref="MaxPendingPass2"/> datasets and inside the write-queue cap), dequeuing oldest batches of up to 100 for
    /// <see cref="DispatchPendingPass2Flushes"/> outside <c>state.Gate</c>. Lock order: <c>state.Gate</c> -> <c>pendingPass2Gate</c> -> <c>coordinator.gate</c>.</summary>
    private void TrackPendingPass2Locked(State state, IndexStoreScope scope, DatabaseIndex read, long bytes,
        out long replacedBytes, out List<(IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)>? flushes)
    {
        bytes = Math.Max(0, bytes);
        replacedBytes = 0;
        flushes = null;
        lock (pendingPass2Gate)
        {
            var mapKey = (state, read.Key);
            if (pendingPass2Map.Remove(mapKey, out var existing))
            {
                pendingPass2Order.Remove(existing);
                replacedBytes = existing.Value.Bytes;
            }
            var node = pendingPass2Order.AddLast(new PendingPass2Entry(state, scope, read.Key, read, bytes));
            pendingPass2Map[mapKey] = node;
            coordinator.AddPendingPass2(bytes);
            var cap = Limits.Shares.WriteQueueCap;
            long dequeuedBytes = replacedBytes;
            while (pendingPass2Order.Count > MaxPendingPass2
                || (cap > 0 && pendingPass2Order.Count > 0 && Store.QueuedWriteBytes + Math.Max(0, coordinator.PendingPass2Bytes - dequeuedBytes) >= cap))
            {
                var take = Math.Min(MaxPendingPass2, pendingPass2Order.Count);
                var batch = DequeuePendingPass2Locked(take, filter: null);
                if (batch is null) break;
                dequeuedBytes += batch.Value.Bytes;
                (flushes ??= []).Add(batch.Value);
            }
        }
    }

    /// <summary>Removes a dataset from <c>pendingPass2</c> (when pass 2 replaces it or it is dropped).</summary>
    private void RemovePendingPass2(State state, string key, bool savedByPass2)
    {
        _ = savedByPass2;
        long removedBytes = 0;
        lock (pendingPass2Gate)
        {
            var mapKey = (state, key);
            if (pendingPass2Map.Remove(mapKey, out var node))
            {
                pendingPass2Order.Remove(node);
                removedBytes = node.Value.Bytes;
            }
        }
        if (removedBytes > 0) coordinator.RemovePendingPass2(removedBytes);
    }

    /// <summary>Flushes up to <see cref="MaxPendingPass2"/> oldest <c>pendingPass2</c> datasets before any build unit waits at
    /// the write-queue cap (D14). Returns true when at least one dataset was flushed.</summary>
    private Task<bool> FlushPendingPass2Async(CancellationToken _)
    {
        (IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)? batch;
        lock (pendingPass2Gate) batch = DequeuePendingPass2Locked(MaxPendingPass2, filter: null);
        if (batch is null) return Task.FromResult(false);
        // Enqueue into IndexStore BEFORE subtracting from coordinator.PendingPass2Bytes so queued bytes never dip momentarily to 0.
        Store.SaveBatch(batch.Value.Scope, batch.Value.Reads);
        coordinator.RemovePendingPass2(batch.Value.Bytes);
        return Task.FromResult(true);
    }

    /// <summary>Flushes all remaining <c>pendingPass2</c> datasets for <paramref name="state"/> in batches of up to 100 (called
    /// when a build stops, ends, or its connection closes).</summary>
    private void FlushPendingPass2For(State state, bool clearFlushed = false)
    {
        List<(IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)>? flushes = null;
        lock (pendingPass2Gate)
        {
            while (true)
            {
                var batch = DequeuePendingPass2Locked(MaxPendingPass2, state);
                if (batch is null) break;
                (flushes ??= []).Add(batch.Value);
            }
            _ = clearFlushed;
        }
        DispatchPendingPass2Flushes(flushes);
    }

    private (IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)? DequeuePendingPass2Locked(int maxCount, State? filter)
    {
        LinkedListNode<PendingPass2Entry>? first = null;
        for (var cur = pendingPass2Order.First; cur is not null; cur = cur.Next)
            if (filter is null || ReferenceEquals(cur.Value.State, filter)) { first = cur; break; }
        if (first is null) return null;
        var scope = first.Value.Scope;
        var reads = new List<DatabaseIndex>(Math.Min(maxCount, pendingPass2Order.Count));
        long totalBytes = 0;
        var node = first;
        while (node is not null && reads.Count < maxCount)
        {
            var next = node.Next;
            var entry = node.Value;
            if ((filter is null || ReferenceEquals(entry.State, filter)) && ReferenceEquals(entry.Scope, scope))
            {
                pendingPass2Order.Remove(node);
                pendingPass2Map.Remove((entry.State, entry.Key));
                entry.Read.PendingPass2 = false;
                reads.Add(entry.Read);
                totalBytes += entry.Bytes;
            }
            node = next;
        }
        return reads.Count > 0 ? (scope, reads, totalBytes) : null;
    }

    private void DispatchPendingPass2Flushes(List<(IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)>? flushes)
    {
        if (flushes is null) return;
        foreach (var (scope, reads, bytes) in flushes)
        {
            // Enqueue into IndexStore BEFORE subtracting from coordinator.PendingPass2Bytes so queued bytes never dip momentarily to 0.
            Store.SaveBatch(scope, reads);
            coordinator.RemovePendingPass2(bytes);
        }
    }

    /// <summary>Negative cache TTL for 404/403 JIT hydration misses (test seam).</summary>
    internal TimeSpan HydrateNegativeTtl { get; set; } = TimeSpan.FromMinutes(2);
    /// <summary>Max free JIT REST calls per minute per connection (test seam).</summary>
    internal int HydrateMaxPerMinute { get; set; } = LanguageHydrateLimits.MaxPerMinute;
    /// <summary>BigQuery pass-2 detail admission permits (test seam; defaults to <see cref="BigQueryIndexLimits.DetailObjects"/>).</summary>
    internal int DetailAdmissionPermits { get; set; } = BigQueryIndexLimits.DetailObjects;

    private volatile bool skipShortLived = true;
    /// <summary>Options' <c>objectExplorer.search.bigQuerySkipShortLived</c> as the last BigQuery build sent it (on until one says
    /// otherwise): one value for the whole backend, which every listing, Apply, hydrate and bigquery.properties read, so no two
    /// readers keep different objects from one listing.</summary>
    internal bool SkipShortLived
    {
        get => skipShortLived;
        set
        {
            if (skipShortLived == value) return;
            skipShortLived = value;
            // What a listing leaves out changes with it: the overlays of claimed tables start again from the next listings.
            foreach (var state in states.Values) lock (state.Gate) state.ShortLivedOverlay.Clear();
        }
    }

    /// <summary>A listing's entries under <see cref="SkipShortLived"/>, and its digest: pass 1 and the single-unit re-read both make
    /// them here, so they agree. Records how many short-lived tables the dataset's listing left out, for the status, and which of
    /// them this connection's query tabs made, for completion (<see cref="SetShortLivedLocked"/>).</summary>
    private (List<BigQueryEntry> Entries, string Digest) ListedEntries(State state, string project, string dataset, BigQueryListing listing)
    {
        var shortLived = new List<BigQueryShortLivedTable>();
        var entries = BigQueryEntries.FromListing(listing, SkipShortLived, out var leftOut, shortLived);
        lock (state.Gate)
        {
            var claimed = ClaimsOf(state.Connection);
            if (leftOut > 0) state.ShortLivedLeftOut[(project, dataset)] = leftOut;
            else state.ShortLivedLeftOut.Remove((project, dataset));
            SetShortLivedLocked(state, project, dataset, claimed, shortLived, listing.Cut);
        }
        return (entries, BigQueryEntries.ListingDigest(entries, listing.Cut));
    }

    /// <summary>Whether a detail read on its own (hydrate, bigquery.properties) is of a short-lived table the index leaves out.</summary>
    private bool LeftOutShortLived(BigQueryDetail? detail) => SkipShortLived && detail is not null && BigQueryEntries.ShortLived(detail.Created, detail.Expires);

    private sealed partial class State
    {
        /// <summary>Short-lived tables each dataset's last listing left out (under Gate): kept per dataset, so a build that lists only
        /// some datasets leaves the others' counts, and dropped only when the dataset goes (NOT_FOUND, no longer listed) or a full
        /// build ends no longer tracking its project, not when its skip is cleared, so the total stays stable; the status sums those
        /// the index holds.</summary>
        public readonly Dictionary<(string Project, string Dataset), int> ShortLivedLeftOut = [];
        /// <summary>Recently queried projects on this connection (project → monotonic sequence, capped at <see cref="MaxRecentProjects"/>; under Gate).</summary>
        public readonly Dictionary<string, long> RecentProjects = new(StringComparer.Ordinal);
        public long RecentProjectsSeq;
        /// <summary>External projects whose individual objects were hydrated via language.hydrate with allowExternal: true (excluded from top-level Projects until starred/discovered; under Gate).</summary>
        public readonly HashSet<string> ExternalHydratedProjects = new(StringComparer.Ordinal);
        /// <summary>Datasets holding only individual JIT-hydrated objects (no full dataset listing yet; reported Partial until indexed; under Gate).</summary>
        public readonly HashSet<(string Project, string Dataset)> HydratedOnlyDatasets = [];
        /// <summary>Short negative cache for 404/403 JIT hydration misses, bounded to <see cref="LanguageHydrateLimits.MaxNegativeEntries"/> (under Gate).</summary>
        public readonly Dictionary<(string Project, string Dataset, string Name, bool IsRoutine), (string Status, string? Code, DateTime ExpiresAt)> HydrateNegativeCache = [];
        /// <summary>Per-connection sliding 60-second window of JIT REST hydration timestamps (UTC ticks; under Gate).</summary>
        public readonly Queue<long> HydrateWindowTicks = new();
        /// <summary>Per-connection concurrency gate for JIT REST calls.</summary>
        public readonly SemaphoreSlim HydrateGate = new(LanguageHydrateLimits.MaxConcurrent, LanguageHydrateLimits.MaxConcurrent);
        /// <summary>In-flight JIT hydrations keyed by target and kind so concurrent requests coalesce (under Gate).</summary>
        public readonly Dictionary<(string Project, string Dataset, string Name, bool IsRoutine), Task<LanguageHydrateOutcome>> HydrateInFlight = [];
        /// <summary>True only while a full multi-wave BigQuery index build is in progress (not scoped or stale-only refreshes; under Gate).</summary>
        public bool FullBuild;
    }

    /// <summary>Records recently queried BigQuery projects so top-level project lookup and cross-project jump boost them above other discovered projects.</summary>
    public void RecordQueriedProjects(string connectionId, IEnumerable<string> projects)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery) return;
            RecordQueriedProjectsLocked(state, projects);
        }
    }

    private static void RecordQueriedProjectsLocked(State state, IEnumerable<string> projects)
    {
        foreach (var project in projects)
        {
            if (!BqNames.IsProject(project)) continue;
            state.RecentProjects[project] = ++state.RecentProjectsSeq;
            if (state.RecentProjects.Count > MaxRecentProjects)
            {
                string? oldest = null;
                var oldestSeq = long.MaxValue;
                foreach (var pair in state.RecentProjects)
                    if (pair.Value < oldestSeq) { oldestSeq = pair.Value; oldest = pair.Key; }
                if (oldest is not null) state.RecentProjects.Remove(oldest);
            }
        }
    }

    private static void ClearHydrateNegativeCacheLocked(State state, string? project = null, string? dataset = null)
    {
        if (state.HydrateNegativeCache.Count == 0) return;
        if (project is null) { state.HydrateNegativeCache.Clear(); return; }
        foreach (var key in state.HydrateNegativeCache.Keys.Where(k => k.Project == project && (dataset is null || k.Dataset == dataset)).ToList())
            state.HydrateNegativeCache.Remove(key);
    }

    /// <summary>Records that DDL changed a dataset (a CREATE, ALTER or DROP run from a query tab): the next build reads it whole, and a
    /// build asked for stale datasets only (Stale) reads just those. A connection with no BigQuery index keeps no mark.</summary>
    public void MarkStale(string connectionId, string project, string dataset)
    {
        if (!BqNames.IsProject(project) || !BqNames.IsDataset(dataset) || !states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery) return;
            state.Stale[(project, dataset)] = ++state.StaleMarks;
            state.RemoteStaleSeq.Remove((project, dataset));
            state.Relist.Remove((project, dataset));
            MarkedNowLocked(state, project, dataset);
            ClearHydrateNegativeCacheLocked(state, project, dataset);
            // What was saved of the dataset is stale from here: its file goes until a build has read it again.
            state.Index.Sink?.Stale(project, dataset);
        }
    }

    /// <summary>Records DDL on a dataset against what is saved for the principal that ran it: its row becomes a hint row, and no
    /// connection of the principal saves a read of it begun before now. Whole-project marks (D13, <paramref name="dataset"/> null)
    /// keep stored rows and cold parts and refuse nothing.</summary>
    public void MarkSavedStale(string? principal, string project, string? dataset)
    {
        if (!BqNames.IsProject(project) || dataset is null || !BqNames.IsDataset(dataset) || IndexStoreScope.BigQuery(principal) is not { } scope) return;
        Store.MarkStale(scope, project, dataset);
    }

    /// <summary>Records that DDL may have changed any dataset of a project, which ones unknown (a script whose statements could not
    /// all be read): under D13, keeps stored rows and cold parts, refuses nothing, and marks the project so the next stale-only
    /// build lists its datasets again and gives each a re-list mark (<see cref="State.Relist"/>).</summary>
    public void MarkProjectStale(string connectionId, string project)
    {
        if (!BqNames.IsProject(project) || !states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery) return;
            state.StaleProjects[project] = ++state.StaleMarks;
            MarkedNowLocked(state, project, null);
            ClearHydrateNegativeCacheLocked(state, project);
        }
    }

    /// <summary>Marks a dataset for re-listing (D13's set): used by Spread, hydrated re-created tables, and 3-try fallbacks.</summary>
    private void MarkRelist(State state, string project, string dataset)
    {
        if (!BqNames.IsProject(project) || !BqNames.IsDataset(dataset)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery || state.Closed) return;
            if (!state.Stale.ContainsKey((project, dataset)))
            {
                state.Relist[(project, dataset)] = ++state.StaleMarks;
                MarkedNowLocked(state, project, dataset);
            }
        }
    }

    /// <summary>DDL can invalidate a still-hot dataset without replacing its read. Recheck both identity and
    /// freshness before publishing hints, including pending details newer than the lookup snapshot.</summary>
    internal bool BigQueryHintsCurrent(string connectionId, DatabaseIndex read)
    {
        if (read.Dataset is not { } dataset || !states.TryGetValue(connectionId, out var state)) return false;
        var project = read.Database;
        var scope = state.Index.Sink?.Scope;
        lock (pendingDetailsGate)
            if (pendingDatasets.TryGetValue((scope?.SeedHex ?? "", project, dataset), out var pending) && pending.Items.Count > 0) return false;
        // A newer detail dropped for space has left the overlay. Check both the slot and this copy outside the locks.
        if (Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, read) > 0) return false;
        lock (state.Gate)
            return state.BigQuery && !state.Closed && !state.Building && !read.FailedPart &&
                ReferenceEquals(state.Index.Get(read.Key), read) && !state.Stale.ContainsKey((project, dataset)) &&
                !state.Relist.ContainsKey((project, dataset)) && !state.StaleProjects.ContainsKey(project) &&
                !state.Due.ContainsKey(read.Key) && !state.DatasetSkips.ContainsKey((project, dataset)) &&
                !state.ProjectListingSkips.ContainsKey(project) && state.NamesOnly?.Contains(project) != true;
    }

    /// <summary>Test seam: a connection's index counts as a BigQuery one, so DDL marks land on it without a build.</summary>
    internal void TrackBigQuery(string connectionId)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate) state.BigQuery = true;
    }

    /// <summary>The newest stale mark not yet spent on a connection, or null (a query's result carries it, docs/object-search.md).</summary>
    public long? StaleMarkOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return null;
        lock (state.Gate) return state.StaleMark;
    }

    /// <summary>Atomically marks a dataset stale if the connection's BigQuery index tracks <paramref name="project"/> (billing, starred, discovered, in-flight, or held).</summary>
    public void MarkStaleIfTracked(string connectionId, string billingProject, string project, string dataset)
    {
        if (!BqNames.IsProject(project) || !BqNames.IsDataset(dataset) || !states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (!state.BigQuery) return;
            ClearHydrateNegativeCacheLocked(state, project, dataset);
            if (project == billingProject
                || state.StarredProjects.Contains(project, StringComparer.Ordinal)
                || state.DiscoveredProjects.Contains(project, StringComparer.Ordinal)
                || state.InFlightProjects.Contains(project)
                || state.Index.Databases.Any(read => read.Dataset is not null && read.Database == project))
            {
                state.Stale[(project, dataset)] = ++state.StaleMarks;
                state.RemoteStaleSeq.Remove((project, dataset));
                state.Relist.Remove((project, dataset));
                MarkedNowLocked(state, project, dataset);
                state.Index.Sink?.Stale(project, dataset);
            }
        }
    }

    /// <summary>Whether the connection's BigQuery index tracks <paramref name="project"/> (starred, discovered, in-flight, or held).</summary>
    public bool TracksBigQueryProject(string connectionId, string project)
    {
        if (!states.TryGetValue(connectionId, out var state)) return false;
        lock (state.Gate)
            return state.BigQuery && (state.StarredProjects.Contains(project, StringComparer.Ordinal)
                || state.DiscoveredProjects.Contains(project, StringComparer.Ordinal)
                || state.InFlightProjects.Contains(project)
                || state.Index.Databases.Any(read => read.Dataset is not null && read.Database == project));
    }

    /// <summary>Whether BigQuery's memory floors are active: when saving AND eviction are both enabled, the floors fold into the
    /// cache (admission and eviction decide instead); with saving off (or no store) or eviction off, today's floors stay (K19).</summary>
    internal bool BigQueryFloorsActive => !(EvictionEnabled && Store.Saves);

    internal long BigQueryNamesFloor => BigQueryFloorsActive ? Limits.BigQueryNamesFloorBytes : 0;

    internal long BigQueryDetailsFloor(bool discovered, bool holds) =>
        BigQueryFloorsActive ? Limits.BigQueryDetailsFloor(discovered, holds) : 0;

    internal long BigQueryDiscoveredFloor => BigQueryFloorsActive ? Limits.BigQueryDiscoveredFloorBytes : 0;

    /// <summary>The editor's lookup into a BigQuery connection's index (<see cref="BigQueryLookup"/>): a snapshot of its build's state
    /// and the reads held now. A connection with no index yet still answers its billing project.</summary>
    internal BigQueryLookup LookupBigQuery(string connectionId, string billing, IndexReservation? reservation = null)
    {
        if (!states.TryGetValue(connectionId, out var state)) return new(billing, [], [], null, [], false, false, budget, Changed, ledger: ledger, reservation: reservation);
        var overlay = SnapshotPendingOverlay(state);
        lock (state.Gate)
        {
            if (!state.BigQuery) return new(billing, [], [], null, [], false, false, budget, Changed, ledger: ledger, reservation: reservation);
            var databases = state.Index.Databases;
            var externalOnly = new HashSet<string>(state.ExternalHydratedProjects, StringComparer.Ordinal);
            externalOnly.Remove(billing);
            foreach (var project in state.StarredProjects) externalOnly.Remove(project);
            foreach (var project in state.DiscoveredProjects) externalOnly.Remove(project);
            List<string> others =
            [
                .. state.StarredProjects,
                .. state.DiscoveredProjects,
                .. databases.Where(read => read.Dataset is not null && !externalOnly.Contains(read.Database)).Select(read => read.Database).Order(StringComparer.Ordinal)
            ];
            var recent = state.RecentProjects.OrderByDescending(pair => pair.Value).Select(pair => pair.Key).ToList();
            return new(billing, others, databases, state.NamesOnly, state.Skipped.ToList(), state.Building, state.Built, budget, Changed,
                [.. state.PartialProjects], new Dictionary<string, ObjectIndexSkip>(state.ProjectListingSkips, StringComparer.Ordinal),
                new Dictionary<(string Project, string Dataset), ObjectIndexSkip>(state.DatasetSkips), BigQueryNamesFloor,
                starredProjects: [.. state.StarredProjects], recentProjects: recent, phase: state.FullBuild ? state.Phase : null,
                externalHydratedProjects: [.. externalOnly], hydratedOnlyDatasets: [.. state.HydratedOnlyDatasets],
                ledger: ledger, reservation: reservation, onUsed: state.Index.Sink is { } sink ? sink.Used : null, pendingOverlay: overlay,
                shortLived: LiveShortLivedLocked(state, ClaimsOf(connectionId)));
        }
    }

    /// <summary>The dataset reads a connection's index holds (the checks read it).</summary>
    internal IReadOnlyList<DatabaseIndex> HeldOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.Index.Databases];
    }

    /// <summary>The datasets marked stale on a connection (the checks read it).</summary>
    internal IReadOnlyCollection<(string Project, string Dataset)> StaleOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.Stale.Keys];
    }

    /// <summary>The projects marked stale whole on a connection (the checks read it).</summary>
    internal IReadOnlyCollection<string> StaleProjectsOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.StaleProjects.Keys];
    }

    /// <summary>The datasets marked for re-listing (D13) on a connection (the checks read it).</summary>
    internal IReadOnlyCollection<(string Project, string Dataset)> RelistOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.Relist.Keys];
    }

    /// <summary>The datasets with a short-lived count on a connection, held or not (the checks read it).</summary>
    internal IReadOnlyCollection<(string Project, string Dataset)> ShortLivedLeftOutOf(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return [];
        lock (state.Gate) return [.. state.ShortLivedLeftOut.Keys];
    }

    /// <summary>Whether a BigQuery index request is a refresh the user asked for (Ctrl+Shift+R's scoped read, Object Explorer's
    /// Refresh on a project or dataset): only that, or a DDL mark's read, writes again a dataset flagged too large to save. An
    /// automatic scoped read (a project just starred, an open tab's scope, <c>missingOnly</c>) is not one.</summary>
    internal static bool ExplicitRefresh(ObjectIndexArgs args) => args.Refresh == true && args.Scope is not null && args.MissingOnly != true;

    public async Task<ObjectIndexResult> IndexBigQueryAsync(ObjectIndexArgs args, IBigQueryIndexSource source, CancellationToken token, Action<object>? progress = null)
    {
        var watch = Stopwatch.StartNew();
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        // A check of one database, or of every one, is SQL Server's (a BigQuery check reads what its marks name).
        if (args.Database is not null || args.CheckAll is not null) throw Invalid(args.Database is not null ? "database." : "checkAll.");
        if (args.StarredProjects is { } rawStarred && (rawStarred.Count > BigQueryIndexLimits.StarredProjects || rawStarred.Any(project => !BqNames.IsProject(project))))
            throw Invalid("starredProjects.");
        var billing = source.BillingProject(args.ConnectionId);
        var allProjects = args.AllProjects ?? true;
        var maxProjects = args.MaxProjects ?? BigQueryIndexLimits.MaxProjects;
        if (maxProjects < 1 || maxProjects > BigQueryIndexLimits.MaxProjectsCap) throw Invalid("maxProjects.");
        var starred = (args.StarredProjects ?? []).Where(project => project != billing).Distinct(StringComparer.Ordinal).ToList();
        var starredSet = starred.ToHashSet(StringComparer.Ordinal);
        var scope = args.Scope;
        var missingOnly = args.MissingOnly == true;
        // An explicit refresh the user asked for (Ctrl+Shift+R, Object Explorer's Refresh), as opposed to an automatic scoped read
        // (a newly starred project, an open tab's scope): only it retries a dataset flagged too large to save (ExplicitRefresh).
        var userRefresh = ExplicitRefresh(args);
        var staleOnly = args.Stale == true;
        if (scope is not null && (!BqNames.IsProject(scope.Project) || scope.Dataset is { } only && !BqNames.IsDataset(only))) throw Invalid("scope.");
        if (scope is not null && staleOnly) throw Invalid("stale.");
        if (missingOnly && scope is null) throw Invalid("missingOnly.");
        if (args.Refresh is not null && (args.Refresh != true || scope is null || missingOnly)) throw Invalid("refresh.");
        // The billed bulk path reads only what the estimate covered: billing and starred projects, never auto-discovered ones.
        var bulkProjects = new HashSet<string>(StringComparer.Ordinal) { billing };
        foreach (var project in starred) bulkProjects.Add(project);
        var bulk = args.Bulk;
        if (bulk is not null && (scope is not null || staleOnly || bulk.Locations is not { Count: > 0 and <= BigQueryBulkSql.MaxLocations }
            || bulk.Locations.Any(item => item is null || !bulkProjects.Contains(item.Project) || !BqNames.IsLocation(item.Location))
            || bulk.MaximumBytesBilled is < 1 or > BigQueryLimits.MaxSafeInteger || bulk.BudgetBytes is not (>= 1 and <= BigQueryLimits.MaxSafeInteger))) throw Invalid("bulk.");
        var definitions = args.Definitions ?? true;
        SetMemoryLimit(args.MemoryLimitMiB);
        if (args.SkipShortLived is { } skipShort) SkipShortLived = skipShort;
        var state = GetOrAddState(args.ConnectionId);
        CaptureBigQuerySource(args.ConnectionId, source);
        // A dataset's file is its verified principal's, whatever project the connection bills.
        state.Index.Sink ??= Store.Sink(IndexStoreScope.BigQuery(source.Principal(args.ConnectionId)));
        // Discovered projects' details keep the most free, so they give way before the billing and starred projects' do. A
        // refresh the user asked of one project or dataset reads it as a starred one, whatever the project.
        bool Discovered(string project) => scope is null && project != billing && !starredSet.Contains(project);
        if (missingOnly && scope is not null)
        {
            // Fast path: when the requested scope is already cleanly covered in the index (no listing/dataset skips, partial cuts, or stale marks), return immediately with 0 API calls.
            lock (state.Gate)
            {
                if (state.BigQuery && state.Built && !state.Building && IsScopeCoveredLocked(state, billing, scope))
                    return new(Status(state), watch.ElapsedMilliseconds);
            }
        }
        using var source2 = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(args.RequestId, args.ConnectionId, source2);
        var stop = source2.Token;
        var finishedBuild = false;
        HashSet<(string Project, string Dataset)> stale;
        HashSet<(string Project, string Dataset)> relist;
        // A stale-only build's due datasets (a search found them older than BigQueryCheckAfter): listed again, reusing what is unchanged.
        List<string> due;
        Dictionary<string, long> wholeProjects;
        List<string> knownProjects;
        List<string> priorNamesOnly;
        List<string> priorPartialProjects;
        // A stale-only build's skips are its targets' (an earlier skip of a dataset or whole project it reads again goes); a scoped one's are the scope's.
        bool InScope(ObjectIndexSkip skip) => scope is not null ? skip.Project == scope.Project && (scope.Dataset is null || skip.Database == scope.Dataset || skip.Database == "")
            : !staleOnly || skip.Project is { } skipProject && (stale.Contains((skipProject, skip.Database)) || relist.Contains((skipProject, skip.Database)) || wholeProjects.ContainsKey(skipProject));
        // The mark each dataset had when this build began reading it: only that mark is cleared, so DDL that lands mid-read stays marked.
        var seen = new ConcurrentDictionary<(string, string), long>();
        var seenRelist = new ConcurrentDictionary<(string, string), long>();
        // The store's stale count as each dataset's read began: DDL from another connection of the principal counts too.
        var storeSeen = new ConcurrentDictionary<(string, string), long>();
        bool Current() => ReferenceEquals(state.Build, source2);
        var skipOrder = 0;
        const int CarriedSkipOffset = 1_000_000;
        lock (state.Gate)
        {
            stale = [.. state.Stale.Keys];
            relist = [.. state.Relist.Keys];
            due = staleOnly ? [.. state.Due.Keys] : [];
            wholeProjects = new Dictionary<string, long>(state.StaleProjects, StringComparer.Ordinal);
            priorNamesOnly = state.NamesOnly is { Count: > 0 } prior ? [.. prior] : [];
            priorPartialProjects = state.PartialProjects.Count > 0 ? [.. state.PartialProjects] : [];
            try { state.Build?.Cancel(); } catch (ObjectDisposedException) { }
            state.Build = source2;
            state.Building = true;
            state.FullBuild = scope is null && !staleOnly;
            state.Checking = staleOnly;
            state.BigQuery = true;
            state.Phase = "names";
            // What the index as a whole holds is a full build's to say: a refresh re-reads part of it with whatever Options says now.
            if (scope is null && !staleOnly)
            {
                state.Definitions = definitions;
                state.Bulk = null;
                state.DatasetSkips.Clear();
                ClearHydrateNegativeCacheLocked(state);
            }
            else if (scope is not null)
            {
                ClearHydrateNegativeCacheLocked(state, scope.Project, scope.Dataset);
            }
            state.InFlightProjects.Clear();
            if (scope is not null) state.InFlightProjects.Add(scope.Project);
            knownProjects = [billing, .. state.StarredProjects, .. state.DiscoveredProjects];
            state.Databases = 0;
            state.Indexed = 0;
            // A full build starts its skip list afresh; a scoped or stale-only one keeps the skips outside what it reads (at high orders so fresh refresh skips take priority).
            var kept = state.Skipped.ToList().Where(skip => !InScope(skip)).ToList();
            state.Skipped = new(MaxSkipped);
            for (var at = 0; at < kept.Count; at++)
                state.Skipped.Add(kept[at] is { Project: "", Database: "" } ? SkipList.Server : CarriedSkipOffset + at, kept[at]);
        }
        long CurrentStaleMark()
        {
            lock (state.Gate) return state.StaleMarks;
        }
        void SetProjectListingSkip(string project, ObjectIndexSkip? skip)
        {
            lock (state.Gate)
            {
                if (!Current()) return;
                if (skip is not null) state.ProjectListingSkips[project] = skip;
                else state.ProjectListingSkips.Remove(project);
            }
        }
        void SetDatasetSkip(string project, string dataset, ObjectIndexSkip? skip)
        {
            lock (state.Gate)
            {
                if (!Current()) return;
                if (skip is not null) state.DatasetSkips[(project, dataset)] = skip;
                else state.DatasetSkips.Remove((project, dataset));
            }
        }
        // Records the dataset's mark as its read begins: a marked dataset is read whole, even when marked after this build began.
        bool Seen((string, string) target)
        {
            lock (state.Gate)
            {
                storeSeen[target] = state.Index.Sink?.StaleSeq ?? long.MaxValue;
                // Tried now: a marked read that fails is asked again once the threshold has passed since (DueOnUseLocked).
                state.Tried[target.Item1 + "\u0001" + target.Item2] = UtcNow().Ticks;
                seenRelist[target] = state.Relist.GetValueOrDefault(target);
                return (seen[target] = state.Stale.GetValueOrDefault(target)) != 0;
            }
        }
        void Clear((string, string) target)
        {
            lock (state.Gate)
                if (!MarkedAfterReadLocked(state, target.Item1, target.Item2, seen.GetValueOrDefault(target), storeSeen.GetValueOrDefault(target, long.MaxValue)))
                    RemoveStaleLocked(state, target);
        }
        void ClearRelist((string, string) target)
        {
            lock (state.Gate)
                if (state.Relist.TryGetValue(target, out var mark) && mark <= seenRelist.GetValueOrDefault(target)) state.Relist.Remove(target);
        }
        void PruneProjectStale(string project, HashSet<string> keptDatasets, long beforeListing)
        {
            lock (state.Gate)
            {
                if (!Current()) return;
                // Only prune stale/relist marks that existed before the dataset listing began; DDL arriving mid-build stays marked.
                foreach (var gone in state.Stale.Where(pair => pair.Key.Project == project && !keptDatasets.Contains(pair.Key.Dataset) && pair.Value <= beforeListing).Select(pair => pair.Key).ToList())
                {
                    RemoveStaleLocked(state, gone);
                    stale.Remove(gone);
                }
                foreach (var gone in state.Relist.Where(pair => pair.Key.Project == project && !keptDatasets.Contains(pair.Key.Dataset) && pair.Value <= beforeListing).Select(pair => pair.Key).ToList())
                {
                    state.Relist.Remove(gone);
                    relist.Remove(gone);
                }
            }
        }
        void PruneProjects(HashSet<string> allowed)
        {
            stop.ThrowIfCancellationRequested();
            lock (state.Gate)
            {
                if (!Current()) throw new OperationCanceledException(stop);
                state.Index.KeepWhere(read => allowed.Contains(read.Database), gone: false);
                foreach (var gone in state.Stale.Keys.Where(key => !allowed.Contains(key.Project)).ToList())
                {
                    RemoveStaleLocked(state, gone);
                    stale.Remove(gone);
                }
                foreach (var gone in state.Relist.Keys.Where(key => !allowed.Contains(key.Project)).ToList())
                {
                    state.Relist.Remove(gone);
                    relist.Remove(gone);
                }
                foreach (var gone in state.StaleProjects.Keys.Where(project => !allowed.Contains(project)).ToList())
                    state.StaleProjects.Remove(gone);
                state.DiscoveredProjects = [.. state.DiscoveredProjects.Where(allowed.Contains)];
                state.PartialProjects.RemoveWhere(project => !allowed.Contains(project));
                state.ExternalHydratedProjects.RemoveWhere(project => !allowed.Contains(project));
                state.HydratedOnlyDatasets.RemoveWhere(pair => !allowed.Contains(pair.Project));
                foreach (var gone in state.ProjectListingSkips.Keys.Where(project => !allowed.Contains(project)).ToList())
                    state.ProjectListingSkips.Remove(gone);
                foreach (var gone in state.DatasetSkips.Keys.Where(key => !allowed.Contains(key.Project)).ToList())
                    state.DatasetSkips.Remove(gone);
                if (state.NamesOnly is { Count: > 0 } currentNamesOnly)
                {
                    var remaining = currentNamesOnly.Where(allowed.Contains).ToList();
                    state.NamesOnly = remaining.Count > 0 ? remaining : null;
                }
            }
        }
        void Skip(ObjectIndexSkip skip)
        {
            var order = skip is { Project: "", Database: "" } ? SkipList.Server : Interlocked.Increment(ref skipOrder) - 1;
            lock (state.Gate) if (Current()) state.Skipped.Add(order, skip);
        }
        ObjectIndexSkip SkipOf(Exception error, string project, string dataset, string? permission)
        {
            var mapped = source.Map(error, project, permission, stop);
            var (code, message) = mapped is RequestException request ? (request.Code, request.Message) : ("CATALOG_ERROR", "BigQuery refused the request.");
            code = code is "PERMISSION_DENIED" or "NOT_FOUND" or "TIMEOUT" or "AUTH_EXPIRED" or "QUOTA" or "API_DISABLED" or "BILLING_DISABLED" or "CONNECTION_LOST" ? code : "CATALOG_ERROR";
            return new(dataset, code, Explorer.ExplorerLabels.Clip(message, 512), Project: project);
        }
        var progressed = Stopwatch.StartNew();
        var reported = TimeSpan.MinValue;
        var progressGate = new object();
        // The last figures reported (sent or held back by ProgressEvery), so a change in throttling alone can be sent with them.
        var lastDone = 0;
        var lastTotal = 0;
        string? lastPhase = null;
        var sentThrottled = false;
        // Ticks left on which the watcher sends the last change in throttling again (progress EVENTs are droppable).
        var throttleRepeats = 0;
        // 1 while wave 2 is still listing projects' datasets: its names total can still grow.
        var listingProjects = 0;
        void Report(int done, int total, string phase, bool last)
        {
            if (progress is null) return;
            // What of the saved index is still unchecked changes as listings check it: a pass's closing report says it again.
            if (last) lock (state.Gate) SavedAtLocked(state);
            lock (progressGate)
            {
                if (ProgressReplaces(last, phase, lastPhase, done, lastDone)) lastDone = done;
                if (ProgressReplaces(last, phase, lastPhase, total, lastTotal)) lastTotal = total;
                lastPhase = phase;
                if (!last && progressed.Elapsed - reported < ProgressEvery) return;
                SendLocked();
            }
        }
        void SendLocked()
        {
            reported = progressed.Elapsed;
            var throttled = source.Throttled(args.ConnectionId);
            if (throttled != sentThrottled) throttleRepeats = ThrottleRepeats;
            sentThrottled = throttled;
            var growing = lastPhase == "names" && Volatile.Read(ref listingProjects) != 0;
            progress!(new BigQueryIndexProgress(lastDone, Math.Max(lastDone, lastTotal), state.Index.Objects, lastPhase!, growing ? true : null, throttled ? true : null,
                scope is null && !staleOnly ? state.SavedAtText : null, scope is null && !staleOnly ? true : null));
        }
        // BigQuery's rate limit can stall every call at once, so no read finishes to report it: a change in throttling is sent by itself.
        // Progress EVENTs are droppable, so the watcher sends a change again on its next few ticks, in case main missed it.
        using var watchStop = new CancellationTokenSource();
        async Task WatchThrottlingAsync(CancellationToken token)
        {
            try
            {
                using var timer = new PeriodicTimer(ThrottleWatchEvery);
                while (await timer.WaitForNextTickAsync(token))
                    lock (progressGate)
                    {
                        if (lastPhase is null) continue;
                        if (source.Throttled(args.ConnectionId) != sentThrottled) SendLocked();
                        else if (throttleRepeats > 0)
                        {
                            throttleRepeats--;
                            SendLocked();
                        }
                    }
            }
            catch (Exception) { }
        }
        var watcher = progress is null ? Task.CompletedTask : WatchThrottlingAsync(watchStop.Token);
        // The saved units a full build listed before its first call, by project: a listing deletes those it no longer names.
        Dictionary<string, List<SavedUnit>>? savedUnits = null;
        try
        {
            // D13: a project marked whole gives each dataset its listing names a re-list mark in Relist (not Stale, which forces a
            // whole read, and not Due), cleared once that dataset's own listing has finished; the project's own mark is spent now.
            void Spread(string project, BigQueryDatasetList list)
            {
                if (!wholeProjects.TryGetValue(project, out var mark)) return;
                lock (state.Gate)
                {
                    if (!Current()) return;
                    foreach (var name in list.Datasets)
                    {
                        if (!state.Stale.ContainsKey((project, name)) && (!state.Relist.TryGetValue((project, name), out var had) || had < mark))
                            state.Relist[(project, name)] = mark;
                        // Marked now, so no longer only due by age: one dataset is counted once.
                        MarkedNowLocked(state, project, name);
                    }
                    if (state.StaleProjects.TryGetValue(project, out var current) && current == mark) state.StaleProjects.Remove(project);
                }
                foreach (var name in list.Datasets) relist.Add((project, name));
            }
            using var slots = new SemaphoreSlim(BigQueryIndexLimits.Details);
            var admission = new BigQueryDetailAdmission(DetailAdmissionPermits);
            // One dataset's pass 2 details: the bulk path's rows where they cover an object, free tables.get and routines.get for the rest.
            async Task<ObjectIndexSkip?> DetailAsync((string Project, string Dataset) target, (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave) value,
                BigQueryBulkDataset? rows, Func<int> tickDone, int wanted, CancellationToken loop, Action? onDetailFailure = null, bool readAlone = false)
            {
                var (project, dataset) = target;
                var key = project + "\u0001" + dataset;
                var wholeFallback = false;
                Dictionary<(string Kind, string Name), (long Created, long? Modified, BigQueryDetail Detail)> reused;
                long creditBytes = 0;
                DatabaseIndex? creditUnitRef = null;
                var holdsDetails = false;
                // Strictly BEFORE entering coordinator: load any cold parts via admission (no hold-and-wait on admission while
                // holding a build-allowance share, docs/search-index.md, Building inside the limit).
                var pinnedHeld = state.Index.GetAndPin(key);
                try
                {
                    if (pinnedHeld is not null && !pinnedHeld.FullyHot)
                    {
                        state.Index.Unpin(pinnedHeld);
                        pinnedHeld = null;
                        var hot = await EnsureAllPartsHotForRebuildAsync(args.ConnectionId, state, key, needListing: false, loop);
                        if (hot.Ready && hot.Unit is not null)
                            pinnedHeld = state.Index.GetAndPin(key);
                        if (pinnedHeld is null || !pinnedHeld.FullyHot)
                        {
                            if (pinnedHeld is not null) { state.Index.Unpin(pinnedHeld); pinnedHeld = null; }
                            wholeFallback = true;
                        }
                    }
                    // The read pass 1 held is of this same listing: each object keeps what that read holds of it, whole or carried,
                    // until its own read below replaces it. One whose read fails so keeps the columns it had (still marked carried
                    // and Unconfirmed, so the next build reads it again) instead of giving them back and needing room above the floor.
                    if (pinnedHeld is not null)
                    {
                        EnsureNotPartialForRebuild(pinnedHeld, "DetailAsync");
                        creditBytes = pinnedHeld.Bytes;
                        creditUnitRef = pinnedHeld;
                        holdsDetails = pinnedHeld.Detailed;
                        reused = BigQueryEntries.Known(pinnedHeld, definitions, carry: true);
                    }
                    else
                    {
                        reused = [];
                    }
                }
                finally
                {
                    state.Index.Unpin(pinnedHeld);
                }
                var entries = value.Listed.Select(item => reused.TryGetValue(BigQueryEntries.Key(item), out var had) ? item with { Detail = had.Detail } : item).ToArray();
                reused.Clear();
                var readList = wholeFallback
                    ? Enumerable.Range(0, entries.Length).Where(at => BigQueryEntries.HasDetails(entries[at])).ToArray()
                    : value.Read;
                // Wait only between units BEFORE opening any BigQuery pages or detail calls (D4). Pass 2 shares the build allowance,
                // reserving a work-sized share up front above the dataset's details floor (evicting lower tiers via admission if needed)
                // and lending/borrowing during gets.
                var detailKeepFree = BigQueryDetailsFloor(Discovered(project), holds: holdsDetails);
                var shares = Limits.Shares;
                var detailEstimate = Math.Max(64 * 1024L, (long)readList.Length * 8 * 1024L);
                var fairShare = EvictionEnabled ? Math.Min(detailEstimate, Math.Max(0, shares.NetBuildAllowance / Math.Max(1, BigQueryIndexLimits.Datasets + 1))) : 0;
                var readAloneReserve = EvictionEnabled ? Math.Min(detailEstimate, Math.Max(0, shares.NetBuildAllowance)) : 0;
                var reserveWait = EvictionEnabled && HasEvictableLedgerBytes(creditUnitRef) ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero;
                using var lease = readAlone
                    ? await coordinator.EnterReadAloneAsync(creditBytes, loop, reserveBytes: readAloneReserve, reserveTimeout: reserveWait, extraKeepFree: detailKeepFree, creditUnit: creditUnitRef)
                    : await coordinator.EnterNormalAsync(creditBytes, loop, reserveBytes: fairShare, reserveTimeout: reserveWait, extraKeepFree: detailKeepFree);
                using var readStop = CancellationTokenSource.CreateLinkedTokenSource(loop, lease.OutgrownToken);
                var readToken = readStop.Token;
                ObjectIndexSkip? failed = null;
                var failures = 0;
                var calls = new List<int>();
                long passBuiltBy = 0;
                long bulkFetch = 0;
                var transientGate = new object();
                long creditLeft = creditBytes;
                long transientCharged = 0;
                var transientCapped = false;
                void ChargeTransient(BigQueryDetail detail)
                {
                    var delta = BigQueryReader.DetailTransientBytes(detail, definitions, Limits.DefinitionChars);
                    if (delta <= 0) return;
                    lock (transientGate)
                    {
                        var fromCredit = Math.Min(creditLeft, delta);
                        creditLeft -= fromCredit;
                        var overflow = delta - fromCredit;
                        if (overflow <= 0 || transientCapped) return;
                        if (lease.TryChargeBudget(overflow, extraKeepFree: detailKeepFree, allowOutgrow: !readAlone))
                            transientCharged += overflow;
                        else
                            transientCapped = true;
                    }
                }
                void ReleaseTransient()
                {
                    long toRelease;
                    lock (transientGate)
                    {
                        toRelease = transientCharged;
                        transientCharged = 0;
                    }
                    if (toRelease > 0)
                    {
                        budget.Release(toRelease);
                        lease.ReleaseBytes(toRelease);
                    }
                }
                try
                {
                    // Only what pass 1 counted (or every detailed object on whole-read fallback).
                    foreach (var at in readList)
                    {
                        if (rows is not null && BigQueryBulk.Detail(rows, entries[at], definitions) is { } read)
                        {
                            if (bulkFetch == 0) bulkFetch = Store.NextFetchNumber();
                            if (passBuiltBy == 0) passBuiltBy = bulkFetch;
                            var fetched = read with { DetailFetch = bulkFetch, Unconfirmed = false, PutBack = false };
                            ChargeTransient(fetched);
                            entries[at] = entries[at] with { Detail = fetched, Unconfirmed = false, PutBack = false };
                            Report(tickDone(), wanted, "details", false);
                        }
                        else calls.Add(at);
                    }
                    // A fixed set of workers per dataset takes the objects in batches of up to 64 (taking one detailFetch number before
                    // each batch), so a dataset of 100,000 tables parks at most Details tasks and fetch numbers advance cheaply.
                    const int FetchBatchSize = 64;
                    using var admitted = calls.Count > 0 ? await admission.EnterAsync(calls.Count, readToken) : null;
                    for (var batchStart = 0; batchStart < calls.Count; batchStart += FetchBatchSize)
                    {
                        var batchEnd = Math.Min(batchStart + FetchBatchSize, calls.Count);
                        var batchFetch = Store.NextFetchNumber();
                        if (passBuiltBy == 0) passBuiltBy = batchFetch;
                        var taken = batchStart - 1;
                        var workers = Enumerable.Range(0, Math.Min(BigQueryIndexLimits.Details, batchEnd - batchStart)).Select(_ => Task.Run(async () =>
                        {
                            for (var next = Interlocked.Increment(ref taken); next < batchEnd; next = Interlocked.Increment(ref taken))
                            {
                                var index = calls[next];
                                var item = entries[index];
                                await slots.WaitAsync(readToken);
                                try
                                {
                                    var detail = item.Kind == "bqRoutine"
                                        ? BigQueryEntries.FromRoutine(await source.RoutineAsync(args.ConnectionId, project, dataset, item.Name, readToken))
                                        : BigQueryEntries.FromTable(await source.TableAsync(args.ConnectionId, project, dataset, item.Name, readToken));
                                    var fetched = detail with { DetailFetch = batchFetch, Unconfirmed = false, PutBack = false };
                                    ChargeTransient(fetched);
                                    entries[index] = item with { Detail = fetched, Unconfirmed = false, PutBack = false };
                                }
                                catch (BuildOutgrownException)
                                {
                                    throw;
                                }
                                catch (Exception error) when (!readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                {
                                    // An object dropped since the listing keeps its name alone; any other failure marks Unconfirmed.
                                    var skip = SkipOf(error, project, dataset, item.Kind == "bqRoutine" ? "bigquery.routines.get" : "bigquery.tables.get");
                                    if (skip.Code == "NOT_FOUND") entries[index] = item with { Detail = null };
                                    else
                                    {
                                        // What was carried from an earlier generation of the object is not kept as if it were this one's.
                                        if (item.Detail is { Stale: true }) entries[index] = item with { Detail = null, Unconfirmed = true };
                                        else if (item.Detail is { } carriedDetail) entries[index] = item with { Detail = carriedDetail with { Unconfirmed = true }, Unconfirmed = true };
                                        else entries[index] = item with { Detail = null, Unconfirmed = true };
                                        Interlocked.Increment(ref failures);
                                        Interlocked.CompareExchange(ref failed, skip, null);
                                    }
                                }
                                catch (Exception error) when (readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                {
                                    throw new OperationCanceledException(readToken);
                                }
                                finally
                                {
                                    slots.Release();
                                    Report(tickDone(), wanted, "details", false);
                                }
                            }
                        }, readToken)).ToArray();
                        await Task.WhenAll(workers);
                    }
                }
                catch (OperationCanceledException) when (lease.Outgrown && !loop.IsCancellationRequested) { ReleaseTransient(); throw new BuildOutgrownException(); }
                catch (BuildOutgrownException) { ReleaseTransient(); throw; }
                finally { ReleaseTransient(); }
                if (passBuiltBy == 0) passBuiltBy = Store.NextFetchNumber();
                loop.ThrowIfCancellationRequested();
                var forceSave = userRefresh || value.ForceSave || stale.Contains(target) || seen.GetValueOrDefault(target) != 0;
                var held = Hold(state, source2, project, dataset, entries, definitions, Discovered(project), loop, new(value.Cut, 0, Volatile.Read(ref failures), seen.GetValueOrDefault(target),
                    storeSeen.GetValueOrDefault(target, long.MaxValue), BigQueryEntries.ListingDigest(value.Listed, value.Cut), ForceSave: forceSave, BuiltBy: passBuiltBy), details: readList, lease: lease, willPass2: false);
                if (held is not null)
                {
                    Skip(held);
                    SetDatasetSkip(project, dataset, held);
                }
                if (failed is { } first)
                {
                    onDetailFailure?.Invoke();
                    var detailSkip = first with { Details = true, Message = failures == 1 ? "The details of 1 object could not be read: " + first.Message : "The details of " + failures.ToString(CultureInfo.InvariantCulture) + " objects could not be read: " + first.Message };
                    Skip(detailSkip);
                    SetDatasetSkip(project, dataset, detailSkip);
                }
                // Details left out for memory are not read by reading the dataset again: its stale mark is spent, as when its
                // columns were left out.
                else if (held is null or { Code: ChildrenLeftOut } or { Details: true } && !value.Cut) Clear(target);
                return held;
            }

            // Caller must hold state.Gate and verify Current(): when a project loses its last held dataset, drop NamesOnly
            // and, if the project is no longer tracked anywhere else, drop any orphaned stale marks older than `before`.
            void PruneEmptyProjectLocked(string project, long before)
            {
                if (state.Index.Databases.Any(read => read.Dataset is not null && read.Database == project)) return;
                if (state.NamesOnly is { Count: > 0 } currentNamesOnly && currentNamesOnly.Contains(project, StringComparer.Ordinal))
                {
                    var remaining = currentNamesOnly.Where(item => item != project).ToList();
                    state.NamesOnly = remaining.Count > 0 ? remaining : null;
                }
                if (project != billing && !state.StarredProjects.Contains(project, StringComparer.Ordinal) && !state.DiscoveredProjects.Contains(project, StringComparer.Ordinal))
                {
                    foreach (var gone in state.Stale.Where(pair => pair.Key.Project == project && pair.Value <= before).Select(pair => pair.Key).ToList())
                    {
                        RemoveStaleLocked(state, gone);
                        stale.Remove(gone);
                    }
                    foreach (var gone in state.Relist.Where(pair => pair.Key.Project == project && pair.Value <= before).Select(pair => pair.Key).ToList())
                    {
                        state.Relist.Remove(gone);
                        relist.Remove(gone);
                    }
                    if (state.StaleProjects.TryGetValue(project, out var projectMark) && projectMark <= before)
                        state.StaleProjects.Remove(project);
                }
            }

            async Task ReadPass1Async((string Project, string Dataset) target, ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)> pending,
                Func<int> tickDone, Func<int> total, CancellationToken loop, Action? onTooLarge = null, Action<string>? onChildrenLeftOut = null, Action<string>? onIncomplete = null, Action<(string, string)>? onDone = null, Action<(string, string)>? onAttempted = null, bool readAlone = false)
            {
                var (project, dataset) = target;
                var key = project + "\u0001" + dataset;
                var existingForCredit = state.Index.Get(key);
                // Wait only between units BEFORE opening any BigQuery listing page (D4).
                var lease = readAlone
                    ? await coordinator.EnterReadAloneAsync(existingForCredit?.Bytes ?? 0, loop, creditUnit: existingForCredit)
                    : await coordinator.EnterNormalAsync(existingForCredit?.Bytes ?? 0, loop);
                var readStop = CancellationTokenSource.CreateLinkedTokenSource(loop, lease.OutgrownToken);
                try
                {
                var readToken = readStop.Token;
                var beforeObjects = CurrentStaleMark();
                var marked = Seen(target);
                BigQueryListing listing;
                try { listing = await source.ObjectsAsync(args.ConnectionId, project, dataset, readToken); }
                catch (OperationCanceledException) when (lease.Outgrown && !loop.IsCancellationRequested)
                {
                    throw new BuildOutgrownException();
                }
                catch (Exception error) when (!readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                {
                    var skip = SkipOf(error, project, dataset, "bigquery.tables.list");
                    // A dataset that is gone (dropped since the listing, or by the DDL that marked it) leaves the index without a skip.
                    if (skip.Code == "NOT_FOUND")
                    {
                        RemovePendingPass2(state, key, savedByPass2: false);
                        lock (state.Gate)
                        {
                            if (Current())
                            {
                                state.Index.KeepWhere(read => !(read.Database == project && read.Dataset == dataset), gone: true);
                                state.DatasetSkips.Remove((project, dataset));
                                state.ShortLivedLeftOut.Remove((project, dataset));
                                state.ShortLivedOverlay.Remove((project, dataset));
                                if (state.Stale.TryGetValue((project, dataset), out var mark) && mark <= beforeObjects)
                                    RemoveStaleLocked(state, (project, dataset));
                                if (state.Relist.TryGetValue((project, dataset), out var relistMark) && relistMark <= beforeObjects)
                                    state.Relist.Remove((project, dataset));
                                PruneEmptyProjectLocked(project, beforeObjects);
                            }
                        }
                        onDone?.Invoke(target);
                    }
                    else
                    {
                        Skip(skip);
                        SetDatasetSkip(project, dataset, skip);
                        onIncomplete?.Invoke(project);
                    }
                    onAttempted?.Invoke(target);
                    NamesHeld?.Invoke(project, dataset);
                    var failedDone = tickDone();
                    Report(failedDone, Math.Max(failedDone, total()), "names", false);
                    return;
                }
                catch (Exception error) when (readToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                {
                    if (lease.Outgrown && !loop.IsCancellationRequested) throw new BuildOutgrownException();
                    throw new OperationCanceledException(loop);
                }
                var earlier = state.Index.Get(key);
                var sinkScope = state.Index.Sink?.Scope;
                // DDL from another connection of the principal marks only the store: a held read it postdates is read whole.
                var ddlMarked = marked || stale.Contains(target)
                    || earlier is not null && sinkScope is not null && Store.MarkedSince(sinkScope, earlier);
                var force = (scope is not null && !missingOnly) || ddlMarked;
                var (listed, digest) = ListedEntries(state, project, dataset, listing);
                // Pass 1 decides "unchanged" from hot Names facts or its stub BEFORE calling Known or loading any cold part.
                if (!force && Unchanged(state, source2, project, dataset, earlier, digest, definitions, Discovered(project), out var roomGatedSkip))
                {
                    if (earlier is not null) state.Index.Sink?.Used(earlier);
                    loop.ThrowIfCancellationRequested();
                    NamesHeld?.Invoke(project, dataset);
                    lock (state.Gate)
                        if (Current())
                        {
                            state.Indexed++;
                            CheckedLocked(state, key);
                        }
                    ObjectIndexSkip? datasetSkip = null;
                    if (roomGatedSkip && earlier is not null)
                    {
                        if (earlier.ChildrenLeftOut)
                        {
                            onChildrenLeftOut?.Invoke(project);
                            onIncomplete?.Invoke(project);
                            // Match Wave 3's early-stop rule: a discovered project below its discovered floor reports in NamesOnly, not as a CHILDREN_LEFT_OUT skip.
                            if (!(Discovered(project) && BigQueryDiscoveredFloor > 0 && budget.Free < BigQueryDiscoveredFloor))
                            {
                                var cloSkip = new ObjectIndexSkip(dataset, ChildrenLeftOut, "The dataset's columns were left out: " + BigQueryPart + ", and the rest does not hold them.", Project: project);
                                Skip(cloSkip);
                                datasetSkip = cloSkip;
                            }
                        }
                        else if (BigQuerySync.From(earlier.Sync.Span) is { LeftOut: not 0 } prevSync)
                        {
                            var dloSkip = DetailsLeftOut(project, dataset, prevSync.LeftOut);
                            Skip(dloSkip);
                            datasetSkip = dloSkip;
                            onIncomplete?.Invoke(project);
                        }
                    }
                    if (listing.Cut)
                    {
                        var cutSkip = new ObjectIndexSkip(dataset, "TOO_LARGE", "The dataset has more objects than the index lists; it keeps the first ones.", Project: project);
                        Skip(cutSkip);
                        datasetSkip ??= cutSkip;
                        onIncomplete?.Invoke(project);
                    }
                    SetDatasetSkip(project, dataset, datasetSkip);
                    ClearRelist(target);
                    if (!listing.Cut) Clear(target);
                    onDone?.Invoke(target);
                    onAttempted?.Invoke(target);
                    var unchangedDone = tickDone();
                    Report(unchangedDone, Math.Max(unchangedDone, total()), "names", false);
                    return;
                }
                // Changed (or forced): pin and load cold parts before calling Known so no rebuild ever runs on a partial unit;
                // release the build-allowance lease before awaiting admission (no hold-and-wait), then re-acquire before Hold.
                var effectiveDroppedAt = earlier is not null ? Store.GetEffectiveDroppedAt(sinkScope, IndexUnitKind.Dataset, earlier) : 0;
                Dictionary<(string Kind, string Name), (long Created, long? Modified, BigQueryDetail Detail)> carried;
                var reenterLease = false;
                long reenterCreditBytes = 0;
                DatabaseIndex? reenterCreditUnit = null;
                var pinnedEarlier = state.Index.GetAndPin(key);
                try
                {
                    var canCarry = pinnedEarlier is not null && !pinnedEarlier.ChildrenLeftOut && !pinnedEarlier.HydratedOnly && (!force || pinnedEarlier.FullyHot);
                    if (canCarry && !pinnedEarlier!.FullyHot)
                    {
                        state.Index.Unpin(pinnedEarlier);
                        pinnedEarlier = null;
                        // Release coordinator lease strictly before waiting in admission (no hold-and-wait).
                        readStop.Dispose();
                        lease.Dispose();
                        lease = null;
                        reenterLease = true;
                        var hot = await EnsureAllPartsHotForRebuildAsync(args.ConnectionId, state, key, needListing: false, loop);
                        if (hot.Ready && hot.Unit is not null)
                            pinnedEarlier = state.Index.GetAndPin(key);
                        if (pinnedEarlier is null || !pinnedEarlier.FullyHot || pinnedEarlier.ChildrenLeftOut || pinnedEarlier.HydratedOnly)
                            canCarry = false;
                    }
                    if (canCarry && pinnedEarlier is not null)
                    {
                        EnsureNotPartialForRebuild(pinnedEarlier, "ReadPass1Async");
                        carried = BigQueryEntries.Known(pinnedEarlier, definitions, carry: true);
                    }
                    else
                    {
                        carried = [];
                    }
                    reenterCreditBytes = pinnedEarlier?.Bytes ?? 0;
                    reenterCreditUnit = pinnedEarlier;
                }
                finally
                {
                    state.Index.Unpin(pinnedEarlier);
                }
                // Re-acquire coordinator lease strictly AFTER unpinning pinnedEarlier so no pin is ever held across async waits.
                if (reenterLease)
                {
                    lease = readAlone
                        ? await coordinator.EnterReadAloneAsync(reenterCreditBytes, loop, creditUnit: reenterCreditUnit)
                        : await coordinator.EnterNormalAsync(reenterCreditBytes, loop);
                    readStop = CancellationTokenSource.CreateLinkedTokenSource(loop, lease.OutgrownToken);
                }
                // What pass 2 reads: every object with details that this build may not reuse: one the earlier read did not read
                // whole, one created again or changed since, one marked Unconfirmed/PutBack, any when droppedAt > 0, and all when forced.
                static bool Same((long Created, long? Modified, BigQueryDetail Detail) had, BigQueryEntry item) =>
                    had.Created == item.Created && (item.Modified is null || item.Modified == had.Modified);
                bool Reused(BigQueryEntry item) => !force && effectiveDroppedAt == 0 && carried.TryGetValue(BigQueryEntries.Key(item), out var had)
                    && !had.Detail.Carried && !had.Detail.Unconfirmed && !had.Detail.PutBack && Same(had, item);
                var again = listed.Select(item => BigQueryEntries.HasDetails(item) && !Reused(item)).ToArray();
                // Pass 1 still holds what the earlier read had of those objects, by name, until pass 2 has read them again: a
                // dataset whose columns fitted keeps their memory between the passes, rather than give it back and ask for it
                // again above BigQuery's floor, where it would be refused once anything else has taken memory since. They are
                // marked carried, so a build stopped or a read that fails before pass 2 lands leaves nothing a later build reuses,
                // and stale when the object was created or changed since, so they are dropped rather than kept if pass 2 cannot
                // replace them. A date-sharded group is carried by its prefix, and is never stale: every new shard renames its
                // entry and gives it a new creation time, and it is the same table for all that.
                var entries = listed.Select((item, at) => !carried.TryGetValue(BigQueryEntries.Key(item), out var had) ? item
                    : item with { Detail = again[at] ? had.Detail with { Carried = true, Stale = had.Detail.Stale || item.Shards is null && !Same(had, item) } : had.Detail }).ToList();
                carried.Clear();
                // A superseded build writes nothing more: the newer one has reset the counters and skips.
                loop.ThrowIfCancellationRequested();
                var pendingCount = again.Count(read => read);
                // A flagged dataset is written again only by an explicit refresh (Ctrl+Shift+R, Object Explorer's Refresh) or a DDL mark's read.
                var forceSave = userRefresh || ddlMarked;
                var pass1BuiltBy = pendingCount == 0 ? Store.NextFetchNumber() : 0;
                var held = Hold(state, source2, project, dataset, entries, definitions, Discovered(project), loop, new(listing.Cut, pendingCount, 0, seen.GetValueOrDefault(target),
                    storeSeen.GetValueOrDefault(target, long.MaxValue), digest, ForceSave: forceSave, BuiltBy: pass1BuiltBy), lease: lease, willPass2: pendingCount > 0);
                NamesHeld?.Invoke(project, dataset);
                if (held is { Code: not ChildrenLeftOut })
                {
                    onIncomplete?.Invoke(project);
                    // A dataset with no read at all that does not fit ends the wave for new datasets: they would not fit either.
                    // One that was read before keeps that read, and the wave goes on for those: the next may have nothing new.
                    if (onTooLarge is not null && held.Code == "TOO_LARGE" && earlier is null) onTooLarge();
                    else
                    {
                        Skip(held);
                        SetDatasetSkip(project, dataset, held);
                        onAttempted?.Invoke(target);
                    }
                }
                else
                {
                    lock (state.Gate) if (Current()) state.Indexed++;
                    ObjectIndexSkip? datasetSkip = null;
                    if (held is not null)
                    {
                        Skip(held);
                        datasetSkip = held;
                        onChildrenLeftOut?.Invoke(project);
                        onIncomplete?.Invoke(project);
                    }
                    if (listing.Cut)
                    {
                        var cutSkip = new ObjectIndexSkip(dataset, "TOO_LARGE", "The dataset has more objects than the index lists; it keeps the first ones.", Project: project);
                        Skip(cutSkip);
                        datasetSkip ??= cutSkip;
                        onIncomplete?.Invoke(project);
                    }
                    SetDatasetSkip(project, dataset, datasetSkip);
                    // A read that fit only without columns reads no details: they would not fit either, and its reused ones are gone.
                    int[] read = held is null ? [.. Enumerable.Range(0, entries.Count).Where(at => again[at])] : [];
                    ClearRelist(target);
                    if (read.Length > 0) pending[target] = (listed, read, listing.Cut, forceSave);
                    else if (!listing.Cut) Clear(target);
                    onDone?.Invoke(target);
                    onAttempted?.Invoke(target);
                }
                var doneNow = tickDone();
                Report(doneNow, Math.Max(doneNow, total()), "names", false);
                }
                finally
                {
                    readStop.Dispose();
                    lease?.Dispose();
                }
            }

            void KeepProjectDatasets(string project, HashSet<string> names, bool cut, long beforeListing, string? onlyDataset = null)
            {
                stop.ThrowIfCancellationRequested();
                var heldGone = new HashSet<string>(StringComparer.Ordinal);
                lock (state.Gate)
                {
                    if (!Current()) throw new OperationCanceledException(stop);
                    // Saved datasets held as the listing lands: dropping the read deletes the file, so the prune below leaves them.
                    if (!cut && onlyDataset is null && savedUnits is not null)
                        lock (savedUnits)
                            if (savedUnits.TryGetValue(project, out var units))
                                foreach (var unit in units)
                                    if (!names.Contains(unit.Dataset!) && state.Index.Get(project + "\u0001" + unit.Dataset) is not null) heldGone.Add(unit.Dataset!);
                    state.Index.KeepWhere(read => read.Database != project || read.Dataset is not { } dataset || names.Contains(dataset) || cut
                        || onlyDataset is { } kept && kept != dataset, gone: true);
                    if (!cut)
                    {
                        foreach (var gone in state.DatasetSkips.Keys.Where(key => key.Project == project && !names.Contains(key.Dataset)
                            && (onlyDataset is null || onlyDataset == key.Dataset)).ToList())
                            state.DatasetSkips.Remove(gone);
                        foreach (var gone in state.ShortLivedLeftOut.Keys.Where(key => key.Project == project && !names.Contains(key.Dataset)
                            && (onlyDataset is null || onlyDataset == key.Dataset)).ToList())
                            state.ShortLivedLeftOut.Remove(gone);
                        foreach (var gone in state.ShortLivedOverlay.Keys.Where(key => key.Project == project && !names.Contains(key.Dataset)
                            && (onlyDataset is null || onlyDataset == key.Dataset)).ToList())
                            state.ShortLivedOverlay.Remove(gone);
                    }
                    if (names.Count == 0) PruneEmptyProjectLocked(project, beforeListing);
                }
                if (!cut && onlyDataset is null && savedUnits is not null)
                    lock (savedUnits) PruneSaved(state, savedUnits, project, names, heldGone);
                if (!cut)
                {
                    if (onlyDataset is null) PruneProjectStale(project, names, beforeListing);
                    else if (!names.Contains(onlyDataset))
                    {
                        lock (state.Gate)
                        {
                            if (Current())
                            {
                                if (state.Stale.TryGetValue((project, onlyDataset), out var mark) && mark <= beforeListing)
                                {
                                    RemoveStaleLocked(state, (project, onlyDataset));
                                    stale.Remove((project, onlyDataset));
                                }
                                if (state.Relist.TryGetValue((project, onlyDataset), out var relistMark) && relistMark <= beforeListing)
                                {
                                    state.Relist.Remove((project, onlyDataset));
                                    relist.Remove((project, onlyDataset));
                                }
                            }
                        }
                    }
                }
            }

            if (scope is not null || staleOnly)
            {
                // Scoped refresh (any valid project: billing, starred, discovered, or session) or stale-only refresh.
                stop.ThrowIfCancellationRequested();
                if (args.StarredProjects is not null)
                {
                    lock (state.Gate)
                    {
                        if (!Current()) throw new OperationCanceledException(stop);
                        state.StarredProjects = [.. starred];
                    }
                }
                var targets = new List<(string Project, string Dataset)>();
                var scopedClean = scope is { Dataset: null };
                if (staleOnly)
                {
                    var allowedStale = new HashSet<string>(StringComparer.Ordinal) { billing };
                    foreach (var project in starred) allowedStale.Add(project);
                    foreach (var project in knownProjects) allowedStale.Add(project);
                    foreach (var read in state.Index.Databases)
                        if (read.Dataset is not null) allowedStale.Add(read.Database);
                    foreach (var project in wholeProjects.Keys.Where(allowedStale.Contains).Order(StringComparer.Ordinal))
                    {
                        var beforeListing = CurrentStaleMark();
                        // Tried now: a project mark whose listing fails is asked again once the threshold has passed since.
                        lock (state.Gate) if (Current()) state.Tried[ProjectMarkKey(project)] = UtcNow().Ticks;
                        BigQueryDatasetList list;
                        try { list = await source.DatasetsAsync(args.ConnectionId, project, stop); }
                        catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                        {
                            var skip = SkipOf(error, project, "", "bigquery.datasets.get");
                            Skip(skip);
                            SetProjectListingSkip(project, skip);
                            continue;
                        }
                        if (list.Cut)
                        {
                            var cutSkip = new ObjectIndexSkip("", "TOO_LARGE", "The project has more datasets than the index lists; it keeps the first " + (BigQueryIndexLimits.ListPages * 1000).ToString("N0", CultureInfo.InvariantCulture) + ".", Project: project);
                            Skip(cutSkip);
                            SetProjectListingSkip(project, cutSkip);
                        }
                        else SetProjectListingSkip(project, null);
                        var names = list.Datasets.ToHashSet(StringComparer.Ordinal);
                        KeepProjectDatasets(project, names, list.Cut, beforeListing);
                        Spread(project, list);
                    }
                    targets.AddRange(stale.Where(item => allowedStale.Contains(item.Project))
                        .OrderBy(item => item.Project, StringComparer.Ordinal).ThenBy(item => item.Dataset, StringComparer.Ordinal));
                    var listedTargets = targets.ToHashSet();
                    foreach (var item in relist.Where(item => allowedStale.Contains(item.Project))
                        .OrderBy(item => item.Project, StringComparer.Ordinal).ThenBy(item => item.Dataset, StringComparer.Ordinal))
                        if (listedTargets.Add(item)) targets.Add(item);
                    // Due by age: listed again like any dataset a build reads, so only what was created or changed since costs a get.
                    foreach (var key in due.Order(StringComparer.Ordinal))
                    {
                        var cut = key.IndexOf('\u0001', StringComparison.Ordinal);
                        if (cut <= 0) continue;
                        var target = (key[..cut], key[(cut + 1)..]);
                        if (state.Index.Sink?.IsFlagged(IndexUnitKind.Dataset, target.Item1, target.Item2) == true)
                        {
                            lock (state.Gate) if (Current()) state.Due.Remove(key);
                            continue;
                        }
                        if (allowedStale.Contains(target.Item1) && !wholeProjects.ContainsKey(target.Item1) && listedTargets.Add(target)) targets.Add(target);
                    }
                }
                else
                {
                    var beforeListing = CurrentStaleMark();
                    BigQueryDatasetList? list = null;
                    try { list = await source.DatasetsAsync(args.ConnectionId, scope!.Project, stop); }
                    catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                    {
                        scopedClean = false;
                        var skip = SkipOf(error, scope!.Project, "", "bigquery.datasets.get");
                        Skip(skip);
                        SetProjectListingSkip(scope!.Project, skip);
                    }
                    if (list is not null)
                    {
                        if (list.Cut)
                        {
                            scopedClean = false;
                            var cutSkip = new ObjectIndexSkip("", "TOO_LARGE", "The project has more datasets than the index lists; it keeps the first " + (BigQueryIndexLimits.ListPages * 1000).ToString("N0", CultureInfo.InvariantCulture) + ".", Project: scope!.Project);
                            Skip(cutSkip);
                            SetProjectListingSkip(scope!.Project, cutSkip);
                        }
                        else SetProjectListingSkip(scope!.Project, null);
                        var listed = scope!.Dataset is { } scoped ? list.Datasets.Where(name => name == scoped).ToList() : list.Datasets;
                        var names = listed.ToHashSet(StringComparer.Ordinal);
                        KeepProjectDatasets(scope.Project, names, list.Cut, beforeListing, scope.Dataset);
                        if (scope.Dataset is null) Spread(scope.Project, list);
                        targets.AddRange(listed.Select(name => (scope.Project, name)));
                    }
                }
                lock (state.Gate) if (Current()) state.Databases = targets.Count;
                var pending = new ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>();
                Report(0, targets.Count, "names", true);
                var listedDone = 0;
                var scopedPassIncomplete = 0;
                var deferredPass1 = new ConcurrentQueue<(string Project, string Dataset)>();
                await Parallel.ForEachAsync(targets, new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                    async (target, loop) =>
                    {
                        try
                        {
                            await ReadPass1Async(target, pending, () => Interlocked.Increment(ref listedDone), () => targets.Count, loop,
                                onIncomplete: _ => Interlocked.Exchange(ref scopedPassIncomplete, 1));
                        }
                        catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { deferredPass1.Enqueue(target); }
                    });
                foreach (var target in deferredPass1)
                {
                    stop.ThrowIfCancellationRequested();
                    await ReadPass1Async(target, pending, () => Interlocked.Increment(ref listedDone), () => targets.Count, stop,
                        onIncomplete: _ => Interlocked.Exchange(ref scopedPassIncomplete, 1), readAlone: true);
                }
                Report(listedDone, targets.Count, "names", true);
                lock (state.Gate) if (Current()) state.Phase = "details";
                var wanted = pending.Sum(pair => pair.Value.Read.Length);
                var detailsDone = 0;
                Report(0, wanted, "details", true);
                var deferredPass2 = new ConcurrentQueue<KeyValuePair<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>>();
                await Parallel.ForEachAsync(pending.OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal),
                    new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                    async (pair, loop) =>
                    {
                        try
                        {
                            var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref detailsDone), wanted, loop,
                                onDetailFailure: () => Interlocked.Exchange(ref scopedPassIncomplete, 1));
                            if (held is not null) Interlocked.Exchange(ref scopedPassIncomplete, 1);
                        }
                        catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { deferredPass2.Enqueue(pair); }
                    });
                foreach (var pair in deferredPass2)
                {
                    stop.ThrowIfCancellationRequested();
                    var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref detailsDone), wanted, stop,
                        onDetailFailure: () => Interlocked.Exchange(ref scopedPassIncomplete, 1), readAlone: true);
                    if (held is not null) Interlocked.Exchange(ref scopedPassIncomplete, 1);
                }
                Report(detailsDone, wanted, "details", true);
                // Whole-project scoped refresh whose dataset listing succeeded clears any Wave 2 partial-project mark (every dataset was attempted);
                // clearing NamesOnly additionally requires full details without incomplete passes.
                if (scopedClean && scope is { Dataset: null })
                {
                    var detailsClean = Volatile.Read(ref scopedPassIncomplete) == 0;
                    lock (state.Gate)
                    {
                        if (Current())
                        {
                            state.PartialProjects.Remove(scope.Project);
                            if (detailsClean && state.NamesOnly is { Count: > 0 } currentNamesOnly && currentNamesOnly.Contains(scope.Project, StringComparer.Ordinal))
                            {
                                var remaining = currentNamesOnly.Where(project => project != scope.Project).ToList();
                                state.NamesOnly = remaining.Count > 0 ? remaining : null;
                            }
                        }
                    }
                }
            }
            else
            {
                // Full build: 3 prioritized waves.
                var located = new ConcurrentDictionary<(string, string), string>();
                var bulkBudget = bulk is not null
                    ? new BigQueryBulkBudget(bulk.BudgetBytes!.Value) { TryChargeMemory = coordinator.TryChargeBulk, ReleaseMemory = coordinator.ReleaseBulk }
                    : null;
                var bulkAsked = new HashSet<(string, string)>();
                var bulkRead = 0;
                var bulkFailed = 0;
                (string Code, string Message)? bulkError = null;
                async Task RunBulkAsync(IEnumerable<BigQueryIndexLocation> locations,
                    ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)> pending, Func<int> tickDone, int wanted, Action<string>? onIncomplete = null)
                {
                    if (bulk is null || bulkBudget is null) return;
                    foreach (var (project, location) in locations.Select(item => (item.Project, item.Location)))
                    {
                        // Location ids are case-insensitive: one spelled twice is read once.
                        if (!bulkAsked.Add((project, location.ToUpperInvariant()))) continue;
                        var inLocation = pending.Keys.Where(key => key.Item1 == project && string.Equals(located.GetValueOrDefault(key), location, StringComparison.OrdinalIgnoreCase)).ToHashSet();
                        if (inLocation.Count == 0) continue;
                        // The objects pass 2 would read, by dataset: the rows of any other are dropped as they arrive.
                        var names = inLocation.ToDictionary(key => key.Item2, key => pending.TryGetValue(key, out var value) ? value.Read.Select(at => value.Listed[at].Name).ToHashSet(StringComparer.Ordinal) : [], StringComparer.Ordinal);
                        try
                        {
                            await foreach (var rows in source.BulkAsync(args.ConnectionId, project, location, definitions, bulk.MaximumBytesBilled, bulkBudget,
                                (dataset, name) => names.TryGetValue(dataset, out var set) && set.Contains(name), stop).WithCancellation(stop))
                            {
                                // K22: Charge fake/unhooked bulk datasets to build allowance while DetailAsync consumes them, and dispose in finally.
                                long fallbackBulkCharge = 0;
                                try
                                {
                                    if (rows.ChargedBytes == 0 && !rows.Over && rows.EstimatedBytes is > 0 and var est)
                                    {
                                        if (coordinator.TryChargeBulk(est)) fallbackBulkCharge = est;
                                        else rows.Dispose();
                                    }
                                    if (inLocation.Remove((project, rows.Dataset)) && pending.TryRemove((project, rows.Dataset), out var value))
                                    {
                                        ObjectIndexSkip? held;
                                        try
                                        {
                                            held = await DetailAsync((project, rows.Dataset), value, rows, tickDone, wanted, stop,
                                                onDetailFailure: onIncomplete is null ? null : () => onIncomplete(project));
                                        }
                                        catch (BuildOutgrownException) when (!stop.IsCancellationRequested)
                                        {
                                            held = await DetailAsync((project, rows.Dataset), value, rows, tickDone, wanted, stop,
                                                onDetailFailure: onIncomplete is null ? null : () => onIncomplete(project), readAlone: true);
                                        }
                                        if (held is not null) onIncomplete?.Invoke(project);
                                    }
                                }
                                finally
                                {
                                    if (fallbackBulkCharge > 0) coordinator.ReleaseBulk(fallbackBulkCharge);
                                    rows.Dispose();
                                }
                            }
                            bulkRead++;
                        }
                        catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                        {
                            bulkFailed++;
                            // A location past its own time limit timed out; its datasets still get their details from the free calls below.
                            var mapped = source.Map(error is OperationCanceledException ? new TimeoutException() : error, project, "bigquery.jobs.create", stop);
                            bulkError ??= mapped is RequestException request ? (request.Code, Explorer.ExplorerLabels.Clip(request.Message, 512)) : ("BACKEND_ERROR", "BigQuery refused the request.");
                        }
                    }
                    lock (state.Gate) if (ReferenceEquals(state.Build, source2)) state.Bulk = new(bulkRead, bulkFailed, bulkError?.Code, bulkError?.Message);
                }

                // What the principal saved is searchable before any call; the waves below check it. A restarted backend first waits
                // for its predecessor to let go of the store (at most the lock's 15 s), so it loads what was saved rather than reading
                // every dataset again; past the wait it goes on store-less.
                bool loadsSaved;
                lock (state.Gate) loadsSaved = !state.SavedLoaded;
                if (loadsSaved) await Store.WaitAsync(stop);
                savedUnits = await Task.Run(() => LoadSaved(state, source2, billing, starredSet, allProjects, stop), stop);
                if (state.SavedAtText is not null) Report(0, 0, "names", true);

                // Wave 1 — Billing project (Names + Details): ready for Search Objects and IntelliSense right away.
                var wave1Targets = new List<(string Project, string Dataset)>();
                {
                    var beforeListing = CurrentStaleMark();
                    BigQueryDatasetList? list = null;
                    try { list = await source.DatasetsAsync(args.ConnectionId, billing, stop); }
                    catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                    {
                        var skip = SkipOf(error, billing, "", "bigquery.datasets.get");
                        Skip(skip);
                        SetProjectListingSkip(billing, skip);
                    }
                    if (list is not null)
                    {
                        if (list.Cut)
                        {
                            var cutSkip = new ObjectIndexSkip("", "TOO_LARGE", "The project has more datasets than the index lists; it keeps the first " + (BigQueryIndexLimits.ListPages * 1000).ToString("N0", CultureInfo.InvariantCulture) + ".", Project: billing);
                            Skip(cutSkip);
                            SetProjectListingSkip(billing, cutSkip);
                        }
                        else SetProjectListingSkip(billing, null);
                        var names = list.Datasets.ToHashSet(StringComparer.Ordinal);
                        KeepProjectDatasets(billing, names, list.Cut, beforeListing);
                        Spread(billing, list);
                        foreach (var name in list.Datasets)
                        {
                            wave1Targets.Add((billing, name));
                            if (list.Locations?.GetValueOrDefault(name) is { } where) located[(billing, name)] = where;
                        }
                    }
                }
                lock (state.Gate) if (Current()) { state.Phase = "names"; state.Databases = wave1Targets.Count; }
                var wave1Pending = new ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>();
                Report(0, wave1Targets.Count, "names", true);
                var wave1ListedDone = 0;
                var wave1DeferredPass1 = new ConcurrentQueue<(string Project, string Dataset)>();
                await Parallel.ForEachAsync(wave1Targets, new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                    async (target, loop) =>
                    {
                        try { await ReadPass1Async(target, wave1Pending, () => Interlocked.Increment(ref wave1ListedDone), () => wave1Targets.Count, loop); }
                        catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { wave1DeferredPass1.Enqueue(target); }
                    });
                foreach (var target in wave1DeferredPass1)
                {
                    stop.ThrowIfCancellationRequested();
                    await ReadPass1Async(target, wave1Pending, () => Interlocked.Increment(ref wave1ListedDone), () => wave1Targets.Count, stop, readAlone: true);
                }
                Report(wave1ListedDone, wave1Targets.Count, "names", true);
                lock (state.Gate) if (Current()) state.Phase = "details";
                var wave1Wanted = wave1Pending.Sum(pair => pair.Value.Read.Length);
                var wave1DetailsDone = 0;
                Report(0, wave1Wanted, "details", true);
                if (bulk is not null)
                    await RunBulkAsync(bulk.Locations.Where(item => item.Project == billing), wave1Pending, () => Interlocked.Increment(ref wave1DetailsDone), wave1Wanted);
                var wave1DeferredPass2 = new ConcurrentQueue<KeyValuePair<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>>();
                await Parallel.ForEachAsync(wave1Pending.OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal),
                    new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                    async (pair, loop) =>
                    {
                        try { await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave1DetailsDone), wave1Wanted, loop); }
                        catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { wave1DeferredPass2.Enqueue(pair); }
                    });
                foreach (var pair in wave1DeferredPass2)
                {
                    stop.ThrowIfCancellationRequested();
                    await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave1DetailsDone), wave1Wanted, stop, readAlone: true);
                }
                Report(wave1DetailsDone, wave1Wanted, "details", true);

                // Wave 2 — Starred + Discovered projects (Pass 1: Names).
                stop.ThrowIfCancellationRequested();
                var discovered = new List<string>();
                var discoverySucceeded = false;
                var discoveryCut = false;
                if (allProjects)
                {
                    lock (state.Gate) if (Current()) state.Phase = "projects";
                    Report(0, 0, "projects", true);
                    try
                    {
                        var discovery = await source.AccessibleProjectsAsync(args.ConnectionId, maxProjects, stop);
                        discoverySucceeded = true;
                        discoveryCut = discovery.Cut;
                        discovered = [.. discovery.Projects.Where(project => project != billing && !starredSet.Contains(project)).Order(StringComparer.Ordinal)];
                        if (discovery.Cut)
                            Skip(new("", "TOO_LARGE", "You have access to more than " + maxProjects.ToString("N0", CultureInfo.InvariantCulture) + " projects; the index keeps the first " + maxProjects.ToString("N0", CultureInfo.InvariantCulture) + ".", Project: ""));
                    }
                    catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                    {
                        // projects.list needs no one permission: it lists the projects where the account holds any BigQuery role.
                        var skip = SkipOf(error, "", "", null);
                        Skip(new("", skip.Code, skip.Message, Project: ""));
                    }
                }
                var pruneWhole = !allProjects || (discoverySucceeded && !discoveryCut);
                lock (state.Gate)
                {
                    if (!Current()) throw new OperationCanceledException(stop);
                    var previousStarred = state.StarredProjects;
                    state.StarredProjects = [.. starred];
                    if (!allProjects) state.DiscoveredProjects = [];
                    else if (!pruneWhole && previousStarred.Count > 0)
                    {
                        // Unstarred projects with no held datasets and not otherwise tracked drop any pending stale marks so StaleMark cannot leak.
                        var heldNow = state.Index.Databases.Where(read => read.Dataset is not null).Select(read => read.Database).ToHashSet(StringComparer.Ordinal);
                        var stillTracked = new HashSet<string>(StringComparer.Ordinal) { billing };
                        foreach (var project in starred) stillTracked.Add(project);
                        foreach (var project in discovered) stillTracked.Add(project);
                        foreach (var project in state.DiscoveredProjects) stillTracked.Add(project);
                        foreach (var project in heldNow) stillTracked.Add(project);
                        var removedStarred = previousStarred.Where(project => !stillTracked.Contains(project)).ToHashSet(StringComparer.Ordinal);
                        if (removedStarred.Count > 0)
                        {
                            foreach (var gone in state.Stale.Keys.Where(key => removedStarred.Contains(key.Project)).ToList())
                            {
                                RemoveStaleLocked(state, gone);
                                stale.Remove(gone);
                            }
                            foreach (var gone in state.Relist.Keys.Where(key => removedStarred.Contains(key.Project)).ToList())
                            {
                                state.Relist.Remove(gone);
                                relist.Remove(gone);
                            }
                            foreach (var gone in removedStarred) state.StaleProjects.Remove(gone);
                        }
                    }
                }
                if (pruneWhole)
                {
                    var allowed = new HashSet<string>(StringComparer.Ordinal) { billing };
                    foreach (var project in starred) allowed.Add(project);
                    foreach (var project in discovered) allowed.Add(project);
                    PruneProjects(allowed);
                }

                // Wave 2 — Stream dataset listings directly into Pass 1 (Names), starred projects first so a slow discovered
                // project never delays a starred project and huge orgs never accumulate all listings before the memory budget stops them.
                var wave2ListedProjects = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var wave2ListingIncompleteProjects = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var wave2IncompleteProjects = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var projectListedCount = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
                var projectAttemptedCount = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
                var projectCompletedCount = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
                var noiseFilteredProjects = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var discoveredFailedProjects = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var wave3StarredPending = new ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>();
                var wave3DiscoveredPending = new ConcurrentDictionary<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>();
                var wave2NamesOnly = new ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
                var wave2Total = wave1Targets.Count;
                var listedDone = wave1ListedDone;
                var wave2BudgetExhausted = 0;

                void RecordListedDatasets(int added)
                {
                    if (added <= 0) return;
                    var totalNow = Interlocked.Add(ref wave2Total, added);
                    lock (state.Gate) if (Current()) state.Databases = totalNow;
                }
                void DropNoiseFilteredProject(string project)
                {
                    stop.ThrowIfCancellationRequested();
                    lock (state.Gate)
                    {
                        if (!Current()) throw new OperationCanceledException(stop);
                        state.Index.KeepWhere(read => read.Database != project, gone: false);
                        foreach (var gone in state.Stale.Keys.Where(key => key.Project == project).ToList())
                        {
                            RemoveStaleLocked(state, gone);
                            stale.Remove(gone);
                        }
                        foreach (var gone in state.Relist.Keys.Where(key => key.Project == project).ToList())
                        {
                            state.Relist.Remove(gone);
                            relist.Remove(gone);
                        }
                        state.StaleProjects.Remove(project);
                        state.PartialProjects.Remove(project);
                        state.ProjectListingSkips.Remove(project);
                        foreach (var gone in state.DatasetSkips.Keys.Where(key => key.Project == project).ToList())
                            state.DatasetSkips.Remove(gone);
                        state.InFlightProjects.Remove(project);
                        state.DiscoveredProjects = [.. state.DiscoveredProjects.Where(item => item != project)];
                        if (state.NamesOnly is { Count: > 0 } currentNamesOnly && currentNamesOnly.Contains(project, StringComparer.Ordinal))
                        {
                            var remaining = currentNamesOnly.Where(item => item != project).ToList();
                            state.NamesOnly = remaining.Count > 0 ? remaining : null;
                        }
                    }
                }

                if (starred.Count > 0 || discovered.Count > 0)
                {
                    Volatile.Write(ref listingProjects, 1);
                    lock (state.Gate)
                    {
                        if (Current())
                        {
                            state.Phase = "names";
                            foreach (var project in starred) state.InFlightProjects.Add(project);
                            foreach (var project in discovered) state.InFlightProjects.Add(project);
                        }
                    }
                    Report(listedDone, Volatile.Read(ref wave2Total), "names", true);
                }

                // Wave 2a — Starred projects: stream DatasetsAsync -> ReadPass1Async before starting discovered projects.
                if (starred.Count > 0)
                {
                    using var wave2StarredStop = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    var starredChannel = Channel.CreateBounded<(string Project, string Dataset)>(new BoundedChannelOptions(BigQueryIndexLimits.Datasets * 4));
                    var starredProducer = Task.Run(async () =>
                    {
                        try
                        {
                            await Parallel.ForEachAsync(starred,
                                new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Projects, CancellationToken = wave2StarredStop.Token },
                                async (project, loop) =>
                                {
                                    var beforeListing = CurrentStaleMark();
                                    BigQueryDatasetList list;
                                    try { list = await source.DatasetsAsync(args.ConnectionId, project, loop); }
                                    catch (Exception error) when (!loop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        var skip = SkipOf(error, project, "", "bigquery.datasets.get");
                                        Skip(skip);
                                        SetProjectListingSkip(project, skip);
                                        wave2ListingIncompleteProjects[project] = 0;
                                        wave2IncompleteProjects[project] = 0;
                                        return;
                                    }
                                    catch (Exception error) when (loop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        throw new OperationCanceledException(loop);
                                    }
                                    wave2ListedProjects[project] = 0;
                                    if (list.Cut)
                                    {
                                        var cutSkip = new ObjectIndexSkip("", "TOO_LARGE", "The project has more datasets than the index lists; it keeps the first " + (BigQueryIndexLimits.ListPages * 1000).ToString("N0", CultureInfo.InvariantCulture) + ".", Project: project);
                                        Skip(cutSkip);
                                        SetProjectListingSkip(project, cutSkip);
                                        wave2ListingIncompleteProjects[project] = 0;
                                        wave2IncompleteProjects[project] = 0;
                                    }
                                    else SetProjectListingSkip(project, null);
                                    var names = list.Datasets.ToHashSet(StringComparer.Ordinal);
                                    var distinctDatasets = list.Datasets.Distinct(StringComparer.Ordinal).ToList();
                                    projectListedCount[project] = distinctDatasets.Count;
                                    KeepProjectDatasets(project, names, list.Cut, beforeListing);
                                    Spread(project, list);
                                    RecordListedDatasets(distinctDatasets.Count);
                                    foreach (var name in distinctDatasets)
                                    {
                                        if (list.Locations?.GetValueOrDefault(name) is { } where) located[(project, name)] = where;
                                        await starredChannel.Writer.WriteAsync((project, name), loop);
                                    }
                                });
                            starredChannel.Writer.TryComplete();
                        }
                        catch (Exception error)
                        {
                            starredChannel.Writer.TryComplete(error);
                            wave2StarredStop.Cancel();
                            throw;
                        }
                        finally
                        {
                            if (discovered.Count == 0) Volatile.Write(ref listingProjects, 0);
                        }
                    }, wave2StarredStop.Token);
                    var starredDeferred = new ConcurrentQueue<(string Project, string Dataset)>();
                    var starredConsumers = Enumerable.Range(0, BigQueryIndexLimits.Datasets).Select(_ => Task.Run(async () =>
                    {
                        try
                        {
                            await foreach (var target in starredChannel.Reader.ReadAllAsync(wave2StarredStop.Token))
                            {
                                try
                                {
                                    await ReadPass1Async(target, wave3StarredPending, () => Interlocked.Increment(ref listedDone), () => Volatile.Read(ref wave2Total), wave2StarredStop.Token,
                                        onIncomplete: project => wave2IncompleteProjects[project] = 0,
                                        onDone: doneTarget => projectCompletedCount.AddOrUpdate(doneTarget.Item1, 1, (_, count) => count + 1),
                                        onAttempted: attemptedTarget => projectAttemptedCount.AddOrUpdate(attemptedTarget.Item1, 1, (_, count) => count + 1));
                                }
                                catch (BuildOutgrownException) when (!wave2StarredStop.IsCancellationRequested) { starredDeferred.Enqueue(target); }
                            }
                        }
                        catch
                        {
                            wave2StarredStop.Cancel();
                            throw;
                        }
                    }, wave2StarredStop.Token)).ToArray();
                    await Task.WhenAll([starredProducer, .. starredConsumers]);
                    foreach (var target in starredDeferred)
                    {
                        stop.ThrowIfCancellationRequested();
                        await ReadPass1Async(target, wave3StarredPending, () => Interlocked.Increment(ref listedDone), () => Volatile.Read(ref wave2Total), stop,
                            onIncomplete: project => wave2IncompleteProjects[project] = 0,
                            onDone: doneTarget => projectCompletedCount.AddOrUpdate(doneTarget.Item1, 1, (_, count) => count + 1),
                            onAttempted: attemptedTarget => projectAttemptedCount.AddOrUpdate(attemptedTarget.Item1, 1, (_, count) => count + 1), readAlone: true);
                    }
                }

                // Wave 2b — Discovered projects: bounded streaming DatasetsAsync -> ReadPass1Async so early memory-limit stops halt listing too.
                if (discovered.Count > 0)
                {
                    using var wave2DiscoveredStop = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    // Cancelled when a new dataset does not fit: the reads in flight of other new datasets end at once, while
                    // datasets the index already holds go on being read.
                    using var wave2NewStop = CancellationTokenSource.CreateLinkedTokenSource(wave2DiscoveredStop.Token);
                    var discoveredChannel = Channel.CreateBounded<(string Project, string Dataset)>(new BoundedChannelOptions(BigQueryIndexLimits.Datasets * 4));
                    var discoveredProducer = Task.Run(async () =>
                    {
                        try
                        {
                            await Parallel.ForEachAsync(discovered,
                                new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Projects, CancellationToken = wave2DiscoveredStop.Token },
                                async (project, loop) =>
                                {
                                    // Once a new dataset has not fit, only projects the index already holds something of are
                                    // listed: what they hold is read again in its own share.
                                    if (Volatile.Read(ref wave2BudgetExhausted) != 0 && !state.Index.Databases.Any(read => read.Dataset is not null && read.Database == project)) return;
                                    var beforeListing = CurrentStaleMark();
                                    BigQueryDatasetList list;
                                    try { list = await source.DatasetsAsync(args.ConnectionId, project, loop); }
                                    catch (Exception error) when (!loop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        var skip = SkipOf(error, project, "", "bigquery.datasets.get");
                                        // Noise filtering: auto-discovered projects without BigQuery enabled or dataset access are silently skipped.
                                        // A VPC Service Controls refusal is not noise: off the network the project is still the user's, so it
                                        // is a skip that says so and keeps what an earlier build read.
                                        if (skip.Code is "API_DISABLED" or "PERMISSION_DENIED" or "NOT_FOUND" && !skip.Message.StartsWith(BigQueryErrors.PerimeterOpening, StringComparison.Ordinal))
                                        {
                                            noiseFilteredProjects[project] = 0;
                                            DropNoiseFilteredProject(project);
                                        }
                                        else
                                        {
                                            Skip(skip);
                                            SetProjectListingSkip(project, skip);
                                            discoveredFailedProjects[project] = 0;
                                            wave2ListingIncompleteProjects[project] = 0;
                                            wave2IncompleteProjects[project] = 0;
                                        }
                                        return;
                                    }
                                    catch (Exception error) when (loop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                                    {
                                        throw new OperationCanceledException(loop);
                                    }
                                    wave2ListedProjects[project] = 0;
                                    if (list.Cut)
                                    {
                                        var cutSkip = new ObjectIndexSkip("", "TOO_LARGE", "The project has more datasets than the index lists; it keeps the first " + (BigQueryIndexLimits.ListPages * 1000).ToString("N0", CultureInfo.InvariantCulture) + ".", Project: project);
                                        Skip(cutSkip);
                                        SetProjectListingSkip(project, cutSkip);
                                        wave2ListingIncompleteProjects[project] = 0;
                                        wave2IncompleteProjects[project] = 0;
                                    }
                                    else SetProjectListingSkip(project, null);
                                    var names = list.Datasets.ToHashSet(StringComparer.Ordinal);
                                    var distinctDatasets = list.Datasets.Distinct(StringComparer.Ordinal).ToList();
                                    projectListedCount[project] = distinctDatasets.Count;
                                    KeepProjectDatasets(project, names, list.Cut, beforeListing);
                                    Spread(project, list);
                                    RecordListedDatasets(distinctDatasets.Count);
                                    foreach (var name in distinctDatasets)
                                    {
                                        if (Volatile.Read(ref wave2BudgetExhausted) != 0 && state.Index.Get(project + "\u0001" + name) is null) continue;
                                        await discoveredChannel.Writer.WriteAsync((project, name), loop);
                                    }
                                });
                            discoveredChannel.Writer.TryComplete();
                        }
                        catch (Exception error)
                        {
                            discoveredChannel.Writer.TryComplete(error);
                            if (error is not OperationCanceledException) wave2DiscoveredStop.Cancel();
                            throw;
                        }
                        finally
                        {
                            Volatile.Write(ref listingProjects, 0);
                        }
                    }, wave2DiscoveredStop.Token);
                    var discoveredDeferred = new ConcurrentQueue<(string Project, string Dataset)>();
                    var discoveredConsumers = Enumerable.Range(0, BigQueryIndexLimits.Datasets).Select(_ => Task.Run(async () =>
                    {
                        try
                        {
                            await foreach (var target in discoveredChannel.Reader.ReadAllAsync(wave2DiscoveredStop.Token))
                            {
                                // A new dataset did not fit: no other new one is read (it would not fit either), while a dataset
                                // read before still is, in the share of the read it replaces.
                                var isNew = state.Index.Get(target.Project + "\u0001" + target.Dataset) is null;
                                if (isNew && Volatile.Read(ref wave2BudgetExhausted) != 0) continue;
                                try
                                {
                                    await ReadPass1Async(target, wave3DiscoveredPending, () => Interlocked.Increment(ref listedDone), () => Volatile.Read(ref wave2Total),
                                        isNew ? wave2NewStop.Token : wave2DiscoveredStop.Token,
                                        onTooLarge: () =>
                                        {
                                            if (Interlocked.Exchange(ref wave2BudgetExhausted, 1) != 0) return;
                                            Skip(new("", "TOO_LARGE", "Indexing stopped early for auto-discovered projects: " + BigQueryPart + ", and the rest is in use.", Project: ""));
                                            wave2NewStop.Cancel();
                                            NamesStopped?.Invoke();
                                        },
                                        onChildrenLeftOut: project => wave2NamesOnly[project] = 0,
                                        onIncomplete: project => wave2IncompleteProjects[project] = 0,
                                        onDone: doneTarget => projectCompletedCount.AddOrUpdate(doneTarget.Item1, 1, (_, count) => count + 1),
                                        onAttempted: attemptedTarget => projectAttemptedCount.AddOrUpdate(attemptedTarget.Item1, 1, (_, count) => count + 1));
                                }
                                catch (BuildOutgrownException) when (!wave2DiscoveredStop.IsCancellationRequested) { discoveredDeferred.Enqueue(target); }
                                catch (OperationCanceledException) when (isNew && wave2NewStop.IsCancellationRequested && !wave2DiscoveredStop.IsCancellationRequested)
                                {
                                    // Its read was cut off by the stop for new datasets alone: the pass goes on.
                                }
                            }
                        }
                        catch
                        {
                            wave2DiscoveredStop.Cancel();
                            throw;
                        }
                    }, wave2DiscoveredStop.Token)).ToArray();
                    try
                    {
                        await Task.WhenAll([discoveredProducer, .. discoveredConsumers]);
                        foreach (var target in discoveredDeferred)
                        {
                            stop.ThrowIfCancellationRequested();
                            var isNew = state.Index.Get(target.Project + "\u0001" + target.Dataset) is null;
                            if (isNew && Volatile.Read(ref wave2BudgetExhausted) != 0) continue;
                            await ReadPass1Async(target, wave3DiscoveredPending, () => Interlocked.Increment(ref listedDone), () => Volatile.Read(ref wave2Total), stop,
                                onTooLarge: () =>
                                {
                                    if (Interlocked.Exchange(ref wave2BudgetExhausted, 1) != 0) return;
                                    Skip(new("", "TOO_LARGE", "Indexing stopped early for auto-discovered projects: " + BigQueryPart + ", and the rest is in use.", Project: ""));
                                    wave2NewStop.Cancel();
                                    NamesStopped?.Invoke();
                                },
                                onChildrenLeftOut: project => wave2NamesOnly[project] = 0,
                                onIncomplete: project => wave2IncompleteProjects[project] = 0,
                                onDone: doneTarget => projectCompletedCount.AddOrUpdate(doneTarget.Item1, 1, (_, count) => count + 1),
                                onAttempted: attemptedTarget => projectAttemptedCount.AddOrUpdate(attemptedTarget.Item1, 1, (_, count) => count + 1), readAlone: true);
                        }
                    }
                    catch (OperationCanceledException) when (Volatile.Read(ref wave2BudgetExhausted) == 1 && !stop.IsCancellationRequested)
                    {
                        // Wave 2 budget early-stop: Wave 1 and already-held Wave 2 datasets stay intact.
                    }
                }
                Volatile.Write(ref listingProjects, 0);
                if (starred.Count > 0 || discovered.Count > 0)
                    Report(listedDone, Volatile.Read(ref wave2Total), "names", true);

                // Commit discovered projects and PartialProjects after Wave 2: exclude noise-filtered projects and truly budget-cut projects.
                {
                    stop.ThrowIfCancellationRequested();
                    var heldProjects = state.Index.Databases.Where(read => read.Dataset is not null).Select(read => read.Database).ToHashSet(StringComparer.Ordinal);
                    var budgetStopped = Volatile.Read(ref wave2BudgetExhausted) != 0;
                    var nextPartial = new HashSet<string>(StringComparer.Ordinal);
                    List<string>? finalDiscovered = null;
                    if (allProjects && discoverySucceeded)
                    {
                        finalDiscovered = new List<string>(discovered.Count);
                        foreach (var project in discovered)
                        {
                            if (noiseFilteredProjects.ContainsKey(project)) continue;
                            if (discoveredFailedProjects.ContainsKey(project))
                            {
                                finalDiscovered.Add(project);
                                continue;
                            }
                            if (!projectListedCount.TryGetValue(project, out var listedCount))
                            {
                                // Listing never completed (budget early-stop cancelled remaining projects): keep only if datasets are already held.
                                if (heldProjects.Contains(project))
                                {
                                    finalDiscovered.Add(project);
                                    nextPartial.Add(project);
                                }
                                continue;
                            }
                            var attemptedCount = projectAttemptedCount.GetValueOrDefault(project);
                            if (budgetStopped && listedCount > 0 && !heldProjects.Contains(project) && attemptedCount == 0)
                                continue;
                            finalDiscovered.Add(project);
                            if (budgetStopped && attemptedCount < listedCount)
                                nextPartial.Add(project);
                        }
                    }
                    lock (state.Gate)
                    {
                        if (Current())
                        {
                            if (finalDiscovered is not null) state.DiscoveredProjects = finalDiscovered;
                            state.InFlightProjects.Clear();
                            // Canonical post-commit tracked set: any project outside it drops orphaned stale/partial/listing-skip marks.
                            var tracked = new HashSet<string>(StringComparer.Ordinal) { billing };
                            foreach (var project in state.StarredProjects) tracked.Add(project);
                            foreach (var project in state.DiscoveredProjects) tracked.Add(project);
                            foreach (var read in state.Index.Databases)
                                if (read.Dataset is not null) tracked.Add(read.Database);
                            foreach (var prior in priorPartialProjects)
                            {
                                if (prior == billing || !tracked.Contains(prior)) continue;
                                var unattempted = projectListedCount.TryGetValue(prior, out var listedCount) && projectAttemptedCount.GetValueOrDefault(prior) < listedCount;
                                if (!wave2ListedProjects.ContainsKey(prior) || wave2ListingIncompleteProjects.ContainsKey(prior) || unattempted)
                                    nextPartial.Add(prior);
                            }
                            state.PartialProjects = nextPartial;
                            foreach (var gone in state.Stale.Keys.Where(key => !tracked.Contains(key.Project)).ToList())
                            {
                                RemoveStaleLocked(state, gone);
                                stale.Remove(gone);
                            }
                            foreach (var gone in state.Relist.Keys.Where(key => !tracked.Contains(key.Project)).ToList())
                            {
                                state.Relist.Remove(gone);
                                relist.Remove(gone);
                            }
                            foreach (var gone in state.StaleProjects.Keys.Where(project => !tracked.Contains(project)).ToList())
                                state.StaleProjects.Remove(gone);
                            foreach (var gone in state.ProjectListingSkips.Keys.Where(project => !tracked.Contains(project)).ToList())
                                state.ProjectListingSkips.Remove(gone);
                            foreach (var gone in state.DatasetSkips.Keys.Where(key => !tracked.Contains(key.Project)).ToList())
                                state.DatasetSkips.Remove(gone);
                            foreach (var gone in state.ShortLivedLeftOut.Keys.Where(key => !tracked.Contains(key.Project)).ToList())
                                state.ShortLivedLeftOut.Remove(gone);
                            foreach (var gone in state.ShortLivedOverlay.Keys.Where(key => !tracked.Contains(key.Project)).ToList())
                                state.ShortLivedOverlay.Remove(gone);
                        }
                    }
                }

                // Wave 3 — Starred, then Discovered projects (Pass 2: Columns + Definitions).
                var wave3Wanted = wave3StarredPending.Sum(pair => pair.Value.Read.Length) + wave3DiscoveredPending.Sum(pair => pair.Value.Read.Length);
                var wave3DetailsDone = 0;
                var completedDiscovered = new ConcurrentDictionary<(string, string), byte>();
                if (wave3Wanted > 0 || bulk is not null)
                {
                    lock (state.Gate) if (Current()) state.Phase = "details";
                    if (wave3Wanted > 0) Report(0, wave3Wanted, "details", true);
                    if (bulk is not null)
                        await RunBulkAsync(bulk.Locations.Where(item => starredSet.Contains(item.Project)), wave3StarredPending, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted,
                            onIncomplete: project => wave2IncompleteProjects[project] = 0);
                    if (!wave3StarredPending.IsEmpty)
                    {
                        var deferred = new ConcurrentQueue<KeyValuePair<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>>();
                        await Parallel.ForEachAsync(wave3StarredPending.OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal),
                            new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                            async (pair, loop) =>
                            {
                                try
                                {
                                    var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, loop,
                                        onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0);
                                    if (held is not null) wave2IncompleteProjects[pair.Key.Item1] = 0;
                                }
                                catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { deferred.Enqueue(pair); }
                            });
                        foreach (var pair in deferred)
                        {
                            stop.ThrowIfCancellationRequested();
                            var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, stop,
                                onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0, readAlone: true);
                            if (held is not null) wave2IncompleteProjects[pair.Key.Item1] = 0;
                        }
                    }
                    var wave3BudgetTight = Volatile.Read(ref wave2BudgetExhausted);
                    // Datasets that already hold details first, whatever is free: what they held is charged to the share of the
                    // read it replaces, so reading their changed objects again costs only what has grown, and without it their
                    // carried details would stay as the earlier build left them.
                    var wave3Holding = wave3DiscoveredPending.Where(pair => state.Index.Get(pair.Key.Item1 + "\u0001" + pair.Key.Item2) is { Detailed: true })
                        .OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal).ToList();
                    var wave3HoldingKeys = wave3Holding.Select(pair => pair.Key).ToHashSet();
                    if (wave3Holding.Count > 0)
                    {
                        var deferred = new ConcurrentQueue<KeyValuePair<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>>();
                        await Parallel.ForEachAsync(wave3Holding, new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = stop },
                            async (pair, loop) =>
                            {
                                try
                                {
                                    // Whatever the outcome (its skip says), the dataset holds details: its project is not one read by
                                    // name only.
                                    await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, loop,
                                        onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0);
                                    completedDiscovered[pair.Key] = 0;
                                }
                                catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { deferred.Enqueue(pair); }
                            });
                        foreach (var pair in deferred)
                        {
                            stop.ThrowIfCancellationRequested();
                            await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, stop,
                                onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0, readAlone: true);
                            completedDiscovered[pair.Key] = 0;
                        }
                    }
                    var wave3Fresh = wave3DiscoveredPending.Where(pair => !wave3HoldingKeys.Contains(pair.Key)).ToList();
                    if (wave3Fresh.Count > 0 && wave3BudgetTight == 0)
                    {
                        var reserveFloor = BigQueryDiscoveredFloor;
                        using var wave3DiscoveredStop = CancellationTokenSource.CreateLinkedTokenSource(stop);
                        var deferred = new ConcurrentQueue<KeyValuePair<(string, string), (List<BigQueryEntry> Listed, int[] Read, bool Cut, bool ForceSave)>>();
                        try
                        {
                            await Parallel.ForEachAsync(wave3Fresh.OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal),
                                new ParallelOptions { MaxDegreeOfParallelism = BigQueryIndexLimits.Datasets, CancellationToken = wave3DiscoveredStop.Token },
                                async (pair, loop) =>
                                {
                                    if (Volatile.Read(ref wave3BudgetTight) != 0) return;
                                    if (reserveFloor > 0 && budget.Free < reserveFloor)
                                    {
                                        if (Interlocked.Exchange(ref wave3BudgetTight, 1) == 0) wave3DiscoveredStop.Cancel();
                                        return;
                                    }
                                    try
                                    {
                                        var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, loop,
                                            onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0);
                                        if (held is { Code: ChildrenLeftOut or "TOO_LARGE" })
                                        {
                                            if (Interlocked.Exchange(ref wave3BudgetTight, 1) == 0) wave3DiscoveredStop.Cancel();
                                            return;
                                        }
                                        completedDiscovered[pair.Key] = 0;
                                    }
                                    catch (BuildOutgrownException) when (!loop.IsCancellationRequested) { deferred.Enqueue(pair); }
                                });
                        }
                        catch (OperationCanceledException) when (Volatile.Read(ref wave3BudgetTight) == 1 && !stop.IsCancellationRequested)
                        {
                            // Wave 3 budget early-stop: Wave 1, Wave 2 names, and already-read details stay intact.
                        }
                        foreach (var pair in deferred)
                        {
                            stop.ThrowIfCancellationRequested();
                            if (Volatile.Read(ref wave3BudgetTight) != 0) break;
                            var held = await DetailAsync(pair.Key, pair.Value, null, () => Interlocked.Increment(ref wave3DetailsDone), wave3Wanted, stop,
                                onDetailFailure: () => wave2IncompleteProjects[pair.Key.Item1] = 0, readAlone: true);
                            if (held is { Code: ChildrenLeftOut or "TOO_LARGE" }) { Volatile.Write(ref wave3BudgetTight, 1); break; }
                            completedDiscovered[pair.Key] = 0;
                        }
                    }
                    if (wave3Wanted > 0) Report(wave3DetailsDone, wave3Wanted, "details", true);
                }

                // Compute NamesOnly across Wave 2/3 plus any retained prior names-only projects that were not cleanly refreshed with details.
                var namesOnly = new HashSet<string>(wave2NamesOnly.Keys, StringComparer.Ordinal);
                foreach (var target in wave3DiscoveredPending.Keys)
                    if (!completedDiscovered.ContainsKey(target)) namesOnly.Add(target.Item1);
                if (priorNamesOnly.Count > 0)
                {
                    var heldNow = state.Index.Databases.Where(read => read.Dataset is not null).Select(read => read.Database).ToHashSet(StringComparer.Ordinal);
                    foreach (var prior in priorNamesOnly)
                    {
                        if (prior == billing || !heldNow.Contains(prior)) continue;
                        var incomplete = projectListedCount.TryGetValue(prior, out var listedCount) && projectCompletedCount.GetValueOrDefault(prior) < listedCount;
                        if (!wave2ListedProjects.ContainsKey(prior) || wave2IncompleteProjects.ContainsKey(prior) || incomplete)
                            namesOnly.Add(prior);
                    }
                }
                var cap = Math.Clamp(Math.Max(maxProjects, priorNamesOnly.Count), BigQueryIndexLimits.MaxProjects, BigQueryIndexLimits.MaxProjectsCap);
                var bounded = namesOnly.Count > 0 ? namesOnly.Order(StringComparer.Ordinal).Take(cap).ToList() : null;
                lock (state.Gate) if (Current()) state.NamesOnly = bounded;
            }

            stop.ThrowIfCancellationRequested();
            lock (state.Gate)
            {
                if (!Current()) throw new OperationCanceledException(stop);
                state.Building = false;
                state.FullBuild = false;
                state.Checking = false;
                state.Built = true;
                // Only a full build reads everything; a refresh re-reads a part and leaves a stopped build's gaps as they were.
                if (scope is null && !staleOnly) state.Stopped = false;
                state.BuiltAt = DateTime.UtcNow;
                state.Phase = null;
                PruneLocked(state);
            }
            // In-place changes no listing sees are caught by a slow background re-read, from the first full build on.
            if (scope is null && !staleOnly)
            {
                BeforeSweep?.Invoke();
                StartSweep(args.ConnectionId, state, source);
            }
            Finish(build: true, watch.ElapsedMilliseconds);
            finishedBuild = true;
            return new(Status(state), watch.ElapsedMilliseconds);
        }
        catch (Exception error) when (error is OperationCanceledException || (stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" }))
        {
            // A full build stopped, not superseded: what it read stays, and the status says the index is partial until one finishes.
            if (scope is null && !staleOnly) lock (state.Gate) if (Current()) state.Stopped = true;
            throw new RequestException("CANCELLED", "The object index build was stopped.");
        }
        finally
        {
            // Flush any remaining pass-1 datasets in batches of up to 100 when the build stops or ends (D14).
            FlushPendingPass2For(state);
            watchStop.Cancel();
            await watcher;
            lock (state.Gate)
                if (ReferenceEquals(state.Build, source2)) { state.Build = null; state.Building = false; state.FullBuild = false; state.Checking = false; state.Phase = null; state.InFlightProjects.Clear(); }
            if (!finishedBuild) Ended();
            running.Unregister(args.RequestId, entry);
        }
    }

    /// <summary>Caller holds <c>state.Gate</c>: whether <paramref name="scope"/> is already cleanly covered by the index (no listing/dataset skip, partial cut, or stale mark).</summary>
    private static bool IsScopeCoveredLocked(State state, string billing, BigQueryIndexScope scope)
    {
        var project = scope.Project;
        if (state.StaleProjects.ContainsKey(project)) return false;
        var projectTracked = project == billing
            || state.StarredProjects.Contains(project, StringComparer.Ordinal)
            || state.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
        var projectClean = projectTracked
            && !state.ProjectListingSkips.ContainsKey(project)
            && !state.PartialProjects.Contains(project);
        if (scope.Dataset is { } dataset)
        {
            if (state.Stale.ContainsKey((project, dataset)) || state.Relist.ContainsKey((project, dataset)) || state.DatasetSkips.ContainsKey((project, dataset))) return false;
            return state.Index.Get(project + "\u0001" + dataset) is not null || projectClean;
        }
        return projectClean
            && !state.DatasetSkips.Keys.Any(key => key.Project == project)
            && !state.Stale.Keys.Any(key => key.Project == project)
            && !state.Relist.Keys.Any(key => key.Project == project);
    }

    /// <summary>Builds and holds a dataset's read. A read past BigQuery's part of the budget (its names floor, and its details floor,
    /// the higher one for a <paramref name="discovered"/> project, each a step lower for a dataset that already holds details)
    /// never swaps a dataset that holds details for one without them. In pass 1, where what does not fit is a name, the dataset
    /// is left as it was read before (TOO_LARGE). In pass 2 (<paramref name="details"/>, the objects pass 2 read) objects go back to what the dataset
    /// held of them, in this order until the read fits: the new ones (to their names); those whose details grew; the one a
    /// read ran out of room at (a text the pool did not hold), a few times; then all. What was left out is reported as
    /// details missing (TOO_LARGE with Details). A dataset that holds no details is tried without columns
    /// (CHILDREN_LEFT_OUT), then skipped as TOO_LARGE.</summary>
    /// <param name="saved">What the dataset's file is to say beside the read (<see cref="BigQuerySync"/>), and the stale mark the
    /// dataset had when this read of it began: a mark made since means DDL the read may predate, so no file stands for it.</param>
    private ObjectIndexSkip? Hold(State state, CancellationTokenSource owner, string project, string dataset, IReadOnlyList<BigQueryEntry> entries, bool definitions, bool discovered,
        CancellationToken token, BigQuerySaved saved, IReadOnlyList<int>? details = null, IndexBuildLease? lease = null, bool willPass2 = false)
    {
        // Pinned with the lookup: every read below takes its share as credit, which a listing that drops it meanwhile holds back.
        var old = state.Index.GetAndPin(project + "\u0001" + dataset);
        lease?.ClampCredit(old?.Bytes ?? 0);
        try { return Hold(state, owner, project, dataset, entries, definitions, discovered, token, saved, details, old, lease, willPass2); }
        finally { state.Index.Unpin(old); }
    }

    /// <summary><see cref="Hold(State, CancellationTokenSource, string, string, IReadOnlyList{BigQueryEntry}, bool, bool, CancellationToken, BigQuerySaved, IReadOnlyList{int}?, IndexBuildLease?, bool)"/>
    /// with the dataset's read it replaces, pinned (or null).</summary>
    private ObjectIndexSkip? Hold(State state, CancellationTokenSource owner, string project, string dataset, IReadOnlyList<BigQueryEntry> entries, bool definitions, bool discovered,
        CancellationToken token, BigQuerySaved saved, IReadOnlyList<int>? details, DatabaseIndex? old, IndexBuildLease? lease = null, bool willPass2 = false)
    {
        // Pre-read merge of held copy & pending details + ChangeStamp capture for race guard (docs/search-index.md, Hold).
        entries = MergePendingIntoHoldEntries(state, project, dataset, entries, definitions, old, saved.BuiltBy, out var mergeStamp, out var mergedRef);
        var holdsDetails = old is { Detailed: true, FullyHot: true };
        var namesFloor = BigQueryNamesFloor;
        var detailsFloor = BigQueryDetailsFloor(discovered, holdsDetails);
        var newDetailsFloor = BigQueryDetailsFloor(discovered, holds: false);
        var heldDetailKeys = holdsDetails && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(old) : null;
        var reader = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, lease, newDetailsFloor, heldDetailKeys);
        var built = reader.Read(project, dataset, entries, true, definitions);
        var failedNeed = reader.NeededBytes;
        var childrenLeftOut = false;
        var detailsLeftOut = 0;
        long putBackWeight = 0;
        if (built is null && old is { Detailed: true, FullyHot: true })
        {
            // In pass 1 what does not fit is the names of what is new: the dataset stays as it was until there is room, rather
            // than lose its columns to list a new object.
            if (details is null)
            {
                if (failedNeed > 0) RecordNeed(state, project + "\u0001" + dataset, failedNeed);
                return new(dataset, "TOO_LARGE", "The dataset's changes did not fit, so it was kept as it was read before: " + BigQueryPart + ", and the rest is in use.", Project: project);
            }
            // What pass 1's read of this listing holds of each object, and what of that is still the object's own: details
            // carried from an object created or changed since are, only when what pass 2 read has the same shape (and is
            // then what is kept). Which object a read runs out of room at says little, since the replaced read's share is
            // spent in listing order: an object that grew takes what a later one needs. So objects go back by what changed.
            EnsureNotPartialForRebuild(old, "Hold");
            var own = BigQueryEntries.Known(old, definitions, carry: true);
            BigQueryDetail? Carried(BigQueryEntry entry) => own.TryGetValue(BigQueryEntries.Key(entry), out var had) ? had.Detail : null;
            BigQueryDetail? Had(BigQueryEntry entry) => Carried(entry) is not { } carried ? null : !carried.Stale ? carried
                : entry.Detail is { } fresh && BigQueryReader.SameShape(fresh, carried) ? fresh : null;
            var attempt = entries.ToArray();
            var inDetails = new bool[attempt.Length];
            foreach (var d in details) if ((uint)d < (uint)inDetails.Length) inDetails[d] = true;
            var back = new bool[attempt.Length];
            var changed = false;
            void Back(int at)
            {
                if (!inDetails[at])
                {
                    back[at] = true;
                    return;
                }
                var had = Had(entries[at]);
                if (ReferenceEquals(had, entries[at].Detail))
                {
                    back[at] = true;
                    return;
                }
                attempt[at] = entries[at] with
                {
                    Detail = had is not null ? had with { Unconfirmed = true, PutBack = true } : null,
                    Unconfirmed = true,
                    PutBack = true
                };
                back[at] = changed = true;
            }
            bool Fits()
            {
                if (!changed) return false;
                token.ThrowIfCancellationRequested();
                changed = false;
                reader = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, lease, newDetailsFloor, heldDetailKeys);
                built = reader.Read(project, dataset, attempt, true, definitions);
                return built is not null;
            }
            // New objects first: all their details are new memory.
            for (var at = 0; at < attempt.Length; at++)
                if (entries[at].Detail is not null && Carried(entries[at]) is null) Back(at);
            if (!Fits())
            {
                // Then every object whose details grew; one no larger than what was held of it stays as pass 2 read it.
                for (var at = 0; at < attempt.Length; at++)
                    if (!back[at] && entries[at].Detail is { } fresh && Carried(entries[at]) is { } carried && BigQueryReader.Weight(fresh) > BigQueryReader.Weight(carried)) Back(at);
                Fits();
            }
            // What is left to refuse is a text the pool does not hold (a column renamed in place), at the object it belongs to.
            for (var tries = 0; built is null && tries < HoldRetries; tries++)
            {
                var at = reader.FailedAt;
                if (at < 0 || back[at] || entries[at].Detail is null) break;
                Back(at);
                Fits();
            }
            if (built is null)
            {
                for (var at = 0; at < attempt.Length; at++)
                    if (!back[at] && entries[at].Detail is not null) Back(at);
                Fits();
            }
            // Not even what was held (it always fits its share, short of a fault): pass 1's read stays, its details missing.
            if (built is null)
            {
                if (failedNeed > 0) RecordNeed(state, project + "\u0001" + dataset, failedNeed);
                return DetailsLeftOut(project, dataset, -1);
            }
            // Only what pass 2 read counts: an object it did not read went back to an equal copy of what was held.
            foreach (var at in details)
            {
                if (!ReferenceEquals(attempt[at].Detail, entries[at].Detail))
                {
                    detailsLeftOut++;
                    if (entries[at].Detail is { } droppedFresh)
                        putBackWeight += BigQueryReader.Weight(droppedFresh);
                }
            }
        }
        if (built is null)
        {
            reader = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, lease, newDetailsFloor, heldDetailKeys);
            built = reader.Read(project, dataset, entries, false, definitions);
            childrenLeftOut = built is not null;
            // When children: false also fails (unheld TOO_LARGE), record only the names-only fallback's own need
            // rather than inheriting children: true's larger (> Limit / 2) failedNeed.
            if (built is null) failedNeed = reader.NeededBytes;
        }
        if (built is not null)
        {
            if (childrenLeftOut || detailsLeftOut != 0)
                built.NeededBytes = Math.Max(built.NeededBytes, Math.Max(failedNeed, putBackWeight));
            var totalQueueBytes = lease is not null ? Math.Max(built.Bytes, lease.ChargedBytes + built.Credited) : built.Bytes;
            built.QueueBytes = totalQueueBytes;
            var superseded = token.IsCancellationRequested;
            long replacedPendingBytes = 0;
            List<(IndexStoreScope Scope, List<DatabaseIndex> Reads, long Bytes)>? pendingFlushes = null;
            List<(string Kind, string Name, BigQueryDetail Detail, bool IsHydrate, string[]? HydrateConnectionIds)>? movedToRequeue = null;
            var putAsPendingPass2 = false;
            if (!superseded)
            {
                lock (state.Gate)
                {
                    if (!state.Closed && ReferenceEquals(state.Build, owner))
                    {
                        var liveHeld = state.Index.Get(built.Key);
                        built.SaveWhenHeld = !MarkedAfterReadLocked(state, project, dataset, saved.Seen, saved.StoreSeen);
                        built.ForceSave = saved.ForceSave;
                        built.StaleSeen = saved.StoreSeen;
                        // Pass 2 on pass 1 (or pass 1 on a loaded copy): saved over it at the same number when nothing moved between.
                        if (old is not null) built.BuiltOn = old.VersionCell;
                        // A read that fit only without columns has no details left to read: they would not fit either.
                        built.Sync = new BigQuerySync(saved.Cut, childrenLeftOut ? 0 : saved.Pending, saved.Failed, detailsLeftOut, saved.Listing).ToBytes();
                        built.BuiltByNumber = saved.BuiltBy > 0 ? saved.BuiltBy : (old?.BuiltByNumber ?? 0);
                        built.AppliedNumber = Math.Max(built.AppliedNumber, MaxDetailFetch(built.Facts));
                        built.ClearsDroppedAt = !saved.Cut && (details is not null || (!willPass2 && !childrenLeftOut && entries.All(e => !BigQueryEntries.HasDetails(e))));
                        Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                        Store.RaiseCopyApplied(built, built.AppliedNumber);
                        // Collect any details merged into liveHeld/old while Hold built outside state.Gate BEFORE Put(built)
                        // so built.AppliedNumber reflects them before IndexStore.Save queues built!
                        movedToRequeue = CollectMovedDetailsBeforeHoldPutLocked(liveHeld, old, mergedRef, mergeStamp, built);
                        built.RefreshStub();
                        built.FreshWholeRead = details is not null && !childrenLeftOut && detailsLeftOut == 0 && saved.Failed == 0 && !saved.Cut && built.LeftOut == 0 && built.Stub.AllWhole;
                        // D14 & D4: Keep pass-1 datasets in pendingPass2 when pass 2 is scheduled in the same build and the store saves,
                        // EXCEPT a read-alone pass-1 dataset whose charge exceeds the write-queue cap (flushed alone while its slot is held).
                        var hasPendingPass2 = willPass2 && !childrenLeftOut && built.SaveWhenHeld && Store.Saves && state.Index.Sink?.Scope is not null;
                        built.IsPass1 = willPass2 && !childrenLeftOut;
                        var flushReadAlonePass1 = hasPendingPass2 && lease is { ReadAlone: true } && totalQueueBytes > Limits.Shares.WriteQueueCap;
                        IndexStoreScope? pendingScope = null;
                        if (hasPendingPass2 && !flushReadAlonePass1)
                        {
                            built.PendingPass2 = true;
                            putAsPendingPass2 = true;
                            pendingScope = state.Index.Sink!.Scope;
                        }
                        else if (lease is { ReadAlone: true })
                        {
                            built.ReadAloneRelease = lease.HandOffReadAlone();
                        }
                        state.Index.Put(built);
                        // Track pendingPass2 while still holding state.Gate so Forget() cannot race between Put() and tracking.
                        if (putAsPendingPass2 && pendingScope is not null)
                            TrackPendingPass2Locked(state, pendingScope, built, totalQueueBytes, out replacedPendingBytes, out pendingFlushes);
                        state.HydratedOnlyDatasets.Remove((project, dataset));
                        state.ExternalHydratedProjects.Remove(project);
                        CheckedLocked(state, built.Key);
                        if (built.NeededBytes > 0) state.RecordedNeed[built.Key] = built.NeededBytes;
                        else state.RecordedNeed.Remove(built.Key);
                        // A loaded read it replaces has been checked.
                        if (state.Saved.Remove(built.Database + "\u0001" + built.Dataset, out var replaced))
                        {
                            state.SavedOrder.Remove((replaced.Ticks, built.Database + "\u0001" + built.Dataset));
                            SavedAtLocked(state);
                        }
                    }
                    else superseded = true;
                }
            }
            if (superseded)
            {
                state.Index.Abandon(built);
                throw new OperationCanceledException(token);
            }
            if (replacedPendingBytes > 0) coordinator.RemovePendingPass2(replacedPendingBytes);
            if (pendingFlushes is not null) DispatchPendingPass2Flushes(pendingFlushes);
            if (!putAsPendingPass2)
                RemovePendingPass2(state, built.Key, savedByPass2: details is not null && built.SaveWhenHeld && Store.Saves);
            if (movedToRequeue is { Count: > 0 })
                RequeueMovedDetailsAfterHold(state, project, dataset, built, movedToRequeue);
            return childrenLeftOut
                ? new(dataset, ChildrenLeftOut, "The dataset's columns were left out: " + BigQueryPart + ", and the rest does not hold them.", Project: project)
                : detailsLeftOut != 0 ? DetailsLeftOut(project, dataset, detailsLeftOut)
                : null;
        }
        if (failedNeed > 0) RecordNeed(state, project + "\u0001" + dataset, failedNeed);
        return new(dataset, "TOO_LARGE", old is not null
            ? "The dataset's changes did not fit, so its earlier names were kept: " + BigQueryPart + ", and the rest is in use."
            : "The dataset was not indexed: " + BigQueryPart + ", and the rest is in use.", Project: project);
    }

    /// <summary>What <see cref="Hold"/> is told for the dataset's file: whether the listing was cut, how many objects pass 2 has
    /// yet to read, how many it could not, the dataset's stale mark as this read of it began, and the listing's digest.</summary>
    private readonly record struct BigQuerySaved(bool Cut, int Pending, int Failed, long Seen, long StoreSeen = long.MaxValue, string? Listing = null, bool ForceSave = false, long BuiltBy = 0);

    /// <summary>How many times pass 2 sends the object a dataset's read ran out of room at back to what was held and reads again,
    /// before every object goes back: each is a read of the whole dataset.</summary>
    internal const int HoldRetries = 16;

    /// <summary>The skip of a dataset held with its names as listed and the details it held, the details pass 2 read of
    /// <paramref name="count"/> objects (-1: of every changed object) left out for memory.</summary>
    private ObjectIndexSkip DetailsLeftOut(string project, string dataset, int count) => new(dataset, "TOO_LARGE",
        "The details of " + (count < 0 ? "the dataset's new and changed objects" : count == 1 ? "1 object" : count.ToString("N0", CultureInfo.InvariantCulture) + " objects")
        + " were left out: " + BigQueryPart + ", and the rest does not hold them.", Project: project, Details: true);

    /// <summary>Why a BigQuery read was refused with memory still free: true whatever BigQuery itself holds, since SQL Server's
    /// use counts against the same limit. The renderer and the lookup know a memory skip by the words "memory limit".</summary>
    private string BigQueryPart => "BigQuery leaves part of the index's " + Size + " memory limit to SQL Server";

    /// <summary>
    /// language.hydrate: fetches schemas on demand via free REST <c>tables.get</c> / <c>routines.get</c> (never billed queries),
    /// rate-limited through <paramref name="source"/> and a per-connection sliding window, cached into <see cref="DatabaseIndex"/>
    /// under the shared memory budget, with a short negative cache for 404/403 misses. Never logs SQL, names or credentials.
    /// </summary>
    public async Task<LanguageHydrateResult> HydrateBigQueryAsync(LanguageHydrateArgs args, IBigQueryIndexSource source, CancellationToken token)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (args.Targets is not { Count: > 0 and <= LanguageHydrateLimits.Targets }) throw Invalid("targets.");
        foreach (var target in args.Targets)
        {
            if (target is null) throw Invalid("targets.");
            if (!BqNames.IsProject(target.Project)) throw Invalid("project.");
            if (!BqNames.IsDataset(target.Dataset)) throw Invalid("dataset.");
            if (target.Kind is not (null or "table" or "routine")) throw Invalid("kind.");
            var validName = target.Kind switch
            {
                "routine" => BqNames.IsRoutine(target.Name),
                "table" => BqNames.IsTable(target.Name),
                _ => BqNames.IsTable(target.Name) || BqNames.IsRoutine(target.Name)
            };
            if (!validName) throw Invalid("name.");
        }
        var billing = source.BillingProject(args.ConnectionId);
        var state = GetOrAddState(args.ConnectionId);
        var outcomes = new List<LanguageHydrateOutcome>(args.Targets.Count);
        foreach (var target in args.Targets)
        {
            token.ThrowIfCancellationRequested();
            outcomes.Add(await HydrateOneAsync(args.ConnectionId, billing, state, target, source, token));
        }
        return new(outcomes);
    }

    private static readonly TimeSpan SharedHydrateTimeout = TimeSpan.FromSeconds(15);

    private async Task<LanguageHydrateOutcome> HydrateOneAsync(string connectionId, string billing, State state, LanguageHydrateTarget target,
        IBigQueryIndexSource source, CancellationToken token)
    {
        var project = target.Project;
        var dataset = target.Dataset;
        var name = target.Name;
        var allowExternal = target.AllowExternal == true;
        var key = project + "\u0001" + dataset;
        bool? wantRoutine = target.Kind == "routine" ? true : target.Kind == "table" ? false : null;
        var isRoutine = wantRoutine == true;
        var cacheKey = (project, dataset, name, isRoutine);
        Task<LanguageHydrateOutcome> sharedTask;
        TaskCompletionSource<LanguageHydrateOutcome>? owner = null;
        var tracked = false;

        lock (state.Gate)
        {
            if (state.Closed)
                return new(project, dataset, name, "error", "NOT_CONNECTED");

            // Check if already cached with full details (and canonicalize name casing against any existing entry of matching kind).
            var held = state.Index.Get(key);
            if (held is not null)
            {
                var table = held.Table;
                var foundAt = FindTopLevelEntry(table, name, wantRoutine);
                if (foundAt >= 0)
                {
                    name = table.Name(foundAt);
                    isRoutine = table.Kind(foundAt) == "bqRoutine";
                    cacheKey = (project, dataset, name, isRoutine);
                    var facts = held.Facts?.Of(foundAt);
                    if (!held.ChildrenLeftOut && (facts?.Detailed == true || (table.Kind(foundAt) == "bqModel" && state.NamesOnly?.Contains(project, StringComparer.Ordinal) != true)))
                        return new(project, dataset, name, "cached");
                }
            }

            tracked = string.Equals(project, billing, StringComparison.Ordinal)
                || state.StarredProjects.Contains(project, StringComparer.Ordinal)
                || state.DiscoveredProjects.Contains(project, StringComparer.Ordinal)
                || state.InFlightProjects.Contains(project)
                || (state.Index.Databases.Any(read => read.Dataset is not null && read.Database == project)
                    && !state.ExternalHydratedProjects.Contains(project));

            if (!tracked && !allowExternal)
                return new(project, dataset, name, "external");

            // Check short negative cache for recent 404/403 misses.
            var now = UtcNow();
            if (state.HydrateNegativeCache.TryGetValue(cacheKey, out var negative))
            {
                if (negative.ExpiresAt > now)
                    return new(project, dataset, name, negative.Status, negative.Code);
                state.HydrateNegativeCache.Remove(cacheKey);
            }

            // Coalesce concurrent requests for the exact same (project, dataset, name, isRoutine) target.
            if (state.HydrateInFlight.TryGetValue(cacheKey, out var existing))
            {
                sharedTask = existing;
            }
            else
            {
                // Rate limit check: respect principal throttling and per-connection sliding 60s window.
                if (source.Throttled(connectionId))
                    return new(project, dataset, name, "throttled", "QUOTA");
                var cutoff = now.AddMinutes(-1).Ticks;
                while (state.HydrateWindowTicks.Count > 0 && (state.HydrateWindowTicks.Peek() < cutoff || state.HydrateWindowTicks.Peek() > now.Ticks))
                    state.HydrateWindowTicks.Dequeue();
                if (state.HydrateWindowTicks.Count >= HydrateMaxPerMinute)
                    return new(project, dataset, name, "throttled", "RATE_LIMIT");
                state.HydrateWindowTicks.Enqueue(now.Ticks);

                owner = new(TaskCreationOptions.RunContinuationsAsynchronously);
                sharedTask = owner.Task;
                // Observe any terminal fault so if all waiters cancel before a NOT_CONNECTED fault settles, no UnobservedTaskException is raised.
                _ = sharedTask.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
                state.HydrateInFlight[cacheKey] = sharedTask;
            }
        }

        if (owner is not null)
            _ = RunSharedHydrateAsync(connectionId, state, project, dataset, name, isRoutine, tracked, cacheKey, source, owner);

        // Both the owner and any coalesced waiters observe only their own cancellation token, so cancelling one caller never aborts the shared fetch.
        return await sharedTask.WaitAsync(token);
    }

    private async Task RunSharedHydrateAsync(string connectionId, State state, string project, string dataset, string name, bool isRoutine, bool tracked,
        (string Project, string Dataset, string Name, bool IsRoutine) cacheKey, IBigQueryIndexSource source, TaskCompletionSource<LanguageHydrateOutcome> owner)
    {
        using var sharedCts = new CancellationTokenSource(SharedHydrateTimeout);
        var sharedToken = sharedCts.Token;
        var entered = false;
        try
        {
            await state.HydrateGate.WaitAsync(sharedToken);
            entered = true;
            lock (state.Gate)
            {
                if (state.Closed)
                {
                    owner.TrySetResult(new(project, dataset, name, "error", "NOT_CONNECTED"));
                    return;
                }
            }
            LanguageHydrateOutcome outcome;
            try
            {
                BigQueryEntry freshEntry;
                var detailFetch = Store.NextFetchNumber();
                if (isRoutine)
                {
                    var routine = await source.RoutineAsync(connectionId, project, dataset, name, sharedToken);
                    var detail = BigQueryEntries.FromRoutine(routine) with { DetailFetch = detailFetch, Unconfirmed = false, PutBack = false };
                    freshEntry = new("bqRoutine", "bqRoutines", detail.Subtype ?? BigQueryEntries.RoutineSubtype(routine.RoutineType),
                        name, routine.CreationTime ?? 0, routine.LastModifiedTime, Detail: detail);
                }
                else
                {
                    var table = await source.TableAsync(connectionId, project, dataset, name, sharedToken);
                    var kind = BigQueryEntries.TableKind(table.Type) ?? ("bqTable", "bqTables", null);
                    var detail = BigQueryEntries.FromTable(table) with { DetailFetch = detailFetch, Unconfirmed = false, PutBack = false };
                    var created = table.CreationTime ?? 0;
                    freshEntry = new(kind.Kind, kind.Folder, detail.Subtype ?? kind.Subtype, name, created, detail.Modified, Detail: detail);
                }
                outcome = MergeHydratedEntry(state, project, dataset, freshEntry, tracked);
            }
            catch (OperationCanceledException) when (sharedToken.IsCancellationRequested)
            {
                outcome = new(project, dataset, name, "error", "TIMEOUT");
            }
            catch (Exception error) when (error is not RequestException { Code: "NOT_CONNECTED" })
            {
                var mapped = source.Map(error, project, isRoutine ? "bigquery.routines.get" : "bigquery.tables.get", sharedToken);
                var code = mapped is RequestException request ? request.Code : "CATALOG_ERROR";
                if (code == "NOT_FOUND")
                {
                    CacheHydrateNegative(state, cacheKey, "notFound", code);
                    outcome = new(project, dataset, name, "notFound", code);
                }
                else if (code is "PERMISSION_DENIED" or "API_DISABLED")
                {
                    CacheHydrateNegative(state, cacheKey, "forbidden", code);
                    outcome = new(project, dataset, name, "forbidden", code);
                }
                else if (code == "QUOTA")
                {
                    outcome = new(project, dataset, name, "throttled", code);
                }
                else
                {
                    outcome = new(project, dataset, name, "error", code);
                }
            }
            lock (state.Gate) state.HydrateInFlight.Remove(cacheKey);
            owner.TrySetResult(outcome);
        }
        catch (OperationCanceledException) when (sharedToken.IsCancellationRequested)
        {
            lock (state.Gate) state.HydrateInFlight.Remove(cacheKey);
            owner.TrySetResult(new(project, dataset, name, "error", "TIMEOUT"));
        }
        catch (Exception error)
        {
            lock (state.Gate) state.HydrateInFlight.Remove(cacheKey);
            owner.TrySetException(error);
        }
        finally
        {
            if (entered) state.HydrateGate.Release();
            lock (state.Gate)
            {
                if (state.HydrateInFlight.TryGetValue(cacheKey, out var current) && ReferenceEquals(current, owner.Task))
                    state.HydrateInFlight.Remove(cacheKey);
            }
        }
    }

    private void CacheHydrateNegative(State state, (string Project, string Dataset, string Name, bool IsRoutine) key, string status, string? code)
    {
        var now = UtcNow();
        var expires = now + HydrateNegativeTtl;
        lock (state.Gate)
        {
            if (state.HydrateNegativeCache.Count >= LanguageHydrateLimits.MaxNegativeEntries)
            {
                foreach (var expired in state.HydrateNegativeCache.Where(pair => pair.Value.ExpiresAt <= now).Select(pair => pair.Key).ToList())
                    state.HydrateNegativeCache.Remove(expired);
                if (state.HydrateNegativeCache.Count >= LanguageHydrateLimits.MaxNegativeEntries)
                {
                    var oldest = state.HydrateNegativeCache.MinBy(pair => pair.Value.ExpiresAt).Key;
                    state.HydrateNegativeCache.Remove(oldest);
                }
            }
            state.HydrateNegativeCache[key] = (status, code, expires);
        }
    }

    private LanguageHydrateOutcome MergeHydratedEntry(State state, string project, string dataset, BigQueryEntry freshEntry, bool tracked)
    {
        var key = project + "\u0001" + dataset;
        var namesFloor = BigQueryNamesFloor;
        var isFreshRoutine = freshEntry.Kind == "bqRoutine";

        // Determine whether this dataset is in the index (held non-hydrated-only copy, stub-only, pendingPass2, cut, or stored on disk).
        // Datasets IN the index go through the pending details overlay and off-request-path Apply job (never HydratedOnlyDatasets);
        // external/unindexed datasets keep the direct HydratedOnlyDatasets path in memory.
        DatabaseIndex? probe;
        bool definitionsProbe;
        IndexStoreScope? scopeProbe;
        lock (state.Gate)
        {
            if (state.Closed)
                return new(project, dataset, freshEntry.Name, "error", "NOT_CONNECTED");
            probe = state.Index.Get(key);
            definitionsProbe = state.Definitions;
            scopeProbe = state.Index.Sink?.Scope;
        }
        var inIndex = (probe is not null && !probe.HydratedOnly)
            || (probe is null && tracked && Store.Saves && scopeProbe is not null && Store.Find(scopeProbe, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background) is not null);
        if (inIndex)
        {
            var held = false;
            if (probe is not null && !probe.StubOnly && !probe.ChildrenLeftOut && freshEntry.Detail is { } fDetail
                && Store.GetEffectiveDroppedAt(scopeProbe, IndexUnitKind.Dataset, probe) == 0)
            {
                using var lease = probe.Lease(IndexLedgerTier.Names);
                if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Facts is { } facts)
                {
                    var foundAt = FindTopLevelEntry(lease.Table, freshEntry.Name, isFreshRoutine);
                    held = foundAt >= 0;
                    if (foundAt >= 0 && facts.Of(foundAt) is { } fact)
                    {
                        var digest = BigQueryEntries.DetailsDigest(fDetail, definitionsProbe, Limits.DefinitionChars);
                        if (BigQueryEntries.DigestUnchanged(probe, fact, digest, definitionsProbe)
                            && (freshEntry.Created == 0 || fact.Created == 0 || freshEntry.Created == fact.Created))
                            return new(project, dataset, freshEntry.Name, "cached");
                    }
                }
            }
            // A short-lived table is answered but never queued: Apply would add it to the dataset, which its listing leaves out. One
            // the dataset holds by that name was listed before it became short-lived (re-created, altered, or listed while the
            // setting was off), so the dataset is listed again. Only a unit held with its names can tell; otherwise (cold, on disk
            // only, stub-only, cut or dropped) nothing is marked and the held table stays until the dataset's next listing, like any
            // DDL run outside Varia.
            if (!LeftOutShortLived(freshEntry.Detail)) EnqueuePendingDetail(state, project, dataset, freshEntry, isHydrate: true, hydrateConnectionId: state.Connection);
            else if (held) MarkRelist(state, project, dataset);
            lock (state.Gate)
            {
                if (!state.Closed)
                {
                    state.BigQuery = true;
                    if (tracked) RecordQueriedProjectsLocked(state, [project]);
                    state.HydrateNegativeCache.Remove((project, dataset, freshEntry.Name, isFreshRoutine));
                }
            }
            Changed();
            return new(project, dataset, freshEntry.Name, "hydrated");
        }

        const int maxRetries = 3;
        for (var attempt = 0; attempt < maxRetries; attempt++)
        {
            DatabaseIndex? old;
            bool definitions;
            lock (state.Gate)
            {
                if (state.Closed)
                    return new(project, dataset, freshEntry.Name, "error", "NOT_CONNECTED");
                // Pinned with the lookup: the merged read takes its share as credit, which a drop meanwhile holds back.
                old = state.Index.GetAndPin(key);
                definitions = state.Definitions;
            }
            try
            {
                // Build and allocate outside state.Gate so concurrent lookups and searches never stall on BigQueryReader.Read.
                var holdsDetails = old is { Detailed: true };
                var detailsFloor = BigQueryDetailsFloor(false, holdsDetails);
                var newDetailsFloor = BigQueryDetailsFloor(false, holds: false);
                var heldDetailKeys = holdsDetails && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(old) : null;
                var entries = new List<BigQueryEntry>();
                var replaced = false;
                if (old is not null)
                {
                    var known = BigQueryEntries.Known(old, definitions, carry: true);
                    var table = old.Table;
                    for (var at = 0; at < table.Count; at++)
                    {
                        if (table.Parent(at) >= 0) continue;
                        var kind = table.Kind(at);
                        if (kind == "bqDataset") continue;
                        var existingName = table.Name(at);
                        var facts = old.Facts?.Of(at);
                        var shards = old.Facts?.Shards(at);
                        if (!replaced && (kind == "bqRoutine") == isFreshRoutine && string.Equals(existingName, freshEntry.Name, StringComparison.Ordinal))
                        {
                            entries.Add(freshEntry with { Created = freshEntry.Created != 0 ? freshEntry.Created : facts?.Created ?? 0, Shards = shards });
                            replaced = true;
                            continue;
                        }
                        var existingDetail = known.TryGetValue(BigQueryEntries.Key(kind, existingName, shards), out var had) ? had.Detail : null;
                        entries.Add(new(kind, table.Folder(at), table.Subtype(at), existingName, facts?.Created ?? 0, facts?.Listed, Shards: shards, Detail: existingDetail));
                    }
                }
                if (!replaced) entries.Add(freshEntry);
                var built = new BigQueryReader(Limits, pool, old, namesFloor, detailsFloor, newDetailsFloor: newDetailsFloor, heldDetailKeys: heldDetailKeys).Read(project, dataset, entries, children: true, definitions: definitions);
                if (built is null)
                    return new(project, dataset, freshEntry.Name, "budget", "TOO_LARGE");
                // Individual JIT merges stay in memory only and never overwrite full saved dataset snapshots on disk.
                built.SaveWhenHeld = false;
                // A dataset outside the index, never saved: evictable as a whole unit (Tiers, Hydrated-only datasets).
                built.HydratedOnly = old is null || old.HydratedOnly;
                var committed = false;
                var closed = false;
                lock (state.Gate)
                {
                    if (state.Closed)
                    {
                        closed = true;
                    }
                    else if (ReferenceEquals(state.Index.Get(key), old))
                    {
                        state.BigQuery = true;
                        state.Index.Put(built);
                        if (old is null) state.HydratedOnlyDatasets.Add((project, dataset));
                        if (!tracked) state.ExternalHydratedProjects.Add(project);
                        else RecordQueriedProjectsLocked(state, [project]);
                        state.HydrateNegativeCache.Remove((project, dataset, freshEntry.Name, isFreshRoutine));
                        committed = true;
                    }
                }
                if (committed)
                {
                    Changed();
                    return new(project, dataset, freshEntry.Name, "hydrated");
                }
                state.Index.Abandon(built);
                if (closed)
                    return new(project, dataset, freshEntry.Name, "error", "NOT_CONNECTED");
            }
            finally { state.Index.Unpin(old); }
        }
        return new(project, dataset, freshEntry.Name, "error", "CONCURRENT_UPDATE");
    }

    private static int FindTopLevelEntry(ObjectTable table, string name, bool? wantRoutine)
    {
        if (wantRoutine is bool want)
            return FindTopLevelEntryByKind(table, name, want);
        var nonRoutine = FindTopLevelEntryByKind(table, name, routine: false);
        return nonRoutine >= 0 ? nonRoutine : FindTopLevelEntryByKind(table, name, routine: true);
    }

    private static int FindTopLevelEntryByKind(ObjectTable table, string name, bool routine)
    {
        var close = -1;
        var closeCount = 0;
        for (var at = 0; at < table.Count; at++)
        {
            if (table.Parent(at) >= 0) continue;
            var kind = table.Kind(at);
            if (kind == "bqDataset") continue;
            if ((kind == "bqRoutine") != routine) continue;
            var entryName = table.Name(at);
            if (entryName == name) return at;
            if (string.Equals(entryName, name, StringComparison.OrdinalIgnoreCase)) { close = at; closeCount++; }
        }
        return closeCount == 1 ? close : -1;
    }
}
