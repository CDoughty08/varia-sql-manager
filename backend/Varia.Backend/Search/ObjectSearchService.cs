using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Common;
using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>What the index needs from SqlService: a connection's profile and its own pool (" - Object Search").</summary>
internal interface IObjectSearchHost
{
    /// <summary>Throws NOT_CONNECTED for an unknown connection.</summary>
    ServerProfile Profile(string connectionId);
    /// <summary>An unopened connection from the index's pool: on the server's scope, or in <paramref name="database"/> on Azure
    /// SQL Database, which cannot EXEC across databases.</summary>
    SqlConnection Connection(string connectionId, string? database);
    Task OpenAsync(SqlConnection connection, CancellationToken token);
    /// <summary>The database the connection signed in to, which names a contained database user's account beside its SID; null
    /// when unknown (nothing of such a user's index is then saved).</summary>
    string? HomeDatabase(string connectionId) => null;
    /// <summary>Databases currently active in open query tabs on <paramref name="connectionId"/> (plus home database), ordered
    /// most-recently-used first, for SQL Server startup Names-cap prioritization.</summary>
    IReadOnlyList<string> PriorityDatabases(string connectionId) => [];
    /// <summary>Clears the connection's index pools, so the next reads sign in again with the login's token as it is now: every
    /// one, or with <paramref name="database"/> only those in that database (Azure SQL Database's, one per database).</summary>
    void ClearSearchPools(string connectionId, string? database) { }
}

/// <summary>
/// explorer.index and explorer.search: an in-memory index per connection of the objects Object Explorer lists by schema and
/// name (and their module definitions), read two databases at a time (<see cref="ObjectIndexLimits.Total"/>) from constant catalog SQL (<see cref="ObjectSearchSql"/>),
/// and searched in memory. A disconnect drops the connection's index; each read it held whole is saved by the
/// <see cref="IndexStore"/> (when main has configured one), which a connection's first build reads back once its fingerprint matches
/// (<see cref="ReloadAsync"/>). A database that cannot be read is
/// skipped as a value, and the index keeps every other one.
/// </summary>
internal sealed partial class ObjectSearchService : IDisposable
{
    internal IndexChangedNotifier? IndexChanges { get; set; }
    private readonly IObjectSearchHost host;
    private readonly ConcurrentDictionary<string, State> states = new(StringComparer.Ordinal);
    private readonly IndexBudget budget;
    private readonly StringPool pool;
    private readonly ResourceCatalog resources;
    private readonly SemaphoreSlim total;
    private readonly RequestRegistry running;
    public const int MaxText = 1000;
    public const int MaxLimit = 1000;
    public const int DefaultLimit = 200;
    public const int MaxSkipped = 256;
    /// <summary>The longest surface name (<c>tab:&lt;id&gt;</c>, <c>quick</c>, or <c>explorer</c>), matching objectSearchLimits.surfaceChars.</summary>
    public const int MaxSurface = 48;
    /// <summary>The least time between two explorer.index.progress EVENTs of one build.</summary>
    public static readonly TimeSpan ProgressEvery = TimeSpan.FromMilliseconds(250);
    /// <summary>How often a BigQuery build checks whether its principal's throttling changed, to say so when no read finishes.</summary>
    internal TimeSpan ThrottleWatchEvery { get; set; } = TimeSpan.FromSeconds(1);
    /// <summary>How many more ticks a change in throttling is sent again on, since a dropped progress EVENT is never sent again.</summary>
    internal const int ThrottleRepeats = 2;

    /// <summary>Whether a BigQuery build's progress count (done or total) replaces the last one reported: within a phase a count
    /// only rises, since racing reporters may read it out of order; a new phase or the phase's last report always replaces it.</summary>
    internal static bool ProgressReplaces(bool last, string phase, string? lastPhase, int value, int lastValue) =>
        last || phase != lastPhase || value >= lastValue;
    /// <summary>The most kinds one search may name.</summary>
    public const int MaxKinds = 64;
    public static readonly string[] Kinds = ["table", "view", "procedure", "function", "synonym", "sequence", "trigger", "type", "tableType", "databaseTrigger", "login", "serverRole", "credential", "cryptographicProvider", "audit", "serverAuditSpecification", "backupDevice", "linkedServer", "serverTrigger", "database", "user", "databaseRole", "applicationRole", "schema", "assembly", "asymmetricKey", "certificate", "symmetricKey", "columnMasterKey", "columnEncryptionKey", "databaseAuditSpecification", "externalDataSource", "externalFileFormat", "fullTextCatalog", "fullTextStoplist", "partitionScheme", "partitionFunction", "searchPropertyList", "planGuide", "xmlSchemaCollection", "rule", "default", "securityPolicy", "column", "key", "constraint", "index", "statistic", "parameter", "agentJob", "agentJobStep", "agentSchedule", "agentAlert", "agentOperator", "agentProxy", "agentCategory", "ssisFolder", "ssisProject", "ssisPackage", "ssisEnvironment", "ssisParameter", "ssisEnvironmentVariable"];
    /// <summary>The kinds Object Explorer lists that the index leaves out (ObjectSearchSql.AgentBatch says why).</summary>
    public static readonly string[] Unindexed = ["agentProxySubsystem", "agentErrorLog", "serverErrorLog", "queryStoreView"];

    /// <summary>The database a skipped resource read is reported as.</summary>
    public const string ResourceDatabase = "mssqlsystemresource";
    /// <summary>The database a skipped (or partly read) server batch is reported as: no database has an empty name.</summary>
    public const string ServerScope = "";
    /// <summary>The code of a database whose objects the index keeps without their columns, indexes, statistics and parameters,
    /// which would have taken it past the objects per connection limit. It still counts as indexed (objectIndexCodes).</summary>
    public const string ChildrenLeftOut = "CHILDREN_LEFT_OUT";
    /// <summary>The code of an online database excluded from bulk indexing because AUTO_CLOSE is enabled.</summary>
    public const string AutoCloseSkipCode = "AUTO_CLOSE";
    /// <summary>The code of an online database excluded from bulk indexing because user_access is SINGLE_USER.</summary>
    public const string SingleUserSkipCode = "SINGLE_USER";

    /// <summary>An online database skipped during bulk listing because AUTO_CLOSE is on or access is SINGLE_USER.</summary>
    internal readonly record struct ExcludedDatabase(string Name, bool AutoClose, bool SingleUser);
    /// <summary>The bulk-indexable and excluded online databases returned by one <see cref="ListAsync"/> batch.</summary>
    internal readonly record struct DatabaseListing(List<string> Names, List<ExcludedDatabase> Excluded);

    internal static ObjectIndexSkip ExcludedSkip(ExcludedDatabase db) =>
        db.SingleUser && db.AutoClose
            ? new(db.Name, SingleUserSkipCode, "Skipped during bulk indexing because the database is in SINGLE_USER mode with AUTO_CLOSE enabled. Refresh the database in Object Explorer to index it.")
            : db.SingleUser
                ? new(db.Name, SingleUserSkipCode, "Skipped during bulk indexing because the database is in SINGLE_USER mode. Refresh the database in Object Explorer to index it.")
                : new(db.Name, AutoCloseSkipCode, "Skipped during bulk indexing because AUTO_CLOSE is enabled. Refresh the database in Object Explorer to index it.");

    private static Dictionary<string, int> BuildSkipOrder(IReadOnlyList<string> names, IReadOnlyList<ExcludedDatabase> excluded)
    {
        var all = new List<string>(names.Count + excluded.Count);
        all.AddRange(names);
        foreach (var ex in excluded) all.Add(ex.Name);
        all.Sort(StringComparer.Ordinal);
        var order = new Dictionary<string, int>(all.Count, StringComparer.Ordinal);
        for (var i = 0; i < all.Count; i++) order.TryAdd(all[i], i);
        return order;
    }

    /// <summary>One connection's index and its build.</summary>
    private sealed partial class State(string connectionId, StringPool pool, ResourceCatalog resources, IndexLedger ledger, IndexNamesCapTracker namesCap)
    {
        public readonly object Gate = new();
        public ConnectionIndex Index { get; } = new(pool.Budget, resources, pool, ledger, namesCap, connectionId);
        public CancellationTokenSource? Build;
        public bool Building;
        public bool Built;
        public bool ListedDone;
        public bool ResourceDone;
        public TaskCompletionSource BuildPulse = NewPulse();
        /// <summary>The last full build was stopped (Stop or a disconnect, not a newer build) before it finished.</summary>
        public bool Stopped;
        public bool Definitions = true;
        public int Databases;
        public int Indexed;
        public SkipList Skipped = new(MaxSkipped);
        public DateTime? BuiltAt;
        /// <summary>What the editor's lookup needs of the builds: each database's last outcome, kept across builds.</summary>
        public readonly LookupLedger Ledger = new();
        /// <summary>A BigQuery connection's index (ObjectSearchService.BigQuery): datasets in place of databases.</summary>
        public bool BigQuery;
        /// <summary>BigQuery's pass while building: projects, names, then details.</summary>
        public string? Phase;
        /// <summary>BigQuery's projects indexed by name only (when memory budget stopped wave 3 early).</summary>
        public List<string>? NamesOnly;
        /// <summary>BigQuery's starred projects from the last full build (under Gate, excluding billing).</summary>
        public List<string> StarredProjects = [];
        /// <summary>BigQuery's auto-discovered projects from the last full build (under Gate, excluding billing and starred).</summary>
        public List<string> DiscoveredProjects = [];
        /// <summary>BigQuery's discovered projects kept with some datasets held after Wave 2 memory early-stop cut remaining datasets (under Gate).</summary>
        public HashSet<string> PartialProjects = new(StringComparer.Ordinal);
        /// <summary>Per-project dataset-listing skips (errors or dataset-list truncation) kept independently of the 256-entry displayed SkipList (under Gate).</summary>
        public Dictionary<string, ObjectIndexSkip> ProjectListingSkips = new(StringComparer.Ordinal);
        /// <summary>Per-dataset read skips (object-listing, detail, or budget failures) kept independently of the 256-entry displayed SkipList (under Gate).</summary>
        public Dictionary<(string Project, string Dataset), ObjectIndexSkip> DatasetSkips = [];
        /// <summary>Projects currently being discovered or listed by an active build, so mid-build DDL marks land before discovery commits (under Gate).</summary>
        public HashSet<string> InFlightProjects = new(StringComparer.Ordinal);
        /// <summary>BigQuery's last full build's bulk path, when it ran.</summary>
        public BigQueryBulkStatus? Bulk;
        /// <summary>BigQuery datasets DDL changed since their last read, by project and dataset (under Gate): the next build re-reads them whole.</summary>
        public readonly Dictionary<(string Project, string Dataset), long> Stale = [];
        /// <summary>Store-level mark sequence for entries in <see cref="Stale"/> that came solely from an asynchronous
        /// <see cref="OnUnitMarked"/> notice (absent for local marks, cleared on removal). Lets an in-flight read whose
        /// <c>storeSeen</c> is already past the remote mark recognize that it covers the mark.</summary>
        public readonly Dictionary<(string Project, string Dataset), long> RemoteStaleSeq = [];
        /// <summary>Numbers each stale mark (under Gate), so a build clears only the marks it saw before it read the dataset.</summary>
        public long StaleMarks;
        /// <summary>BigQuery projects whose DDL could have touched any dataset (a script whose statements could not all be read, DDL
        /// with no target and no default dataset), by project (under Gate): the next stale-only build lists the project again and
        /// marks each dataset for re-listing (D13); refuses no saves, loads or Apply.</summary>
        public readonly Dictionary<string, long> StaleProjects = new(StringComparer.Ordinal);
        /// <summary>BigQuery datasets marked for re-listing (D13: spread from a whole-project mark, a hydrated re-created table,
        /// or a 3-try fallback), by project and dataset (under Gate): listed again without forcing whole reads, cleared once the
        /// dataset's own listing finishes.</summary>
        public readonly Dictionary<(string Project, string Dataset), long> Relist = [];
        /// <summary>BigQuery reads loaded from the saved index that no listing has checked yet, by key, with the file each came
        /// from (under Gate): the status says how old they are while the build that checks them runs.</summary>
        /// The read is held weakly: one replaced or dropped (its charge given back) is not kept alive here.
        public readonly Dictionary<string, (WeakReference<DatabaseIndex> Read, SavedUnit Unit, long Ticks)> Saved = new(StringComparer.Ordinal);
        /// <summary><see cref="Saved"/>'s entries by when each was read (UTC ticks), oldest first (under Gate).</summary>
        public readonly SortedSet<(long Ticks, string Key)> SavedOrder = [];
        /// <summary>Whether a full build has loaded the connection's saved index (once, when the store reads; under Gate).</summary>
        public bool SavedLoaded;
        /// <summary>When the oldest of <see cref="Saved"/> was read, and as the status's text (read by the progress without Gate).</summary>
        public DateTime? SavedAt;
        public volatile string? SavedAtText;
        /// <summary>Room (bytes) a cut or TOO_LARGE unit needed when it last failed for memory, by unit key (under Gate).
        /// Cleared when the unit is read cleanly; DueOnUseLocked gates due marks until free room grows past it.</summary>
        public readonly Dictionary<string, long> RecordedNeed = new(StringComparer.Ordinal);
        /// <summary>The newest stale mark not yet spent, or null: index status carries it so the renderer asks a stale-only
        /// build once per new mark (never again for a mark a failed read left).</summary>
        public long? StaleMark => Stale.Count + StaleProjects.Count + Relist.Count + SqlStale.Count + Due.Count == 0 ? null
            : Math.Max(Math.Max(Math.Max(Stale.Count == 0 ? 0 : Stale.Values.Max(), StaleProjects.Count == 0 ? 0 : StaleProjects.Values.Max()),
                Relist.Count == 0 ? 0 : Relist.Values.Max()),
                Math.Max(SqlStale.Count == 0 ? 0 : SqlStale.Values.Max(), Due.Count == 0 ? 0 : Due.Values.Max()));
    }

    private readonly IndexAdmissionQueue admission;
    private readonly IndexLedger ledger;
    private readonly IndexNamesCapTracker namesCap;
    private readonly IndexBuildCoordinator coordinator;
    private readonly ColdSearchManager coldSearches;

    /// <summary>Live cold search coordinator (for tests and memory reporting).</summary>
    internal ColdSearchManager ColdSearches => coldSearches;
    /// <summary>Test/bench seam: bypasses the UTF-8 pre-filter so equivalence checks compare pre-filtered vs full scans.</summary>
    internal bool BypassColdPreFilterForTests { get; set; }

    public ObjectSearchService(IObjectSearchHost host, ObjectIndexLimits? limits = null)
    {
        this.host = host;
        coldSearches = new(MarkChangedDatabase);
        Limits = limits ?? new ObjectIndexLimits();
        budget = new IndexBudget(Limits.MemoryBytes);
        admission = new IndexAdmissionQueue(budget);
        pool = new StringPool(budget);
        resources = new ResourceCatalog(pool, () => Limits.NamesReserveBytes, admission,
            retainReleased: () => !Store.Saves, retainFor: ResourceCatalog.DefaultRetainAfterRelease, clock: () => UtcNow());
        ledger = new IndexLedger();
        namesCap = new IndexNamesCapTracker(pool, Limits, () => resources.ForcedBytes, getStubsBytes: () => ledger.Count * IndexStub.Bytes);
        total = new SemaphoreSlim(Limits.Total);
        running = new RequestRegistry(64, "object index");
        coordinator = new IndexBuildCoordinator(budget, Limits, () => Store.QueuedWriteBytes, () => resources.ForcedBytes,
            getStubsBytes: () => ledger.Count * IndexStub.Bytes, admission: admission, getEvictableBytes: EvictableLedgerBytes);
        coordinator.FlushPendingPass2 = FlushPendingPass2Async;
        Store.Opened = SaveHeld;
        Store.Cleared = OnStoreCleared;
        Store.DiskCopyGone = OnDiskCopyGone;
        Store.UnitMarked = OnUnitMarked;
        Store.UnitSaved = OnUnitSaved;
        Store.RefusedOrPushed = EnsureReofferTimer;
        Store.Budget = budget;
        Store.NamesCap = namesCap;
        Store.WriteQueueChanged = coordinator.NotifyWriteQueueChanged;
        resources.Dropped = Store.ReleasedResource;
        InitializeApplyCoordinator();
        EvictionEnabled = true;
    }

    private readonly object reofferTimerGate = new();
    private Timer? reofferTimer;
    private int disposedService;

    private State GetOrAddState(string connectionId) =>
        states.GetOrAdd(connectionId, id => new State(id, pool, resources, ledger, namesCap) { Connection = id });

    /// <summary>Single service-wide admission queue (interactive ahead of background, release-to-head).</summary>
    internal IndexAdmissionQueue AdmissionQueue => admission;
    /// <summary>Independent-lock recency ledger with shared Interlocked stamps across connections.</summary>
    internal IndexLedger Ledger => ledger;
    /// <summary>Names-cap overage tracker (records overage in Put without enforcing/evicting inside Put).</summary>
    internal IndexNamesCapTracker NamesCap => namesCap;
    /// <summary>Coordinates build allowance, reader sharing/outgrowing, the single read-alone slot, and write-queue cap (D4).</summary>
    internal IndexBuildCoordinator BuildCoordinator => coordinator;
    /// <summary>Wait timeout for up-front lookup-array reservations before falling back to non-blocking TryTake / scan.
    /// Defaults to immediate (0) while no tier evictor is active in T-3a-1, or 300 ms once eviction is wired.</summary>
    internal TimeSpan? LookupReserveTimeout { get; set; }
    /// <summary>Raised (outside every gate) for every connection with an index after a Clear, key reset, mode change, or turning
    /// saving off finishes (D6): wired to <c>explorer.index.changed</c> (<c>invalidated</c>).</summary>
    internal Action<string>? IndexInvalidated { get; set; }
    /// <summary>Raised (outside every gate) when a BigQuery DDL mark notice lands on a dataset held by a connection:
    /// <c>(connectionId, project, dataset, mark)</c>. T-3b wires this to drop pending details fetched at or below <c>mark</c>.</summary>
    internal Action<string, string, string, long>? CopyMarked { get; set; }
    /// <summary>Raised (outside every gate) when a held copy's disk copy becomes gone (pushed out by the sweep, damaged block or
    /// damaged file): <c>(connectionId, unit, cause)</c>.</summary>
    internal Action<string, DatabaseIndex, IndexLeftOutCause>? CopyDiskGone { get; set; }

    /// <summary>Whether the current thread holds <paramref name="connectionId"/>'s <c>State.Gate</c> (checks assert notices never run under a gate).</summary>
    internal bool HoldsStateGate(string connectionId) =>
        states.TryGetValue(connectionId, out var state) && Monitor.IsEntered(state.Gate);

    /// <summary>Queues a save of every fully hot unit held by each connection's index (Listing outside "fully hot"; slimmed/stub
    /// copies and marked/stale datasets are skipped): called when the store starts saving or replaces a damaged file, and after
    /// Clear/key reset/mode change when saving is on. With saving off nothing is announced.</summary>
    private void SaveHeld()
    {
        if (!Store.Saves) return;
        foreach (var state in states.Values)
            lock (state.Gate)
                state.Index.Announce(read => read.FullyHot && !Store.IsCopyMarked(read)
                    && (read.Dataset is not { } dataset || !state.Stale.ContainsKey((read.Database, dataset))));
    }

    /// <summary>Clear, key reset, mode change, or saving turned off (D6): after the store has ended its epoch and replaced (or
    /// deleted) its file, drops from memory every unit that had a cold part or was past the names cap, announces remaining fully
    /// hot units once when saving is on, and raises <see cref="IndexInvalidated"/> for every connection that had an index.</summary>
    private void OnStoreCleared()
    {
        coldSearches.CloseAll();
        ClearPendingDetailsOnStoreClear();
        var invalidated = new List<string>();
        var droppedAny = false;
        foreach (var (connectionId, state) in states)
        {
            var hadIndex = false;
            lock (state.Gate)
            {
                if (!state.Index.Disposed)
                {
                    hadIndex = state.Built || state.Building || state.Index.Held.Count > 0 || state.Index.Resource is not null;
                    var dropped = state.Index.DropCold();
                    // Every remaining hot unit has no copy in the new/deleted file yet: reset DiskCopy before SaveHeld
                    // so concurrent eviction cannot slim a unit before its re-announce commits, or evict it when saving is off.
                    foreach (var remaining in state.Index.Held) remaining.ResetDiskCopy();
                    if (dropped.Count > 0)
                    {
                        droppedAny = true;
                        var touchedSaved = false;
                        foreach (var key in dropped)
                            if (state.Saved.Remove(key, out var entry))
                            {
                                state.SavedOrder.Remove((entry.Ticks, key));
                                touchedSaved = true;
                            }
                        if (touchedSaved) SavedAtLocked(state);
                    }
                }
            }
            if (hadIndex) invalidated.Add(connectionId);
        }
        if (droppedAny) Changed();
        if (Store.Saves) SaveHeld();
        foreach (var connectionId in invalidated)
        {
            IndexChanges?.Invalidated(connectionId);
            IndexInvalidated?.Invoke(connectionId);
        }
    }

    /// <summary>Off-gate notice from <see cref="IndexStore"/>: every held copy matching <paramref name="notice"/>'s scope and unit
    /// (at or below <see cref="IndexDiskGoneNotice.MaxGeneration"/>) is marked <see cref="IndexDiskCopy.Gone"/> with its cause.</summary>
    private void OnDiskCopyGone(IndexDiskGoneNotice notice)
    {
        List<(string ConnectionId, DatabaseIndex Unit)>? told = null;
        var key = notice.Kind == IndexUnitKind.Dataset && notice.Dataset is not null ? notice.Database + "\u0001" + notice.Dataset : notice.Database;
        foreach (var (connectionId, state) in states)
        {
            if (state.Index.Sink?.Scope is not { } scope || scope.SeedHex != notice.Scope.SeedHex) continue;
            var unit = notice.Kind switch
            {
                IndexUnitKind.Server => state.Index.Server,
                IndexUnitKind.Agent => state.Index.Agent,
                IndexUnitKind.Ssis => state.Index.Ssis,
                _ => state.Index.Get(key)
            };
            if (unit is null || unit.DiskCopy != IndexDiskCopy.Saved) continue;
            if (notice.MaxGeneration >= 0 && unit.Generation > notice.MaxGeneration) continue;
            unit.MarkDiskGone(notice.Cause);
            if (!unit.FullyHot) unit.Stub.Raise(notice.Cause);
            (told ??= []).Add((connectionId, unit));
        }
        if (told is null || CopyDiskGone is not { } hook) return;
        foreach (var (connectionId, unit) in told) hook(connectionId, unit, notice.Cause);
    }

    /// <summary>Off-gate notice from <see cref="IndexStore"/>: when an announced or re-offered save commits (or an announce finds
    /// a live generation already on disk), updates any other connection's hot copy of the same unit so secondary copies across
    /// connections do not stay permanently pinned at <see cref="IndexDiskCopy.None"/> (after Clear/reset/reopen) or stuck at
    /// <see cref="IndexDiskCopy.Gone"/> (after re-offer). Copies with identical non-empty Sync and commit-time counts/flags take
    /// the committed generation/version; otherwise they mark <see cref="IndexDiskCopy.Saved"/> with generation 0 so any later
    /// part load cleanly adopts the committed generation whole.</summary>
    private void OnUnitSaved(IndexUnitSavedNotice notice)
    {
        if (!Store.Saves || Store.CurrentEpoch != notice.Epoch) return;
        var key = notice.Kind == IndexUnitKind.Dataset && notice.Dataset is not null ? notice.Database + "\u0001" + notice.Dataset : notice.Database;
        var hasSourceNumber = notice.Kind == IndexUnitKind.Dataset
            ? notice.SourceNumber > 0 && notice.SourceNumber != long.MaxValue
            : notice.SourceNumber > 0;
        foreach (var state in states.Values)
        {
            if (state.Index.Sink?.Scope is not { } scope || scope.SeedHex != notice.Scope.SeedHex) continue;
            lock (state.Gate)
            {
                // Canonical lock order (state.Gate -> IndexStore.gate) prevents racing with OnStoreCleared's ResetDiskCopy.
                if (state.Closed || state.Index.Disposed || !Store.Saves || Store.CurrentEpoch != notice.Epoch) continue;
                var unit = notice.Kind switch
                {
                    IndexUnitKind.Server => state.Index.Server,
                    IndexUnitKind.Agent => state.Index.Agent,
                    IndexUnitKind.Ssis => state.Index.Ssis,
                    _ => state.Index.Get(key)
                };
                if (unit is null || ReferenceEquals(unit, notice.Source) || unit.DiskCopy == IndexDiskCopy.Saved || !unit.FullyHot) continue;
                if (unit.HydratedOnly || unit.PendingPass2 || Store.IsSaveLost(unit) || Store.IsCopyMarked(unit) || Store.IsSaveQueued(unit)) continue;
                if (unit.DiskCopy == IndexDiskCopy.Gone && unit.GoneCause != IndexLeftOutCause.Damage && unit.GoneCause != IndexLeftOutCause.DiskSpace) continue;
                // Never mark a numbered copy Saved(0) from an unnumbered (0/unset) or older notice.
                var unitNumber = notice.Kind == IndexUnitKind.Dataset ? unit.StaleSeen : unit.Number;
                var hasUnitNumber = notice.Kind == IndexUnitKind.Dataset
                    ? unitNumber > 0 && unitNumber != long.MaxValue
                    : unitNumber > 0;
                if (hasUnitNumber && (!hasSourceNumber || unitNumber > notice.SourceNumber)) continue;
                var (unitTable, stubOnly) = unit.SnapshotTable();
                if (stubOnly) continue;
                var sameContent = notice.Generation > 0 && notice.Sync.Length > 0
                    && unitTable.NamesCount == notice.NamesCount && unitTable.Count == notice.Count
                    && unit.Modules == notice.Modules && unit.Cut == notice.Cut
                    && unit.Detailed == notice.Detailed && unit.ChildrenLeftOut == notice.ChildrenLeftOut
                    && unit.DefinitionsLeftOut == notice.DefinitionsLeftOut
                    && unit.Sync.Span.SequenceEqual(notice.Sync);
                unit.MarkStored(sameContent ? notice.Generation : 0);
                if (notice.StoredBytes > 0) unit.LastBytes = notice.StoredBytes;
                if (sameContent)
                {
                    unit.Version = notice.Version;
                    Store.SetCopyKeyGen(unit, notice.KeyGen);
                }
            }
        }
    }

    /// <summary>Off-gate notice from <see cref="IndexStore"/>: delivered after both the caller's <c>State.Gate</c> and the store's
    /// gate are released when a BigQuery DDL mark lands. Marks every held copy of the dataset (or project) on every connection of
    /// the scope so it is never re-offered or saved again without a new read, marks its disk copy gone (its row is now a hint row),
    /// records it stale for the connection's next check, and invokes <see cref="CopyMarked"/> outside every gate.</summary>
    private void OnUnitMarked(IndexMarkNotice notice)
    {
        if (notice.Dataset is { } markedDataset)
            OnUnitMarkedPending(notice.Scope, notice.Project, markedDataset, notice.Mark);
        List<(string ConnectionId, string Project, string Dataset, long Mark)>? told = null;
        var key = notice.Dataset is not null ? notice.Project + "\u0001" + notice.Dataset : null;
        foreach (var (connectionId, state) in states)
        {
            if (state.Index.Sink?.Scope is not { } scope || scope.SeedHex != notice.Scope.SeedHex) continue;
            lock (state.Gate)
            {
                if (state.Index.Disposed) continue;
                IEnumerable<DatabaseIndex> matches = key is not null
                    ? (state.Index.Get(key) is { } single ? [single] : [])
                    : state.Index.Databases.Where(r => r.Dataset is not null && r.Database == notice.Project);
                var projectMarked = notice.Dataset is null && state.StaleProjects.ContainsKey(notice.Project);
                foreach (var read in matches)
                {
                    if (read.Dataset is not { } dataset) continue;
                    // A read begun strictly after the mark is already newer than the DDL.
                    if (read.StaleSeen != long.MaxValue && read.StaleSeen > notice.Mark) continue;
                    Store.MarkCopyMarked(read);
                    read.SaveWhenHeld = false;
                    // With saving off (Disabled, NoKeyStore, Unavailable) and store not terminal, a part is never dropped.
                    if (Store.Saves || Store.Db.Terminal)
                    {
                        read.MarkDiskGone(IndexLeftOutCause.None);
                        // Drop cold/lower parts of a marked copy (Copies follow marks).
                        if (EvictionEnabled)
                        {
                            state.Index.Evict(read, IndexLedgerTier.Children);
                            state.Index.Evict(read, IndexLedgerTier.Definitions);
                            state.Index.Evict(read, IndexLedgerTier.Listing);
                        }
                    }
                    if (!projectMarked)
                    {
                        var pair = (read.Database, dataset);
                        if (!state.Stale.ContainsKey(pair))
                        {
                            state.Stale[pair] = ++state.StaleMarks;
                            state.RemoteStaleSeq[pair] = notice.Mark;
                            state.Relist.Remove(pair);
                            state.Due.Remove(read.Key);
                        }
                        else if (state.RemoteStaleSeq.TryGetValue(pair, out var prevRemote) && notice.Mark > prevRemote)
                        {
                            state.Stale[pair] = ++state.StaleMarks;
                            state.RemoteStaleSeq[pair] = notice.Mark;
                            state.Relist.Remove(pair);
                            state.Due.Remove(read.Key);
                        }
                    }
                    (told ??= []).Add((connectionId, read.Database, dataset, notice.Mark));
                }
            }
        }
        if (told is null || CopyMarked is not { } hook) return;
        foreach (var (connectionId, project, dataset, mark) in told) hook(connectionId, project, dataset, mark);
    }

    /// <summary>Removes a BigQuery dataset's stale mark and any tracked remote mark sequence (under <c>state.Gate</c>).</summary>
    private static void RemoveStaleLocked(State state, (string Project, string Dataset) key)
    {
        state.Stale.Remove(key);
        state.RemoteStaleSeq.Remove(key);
    }

    /// <summary>Whether a BigQuery dataset received a stale mark not covered by a read that began at (<paramref name="seen"/>,
    /// <paramref name="storeSeen"/>) (under <c>state.Gate</c>). An asynchronous <see cref="OnUnitMarked"/> notice from a store
    /// mark strictly older than <paramref name="storeSeen"/> is already covered by this read.</summary>
    private static bool MarkedAfterReadLocked(State state, string project, string dataset, long seen, long storeSeen)
    {
        var key = (project, dataset);
        if (!state.Stale.TryGetValue(key, out var mark) || mark == seen) return false;
        if (storeSeen != long.MaxValue && state.RemoteStaleSeq.TryGetValue(key, out var remoteMark) && remoteMark < storeSeen)
            return false;
        return true;
    }

    private void EnsureReofferTimer()
    {
        if (Volatile.Read(ref disposedService) != 0) return;
        lock (reofferTimerGate)
        {
            if (reofferTimer is not null || Volatile.Read(ref disposedService) != 0) return;
            var every = Store.ReofferEvery;
            if (every <= TimeSpan.Zero) every = TimeSpan.FromMinutes(10);
            reofferTimer = new Timer(_ => _ = Task.Run(() => ReofferRefused()), null, every, every);
        }
    }

    /// <summary>Scans held fully hot copies whose disk copy is gone and offers eligible units back to the store via
    /// <see cref="IndexStore.TryReoffer"/> (at most once every 10 minutes per unit, once page-aware admission predicts room
    /// without pushing out any held unit). Runs outside every gate; returns how many units were re-offered.</summary>
    internal int ReofferRefused()
    {
        if (Volatile.Read(ref disposedService) != 0 || !Store.Saves) return 0;
        var groups = new Dictionary<(string ScopeHex, IndexUnitKind Kind, string Database, string? Dataset), (IndexStoreScope Scope, List<DatabaseIndex> Copies)>();
        void Collect(IndexStoreScope scope, IndexUnitKind kind, DatabaseIndex? read)
        {
            if (read is null || read.DiskCopy != IndexDiskCopy.Gone || !read.FullyHot || read.PendingPass2 || read.HydratedOnly || read.FailedPart) return;
            var groupKey = (scope.SeedHex, kind, read.Database, read.Dataset);
            if (!groups.TryGetValue(groupKey, out var entry)) groups[groupKey] = entry = (scope, new List<DatabaseIndex>(1));
            entry.Copies.Add(read);
        }
        foreach (var state in states.Values)
        {
            if (state.Index.Disposed || state.Index.Sink?.Scope is not { } scope) continue;
            foreach (var read in state.Index.Databases)
                Collect(scope, read.Dataset is not null ? IndexUnitKind.Dataset : IndexUnitKind.Database, read);
            Collect(scope, IndexUnitKind.Server, state.Index.Server);
            Collect(scope, IndexUnitKind.Agent, state.Index.Agent);
            Collect(scope, IndexUnitKind.Ssis, state.Index.Ssis);
        }
        var offered = 0;
        var extraInFlight = 0L;
        foreach (var ((_, kind, database, dataset), (scope, copies)) in groups)
        {
            if (Store.TryReoffer(scope, kind, database, dataset, copies, extraInFlight, out var reserved))
            {
                offered++;
                extraInFlight += reserved;
            }
        }
        return offered;
    }

    /// <summary>The saved index: every connection's reads are queued here as they are held (<see cref="ConnectionIndex.Sink"/>).</summary>
    internal IndexStore Store { get; } = new();

    /// <summary>Whose saved index a SQL Server connection's units are: the server as it names itself and the account that signed
    /// in. Where the server's own objects are read in the connection's database rather than master (a contained database user,
    /// Azure SQL Database), what a connection sees depends on that database, so it is part of whose index it is.</summary>
    internal IndexStoreScope? ScopeOf(string connectionId, ServerProfile profile)
    {
        var own = !profile.ServerScopeInMaster;
        return IndexStoreScope.SqlServer(profile.ServerName, profile.PrincipalId, own, own ? host.HomeDatabase(connectionId) : null);
    }

    public ObjectIndexLimits Limits { get; }
    /// <summary>A check's hook: called when a BigQuery build's names pass has held a dataset's read (or left it as it was, or
    /// given it up for the listing's error).</summary>
    internal Action<string, string>? NamesHeld { get; set; }
    /// <summary>A check's hook: called when a BigQuery build's names pass stops reading new discovered datasets for memory.</summary>
    internal Action? NamesStopped { get; set; }

    /// <summary>explorer.index's memoryLimitMiB, checked: the limit every connection's index shares from this build on, with the
    /// names' reserve (and so BigQuery's floors) in proportion. Nothing held is dropped: a rebuild charges its predecessor's
    /// share first, so an index over a lowered limit keeps what it has until its connection closes.</summary>
    internal void SetMemoryLimit(int? mib)
    {
        if (CheckMemoryLimit(mib) is not { } checkedMiB) return;
        var bytes = checkedMiB * 1024L * 1024;
        var reserve = bytes / ObjectIndexLimits.NamesReserveShare;
        var raised = false;
        lock (limitGate)
        {
            if (Limits.MemoryBytes == bytes && budget.Limit == bytes) return;
            // Reads running on other connections take no lock: the reserve (and the floors that follow from it) is never larger
            // than the limit in force allows, so a read between the two writes is refused nothing it would have been given
            // (it may for that instant be given what the smaller reserve allows under the larger limit).
            if (bytes < budget.Limit) Limits.NamesReserveBytes = reserve;
            raised = budget.SetLimitWithoutNotify(bytes);
            Limits.MemoryBytes = bytes;
            Limits.NamesReserveBytes = reserve;
        }
        // Notify outside limitGate so limitGate stays a pure leaf lock and waiters see updated Limits.MemoryBytes/NamesReserveBytes.
        if (raised) admission.NotifyLimitChanged();
        namesCap.Recalculate();
        coordinator.NotifyWriteQueueChanged();
        // Lowering the limit evicts down to it at once (What the limit covers), outside every gate.
        if (!raised) EvictDownToLimit();
    }

    private readonly object limitGate = new();

    /// <summary>Refuses a memory limit outside its bounds; a build checks it before it does anything else.</summary>
    internal static int? CheckMemoryLimit(int? mib) =>
        mib is < ObjectIndexLimits.MinMemoryMiB or > ObjectIndexLimits.MaxMemoryMiB ? throw Invalid("memoryLimitMiB.") : mib;
    /// <summary>The memory every connection's index holds (the checks read it).</summary>
    public long MemoryUsed => budget.Used;
    /// <summary>The shared resource sets and their distinct definitions (the checks read it).</summary>
    internal ResourceCatalog Resources => resources;
    /// <summary>The budget every connection's index shares (the checks charge it).</summary>
    internal IndexBudget Budget => budget;
    /// <summary>The names and definitions every connection shares (the checks read it).</summary>
    internal StringPool Pool => pool;
    /// <summary>The last finished build's and search's time, and a count of both that tells the memory report something changed
    /// that the budget's figure does not show.</summary>
    private long lastBuildMs = -1, lastSearchMs = -1, finished, builds, forgets;
    private int detailWalks;
    /// <summary>The set a memory detail walk dedupes texts in, kept between walks (empty in between).</summary>
    private readonly HashSet<object> walkSeen = new(ReferenceEqualityComparer.Instance);
    public long Finished => Interlocked.Read(ref finished);
    /// <summary>Ended builds, finished, stopped or failed, and lookup arrays built (<see cref="Changed"/>): a search changes nothing the
    /// index holds, so the memory report walks again only after one of these (or the budget moves).</summary>
    public long Builds => Interlocked.Read(ref builds);
    /// <summary>Indexes dropped for a disconnect: the memory report walks again at once after one.</summary>
    public long Forgets => Interlocked.Read(ref forgets);
    /// <summary>The slots the walk's set keeps between walks (the checks read it).</summary>
    internal int WalkSetCapacity { get { lock (walkSeen) return walkSeen.EnsureCapacity(0); } }
    /// <summary>How many times the memory detail walked the index (the checks read it).</summary>
    internal int DetailWalks => Volatile.Read(ref detailWalks);

    /// <summary>The last finished build's and search's times, absent before the first.</summary>
    internal (long? Build, long? Search) Times()
    {
        var build = Interlocked.Read(ref lastBuildMs);
        var search = Interlocked.Read(ref lastSearchMs);
        return (build < 0 ? null : build, search < 0 ? null : search);
    }

    private long ActiveScratchBytes => (long)coldSearches.Pool.ActiveSlots * ColdSearchPool.SlotScratchBytes + coordinator.ReadAloneReservedScratch;
    private long PendingWriteBytes => Store.QueuedWriteBytes + coordinator.PendingPass2Bytes;

    /// <summary>O(1) snapshot of the four live non-walked memory counters so <c>SqlService.ReportIndexMemory</c> can detect
    /// transitions without waiting on budget use, and force a re-walk whenever <c>LeasedEvictedBytes</c> moves.</summary>
    internal (long Leased, long Scratch, long Pending, long Sqlite) LiveMemoryCounters() =>
        (budget.LeasedEvictedBytes, ActiveScratchBytes, PendingWriteBytes, Store.NativeMemoryBytes);

    /// <summary>What every connection's index holds (<see cref="IndexMemoryReport"/>), for the Memory panel's Nerd metrics: read
    /// only when an explorer.index.memory event goes out, against the <paramref name="used"/> that event carries.</summary>
    internal IndexMemoryDetail MemoryDetail(long? used = null)
    {
        Interlocked.Increment(ref detailWalks);
        var (build, search) = Times();
        lock (walkSeen)
        {
            var detail = IndexMemoryReport.Detail(budget, pool, [.. states.Values.Select(state => state.Index)], resources.Held, build, search, used, walkSeen,
                ActiveScratchBytes, PendingWriteBytes, Store.NativeMemoryBytes);
            // The set's arrays, which no budget charges, are kept only while builds walk every few seconds; with none running,
            // walks are rare (a disconnect, a build's end), so it is given back.
            if (!states.Values.Any(state => Volatile.Read(ref state.Building))) walkSeen.TrimExcess();
            return detail;
        }
    }

    /// <summary>Refreshes live times and non-walked counters (scratch, pending writes, SQLite native bytes) when the budget use
    /// and <c>LeasedEvictedBytes</c> have not changed since the last walk, returning <paramref name="walked"/> unchanged when nothing moved.</summary>
    internal IndexMemoryDetail RefreshLiveCounters(IndexMemoryDetail walked, long used, long? build, long? search,
        long leased, long scratch, long pending, long sqlite)
    {
        var reading = Math.Max(0, used - walked.RecordBytes - walked.StubBytes - walked.ListingBytes - walked.NameBytes - walked.DefinitionBytes - leased);
        if (walked.LastBuildMs == build && walked.LastSearchMs == search && walked.LeasedEvictedBytes == leased
            && walked.ScratchBytes == scratch && walked.PendingWriteBytes == pending && walked.SqliteNativeBytes == sqlite
            && walked.ReadingBytes == reading)
            return walked;
        return walked with
        {
            LastBuildMs = build, LastSearchMs = search, LeasedEvictedBytes = leased, ScratchBytes = scratch,
            PendingWriteBytes = pending, SqliteNativeBytes = sqlite, ReadingBytes = reading
        };
    }

    /// <summary>A memory detail from an earlier walk brought up to <paramref name="used"/> without walking: the pool's counts and the
    /// times are read afresh, and what the budget gained since the walk shows as reading (a build's reads, not yet walked).</summary>
    internal IndexMemoryDetail Refresh(IndexMemoryDetail walked, long used, long leased, long scratch, long pending, long sqlite)
    {
        var (texts, references, _) = pool.Stats;
        var (build, search) = Times();
        return walked with
        {
            Texts = texts, References = references, LastBuildMs = build, LastSearchMs = search,
            LeasedEvictedBytes = leased, ScratchBytes = scratch, PendingWriteBytes = pending, SqliteNativeBytes = sqlite,
            ReadingBytes = Math.Max(0, used - walked.RecordBytes - walked.StubBytes - walked.ListingBytes - walked.NameBytes - walked.DefinitionBytes - leased),
        };
    }

    /// <summary>Records a finished build's (<paramref name="build"/>) or search's time, which the next memory report carries.</summary>
    internal void Finish(bool build, long ms)
    {
        Interlocked.Exchange(ref build ? ref lastBuildMs : ref lastSearchMs, ms);
        if (build) Ended();
        else Interlocked.Increment(ref finished);
    }

    /// <summary>Records that what the index holds changed beside the budget's figure (lookup arrays built for the editor): the memory
    /// report walks again, so they show with the records rather than as reading.</summary>
    internal void Changed()
    {
        Interlocked.Increment(ref builds);
        Interlocked.Increment(ref finished);
    }

    /// <summary>Records that a build ended: a stopped or failed one keeps no time, but what its reads left is walked again, so no
    /// read shows as still running.</summary>
    internal void Ended()
    {
        // Builds before finished: a report that sees the finish sees the build.
        Interlocked.Increment(ref builds);
        Interlocked.Increment(ref finished);
    }

    public async Task<ObjectIndexResult> IndexAsync(ObjectIndexArgs args, CancellationToken token, Action<object>? progress = null)
    {
        var watch = Stopwatch.StartNew();
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        CheckMemoryLimit(args.MemoryLimitMiB);
        var profile = host.Profile(args.ConnectionId);
        var explorer = profile.Explorer(ExplorerCatalog.Current);
        var perDatabase = explorer.Cloud;
        var render = IndexRender(profile);
        if (args.Database is { } checkDatabase && (!ExplorerRefs.Ident(checkDatabase) || args.Stale != true)) throw Invalid("database.");
        if (args.CheckAll is not null && (args.CheckAll != true || args.Stale != true || args.Database is not null)) throw Invalid("checkAll.");
        SetMemoryLimit(args.MemoryLimitMiB);
        var state = GetOrAddState(args.ConnectionId);
        state.Index.Sink ??= Store.Sink(ScopeOf(args.ConnectionId, profile));
        state.Connection = args.ConnectionId;
        state.InMaster = profile.ServerScopeInMaster;
        if (args.Stale == true) return await CheckSqlAsync(args, state, profile, token, progress);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(args.RequestId, args.ConnectionId, source);
        // A full build (on connect, Rebuild Search Index) reads on sessions that sign in again, so it sees the login's Windows or
        // Entra groups, and on Azure SQL Database its roles, as they are now. After the registry took it: a refused build clears nothing.
        host.ClearSearchPools(args.ConnectionId, null);
        var definitions = args.Definitions ?? true;
        var finishedBuild = false;
        long seen;
        lock (state.Gate)
        {
            // A newer build supersedes a running one (or a check), which answers CANCELLED and keeps what it read.
            try { state.Build?.Cancel(); } catch (ObjectDisposedException) { }
            state.Build = source;
            // Its clear above stands for a permissions change its reads find: they read on sessions opened since.
            state.PoolClears.Cleared(source, null);
            state.Building = true;
            state.Checking = false;
            state.ListedDone = false;
            state.ResourceDone = false;
            // The marks this build spends: those made before it began (DDL that lands while it reads stays marked).
            seen = state.StaleMarks;
            state.Definitions = definitions;
            state.Indexed = 0;
            state.Skipped = new(MaxSkipped);
            state.Ledger.Start();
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
            lock (state.Gate)
            {
                state.Databases = names.Count;
                state.Ledger.List(names);
                foreach (var ex in excluded)
                {
                    var skip = ExcludedSkip(ex);
                    state.Skipped.Add(skipOrder[ex.Name], skip);
                    state.Ledger.Done(ex.Name, skip);
                }
                if (ReferenceEquals(state.Build, source)) { state.Listed = listed; state.Excluded = excludedMap; state.ListedDone = true; PruneLocked(state); }
                foreach (var gone in state.SqlStale.Keys.Concat(state.Due.Keys).Where(key => key.Length > 0 && !listed.Contains(key)).ToList())
                {
                    state.SqlStale.Remove(gone);
                    state.Due.Remove(gone);
                }
                PulseLocked(state);
            }
            state.Index.Keep(listed);
            // Spends a unit's marks made before the build began, once it has read the unit.
            void Spend(string key, bool read)
            {
                lock (state.Gate)
                {
                    if (!ReferenceEquals(state.Build, source)) return;
                    if (state.SqlStale.TryGetValue(key, out var mark) && mark <= seen) state.SqlStale.Remove(key);
                    if (state.Due.TryGetValue(key, out var due) && due <= seen) state.Due.Remove(key);
                    if (read) CheckedLocked(state, key);
                    else state.Tried[key] = UtcNow().Ticks;
                }
            }
            if (SqlListDatabasesForChecks is null)
            {
                var serverRead = await ReadServerAsync(args.ConnectionId, state, !explorer.Cloud, definitions, source.Token);
                if (serverRead is { } serverSkip)
                    lock (state.Gate) state.Skipped.Add(SkipList.Server, serverSkip);
                Spend(ServerScope, serverRead is null);
                if (explorer.Agent is { } platform && await ReadAgentAsync(args.ConnectionId, state, Varia.Backend.Agent.AgentCatalog.Current.Offers("alerts", platform), Varia.Backend.Agent.AgentCatalog.Current.Offers("proxies", platform), definitions, source.Token) is { } agentSkip)
                    lock (state.Gate) state.Skipped.Add(SkipList.Agent, agentSkip);
                if (SsisDatabase(explorer, names) is { } ssisDb)
                {
                    if (await ReadSsisAsync(args.ConnectionId, state, ssisDb, definitions, perDatabase, source.Token) is { } ssisSkip)
                        lock (state.Gate) if (ReferenceEquals(state.Build, source)) state.Skipped.Add(SkipList.Ssis, ssisSkip);
                }
                else if (ReferenceEquals(state.Build, source)) state.Index.ClearSsis();
                var resourceSkip = await ReadResourceAsync(args.ConnectionId, profile, state, definitions, source.Token);
                lock (state.Gate)
                {
                    if (resourceSkip is not null) state.Skipped.Add(SkipList.Resource, resourceSkip);
                    if (ReferenceEquals(state.Build, source)) state.ResourceDone = true;
                    PulseLocked(state);
                }
            }
            else
            {
                lock (state.Gate)
                {
                    if (ReferenceEquals(state.Build, source)) state.ResourceDone = true;
                    PulseLocked(state);
                }
            }
            // Two-step tiered startup plan (docs/search-index.md, Startup): pre-lists saved units once, prioritizes active/tab
            // databases then recency (UsedAt desc) on over-cap scopes, and disposes any unused Names reservations at the end of the build.
            using var startupPlan = await PrepareSqlStartupPlanAsync(args.ConnectionId, state, listed, definitions, source.Token);
            // Order database verification by (active/tab priority, UsedAt desc, original listing index) while preserving original indices for SkipList.
            var priorityDbs = host.PriorityDatabases(args.ConnectionId);
            var priorityOrder = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < priorityDbs.Count; i++) priorityOrder.TryAdd(priorityDbs[i], i);
            var verifyIndices = Enumerable.Range(0, names.Count).ToList();
            if (priorityOrder.Count > 0 || startupPlan is not null)
            {
                verifyIndices.Sort((a, b) =>
                {
                    var ra = priorityOrder.TryGetValue(names[a], out var pa) ? pa : int.MaxValue;
                    var rb = priorityOrder.TryGetValue(names[b], out var pb) ? pb : int.MaxValue;
                    var cmp = ra.CompareTo(rb);
                    if (cmp != 0) return cmp;
                    if (startupPlan is not null)
                    {
                        cmp = startupPlan.UsedAtOf(names[b]).CompareTo(startupPlan.UsedAtOf(names[a]));
                        if (cmp != 0) return cmp;
                    }
                    return a.CompareTo(b);
                });
            }
            var orderedNames = verifyIndices.Select(i => names[i]).ToList();
            await ReadDatabasesAsync(orderedNames, Limits.Total, (name, loop) => ReadAsync(args.ConnectionId, state, name, render, definitions, perDatabase, loop, readAlone: false, startupPlan: startupPlan), (orderedAt, skip) =>
            {
                var at = verifyIndices[orderedAt];
                lock (state.Gate)
                {
                    if (skip is null or { Code: ChildrenLeftOut }) state.Indexed++;
                    if (skip is not null) state.Skipped.Add(skipOrder.GetValueOrDefault(names[at], at), skip);
                    state.Ledger.Done(names[at], skip);
                    PulseLocked(state);
                }
                Spend(names[at], skip is null or { Code: ChildrenLeftOut });
            }, progress is null ? null : done => progress(new { Type = "explorer.index.progress", Done = done, Total = names.Count, Objects = state.Index.Objects }), source.Token,
                readAlone: (name, loop) => ReadAsync(args.ConnectionId, state, name, render, definitions, perDatabase, loop, readAlone: true, startupPlan: startupPlan));
            // Stamp hot reloaded databases in reverse (priority, UsedAt desc) order using canonical database names so active/tab
            // databases (matched case-insensitively) and higher-recency databases hold the newest Names ledger stamps.
            for (var i = orderedNames.Count - 1; i >= 0; i--)
                if (state.Index.Get(orderedNames[i]) is { } orderedUnit && orderedUnit.IsHot(IndexLedgerTier.Names))
                    ledger.Touch(orderedUnit, IndexLedgerTier.Names);
            lock (state.Gate)
            {
                if (ReferenceEquals(state.Build, source)) { state.Building = false; state.Built = true; state.Stopped = false; state.BuiltAt = DateTime.UtcNow; PulseLocked(state); }
            }
            Finish(build: true, watch.ElapsedMilliseconds);
            finishedBuild = true;
            return new(Status(state), watch.ElapsedMilliseconds);
        }
        catch (Exception error) when (error is OperationCanceledException || (error is SqlException && source.IsCancellationRequested))
        {
            // Stopped, not superseded: what it read stays, and the status says the index is partial until a build finishes.
            lock (state.Gate) if (ReferenceEquals(state.Build, source)) state.Stopped = true;
            throw new RequestException("CANCELLED", "The object index build was stopped.");
        }
        catch (SqlException error)
        {
            // The database list itself failed: the index keeps what it had, and the build answers as a value.
            lock (state.Gate)
            {
                state.Skipped = new(MaxSkipped);
                state.Skipped.Add(SkipList.Server, new("", "CATALOG_ERROR", ExplorerErrors.From(error, ErrorPhase.Statement, "Databases", null).Message));
            }
            return new(Status(state), watch.ElapsedMilliseconds);
        }
        finally
        {
            lock (state.Gate)
                if (ReferenceEquals(state.Build, source)) { state.Build = null; state.Building = false; PulseLocked(state); }
            if (!finishedBuild) Ended();
            running.Unregister(args.RequestId, entry);
        }
    }

    /// <summary>explorer.indexStatus: the index as it stands, so a window learns what a stopped build kept (its CANCELLED answer
    /// carries no status). <paramref name="bigQuery"/> for a BigQuery handle, whose connection SqlService has already checked.</summary>
    public ObjectIndexResult IndexStatus(ObjectIndexStatusArgs args, bool bigQuery = false)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!bigQuery) host.Profile(args.ConnectionId);
        return new(states.TryGetValue(args.ConnectionId, out var state) ? Status(state)
            : new("none", 0, 0, 0, 0, 0, [], true, Provider: bigQuery ? Providers.BigQuery : null, Projects: bigQuery ? 0 : null, KeyReset: Store.KeyReset ? true : null, StoreState: StoreStateName()), 0);
    }

    /// <summary>explorer.search; <paramref name="bigQuery"/> for a BigQuery handle, whose search narrows by Project and Dataset (never
    /// Database) and whose connection SqlService has already checked. Only a <c>tab:</c> surface starts a live on-disk cold scan.</summary>
    public ObjectSearchResult Search(ObjectSearchArgs args, CancellationToken token, bool bigQuery = false)
    {
        var query = Validate(args);
        if (bigQuery ? args.Database is not null : args.Project is not null || args.Dataset is not null) throw Invalid(bigQuery ? "database." : "project.");
        token.ThrowIfCancellationRequested();
        if (!bigQuery) host.Profile(args.ConnectionId);
        var isTabSurface = args.Surface is not null && args.Surface.StartsWith("tab:", StringComparison.Ordinal);
        // A new search on the same tab releases any earlier live cold scan on that tab immediately.
        if (isTabSurface) coldSearches.CloseSurface(args.ConnectionId, args.Surface!);
        if (!states.TryGetValue(args.ConnectionId, out var state)) return new([], 0, false, 0, new("none", 0, 0, 0, 0, 0, [], true, Provider: bigQuery ? Providers.BigQuery : null, Projects: bigQuery ? 0 : null));
        var (matcher, problem) = SearchMatcher.Create(query.Text, query.CaseSensitive, query.WholeWord, query.Regex, Limits.MatchTimeout);
        var priorityDbs = !bigQuery ? host.PriorityDatabases(args.ConnectionId) : [];
        if (matcher is null)
        {
            lock (state.Gate) DueOnUseLocked(state, args.Database, args.Project, args.Dataset, null, priorityDbs);
            return new([], 0, false, 0, Status(state), problem);
        }
        try
        {
            var report = new HotSearchReport();
            var placeholderStatus = new ObjectIndexStatus("none", 0, 0, 0, 0, 0, [], true);
            var result = IndexSearch.Run(state.Index, query, matcher, Limits, placeholderStatus, token, ledger, report: report, stampPatchKeys: isTabSurface);
            List<string>? hitDatabases = null;
            if (!bigQuery && args.Database is null && result.Hits.Count > 0)
            {
                var seenDbs = new HashSet<string>(StringComparer.Ordinal);
                foreach (var hit in result.Hits)
                    if (hit.Object.Database is { Length: > 0 } db && seenDbs.Add(db))
                        (hitDatabases ??= []).Add(db);
            }
            // A unit the search reads that was checked longer ago than its threshold is due: the status names a new mark, and the
            // renderer asks one check for it, while this search answers from what is held. Hit and active databases rank first.
            lock (state.Gate)
            {
                if (!bigQuery && args.Database is null) state.LastHitDatabases = hitDatabases ?? [];
                DueOnUseLocked(state, args.Database, args.Project, args.Dataset, hitDatabases, priorityDbs);
            }
            var status = Status(state);
            result = result with { Index = status };
            ObjectSearchColdState? cold = null;
            if (isTabSurface && state.Index.Sink is { } sink && Store.Saves)
            {
                cold = coldSearches.Start(args.ConnectionId, args.Surface!, args.RequestId, query, matcher, report, Store, sink.Scope, Limits, BypassColdPreFilterForTests);
            }
            if (cold is not null)
                result = result with { Cold = cold, OnDisk = null };
            Finish(build: false, result.ElapsedMs);
            return result;
        }
        catch (System.Text.RegularExpressions.RegexMatchTimeoutException)
        {
            lock (state.Gate) DueOnUseLocked(state, args.Database, args.Project, args.Dataset, null, priorityDbs);
            return new([], 0, true, 0, Status(state), "The regular expression took too long on one definition.", TimedOut: true);
        }
    }

    /// <summary>explorer.search.more: fetches the next bounded batch of on-disk hits and patches for a live Search Objects cold scan.</summary>
    public async Task<ObjectSearchMoreResult> SearchMoreAsync(ObjectSearchMoreArgs args, CancellationToken token, bool bigQuery = false)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.SearchId, out _)) throw Invalid("searchId.");
        token.ThrowIfCancellationRequested();
        if (!bigQuery) host.Profile(args.ConnectionId);
        return await coldSearches.MoreAsync(args.ConnectionId, args.SearchId, token).ConfigureAwait(false);
    }

    /// <summary>explorer.search.close: cancels any in-flight slice and releases a live cold scan on the control lane.</summary>
    public ObjectSearchCloseResult SearchClose(ObjectSearchCloseArgs args, bool bigQuery = false)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.SearchId, out _)) throw Invalid("searchId.");
        // Always release the search even if the connection just disconnected.
        return coldSearches.Close(args.ConnectionId, args.SearchId);
    }

    /// <summary>A connection's index, made if it has none (the checks hold reads in it).</summary>
    internal ConnectionIndex Held(string connectionId) => GetOrAddState(connectionId).Index;

    /// <summary>Azure can report version 12 on a modern engine. A failed catalog probe or a cloud engine's
    /// version alone cannot prove that hidden and generated columns do not exist.</summary>
    internal static SqlRender IndexRender(ServerProfile profile)
    {
        var band = profile.Explorer(ExplorerCatalog.Current).Band;
        if (band < 13 && profile is not { Major: 12, ProductVersion.Length: > 0, EngineEditionKnown: true, EngineEdition: 1 or 2 or 3 or 4 })
            band = ObjectSearchSql.UnverifiedBand;
        return new(band, profile.VectorDimensions);
    }

    /// <summary>The editor's lookup into a connection's index (<see cref="IndexLookup"/>), or null when it has none: a snapshot of
    /// its build's state and the reads held now.</summary>
    private static TaskCompletionSource NewPulse() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static void PulseLocked(State state)
    {
        var previous = state.BuildPulse;
        state.BuildPulse = NewPulse();
        previous.TrySetResult();
    }

    /// <summary>Maximum time <see cref="WaitForLookupAsync"/> waits for an active initial index build to finish reading
    /// the resource catalog and active database before returning whatever the index currently holds.</summary>
    internal TimeSpan LookupWaitBudget { get; set; } = TimeSpan.FromSeconds(15);

    internal IndexLookup? Lookup(string connectionId) => Lookup(connectionId, reservation: null);

    internal IndexLookup? Lookup(string connectionId, IndexReservation? reservation)
    {
        if (!states.TryGetValue(connectionId, out var state)) return null;
        lock (state.Gate)
            // The editor's lookup reads SQL Server's catalog shape; a BigQuery index answers through LookupBigQuery.
            return state.BigQuery ? null : new IndexLookup(state.Index, budget, state.Building, state.Ledger.Snapshot(), Changed, ledger, reservation);
    }

    /// <summary>Reserves <see cref="TableLookup.BytesFor(int, int, int)"/> up front (before acquiring any index gate or lease)
    /// leases, or any index gate) for the held SQL Server databases named in <paramref name="databases"/> whose lookup arrays are
    /// not yet built. Returns null if no bytes are needed or if the reservation times out.</summary>
    internal Task<IndexReservation?> ReserveSqlLookupAsync(string connectionId, IEnumerable<string> databases,
        IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive, TimeSpan? timeout = null, CancellationToken token = default)
    {
        if (!states.TryGetValue(connectionId, out var state)) return Task.FromResult<IndexReservation?>(null);
        long needed = 0;
        var seen = new HashSet<DatabaseIndex>(ReferenceEqualityComparer.Instance);
        IReadOnlyCollection<DatabaseIndex> held;
        lock (state.Gate)
        {
            if (state.BigQuery || state.Closed) return Task.FromResult<IndexReservation?>(null);
            held = state.Index.Databases;
        }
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
                needed += match.LookupBytesNeeded;
        }
        if (needed <= 0) return Task.FromResult<IndexReservation?>(null);
        var wait = timeout ?? LookupReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero);
        return admission.ReserveAsync(needed, keepFree: 0, priority, wait, token);
    }

    /// <summary>Reserves <see cref="TableLookup.BytesFor(int, int, int)"/> up front (before any gate or lease) for the held
    /// BigQuery datasets named in <paramref name="datasets"/> whose lookup arrays are not yet built, respecting
    /// <see cref="ObjectIndexLimits.BigQueryNamesFloorBytes"/>.</summary>
    internal Task<IndexReservation?> ReserveBigQueryLookupAsync(string connectionId, IEnumerable<(string Project, string Dataset)> datasets,
        IndexAdmissionPriority priority = IndexAdmissionPriority.Interactive, TimeSpan? timeout = null, CancellationToken token = default)
    {
        if (!states.TryGetValue(connectionId, out var state)) return Task.FromResult<IndexReservation?>(null);
        long needed = 0;
        var seen = new HashSet<DatabaseIndex>(ReferenceEqualityComparer.Instance);
        IReadOnlyCollection<DatabaseIndex> held;
        lock (state.Gate)
        {
            if (!state.BigQuery || state.Closed) return Task.FromResult<IndexReservation?>(null);
            held = state.Index.Databases;
        }
        foreach (var (proj, ds) in datasets)
        {
            if (string.IsNullOrEmpty(proj) || string.IsNullOrEmpty(ds)) continue;
            DatabaseIndex? match = null;
            var ciMatches = 0;
            foreach (var unit in held)
            {
                if (unit.Dataset is null) continue;
                if (string.Equals(unit.Database, proj, StringComparison.Ordinal) && string.Equals(unit.Dataset, ds, StringComparison.Ordinal))
                {
                    match = unit;
                    ciMatches = 1;
                    break;
                }
                if (string.Equals(unit.Database, proj, StringComparison.OrdinalIgnoreCase) && string.Equals(unit.Dataset, ds, StringComparison.OrdinalIgnoreCase))
                {
                    match = unit;
                    ciMatches++;
                }
            }
            if (ciMatches == 1 && match is not null && seen.Add(match))
                needed += match.LookupBytesNeeded;
        }
        if (needed <= 0) return Task.FromResult<IndexReservation?>(null);
        var wait = timeout ?? LookupReserveTimeout ?? (admission.Evict is not null ? TimeSpan.FromMilliseconds(300) : TimeSpan.Zero);
        return admission.ReserveAsync(needed, keepFree: BigQueryNamesFloor, priority, wait, token);
    }

    /// <summary>Returns an <see cref="IndexLookup"/> for <paramref name="connectionId"/>, waiting up to
    /// <see cref="LookupWaitBudget"/> when an initial index build is actively reading the shared resource catalog or
    /// <paramref name="database"/> so immediate completion/hover right after connecting sees real catalog objects instead
    /// of an empty lookup. Returns immediately (0 ms wait) once held, during rebuilds/freshness checks with held data,
    /// when skipped, when unlisted (e.g. tempdb), or when no build is running.</summary>
    internal async Task<IndexLookup?> WaitForLookupAsync(string connectionId, string? database, CancellationToken token)
    {
        using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(token);
        waitCts.CancelAfter(LookupWaitBudget);
        while (true)
        {
            if (!states.TryGetValue(connectionId, out var state)) return null;
            Task wait;
            lock (state.Gate)
            {
                if (state.BigQuery || state.Closed) return null;
                var lookup = new IndexLookup(state.Index, budget, state.Building, state.Ledger.Snapshot(), Changed, ledger);
                if (!state.Building) return lookup;
                var resourceReady = state.Checking || state.Index.Resource is not null || state.ResourceDone;
                var dbReady = string.IsNullOrEmpty(database);
                if (!dbReady)
                {
                    var dbInfo = lookup.Database(database!);
                    dbReady = dbInfo.Held is not null || dbInfo.State == LookupState.Skipped || (state.ListedDone && dbInfo.State == LookupState.Absent);
                }
                if (resourceReady && dbReady) return lookup;
                wait = state.BuildPulse.Task;
            }
            try
            {
                await wait.WaitAsync(waitCts.Token);
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested)
            {
                return Lookup(connectionId);
            }
        }
    }

    /// <summary>Offline check helpers that advance a connection's build state under Gate + BuildPulse without a live server.</summary>
    internal void BeginSimulatedBuild(string connectionId, bool checking = false)
    {
        var state = GetOrAddState(connectionId);
        lock (state.Gate)
        {
            state.Building = true;
            state.Checking = checking;
            state.ListedDone = false;
            state.ResourceDone = false;
            state.Ledger.Start();
            PulseLocked(state);
        }
    }

    internal void CompleteSimulatedListing(string connectionId, IReadOnlyList<string> names)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            state.Databases = names.Count;
            state.Listed = names.ToHashSet(StringComparer.Ordinal);
            state.Ledger.List(names);
            state.ListedDone = true;
            PulseLocked(state);
        }
    }

    internal void CompleteSimulatedResource(string connectionId, ResourceSet? set)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (set is not null) state.Index.PutResource(set);
            state.ResourceDone = true;
            PulseLocked(state);
        }
    }

    internal void CompleteSimulatedDatabase(string connectionId, string database, DatabaseIndex? read, ObjectIndexSkip? skip = null)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            if (read is not null) state.Index.Put(read);
            state.Ledger.Done(database, skip);
            PulseLocked(state);
        }
    }

    internal void EndSimulatedBuild(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return;
        lock (state.Gate)
        {
            state.Building = false;
            state.Checking = false;
            state.Built = true;
            PulseLocked(state);
        }
    }

    /// <summary>The index a connection holds, or null (the checks read it).</summary>
    internal ConnectionIndex? IndexOf(string connectionId) => states.TryGetValue(connectionId, out var state) ? state.Index : null;

    /// <summary>Stops a disconnected connection's build and drops its index and its claims of short-lived tables.</summary>
    public void Forget(string connectionId)
    {
        ForgetClaims(connectionId);
        coldSearches.CloseConnection(connectionId);
        running.Forget(connectionId);
        if (!states.TryRemove(connectionId, out var state)) return;
        CancellationTokenSource? singleUnitShutdown;
        lock (state.Gate) { state.Closed = true; state.Build = null; singleUnitShutdown = ClearPartReadStateLocked(state); PulseLocked(state); }
        CancelAndDispose(singleUnitShutdown);
        CleanupPendingDetailsOnForget(connectionId, state);
        FlushPendingPass2For(state, clearFlushed: true);
        StopSweep(state);
        state.Index.Dispose();
        // Forgets before finished, as with builds; finished sends a report even when the dropped index freed no byte (a shared set).
        Interlocked.Increment(ref forgets);
        Interlocked.Increment(ref finished);
    }

    public void Dispose()
    {
        Volatile.Write(ref disposedService, 1);
        coldSearches.Dispose();
        DisposePendingDetails();
        Timer? timer;
        lock (reofferTimerGate) { timer = reofferTimer; reofferTimer = null; }
        timer?.Dispose();
        running.ForgetAll();
        foreach (var state in states.Values)
        {
            CancellationTokenSource? singleUnitShutdown;
            lock (state.Gate) { state.Closed = true; singleUnitShutdown = ClearPartReadStateLocked(state); PulseLocked(state); }
            CancelAndDispose(singleUnitShutdown);
            StopSweep(state);
            state.Index.Dispose();
        }
        states.Clear();
        resources.Dispose();
        Store.Dispose();
    }

    private static void CancelAndDispose(CancellationTokenSource? cts)
    {
        if (cts is null) return;
        try { cts.Cancel(); } catch (ObjectDisposedException) { }
        try { cts.Dispose(); } catch (ObjectDisposedException) { }
    }

    internal static SearchQuery Validate(ObjectSearchArgs args)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        if (args.Text is null || args.Text.Length is < 1 or > MaxText || args.Text.Contains('\0')) throw Invalid("text.");
        var scope = args.In ?? "all";
        if (scope is not ("names" or "definitions" or "all")) throw Invalid("in.");
        if (args.Limit is < 1 or > MaxLimit) throw Invalid("limit.");
        if (args.Match is not (null or "exact" or "fuzzy") || (args.Match == "fuzzy" && args.Regex == true)) throw Invalid("match.");
        if (args.Database is { } database && !ExplorerRefs.Ident(database)) throw Invalid("database.");
        if (args.Project is { } project && !Varia.Backend.BigQuery.BqNames.IsProject(project)) throw Invalid("project.");
        if (args.Dataset is { } dataset && (!Varia.Backend.BigQuery.BqNames.IsDataset(dataset) || args.Project is null)) throw Invalid("dataset.");
        if (args.Surface is { } surface)
        {
            var validSurface = surface.Length is >= 1 and <= MaxSurface && !surface.Contains('\0')
                && (surface is "quick" or "explorer" || (surface.StartsWith("tab:", StringComparison.Ordinal) && surface.Length > 4));
            if (!validSurface) throw Invalid("surface.");
        }
        HashSet<string>? kinds = null;
        if (args.Kinds is { } list)
        {
            if (list.Count is < 1 or > MaxKinds || list.Any(kind => Array.IndexOf(Kinds, kind) < 0 && Array.IndexOf(BigQueryKinds, kind) < 0)) throw Invalid("kinds.");
            kinds = list.ToHashSet(StringComparer.Ordinal);
        }
        return new(args.Text, args.CaseSensitive ?? false, args.WholeWord ?? false, args.Regex ?? false, scope != "definitions", scope != "names", kinds, args.Database, args.Limit ?? DefaultLimit, args.Match == "fuzzy",
            args.Project, args.Dataset, args.IgnoreDeclaration ?? true);
    }

    private static RequestException Invalid(string what) => new("INVALID_PARAMS", "Invalid object search request: " + what);

    private string? StoreStateName() => Store.Status?.Mode is "heldElsewhere" or "damaged" or "unavailable" ? Store.Status.Mode : null;

    private static (int? OnDiskUnits, int? LeftOutUnits, List<string>? LeftOutCauses) CacheStates(IReadOnlyCollection<DatabaseIndex> databases, bool bigQuery)
    {
        int onDisk = 0, leftOutUnits = 0;
        var causeMask = IndexLeftOutCause.None;
        foreach (var unit in databases)
        {
            if (bigQuery != (unit.Dataset is not null)) continue;
            var stubCause = unit.Stub.LeftOutCause & ~IndexLeftOutCause.Memory;
            var gone = unit.DiskCopy == IndexDiskCopy.Gone ? unit.GoneCause & ~IndexLeftOutCause.Memory : IndexLeftOutCause.None;
            if (stubCause != IndexLeftOutCause.None || (gone != IndexLeftOutCause.None && !unit.FullyHot)) leftOutUnits++;
            causeMask |= stubCause | gone;
            if (unit.StubOnly && unit.DiskCopy != IndexDiskCopy.Gone) onDisk++;
        }
        List<string>? causes = null;
        if (causeMask != IndexLeftOutCause.None)
        {
            causes = new List<string>(4);
            if ((causeMask & IndexLeftOutCause.DiskSpace) != 0) causes.Add("diskSpace");
            if ((causeMask & IndexLeftOutCause.DiskLimit) != 0) causes.Add("diskLimit");
            if ((causeMask & IndexLeftOutCause.Damage) != 0) causes.Add("damage");
            if ((causeMask & IndexLeftOutCause.NamesBound) != 0) causes.Add("namesBound");
        }
        return (onDisk > 0 ? onDisk : null, leftOutUnits > 0 ? leftOutUnits : null, causes);
    }

    private ObjectIndexStatus Status(State state)
    {
        var databases = state.Index.Databases;
        var storeState = StoreStateName();
        var (onDiskUnits, leftOutUnits, leftOutCauses) = CacheStates(databases, state.BigQuery);
        lock (state.Gate)
        {
            bool? stopped = !state.Building && state.Stopped ? true : null;
            if (state.BigQuery)
            {
                // Datasets: those this build lists while it runs, else those the index holds and those it skipped.
                var held = databases.Count(value => value.Dataset is not null);
                var projects = databases.Where(value => value.Dataset is not null).Select(value => value.Database).Distinct(StringComparer.Ordinal).Count();
                var skipped = state.Skipped.ToList();
                var (bigQueryLeftOut, bigQueryLeftOutIn) = (Total(databases.Select(value => value.LeftOut)), databases.Count(value => value.LeftOut > 0));
                var savedAt = SavedAtText(SavedAtLocked(state));
                var (bigQueryReadAt, bigQuerySaved, bigQueryChecked, bigQueryStale, bigQueryUnverified) = FreshnessLocked(state, databases);
                var shortLived = Total(databases.Where(value => value.Dataset is not null).Select(value => state.ShortLivedLeftOut.GetValueOrDefault((value.Database, value.Dataset!))));
                return new(state.Building ? "building" : state.Built || held > 0 ? "ready" : "none",
                    state.Building ? state.Databases : held + skipped.Count(skip => skip.Database.Length > 0 && skip.Code is not ChildrenLeftOut && !databases.Any(value => value.Database == skip.Project && value.Dataset == skip.Database)),
                    state.Building ? state.Indexed : held, state.Index.Objects, Total(databases.Select(value => value.Modules)), Total(databases.Select(value => value.Cut)), skipped, state.Definitions,
                    state.BuiltAt?.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture), Providers.BigQuery, state.Building ? state.Phase : null, state.NamesOnly is { Count: > 0 } names ? names : null, state.Bulk, projects, state.StaleMark, stopped,
                    bigQueryLeftOut > 0 ? bigQueryLeftOut : null, bigQueryLeftOut > 0 ? bigQueryLeftOutIn : null, savedAt, bigQueryReadAt, bigQuerySaved, bigQueryChecked,
                    state.Checking ? true : null, bigQueryStale, bigQueryUnverified, Store.KeyReset ? true : null, onDiskUnits, leftOutUnits, leftOutCauses, storeState,
                    shortLived > 0 ? shortLived : null);
            }
            // LeftOutIn counts databases only: the server's own objects, Agent, SSIS Catalog and the system objects are in none.
            var leftOut = Total(databases.Select(value => value.LeftOut).Append(state.Index.Resource?.LeftOut ?? 0).Append(state.Index.Server?.LeftOut ?? 0)
                .Append(state.Index.Agent?.LeftOut ?? 0).Append(state.Index.Ssis?.LeftOut ?? 0));
            var leftOutIn = databases.Count(value => value.LeftOut > 0);
            var (readAt, saved, checkedAt, stale, unverified) = FreshnessLocked(state, databases);
            // A stopped first build that read only the server's own objects still holds an index.
            return new(state.Building ? "building" : state.Built || databases.Count > 0 || state.Index.Objects > 0 ? "ready" : "none", state.Databases, state.Building ? state.Indexed : databases.Count,
                state.Index.Objects, Total(databases.Select(value => value.Modules).Append(state.Index.Resource?.Modules ?? 0).Append(state.Index.Server?.Modules ?? 0)
                    .Append(state.Index.Agent?.Modules ?? 0).Append(state.Index.Ssis?.Modules ?? 0)),
                Total(databases.Select(value => value.Cut).Append(state.Index.Resource?.Cut ?? 0).Append(state.Index.Server?.Cut ?? 0)
                    .Append(state.Index.Agent?.Cut ?? 0).Append(state.Index.Ssis?.Cut ?? 0)), state.Skipped.ToList(), state.Definitions,
                state.BuiltAt?.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture), StaleMark: state.StaleMark, Stopped: stopped, LeftOut: leftOut > 0 ? leftOut : null,
                LeftOutIn: leftOutIn > 0 ? leftOutIn : null, ReadAt: readAt, Saved: saved, CheckedAt: checkedAt, Checking: state.Checking ? true : null, Stale: stale, Unverified: unverified,
                KeyReset: Store.KeyReset ? true : null, OnDiskUnits: onDiskUnits, LeftOutUnits: leftOutUnits, LeftOutCauses: leftOutCauses, StoreState: storeState);
        }
    }

    /// <summary>A sum of units' counts, held to an int: many large units (some loaded from files) never make a status throw.</summary>
    internal static int Total(IEnumerable<int> counts)
    {
        long sum = 0;
        foreach (var count in counts) sum += count;
        return (int)Math.Min(int.MaxValue, sum);
    }

    /// <summary>Reads each database, at most <paramref name="degree"/> at once (each read still waits for one of the index's
    /// slots across every connection), hands each read's outcome to <paramref name="completed"/> with its place in the listing,
    /// and reports progress: Done 0 first, then completions, whichever read ends first, one call at a time, at most one per
    /// <see cref="ProgressEvery"/> but always the last. Each read takes the loop's token, so one that fails stops the read
    /// still in flight and its error comes out at once, rather than after that read's own budget.</summary>
    internal static async Task ReadDatabasesAsync<T>(IReadOnlyList<string> names, int degree, Func<string, CancellationToken, Task<T>> read,
        Action<int, T> completed, Action<int>? progress, CancellationToken token, Func<string, CancellationToken, Task<T>>? readAlone = null)
    {
        var last = Stopwatch.StartNew();
        progress?.Invoke(0);
        var done = 0;
        var reported = new object();
        var deferred = new ConcurrentQueue<int>();
        void Finish(int at, T outcome)
        {
            completed(at, outcome);
            lock (reported)
            {
                done++;
                if (progress is not null && (last.Elapsed >= ProgressEvery || done == names.Count))
                {
                    progress(done);
                    last.Restart();
                }
            }
        }
        await Parallel.ForEachAsync(Enumerable.Range(0, names.Count), new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, degree), CancellationToken = token }, async (at, loop) =>
        {
            try { Finish(at, await read(names[at], loop)); }
            catch (BuildOutgrownException) when (readAlone is not null && !loop.IsCancellationRequested) { deferred.Enqueue(at); }
        });
        if (readAlone is not null && !deferred.IsEmpty)
        {
            var ordered = deferred.Order().ToList();
            foreach (var at in ordered)
            {
                token.ThrowIfCancellationRequested();
                Finish(at, await readAlone(names[at], token));
            }
        }
    }

    /// <summary>Opens a batch's rows and reads them. A read that stops early (past the budget, answering null) cancels the batch
    /// before its reader closes: closing a reader short of its end reads, and throws away, every row and definition left. A
    /// read that completes is handed to <paramref name="keep"/> before the reader closes, so an error on close (a broken
    /// transport, a statement after the last result set) still finds it held by the index, never charged and lost. A read that
    /// throws cancels the batch too, so its error comes out at once rather than after the rest of the batch drained.</summary>
    internal static async Task<T?> ReadThenStopAsync<T>(Func<Task<DbDataReader>> open, Func<DbDataReader, Task<T?>> read, Action cancel, Action<T> keep) where T : class
    {
        var rows = await open();
        T? value;
        try { value = await read(rows); }
        catch
        {
            cancel();
            // The read's own error is the one to report: the cancelled batch's error on close changes nothing.
            try { await rows.DisposeAsync(); } catch (Exception error) when (error is DbException or InvalidOperationException) { }
            throw;
        }
        if (value is not null)
        {
            try { keep(value); }
            finally { await rows.DisposeAsync(); }
            return value;
        }
        cancel();
        // The read already answered TOO_LARGE: the cancelled batch's own error on close changes nothing.
        try { await rows.DisposeAsync(); } catch (Exception error) when (error is DbException or InvalidOperationException) { }
        return null;
    }

    /// <summary>Runs <paramref name="command"/>'s batch with sequential access through <see cref="ReadThenStopAsync"/>, cancelling
    /// it on the server when the read stops early. Every index read goes through here, so the live checks prove on a real server
    /// that a stopped read leaves the rest of its batch unsent.</summary>
    internal static Task<T?> ReadBatchAsync<T>(SqlCommand command, Func<DbDataReader, Task<T?>> read, Action<T> keep, CancellationToken token) where T : class =>
        ReadThenStopAsync(async () => await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, token), read, () => TryCancel(command), keep);

    private static void TryCancel(SqlCommand command)
    {
        try { command.Cancel(); } catch (Exception error) when (error is InvalidOperationException or SqlException) { /* Best effort: the reader then drains. */ }
    }

    private async Task<DatabaseListing> ListDatabasesAsync(string connectionId, CancellationToken token)
    {
        if (SqlListDatabasesForChecks is { } fakeList)
        {
            var fakeNames = await fakeList(connectionId, token);
            var fakeExcluded = SqlListExcludedForChecks is { } fakeEx ? await fakeEx(connectionId, token) : [];
            return new(fakeNames, fakeExcluded);
        }
        return await ListAsync(connectionId, token);
    }

    private async Task<DatabaseListing> ListAsync(string connectionId, CancellationToken token)
    {
        await using var connection = host.Connection(connectionId, null);
        await host.OpenAsync(connection, token);
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = ObjectSearchSql.Prologue + ObjectSearchSql.Databases + "\n" + ObjectSearchSql.ExcludedDatabases;
        await using var reader = await command.ExecuteReaderAsync(token);
        var names = new List<string>();
        while (await reader.ReadAsync(token)) names.Add(reader.GetString(0));
        var excluded = new List<ExcludedDatabase>();
        if (await reader.NextResultAsync(token))
        {
            while (await reader.ReadAsync(token))
                excluded.Add(new(reader.GetString(0), reader.GetBoolean(1), reader.GetByte(2) == 1));
        }
        return new(names, excluded);
    }

    /// <summary>Optional offline test seam replacing <see cref="ListAsync"/> (and skipping live server/agent/resource queries)
    /// while exercising the full <c>IndexAsync</c> -&gt; <c>PrepareSqlStartupPlanAsync</c> -&gt; <c>ReloadAsync</c> path.</summary>
    internal Func<string, CancellationToken, Task<List<string>>>? SqlListDatabasesForChecks { get; set; }

    /// <summary>Optional offline test seam supplying excluded AUTO_CLOSE / SINGLE_USER databases alongside <see cref="SqlListDatabasesForChecks"/>.</summary>
    internal Func<string, CancellationToken, Task<List<ExcludedDatabase>>>? SqlListExcludedForChecks { get; set; }

    /// <summary>Optional offline test seam inside <see cref="ReadOnceAsync"/> (replaces the SQL Server connection/batch read
    /// while exercising the full <c>ReadSingleSqlUnitAsync</c> -&gt; <c>ReadAsync</c> -&gt; <c>ReadOnceAsync</c> -&gt; <c>Put</c> path).</summary>
    internal Func<string, string, bool, bool, DatabaseReader, CancellationToken, Task<DatabaseIndex?>>? SqlDatabaseReaderForChecks { get; set; }

    /// <summary>Reads one database and swaps it into the index; the reason it could not, as a value. A database too large to keep
    /// with its children is read again without them (<see cref="WithFallbackAsync"/>).</summary>
    private Task<ObjectIndexSkip?> ReadAsync(string connectionId, State state, string database, SqlRender render, bool definitions, bool perDatabase, CancellationToken token,
        bool readAlone = false, bool forceSave = false, bool saveWhenHeld = true, IndexLeftOutCause memoryOnlyCause = IndexLeftOutCause.None, bool skipReload = false, SqlStartupPlan? startupPlan = null,
        long recoverReserveBytes = 0, long recoverKeepFree = 0)
    {
        long failedNeed = 0;
        return WithFallbackAsync(database, async children =>
        {
            var (skip, need) = await ReadOnceAsync(connectionId, state, database, render, definitions, perDatabase, children, token, readAlone, carryNeed: children ? 0 : failedNeed,
                forceSave: forceSave, saveWhenHeld: saveWhenHeld, memoryOnlyCause: memoryOnlyCause, skipReload: skipReload, startupPlan: startupPlan,
                recoverReserveBytes: children ? recoverReserveBytes : 0, recoverKeepFree: children ? recoverKeepFree : 0);
            if (children && skip is { Code: "TOO_LARGE" }) failedNeed = need;
            return skip;
        });
    }

    /// <summary>Runs <paramref name="read"/> with children, and when that is TOO_LARGE once more without them: the database's
    /// tables, procedures and every other object then stay searchable, reported as <see cref="ChildrenLeftOut"/>.</summary>
    internal static async Task<ObjectIndexSkip?> WithFallbackAsync(string database, Func<bool, Task<ObjectIndexSkip?>> read)
    {
        var skip = await read(true);
        if (skip is not { Code: "TOO_LARGE" }) return skip;
        return await read(false) ?? new(database, ChildrenLeftOut,
            "The database's columns, indexes, statistics and parameters were left out: with them it does not fit in the memory the index shares across connections.");
    }

    private void RecordNeed(State state, string key, long needed)
    {
        lock (state.Gate)
        {
            if (needed > 0) state.RecordedNeed[key] = needed;
            else state.RecordedNeed.Remove(key);
        }
    }

    private void ReleasePreload(State state, ReloadPreload? preload)
    {
        if (preload is null) return;
        if (preload.LoadedUnit is { Value: { } unconsumed } && !preload.ConsumedUnit)
            state.Index.Abandon(unconsumed);
        preload.LoadedUnit = null;
        preload.ConsumedUnit = false;
        if (preload.ListingCharged > 0)
        {
            budget.Release(preload.ListingCharged);
            preload.ListingCharged = 0;
        }
        preload.ListingBytes = null;
        preload.Unit = null;
    }

    private async Task<(ObjectIndexSkip? Skip, long Need)> ReadOnceAsync(string connectionId, State state, string database, SqlRender render, bool definitions, bool perDatabase, bool children,
        CancellationToken token, bool readAlone = false, long carryNeed = 0, bool forceSave = false, bool saveWhenHeld = true, IndexLeftOutCause memoryOnlyCause = IndexLeftOutCause.None, bool skipReload = false, SqlStartupPlan? startupPlan = null,
        long recoverReserveBytes = 0, long recoverKeepFree = 0)
    {
        ReloadPreload? preload = null;
        var effectiveSkipReload = skipReload;
        var effectiveRecoverReserve = recoverReserveBytes;
        var effectiveRecoverKeepFree = recoverKeepFree;
        try
        {
            for (var reloadPass = 0; reloadPass < 3; reloadPass++)
            {
                var (skip, need, needLoad) = await ReadOnceInnerAsync(connectionId, state, database, render, definitions, perDatabase, children,
                    token, readAlone, carryNeed, forceSave, saveWhenHeld, memoryOnlyCause, effectiveSkipReload, preload, startupPlan,
                    effectiveRecoverReserve, effectiveRecoverKeepFree).ConfigureAwait(false);
                if (needLoad is null) return (skip, need);

                // Left-out definition/children recovery: evict & reserve room above recoverKeepFree inside the next EnterNormal/ReadAlone
                // strictly outside the prior coordinator/total/SqlConnection so recovery never re-runs with budget.Free < NamesReserveBytes.
                if (needLoad.RecoverReserveBytes > 0)
                {
                    ReleasePreload(state, preload);
                    effectiveRecoverReserve = needLoad.RecoverReserveBytes;
                    effectiveRecoverKeepFree = needLoad.RecoverKeepFree;
                    effectiveSkipReload = true;
                    continue;
                }

                // Phase 2 outside coordinator/total/SqlConnection/listing charges: reserve via admission and load from store (no hold-and-wait).
                preload ??= new ReloadPreload();
                if (preload.Unit is not null && preload.Unit.Generation != needLoad.Unit.Generation)
                    ReleasePreload(state, preload);
                preload.Unit = needLoad.Unit;
                if (needLoad.ListingEstimate > 0)
                {
                    using var listRes = await admission.ReserveAsync(needLoad.ListingEstimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background,
                        TimeSpan.FromSeconds(5), token).ConfigureAwait(false);
                    if (listRes is null)
                    {
                        ReleasePreload(state, preload);
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RecordNeed(state, database, needLoad.ListingEstimate);
                        RebuildFallbackForChecks?.Invoke(database, "listing-room");
                        Count(ref reloadWhole, database, "whole");
                        effectiveSkipReload = true;
                        continue;
                    }
                    var listLoad = Store.LoadListing(needLoad.Unit, token);
                    if (listLoad.Value is not { Length: > 0 } bytes)
                    {
                        ReleasePreload(state, preload);
                        if (listLoad.Problem == IndexFileProblem.Cancelled) token.ThrowIfCancellationRequested();
                        Count(ref reloadRefused, database, "refused:" + listLoad.Problem);
                        effectiveSkipReload = true;
                        continue;
                    }
                    var fromRes = listRes.TryConsumeUpTo(bytes.Length);
                    var delta = bytes.Length - fromRes;
                    if (delta > 0 && !budget.TryTake(delta, Limits.Shares.HeldBack))
                    {
                        if (fromRes > 0) listRes.Return(fromRes);
                        ReleasePreload(state, preload);
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RecordNeed(state, database, bytes.Length);
                        RebuildFallbackForChecks?.Invoke(database, "listing-room");
                        Count(ref reloadWhole, database, "whole");
                        effectiveSkipReload = true;
                        continue;
                    }
                    if (preload.ListingCharged > 0) budget.Release(preload.ListingCharged);
                    preload.ListingBytes = bytes;
                    preload.ListingCharged = bytes.Length;
                    continue;
                }

                // Abandon any stale unconsumed preloaded unit BEFORE calling ReserveAsync so it never blocks admission for the new generation.
                if (preload.LoadedUnit is { Value: { } staleUnconsumed } && !preload.ConsumedUnit)
                {
                    state.Index.Abandon(staleUnconsumed);
                    preload.LoadedUnit = null;
                    preload.ConsumedUnit = false;
                }
                if (needLoad.NamesOnly)
                {
                    var namesEstimate = IndexUnitCodec.StartupNamesEstimate(needLoad.Unit.Summary);
                    IndexLoad<DatabaseIndex> loadedNames;
                    if (namesEstimate <= namesCap.RemainingRoom)
                    {
                        var namesRes = await admission.ReserveAsync(namesEstimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background,
                            TimeSpan.FromSeconds(5), token).ConfigureAwait(false);
                        if (namesRes is not null)
                        {
                            try
                            {
                                loadedNames = Store.LoadNames(needLoad.Unit, state.Index, Limits, pool, token: token, reservation: namesRes);
                            }
                            finally
                            {
                                namesRes.Dispose();
                            }
                            if (loadedNames.Value is null && loadedNames.Problem == IndexFileProblem.Budget)
                                loadedNames = Store.LoadStub(needLoad.Unit, state.Index);
                        }
                        else
                        {
                            loadedNames = Store.LoadStub(needLoad.Unit, state.Index);
                        }
                    }
                    else
                    {
                        loadedNames = Store.LoadStub(needLoad.Unit, state.Index);
                    }
                    if (loadedNames.Value is null)
                    {
                        ReleasePreload(state, preload);
                        if (loadedNames.Problem == IndexFileProblem.Cancelled) token.ThrowIfCancellationRequested();
                        Count(ref reloadRefused, database, "refused:" + loadedNames.Problem);
                        effectiveSkipReload = true;
                        continue;
                    }
                    preload.LoadedUnit = loadedNames;
                    preload.ConsumedUnit = false;
                    continue;
                }
                var unitEstimate = Math.Max(needLoad.Unit.Summary.MemoryBytes, needLoad.Unit.Summary.NamesBytes)
                    + (needLoad.Unit.Summary.Definitions ? Math.Max(needLoad.Unit.FileBytes / 2, 4096) : 0)
                    + (needLoad.Unchanged ? Math.Max(0, needLoad.Unit.Summary.RawBytes[(int)IndexSection.Listing]) : 0);
                var unitRes = unitEstimate > 0
                    ? await admission.ReserveAsync(unitEstimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background,
                        TimeSpan.FromSeconds(5), token).ConfigureAwait(false)
                    : IndexReservation.Empty;
                if (unitRes is null)
                {
                    ReleasePreload(state, preload);
                    if (!needLoad.Unchanged)
                    {
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RecordNeed(state, database, unitEstimate);
                        RebuildFallbackForChecks?.Invoke(database, "room");
                        Count(ref reloadWhole, database, "whole");
                    }
                    else
                    {
                        Count(ref reloadRefused, database, "refused:Budget");
                    }
                    effectiveSkipReload = true;
                    continue;
                }
                IndexLoad<DatabaseIndex> loaded;
                try
                {
                    loaded = Store.Load(needLoad.Unit, state.Index, Limits, pool, children: children, token: token, reservation: unitRes);
                }
                finally
                {
                    unitRes.Dispose();
                }
                if (loaded.Value is null)
                {
                    ReleasePreload(state, preload);
                    if (loaded.Problem == IndexFileProblem.Cancelled) token.ThrowIfCancellationRequested();
                    if (loaded.Problem == IndexFileProblem.Budget && !needLoad.Unchanged)
                    {
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RecordNeed(state, database, unitEstimate);
                        RebuildFallbackForChecks?.Invoke(database, "room");
                    }
                    Count(ref reloadRefused, database, "refused:" + loaded.Problem);
                    effectiveSkipReload = true;
                    continue;
                }
                preload.LoadedUnit = loaded;
                preload.ConsumedUnit = false;
            }
            ReleasePreload(state, preload);
            var (finalSkip, finalNeed, _) = await ReadOnceInnerAsync(connectionId, state, database, render, definitions, perDatabase, children,
                token, readAlone, carryNeed, forceSave, saveWhenHeld, memoryOnlyCause, skipReload: true, preload: null, startupPlan: null,
                effectiveRecoverReserve, effectiveRecoverKeepFree).ConfigureAwait(false);
            return (finalSkip, finalNeed);
        }
        finally
        {
            ReleasePreload(state, preload);
        }
    }

    private async Task<(ObjectIndexSkip? Skip, long Need, ReloadLoadRequest? NeedLoad)> ReadOnceInnerAsync(string connectionId, State state, string database, SqlRender render, bool definitions, bool perDatabase, bool children,
        CancellationToken token, bool readAlone, long carryNeed, bool forceSave, bool saveWhenHeld, IndexLeftOutCause memoryOnlyCause, bool skipReload, ReloadPreload? preload, SqlStartupPlan? startupPlan,
        long recoverReserveBytes = 0, long recoverKeepFree = 0)
    {
        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
        // Pinned with the lookup: a listing that drops it meanwhile leaves its share as this read's credit until the read ends.
        var held = state.Index.GetAndPin(database);
        IndexBuildLease? lease = null;
        DatabaseReader? reader = null;
        SqlConnection? connection = null;
        var acquiredTotal = false;
        try
        {
            // Strict global wait order: coordinator -> total (matches CheckDatabaseAsync; prevents AB-BA deadlock and never holds
            // a global total slot while waiting on build allowance/write-queue/read-alone).
            // When recovering a left-out DB under the admission rule, reserve room above recoverKeepFree (NamesReserveBytes) up front
            // so admission evicts lower tiers before DatabaseReader starts streaming.
            var reserveWant = 0L;
            if (EvictionEnabled && recoverReserveBytes > 0)
            {
                // Pinned `held` is already credited to DatabaseReader and cannot be evicted by admission, so clamp against
                // reservable room excluding `held` (`creditUnit: null`); skip reserving when <= 0 so admission never stalls.
                var availRoom = FreeRetryRoomBytes(recoverKeepFree, creditUnit: null);
                var netNeed = Math.Min(Math.Max(4096L, recoverReserveBytes - (held?.Bytes ?? 0)), availRoom);
                reserveWant = netNeed <= 0 ? 0 : readAlone ? netNeed : Math.Min(netNeed, Math.Max(4096L, Limits.Shares.NetBuildAllowance));
            }
            var reserveTimeout = reserveWant > 0 ? TimeSpan.FromSeconds(5) : (TimeSpan?)null;
            lease = readAlone
                ? await coordinator.EnterReadAloneAsync(held?.Bytes ?? 0, token, reserveBytes: reserveWant, reserveTimeout: reserveTimeout, extraKeepFree: recoverKeepFree, creditUnit: held)
                : await coordinator.EnterNormalAsync(held?.Bytes ?? 0, token, reserveBytes: reserveWant, reserveTimeout: reserveTimeout, extraKeepFree: recoverKeepFree);
            using var readTokenSource = CancellationTokenSource.CreateLinkedTokenSource(budgetSource.Token, lease.OutgrownToken);
            var readToken = readTokenSource.Token;
            await total.WaitAsync(readToken);
            acquiredTotal = true;
            budgetSource.CancelAfter(Limits.DatabaseBudget);
            reader = new DatabaseReader(database, Limits, pool, held, lease) { Number = Store.ReadNumber() };
            var Put = Holding(state.Index, children);
            void PutWithLease(DatabaseIndex value)
            {
                if (!children && carryNeed > 0) value.NeededBytes = Math.Max(value.NeededBytes, carryNeed);
                if (!saveWhenHeld)
                {
                    value.SaveWhenHeld = false;
                    value.ForceSave = false;
                    if (memoryOnlyCause != IndexLeftOutCause.None) value.MarkDiskGone(memoryOnlyCause);
                }
                else if (forceSave) value.ForceSave = true;
                if (lease.ReadAlone) value.ReadAloneRelease = lease.HandOffReadAlone();
                value.QueueBytes = Math.Max(value.Bytes, lease.ChargedBytes + value.Credited);
                Put(value);
                RecordNeed(state, database, value.NeededBytes);
            }
            if (SqlDatabaseReaderForChecks is { } fakeSql)
            {
                if (!skipReload && (held is null || held.Superseded) && children && SqlFingerprintForChecks is not null)
                {
                    if (await ReloadAsync(null, state, database, render, definitions, perDatabase, children, readToken, token, lease, preload, startupPlan) is { } offlineReloaded)
                    {
                        if (offlineReloaded.NeedLoad is { } needLoad) return (null, 0, needLoad);
                        if (!offlineReloaded.Reopen) return (offlineReloaded.Skip, offlineReloaded.NeededBytes, null);
                        ReleasePreload(state, preload);
                    }
                    else
                    {
                        ReleasePreload(state, preload);
                    }
                }
                var fakeIndex = await fakeSql(connectionId, database, definitions, children, reader, readToken);
                if (fakeIndex is null)
                {
                    var need = reader.NeededBytes;
                    if (!children && need > 0) RecordNeed(state, database, need);
                    return (new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."), need, null);
                }
                PutWithLease(fakeIndex);
                return (null, fakeIndex.NeededBytes, null);
            }
            connection = host.Connection(connectionId, perDatabase ? database : null);
            await host.OpenAsync(connection, readToken);
            // Nothing held yet, or a cold scan found that another connection replaced the saved generation. That copy stands
            // in only once its fingerprint says it still may, or once what changed has been read again.
            // A read again without children (WithFallbackAsync) follows a reload that already answered for the database.
            if (!skipReload && (held is null || held.Superseded) && children)
            {
                if (await ReloadAsync(connection, state, database, render, definitions, perDatabase, children, readToken, token, lease, preload, startupPlan) is { } reloaded)
                {
                    if (reloaded.NeedLoad is { } needLoad) return (null, 0, needLoad);
                    if (!reloaded.Reopen) return (reloaded.Skip, reloaded.NeededBytes, null);
                    // Falling through to whole read after permissions change: release any unconsumed preload before opening whole read.
                    ReleasePreload(state, preload);
                    // The login's permissions changed and its pools were cleared (by this build or check, or now): the whole read signs
                    // in again, with the token as it is now.
                    await connection.DisposeAsync();
                    connection = host.Connection(connectionId, perDatabase ? database : null);
                    await host.OpenAsync(connection, readToken);
                }
                else
                {
                    // ReloadAsync returned null (falling through to whole read): release any unconsumed preload so the whole read has full room.
                    ReleasePreload(state, preload);
                }
            }
            // The fingerprint is taken before the batch, and again after it (HoldVerifiedAsync), only where a file would keep it; one
            // that fails leaves the read as it was, with nothing to compare next time.
            // A reload or fingerprint stopped at its deadline can leave its session closed: the next statement opens another.
            async Task OpenAgainIfClosed()
            {
                if (connection.State == System.Data.ConnectionState.Open) return;
                await connection.DisposeAsync();
                connection = host.Connection(connectionId, perDatabase ? database : null);
                await host.OpenAsync(connection, readToken);
            }
            await OpenAgainIfClosed();
            var fingerprint = state.Index.Sink?.Scope is not null && Store.Saves ? await TryFingerprintAsync(connection, database, render, state.InMaster, perDatabase, readToken) : null;
            if (fingerprint is null) reader.ListNothing();
            await OpenAgainIfClosed();
            if (BeforeRead is { } before) await before(database);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            InDatabase(command, database, perDatabase, ObjectSearchSql.Batch(render, definitions, children));
            DatabaseIndex? kept = null;
            DatabaseIndex? index;
            try { index = await ReadBatchAsync(command, rows => reader.ReadAsync(rows, definitions, readToken, children), read => kept = read, readToken); }
            catch (BuildOutgrownException)
            {
                if (kept is not null) state.Index.Abandon(kept);
                else reader.Abandon();
                throw;
            }
            catch (Exception error) when (error is OperationCanceledException or SqlException && lease.Outgrown && !token.IsCancellationRequested)
            {
                if (kept is not null) state.Index.Abandon(kept);
                else reader.Abandon();
                throw new BuildOutgrownException();
            }
            catch (Exception) when (kept is not null)
            {
                // Read whole, then an error closing the batch: held, with nothing to compare.
                PutWithLease(kept);
                throw;
            }
            if (index is null)
            {
                // When children: false also fails (unheld TOO_LARGE), record only the names-only fallback's own need
                // rather than inheriting children: true's larger (> Limit / 2) carryNeed.
                var need = reader.NeededBytes;
                if (!children && need > 0) RecordNeed(state, database, need);
                return (new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."), need, null);
            }
            await HoldVerifiedAsync(connection, state, database, render, perDatabase, fingerprint, index, reader, definitions, children, null, PutWithLease, token);
            return (null, index.NeededBytes, null);
        }
        catch (BuildOutgrownException)
        {
            reader?.Abandon();
            throw;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && lease is { Outgrown: true } && !token.IsCancellationRequested)
        {
            reader?.Abandon();
            throw new BuildOutgrownException();
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && budgetSource.IsCancellationRequested && !token.IsCancellationRequested)
        {
            reader?.Abandon();
            return (new(database, "TIMEOUT", "Reading the database's objects took longer than " + Limits.DatabaseBudget.TotalSeconds.ToString(CultureInfo.InvariantCulture) + " seconds."), 0, null);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            // A statement that fails part way (a catalog view this edition lacks) keeps what came before it, unless an earlier build
            // read the database whole.
            if (reader is not null) KeepPartial(reader, state.Index.Databases.Any(value => value.Database == database), Holding(state.Index, children));
            var value = ExplorerErrors.From(error, ErrorPhase.Scope, database, database);
            return (new(database, value.Code is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" ? value.Code : "CATALOG_ERROR", value.Message), 0, null);
        }
        catch
        {
            reader?.Abandon();
            throw;
        }
        finally
        {
            if (connection is not null) await connection.DisposeAsync();
            if (acquiredTotal) total.Release();
            lease?.Dispose();
            state.Index.Unpin(held);
        }
    }

    /// <summary>Sets <paramref name="command"/> to run <paramref name="batch"/> in <paramref name="database"/>: directly on a connection
    /// already in it (<paramref name="perDatabase"/>), else through <see cref="ObjectSearchSql.ModuleCall"/> (with <paramref name="ids"/>,
    /// <see cref="ObjectSearchSql.ModuleCallIds"/>), the name only as a parameter.</summary>
    internal static void InDatabase(SqlCommand command, string database, bool perDatabase, string batch, string? ids = null)
    {
        if (perDatabase) command.CommandText = ObjectSearchSql.Prologue + batch;
        else
        {
            command.CommandText = ObjectSearchSql.Prologue + (ids is null ? ObjectSearchSql.ModuleCall : ObjectSearchSql.ModuleCallIds);
            command.Parameters.Add(new SqlParameter("@db", SqlDbType.NVarChar, 128) { Value = database });
            command.Parameters.Add(new SqlParameter("@stmt", SqlDbType.NVarChar, -1) { Value = OwnSql.Mark(batch) });
        }
        if (ids is not null) command.Parameters.Add(new SqlParameter("@ids", SqlDbType.NVarChar, -1) { Value = ids });
    }

    /// <summary>Puts a read into <paramref name="index"/>. A read without children is the fallback for a database too large with them
    /// (<see cref="WithFallbackAsync"/>), so the index it holds says so.</summary>
    internal static Action<DatabaseIndex> Holding(ConnectionIndex index, bool children) => read =>
    {
        read.ChildrenLeftOut = !children;
        index.Put(read);
    };

    /// <summary>After a read failed part way: holds what it read when nothing was held before, else keeps the earlier read whole.</summary>
    internal static void KeepPartial(DatabaseReader reader, bool held, Action<DatabaseIndex> put)
    {
        if (!held && reader.Any)
        {
            var partial = reader.Partial();
            partial.FailedPart = true;
            put(partial);
        }
        else reader.Abandon();
    }

    /// <summary>Reads the server's own objects (its databases and, on box editions and Managed Instance, its logins, roles and
    /// other server objects) into the index. The reason it could not, as a value; a read that failed part way keeps what it read
    /// only when no earlier build's objects are held.</summary>
    private async Task<ObjectIndexSkip?> ReadServerAsync(string connectionId, State state, bool box, bool definitions, CancellationToken token, bool forceSave = false)
    {
        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
        await total.WaitAsync(token);
        // The budget is the read's own: time spent waiting for a slot behind other reads does not count.
        budgetSource.CancelAfter(Limits.DatabaseBudget);
        var held = state.Index.PinServer();
        var reader = new DatabaseReader(ServerScope, Limits, pool, held) { Number = Store.ReadNumber() };
        try
        {
            await using var connection = host.Connection(connectionId, null);
            await host.OpenAsync(connection, budgetSource.Token);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            command.CommandText = ObjectSearchSql.Prologue + ObjectSearchSql.Server(box, definitions);
            var index = await ReadBatchAsync(command,
                rows => reader.ReadServerAsync(rows, box, definitions, Actions.ActionsCatalog.Current.Logins, budgetSource.Token),
                read => { if (forceSave) read.ForceSave = true; state.Index.PutServer(read); }, budgetSource.Token);
            if (index is null) return new(ServerScope, "TOO_LARGE", "The server's objects do not fit in the index's memory (" + Size + " across every connection).");
            return null;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && budgetSource.IsCancellationRequested && !token.IsCancellationRequested)
        {
            reader.Abandon();
            return new(ServerScope, "TIMEOUT", "Reading the server's objects took longer than " + Limits.DatabaseBudget.TotalSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            // A catalog view the login may not read fails its statement: what came before it (the databases) stays searchable,
            // unless an earlier build read them all.
            KeepPartial(reader, state.Index.Server is not null, state.Index.PutServer);
            return new(ServerScope, "CATALOG_ERROR", ExplorerErrors.From(error, ErrorPhase.Statement, "Server objects", null).Message);
        }
        catch
        {
            reader.Abandon();
            throw;
        }
        finally
        {
            state.Index.Unpin(held);
            total.Release();
        }
    }

    /// <summary>Why SQL Server Agent's objects were left out: reported against msdb, where they are read, and flagged as Agent's so
    /// the index line does not count msdb itself as skipped.</summary>
    internal static ObjectIndexSkip AgentSkip(string code, string message) => new("msdb", code, message, Agent: true);

    /// <summary>Why SSIS Catalog objects were left out: reported against SSISDB, where they are read, and flagged as SSIS's so the
    /// index line does not count SSISDB itself as skipped.</summary>
    internal static ObjectIndexSkip SsisSkip(string code, string message) => new("SSISDB", code, message, Ssis: true);

    /// <summary>The SSISDB database name when this server serves the SSIS Catalog and the login can open SSISDB; else null.</summary>
    internal static string? SsisDatabase(ExplorerProfile explorer, IReadOnlyList<string> names) =>
        !explorer.Linux && ExplorerCatalog.Current.Served("integrationServicesCatalogs", explorer)
            ? names.FirstOrDefault(name => string.Equals(name, "SSISDB", StringComparison.OrdinalIgnoreCase))
            : null;

    /// <summary>Reads SQL Server Agent's objects (<see cref="ObjectSearchSql.AgentBatch"/>) in msdb into the index's Agent slot. The reason
    /// it could not, reported as msdb, as a value: only Agent kinds are then left out.</summary>
    private async Task<ObjectIndexSkip?> ReadAgentAsync(string connectionId, State state, bool alerts, bool proxies, bool definitions, CancellationToken token, bool forceSave = false)
    {
        const string Msdb = "msdb";
        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
        await total.WaitAsync(token);
        budgetSource.CancelAfter(Limits.DatabaseBudget);
        var held = state.Index.PinAgent();
        var reader = new DatabaseReader(Msdb, Limits, pool, held) { Number = Store.ReadNumber() };
        try
        {
            await using var connection = host.Connection(connectionId, null);
            await host.OpenAsync(connection, budgetSource.Token);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            command.CommandText = ObjectSearchSql.Prologue + ObjectSearchSql.ModuleCall;
            command.Parameters.Add(new SqlParameter("@db", System.Data.SqlDbType.NVarChar, 128) { Value = Msdb });
            command.Parameters.Add(new SqlParameter("@stmt", System.Data.SqlDbType.NVarChar, -1) { Value = OwnSql.Mark(ObjectSearchSql.AgentBatch(definitions)) });
            var index = await ReadBatchAsync(command, rows => reader.ReadAgentAsync(rows, alerts, proxies, definitions, budgetSource.Token),
                read => { if (forceSave) read.ForceSave = true; state.Index.PutAgent(read); }, budgetSource.Token);
            return index is null ? AgentSkip("TOO_LARGE", "SQL Server Agent's objects do not fit in the index's memory (" + Size + " across every connection).") : null;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && budgetSource.IsCancellationRequested && !token.IsCancellationRequested)
        {
            reader.Abandon();
            return AgentSkip("TIMEOUT", "Reading SQL Server Agent's objects took longer than " + Limits.DatabaseBudget.TotalSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            KeepPartial(reader, state.Index.Agent is not null, state.Index.PutAgent);
            var value = ExplorerErrors.From(error, ErrorPhase.Scope, "SQL Server Agent", Msdb);
            return AgentSkip(value.Code is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" ? value.Code : "CATALOG_ERROR", value.Message);
        }
        catch
        {
            reader.Abandon();
            throw;
        }
        finally
        {
            state.Index.Unpin(held);
            total.Release();
        }
    }

    /// <summary>Reads SSIS Catalog objects (<see cref="ObjectSearchSql.SsisBatch"/>) in <paramref name="database"/> (SSISDB) into the
    /// index's SSIS slot. The reason it could not, reported as SSISDB, as a value: only SSIS Catalog kinds are then left out.</summary>
    private async Task<ObjectIndexSkip?> ReadSsisAsync(string connectionId, State state, string database, bool definitions, bool perDatabase, CancellationToken token, bool forceSave = false)
    {
        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
        await total.WaitAsync(token);
        budgetSource.CancelAfter(Limits.DatabaseBudget);
        var held = state.Index.PinSsis();
        var reader = new DatabaseReader(database, Limits, pool, held) { Number = Store.ReadNumber() };
        try
        {
            await using var connection = host.Connection(connectionId, perDatabase ? database : null);
            await host.OpenAsync(connection, budgetSource.Token);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            InDatabase(command, database, perDatabase, ObjectSearchSql.SsisBatch(definitions));
            var index = await ReadBatchAsync(command, rows => reader.ReadSsisAsync(rows, definitions, budgetSource.Token),
                read => { if (forceSave) read.ForceSave = true; state.Index.PutSsis(read); }, budgetSource.Token);
            return index is null ? SsisSkip("TOO_LARGE", "SSIS Catalog objects do not fit in the index's memory (" + Size + " across every connection).") : null;
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && budgetSource.IsCancellationRequested && !token.IsCancellationRequested)
        {
            reader.Abandon();
            return SsisSkip("TIMEOUT", "Reading SSIS Catalog objects took longer than " + Limits.DatabaseBudget.TotalSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            KeepPartial(reader, state.Index.Ssis is not null, state.Index.PutSsis);
            var value = ExplorerErrors.From(error, ErrorPhase.Scope, "SSIS Catalog", database);
            return SsisSkip(value.Code is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" ? value.Code : "CATALOG_ERROR", value.Message);
        }
        catch
        {
            reader.Abandon();
            throw;
        }
        finally
        {
            state.Index.Unpin(held);
            total.Release();
        }
    }

    private long resourceLoadedFromStore;
    /// <summary>Shared resource sets loaded from <see cref="Store"/> instead of reading from the server (the checks read it).</summary>
    internal long ResourceLoadedFromStore => Interlocked.Read(ref resourceLoadedFromStore);

    /// <summary>Whether room above <see cref="ObjectIndexLimits.NamesReserveBytes"/> (counting evictable tiers under the admission
    /// rule when eviction is on) is enough to re-read a shared resource set whose definitions were left out for memory.</summary>
    internal bool HasRoomForLeftOutResource(long resourceBytes, long neededBytes = 0)
    {
        var required = neededBytes > 0 ? neededBytes : Math.Max(resourceBytes, 4096L);
        if (!EvictionEnabled) return budget.Free >= Limits.NamesReserveBytes + required;
        if (required > Limits.MemoryBytes / 2) return false;
        return neededBytes > 0
            ? FreeRetryRoomBytes(Limits.NamesReserveBytes) > required
            : FreeRetryRoomBytes(Limits.NamesReserveBytes) >= required;
    }

    /// <summary>Acquires the shared resource set for <paramref name="key"/>: reuses an active or retained set in memory, else
    /// loads the saved copy from <see cref="Store"/> when the store saves (unless <paramref name="skipSaved"/> is set or the saved
    /// copy left definitions out while there is now room for them), else invokes <paramref name="readFromServer"/> (K19).</summary>
    internal Task<ResourceSet> AcquireResourceAsync(ResourceKey key, Func<CancellationToken, Task<ObjectTable>> readFromServer,
        TimeSpan? limit = null, bool skipSaved = false, CancellationToken token = default) =>
        resources.AcquireSavedAsync(key, async readToken =>
        {
            if (!skipSaved)
            {
                await Store.WaitAsync(readToken).ConfigureAwait(false);
                if (Store.Saves)
                {
                    var loaded = Store.LoadResource(key, IndexFileLimits.FileBytes, readToken);
                    if (loaded.Value is { } saved)
                    {
                        var table = saved.Read.Table;
                        var recordBytes = table.Count * IndexMemory.RecordBytes + (table.Details?.Bytes ?? 0);
                        var needed = saved.Read.NeededBytes;
                        if (saved.Read.LeftOut == 0 || !HasRoomForLeftOutResource(recordBytes, needed))
                        {
                            Interlocked.Increment(ref resourceLoadedFromStore);
                            return saved.Read;
                        }
                        var targetBytes = needed > 0 ? needed : recordBytes;
                        if (EvictionEnabled && budget.Free < Limits.NamesReserveBytes + targetBytes)
                            EvictBytes(Limits.NamesReserveBytes + targetBytes - budget.Free, readToken);
                    }
                }
            }
            return new SavedResource(await readFromServer(readToken));
        }, limit, token);

    /// <summary>Takes this connection's share of the resource database's objects: the set another connection (or an earlier build,
    /// or the saved store) holds for the same fingerprint, or a new read. The reason it could not, as a value; the set held before stays then.</summary>
    private async Task<ObjectIndexSkip?> ReadResourceAsync(string connectionId, ServerProfile profile, State state, bool definitions, CancellationToken token)
    {
        using var budgetSource = CancellationTokenSource.CreateLinkedTokenSource(token);
        budgetSource.CancelAfter(Limits.DatabaseBudget);
        try
        {
            await using var connection = host.Connection(connectionId, null);
            await host.OpenAsync(connection, budgetSource.Token);
            var band = IndexRender(profile).Band;
            ResourceKey key;
            await using (var command = connection.CreateCommand())
            {
                command.CommandTimeout = 0;
                command.CommandText = ObjectSearchSql.Prologue + ObjectSearchSql.ResourceFingerprint;
                await using var rows = await command.ExecuteReaderAsync(budgetSource.Token);
                await rows.ReadAsync(budgetSource.Token);
                // Include the catalog shape in the resource key too. A resource has no database Sync to reject.
                var folded = SqlFingerprint.DigestOf([rows.IsDBNull(2) ? null : rows.GetInt64(2), rows.IsDBNull(3) ? null : rows.GetInt64(3), (long)SqlSync.Version, band]);
                key = new(profile.ProductVersion ?? profile.Major.ToString(CultureInfo.InvariantCulture), profile.EngineEdition, rows.GetInt64(0),
                    rows.IsDBNull(1) ? null : rows.GetDateTime(1), System.Buffers.Binary.BinaryPrimitives.ReadInt32LittleEndian(folded), definitions);
            }
            var retiredForRoom = false;
            if (state.Index.Resource is { } held && held.Key == key)
            {
                // The set this connection holds is current. One whose definitions were left out for memory is read again once
                // room above the names' reserve under the admission rule covers it, so raising the limit or freeing evictable
                // tiers brings them back; one another connection has already retired is exchanged for the newer set whatever the room.
                if (held.LeftOut == 0 || resources.Current(held) && !HasRoomForLeftOutResource(held.Bytes, held.NeededBytes)) return null;
                resources.Retire(held);
                retiredForRoom = true;
                var targetBytes = held.NeededBytes > 0 ? held.NeededBytes : held.Bytes;
                if (EvictionEnabled && budget.Free < Limits.NamesReserveBytes + targetBytes)
                    EvictBytes(Limits.NamesReserveBytes + targetBytes - budget.Free, budgetSource.Token);
            }
            // The shared read has its own connection and lifetime: other connections may wait for it, so stopping this build (or
            // disconnecting) stops only this wait, and the read ends only when every waiter has gone or its budget runs out.
            var readFromServer = false;
            async Task<ObjectTable> ReadFromServerAsync(CancellationToken readToken)
            {
                readFromServer = true;
                await using var own = host.Connection(connectionId, null);
                await host.OpenAsync(own, readToken);
                await using var command = own.CreateCommand();
                command.CommandTimeout = 0;
                command.CommandText = ObjectSearchSql.Prologue + ObjectSearchSql.ResourceObjects(definitions, band);
                await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, readToken);
                return await DatabaseReader.ReadResourceAsync(rows, definitions, Limits, readToken);
            }
            var set = await AcquireResourceAsync(key, ReadFromServerAsync, Limits.DatabaseBudget, skipSaved: retiredForRoom, token);
            if (!retiredForRoom && !readFromServer && set.LeftOut > 0 && resources.Current(set) && HasRoomForLeftOutResource(set.Bytes, set.NeededBytes))
            {
                resources.Retire(set);
                resources.Release(set);
                var targetBytes = set.NeededBytes > 0 ? set.NeededBytes : set.Bytes;
                if (EvictionEnabled && budget.Free < Limits.NamesReserveBytes + targetBytes)
                    EvictBytes(Limits.NamesReserveBytes + targetBytes - budget.Free, budgetSource.Token);
                set = await AcquireResourceAsync(key, ReadFromServerAsync, Limits.DatabaseBudget, skipSaved: true, token);
            }
            state.Index.PutResource(set);
            return null;
        }
        catch (Exception error) when (error is TimeoutException || error is OperationCanceledException or SqlException && budgetSource.IsCancellationRequested && !token.IsCancellationRequested)
        {
            return new(ResourceDatabase, "TIMEOUT", "Reading the system objects took longer than " + Limits.DatabaseBudget.TotalSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return new(ResourceDatabase, "CATALOG_ERROR", ExplorerErrors.From(error, ErrorPhase.Statement, "System objects", null).Message);
        }
    }

    private string Size => (Limits.MemoryBytes / (1024 * 1024)).ToString("N0", CultureInfo.InvariantCulture) + " MiB";
}

/// <summary>A build's skipped list in listing order whatever order its reads end in: the server's and the resource database's
/// entries first, then the databases by their place in the listing, at most <paramref name="capacity"/> of them, the first ones
/// listed, so which databases a status reports never depends on timing. Not thread safe: the state's gate guards it.</summary>
internal sealed class SkipList(int capacity)
{
    public const int Server = -2;
    public const int Resource = -1;
    /// <summary>SQL Server Agent's objects (read after the server's), listed first: a skip orders by this, not by when it was read.</summary>
    public const int Agent = -3;
    /// <summary>SSIS Catalog objects (read from SSISDB after Agent), listed with the server's fixed skips.</summary>
    public const int Ssis = -4;
    private readonly List<(int Order, ObjectIndexSkip Skip)> items = [];
    private int databases;

    /// <summary>Adds <paramref name="skip"/> at <paramref name="order"/> (a database's index in the listing, or <see cref="Server"/>
    /// or <see cref="Resource"/>); past the capacity, the database listed last gives way.</summary>
    public void Add(int order, ObjectIndexSkip skip)
    {
        var at = items.FindLastIndex(item => item.Order <= order) + 1;
        if (order >= 0)
        {
            if (databases >= capacity)
            {
                if (capacity <= 0 || order > items[^1].Order) return;
                items.RemoveAt(items.Count - 1);
            }
            else databases++;
        }
        items.Insert(Math.Min(at, items.Count), (order, skip));
    }

    public List<ObjectIndexSkip> ToList() => [.. items.Select(item => item.Skip)];

    /// <summary>Removes the skips at a fixed place (<see cref="Server"/>, <see cref="Agent"/>, <see cref="Ssis"/>) that <paramref name="match"/> picks: a
    /// check that reads the server again replaces what an earlier read reported there, rather than adding to it.</summary>
    public void RemoveFixed(int order, Func<ObjectIndexSkip, bool>? match = null) =>
        items.RemoveAll(item => item.Order == order && order < 0 && (match is null || match(item.Skip)));

    /// <summary>Removes a database's skips (a check read it again); the server's, Agent's, SSIS's and the resource database's stay.</summary>
    public void Remove(string database)
    {
        var removed = items.RemoveAll(item => item.Order >= 0 && item.Skip.Database == database && item.Skip.Agent is null && item.Skip.Ssis is null);
        databases -= removed;
    }
}

/// <summary>Reads the server batch (<see cref="ObjectSearchSql.Server"/>) or one database's batch (<see cref="ObjectSearchSql.Batch"/>)
/// into a <see cref="DatabaseIndex"/>, charging its records (<see cref="IndexMemory"/>) against the shared budget: first against
/// the share of the index it will replace (<paramref name="credit"/>), so a rebuild fits wherever the build before it did, then
/// against what is free. Names and definitions come from the <paramref name="pool"/>, one reference per distinct text per read,
/// so a text another database or connection holds costs only its slot. A read past the budget answers null; a definition past
/// it is left out. Children (columns, keys,
/// constraints, triggers, indexes, statistics, parameters) are kept only under a parent Object Explorer lists them below, and share
/// its strings; repeated names (schemas, common column names) are held once per read. A history table (and its children) names
/// the table whose history row lists it.</summary>
internal sealed class DatabaseReader(string database, ObjectIndexLimits limits, StringPool pool, DatabaseIndex? credit = null, IndexBuildLease? lease = null)
{
    /// <summary>The read's number as it began (<see cref="IndexStore.ReadNumber"/>), carried to what it makes.</summary>
    public long Number { get; init; }
    /// <summary>The slot version of the saved copy the read builds on, or -1.</summary>
    public int BuiltOnVersion { get; init; } = -1;
    /// <summary>Build coordinator lease held by this reader (for offline checks).</summary>
    internal IndexBuildLease? LeaseForChecks => lease;
    private readonly IndexBudget budget = pool.Budget;
    private long taken;
    private long pooledTaken;
    private long credited;
    private long creditLeft = credit?.Bytes ?? 0;
    /// <summary>What is left of a charge the read took over (<see cref="Adopt"/>): spent before the budget, as its own charge.</summary>
    private long adopted;
    /// <summary>Temporary reload/merge structures charged during Seed/ReadAsync and released when Partial or Abandon finishes (K22).</summary>
    private long tempCharged;
    /// <summary>Room (in bytes) this read needed when it came out cut or TOO_LARGE (D4).</summary>
    private long neededBytes;
    private long leftOutDefBytes;
    private int modules;
    private int cut;
    /// <summary>The part of <see cref="cut"/> left out whole below the names' reserve.</summary>
    private int leftOut;
    /// <summary>Room (in bytes) this read needed if cut or TOO_LARGE; 0 when read whole.</summary>
    public long NeededBytes => neededBytes;
    /// <summary>The objects read so far, and the pool's copy of each distinct text the read holds a reference to (its texts).</summary>
    private readonly ObjectTable.Builder objects = new();
    /// <summary>Rows waiting for the object that lists them: children for their parent, history tables for their table.</summary>
    private readonly List<(int At, int Owner, bool History)> pending = [];
    private readonly List<(int At, int Path)> synonymTargets = [];
    private char[] buffer = new char[Math.Min(limits.DefinitionChars, 64 * 1024)];
    /// <summary>Whether the read asked for definitions, and its database's case rule once read: kept on whatever it hands over.</summary>
    private bool definitionsRead = true;
    private bool? caseSensitive;
    private bool dottedI;
    /// <summary>The sys.objects rows the read listed (<see cref="SqlListing"/>), each with the entry it added (or -1); null where the
    /// batch's first result set has no checksum column (a read of another shape).</summary>
    private List<SqlListingRow>? listed;
    private bool listing = true;

    /// <summary>Keeps no listing of this read: nothing will compare it (no fingerprint, or nothing saved).</summary>
    public void ListNothing() => listing = false;
    /// <summary>A selective re-read's saved side (<see cref="Seed"/>), or null for a whole read.</summary>
    private Merge? merge;

    /// <summary>The listing the last <see cref="Partial"/> kept for the read's file, or null (none read, too large, or no room).</summary>
    public byte[]? Listing { get; private set; }

    /// <summary>The sys.objects rows the batch itself listed: a selective re-read's own (the checks count them).</summary>
    public int Listed { get; private set; }

    /// <summary>The raw rows each counted result set streamed and its texts' capped lengths, before any of the read's own filtering
    /// (the post-read check compares them with the committed ones).</summary>
    public SqlReadCounts Counts { get; } = new();

    /// <summary>The summed hashes of the listing the last <see cref="Partial"/> built (the batch's rows and the kept ones, by distinct
    /// id), or null where it built none: the post-read check compares them with the committed objects' (<see cref="SqlFingerprint.Objects"/>).</summary>
    public SqlHashSum? ObjectSums { get; private set; }

    /// <summary>What a selective re-read carries over from the saved read it replaces: flat arrays for saved entry -> object id
    /// and kept object id -> new entry (sorted for binary search; K22), plus what can only be set once the batch has read its own
    /// part (types, keys, a history table's table).</summary>
    private sealed class Merge(DatabaseIndex from, int[] savedIdByEntry, int[] keptIds, int[] keptEntries, long charge)
    {
        public readonly ObjectTable Table = from.Table;
        /// <summary>Saved entry index -> object id (0 for entries with no listing row).</summary>
        public readonly int[] SavedIdByEntry = savedIdByEntry;
        /// <summary>Kept object ids in strictly ascending order, parallel with <see cref="KeptEntries"/>.</summary>
        public readonly int[] KeptIds = keptIds;
        public readonly int[] KeptEntries = keptEntries;
        public int KeptCount;
        public readonly long Charge = charge;
        public readonly List<(int To, int From)> Typed = [];
        public readonly List<(int To, int From)> Keys = [];
        /// <summary>A kept history table and the object id of the table it is shown below.</summary>
        public readonly List<(int To, int ViaId)> Via = [];
        /// <summary>The saved listing's rows the read keeps, by their saved entries.</summary>
        public readonly List<SqlListingRow> Carried = [];

        public bool TryGetKept(int id, out int entry)
        {
            var at = Array.BinarySearch(KeptIds, 0, KeptCount, id);
            if (at >= 0 && KeptEntries[at] >= 0) { entry = KeptEntries[at]; return true; }
            entry = -1;
            return false;
        }
    }

    private bool TryGetId(Dictionary<int, int> byId, int id, out int at)
    {
        if (byId.TryGetValue(id, out at)) return true;
        if (merge is { } m && m.TryGetKept(id, out at)) return true;
        at = -1;
        return false;
    }

    /// <summary>A read past the budget.</summary>
    private sealed class TooLarge : Exception;

    /// <summary>Gives back what a failed read took, and what is left of a charge it took over; the share it would have replaced
    /// stays with its owner.</summary>
    public void Abandon()
    {
        pool.Release(objects.Texts);
        objects.Clear();
        listed = null;
        Listing = null;
        merge = null;
        budget.Release(taken + adopted + tempCharged);
        lease?.ReleaseBytes(taken + tempCharged + pooledTaken);
        taken = 0;
        pooledTaken = 0;
        adopted = 0;
        tempCharged = 0;
        credited = 0;
        creditLeft = 0;
    }

    /// <summary>
    /// Takes over <paramref name="bytes"/> the budget already holds for a read that is never held (a reload's loaded read, which
    /// this read re-reads in part and replaces): what the read charges comes from them first, as its own charge rather than as
    /// credit, so its read is never charged twice and nothing it holds goes uncharged. They stay charged while the loaded read is
    /// copied (<see cref="Seed"/>); what the read did not spend goes back with <see cref="ReleaseAdopted"/>, or with
    /// <see cref="Abandon"/>. The loaded read is then let go without its charge (<see cref="ConnectionIndex.Disown"/>).
    /// </summary>
    public void Adopt(long bytes) => adopted += Math.Max(0, bytes);

    /// <summary>Gives back what is left of the charge <see cref="Adopt"/> took over, once the read it paid for is held.</summary>
    public void ReleaseAdopted()
    {
        budget.Release(adopted);
        adopted = 0;
    }

    private void RecordNeed(long bytes)
    {
        if (bytes > neededBytes) neededBytes = bytes;
    }

    /// <summary>Records the room needed after a charge of <paramref name="missingBytes"/> fails (causing TOO_LARGE and abandoning
    /// <see cref="taken"/> + <see cref="pooledTaken"/> + <see cref="adopted"/> + <see cref="tempCharged"/>), matching
    /// <see cref="IndexBuildCoordinator.AvailableRoomForRetry"/>.</summary>
    private void RecordFailureNeed(long missingBytes)
    {
        missingBytes = Math.Max(1, missingBytes);
        RecordNeed(taken + pooledTaken + credited + adopted + tempCharged + missingBytes);
    }

    /// <summary>Records the room needed when this read is held with definitions left out, matching
    /// <see cref="IndexBuildCoordinator.AvailableRoomForRetry"/> (pooled texts remain in StringPool and are reused for free unless
    /// the whole unit exceeds Limit / 2).</summary>
    private void RecordHeldNeed(long missingBytes)
    {
        missingBytes = Math.Max(1, missingBytes);
        var heldNeed = taken + credited + missingBytes;
        var totalUnitBytes = taken + pooledTaken + credited + missingBytes;
        RecordNeed(totalUnitBytes > limits.MemoryBytes / 2 ? totalUnitBytes : heldNeed);
    }

    /// <summary>Charges temporary reload/merge structures (K22) to the build without adding to <see cref="taken"/>.</summary>
    private bool TryChargeTemp(long bytes)
    {
        if (bytes <= 0) return true;
        if (lease is not null)
        {
            if (!lease.TryChargeBudget(bytes, 0, allowOutgrow: true)) { RecordFailureNeed(bytes); return false; }
        }
        else if (!budget.TryTake(bytes, 0))
        {
            RecordFailureNeed(bytes);
            return false;
        }
        tempCharged += bytes;
        return true;
    }

    private void ReleaseTemp(long bytes)
    {
        if (bytes <= 0) return;
        var drop = Math.Min(bytes, tempCharged);
        tempCharged -= drop;
        budget.Release(drop);
        lease?.ReleaseBytes(drop);
    }

    /// <summary>Charges <paramref name="bytes"/> to the credit, then to a charge taken over, else to the budget (and build lease
    /// when present) when that leaves <paramref name="keepFree"/> free.</summary>
    private bool TryCharge(long bytes, long keepFree, bool allowOutgrow = true, bool recordNeed = true)
    {
        if (creditLeft >= bytes) { creditLeft -= bytes; credited += bytes; return true; }
        if (adopted >= bytes) { adopted -= bytes; taken += bytes; return true; }
        if (lease is not null)
        {
            if (!lease.TryChargeBudget(bytes, keepFree, allowOutgrow)) { if (recordNeed) RecordFailureNeed(bytes); return false; }
        }
        else if (!budget.TryTake(bytes, keepFree))
        {
            if (recordNeed) RecordFailureNeed(bytes);
            return false;
        }
        taken += bytes;
        return true;
    }

    /// <summary>Whether the read holds anything (a read that failed part way keeps it).</summary>
    public bool Any => objects.Count > 0;

    /// <summary>What the read holds so far, as an index: rows still waiting for the object that lists them are left out.</summary>
    public DatabaseIndex Partial()
    {
        foreach (var (at, _, _) in pending) objects.Remove(at);
        pending.Clear();
        var table = objects.Build();
        // A text a detail child and a definition both name, and no Names entry (a computed column's expression equal to a
        // column's type name), is held in both ranges: each slot holds its own reference (the pool's second costs nothing) and
        // is charged, past the limit if it must, since a read part way through gives back nothing it has already read.
        if (objects.Duplicated is { Count: > 0 } duplicated)
        {
            var slots = duplicated.Count * IndexMemory.SlotBytes;
            if (!TryCharge(slots, 0, allowOutgrow: false, recordNeed: false)) { budget.Force(slots); taken += slots; }
            foreach (var text in duplicated) pool.TryAcquire(text, force: true);
        }
        Listing = KeptListing();
        if (merge is not null)
        {
            ReleaseTemp(merge.Charge);
            merge = null;
        }
        if (leftOut > 0) RecordHeldNeed(leftOutDefBytes);
        var index = new DatabaseIndex(database, table, taken + credited, modules, cut, credited, credited > 0 ? credit : null, pooled: true)
        {
            Number = Number, BuiltOnVersion = BuiltOnVersion,
            ListingCharge = Listing?.Length ?? 0,
            // A read that failed part way (KeepPartial) says what it read as much as a whole one.
            DefinitionsLeftOut = !definitionsRead, CaseSensitive = caseSensitive, DottedI = dottedI, LeftOut = leftOut,
            NeededBytes = leftOut > 0 ? neededBytes : 0
        };
        pool.AddNamesRefs(index.NamesPooled.AsSpan(0, index.PooledNamesCount));
        objects.Clear();
        taken = 0;
        pooledTaken = 0;
        credited = 0;
        creditLeft = 0;
        return index;
    }

    /// <summary>The listing of the table just built: the batch's rows, then the saved rows a selective re-read kept, each with the
    /// entry it is now; charged to the read, and left out (null) when it does not fit or is too large for a file.</summary>
    private byte[]? KeptListing()
    {
        if (listed is null) return null;
        Listed = listed.Count;
        var rows = new List<SqlListingRow>(listed.Count + (merge?.Carried.Count ?? 0));
        var ids = new HashSet<int>();
        foreach (var row in listed)
            if (ids.Add(row.Id)) rows.Add(row with { Entry = row.Entry < 0 ? -1 : objects.BuiltAt(row.Entry) });
        if (merge is not null)
            foreach (var row in merge.Carried)
                if (ids.Add(row.Id)) rows.Add(row with { Entry = row.Entry < 0 ? -1 : objects.BuiltAt(row.Entry) });
        listed = null;
        var sums = new SqlHashSum(0, 0, 0);
        foreach (var row in rows) sums = sums.Add(row.Checksum);
        ObjectSums = sums;
        if (SqlListing.ToBytes(rows) is not { } bytes || !TryCharge(bytes.Length, 0, allowOutgrow: false, recordNeed: false)) return null;
        return bytes;
    }

    /// <summary>
    /// Makes this read a selective re-read of <paramref name="from"/> (loaded from the saved index, its sorted listing view
    /// <paramref name="saved"/>): every top-level object <paramref name="keeps"/> accepts is copied with its children, its
    /// definition, its type and key details and the table a history table is shown below, charged as the batch's own rows are;
    /// then <see cref="ReadAsync"/> reads the batch's part (<see cref="ObjectSearchSql.Batch"/>'s only) beside them. Uses flat
    /// CSR parent-offset arrays and sorted id arrays (binary-searched) charged to the build (K22).
    /// </summary>
    public bool Seed(DatabaseIndex from, SqlListingView saved, Func<int, bool> keeps)
    {
        var table = from.Table;
        var count = table.Count;
        long csrCharge = 0;
        long mergeCharge = 0;
        try
        {
            // Flat CSR parent-offset arrays (offsets[count + 1], writePos[count], childEntries[childTotal]) + moved[count].
            var childTotal = 0;
            for (var at = 0; at < count; at++)
                if (table.Parent(at) >= 0) childTotal++;
            csrCharge = ((long)count + 1 + count + childTotal + count) * sizeof(int);
            if (!TryChargeTemp(csrCharge)) throw new TooLarge();
            var offsets = new int[count + 1];
            for (var at = 0; at < count; at++)
                if (table.Parent(at) is var parent and >= 0) offsets[parent + 1]++;
            for (var at = 0; at < count; at++) offsets[at + 1] += offsets[at];
            var childEntries = new int[childTotal];
            var writePos = new int[count];
            Array.Copy(offsets, writePos, count);
            for (var at = 0; at < count; at++)
                if (table.Parent(at) is var parent and >= 0) childEntries[writePos[parent]++] = at;
            var moved = new int[count];
            Array.Fill(moved, -1);

            // Saved entry -> object id array, plus kept (id, entry) arrays (kept in ascending id order from saved).
            var keptCount = 0;
            for (var i = 0; i < saved.Count; i++)
            {
                var row = saved[i];
                if (keeps(row.Id) && row.Entry >= 0) keptCount++;
            }
            mergeCharge = ((long)count + keptCount * 2L) * sizeof(int);
            if (!TryChargeTemp(mergeCharge)) throw new TooLarge();
            var savedIdByEntry = new int[count];
            for (var i = 0; i < saved.Count; i++)
            {
                var row = saved[i];
                if (row.Entry >= 0) savedIdByEntry[row.Entry] = row.Id;
            }
            var keptIds = new int[keptCount];
            var keptEntries = new int[keptCount];
            var seed = new Merge(from, savedIdByEntry, keptIds, keptEntries, mergeCharge);
            merge = seed;

            // saved is already strictly ordered by row.Id.
            for (var i = 0; i < saved.Count; i++)
            {
                var row = saved[i];
                if (row.Entry < 0 || table.Parent(row.Entry) >= 0 || !keeps(row.Id)) continue;
                var to = Copy(table, row.Entry);
                moved[row.Entry] = to;
                if (table.Via(row.Entry) is var via and >= 0) seed.Via.Add((to, savedIdByEntry[via]));
                var start = offsets[row.Entry];
                var end = offsets[row.Entry + 1];
                for (var k = start; k < end; k++)
                {
                    var child = childEntries[k];
                    var copied = Copy(table, child);
                    objects.Attach(copied, to, table.System(child));
                    moved[child] = copied;
                }
            }
            var keptAt = 0;
            for (var i = 0; i < saved.Count; i++)
            {
                var row = saved[i];
                if (!keeps(row.Id)) continue;
                var dest = row.Entry >= 0 ? moved[row.Entry] : -1;
                if (dest >= 0)
                {
                    keptIds[keptAt] = row.Id;
                    keptEntries[keptAt] = dest;
                    keptAt++;
                }
                seed.Carried.Add(row with { Entry = dest });
            }
            seed.KeptCount = keptAt;
            return true;
        }
        catch (TooLarge)
        {
            Abandon();
            return false;
        }
        finally
        {
            // Flat CSR arrays and moved[] are no longer needed once Seed finishes.
            if (csrCharge > 0 && tempCharged > 0) ReleaseTemp(csrCharge);
        }
    }

    /// <summary>Copies the saved entry <paramref name="from"/> (a kept object or one of its children) into the read: its names, its
    /// definition (left out, and counted, where the pool refuses it below the names' reserve) and, for later, its details.</summary>
    private int Copy(ObjectTable table, int from)
    {
        var name = Intern(table.Name(from));
        var schema = table.Schema(from) is { } held ? Intern(held) : null;
        var at = Add(new IndexedObject(table.Kind(from), table.Folder(from), schema, name, Modified: table.Modified(from), System: table.System(from), Subtype: table.Subtype(from)));
        if (table.StoredDefinition(from) is { } stored)
        {
            var reserve = limits.NamesReserveBytes;
            var reserved = lease?.ReservedRemaining ?? 0;
            var allowOutgrow = lease is { ReadAlone: false } && budget.Free + reserved + lease.OtherActiveBuildBytes >= reserve;
            var copy = stored is PackedText packed ? (object?)Pooled(packed, reserve, allowOutgrow, recordNeed: false) : Pooled((string)stored, reserve, allowOutgrow, recordNeed: false);
            if (copy is null) { cut++; leftOut++; leftOutDefBytes += StringPool.Cost(stored) + IndexMemory.SlotBytes; }
            else
            {
                modules++;
                if (table.DefinitionCut(from)) cut++;
                objects.SetDefinition(at, copy, table.DefinitionCut(from));
            }
        }
        if (table.SynonymTarget(from) is { } path) synonymTargets.Add((at, objects.Id(Intern(path))));
        else if (table.Typed(from) is not null) merge!.Typed.Add((at, from));
        if (table.KeyColumns(from).Length > 0 || table.Details?.KeyFlags(from) is > 0) merge!.Keys.Add((at, from));
        return at;
    }

    /// <summary>Gives the kept entries the types the batch's types result set numbers now (by user_type_id; one no longer there is
    /// left out).</summary>
    private void CarryTyped(Dictionary<int, ushort> types)
    {
        if (merge is null) return;
        foreach (var (to, from) in merge.Typed)
        {
            if (merge.Table.Typed(from) is not { } typed || !types.TryGetValue(typed.UserTypeId, out var type)) continue;
            Charge(objects.Details.TypedBytes);
            objects.Details.SetTyped(to, type, typed.MaxLength, typed.Precision, typed.Scale, typed.Ordinal, typed.Flags,
                typed.ColumnFlags, typed.GeneratedAlwaysType, typed.Collation is null ? -1 : objects.Id(Intern(typed.Collation)));
        }
    }

    /// <summary>Gives the kept indexes and keys their columns, and a kept foreign key the table it references as the read holds it
    /// now (a kept one or one the batch read again; -1 when it holds none).</summary>
    private void CarryKeys(Dictionary<int, int> byId)
    {
        if (merge is null) return;
        foreach (var (to, from) in merge.Keys)
        {
            var referenced = merge.Table.Referenced(from);
            var id = referenced >= 0 && referenced < merge.SavedIdByEntry.Length ? merge.SavedIdByEntry[referenced] : 0;
            var target = id != 0 && TryGetId(byId, id, out var at) && !objects.Removed(at) && objects.Kind(at) == "table" ? at : -1;
            Charge(objects.Details.KeyBytes);
            objects.Details.StartKey(to, target, merge.Table.Details!.KeyFlags(from));
            foreach (var column in merge.Table.KeyColumns(from))
            {
                Charge(IndexMemory.KeyColumnBytes);
                objects.Details.AddKeyColumn(column.Column, column.Referenced, column.Flags);
            }
        }
    }

    /// <summary>The database's index, or null when it does not fit in the budget. Without
    /// <paramref name="children"/> the batch has no column, index, statistics or parameter result sets.</summary>
    public async Task<DatabaseIndex?> ReadAsync(DbDataReader reader, bool definitions, CancellationToken token, bool children = true)
    {
        definitionsRead = definitions;
        try
        {
            var byId = new Dictionary<int, int>();
            listed = listing && reader.FieldCount > 9 ? [] : null;
            while (await reader.ReadAsync(token))
            {
                var id = reader.GetInt32(0);
                var schema = Intern(reader.GetString(1));
                var name = Intern(reader.GetString(2));
                var type = reader.GetString(3).TrimEnd();
                var modified = reader.GetDateTime(4);
                var parent = reader.GetInt32(5);
                var system = reader.GetBoolean(6);
                var variant = reader.GetByte(7);
                var current = reader.IsDBNull(8) ? 0 : reader.GetInt32(8);
                var checksum = listed is null || reader.IsDBNull(9) ? 0 : Convert.ToInt64(reader.GetValue(9), CultureInfo.InvariantCulture);
                var entry = -1;
                if (ChildOf(type, parent) is { } child)
                {
                    // Its parent may come later in id order, or be a table type (read next): placed once every parent is read.
                    byId[id] = entry = Add(new(child.Kind, child.Folder, null, name, Modified: modified, Subtype: child.Subtype));
                    pending.Add((byId[id], parent, false));
                }
                else if (Map(type, schema, name, modified, system, variant) is { } item)
                {
                    byId[id] = entry = Add(item);
                    if (type == "SN" && children && reader.FieldCount > 10 && !reader.IsDBNull(10)
                        && reader.GetString(10) is { Length: > 0 and <= 1035 } path)
                        synonymTargets.Add((entry, objects.Id(Intern(path))));
                    if (variant is 6 or 7) pending.Add((byId[id], current, true));
                }
                listed?.Add(new(id, parent, modified.Ticks, checksum, entry));
            }
            await reader.NextResultAsync(token);
            while (await reader.ReadAsync(token))
            {
                reader.GetInt32(0);
                var schema = Intern(reader.GetString(1));
                var name = Intern(reader.GetString(2));
                var table = reader.GetBoolean(3);
                var assembly = reader.GetBoolean(4);
                var at = Add(table ? new("tableType", "userDefinedTableTypes", schema, name) : new("type", assembly ? "userDefinedTypes" : "userDefinedDataTypes", schema, name, Subtype: assembly ? "clr" : "alias"));
                if (!reader.IsDBNull(5)) byId[reader.GetInt32(5)] = at;
            }
            Place(byId);
            await reader.NextResultAsync(token);
            while (await reader.ReadAsync(token))
            {
                var code = reader.GetString(0);
                var schema = reader.IsDBNull(1) ? null : Intern(reader.GetString(1));
                var name = Intern(reader.GetString(2));
                DateTime? modified = reader.IsDBNull(3) ? null : reader.GetDateTime(3);
                var system = reader.GetBoolean(4);
                if (Named(code) is var (kind, folder)) Add(new(kind, folder, schema, name, Modified: modified, System: system));
            }
            await reader.NextResultAsync(token);
            while (await reader.ReadAsync(token))
            {
                var id = reader.GetInt32(0);
                byId[id] = Add(new("databaseTrigger", "databaseTriggers", null, Intern(reader.GetString(1)), Modified: reader.GetDateTime(2), System: reader.GetBoolean(3)));
            }
            await reader.NextResultAsync(token);
            // A batch of today's shape returns each text's length before it.
            var guideLength = definitions && reader.FieldCount > 3;
            while (await reader.ReadAsync(token))
            {
                Counts.PlanGuides++;
                var name = Intern(reader.GetString(0));
                var modified = reader.GetDateTime(1);
                if (guideLength) Counts.PlanGuideBytes += Length(reader, 2);
                var (text, longer) = definitions ? Text(reader, guideLength ? 3 : 2) : (None, false);
                var guide = Add(new IndexedObject("planGuide", "planGuides", null, name, Modified: modified));
                if (text is not null) objects.SetDefinition(guide, text, longer);
            }
            if (children)
            {
                await reader.NextResultAsync(token);
                var types = await ReadTypes(reader, objects, Intern, Charge, token);
                await Columns(reader, byId, types, definitions, token);
                var indexes = await Indexes(reader, byId, token);
                await Children(reader, byId, "statistic", "statistics", false, token);
                await Parameters(reader, byId, types, token);
                await Keys(reader, byId, indexes, token);
                CarryKeys(byId);
            }
            await Definitions(reader, byId, definitions, token);
            // The last result set (ObjectSearchSql.CaseSensitive): absent from a batch that stopped short, which leaves it unknown.
            // Best-effort: the objects are all read by now, so a probe that fails leaves the case rule unknown rather than losing
            // them (a stop the caller asked for still stops).
            try
            {
                if (await reader.NextResultAsync(token) && await reader.ReadAsync(token))
                {
                    caseSensitive = reader.GetBoolean(0);
                    dottedI = reader.FieldCount > 1 && reader.GetBoolean(1);
                }
            }
            catch (Exception error) when (error is DbException or InvalidOperationException && !token.IsCancellationRequested)
            {
                caseSensitive = null;
                dottedI = false;
            }
            return Partial();
        }
        catch (TooLarge)
        {
            Abandon();
            return null;
        }
    }

    /// <summary>Gives each waiting row the object that lists it, once every table and table type is read: a history table its
    /// table (whose history row Object Explorer shows it as), then a child its parent. A row whose owner the login cannot see, or
    /// whose owner lists no such folder, is left out.</summary>
    private void Place(Dictionary<int, int> byId)
    {
        int Owner(int id) => id != 0 && TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1;
        // A kept history table is shown below its table as the read holds it now, kept or read again; with neither, it goes.
        if (merge is not null)
            foreach (var (to, via) in merge.Via)
            {
                if (Owner(via) is var table and >= 0 && objects.Kind(table) == "table") objects.SetVia(to, table);
                else objects.Remove(to);
            }
        foreach (var (at, owner, history) in pending)
        {
            if (!history) continue;
            if (Owner(owner) is var table and >= 0 && objects.Kind(table) == "table") objects.SetVia(at, table);
            else objects.Remove(at);
        }
        foreach (var (at, owner, history) in pending)
        {
            if (history) continue;
            if (Owner(owner) is var parent and >= 0 && Lists(objects.Kind(at), parent)) objects.Attach(at, parent, objects.System(parent));
            else objects.Remove(at);
        }
        pending.Clear();
    }

    /// <summary>Whether Object Explorer lists a <paramref name="kind"/> child below the read's object at <paramref name="parent"/>
    /// (as <see cref="Child"/> decides for a record).</summary>
    private bool Lists(string kind, int parent) =>
        objects.HasSchema(parent) && objects.Folder(parent) != "functions" && Lists(kind, objects.Kind(parent), objects.Subtype(parent));

    /// <summary>The definitions result set: each kept with its object (a module, a constraint, a trigger).</summary>
    private async Task Definitions(DbDataReader reader, Dictionary<int, int> byId, bool definitions, CancellationToken token)
    {
        if (!definitions || !await reader.NextResultAsync(token)) return;
        var length = reader.FieldCount > 2;
        while (await reader.ReadAsync(token))
        {
            Counts.Definitions++;
            var id = reader.GetInt32(0);
            if (length) Counts.DefinitionBytes += Length(reader, 1);
            if (!TryGetId(byId, id, out var at) || objects.Removed(at)) continue;
            var (text, longer) = Text(reader, length ? 2 : 1);
            if (text is not null) objects.SetDefinition(at, text, longer);
        }
    }

    /// <summary>Charges <paramref name="bytes"/> of details; a read past the budget stops (and is read again without children).</summary>
    private void Charge(long bytes)
    {
        if (!TryCharge(bytes, 0)) throw new TooLarge();
    }

    /// <summary>A text's capped length as the batch returns it before the text (<see cref="ObjectSearchSql.Length"/>; 0 for NULL).</summary>
    private static long Length(DbDataReader reader, int ordinal) => reader.IsDBNull(ordinal) ? 0 : Convert.ToInt64(reader.GetValue(ordinal), CultureInfo.InvariantCulture);

    /// <summary>A catalog int that the details hold in 16 bits (column_id, parameter_id), clamped.</summary>
    private static short Short(int value) => (short)Math.Clamp(value, short.MinValue, short.MaxValue);

    /// <summary>The types result set (<see cref="ObjectSearchSql.Types"/>, the reader on it): each type's index in the table's
    /// details by user_type_id. Names go through <paramref name="intern"/>, each type is charged through <paramref name="charge"/>.</summary>
    internal static async Task<Dictionary<int, ushort>> ReadTypes(DbDataReader reader, ObjectTable.Builder objects, Func<string, string> intern, Action<long> charge, CancellationToken token)
    {
        var types = new Dictionary<int, ushort>();
        while (await reader.ReadAsync(token))
        {
            var id = reader.GetInt32(0);
            var schema = reader.GetString(1);
            var name = reader.GetString(2);
            var system = reader.GetByte(3);
            var userDefined = reader.GetBoolean(4);
            var table = reader.GetBoolean(5);
            if (objects.Details.TypeCount > ushort.MaxValue) continue;
            charge(IndexMemory.TypeBytes);
            var held = intern(name);
            var heldSchema = userDefined ? intern(schema) : null;
            types[id] = objects.Details.AddType(objects.Id(held), heldSchema is null ? -1 : objects.Id(heldSchema), id, system, userDefined, table);
        }
        return types;
    }

    private readonly record struct TypedRow(int Type, short Length, byte Precision, byte Scale, short Ordinal, TypedFlags Flags,
        SqlColumnFlags ColumnFlags = 0, byte? GeneratedAlwaysType = null, string? Collation = null);

    /// <summary>Size of the fixed part of a column row, before optional computed text. Older rows may lack
    /// visibility, generation and collation. Never interpret a definition or its length as a catalog flag.</summary>
    private static int ColumnFields(DbDataReader reader)
    {
        if (reader.FieldCount < 14 || reader.GetFieldType(12) != typeof(bool) || reader.GetFieldType(13) != typeof(bool)) return 12;
        return reader.FieldCount >= 17 && reader.GetFieldType(14) == typeof(byte) && reader.GetFieldType(15) == typeof(bool)
            && reader.GetFieldType(16) == typeof(string) ? 17 : 14;
    }

    /// <summary>Read <see cref="ObjectSearchSql.TypedColumns"/> or <see cref="ObjectSearchSql.TypedParameters"/>
    /// in sequential order. Unknown bits stay distinct from known false values.</summary>
    private static TypedRow ReadTyped(DbDataReader reader, bool parameter, int columnFields = 0)
    {
        if (parameter)
        {
            var output = reader.GetBoolean(2);
            var ordinal = Short(reader.GetInt32(3));
            var type = reader.GetInt32(4);
            var (length, precision, scale) = (reader.GetInt16(5), reader.GetByte(6), reader.GetByte(7));
            var readOnly = !reader.IsDBNull(8) && reader.GetBoolean(8);
            var parameterFlags = (output ? TypedFlags.Output : 0) | (readOnly ? TypedFlags.ReadOnly : 0);
            if (!reader.IsDBNull(9)) (length, parameterFlags) = (Short(reader.GetInt32(9)), parameterFlags | TypedFlags.Dimensions);
            return new(type, length, precision, scale, ordinal, parameterFlags);
        }
        var column = Short(reader.GetInt32(2));
        var columnType = reader.GetInt32(3);
        var (columnLength, columnPrecision, columnScale) = (reader.GetInt16(4), reader.GetByte(5), reader.GetByte(6));
        var known = reader.IsDBNull(7) ? SqlColumnFlags.None : SqlColumnFlags.NullableKnown;
        var flags = (known != 0 && reader.GetBoolean(7) ? TypedFlags.Nullable : 0) | (reader.GetBoolean(8) ? TypedFlags.Identity : 0)
            | (reader.GetBoolean(9) ? TypedFlags.Computed : 0) | (reader.GetBoolean(10) ? TypedFlags.Default : 0);
        // A vector column's length is its dimensions (TypedDetail.MaxLength): its bytes depend on its base type.
        if (!reader.IsDBNull(11)) (columnLength, flags) = (Short(reader.GetInt32(11)), flags | TypedFlags.Dimensions);
        if (columnFields >= 14)
        {
            if (!reader.IsDBNull(12))
            {
                known |= SqlColumnFlags.HiddenKnown;
                if (reader.GetBoolean(12)) flags |= TypedFlags.Hidden;
            }
            if (!reader.IsDBNull(13))
            {
                known |= SqlColumnFlags.ColumnSetKnown;
                if (reader.GetBoolean(13)) flags |= TypedFlags.ColumnSet;
            }
        }
        byte? generated = null;
        string? collation = null;
        if (columnFields >= 17)
        {
            if (!reader.IsDBNull(14))
            {
                known |= SqlColumnFlags.GeneratedKnown;
                generated = reader.GetByte(14);
            }
            if (!reader.IsDBNull(15))
            {
                known |= SqlColumnFlags.SparseKnown;
                if (reader.GetBoolean(15)) known |= SqlColumnFlags.Sparse;
            }
            if (!reader.IsDBNull(16)) collation = reader.GetString(16);
        }
        return new(columnType, columnLength, columnPrecision, columnScale, column, flags, known, generated, collation);
    }

    /// <summary>Gives the entry at <paramref name="at"/> its type, when the types result set listed it.</summary>
    private void SetTyped(int at, Dictionary<int, ushort> types, TypedRow typed)
    {
        if (!types.TryGetValue(typed.Type, out var type)) return;
        Charge(objects.Details.TypedBytes);
        objects.Details.SetTyped(at, type, typed.Length, typed.Precision, typed.Scale, typed.Ordinal, typed.Flags,
            typed.ColumnFlags, typed.GeneratedAlwaysType, typed.Collation is null ? -1 : objects.Id(Intern(typed.Collation)));
    }

    /// <summary>The columns result set: each column Object Explorer lists kept under its parent with its type (and a computed
    /// column's expression).</summary>
    private async Task Columns(DbDataReader reader, Dictionary<int, int> byId, Dictionary<int, ushort> types, bool definition, CancellationToken token)
    {
        await reader.NextResultAsync(token);
        var last = int.MinValue;
        var parent = -1;
        var baseCols = ColumnFields(reader);
        // A pre-visibility row has no column proofs or accompanying status fields. Preserve that layout when
        // reading legacy batches, including their memory charge. A selective read must retain any carried facts.
        objects.Details.IncludeSqlMetadata = baseCols >= 14 || merge?.Table.Details?.HasSqlMetadata == true || synonymTargets.Count > 0;
        if (types.TryGetValue(231, out var nvarchar))
            foreach (var (at, path) in synonymTargets)
            {
                Charge(objects.Details.TypedBytes);
                objects.Details.SetSynonymTarget(at, nvarchar, path);
            }
        CarryTyped(types);
        var hasLength = definition && reader.FieldCount > baseCols + 1;
        var expression = hasLength ? baseCols + 1 : baseCols;
        while (await reader.ReadAsync(token))
        {
            Counts.Columns++;
            var id = reader.GetInt32(0);
            var name = reader.GetString(1);
            var typed = ReadTyped(reader, parameter: false, baseCols);
            // Read before any row is skipped, so the sum never depends on the read's own filtering.
            if (hasLength) Counts.ColumnBytes += Length(reader, baseCols);
            if (id != last) { last = id; parent = TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1; }
            if (parent < 0 || name.Length == 0) continue;
            var held = Intern(name);
            if (!Lists("column", parent)) continue;
            var (text, longer) = definition && !reader.IsDBNull(expression) ? Text(reader, expression) : (None, false);
            var child = Add(new("column", "columns", null, held));
            objects.Attach(child, parent, objects.System(parent));
            if (text is not null) objects.SetDefinition(child, text, longer);
            SetTyped(child, types, typed);
        }
    }

    private static SqlKeyFlags ReadStatus(DbDataReader reader, bool foreign)
    {
        // Each status needs all three fields. A missing parent in the FK join must not imply a trusted key.
        if (reader.FieldCount < 7 || reader.IsDBNull(4)) return SqlKeyFlags.Unknown;
        var first = reader.GetBoolean(4);
        if (reader.IsDBNull(5)) return SqlKeyFlags.Unknown;
        var disabled = reader.GetBoolean(5);
        if (reader.IsDBNull(6)) return SqlKeyFlags.Unknown;
        var last = reader.GetBoolean(6);
        return (disabled ? SqlKeyFlags.Disabled : 0) | (foreign
            ? SqlKeyFlags.ForeignKey | (first ? SqlKeyFlags.NotTrusted : 0) | (last ? SqlKeyFlags.NotForReplication : 0)
            : SqlKeyFlags.Index | (first ? SqlKeyFlags.Unique : 0) | (last ? SqlKeyFlags.Filtered : 0));
    }

    /// <summary>The indexes result set: each index kept under its parent, by (object id, index_id) for its columns.</summary>
    private async Task<Dictionary<(int, int), (int At, SqlKeyFlags Status)>> Indexes(DbDataReader reader, Dictionary<int, int> byId, CancellationToken token)
    {
        await reader.NextResultAsync(token);
        var indexes = new Dictionary<(int, int), (int At, SqlKeyFlags Status)>();
        var last = int.MinValue;
        var parent = -1;
        while (await reader.ReadAsync(token))
        {
            Counts.Indexes++;
            var id = reader.GetInt32(0);
            var name = reader.GetString(1);
            var subtype = ExplorerLabels.IndexSubtype(reader.GetByte(2));
            var indexId = reader.GetInt32(3);
            if (id != last) { last = id; parent = TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1; }
            if (parent < 0 || name.Length == 0) continue;
            var held = Intern(name);
            if (!Lists("index", parent)) continue;
            var child = Add(new("index", "indexes", null, held, Subtype: subtype));
            objects.Attach(child, parent, objects.System(parent));
            indexes[(id, indexId)] = (child, ReadStatus(reader, foreign: false));
        }
        return indexes;
    }

    /// <summary>The parameters result set: each parameter kept under its procedure or function with its type; a scalar function's
    /// return (parameter 0) types the function itself.</summary>
    private async Task Parameters(DbDataReader reader, Dictionary<int, int> byId, Dictionary<int, ushort> types, CancellationToken token)
    {
        await reader.NextResultAsync(token);
        var last = int.MinValue;
        var parent = -1;
        while (await reader.ReadAsync(token))
        {
            Counts.Parameters++;
            var id = reader.GetInt32(0);
            var name = reader.GetString(1);
            var typed = ReadTyped(reader, parameter: true);
            if (id != last) { last = id; parent = TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1; }
            if (parent < 0) continue;
            if (typed.Ordinal == 0)
            {
                if (objects.Kind(parent) == "function" && Lists("parameter", parent)) SetTyped(parent, types, typed);
                continue;
            }
            if (name.Length == 0) continue;
            var held = Intern(name);
            if (!Lists("parameter", parent)) continue;
            var child = Add(new("parameter", "parameters", null, held, Subtype: (typed.Flags & TypedFlags.Output) != 0 ? "output" : "input"));
            objects.Attach(child, parent, objects.System(parent));
            SetTyped(child, types, typed);
        }
    }

    /// <summary>The key metadata result sets: each kept index's columns in key order (included ones last), each primary or unique
    /// key's index (whose columns it shares), and each foreign key's column pairs with the table it references.</summary>
    private async Task Keys(DbDataReader reader, Dictionary<int, int> byId, Dictionary<(int, int), (int At, SqlKeyFlags Status)> indexes, CancellationToken token)
    {
        int Kept(int id) => TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1;
        await reader.NextResultAsync(token);
        var items = new Dictionary<int, int>();
        var last = (int.MinValue, int.MinValue);
        var open = false;
        while (await reader.ReadAsync(token))
        {
            Counts.IndexColumns++;
            var index = (reader.GetInt32(0), reader.GetInt32(1));
            var column = Short(reader.GetInt32(2));
            var flags = (!reader.IsDBNull(3) && reader.GetBoolean(3) ? KeyColumnFlags.Descending : 0) | (!reader.IsDBNull(4) && reader.GetBoolean(4) ? KeyColumnFlags.Included : 0);
            if (index != last)
            {
                last = index;
                open = indexes.TryGetValue(index, out var entry) && !objects.Removed(entry.At);
                if (open)
                {
                    Charge(objects.Details.KeyBytes);
                    items[entry.At] = objects.Details.StartKey(entry.At, -1, entry.Status);
                }
            }
            if (!open) continue;
            Charge(IndexMemory.KeyColumnBytes);
            objects.Details.AddKeyColumn(column, 0, flags);
        }
        // An index with no visible columns can report status, but cannot prove a key shape.
        foreach (var (at, status) in indexes.Values)
        {
            if (status == SqlKeyFlags.Unknown || objects.Removed(at) || items.ContainsKey(at)) continue;
            Charge(objects.Details.KeyBytes);
            items[at] = objects.Details.StartKey(at, -1, status);
        }
        await reader.NextResultAsync(token);
        while (await reader.ReadAsync(token))
        {
            var key = Kept(reader.GetInt32(0));
            var index = (reader.GetInt32(1), reader.IsDBNull(2) ? -1 : reader.GetInt32(2));
            if (key < 0 || !indexes.TryGetValue(index, out var entry) || !items.TryGetValue(entry.At, out var item)) continue;
            Charge(objects.Details.KeyBytes);
            objects.Details.ShareKey(key, item);
        }
        await reader.NextResultAsync(token);
        var lastKey = int.MinValue;
        open = false;
        while (await reader.ReadAsync(token))
        {
            Counts.ForeignKeyColumns++;
            var id = reader.GetInt32(0);
            var column = Short(reader.GetInt32(1));
            var referenced = reader.GetInt32(2);
            var other = Short(reader.GetInt32(3));
            if (id != lastKey)
            {
                lastKey = id;
                var key = Kept(id);
                open = key >= 0 && objects.Kind(key) == "key";
                if (open)
                {
                    Charge(objects.Details.KeyBytes);
                    objects.Details.StartKey(key, Kept(referenced), ReadStatus(reader, foreign: true));
                }
            }
            if (!open) continue;
            Charge(IndexMemory.KeyColumnBytes);
            objects.Details.AddKeyColumn(column, other, KeyColumnFlags.None);
        }
    }

    /// <summary>One child result set (object id, name, then a subtype column or a definition): each row kept under its parent.</summary>
    private async Task Children(DbDataReader reader, Dictionary<int, int> byId, string kind, string folder, bool definition, CancellationToken token)
    {
        await reader.NextResultAsync(token);
        var last = int.MinValue;
        var parent = -1;
        while (await reader.ReadAsync(token))
        {
            var id = reader.GetInt32(0);
            var name = reader.GetString(1);
            if (id != last) { last = id; parent = TryGetId(byId, id, out var at) && !objects.Removed(at) ? at : -1; }
            string? subtype = kind switch
            {
                "index" => ExplorerLabels.IndexSubtype(reader.GetByte(2)),
                "parameter" => reader.GetBoolean(2) ? "output" : "input",
                _ => null
            };
            if (parent < 0 || name.Length == 0) continue;
            var held = Intern(name);
            if (!Lists(kind, parent)) continue;
            var (text, longer) = definition && !reader.IsDBNull(2) ? Text(reader, 2) : (None, false);
            var child = Add(new(kind, folder, null, held, Subtype: subtype));
            objects.Attach(child, parent, objects.System(parent));
            if (text is not null) objects.SetDefinition(child, text, longer);
        }
    }

    /// <summary>The server's own objects (<see cref="ObjectSearchSql.Server"/>): its databases, then, where it has them, its logins,
    /// server roles, other server objects and server triggers. Null when they do not fit in the budget.</summary>
    public async Task<DatabaseIndex?> ReadServerAsync(DbDataReader reader, bool box, bool definitions, Actions.LoginRules logins, CancellationToken token)
    {
        definitionsRead = definitions;
        try
        {
            while (await reader.ReadAsync(token))
            {
                var name = Intern(reader.GetString(0));
                var created = reader.GetDateTime(1);
                var system = reader.GetBoolean(2);
                var snapshot = reader.GetBoolean(3);
                Add(snapshot ? new("database", "databaseSnapshots", null, name, Modified: created, Subtype: "snapshot")
                    : system ? new("database", "systemDatabases", null, name, Modified: created, System: true, Subtype: "system")
                    : new("database", "databases", null, name, Modified: created));
            }
            if (!box) return Partial();
            await reader.NextResultAsync(token);
            while (await reader.ReadAsync(token))
            {
                var principal = reader.GetInt32(0);
                var name = Intern(reader.GetString(1));
                var type = reader.GetString(2).TrimEnd();
                var modified = reader.GetDateTime(3);
                var fixedRole = reader.GetBoolean(4);
                if (type == "R") { Add(new("serverRole", "serverRoles", null, name, Modified: modified, System: fixedRole || principal == 2)); continue; }
                var subtype = logins.SubtypeOf(principal, type, name);
                Add(new("login", "logins", null, name, Modified: modified, System: subtype == "system", Subtype: subtype));
            }
            await reader.NextResultAsync(token);
            while (await reader.ReadAsync(token))
            {
                var code = reader.GetString(0);
                var name = Intern(reader.GetString(1));
                DateTime? modified = reader.IsDBNull(2) ? null : reader.GetDateTime(2);
                if (ServerNamed(code) is var (kind, folder)) Add(new(kind, folder, null, name, Modified: modified));
            }
            await reader.NextResultAsync(token);
            var byId = new Dictionary<int, int>();
            while (await reader.ReadAsync(token))
            {
                var id = reader.GetInt32(0);
                byId[id] = Add(new("serverTrigger", "serverTriggers", null, Intern(reader.GetString(1)), Modified: reader.GetDateTime(2), System: reader.GetBoolean(3)));
            }
            await Definitions(reader, byId, definitions, token);
            return Partial();
        }
        catch (TooLarge)
        {
            Abandon();
            return null;
        }
    }

    /// <summary>SQL Server Agent's objects (<see cref="ObjectSearchSql.AgentBatch"/>) with alerts, proxies and definitions enabled.</summary>
    public Task<DatabaseIndex?> ReadAgentAsync(DbDataReader reader, bool alerts, CancellationToken token) =>
        ReadAgentAsync(reader, alerts, proxies: true, definitions: true, token);

    /// <summary>SQL Server Agent's objects (<see cref="ObjectSearchSql.AgentBatch"/>) by each row's code: jobs, job steps (with
    /// command text), schedules (decoded to human-readable sentences), alerts, operators, proxies and categories. Alerts and proxies
    /// only where the platform serves them (<paramref name="alerts"/>, <paramref name="proxies"/>). Their refs name no database.
    /// Null when they do not fit.</summary>
    public async Task<DatabaseIndex?> ReadAgentAsync(DbDataReader reader, bool alerts, bool proxies, bool definitions, CancellationToken token)
    {
        definitionsRead = definitions;
        try
        {
            var jobs = new List<(int At, int? CategoryId, string? Owner, string? Description)>();
            var jobCategories = new Dictionary<int, string>();
            do
                while (await reader.ReadAsync(token))
                {
                    // In column order: the index reads with CommandBehavior.SequentialAccess.
                    var code = reader.GetString(0);
                    switch (code)
                    {
                        case "AJ":
                        {
                            var name = Intern(reader.GetString(1));
                            var modified = ReadDateTime(reader, 2);
                            var enabled = reader.FieldCount <= 3 || ReadBool(reader, 3, fallback: true);
                            int? categoryId = reader.FieldCount > 4 && !reader.IsDBNull(4) ? ReadInt(reader, 4) : null;
                            var owner = reader.FieldCount > 5 && !reader.IsDBNull(5) ? reader.GetString(5) : null;
                            var description = reader.FieldCount > 6 && !reader.IsDBNull(6) ? reader.GetString(6) : null;
                            var at = Add(new("agentJob", "agentJobs", null, name, Modified: modified, Subtype: enabled ? null : "disabled"));
                            if (definitions && reader.FieldCount > 3) jobs.Add((at, categoryId, owner, description));
                            break;
                        }
                        case "AS":
                        {
                            var jobName = Intern(reader.GetString(1));
                            var stepName = Intern(reader.GetString(2));
                            var subsystem = reader.FieldCount > 3 && !reader.IsDBNull(3) ? reader.GetString(3) : null;
                            var (text, longer) = definitions && reader.FieldCount > 4 ? Text(reader, 4) : (None, false);
                            var at = Add(new("agentJobStep", "agentJobs", jobName, stepName, Subtype: subsystem));
                            if (text is not null) objects.SetDefinition(at, text, longer);
                            break;
                        }
                        case "SC":
                        {
                            var name = Intern(reader.GetString(1));
                            var modified = ReadDateTime(reader, 2);
                            var enabled = reader.FieldCount <= 3 || ReadBool(reader, 3, fallback: true);
                            string? sentence = null;
                            if (reader.FieldCount >= 14)
                            {
                                var freqType = ReadInt(reader, 4);
                                var freqInterval = ReadInt(reader, 5);
                                var subdayType = ReadInt(reader, 6);
                                var subdayInterval = ReadInt(reader, 7);
                                var relativeInterval = ReadInt(reader, 8);
                                var recurrence = ReadInt(reader, 9);
                                var startDate = ReadInt(reader, 10);
                                var endDate = ReadInt(reader, 11);
                                var startTime = ReadInt(reader, 12);
                                var endTime = ReadInt(reader, 13);
                                if (definitions)
                                    sentence = AgentScheduleText.Describe(enabled, freqType, freqInterval, subdayType, subdayInterval, relativeInterval, recurrence, startDate, endDate, startTime, endTime);
                            }
                            var at = Add(new("agentSchedule", "", null, name, Modified: modified, Subtype: enabled ? null : "disabled"));
                            if (definitions) StoreDefinition(at, sentence);
                            break;
                        }
                        case "AA":
                        {
                            if (!alerts) continue;
                            var name = Intern(reader.GetString(1));
                            var enabled = reader.FieldCount <= 2 || ReadBool(reader, 2, fallback: true);
                            var severity = reader.FieldCount > 3 ? ReadInt(reader, 3) : 0;
                            var messageId = reader.FieldCount > 4 ? ReadInt(reader, 4) : 0;
                            var performance = reader.FieldCount > 5 && !reader.IsDBNull(5) ? reader.GetString(5) : null;
                            var message = reader.FieldCount > 6 && !reader.IsDBNull(6) ? reader.GetString(6) : null;
                            var at = Add(new("agentAlert", "agentAlerts", null, name, Subtype: enabled ? null : "disabled"));
                            if (definitions && reader.FieldCount > 2) StoreDefinition(at, FormatAlertDefinition(severity, messageId, performance, message));
                            break;
                        }
                        case "AO":
                        {
                            var name = Intern(reader.GetString(1));
                            var enabled = reader.FieldCount <= 2 || ReadBool(reader, 2, fallback: true);
                            var email = reader.FieldCount > 3 && !reader.IsDBNull(3) ? reader.GetString(3) : null;
                            var pager = reader.FieldCount > 4 && !reader.IsDBNull(4) ? reader.GetString(4) : null;
                            var netsend = reader.FieldCount > 5 && !reader.IsDBNull(5) ? reader.GetString(5) : null;
                            var at = Add(new("agentOperator", "agentOperators", null, name, Subtype: enabled ? null : "disabled"));
                            if (definitions && reader.FieldCount > 2) StoreDefinition(at, FormatOperatorDefinition(email, pager, netsend));
                            break;
                        }
                        case "AP":
                        {
                            if (!proxies) continue;
                            var name = Intern(reader.GetString(1));
                            var enabled = reader.FieldCount <= 2 || ReadBool(reader, 2, fallback: true);
                            var credential = reader.FieldCount > 3 && !reader.IsDBNull(3) ? reader.GetString(3) : null;
                            var description = reader.FieldCount > 4 && !reader.IsDBNull(4) ? reader.GetString(4) : null;
                            var at = Add(new("agentProxy", "agentProxies", null, name, Subtype: enabled ? null : "disabled"));
                            if (definitions && reader.FieldCount > 2) StoreDefinition(at, FormatProxyDefinition(credential, description));
                            break;
                        }
                        case "AC":
                        {
                            var name = Intern(reader.GetString(1));
                            var categoryId = reader.FieldCount > 2 ? ReadInt(reader, 2, fallback: -1) : -1;
                            var categoryClass = reader.FieldCount > 3 ? ReadInt(reader, 3, fallback: 1) : 1;
                            var categoryType = reader.FieldCount > 4 ? ReadInt(reader, 4, fallback: 1) : 1;
                            if (categoryClass == 1 && categoryId >= 0) jobCategories[categoryId] = name;
                            var classSubtype = categoryClass switch { 1 => "job", 2 => "alert", 3 => "operator", _ => null };
                            var at = Add(new("agentCategory", "", null, name, Subtype: classSubtype));
                            if (definitions && reader.FieldCount > 2) StoreDefinition(at, FormatCategoryDefinition(categoryClass, categoryType));
                            break;
                        }
                    }
                }
            while (await reader.NextResultAsync(token));
            if (definitions)
                foreach (var (at, categoryId, owner, description) in jobs)
                {
                    var category = categoryId is { } id && jobCategories.TryGetValue(id, out var found) ? found : null;
                    StoreDefinition(at, FormatJobDefinition(category, owner, description));
                }
            return Partial();
        }
        catch (TooLarge)
        {
            Abandon();
            return null;
        }
    }

    /// <summary>SSIS Catalog objects (<see cref="ObjectSearchSql.SsisBatch"/>): folders, projects, packages, environments,
    /// project/package parameters and environment variables. Sensitive parameter and variable values are never indexed. Null when
    /// they do not fit.</summary>
    public async Task<DatabaseIndex?> ReadSsisAsync(DbDataReader reader, bool definitions, CancellationToken token)
    {
        definitionsRead = definitions;
        try
        {
            if (reader.FieldCount == 0) return Partial();
            // 1. Folders
            while (await reader.ReadAsync(token))
            {
                _ = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var name = Intern(reader.GetString(1));
                var created = ReadDateTime(reader, 2);
                var description = definitions && reader.FieldCount > 3 && !reader.IsDBNull(3) ? reader.GetString(3) : null;
                var at = Add(new("ssisFolder", "", null, name, Modified: created));
                if (definitions) StoreDefinition(at, description);
            }
            // 2. Projects
            if (!await reader.NextResultAsync(token)) return Partial();
            var projects = new Dictionary<long, int>();
            while (await reader.ReadAsync(token))
            {
                var projectId = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var folderName = Intern(reader.GetString(1));
                var name = Intern(reader.GetString(2));
                var deployed = ReadDateTime(reader, 3);
                var description = definitions && reader.FieldCount > 4 && !reader.IsDBNull(4) ? reader.GetString(4) : null;
                var at = Add(new("ssisProject", "ssisProjects", folderName, name, Modified: deployed));
                projects[projectId] = at;
                if (definitions) StoreDefinition(at, description);
            }
            // 3. Packages (child of project)
            if (!await reader.NextResultAsync(token)) return Partial();
            while (await reader.ReadAsync(token))
            {
                var projectId = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var name = reader.GetString(1);
                var entryPoint = ReadBool(reader, 2, fallback: true);
                var description = definitions && reader.FieldCount > 3 && !reader.IsDBNull(3) ? reader.GetString(3) : null;
                if (!projects.TryGetValue(projectId, out var parent) || name.Length == 0) continue;
                var at = Add(new("ssisPackage", "ssisPackages", null, Intern(name), Subtype: entryPoint ? "entryPoint" : "child"));
                objects.Attach(at, parent, system: false);
                if (definitions) StoreDefinition(at, description);
            }
            // 4. Environments
            if (!await reader.NextResultAsync(token)) return Partial();
            var environments = new Dictionary<long, int>();
            while (await reader.ReadAsync(token))
            {
                var environmentId = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var folderName = Intern(reader.GetString(1));
                var name = Intern(reader.GetString(2));
                var created = ReadDateTime(reader, 3);
                var description = definitions && reader.FieldCount > 4 && !reader.IsDBNull(4) ? reader.GetString(4) : null;
                var at = Add(new("ssisEnvironment", "ssisEnvironments", folderName, name, Modified: created));
                environments[environmentId] = at;
                if (definitions) StoreDefinition(at, description);
            }
            // 5. Project & package parameters (child of project; package parameters carry package name in Schema)
            if (!await reader.NextResultAsync(token)) return Partial();
            while (await reader.ReadAsync(token))
            {
                var projectId = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var objectType = ReadInt(reader, 1);
                var objectName = reader.IsDBNull(2) ? null : reader.GetString(2);
                var name = reader.GetString(3);
                var dataType = reader.IsDBNull(4) ? null : reader.GetString(4);
                var sensitive = ReadBool(reader, 5, fallback: false);
                var defaultValue = definitions && reader.FieldCount > 6 && !reader.IsDBNull(6) ? reader.GetString(6) : null;
                var designDefault = definitions && reader.FieldCount > 7 && !reader.IsDBNull(7) ? reader.GetString(7) : null;
                var refVar = definitions && reader.FieldCount > 8 && !reader.IsDBNull(8) ? reader.GetString(8) : null;
                var description = definitions && reader.FieldCount > 9 && !reader.IsDBNull(9) ? reader.GetString(9) : null;
                if (!projects.TryGetValue(projectId, out var parent) || name.Length == 0) continue;
                var isPackage = objectType == 30 && !string.IsNullOrEmpty(objectName);
                var schema = isPackage ? Intern(objectName!) : null;
                var at = Add(new("ssisParameter", "ssisProjects", schema, Intern(name), Subtype: isPackage ? "package" : "project"));
                objects.Attach(at, parent, system: false);
                if (definitions)
                    StoreDefinition(at, FormatSsisParameterDefinition(dataType, sensitive, sensitive ? null : defaultValue ?? designDefault, refVar, description));
            }
            // 6. Environment variables (child of environment)
            if (!await reader.NextResultAsync(token)) return Partial();
            while (await reader.ReadAsync(token))
            {
                var environmentId = Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
                var name = reader.GetString(1);
                var dataType = reader.IsDBNull(2) ? null : reader.GetString(2);
                var sensitive = ReadBool(reader, 3, fallback: false);
                var value = definitions && reader.FieldCount > 4 && !reader.IsDBNull(4) ? reader.GetString(4) : null;
                var description = definitions && reader.FieldCount > 5 && !reader.IsDBNull(5) ? reader.GetString(5) : null;
                if (!environments.TryGetValue(environmentId, out var parent) || name.Length == 0) continue;
                var at = Add(new("ssisEnvironmentVariable", "ssisEnvironments", null, Intern(name), Subtype: sensitive ? "sensitive" : null));
                objects.Attach(at, parent, system: false);
                if (definitions)
                    StoreDefinition(at, FormatSsisVariableDefinition(dataType, sensitive, sensitive ? null : value, description));
            }
            return Partial();
        }
        catch (TooLarge)
        {
            Abandon();
            return null;
        }
    }

    /// <summary>The kind and folder of the Agent batch's named-object code.</summary>
    internal static (string Kind, string Folder)? AgentNamed(string code) => code switch
    {
        "AJ" => ("agentJob", "agentJobs"),
        "AS" => ("agentJobStep", "agentJobs"),
        "SC" => ("agentSchedule", ""),
        "AA" => ("agentAlert", "agentAlerts"),
        "AO" => ("agentOperator", "agentOperators"),
        "AP" => ("agentProxy", "agentProxies"),
        "AC" => ("agentCategory", ""),
        _ => null
    };

    private static DateTime? ReadDateTime(DbDataReader reader, int ordinal)
    {
        if (reader.FieldCount <= ordinal || reader.IsDBNull(ordinal)) return null;
        return reader.GetValue(ordinal) switch
        {
            DateTimeOffset dto => dto.UtcDateTime,
            DateTime dt => dt,
            _ => null
        };
    }

    private static int ReadInt(DbDataReader reader, int ordinal, int fallback = 0) =>
        reader.FieldCount <= ordinal || reader.IsDBNull(ordinal) ? fallback : Convert.ToInt32(reader.GetValue(ordinal), CultureInfo.InvariantCulture);

    private static bool ReadBool(DbDataReader reader, int ordinal, bool fallback) =>
        reader.FieldCount <= ordinal || reader.IsDBNull(ordinal) ? fallback : Convert.ToInt32(reader.GetValue(ordinal), CultureInfo.InvariantCulture) != 0;

    private static string? FormatJobDefinition(string? category, string? owner, string? description)
    {
        var parts = new List<string>(3);
        if (!string.IsNullOrWhiteSpace(category)) parts.Add("Category: " + category);
        if (!string.IsNullOrWhiteSpace(owner)) parts.Add("Owner: " + owner);
        if (!string.IsNullOrWhiteSpace(description) && !string.Equals(description.Trim(), "No description available.", StringComparison.OrdinalIgnoreCase))
            parts.Add(description.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    private static string? FormatAlertDefinition(int severity, int messageId, string? performance, string? message)
    {
        var parts = new List<string>(4);
        if (severity > 0) parts.Add("Severity " + severity.ToString(CultureInfo.InvariantCulture));
        if (messageId > 0) parts.Add("Error " + messageId.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrWhiteSpace(performance)) parts.Add("Condition: " + performance.Trim());
        if (!string.IsNullOrWhiteSpace(message)) parts.Add(message.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    private static string? FormatOperatorDefinition(string? email, string? pager, string? netsend)
    {
        var parts = new List<string>(3);
        if (!string.IsNullOrWhiteSpace(email)) parts.Add("Email: " + email.Trim());
        if (!string.IsNullOrWhiteSpace(pager)) parts.Add("Pager: " + pager.Trim());
        if (!string.IsNullOrWhiteSpace(netsend)) parts.Add("Net Send: " + netsend.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    private static string? FormatProxyDefinition(string? credential, string? description)
    {
        var parts = new List<string>(2);
        if (!string.IsNullOrWhiteSpace(credential)) parts.Add("Credential: " + credential.Trim());
        if (!string.IsNullOrWhiteSpace(description)) parts.Add(description.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    private static string? FormatCategoryDefinition(int categoryClass, int categoryType)
    {
        var cls = categoryClass switch { 1 => "Job category", 2 => "Alert category", 3 => "Operator category", _ => "Agent category" };
        var scope = categoryType switch { 1 => "Local", 2 => "Multi-Server", _ => null };
        return scope is null ? cls : cls + " (" + scope + ")";
    }

    private static string? FormatSsisParameterDefinition(string? dataType, bool sensitive, string? value, string? referencedVariable, string? description)
    {
        var parts = new List<string>(4);
        if (!string.IsNullOrWhiteSpace(dataType)) parts.Add("Type: " + dataType + (sensitive ? " (Sensitive)" : ""));
        else if (sensitive) parts.Add("Sensitive");
        if (!sensitive && !string.IsNullOrEmpty(value)) parts.Add("Default: " + value);
        if (!string.IsNullOrWhiteSpace(referencedVariable)) parts.Add("Variable: " + referencedVariable.Trim());
        if (!string.IsNullOrWhiteSpace(description)) parts.Add(description.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    private static string? FormatSsisVariableDefinition(string? dataType, bool sensitive, string? value, string? description)
    {
        var parts = new List<string>(3);
        if (!string.IsNullOrWhiteSpace(dataType)) parts.Add("Type: " + dataType + (sensitive ? " (Sensitive)" : ""));
        else if (sensitive) parts.Add("Sensitive");
        if (!sensitive && !string.IsNullOrEmpty(value)) parts.Add("Value: " + value);
        if (!string.IsNullOrWhiteSpace(description)) parts.Add(description.Trim());
        return parts.Count == 0 ? null : string.Join("\n", parts);
    }

    /// <summary>Pools a synthesized or short C# definition string on entry <paramref name="at"/>, respecting the names' reserve.</summary>
    private void StoreDefinition(int at, string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        var longer = text.Length > limits.DefinitionChars;
        var trimmed = longer ? text[..limits.DefinitionChars] : text;
        var reserve = limits.NamesReserveBytes;
        if ((PackedText.TryPack(trimmed) is { } packed ? (object?)Pooled(packed, reserve) : Pooled(trimmed, reserve)) is not { } copy)
        {
            cut++;
            leftOut++;
            return;
        }
        modules++;
        if (longer) cut++;
        objects.SetDefinition(at, copy, longer);
    }

    /// <summary>The resource database's objects (<see cref="ObjectSearchSql.ResourceObjects"/>), each a system one, with their
    /// columns and parameters and the definitions cut at the per-module limit; the shared catalog charges them to the budget.</summary>
    public static async Task<ObjectTable> ReadResourceAsync(DbDataReader reader, bool definitions, ObjectIndexLimits limits, CancellationToken token)
    {
        var objects = new ObjectTable.Builder();
        var byId = new Dictionary<int, int>();
        while (await reader.ReadAsync(token))
        {
            // Sequential access reads the columns in order.
            var id = reader.GetInt32(0);
            var schema = reader.GetString(1);
            var name = reader.GetString(2);
            var type = reader.GetString(3).TrimEnd();
            var item = Map(type, schema, name, reader.GetDateTime(4), system: true);
            if (item is null) continue;
            objects.Text(schema);
            objects.Text(name);
            byId[id] = objects.Add(item);
        }
        await reader.NextResultAsync(token);
        var types = await ReadTypes(reader, objects, value => { objects.Text(value); return value; }, _ => { }, token);
        void Typed(int at, TypedRow typed)
        {
            if (types.TryGetValue(typed.Type, out var type))
                objects.Details.SetTyped(at, type, typed.Length, typed.Precision, typed.Scale, typed.Ordinal, typed.Flags,
                    typed.ColumnFlags, typed.GeneratedAlwaysType, typed.Collation is null ? -1 : objects.Text(typed.Collation));
        }
        foreach (var (kind, folder) in new[] { ("column", "columns"), ("parameter", "parameters") })
        {
            await reader.NextResultAsync(token);
            var columnFields = kind == "column" ? ColumnFields(reader) : 0;
            if (columnFields >= 14) objects.Details.IncludeSqlMetadata = true;
            while (await reader.ReadAsync(token))
            {
                var id = reader.GetInt32(0);
                var name = reader.GetString(1);
                var typed = ReadTyped(reader, parameter: kind == "parameter", columnFields);
                if (!byId.TryGetValue(id, out var at) || !(objects.HasSchema(at) && objects.Folder(at) != "functions" && Lists(kind, objects.Kind(at), objects.Subtype(at)))) continue;
                if (kind == "parameter" && typed.Ordinal == 0)
                {
                    if (objects.Kind(at) == "function") Typed(at, typed);
                    continue;
                }
                if (name.Length == 0) continue;
                objects.Text(name);
                var child = objects.Add(kind, folder, kind == "parameter" ? (typed.Flags & TypedFlags.Output) != 0 ? "output" : "input" : null, null, name, null, true);
                objects.Attach(child, at, objects.System(at));
                Typed(child, typed);
            }
        }
        if (definitions && await reader.NextResultAsync(token))
        {
            var buffer = new char[Math.Min(limits.DefinitionChars, 64 * 1024)];
            while (await reader.ReadAsync(token))
            {
                if (!byId.TryGetValue(reader.GetInt32(0), out var at)) continue;
                var (text, longer) = ReadText(reader, 1, ref buffer, limits.DefinitionChars);
                if (text.Length == 0) continue;
                var held = DefinitionText.Hold(text);
                objects.Text(held);
                objects.SetDefinition(at, held, longer);
            }
        }
        return objects.Build();
    }

    /// <summary>Keeps <paramref name="item"/> (whose texts are the pool's), charging its entry. Its parent, its Via and its
    /// definition are set on the entry afterwards.</summary>
    private int Add(IndexedObject item)
    {
        if (!TryCharge(IndexMemory.RecordBytes, 0)) throw new TooLarge();
        return objects.Add(item);
    }

    /// <summary>The pool's copy of a name; a read past the budget stops.</summary>
    private string Intern(string value) => Pooled(value, 0) ?? throw new TooLarge();

    /// <summary>The pool's copy of <paramref name="value"/>, taking the read's one reference to it and charging its slot when the
    /// read does not hold it yet; null when either would leave less than <paramref name="keepFree"/> free.</summary>
    private PackedText? Pooled(PackedText value, long keepFree, bool allowOutgrow = true, bool recordNeed = true)
    {
        if (objects.TryText(value, out var copy)) return copy;
        PackedText? acquired;
        long took = 0;
        if (lease is not null)
        {
            if (!lease.TryAcquireText(pool, value, keepFree, out var raw, out took, allowOutgrow))
            {
                if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes);
                return null;
            }
            acquired = (PackedText)raw!;
        }
        else
        {
            acquired = pool.TryAcquire(value, keepFree);
            if (acquired is null)
            {
                if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes);
                return null;
            }
        }
        try
        {
            if (!TryCharge(IndexMemory.SlotBytes, keepFree, allowOutgrow, recordNeed))
            {
                pool.Release([acquired]);
                if (took > 0) lease?.ReleaseBytes(took);
                return null;
            }
        }
        catch
        {
            pool.Release([acquired]);
            if (took > 0) lease?.ReleaseBytes(took);
            throw;
        }
        objects.Text(acquired);
        pooledTaken += took;
        return acquired;
    }

    private string? Pooled(string value, long keepFree, bool allowOutgrow = true, bool recordNeed = true)
    {
        if (objects.TryText(value, out var copy)) return copy;
        string? acquired;
        long took = 0;
        if (lease is not null)
        {
            if (!lease.TryAcquireText(pool, value, keepFree, out var raw, out took, allowOutgrow))
            {
                if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes);
                return null;
            }
            acquired = (string)raw!;
        }
        else
        {
            acquired = pool.TryAcquire(value, keepFree);
            if (acquired is null)
            {
                if (recordNeed) RecordFailureNeed(StringPool.Cost(value) + IndexMemory.SlotBytes);
                return null;
            }
        }
        try
        {
            if (!TryCharge(IndexMemory.SlotBytes, keepFree, allowOutgrow, recordNeed))
            {
                pool.Release([acquired]);
                if (took > 0) lease?.ReleaseBytes(took);
                return null;
            }
        }
        catch
        {
            pool.Release([acquired]);
            if (took > 0) lease?.ReleaseBytes(took);
            throw;
        }
        objects.Text(acquired);
        pooledTaken += took;
        return acquired;
    }

    /// <summary>No definition (a typed null for the tuples below).</summary>
    private static readonly object? None = null;

    /// <summary>A definition column read only as far as the per-module limit and charged to the budget, held as the index holds it
    /// (packed when long, <see cref="PackedText"/>): null when there is none or the budget is spent (counted as cut), and whether it
    /// goes on past the limit.</summary>
    private (object? Text, bool Longer) Text(DbDataReader reader, int ordinal)
    {
        if (reader.IsDBNull(ordinal)) return (None, false);
        var otherActive = lease is { ReadAlone: false } ? lease.OtherActiveBuildBytes : 0;
        var reserved = lease?.ReservedRemaining ?? 0;
        // Below the names' reserve with no credit (or charge taken over) for a slot, the pool refuses every definition the read does
        // not hold yet: read no more than a short one's length, which finds a repeated default or computed column expression
        // (((0)), (getdate())) the read already holds at no cost, rather than stream a long one only to throw it away.
        if (creditLeft + adopted < IndexMemory.SlotBytes && budget.Free + reserved + otherActive < limits.NamesReserveBytes) return Repeated(reader, ordinal);
        var (text, longer) = ReadText(reader, ordinal, ref buffer, limits.DefinitionChars);
        if (text.Length == 0) return (None, false);
        var reserve = limits.NamesReserveBytes;
        // Normal readers outgrow to read-alone if the build allowance is hit while global room above NamesReserveBytes remains (D4).
        var allowOutgrow = lease is { ReadAlone: false } && budget.Free + reserved + otherActive >= reserve;
        var held = PackedText.TryPack(text) is { } packed ? (object)packed : text;
        var copy = held is PackedText p ? (object?)Pooled(p, reserve, allowOutgrow, recordNeed: false) : Pooled((string)held, reserve, allowOutgrow, recordNeed: false);
        if (copy is null) { cut++; leftOut++; leftOutDefBytes += StringPool.Cost(held) + IndexMemory.SlotBytes; return (None, false); }
        modules++;
        if (longer) cut++;
        return (copy, longer);
    }

    /// <summary>The longest definition the read looks for among the texts it holds once it is below the names' reserve.</summary>
    public const int RepeatChars = 256;

    /// <summary>A definition read below the names' reserve: the read's own copy when it is at most <see cref="RepeatChars"/> long
    /// and the read already holds it, else left out (counted as cut) after at most that many characters.</summary>
    private (object? Text, bool Longer) Repeated(DbDataReader reader, int ordinal)
    {
        var most = Math.Min(RepeatChars, buffer.Length - 1);
        // As ReadText, read until the value ends or one character past the longest repeat: a provider may answer a GetChars call
        // short of what it asked, and a short read taken as the value's end would match a held prefix of a longer text.
        var read = 0;
        for (int got; read <= most && (got = (int)reader.GetChars(ordinal, read, buffer, read, most + 1 - read)) > 0;) read += got;
        if (read <= 0) return (None, false);
        if (read <= most && objects.TryText(buffer.AsSpan(0, read), out var copy))
        {
            modules++;
            return (copy, false);
        }
        cut++;
        leftOut++;
        leftOutDefBytes += IndexMemory.StringBytes(read) + StringPool.EntryBytes + IndexMemory.SlotBytes;
        return (None, false);
    }

    private static (string Text, bool Longer) ReadText(DbDataReader reader, int ordinal, ref char[] buffer, int limit)
    {
        var builder = new System.Text.StringBuilder();
        long offset = 0;
        while (builder.Length < limit)
        {
            var want = Math.Min(buffer.Length, limit - builder.Length);
            var read = (int)reader.GetChars(ordinal, offset, buffer, 0, want);
            if (read <= 0) return (builder.ToString(), false);
            builder.Append(buffer, 0, read);
            offset += read;
        }
        var more = reader.GetChars(ordinal, offset, buffer, 0, 1) > 0;
        return (builder.ToString(), more);
    }

    /// <summary>The Object Explorer identity of a sys.objects or sys.all_objects row that is not a child, or null for a type it
    /// does not list. A system table, view or procedure is in its System folder; a system function, which Object Explorer's static
    /// System Functions folder does not list, is under Functions. <paramref name="variant"/> is the batch's table and view folder
    /// variant: 1 FileTable, 2 external, 3 graph node, 4 graph edge, 5 dropped ledger, 6 temporal history, 7 ledger history (both
    /// shown below their table: the reader names it), 8 a dropped ledger table's history, which Object Explorer does not list.</summary>
    internal static IndexedObject? Map(string type, string schema, string name, DateTime modified, bool system = false, int variant = 0) =>
        (type, system) switch
        {
            ("U", true) => new("table", "systemTables", schema, name, Modified: modified, System: true, Subtype: "system"),
            ("U", false) => variant switch
            {
                1 => new("table", "fileTables", schema, name, Modified: modified, Subtype: "fileTable"),
                2 => new("table", "externalTables", schema, name, Modified: modified, Subtype: "external"),
                3 => new("table", "graphTables", schema, name, Modified: modified, Subtype: "graphNode"),
                4 => new("table", "graphTables", schema, name, Modified: modified, Subtype: "graphEdge"),
                5 => new("table", "droppedLedgerTables", schema, name, Modified: modified, Subtype: "droppedLedger"),
                6 => new("table", "tables", schema, name, Modified: modified, Subtype: "history"),
                7 => new("table", "tables", schema, name, Modified: modified, Subtype: "ledgerHistory"),
                8 => null,
                _ => new("table", "tables", schema, name, Modified: modified)
            },
            ("ET", _) => new("table", "externalTables", schema, name, Modified: modified, System: system, Subtype: "external"),
            ("V", true) => new("view", "systemViews", schema, name, Modified: modified, System: true, Subtype: "system"),
            ("V", false) when variant == 5 => new("view", "droppedLedgerViews", schema, name, Modified: modified, Subtype: "droppedLedger"),
            ("V", false) => new("view", "views", schema, name, Modified: modified),
            // Object Explorer's Stored Procedures folder lists T-SQL and CLR procedures; the System one every other kind.
            ("P" or "PC", false) => new("procedure", "storedProcedures", schema, name, Modified: modified, Subtype: ExplorerLabels.ProcedureSubtype(type)),
            ("P" or "PC" or "X" or "RF", _) => new("procedure", "systemStoredProcedures", schema, name, Modified: modified, System: system,
                Subtype: type is "X" or "RF" ? ExplorerLabels.ProcedureSubtype(type) : "system"),
            ("FN" or "FS", false) => new("function", "scalarValuedFunctions", schema, name, Modified: modified, Subtype: ExplorerLabels.FunctionSubtype(type)),
            ("IF" or "TF" or "FT", false) => new("function", "tableValuedFunctions", schema, name, Modified: modified, Subtype: ExplorerLabels.FunctionSubtype(type)),
            ("AF", false) => new("function", "aggregateFunctions", schema, name, Modified: modified, Subtype: "aggregate"),
            ("FN" or "FS" or "IF" or "TF" or "FT" or "AF", true) => new("function", "functions", schema, name, Modified: modified, System: true, Subtype: ExplorerLabels.FunctionSubtype(type)),
            ("SN", _) => new("synonym", "synonyms", schema, name, Modified: modified, System: system),
            ("SO", _) => new("sequence", "sequences", schema, name, Modified: modified, System: system),
            ("R", _) => new("rule", "rules", schema, name, Modified: modified, System: system),
            ("D", _) => new("default", "defaults", schema, name, Modified: modified, System: system),
            ("SP", _) => new("securityPolicy", "securityPolicies", schema, name, Modified: modified, System: system),
            _ => null
        };

    /// <summary>The child kind, folder and subtype of a sys.objects row kept with its parent: DML triggers, keys, and check, default
    /// and edge constraints. A default with no parent is a stand-alone one (<see cref="Map"/>).</summary>
    internal static (string Kind, string Folder, string? Subtype)? ChildOf(string type, int parent) => type switch
    {
        "TR" => ("trigger", "tableTriggers", null),
        "PK" => ("key", "keys", "primary"),
        "UQ" => ("key", "keys", "unique"),
        "F" => ("key", "keys", "foreign"),
        "C" => ("constraint", "constraints", "check"),
        "D" when parent != 0 => ("constraint", "constraints", "default"),
        "EC" => ("constraint", "constraints", "edge"),
        _ => null
    };

    /// <summary>A child under <paramref name="parent"/>, sharing its strings, system flag and the table a history table is shown
    /// below, or null where Object Explorer lists no such folder below it (a key on a view, a column of a procedure) or does not
    /// list the parent in a folder at all (a system function, whose System Functions folder is planned).</summary>
    internal static IndexedObject? Child(IndexedObject parent, string kind, string folder, string name, string? subtype = null, DateTime? modified = null) =>
        parent.Schema is not null && parent.Folder != "functions" && Lists(kind, parent.Kind, parent.Subtype)
            ? new(kind, folder, null, name, parent.Kind, parent.Schema, parent.Name, modified, System: parent.System, Subtype: subtype, ParentFolder: parent.Folder, Via: parent.Via)
            : null;

    private static bool Lists(string kind, string parentKind, string? parentSubtype) => kind switch
    {
        "column" => parentKind is "table" or "view" or "tableType" or "function",
        "key" or "constraint" => parentKind is "tableType" || parentKind is "table" && parentSubtype is not ("external" or "history" or "ledgerHistory" or "droppedLedger"),
        "trigger" => parentKind is "view" || parentKind is "table" && parentSubtype is not ("external" or "history" or "ledgerHistory" or "droppedLedger"),
        "index" => parentKind is "view" or "tableType" || parentKind is "table" && parentSubtype is not "external",
        "statistic" => parentKind is "table" or "view",
        "parameter" => parentKind is "procedure" or "function",
        _ => false
    };

    /// <summary>The kind and folder of a database batch's named-object code.</summary>
    internal static (string Kind, string Folder)? Named(string code) => code switch
    {
        "US" => ("user", "users"),
        "RL" => ("databaseRole", "databaseRoles"),
        "AR" => ("applicationRole", "applicationRoles"),
        "SC" => ("schema", "schemas"),
        "AS" => ("assembly", "assemblies"),
        "AK" => ("asymmetricKey", "asymmetricKeys"),
        "CE" => ("certificate", "certificates"),
        "SK" => ("symmetricKey", "symmetricKeys"),
        "CM" => ("columnMasterKey", "columnMasterKeys"),
        "CK" => ("columnEncryptionKey", "columnEncryptionKeys"),
        "DS" => ("externalDataSource", "externalDataSources"),
        "FF" => ("externalFileFormat", "externalFileFormats"),
        "DA" => ("databaseAuditSpecification", "databaseAuditSpecifications"),
        "FC" => ("fullTextCatalog", "fullTextCatalogs"),
        "FL" => ("fullTextStoplist", "fullTextStoplists"),
        "PS" => ("partitionScheme", "partitionSchemes"),
        "PF" => ("partitionFunction", "partitionFunctions"),
        "PL" => ("searchPropertyList", "searchPropertyLists"),
        "XS" => ("xmlSchemaCollection", "xmlSchemaCollections"),
        _ => null
    };

    /// <summary>The kind and folder of the server batch's named-object code.</summary>
    internal static (string Kind, string Folder)? ServerNamed(string code) => code switch
    {
        "CR" => ("credential", "credentials"),
        "CP" => ("cryptographicProvider", "cryptographicProviders"),
        "AU" => ("audit", "audits"),
        "SA" => ("serverAuditSpecification", "serverAuditSpecifications"),
        "BD" => ("backupDevice", "backupDevices"),
        "LS" => ("linkedServer", "linkedServers"),
        _ => null
    };
}
