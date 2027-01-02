using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Microsoft.SqlServer.Management.Smo;
using Varia.Backend.Actions;
using Varia.Backend.BigQuery;
using Varia.Backend.Activity;
using Varia.Backend.Entra;
using Varia.Backend.Explorer;
using Varia.Backend.Live;
using Varia.Backend.Language;
using Varia.Backend.MultiQuery;
using Varia.Backend.Network;
using Varia.Backend.Protocol;
using Varia.Backend.Results;
using Varia.Backend.Plans;
using Varia.Backend.Search;
using Varia.Backend.Scripting;
using Varia.Backend.Ssis;
using Varia.Backend.SsisStudio;
using Varia.Backend.QueryStore;

namespace Varia.Backend;

internal sealed partial class SqlService : IRequestDispatcher, IExplorerHost, IScriptingHost, IActionHost, ISsisHost, ILiveHost, IActivityHost, IObjectSearchHost, IQueryStoreHost
{
    /// <summary>Announced in HELLO; main refuses a backend that lacks any method it may call (a stale build).</summary>
    public static readonly string[] MethodNames =
    [
        "plans.parse", "plans.estimate",
        "language.status", "language.complete", "language.hover", "language.diagnostics", "language.queryHints", "language.describeOutput", "language.refresh", "language.close", "language.definition",
        "system.health", "connections.connect", "connections.databases", "connections.changePassword", "connections.discover", "connections.preview", "connections.disconnect",
        "connections.identity",
        "databases.list", "tables.columns", "query.execute", "query.executeMulti", "query.parse", "query.cancel", "query.session.close", "query.session.state", "query.transactionAction",
        "results.visibility", "results.read", "results.close", "results.pinBaseline", "results.unpinBaseline", "results.renameBaseline", "results.rowBytes", "results.view", "results.viewClose", "results.identify", "results.rowIds", "results.findRows", "results.diff", "results.search", "results.profile", "results.selectionStats", "results.pivot", "results.combine", "explorer.children", "explorer.peek", "explorer.peekDependencies", "explorer.peekDefinition", "explorer.dependencies", "explorer.index", "explorer.indexStatus", "explorer.search", "explorer.search.more", "explorer.search.close", "results.copy", "results.export",
        "results.setMemoryLimit", "results.distinct", "results.distinctRead", "results.distinctTick", "results.distinctClose",
        "scripting.script", "actions.describe", "actions.script", "actions.execute",
        "entra.cache.clear", "live.subscribe", "live.update", "activity.details", "activity.kill", "activity.sessionPlan", "activity.bufferPoolSnapshot", "queryStore.query", "deadlocks.list", "deadlocks.get",
        "ssis.describe", "ssis.execute", "ssis.catalogSetup", "ssis.execution", "ssis.packageRuns",
        "bigquery.account", "bigquery.projects", "bigquery.connectionProjects", "bigquery.dryRun", "bigquery.properties", "bigquery.indexEstimate", "agent.profile", "agent.historyMessage", "agent.errorLogs", "agent.counterValues", "results.remoteQuery",
        "query.attach", "bigquery.endIdleSessions", "bigquery.cancelJobs", "bigquery.jobs.get", "bigquery.jobs.cancel", "bigquery.jobs.plan", "bigquery.copyToTable", "bigquery.windowedProfile", "bigquery.resetSessionDefaults", "bigquery.setDefaultDataset",
        "results.diffSeek", "language.parse", "language.lookup", "language.hydrate", "language.classifySafety", "language.resolveStatement", "language.formatSql", "explorer.indexStore.configure", "explorer.indexStore.clear", "explorer.index.setMemoryLimit",
        "ssisStudio.openSolution", "ssisStudio.openProject", "ssisStudio.createProject", "ssisStudio.closeSolution",
        "ssisStudio.loadProject", "ssisStudio.unloadProject", "ssisStudio.unlockProject", "ssisStudio.openStandalonePackage",
        "ssisStudio.createPackage", "ssisStudio.addExistingPackage", "ssisStudio.renamePackage", "ssisStudio.duplicatePackage", "ssisStudio.deletePackage", "ssisStudio.setEntryPointPackage",
        "ssisStudio.setSecret",
        "ssisStudio.scripts.inspect", "ssisStudio.scripts.extract", "ssisStudio.scripts.stageTierA",
        "ssisStudio.scripts.finalizeTierA", "ssisStudio.scripts.stageTierB", "ssisStudio.scripts.finalizeTierB",
        "ssisStudio.scripts.discoverRefs", "ssisStudio.scripts.indexShared", "ssisStudio.scripts.scanContract",
        "ssisStudio.scripts.updateBindings", "ssisStudio.scripts.detach",
        "ssisStudio.scripts.inspectTarget", "ssisStudio.scripts.ensureExternalized", "ssisStudio.scripts.updateConfig",
        "ssisStudio.scripts.syncWrappers", "ssisStudio.scripts.linkShared", "ssisStudio.scripts.promoteToShared",
        "ssisStudio.getProjectParams", "ssisStudio.saveProjectParams", "ssisStudio.getPackageVariables", "ssisStudio.savePackageVariables", "ssisStudio.evaluateExpression",
        "ssisStudio.listConnections", "ssisStudio.saveConnection", "ssisStudio.deleteConnection",
        "ssisStudio.moveConnectionScope", "ssisStudio.testConnection",
        "ssisStudio.loadPackageGraph", "ssisStudio.savePackageGraph", "ssisStudio.savePackageLayout", "ssisStudio.checkPackageFiles",
        "ssisStudio.getProjectProperties", "ssisStudio.saveProjectProperties", "ssisStudio.getPackageProperties", "ssisStudio.savePackageProperties",
        "ssisStudio.readPackageXml", "ssisStudio.applyPackageXml",
        "ssisStudio.loadDataFlow", "ssisStudio.saveDataFlow", "ssisStudio.refreshMetadata",
        "ssisStudio.planSchemaPropagation", "ssisStudio.applySchemaPropagation",
        "ssisStudio.buildIspac", "ssisStudio.diffDeploy", "ssisStudio.deployProject", "ssisStudio.importProject",
        "ssisStudio.diagnostics.lintPackage", "ssisStudio.diagnostics.buildValidationProjectStream", "ssisStudio.diagnostics.readValidationProjectStreamChunk",
        "ssisStudio.search.query", "ssisStudio.search.references",
        "ssisStudio.envMatrix.load", "ssisStudio.envMatrix.generateSyncScript", "ssisStudio.envMatrix.applySync",
        "ssisStudio.blueprints.list", "ssisStudio.blueprints.get", "ssisStudio.blueprints.save",
        "ssisStudio.blueprints.instantiate", "ssisStudio.blueprints.delete", "ssisStudio.blueprints.insertSharedScript",
        "ssisStudio.blueprints.checkUpdates", "ssisStudio.blueprints.previewReapply", "ssisStudio.blueprints.reapply",
        "ssisStudio.diff.stageBegin", "ssisStudio.diff.stageChunk", "ssisStudio.diff.stageAbort", "ssisStudio.diff.semantic",
        "ssisStudio.perf.listRuns", "ssisStudio.perf.loadRun",
        "ssisStudio.portability.analyze", "ssisStudio.portability.applyTierBMigration",
        "ssisStudio.plugins.list", "ssisStudio.plugins.install", "ssisStudio.plugins.remove", "ssisStudio.plugins.pin", "ssisStudio.plugins.probeTools",
        "network.configure"
    ];
    /// <summary>The proxy routes network.configure sets (Tools › Options › Environment › Network); the checks give their own.</summary>
    internal NetworkRoutes Network { get; init; } = NetworkRoutes.Shared;
    /// <summary>Synthetic results for tests and benchmarks; it exists only with VARIA_BACKEND_TEST_HOOKS=1.</summary>
    public const string SynthesizeMethod = "debug.results.synthesize";
    private const long MaxSafeInteger = 9_007_199_254_740_991;
    private const string CancelledSentence = "The script was canceled. Remaining batches were not executed.";
    private const string TimedOutSentence = "The script exceeded its execution timeout. Remaining batches were not executed.";
    /// <summary>SSMS's query-window defaults, run when a tab's session opens. SqlClient's login already sets all but two
    /// (ARITHABORT is OFF and TEXTSIZE -1), but a server's 'user options' can change them, so each is set explicitly. With
    /// ARITHABORT ON, plans differ from an application's that leaves it OFF, as they do between SSMS and that application.</summary>
    internal const string SessionPrologue = "SET ARITHABORT ON; SET ANSI_NULLS ON; SET ANSI_PADDING ON; SET ANSI_WARNINGS ON; SET ANSI_NULL_DFLT_ON ON; "
        + "SET CONCAT_NULL_YIELDS_NULL ON; SET QUOTED_IDENTIFIER ON; SET NUMERIC_ROUNDABORT OFF; SET TEXTSIZE 2147483647;";
    // The summary must fit the 16 MiB response limit: descriptors get 8 MiB, messages (1,000,000 characters, with their
    // kinds) and the error text the rest, with room to spare.
    internal const long MaxSummaryDescriptorBytes = 8L * 1024 * 1024;
    private const int MaxActualPlans = 64;
    private const long MaxActualPlanBytes = 8L * 1024 * 1024;

    private readonly ConcurrentDictionary<string, string> connections = new();
    private readonly ConcurrentDictionary<string, RunningQuery> queries = new();
    /// <summary>query.cancel requests that named a query not yet registered, by id, with when they came. Requests run on
    /// their own tasks, so a Stop sent at once can overtake its query.execute while that one is still reading its
    /// parameters (a script of up to 1M characters); the query cancels itself as it registers. Guarded by
    /// <see cref="cancelGate"/>, with registration, so neither side misses the other.</summary>
    private readonly Dictionary<string, long> earlyStops = new(StringComparer.Ordinal);
    private readonly object cancelGate = new();
    /// <summary>Main keeps at most 256 requests pending per generation, so more early Stops than that are stale.</summary>
    internal const int MaxEarlyStops = 256;
    internal static readonly TimeSpan EarlyStopLifetime = TimeSpan.FromMinutes(1);
    private readonly ConcurrentDictionary<string, QuerySession> sessions = new();
    internal int OpenSessionCount => sessions.Count;
    private readonly ConcurrentDictionary<string, string> activeSessions = new(StringComparer.Ordinal);
    internal bool TryBeginSessionRun(string sessionId, string queryId) => activeSessions.TryAdd(sessionId, queryId);
    internal void EndSessionRun(string sessionId, string queryId) => activeSessions.TryRemove(new KeyValuePair<string, string>(sessionId, queryId));
    internal IMultiQueryCoordinator? MultiQueryCoordinator { get; set; }
    internal IResultCombiner? ResultCombiner { get; set; }
    private int activeEphemeralSqlConnections;
    internal int ActiveEphemeralSqlConnections { get { lock (sessionGate) return activeEphemeralSqlConnections; } }
    internal void AcquireEphemeralSqlSlot(int maxEphemeral)
    {
        lock (sessionGate)
        {
            if (activeEphemeralSqlConnections >= maxEphemeral)
                throw new RequestException("SESSION_LIMIT",
                    $"This multi-server query was not executed: {maxEphemeral.ToString("N0", CultureInfo.InvariantCulture)} ephemeral SQL Server connections are already active.");
            if (sessions.Count + activeEphemeralSqlConnections >= SessionLimit)
                throw new RequestException("SESSION_LIMIT",
                    "This query was not executed: " + SessionLimit.ToString("N0", CultureInfo.InvariantCulture)
                    + " SQL sessions are already open, the most Varia SQL Manager keeps open.");
            activeEphemeralSqlConnections++;
        }
    }
    internal void ReleaseEphemeralSqlSlot()
    {
        lock (sessionGate)
        {
            if (activeEphemeralSqlConnections > 0) activeEphemeralSqlConnections--;
        }
    }
    internal string? LiveProvider(string id) => bigQuery.Find(id) is not null ? Providers.BigQuery : connections.ContainsKey(id) ? Providers.SqlServer : null;
    internal void UnregisterQuery(string queryId, RunningQuery running) => queries.TryRemove(new(queryId, running));
    internal bool IsQueryRegistered(string queryId) => queries.ContainsKey(queryId);
    internal Task OpenConnectionAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, byte>> pools = new();
    private readonly ConcurrentDictionary<string, EntraPoolAuthentication> entraPools = new();
    private readonly ConcurrentDictionary<string, ServerProfile> profiles = new();
    /// <summary>Connections whose server-scope pools open in master since an object action freed their own database (critic A5).</summary>
    private readonly ConcurrentDictionary<string, byte> serverScopeInMaster = new();
    /// <summary>The database each connection's session landed in at connect: where its pools whose settings name no database (the
    /// Connect dialog's &lt;default&gt;) open, the login's default database.</summary>
    private readonly ConcurrentDictionary<string, string> homes = new();
    /// <summary>The connection id each pooled or Object Actions connection was made for, so opening it records its session.</summary>
    private readonly ConditionalWeakTable<SqlConnection, Owner> owners = [];
    private readonly OwnSessionLedger ownSessions = new();
    /// <summary>The session ids of every pooled connection the backend made, its plain pool (the connect's own, databases.list,
    /// tables.columns) included: what freeing a database waits for (critic A5). The Activity Monitor trusts ownSessions only.</summary>
    private readonly OwnSessionLedger poolSessions = new();
    private readonly ExplorerService explorer;
    private readonly DefinitionService definitions;
    private readonly ObjectSearchService search;
    private readonly ScriptingService scripting;
    private readonly ActionService actions;
    private readonly SsisService ssis;
    private readonly SsisActionService ssisActions;
    private readonly SsisStudioDispatcher ssisStudio;
    private readonly LiveService live;
    private readonly SessionActions sessionActions;
    private readonly QueryStoreService queryStore;
    internal QueryStoreService QueryStore => queryStore;
    private readonly DeadlockReader deadlocks;
    private readonly EntraService entra;
    private readonly LanguageServiceBroker language;
    private readonly BigQueryService bigQuery;
    private readonly object sessionGate = new();
    private readonly ServerDiscovery discovery = new();
    private readonly ResultStore store;
    private readonly ResultVisibility visibility;
    /// <summary>Packs hidden results (stage 1), or null when the service was not asked to (the checks' default).</summary>
    private readonly ResultPacker? packer;
    private readonly ResultJobs jobs;
    private readonly bool hooks;
    private readonly Func<object, bool>? publish;
    private readonly Timer? memoryTimer;
    private readonly object memoryGate = new();
    /// <summary>The index's memory reports, apart from results': its detail walks the held indexes, which must not hold up a results.close.</summary>
    private readonly object indexMemoryGate = new();
    private long reportedBytes = -1;
    private long reportedGlobalBytes = -1;
    /// <summary>A summary's budget counted as a report but carries no detail: the next check sends the store's detail once.</summary>
    private bool detailPending;
    /// <summary>Orders memory reports (events and summary budgets) for this process; main pairs it with the generation.</summary>
    private long memorySeq;
    private long reportedIndexBytes = -1;
    /// <summary>The index's limit as last sent: a limit change (explorer.index.setMemoryLimit or explorer.index's memoryLimitMiB) sends a report.</summary>
    private long reportedIndexLimit = -1;
    private long reportedStoreChanges = -1;
    private long indexMemorySeq;
    private long reportedIndexFinished = -1;
    /// <summary>The index detail last sent: a walk whose event was refused is still unsent, so the next check sends it.</summary>
    private IndexMemoryDetail? reportedIndexDetail;
    /// <summary>The detail worked out for an index report the control lane refused, with the figures it was for: the retry at the
    /// next check reuses it while they are unchanged, rather than walking the index again.</summary>
    private (long Used, long Builds, long Forgets, IndexMemoryDetail Detail, long WalkedAt, long WalkedUsed)? walkedIndexDetail;
    /// <summary>While the budget moves with no build ending, the index detail is walked at most this often (milliseconds).</summary>
    internal const long IndexDetailWalkMs = 5000;
    /// <summary>The clock (milliseconds) that spaces index detail walks; the checks replace it.</summary>
    internal Func<long> IndexDetailClock { get; set; } = () => Environment.TickCount64;
    /// <summary>Runs between reading the index's counters and its budget (the checks race a build's end into that gap).</summary>
    internal Action? IndexCountersRead { get; set; }
    private object? health;

    internal sealed class RunningQuery(IReadOnlySet<string> connectionIds, string sessionId, CancellationTokenSource source)
    {
        public RunningQuery(string connectionId, string sessionId, CancellationTokenSource source)
            : this(new HashSet<string>(StringComparer.Ordinal) { connectionId }, sessionId, source) { }
        public IReadOnlySet<string> ConnectionIds { get; } = connectionIds;
        public string SessionId { get; } = sessionId;
        public CancellationTokenSource Source { get; } = source;
        private volatile bool userCancelled;
        private volatile bool detached;
        private volatile bool superseded;
        private volatile bool abandoned;
        public bool UserCancelled => userCancelled;
        public bool RunsSqlBatches { get; init; }
        public bool CancelUnconfirmed { get; set; }
        public Plans.LivePlanTarget? PlanTarget;
        public void Cancel() { userCancelled = true; TryCancel(Source); }
        /// <summary>A BigQuery query's job may be left running (query.cancel with detach); false for every other query.</summary>
        public bool Detachable { get; set; }
        /// <summary>A multi-server query with BigQuery targets abandons BigQuery HTTP calls on shutdown without exposing detach.</summary>
        public bool AbandonBigQueryOnShutdown { get; set; }
        /// <summary>A BigQuery re-attach that reads outside the tab's session (adoptSession false): the tab's close leaves
        /// its job running, or cancels it only for Cancel the job.</summary>
        public bool ReadsOutside { get; set; }
        /// <summary>Leave it running: the request ends with status detached and its job carries on in BigQuery.</summary>
        public bool Detached => detached;
        /// <summary>A later query.attach took this attachment's job over: the request ends with status superseded.</summary>
        public bool Superseded => superseded;
        /// <summary>The backend is stopping: the job carries on in BigQuery for a later re-attach.</summary>
        public bool Abandoned => abandoned;
        /// <summary>Whether the job must be left alone as the request ends.</summary>
        public bool LeavesJob => detached || superseded || abandoned;
        public void Abandon() => abandoned = true;
        /// <summary>A query already stopped stays stopped: its job was cancelled, so there is nothing to leave running.</summary>
        public void Detach() { if (userCancelled) return; detached = true; TryCancel(Source); }
        public void Supersede() { superseded = true; TryCancel(Source); }
        /// <summary>Completes when the request has ended (query.attach waits for an attachment it supersedes).</summary>
        public TaskCompletionSource Ended { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    /// <summary>The most query sessions the app keeps open at once (each holds its own unpooled connection). SSMS has no
    /// such cap; this is only a backstop on connections, far above what anyone keeps open. Scripts running at once are
    /// bounded by main's 256 pending requests, beyond which main keeps only 32 for control-lane requests (cancels, state
    /// reads, closes), so the renderer sends a flow's cancels and state reads 8 at a time. Idle sessions are never
    /// reclaimed to make room: a session's SET options, temporary objects and open transaction are invisible from outside
    /// (an empty temporary table allocates no pages, so tempdb's space views miss it), and closing it would lose them
    /// silently. Only the live checks change it.</summary>
    internal int SessionLimit { get; set; } = 1000;
    /// <summary>Follows the SET prologue in the same command, so opening a session costs no extra round trip. The login
    /// is the session's as it opened, as SSMS shows it from the connection.</summary>
    internal const string LoginSql =
        "IF ISNULL(CASE WHEN TRY_CONVERT(int, SERVERPROPERTY('EngineEdition')) = 5 THEN HAS_PERMS_BY_NAME(DB_NAME(), N'DATABASE', N'VIEW DATABASE STATE') "
        + "WHEN TRY_CONVERT(int, SERVERPROPERTY('ProductMajorVersion')) >= 16 THEN HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER PERFORMANCE STATE') "
        + "ELSE HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER STATE') END, 0) = 1 "
        + "SELECT SUSER_SNAME(), COALESCE((SELECT TOP (1) ISNULL(parent_connection_id, connection_id) FROM sys.dm_exec_connections WHERE session_id=@@SPID), (SELECT TOP (1) connection_id FROM sys.dm_exec_requests WHERE session_id=@@SPID)); "
        + "ELSE SELECT SUSER_SNAME(), (SELECT TOP (1) connection_id FROM sys.dm_exec_requests WHERE session_id=@@SPID);";
    /// <summary>Confirms a query session's catalog after a database change SqlClient saw no notice for. It reads no row (or
    /// a plan) when SET NOEXEC, PARSEONLY, FMTONLY or SHOWPLAN_* is on, which also kept the USE from running.</summary>
    internal const string InDatabaseSql = "SELECT CONVERT(bit, CASE WHEN DB_ID() = DB_ID(@database) THEN 1 ELSE 0 END);";

    private static async Task<bool> InDatabaseAsync(SqlConnection connection, string database, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = InDatabaseSql;
        command.CommandTimeout = 0;
        command.Parameters.Add(new SqlParameter("@database", System.Data.SqlDbType.NVarChar, 128) { Value = database });
        return await command.ExecuteScalarAsync(token) is true;
    }

    /// <summary>The answer when a query session stayed in <paramref name="current"/> after Varia asked for
    /// <paramref name="requested"/>; no batch of the script was sent.</summary>
    internal static string DatabaseNotChanged(string requested, string current) =>
        "The session is still using database '" + current + "', not '" + requested + "': SQL Server did not run the database change, "
        + "which happens while SET NOEXEC, PARSEONLY, FMTONLY or SHOWPLAN is on in this tab. This script was not executed. "
        + "Turn the option off (for example, run SET NOEXEC OFF) with '" + current + "' selected, then execute again.";
    /// <summary>What a query tab's session runs before it closes with commit: every nesting level of its transaction
    /// committed, then what is left. Only the live checks change it, to break the connection while it runs.</summary>
    internal string CommitSql { get; set; } = DefaultCommitSql;
    internal const string DefaultCommitSql = "WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION; SELECT @@TRANCOUNT;";
    /// <summary>Read before the commit and by query.session.state, only when a session is about to end, as SSMS asks: a
    /// session found lost here never received the commit, and one with nothing open needs none. It reads no row (or a
    /// plan) when SET SHOWPLAN_*, NOEXEC, PARSEONLY or FMTONLY would keep the commit from executing.</summary>
    internal const string TransactionCountSql = "SELECT @@TRANCOUNT;";
    /// <summary>The options that compile a batch without executing it, turned off before a commit. Each SHOWPLAN option must
    /// be alone in its batch, and one that is not ON is only shown, not run, under another.</summary>
    internal static readonly string[] ExecuteAgainSql = ["SET PARSEONLY OFF", "SET SHOWPLAN_XML OFF", "SET SHOWPLAN_TEXT OFF", "SET SHOWPLAN_ALL OFF", "SET NOEXEC OFF; SET FMTONLY OFF;"];

    /// <summary>What a tab's session runs when it opens: <see cref="SessionPrologue"/>. Only the live checks change it, to
    /// make it fail.</summary>
    internal string Prologue { get; set; } = SessionPrologue;

    /// <summary>Called after each row a script reads; an exception it returns is thrown there, as SqlClient raises an error
    /// that arrives while a result set's rows stream. Only the live checks set it: no statement raises a severity 17 to 19
    /// error partway through its rows on demand (those are resource errors such as 701 or 1105), and that path must still
    /// end the set as incomplete and go on with the batch.</summary>
    internal Func<Exception?>? RowFault { get; set; }
    /// <summary>Only the live checks set this to fail the observer's read after the user's batches have run.</summary>
    internal Func<Exception?>? PlanReadFault { get; set; }
    /// <summary>Called when a batch's reader has reported the batch's end, just before the script asks whether its token
    /// fired meanwhile. Only the live checks set it, to cancel there as SqlClient's rare silent cancel does (see the batch
    /// loop), which no server does on demand.</summary>
    internal Action? ReaderEnded { get; set; }
    /// <summary>Called with each statement a commit or a state read is about to send in a tab's session; an exception it
    /// returns is thrown there. Only the live checks set it, to raise the fatal transport error managed SNI can report before
    /// Connection.State changes, which no server raises on demand.</summary>
    internal Func<string, Exception?>? SessionFault { get; set; }

    /// <param name="store">Defaults to the system budget (<see cref="ResultStore.FromSystem"/>).</param>
    /// <param name="hooks">Adds debug.results.synthesize (VARIA_BACKEND_TEST_HOOKS=1, set by main only for smoke tests).</param>
    /// <param name="publish">Sends a global EVENT and says whether it was queued. Memory usage is sampled once a second
    /// and after operations that release it.</param>
    /// <param name="actionsCatalog">The object actions' catalogue; the checks pass one that marks an action long (D1c) before D1f does.</param>
    /// <param name="packHidden">Packs results hidden for a few seconds (<see cref="ResultPacker"/>), turning the store's packing on
    /// request if it is off. The backend process asks (<see cref="FromEnvironment"/>); the checks ask only where they test the
    /// policy, so no other check's budget figures depend on how long it takes.</param>
    public SqlService(ResultStore? store = null, bool hooks = false, Func<object, bool>? publish = null, ActionsCatalog? actionsCatalog = null, bool packHidden = false, BigQueryEnvironment? bigQuery = null)
    {
        // Before any session opens: the checks host the service in their own process, so the floor is the service's, not Program's.
        ThreadPoolFloor.Ensure();
        this.store = store ?? ResultStore.FromSystem();
        jobs = new ResultJobs(this.store);
        visibility = new ResultVisibility(id => this.store.Find(id) is not null);
        if (packHidden)
        {
            if (this.store.Packing == PagePacking.Off) this.store.Packing = PagePacking.OnRequest;
            this.store.PackAtSeal = true;
            packer = new ResultPacker(this.store, visibility);
            packer.Start();
        }
        this.hooks = hooks;
        this.publish = publish;
        this.bigQuery = new BigQueryService(bigQuery ?? BigQueryEnvironment.Production());
        ConnectionProvider = id => this.bigQuery.Owns(id) ? Providers.BigQuery : Providers.SqlServer;
        Methods = hooks ? [.. MethodNames, SynthesizeMethod] : MethodNames;
        // Registers the Entra provider with SqlClient before any connection string can name it.
        entra = EntraService.Shared;
        search = new ObjectSearchService(this);
        // Without a publisher (the checks' services) there is no one to tell: every edge counts as sent.
        IndexChanges = new IndexChangedNotifier(publish ?? (_ => true));
        search.IndexChanges = IndexChanges;
        this.bigQuery.ObjectDetails = search;
        language = new LanguageServiceBroker([new TsqlLanguageService(
            indexLookup: search.Lookup,
            activeDatabase: LanguageActiveDatabase,
            refreshIndex: RefreshLanguageIndexAsync,
            waitForLookup: search.WaitForLookupAsync,
            reserveLookup: search.ReserveSqlLookupAsync,
            prepareLookup: search.PrepareSqlLanguageLookupAsync,
            queueBackgroundLoad: search.QueueColdUnitsNonBlocking,
            attachSequence: id => IndexChanges.Sequence(id),
            hoverWaitBudget: () => search.HoverWaitBudget,
            completionWaitBudget: () => search.CompletionWaitBudget,
            clampWaitBudget: search.ClampWaitBudget)],
            new QueryHintService(QueryHintTarget, IndexChanges, search.Lookup, (id, billing) => search.LookupBigQuery(id, billing),
                sql: BindTsqlQueryHints,
                bigQuery: (request, project, lookup, facts, token) =>
                    GoogleSqlQueryHints.Bind(request, lookup, facts, token,
                        () => GoogleSqlHintContext.Capture(request.Context, project, this.bigQuery.FindSession(request.DocumentId)),
                        read => request.Context.ConnectionId is { } id && search.BigQueryHintsCurrent(id, read))));
        Open = async (connection, token) =>
        {
            CommandTracker.ThrowIfRejected(connection);
            var expected = owners.TryGetValue(connection, out var owner) ? owner.PrincipalId : null;
            if (owner is not null && (!connections.ContainsKey(owner.ConnectionId) || !profiles.ContainsKey(owner.ConnectionId)))
                throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
            using var scope = new EntraConnectScope(token, expected?.StartsWith("entra:", StringComparison.Ordinal) == true ? expected : null);
            if (owner is not null) owner.Opening = true;
            bool abandoned = false, started = !token.IsCancellationRequested, opened = false;
            try
            {
                await entra.OpenPooledAsync(connection, token, OpenConnection);
                opened = true;
                // Before the identity probe: a session whose probe is cancelled goes back to its pool and stays Varia's.
                Record(connection);
                if (expected?.StartsWith("sid:", StringComparison.Ordinal) == true)
                    ConnectionPrincipal.Match(expected, await ProbePrincipal(connection, token));
            }
            catch (Exception error)
            {
                if (started && !opened && token.IsCancellationRequested && owner is { Own: true, Pooled: true, Finding: false }) RecordLeftover(owner);
                abandoned = ConnectionFailures.HasPendingAbandonedOpen(connection);
                if (abandoned && owner is not null) owner.Abandoned = true;
                // Retire untrusted sessions, but do not evict unrelated healthy pool members for cancellation or a lost socket.
                // Skip synchronous DisposeAsync() while an abandoned unpooled Open() is still running; its continuation disposes it.
                if (expected is not null)
                {
                    if (error is RequestException { Code: "AUTH_IDENTITY" }) SqlConnection.ClearPool(connection);
                    if (!abandoned) await connection.DisposeAsync();
                }
                if (error is RequestException { Code: "AUTH_IDENTITY" } && owner is not null) await language.ForgetConnectionAsync(owner.ConnectionId);
                throw;
            }
            finally { if (owner is not null && !abandoned) owner.Opening = false; }
        };
        explorer = new ExplorerService(this);
        definitions = new DefinitionService(this);
        scripting = new ScriptingService(this);
        actions = new ActionService(this, catalog: actionsCatalog);
        ssis = new SsisService(this);
        ssisActions = new SsisActionService(this, ssis);
        var ssisStudioState = new SsisStudioWorkspaceState();
        ssisStudio = new SsisStudioDispatcher(
            ssisStudioState,
            connectionTestService: new SsisConnectionTestService(
                ssisStudioState,
                existingConnectionProbe: ProbeSqlServerConnectionAsync),
            metadataRefreshService: new SsisMetadataRefreshService(
                ssisStudioState,
                liveConnectionDescriber: DescribeSqlServerMetadataAsync),
            deployService: new SsisDeployService(
                ssisStudioState,
                ssisHost: this,
                ssisService: ssis),
            ssisHost: this,
            ssisService: ssis);
        live = new LiveService(this);
        sessionActions = new SessionActions(this, live);
        queryStore = new QueryStoreService(this);
        deadlocks = new DeadlockReader(this, live);
        var readOnlyValidator = new ReadOnlySqlValidator();
        var crossEngineRunner = new CrossEngineRunner(this, readOnlyValidator);
        var combiner = new ResultCombiner();
        ResultCombiner = combiner;
        MultiQueryCoordinator = new MultiQueryCoordinator(
            this,
            new Dictionary<string, IMultiTargetRunner>(StringComparer.Ordinal)
            {
                [Providers.SqlServer] = new SqlServerMultiRunner(this, sqlValidator: readOnlyValidator),
                [Providers.BigQuery] = new BigQueryMultiRunner(this, crossEngineRunner),
            },
            combiner: combiner,
            sqlValidator: readOnlyValidator,
            providerOf: LiveProvider);
        if (publish is not null)
        {
            JobSettled = new BigQueryJobSettledNotifier(publish);
            this.bigQuery.JobSettled = JobSettled.Enqueue;
            memoryTimer = new Timer(_ => { ReportMemory(); ReportIndexMemory(wait: false); IndexChanges.Tick(); JobSettled.Tick(); this.store.Rooms.Trim(Environment.TickCount64); }, null, 1000, 1000);
        }
    }

    /// <summary>The service as the backend process runs it. Test hooks, and the budget override VARIA_RESULT_BUDGET_BYTES,
    /// and the failing fingerprint VARIA_TEST_FINGERPRINT_FAILS, apply only with VARIA_BACKEND_TEST_HOOKS=1; main passes those
    /// variables only to unpackaged smoke runs.</summary>
    public static SqlService FromEnvironment(Func<object, bool>? publish)
    {
        var hooks = Environment.GetEnvironmentVariable("VARIA_BACKEND_TEST_HOOKS") == "1";
        long? budget = hooks && long.TryParse(Environment.GetEnvironmentVariable("VARIA_RESULT_BUDGET_BYTES"), NumberStyles.None, CultureInfo.InvariantCulture, out var bytes) && bytes > 0 ? bytes : null;
        // The user's limit, in MiB, as main read it from the settings when it started this process.
        var limit = ResultStore.LimitFromEnvironment(Environment.GetEnvironmentVariable("VARIA_RESULT_MEMORY_MIB"));
        // The product packs hidden results (ResultPacker), which turns the store's packing on request.
        var service = new SqlService(ResultStore.FromSystem(budget, limit), hooks, publish, packHidden: true, bigQuery: BigQueryEnvironment.FromEnvironment());
        if (ObjectSearchService.TestFingerprint(hooks, Environment.GetEnvironmentVariable(ObjectSearchService.FailingFingerprintVariable)) is { } failing)
            service.search.ReloadFingerprint = failing;
        return service;
    }

    public IReadOnlyList<string> Methods { get; }
    /// <summary>The BigQuery engine (the checks reach its connections and limits through it).</summary>
    internal BigQueryService BigQuery => bigQuery;
    /// <summary>Stored query results (the live checks read them back through it).</summary>
    public ResultStore Results => store;
    /// <summary>Object Explorer's node provider (the checks set its test options).</summary>
    public ExplorerService Explorer => explorer;
    /// <summary>The object index (the checks set its limits and read its budget).</summary>
    internal ObjectSearchService Search => search;
    /// <summary>The explorer.index.changed EVENT's sender (the index calls it; the memory timer retries what was refused).</summary>
    internal IndexChangedNotifier IndexChanges { get; }
    /// <summary>The bigquery.jobSettled EVENT's sender (queued and retried on the memory timer so billed jobs are never dropped).</summary>
    internal BigQueryJobSettledNotifier? JobSettled { get; }
    /// <summary>Script As (the checks set its test options).</summary>
    public ScriptingService Scripting => scripting;
    /// <summary>Object actions (the checks reach its dry run and test options).</summary>
    public ActionService Actions => actions;
    /// <summary>The SSIS Catalog's reads (the checks point it at a fake catalog through its options).</summary>
    public SsisService Ssis => ssis;
    /// <summary>The SSIS Catalog's writes (the checks reach its session seam; it shares Ssis's options).</summary>
    public SsisActionService SsisActions => ssisActions;
    /// <summary>Microsoft Entra ID (the checks replace its token source).</summary>
    internal EntraService Entra => entra;
    /// <summary>Live subscriptions (the checks count them).</summary>
    internal LiveService Live => live;
    /// <summary>Activity Monitor's Details and Kill (the checks shorten their budgets).</summary>
    internal SessionActions SessionActions => sessionActions;
    internal DeadlockReader Deadlocks => deadlocks;
    bool ILiveHost.TestHooks => hooks;
    BigQueryService? ILiveHost.BigQuery => bigQuery;
    bool ILiveHost.IsConnected(string connectionId) => connections.ContainsKey(connectionId);
    Plans.LivePlanTarget? ILiveHost.QueryPlan(string connectionId, string queryId) => queries.TryGetValue(queryId, out var query) && query.ConnectionIds.Contains(connectionId)
        ? Volatile.Read(ref query.PlanTarget) : null;
    string? ILiveHost.ServerOf(string connectionId) => ServerOf(connectionId);
    ResultStore ILiveHost.Store => store;
    ServerProfile? ILiveHost.Profile(string connectionId) => connections.ContainsKey(connectionId) && profiles.TryGetValue(connectionId, out var profile) ? profile : null;
    /// <summary>The live views' pools: idle connection resiliency is off, so a session that was killed or dropped is a
    /// CONNECTION_LOST value and a new session id in the next tick, never a silent reconnect under the old one.</summary>
    SqlConnection ILiveHost.PoolConnection(string connectionId, string? database, string suffix) => PoolConnection(connectionId, database, suffix, reconnect: false);
    Task ILiveHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);
    IReadOnlyCollection<VariaClient> ILiveHost.Clients => [.. connections.Values.Select(text => new SqlConnectionStringBuilder(text)).Select(builder => new VariaClient(builder.ApplicationName, Workstation(builder))).Distinct()];

    /// <summary>The host name SqlClient sends at login: the Workstation ID when one is set, else this machine's name.</summary>
    internal static string Workstation(SqlConnectionStringBuilder builder) => builder.WorkstationID is { Length: > 0 } id ? id : Environment.MachineName;

    IReadOnlySet<int> ILiveHost.OwnSessions(string connectionId) => ownSessions.Sessions(connectionId, ServerOf);
    /// <summary>Varia's own session ids (the checks record and read them).</summary>
    internal OwnSessionLedger OwnSessions => ownSessions;
    /// <summary>The ids the pooled connections were given (the checks record a stale one, as a cleared pool leaves it).</summary>
    internal OwnSessionLedger PoolSessionLedger => poolSessions;

    /// <summary>Own: under one of Varia's own program names (a pool's, Object Actions'), which the Activity Monitor trusts; a plain
    /// pooled connection is recorded only for freeing a database.</summary>
    private sealed record Owner(string ConnectionId, bool Pooled, string? PrincipalId)
    {
        /// <summary>A pooled connection's settings as its pool is keyed by (an opened connection no longer gives its password).</summary>
        internal string? PoolSettings { get; init; }
        /// <summary>The session its last open was given was not one of Varia's own known ones before.</summary>
        internal bool NewSession { get; set; }
        /// <summary>Opened by <see cref="RecordLeftoverAsync"/>, whose time limit is no reason to look for another session.</summary>
        internal bool Finding { get; set; }
        private readonly Lock cleanupGate = new();
        private int opening;
        private int abandoned;
        private int own;
        private Task? rejectedCleanup;
        internal bool Own { get => Volatile.Read(ref own) != 0; set => Volatile.Write(ref own, value ? 1 : 0); }
        internal bool Opening { get => Volatile.Read(ref opening) != 0; set => Volatile.Write(ref opening, value ? 1 : 0); }
        internal bool Abandoned { get => Volatile.Read(ref abandoned) != 0; set => Volatile.Write(ref abandoned, value ? 1 : 0); }
        internal Task? RejectedCleanup => Volatile.Read(ref rejectedCleanup);
        internal Task GetOrStartRejectedCleanup(Func<Task> start)
        {
            if (Volatile.Read(ref rejectedCleanup) is { } existing) return existing;
            lock (cleanupGate)
            {
                if (rejectedCleanup is { } locked) return locked;
                var started = start();
                Volatile.Write(ref rejectedCleanup, started);
                return started;
            }
        }
    }

    /// <summary>Marks a connection made for a connection id under one of Varia's own program names (a pool's, Object
    /// Actions'), or a plain pooled one (<paramref name="own"/> false), so <see cref="Open"/> records the session it is given.
    /// Every such connection must be made through here.</summary>
    private SqlConnection Owned(SqlConnection connection, string connectionId, bool own = true)
    {
        lock (owners)
        {
            // A factory may have captured its settings immediately before Disconnect removed the target. Absence is not
            // the explicit identity-free profile used by offline seams: never downgrade it into an unguarded owner.
            if (!connections.ContainsKey(connectionId) || !profiles.TryGetValue(connectionId, out var profile))
                throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
            if (owners.TryGetValue(connection, out var existing))
            {
                if (existing.ConnectionId != connectionId) throw new RequestException("AUTH_IDENTITY", ConnectionPrincipal.ChangedMessage);
                // A plain factory can be promoted to an own-session role (isolated estimated plans), but its
                // identity and the single state-change guard must keep the same Owner that Open marks as opening.
                if (own) existing.Own = true;
                return connection;
            }
            // Session recovery can authenticate again during a later command, outside the guarded Open above.
            var principal = profile.PrincipalId;
            if (principal is not null)
                connection.ConnectionString = new SqlConnectionStringBuilder(connection.ConnectionString) { ConnectRetryCount = 0 }.ConnectionString;
            if (entraPools.TryGetValue(connectionId, out var authentication)) authentication.Configure(connection);
            var pooled = new SqlConnectionStringBuilder(connection.ConnectionString).Pooling;
            var owner = new Owner(connectionId, pooled, principal) { Own = own, PoolSettings = pooled ? connection.ConnectionString : null };
            owners.AddOrUpdate(connection, owner);
            if (principal is not null)
                connection.StateChange += (sender, change) =>
                {
                    if (change.CurrentState != System.Data.ConnectionState.Open) return;
                    if (owner.Abandoned)
                    {
                        // A cancelled unpooled open finished late: fence any command without clearing unrelated pool
                        // entries or raising a spurious AUTH_IDENTITY; OpenUnpooledAsync's continuation disposes it.
                        CommandTracker.RejectConnection(connection);
                        return;
                    }
                    if (owner.Opening) return;
                    // A library must not silently authenticate this target again after central preflight has returned.
                    CommandTracker.RejectConnection(connection);
                    // Close waits for OpenAsync's completion, so calling it from that open's callback waits on itself.
                    // Refuse all commands first, remove its pool's unverified physical session, then close after unwinding.
                    SqlConnection.ClearPool(connection);
                    var cleanup = owner.GetOrStartRejectedCleanup(() => CloseRejectedConnection(connection));
                    _ = cleanup.ContinueWith(static task => { _ = task.Exception; }, CancellationToken.None,
                        TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                    throw new RequestException("AUTH_IDENTITY", ConnectionPrincipal.ChangedMessage);
                };
            if (pooled && pools.TryGetValue(connectionId, out var used)) used.TryAdd(connection.ConnectionString, 0);
            return connection;
        }
    }

    /// <summary>Records the session id an owned connection was given as it opened (a pooled connection keeps its physical
    /// session's), and lets it go as the connection closes, so the Activity Monitor knows Varia's own sessions by what Varia
    /// holds, not by what a client may claim at login. Done in <see cref="Open"/>, so every host that opens an owned connection
    /// records it.</summary>
    private void Record(SqlConnection connection)
    {
        if (!owners.TryGetValue(connection, out var owner) || connection.State != System.Data.ConnectionState.Open || !connections.ContainsKey(owner.ConnectionId)) return;
        OwnSessionLedger[] ledgers = owner.Own ? owner.Pooled ? [ownSessions, poolSessions] : [ownSessions] : owner.Pooled ? [poolSessions] : [];
        if (ledgers.Length == 0) return;
        var session = connection.ServerProcessId;
        foreach (var ledger in ledgers)
        {
            var added = ledger.Opened(owner.ConnectionId, session, owner.Pooled);
            if (ledger == ownSessions) owner.NewSession = added;
        }
        System.Data.StateChangeEventHandler? closed = null;
        closed = (_, change) =>
        {
            if (change.CurrentState == System.Data.ConnectionState.Open) return;
            connection.StateChange -= closed;
            foreach (var ledger in ledgers) ledger.Closed(owner.ConnectionId, session);
        };
        connection.StateChange += closed;
        // A connection that closed before the handler was in place said so to nobody.
        if (connection.State != System.Data.ConnectionState.Open) closed(connection, new(System.Data.ConnectionState.Open, connection.State));
    }

    /// <summary>The pools whose left-over session is being recorded, and whether another open was cancelled meanwhile.</summary>
    private readonly Dictionary<(string ConnectionId, string Settings), bool> leftovers = [];
    /// <summary>The most sessions taken from a pool at once to find the left-over one.</summary>
    private const int LeftoverLimit = 8;
    /// <summary>How long finding one may take in all: a profile's connect timeout may be 0, no limit, or an hour. The checks set it.</summary>
    internal TimeSpan LeftoverBudget { get; set; } = TimeSpan.FromSeconds(30);
    /// <summary>How often one has been looked for, for the checks: a search may be over before they look at <see cref="FindingLeftovers"/>.</summary>
    internal int LeftoverSearches { get; private set; }
    /// <summary>The pools whose left-over session is being looked for (the checks wait for none).</summary>
    internal int FindingLeftovers { get { lock (leftovers) return leftovers.Count; } }

    /// <summary>SqlClient does not stop a login that a pooled open waits for: a cancelled open leaves it to finish, and its session goes to
    /// the pool without any connection having been given its id, so the Activity Monitor would list it as a stranger's. The pool answers
    /// opens in turn, so one that nobody cancels is given that session: it is recorded and goes back to the pool. Where the login failed
    /// the pool answers with that failure, and there is nothing to record; one that takes longer than <see cref="LeftoverBudget"/> is let be.</summary>
    private void RecordLeftover(Owner owner)
    {
        var key = (owner.ConnectionId, owner.PoolSettings!);
        lock (leftovers)
        {
            if (leftovers.ContainsKey(key)) { leftovers[key] = true; return; }
            leftovers[key] = false;
            LeftoverSearches++;
        }
        _ = Task.Run(async () =>
        {
            while (true)
            {
                await RecordLeftoverAsync(owner);
                lock (leftovers)
                {
                    if (!leftovers[key]) { leftovers.Remove(key); return; }
                    leftovers[key] = false;
                }
            }
        });
    }
    private async Task RecordLeftoverAsync(Owner owner)
    {
        // Sessions already known may be idle in the pool too: they are held until the unknown one comes.
        var held = new List<SqlConnection>();
        using var limit = new CancellationTokenSource(LeftoverBudget);
        try
        {
            bool found;
            do
            {
                // Refused once the connection id is disconnected.
                var connection = Owned(new SqlConnection(owner.PoolSettings), owner.ConnectionId);
                held.Add(connection);
                if (owners.TryGetValue(connection, out var finding)) finding.Finding = true;
                await Open(connection, limit.Token);
                found = !owners.TryGetValue(connection, out var given) || given.NewSession;
            }
            while (!found && held.Count < LeftoverLimit);
        }
        catch (Exception error) when (error is not OutOfMemoryException) { }
        finally
        {
            foreach (var connection in held)
                try { await connection.DisposeAsync(); }
                catch (Exception error) when (error is not OutOfMemoryException) { }
        }
    }
    bool IActivityHost.IsConnected(string connectionId) => connections.ContainsKey(connectionId);
    ServerProfile? IActivityHost.Profile(string connectionId) => ((ILiveHost)this).Profile(connectionId);
    /// <summary>Activity Monitor's session actions read on the monitor's pool, in master where the live pool is (LiveConnections.Pool).</summary>
    SqlConnection IActivityHost.MonitorConnection(string connectionId) =>
        PoolConnection(connectionId, LiveConnections.Pool("server", "activity", Profile(connectionId), ssis.Options.CatalogDatabase).Database, LiveConnections.ServerSuffix, reconnect: false);
    SqlConnection IActivityHost.KillConnection(string connectionId) => ((IActionHost)this).Connection(connectionId);
    Task IActivityHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);
    IReadOnlyCollection<string> IActivityHost.ApplicationNames() =>
        connections.Values.Select(connectionString => new SqlConnectionStringBuilder(connectionString).ApplicationName).ToHashSet(StringComparer.Ordinal);
    string ILiveHost.SsisCatalog => ssis.Options.CatalogDatabase;
    bool ILiveHost.SsisIgnoresLinux => ssis.Options.IgnoreLinuxHost;

    /// <summary>The server a connection reaches: its own name (SERVERPROPERTY('ServerName'), probed at connect), so two
    /// connections to one server count as one whatever name, login or database they used; the connection's data source when
    /// the probe failed. Null when the id is not connected.</summary>
    internal string? ServerOf(string connectionId)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) return null;
        if (profiles.TryGetValue(connectionId, out var profile) && !string.IsNullOrWhiteSpace(profile.ServerName)) return "server:" + profile.ServerName.Trim().ToUpperInvariant();
        return "source:" + new SqlConnectionStringBuilder(connectionString).DataSource.Trim().ToUpperInvariant();
    }

    /// <summary>Cancellation and cleanup never wait for a slot, and scripts are bounded by the per-tab session limit, so
    /// long-running queries cannot starve Object Explorer and connection requests of the 8 metadata slots. Result reads,
    /// copies and exports take one of 16 result slots.</summary>
    public RequestLane LaneOf(string method) => method switch
    {
        "query.execute" or "query.executeMulti" or "query.parse" or "plans.estimate" or "results.remoteQuery" or "query.attach" or "bigquery.windowedProfile" => RequestLane.Query,
        "results.read" or "results.copy" or "results.export" or "results.view" or "results.identify" or "results.findRows" or "results.diff" or "results.search" or "results.profile" or "results.selectionStats" or "results.pivot" or "results.combine" or "results.distinct" or "results.distinctRead" or "results.distinctTick" or "results.diffSeek" => RequestLane.Results,
        "explorer.children" or "explorer.peek" or "explorer.peekDependencies" or "explorer.peekDefinition" or "explorer.dependencies" or "explorer.index" or "explorer.indexStatus" or "explorer.search" or "explorer.search.more" or "agent.profile" => RequestLane.Explorer,
        "actions.execute" => RequestLane.Actions,
        "ssis.describe" or "ssis.execute" or "ssis.catalogSetup" or "ssis.execution" or "ssis.packageRuns" => RequestLane.Ssis,
        "ssisStudio.openSolution" or "ssisStudio.openProject" or "ssisStudio.createProject" or "ssisStudio.closeSolution"
            or "ssisStudio.loadProject" or "ssisStudio.unloadProject" or "ssisStudio.unlockProject"
            or "ssisStudio.openStandalonePackage" or "ssisStudio.setSecret"
            or "ssisStudio.createPackage" or "ssisStudio.addExistingPackage" or "ssisStudio.renamePackage"
            or "ssisStudio.duplicatePackage" or "ssisStudio.deletePackage" or "ssisStudio.setEntryPointPackage"
            or "ssisStudio.scripts.inspect" or "ssisStudio.scripts.extract" or "ssisStudio.scripts.stageTierA"
            or "ssisStudio.scripts.finalizeTierA" or "ssisStudio.scripts.stageTierB" or "ssisStudio.scripts.finalizeTierB"
            or "ssisStudio.scripts.discoverRefs" or "ssisStudio.scripts.indexShared" or "ssisStudio.scripts.scanContract"
            or "ssisStudio.scripts.updateBindings" or "ssisStudio.scripts.detach"
            or "ssisStudio.scripts.inspectTarget" or "ssisStudio.scripts.ensureExternalized" or "ssisStudio.scripts.updateConfig"
            or "ssisStudio.scripts.syncWrappers" or "ssisStudio.scripts.linkShared" or "ssisStudio.scripts.promoteToShared"
            or "ssisStudio.getProjectParams" or "ssisStudio.saveProjectParams" or "ssisStudio.getPackageVariables"
            or "ssisStudio.savePackageVariables" or "ssisStudio.evaluateExpression"
            or "ssisStudio.listConnections" or "ssisStudio.saveConnection" or "ssisStudio.deleteConnection"
            or "ssisStudio.moveConnectionScope" or "ssisStudio.testConnection"
            or "ssisStudio.loadPackageGraph" or "ssisStudio.savePackageGraph" or "ssisStudio.savePackageLayout" or "ssisStudio.checkPackageFiles"
            or "ssisStudio.getProjectProperties" or "ssisStudio.saveProjectProperties" or "ssisStudio.getPackageProperties" or "ssisStudio.savePackageProperties"
            or "ssisStudio.readPackageXml" or "ssisStudio.applyPackageXml"
            or "ssisStudio.loadDataFlow" or "ssisStudio.saveDataFlow" or "ssisStudio.refreshMetadata"
            or "ssisStudio.planSchemaPropagation" or "ssisStudio.applySchemaPropagation"
            or "ssisStudio.buildIspac" or "ssisStudio.diffDeploy" or "ssisStudio.deployProject" or "ssisStudio.importProject"
            or "ssisStudio.diagnostics.lintPackage" or "ssisStudio.diagnostics.buildValidationProjectStream" or "ssisStudio.diagnostics.readValidationProjectStreamChunk"
            or "ssisStudio.search.query" or "ssisStudio.search.references"
            or "ssisStudio.envMatrix.load" or "ssisStudio.envMatrix.generateSyncScript" or "ssisStudio.envMatrix.applySync"
            or "ssisStudio.blueprints.list" or "ssisStudio.blueprints.get" or "ssisStudio.blueprints.save"
            or "ssisStudio.blueprints.instantiate" or "ssisStudio.blueprints.delete" or "ssisStudio.blueprints.insertSharedScript"
            or "ssisStudio.blueprints.checkUpdates" or "ssisStudio.blueprints.previewReapply" or "ssisStudio.blueprints.reapply"
            or "ssisStudio.perf.listRuns" or "ssisStudio.perf.loadRun"
            or "ssisStudio.portability.analyze" or "ssisStudio.portability.applyTierBMigration"
            or "ssisStudio.plugins.list" or "ssisStudio.plugins.install" or "ssisStudio.plugins.remove" or "ssisStudio.plugins.pin" or "ssisStudio.plugins.probeTools" => RequestLane.SsisStudio,
        "live.subscribe" or "activity.details" or "activity.sessionPlan" or "activity.bufferPoolSnapshot" or "deadlocks.list" or "deadlocks.get" => RequestLane.Live,
        // Kill Process takes no metadata slot: it runs at once under its own gates, as object actions do under theirs.
        "activity.kill" => RequestLane.Actions,
        // Editor lookups, completion and hover run slotless under the search service's own waiter caps so cold-part waits never consume metadata slots.
        "language.lookup" or "language.complete" or "language.hover" or "language.classifySafety" or "language.resolveStatement" or "language.formatSql" => RequestLane.Lookup,
        "system.health" or "connections.disconnect" or "bigquery.account" or "bigquery.projects" or "bigquery.endIdleSessions" or "bigquery.cancelJobs" or "bigquery.jobs.cancel" or "query.cancel" or "query.session.close" or "query.session.state" or "query.transactionAction" or "results.close" or "results.pinBaseline" or "results.unpinBaseline" or "results.renameBaseline" or "results.rowBytes" or "results.viewClose" or "results.distinctClose" or "results.rowIds" or "results.setMemoryLimit" or "results.visibility" or "entra.cache.clear" or "explorer.indexStore.configure" or "explorer.indexStore.clear" or "explorer.index.setMemoryLimit" or "explorer.search.close" or "network.configure"
            or "live.update" or "language.status" or "language.refresh" or "language.close" => RequestLane.Control,
        SynthesizeMethod when hooks => RequestLane.Metadata,
        _ when Array.IndexOf(MethodNames, method) < 0 => RequestLane.Control,
        _ => RequestLane.Metadata
    };

    /// <summary>Stop on DDL and on SSIS Catalog writes answers with the steps that completed, once SQL Server ends the statement.</summary>
    public bool AnswersStop(string method) => method is "actions.execute" or "ssis.execute";

    /// <summary>The methods whose frames may carry a password or a sensitive value: methodPolicies' sensitive entries
    /// (tests/validation.test.ts compares the two lists), zeroed here as main zeroes its copy.</summary>
    internal static readonly string[] SensitiveMethods = ["language.describeOutput", "connections.connect", "connections.databases", "connections.changePassword", "connections.preview", "ssis.execute", "actions.execute", "bigquery.account", "bigquery.projects", "bigquery.cancelJobs", "explorer.indexStore.configure", "network.configure", "ssisStudio.createProject", "ssisStudio.unlockProject", "ssisStudio.setSecret", "ssisStudio.saveProjectProperties", "ssisStudio.applyPackageXml", "ssisStudio.buildIspac", "ssisStudio.importProject", "ssisStudio.envMatrix.applySync", "ssisStudio.diff.stageChunk", "ssisStudio.diff.semantic"];
    public bool Sensitive(string method) => Array.IndexOf(SensitiveMethods, method) >= 0;

    /// <summary>The methods whose responses may carry sensitive values (e.g. decrypted package XML): methodPolicies'
    /// sensitiveResponse entries (tests/validation.test.ts compares the two lists), zeroed here after writing as main
    /// zeroes its copy after decoding.</summary>
    internal static readonly string[] SensitiveResponseMethods = ["ssisStudio.readPackageXml", "ssisStudio.diagnostics.buildValidationProjectStream", "ssisStudio.diagnostics.readValidationProjectStreamChunk"];
    public bool SensitiveResponse(string method) => Array.IndexOf(SensitiveResponseMethods, method) >= 0;

    /// <summary>The result memory budget: global, and the most one query may use.</summary>
    public (long GlobalBytes, long QueryBytes) ResultBudget => (store.GlobalBytes, store.QueryBytes);

    /// <summary>The request's token: CANCEL frames and its header deadline. Live checks call without a context.</summary>
    private static CancellationToken Token(RequestContext? context) => context?.Token ?? CancellationToken.None;

    /// <summary>Which engine owns a connection handle. Every handle is SQL Server's until a BigQuery service registers its own;
    /// offline checks put a stub provider here.</summary>
    internal Func<string, string?> ConnectionProvider { get; set; }
    /// <summary>Which engine owns the query, session or result a handle-less request names; null leaves it SQL Server's, as
    /// every such id is today. Offline checks put a stub provider here.</summary>
    internal Func<string, JsonElement, string?>? RequestProvider { get; set; }

    /// <summary>The engine a request is for: the options' <c>provider</c> for a method that opens a connection, the handle's
    /// for one that names a <c>connectionId</c> (a language request's, in its context), and otherwise the engine that owns the query, session or result it names.</summary>
    internal string ProviderOf(string method, JsonElement parameters)
    {
        if (Array.IndexOf(Providers.ParameterMethods, method) >= 0) return Providers.OfOptions(parameters);
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("connectionId", out var id) && id.ValueKind == JsonValueKind.String)
            return ConnectionProvider(id.GetString()!) ?? Providers.SqlServer;
        // A language request names its connection in its context.
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("context", out var context) && context.ValueKind == JsonValueKind.Object
            && context.TryGetProperty("connectionId", out var contextId) && contextId.ValueKind == JsonValueKind.String)
            return ConnectionProvider(contextId.GetString()!) ?? Providers.SqlServer;
        // BigQuery's handle-less methods (bigquery.account, bigquery.projects) are BigQuery's by declaration.
        if (Providers.Of(method) is [Providers.BigQuery]) return Providers.BigQuery;
        return RequestProvider?.Invoke(method, parameters) ?? Providers.SqlServer;
    }

    /// <summary>Main refuses a method for a connection of another engine before sending it; this checks again first thing,
    /// before any service runs, and answers UNSUPPORTED_PROVIDER as an error response.</summary>
    internal void CheckProvider(string method, JsonElement parameters)
    {
        if (!Providers.Of(method).Contains(ProviderOf(method, parameters)))
            throw new RequestException("UNSUPPORTED_PROVIDER", "This method is not available for this kind of connection.");
    }

    public async Task<object> DispatchAsync(string method, JsonElement parameters, JsonSerializerOptions json, RequestContext? context = null)
    {
        CheckProvider(method, parameters);
        return await RouteAsync(method, parameters, json, context);
    }

    private async Task<object> RouteAsync(string method, JsonElement parameters, JsonSerializerOptions json, RequestContext? context) => method switch
    {
        "system.health" => health ??= new
        {
            ProtocolVersion = ProtocolLimits.Version,
            Runtime = RuntimeInformation.FrameworkDescription,
            Platform = RuntimeInformation.OSDescription,
            SmoVersion = typeof(Server).Assembly.GetName().Version?.ToString(),
            SqlClientVersion = typeof(SqlConnection).Assembly.GetName().Version?.ToString(),
            // From a native call, so the published layout's e_sqlite3 really loaded (the packaged smoke asserts it).
            SqliteVersion = Varia.Backend.Search.IndexDbNative.Version
        },
        "connections.connect" => Providers.OfOptions(parameters) == Providers.BigQuery
            ? await bigQuery.ConnectAsync(Read<BigQueryConnectOptions>(parameters, json), Token(context), context)
            : await ConnectAsync(ReadConnect(parameters, json), Token(context), context),
        "connections.databases" => Providers.OfOptions(parameters) == Providers.BigQuery
            ? await bigQuery.DiscoverDatasetsAsync(Read<BigQueryConnectOptions>(parameters, json), Token(context))
            : await DiscoverDatabasesAsync(ReadConnect(parameters, json), Token(context)),
        "connections.changePassword" => await ChangePasswordAsync(Read<ChangePasswordArgs>(parameters, json), Token(context)),
        "connections.discover" => await discovery.DiscoverAsync(Read<DiscoveryArgs>(parameters, json), Token(context)),
        "connections.preview" => ConnectionSettings.Preview(ReadConnect(parameters, json)),
        "connections.disconnect" => await DisconnectAsync(Read<ConnectionArgs>(parameters, json)),
        "bigquery.account" => await bigQuery.AccountAsync(Read<BigQueryCredentialArgs>(parameters, json), Token(context)),
        "bigquery.projects" => await bigQuery.ProjectsAsync(Read<BigQueryProjectsArgs>(parameters, json), Token(context)),
        "bigquery.connectionProjects" => await bigQuery.ConnectionProjectsAsync(Read<BigQueryConnectionProjectsArgs>(parameters, json), Token(context)),
        "bigquery.setDefaultDataset" => await bigQuery.SetDefaultDatasetAsync(Read<BigQuerySetDefaultDatasetArgs>(parameters, json), Token(context)),
        "bigquery.dryRun" => await BigQueryDryRunAsync(Read<BigQueryDryRunArgs>(parameters, json), Token(context)),
        "bigquery.properties" => await bigQuery.PropertiesAsync(Read<BigQueryPropertiesArgs>(parameters, json), Token(context)),
        "bigquery.jobs.get" => await bigQuery.JobDetailsAsync(Read<BigQueryJobArgs>(parameters, json), Token(context)),
        "bigquery.jobs.cancel" => await bigQuery.CancelHistoryJobAsync(Read<BigQueryJobArgs>(parameters, json), Token(context)),
        "bigquery.jobs.plan" => await bigQuery.JobPlanAsync(Read<BigQueryJobPlanArgs>(parameters, json), Token(context)),
        "bigquery.copyToTable" => await BigQueryCopyToTableAsync(Read<BigQueryCopyToTableArgs>(parameters, json), context),
        "bigquery.windowedProfile" => await BigQueryWindowedProfileAsync(Read<BigQueryWindowedProfileArgs>(parameters, json), Token(context)),
        "bigquery.resetSessionDefaults" => await ResetSessionDefaultsAsync(Read<BigQueryResetDefaultsArgs>(parameters, json), Token(context)),
        "bigquery.indexEstimate" => await bigQuery.IndexEstimateAsync(Read<BigQueryIndexEstimateArgs>(parameters, json), Token(context)),
        "language.status" => GetLanguageStatus(parameters, json),
        "language.complete" => await language.CompleteAsync(Read<LanguageRequest>(parameters, json), Token(context)),
        "language.hover" => (object?)await language.HoverAsync(Read<LanguageRequest>(parameters, json), Token(context), context?.Remaining) ?? null!,
        "language.diagnostics" => await language.DiagnosticsAsync(Read<LanguageDiagnosticsRequest>(parameters, json), Token(context)),
        "language.queryHints" => await language.QueryHintsAsync(QueryHintRequest.Read(parameters), Token(context)),
        "language.describeOutput" => await DescribeOutputAsync(DescribeOutputRequest.Read(parameters), Token(context)),
        "language.refresh" => await language.RefreshAsync(Read<LanguageRefreshRequest>(parameters, json), Token(context)),
        "language.close" => await language.CloseAsync(Read<LanguageCloseArgs>(parameters, json).DocumentId, Token(context)),
        "language.definition" => (object?)await definitions.ResolveAsync(Read<LanguageRequest>(parameters, json), Token(context)) ?? null!,
        "connections.identity" => await IdentityAsync(Read<IdentityArgs>(parameters, json), Token(context)),
        "databases.list" => Read<ConnectionArgs>(parameters, json) is var listArgs && bigQuery.Owns(listArgs.ConnectionId)
            ? await bigQuery.DatasetsAsync(listArgs.ConnectionId, Token(context))
            : await DatabasesAsync(listArgs, Token(context)),
        "tables.columns" => await ColumnsAsync(Read<TableArgs>(parameters, json), Token(context)),
        "query.execute" => await ExecuteAsync(Read<QueryArgs>(parameters, json), context),
        "query.executeMulti" => await ExecuteMultiAsync(Read<QueryMultiArgs>(parameters, json), context),
        "query.parse" => await ParseAsync(Read<QueryParseArgs>(parameters, json), context),
        "plans.parse" => PlanParser.Read(Read<PlanParseArgs>(parameters, json), Token(context)),
        "plans.estimate" => await EstimateAsync(Read<EstimatedPlanArgs>(parameters, json), context),
        "query.cancel" => Cancel(Read<CancelArgs>(parameters, json)),
        "query.session.close" => await CloseSessionAsync(Read<SessionArgs>(parameters, json), Token(context)),
        "query.session.state" => await SessionStateAsync(Read<SessionStateArgs>(parameters, json), Token(context)),
        "query.transactionAction" => await TransactionActionAsync(Read<TransactionActionArgs>(parameters, json), Token(context)),
        "results.read" => await ReadResultsAsync(Read<ResultsReadArgs>(parameters, json), context),
        "results.remoteQuery" => await RemoteQueryAsync(Read<RemoteQueryArgs>(parameters, json), context),
        "query.attach" => await AttachBigQueryAsync(Read<BigQueryAttachArgs>(parameters, json), context),
        "bigquery.endIdleSessions" => await bigQuery.EndIdleSessionsAsync(Read<BigQueryEndIdleArgs>(parameters, json), Token(context)),
        "bigquery.cancelJobs" => await bigQuery.CancelJobsAsync(Read<BigQueryCancelJobsArgs>(parameters, json), Token(context)),
        "results.close" => CloseResults(Read<ResultsCloseArgs>(parameters, json)),
        "results.pinBaseline" => PinBaseline(Read<ResultsPinBaselineArgs>(parameters, json), context),
        "results.unpinBaseline" => UnpinBaseline(Read<ResultsUnpinBaselineArgs>(parameters, json)),
        "results.renameBaseline" => RenameBaseline(Read<ResultsRenameBaselineArgs>(parameters, json)),
        "results.visibility" => SetVisibility(Read<ResultsVisibilityArgs>(parameters, json)),
        "results.setMemoryLimit" => SetMemoryLimit(Read<ResultsMemoryLimitArgs>(parameters, json)),
        "results.rowBytes" => RowBytes(Read<ResultsRowBytesArgs>(parameters, json)),
        "results.view" => await ViewAsync(Read<ResultsViewArgs>(parameters, json), context),
        "results.viewClose" => CloseViews(Read<ResultsViewCloseArgs>(parameters, json)),
        "results.identify" => await IdentifyAsync(Read<ResultsIdentifyArgs>(parameters, json), context),
        "results.rowIds" => RowIds(Read<ResultsRowIdsArgs>(parameters, json)),
        "results.findRows" => await FindRowsAsync(Read<ResultsFindRowsArgs>(parameters, json), Token(context)),
        "results.diff" => await DiffAsync(Read<ResultsDiffArgs>(parameters, json), context),
        "results.diffSeek" => await DiffSeekAsync(Read<ResultsDiffSeekArgs>(parameters, json), Token(context)),
        "results.search" => await SearchAsync(Read<ResultsSearchArgs>(parameters, json), Token(context)),
        "results.profile" => await ProfileAsync(Read<ResultsProfileArgs>(parameters, json), context),
        "results.selectionStats" => await SelectionStatsAsync(Read<ResultsSelectionStatsArgs>(parameters, json), context),
        "results.pivot" => await PivotAsync(Read<ResultsPivotArgs>(parameters, json), context),
        "results.combine" => await CombineAsync(Read<ResultsCombineArgs>(parameters, json), context),
        "results.distinct" => await DistinctAsync(Read<ResultsDistinctArgs>(parameters, json), context),
        "results.distinctRead" => await DistinctReadAsync(Read<ResultsDistinctReadArgs>(parameters, json), Token(context)),
        "results.distinctTick" => await DistinctTickAsync(Read<ResultsDistinctTickArgs>(parameters, json), Token(context)),
        "results.distinctClose" => CloseSnapshots(Read<ResultsDistinctCloseArgs>(parameters, json)),
        "results.copy" => await jobs.CopyAsync(Read<ResultsCopyArgs>(parameters, json), context),
        "results.export" => await jobs.ExportAsync(Read<ResultsExportArgs>(parameters, json), context),
        "explorer.children" => Read<ExplorerChildrenArgs>(parameters, json) is var childrenArgs && bigQuery.Owns(childrenArgs.ConnectionId)
            ? await bigQuery.ChildrenAsync(childrenArgs, Varia.Backend.Explorer.ExplorerCatalog.Current, Token(context)) : await explorer.ChildrenAsync(childrenArgs, Token(context)),
        "explorer.peek" => await explorer.PeekAsync(Read<PeekArgs>(parameters, json), Token(context)),
        "explorer.peekDependencies" => await explorer.PeekDependenciesAsync(Read<PeekArgs>(parameters, json), Token(context)),
        "explorer.dependencies" => await explorer.DependenciesAsync(Read<DependenciesArgs>(parameters, json), Token(context)),
        "explorer.peekDefinition" => await explorer.PeekDefinitionAsync(Read<PeekDefinitionArgs>(parameters, json), Token(context)),
        // The build reports how far it got as droppable explorer.index.progress EVENTs on the request.
        "explorer.index" => Read<ObjectIndexArgs>(parameters, json) is var indexArgs && bigQuery.Owns(indexArgs.ConnectionId)
            ? await search.IndexBigQueryAsync(indexArgs, bigQuery, Token(context), context is null ? null : value => context.SendEvent(value, droppable: true))
            : await search.IndexAsync(SqlServerIndexArgs(indexArgs), Token(context), context is null ? null : value => context.SendEvent(value, droppable: true)),
        "explorer.indexStatus" => Read<ObjectIndexStatusArgs>(parameters, json) is var statusArgs && bigQuery.Owns(statusArgs.ConnectionId)
            ? search.IndexStatus(statusArgs, bigQuery: true) : search.IndexStatus(statusArgs),
        "explorer.search" => Read<ObjectSearchArgs>(parameters, json) is var searchArgs && bigQuery.Owns(searchArgs.ConnectionId)
            ? search.Search(searchArgs, Token(context), bigQuery: true) : search.Search(searchArgs, Token(context)),
        "explorer.search.more" => Read<ObjectSearchMoreArgs>(parameters, json) is var moreArgs && bigQuery.Owns(moreArgs.ConnectionId)
            ? await search.SearchMoreAsync(moreArgs, Token(context), bigQuery: true) : await search.SearchMoreAsync(moreArgs, Token(context)),
        "explorer.search.close" => Read<ObjectSearchCloseArgs>(parameters, json) is var closeArgs && bigQuery.Owns(closeArgs.ConnectionId)
            ? search.SearchClose(closeArgs, bigQuery: true) : search.SearchClose(closeArgs),
        "scripting.script" => Read<ScriptArgs>(parameters, json) is var scriptArgs && bigQuery.Owns(scriptArgs.ConnectionId)
            ? await bigQuery.ScriptAsync(scriptArgs, scripting.Validate(scriptArgs, Providers.BigQuery).Target, scriptArgs.Verb, Token(context)) : await scripting.ScriptAsync(scriptArgs, Token(context)),
        "actions.describe" => await actions.DescribeAsync(Read<ActionDescribeArgs>(parameters, json), Token(context)),
        "actions.script" => await actions.ScriptAsync(Read<ActionArgs>(parameters, json), Token(context)),
        // A long step's 3211 progress goes out as droppable action.progress EVENTs on the request (ActionProgress).
        "actions.execute" => await ExecuteActionWithLanguagePausedAsync(Read<ActionArgs>(parameters, json), Token(context), context is null ? null : value => context.SendEvent(value, droppable: true)),
        "entra.cache.clear" => ClearEntra(Read<EntraCacheArgs>(parameters, json)),
        "explorer.indexStore.configure" => ConfigureIndexStore(Read<IndexStoreConfigureArgs>(parameters, json)),
        "explorer.indexStore.clear" => await ClearIndexStoreAsync(Read<IndexStoreClearArgs>(parameters, json)),
        "explorer.index.setMemoryLimit" => SetIndexMemoryLimit(Read<IndexMemoryLimitArgs>(parameters, json)),
        "network.configure" => Network.Apply(Read<NetworkConfigureArgs>(parameters, json)),
        "ssis.describe" => await ssis.DescribeAsync(Read<SsisDescribeArgs>(parameters, json), Token(context)),
        "ssis.execute" => await ssisActions.ExecuteAsync(Read<SsisExecuteArgs>(parameters, json), Token(context)),
        "ssis.catalogSetup" => await ssis.CatalogSetupAsync(Read<SsisCatalogSetupArgs>(parameters, json), Token(context)),
        "ssis.execution" => await ssis.ExecutionAsync(Read<SsisExecutionArgs>(parameters, json), Token(context)),
        "ssis.packageRuns" => await ssis.PackageRunsAsync(Read<SsisPackageRunsArgs>(parameters, json), Token(context)),
        "live.subscribe" => await live.SubscribeAsync(Read<LiveSubscribeArgs>(parameters, json), context, json),
        "live.update" => live.Update(Read<LiveUpdateArgs>(parameters, json), json),
        "activity.details" => await sessionActions.DetailsAsync(Read<ActivityDetailsArgs>(parameters, json), Token(context)),
        "activity.kill" => await sessionActions.KillAsync(Read<ActivityKillArgs>(parameters, json), Token(context)),
        "activity.sessionPlan" => await sessionActions.SessionPlanAsync(Read<ActivitySessionPlanArgs>(parameters, json), Token(context)),
        "activity.bufferPoolSnapshot" => await sessionActions.BufferPoolSnapshotAsync(Read<ActivityBufferPoolSnapshotArgs>(parameters, json), Token(context)),
        "queryStore.query" => await queryStore.QueryAsync(Read<QueryStoreQueryArgs>(parameters, json), Token(context)),
        "deadlocks.list" => await deadlocks.ListAsync(Read<DeadlocksListArgs>(parameters, json), Token(context)),
        "deadlocks.get" => await deadlocks.GetAsync(Read<DeadlocksGetArgs>(parameters, json), Token(context)),
        "agent.profile" => await explorer.AgentProfileAsync(Read<AgentProfileArgs>(parameters, json), Token(context)),
        "agent.historyMessage" => await actions.HistoryMessageAsync(Read<AgentHistoryMessageArgs>(parameters, json), Token(context)),
        "agent.errorLogs" => await actions.ErrorLogsAsync(Read<AgentErrorLogsArgs>(parameters, json), Token(context)),
        "agent.counterValues" => await actions.CounterValuesAsync(Read<AgentCounterValuesArgs>(parameters, json), Token(context)),
        "language.parse" => await StepParser.ParseAsync(Read<LanguageParseArgs>(parameters, json), Token(context)),
        "language.lookup" => await LookupIndexAsync(Read<LanguageLookupArgs>(parameters, json), context),
        "language.hydrate" => await HydrateIndexAsync(Read<LanguageHydrateArgs>(parameters, json), Token(context)),
        "language.classifySafety" => await ClassifySafetyAsync(QueryCtePreviews.Requested(parameters)
            ? QueryCtePreviews.ReadSafety(parameters) : Read<ClassifySafetyArgs>(parameters, json), Token(context)),
        "language.resolveStatement" => await ResolveStatementAsync(Read<ResolveStatementArgs>(parameters, json), Token(context)),
        "language.formatSql" => await FormatSqlAsync(Read<FormatSqlArgs>(parameters, json), Token(context)),
        _ when method.StartsWith("ssisStudio.", StringComparison.Ordinal) => await ssisStudio.DispatchAsync(method, parameters, json, Token(context)),
        SynthesizeMethod when hooks => Synthesize(Read<SynthesizeArgs>(parameters, json), Token(context)),
        _ => throw new RequestException("METHOD_NOT_FOUND", "Unsupported backend method.")
    };

    /// <summary>language.lookup: the editor's completion, hover and lazy schema preview drawer read the connection's Search Objects index
    /// in process, from one snapshot (both BigQuery and SQL Server), warming cold tiers when requested and taking a fresh snapshot once attached.</summary>
    private async Task<LanguageLookupResult> LookupIndexAsync(LanguageLookupArgs args, RequestContext? context)
    {
        EditorLookup.Validate(args);
        var maxWait = search.ClampWaitBudget(search.HoverWaitBudget, context?.Remaining);
        var token = Token(context);
        if (bigQuery.Owns(args.ConnectionId))
        {
            var billing = ((IBigQueryIndexSource)bigQuery).BillingProject(args.ConnectionId);
            return await search.LookupBigQueryAsync(args, billing, maxWait, token);
        }
        _ = Profile(args.ConnectionId);
        return await search.LookupSqlAsync(args, maxWait, token);
    }

    /// <summary>language.hydrate: free on-demand tables.get / routines.get schema hydration for referenced BigQuery objects.</summary>
    private Task<LanguageHydrateResult> HydrateIndexAsync(LanguageHydrateArgs args, CancellationToken token) =>
        search.HydrateBigQueryAsync(args, bigQuery, token);

    /// <summary>Marks the Search Objects index of a SQL Server connection stale where a script may have changed objects
    /// (<see cref="TsqlChanges.Scan"/>): each database current when it ran DDL, each database a three-part name in DDL or a procedure
    /// call names, and the server's own objects for server-level and database DDL. Free: nothing is read.</summary>
    internal void MarkSqlIndexStale(string connectionId, string sql, string? started, string? ended) =>
        MarkIndexStale(connectionId, sql, started, ended);

    private void MarkIndexStale(string connectionId, string sql, string? started, string? ended)
    {
        if (TsqlChanges.Marks(sql, started, ended) is { } marks) search.MarkSqlStaleIn(connectionId, marks.Databases, marks.Everywhere);
    }

    /// <summary>explorer.index for SQL Server: BigQuery's refresh options are refused.</summary>
    private static ObjectIndexArgs SqlServerIndexArgs(ObjectIndexArgs args) =>
        args.StarredProjects is null && args.AllProjects is null && args.MaxProjects is null && args.Scope is null && args.MissingOnly is null && args.Bulk is null && args.Refresh is null
            && args.SkipShortLived is null ? args
        : throw new RequestException("INVALID_PARAMS", "Invalid object index request: starredProjects, allProjects, maxProjects, scope, missingOnly, refresh, bulk and skipShortLived are BigQuery's.");

    private static T Read<T>(JsonElement value, JsonSerializerOptions json) => value.Deserialize<T>(json)
        ?? throw new RequestException("INVALID_PARAMS", "Parameters are required.");

    /// <summary>The connection options union: the provider first, then SQL Server's strict record. CheckProvider has already
    /// refused another engine's options, since no method that opens a connection serves one yet. The record reads
    /// <c>provider</c> itself rather than the options being rewritten without it, which would copy the password into
    /// buffers nothing zeroes; it is cleared so options are equal however the request spelled SQL Server.</summary>
    private static ConnectOptions ReadConnect(JsonElement value, JsonSerializerOptions json) => Providers.OfOptions(value) == Providers.SqlServer
        ? Read<ConnectOptions>(value, json) with { Provider = null }
        : throw new RequestException("UNSUPPORTED_PROVIDER", "This method is not available for this kind of connection.");

    private static string Name(string? value, int maxLength = 128)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > maxLength)
            throw new RequestException("INVALID_PARAMS", "A valid server, database, or object name is required.");
        return value;
    }

    internal async Task<ConnectionInfo> ConnectAsync(ConnectOptions options, CancellationToken token, RequestContext? context = null)
    {
        using var background = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (options.NonInteractive) background.CancelAfter(EntraConnectScope.BackgroundLimit);
        token = background.Token;
        using var providerScope = new EntraConnectScope(token);
        if (!EntraModes.IsKnown(options.Authentication))
            throw new RequestException("INVALID_PARAMS", "Unsupported authentication mode.");
        entra.Refuse(options);
        var builder = ConnectBuilder(options);
        if (options.NonInteractive) builder.ConnectTimeout = builder.ConnectTimeout == 0 ? 15 : Math.Min(builder.ConnectTimeout, 15);
        // For MFA without a user name, the connection string kept names the account its token is for.
        var (opened, connectionString, providerPrincipal) = await OpenForUserAsync(builder.ConnectionString, options, null, token);
        await using var connection = opened;
        // Entra group/login names and SQL SIDs cannot identify the actual token account. Never fall back to them.
        var principalId = EntraModes.IsEntra(options.Authentication) ? ConnectionPrincipal.Require(providerPrincipal) : null;
        ServerProfile profile;
        try
        {
            profile = await ProbeProfile(connection, token);
            principalId ??= ConnectionPrincipal.Require(profile.PrincipalId ?? await ProbePrincipal(connection, token));
        }
        catch (Exception error) when (!token.IsCancellationRequested && error is not (RequestException or OperationCanceledException)
            && ConnectionFailures.Describe(error, options.Server, ConnectionFailures.UsesKerberos(options), KerberosProbe.Inspect) is { } failure)
        {
            // A pooled server can reject authentication when its first command resets the session. Preserve that SQL
            // error with Connect's details, just as a failure during Open, instead of hiding it behind metadata fallback.
            throw EntraFailures.WithClearHint(failure, options.Authentication);
        }
        profile = profile with { PrincipalId = principalId };
        token.ThrowIfCancellationRequested();
        string database, serverVersion;
        int? pooledSession;
        try
        {
            // Snapshot every physical-session property before publishing a logical target. A loss here must not leave
            // an id that main never received and therefore cannot disconnect.
            database = connection.Database;
            serverVersion = connection.ServerVersion;
            pooledSession = new SqlConnectionStringBuilder(connection.ConnectionString).Pooling ? connection.ServerProcessId : null;
        }
        catch (InvalidOperationException) when (connection.State != System.Data.ConnectionState.Open)
        {
            throw new RequestException("CONNECTION_LOST", "The connection closed before sign-in completed. Reconnect and try again.");
        }
        var id = Register(connectionString, profile, database);
        if (context is not null)
        {
            var released = 0;
            void Release()
            {
                if (Interlocked.Exchange(ref released, 1) != 0) return;
                // Disconnect retires the exact unpublished id and its pools synchronously before its first await. Any
                // asynchronous language cleanup is observed; no document could have learned this dropped receipt's id.
                var cleanup = DisconnectAsync(new ConnectionArgs(id));
                _ = cleanup.ContinueWith(static task => { _ = task.Exception; }, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            }
            context.Unsent = context.Dropped = Release;
        }
        // The connect's own session waits in the plain pool, in the connection's database, until the pool prunes it.
        if (pooledSession is { } session)
        {
            poolSessions.Opened(id, session, pooled: true);
            poolSessions.Closed(id, session);
        }
        var probed = profile.ProductVersion is not null;
        return new(id, options.Server, database, serverVersion, options.DisplayName, options.Color, builder.CommandTimeout,
            profile.ProductVersion, profile.Login, probed ? profile.EngineEdition : null, probed ? profile.Linux : null, principalId, BindingRevisionOf(id),
            DefaultSchema: profile.DefaultSchema);
    }

    /// <summary>Records a connected profile under a new id: its settings, the server's profile, and the database its session
    /// landed in (the login's default when the settings name none). ConnectAsync's, and the offline checks', which have no server.</summary>
    internal string Register(string connectionString, ServerProfile profile, string database)
    {
        var id = Guid.NewGuid().ToString();
        lock (bindingGate)
        {
            if (profile.PrincipalId?.StartsWith("entra:", StringComparison.Ordinal) == true)
                entraPools[id] = new(entra, connectionString, profile.PrincipalId);
            profiles[id] = profile;
            homes[id] = database;
            connections[id] = connectionString;
            pools[id] = new() { [connectionString] = 0 };
            bindingRevisions[id] = 0;
        }
        return id;
    }

    /// <summary>The connection's settings, which its other pools derive from. SqlClient's pool blocking (Auto blocks for every
    /// server but Azure SQL) keeps a failed open's exception and rethrows it for every open during 5 to 60 seconds without
    /// trying: a Connect after kinit, or Object Explorer's retry after a ticket expired, would show the stale failure (and,
    /// with a ticket now there, the wrong Kerberos advice). Every open the user asks for must reach the server.</summary>
    internal static SqlConnectionStringBuilder ConnectBuilder(ConnectOptions options)
    {
        var builder = ConnectionSettings.Build(options);
        builder.PoolBlockingPeriod = PoolBlockingPeriod.NeverBlock;
        return builder;
    }

    /// <summary>Opens connections made from a connected profile: query sessions, Object Explorer, Script As, object actions,
    /// and database and column lists (<see cref="OpenConnection"/>, then the Entra mapping, which never opens a browser), and
    /// records the session of a connection made through <see cref="Owned"/>. The live checks replace it to fail as an
    /// expired Kerberos ticket does.</summary>
    internal Func<SqlConnection, CancellationToken, Task> Open { get; set; }
    /// <summary>The open inside <see cref="Open"/>; the live checks replace it to fail as a revoked Entra sign-in does, so the
    /// mapping around it is the production one.</summary>
    internal Func<SqlConnection, CancellationToken, Task> OpenConnection { get; set; } = ConnectionFailures.OpenAsync;
    /// <summary>The identity-only authenticated SQL/Windows probe; the offline checks replace network I/O.</summary>
    internal Func<SqlConnection, CancellationToken, Task<string?>> ProbePrincipal { get; set; } = ConnectionPrincipal.ProbeSidAsync;
    /// <summary>The optional metadata stage; checks model a server rejecting a pooled login at its first command.</summary>
    internal Func<SqlConnection, CancellationToken, Task<ServerProfile>> ProbeProfile { get; set; } = ServerProfile.ProbeAsync;
    /// <summary>Close outside SqlClient's StateChange callback. Live checks hold this to verify the command fence while
    /// an unapproved synchronous open still has a physical session; cleanup exceptions are always observed.</summary>
    internal Func<SqlConnection, Task> CloseRejectedConnection { get; set; } = static connection => Task.Run(connection.Dispose);
    internal Task RejectedOpenCleanupAsync(SqlConnection connection) => owners.TryGetValue(connection, out var owner) ? owner.RejectedCleanup ?? Task.CompletedTask : Task.CompletedTask;

    /// <summary>Replaces SqlConnection.ChangePassword for offline checks.</summary>
    internal Action<string, string>? RunChangePassword { get; set; }

    /// <summary>connections.changePassword: changes an expired (18487) or MUST_CHANGE (18488) SQL Server Authentication
    /// login password off the thread pool under bounded, abandonable concurrency without logging secrets.</summary>
    internal async Task<ChangePasswordResult> ChangePasswordAsync(ChangePasswordArgs args, CancellationToken token)
    {
        if (args.Options is null)
            throw new RequestException("INVALID_PARAMS", "Connection options are required.");
        if (args.Options.Provider is not null and not Providers.SqlServer)
            throw new RequestException("UNSUPPORTED_PROVIDER", "This method is not available for this kind of connection.");
        if (args.Options.Authentication != "sql")
            throw new RequestException("INVALID_PARAMS", "Password changes apply only to SQL Server authentication.");
        if (string.IsNullOrEmpty(args.NewPassword) || args.NewPassword.Length > 128)
            throw new RequestException("INVALID_PARAMS", "New password must be between 1 and 128 characters.");
        if (string.IsNullOrEmpty(args.Options.Password))
            throw new RequestException("INVALID_PARAMS", "Current password is required.");
        var options = args.Options with { Provider = null };
        var builder = ConnectionSettings.Build(options);
        builder.Pooling = false;
        // Keep abandoned ChangePassword calls bounded even when the profile disables ConnectTimeout.
        if (builder.ConnectTimeout == 0) builder.ConnectTimeout = 15;
        try
        {
            await ConnectionFailures.ChangePasswordAsync(builder.ConnectionString, args.NewPassword, token, RunChangePassword);
            return new ChangePasswordResult(true);
        }
        catch (Exception error) when (!token.IsCancellationRequested && error is not (RequestException or OperationCanceledException))
        {
            if (ConnectionFailures.Describe(error, options.Server, kerberos: false, static () => KerberosState.Unknown) is { } failure)
                throw failure;
            if (error is ArgumentException)
                throw new RequestException("INVALID_PARAMS", "Invalid password or connection properties.");
            throw;
        }
    }

    internal async Task<List<DatabaseInfo>> DiscoverDatabasesAsync(ConnectOptions options, CancellationToken token)
    {
        using var background = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (options.NonInteractive) background.CancelAfter(EntraConnectScope.BackgroundLimit);
        token = background.Token;
        using var providerScope = new EntraConnectScope(token);
        static string BuildDiscoveryString(ConnectOptions source)
        {
            var builder = ConnectionSettings.Build(source);
            if (source.NonInteractive) builder.ConnectTimeout = builder.ConnectTimeout == 0 ? 15 : Math.Min(builder.ConnectTimeout, 15);
            builder.Pooling = false;
            return builder.ConnectionString;
        }
        // Use the login's default database first to discover choices even if the typed database is stale.
        // FailoverPartner requires a non-empty Initial Catalog in SqlClient, so clear it alongside AttachDbFilename here.
        var advanced = options.Advanced ?? new();
        var blankString = BuildDiscoveryString(options with { Database = "", Advanced = advanced with { AttachDbFilename = "", FailoverPartner = "", FailoverPartnerSpn = "" } });
        entra.Refuse(options);
        // One budget for the opens and the read; an MFA sign-in in the browser between two opens has its own 3 minutes.
        var budget = new OpenBudget(DiscoveryLimit);
        SqlConnection opened;
        try
        {
            (opened, _, _) = await OpenForUserAsync(blankString, options, budget, token);
        }
        catch (RequestException error) when (ShouldRetryDiscoverWithDatabase(error, options, token, budget))
        {
            // Contained database users and logins with an unavailable default database cannot sign in without Database Name;
            // keep FailoverPartner on this retry since Initial Catalog is present.
            var databaseString = BuildDiscoveryString(options with { Advanced = advanced with { AttachDbFilename = "" } });
            (opened, _, _) = await OpenForUserAsync(databaseString, options, budget, token);
        }
        await using var connection = opened;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(budget.Remaining);
        return await ReadDatabasesAsync(connection, deadline.Token);
    }

    private static bool ShouldRetryDiscoverWithDatabase(RequestException error, ConnectOptions options, CancellationToken token, OpenBudget budget) =>
        !token.IsCancellationRequested
        && !string.IsNullOrWhiteSpace(options.Database)
        && budget.Remaining > TimeSpan.Zero
        && error is { Code: "SQL_ERROR", Details.Number: 18456 or 4060 or 4064 or 916 };
    /// <summary>Load databases' deadline (30 seconds), not counting a browser sign-in; the checks shorten it.</summary>
    internal TimeSpan DiscoveryLimit { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>A deadline shared by a request's opens and what follows them, which a browser sign-in between two opens does
    /// not use up.</summary>
    private sealed class OpenBudget(TimeSpan total)
    {
        private TimeSpan spent;
        internal TimeSpan Remaining => spent < total ? total - spent : TimeSpan.Zero;

        internal async Task<T> SpendAsync<T>(Func<TimeSpan, Task<T>> work)
        {
            var watch = Stopwatch.StartNew();
            try { return await work(Remaining); }
            finally { spent += watch.Elapsed; }
        }
    }

    /// <summary>Opens a connection the user is choosing (connect and database discovery), so a failure carries its details,
    /// integrated authentication on Linux and macOS (Kerberos through SqlClient's managed SNI) says what to fix, and
    /// Microsoft Entra MFA signs in through the browser when it must (EntraService). A cancelled or timed-out attempt is
    /// left to the host, which answers it CANCELLED or TIMEOUT; Stop answers at once, even while SqlClient still waits.</summary>
    /// <param name="budget">The opens' deadline, if any (the sign-in between two opens is not counted).</param>
    private async Task<(SqlConnection Connection, string ConnectionString, string? PrincipalId)> OpenForUserAsync(string connectionString, ConnectOptions options, OpenBudget? budget, CancellationToken token)
    {
        try
        {
            return await entra.OpenForUserAsync(connectionString, options.Server,
                (text, cancel) => budget is null ? OpenUser(text, null, cancel) : budget.SpendAsync(remaining => OpenUser(text, remaining, cancel)),
                static connection => connection.ClientConnectionId, token, allowInteractive: !options.NonInteractive);
        }
        catch (Exception error) when (!token.IsCancellationRequested && error is not (RequestException or OperationCanceledException)
            && ConnectionFailures.Describe(error, options.Server, ConnectionFailures.UsesKerberos(options), KerberosProbe.Inspect) is { } failure)
        {
            throw EntraFailures.WithClearHint(failure, options.Authentication);
        }
    }

    /// <summary>One open of a connection the user is choosing, under its own time limit, if any. The checks replace it to fail
    /// as a login that needs a Microsoft Entra sign-in does.</summary>
    internal Func<string, TimeSpan?, CancellationToken, Task<SqlConnection>> OpenUser { get; set; } = OpenAttemptAsync;

    private static async Task<SqlConnection> OpenAttemptAsync(string connectionString, TimeSpan? limit, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (limit is { } value) deadline.CancelAfter(value);
        return await OpenAbandonableAsync(new SqlConnection(connectionString), deadline.Token);
    }

    /// <summary>Opens the connection, or gives it up at once when the token is cancelled: SqlClient does not stop a login
    /// while it gets a token (its provider runs synchronously) or while a credential chain runs, so the abandoned open
    /// finishes on its own, bounded by the connect timeout, and the connection is closed then. Owns the connection: it is
    /// returned open, or disposed.</summary>
    /// <param name="open">Replaces SqlConnection.OpenAsync (the checks).</param>
    internal static async Task<SqlConnection> OpenAbandonableAsync(SqlConnection connection, CancellationToken token, Func<SqlConnection, CancellationToken, Task>? open = null)
    {
        Task opening;
        try
        {
            opening = open is not null ? open(connection, token)
                : ConnectionFailures.IsUnpooled(connection) ? await ConnectionFailures.AcquireAndStartUnpooledOpenAsync(connection, token)
                : connection.OpenAsync(token);
        }
        catch { await connection.DisposeAsync(); throw; }
        try
        {
            await opening.WaitAsync(token);
            return connection;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested && !opening.IsCompleted)
        {
            _ = opening.ContinueWith(static (task, state) =>
            {
                _ = task.Exception;
                try { ((SqlConnection)state!).Dispose(); }
                catch (Exception error) when (error is not OutOfMemoryException) { }
            }, connection, CancellationToken.None, TaskContinuationOptions.None, TaskScheduler.Default);
            throw;
        }
        catch
        {
            if (opening.IsFaulted) _ = opening.Exception;
            await connection.DisposeAsync();
            throw;
        }
    }

    /// <summary>explorer.indexStore.configure, which only main sends, as each backend becomes ready and when its settings
    /// change: where the saved Search Objects index lives, under which key, and within what limit (<see cref="IndexStore.Configure"/>).
    /// The Memory panel's figure follows by an explorer.index.memory event.</summary>
    private IndexStoreStatus ConfigureIndexStore(IndexStoreConfigureArgs args)
    {
        var status = search.Store.Configure(args);
        ReportIndexMemory(wait: false);
        return status;
    }

    /// <summary>explorer.index.setMemoryLimit (main only): Tools › Options' index memory limit in MiB, applied at once
    /// as each backend becomes ready and whenever the setting changes. The Memory panel's figure follows by an
    /// explorer.index.memory event.</summary>
    private IndexMemoryLimitResult SetIndexMemoryLimit(IndexMemoryLimitArgs args)
    {
        if (args.LimitMiB is not { } mib || mib < ObjectIndexLimits.MinMemoryMiB || mib > ObjectIndexLimits.MaxMemoryMiB)
            throw new RequestException("INVALID_PARAMS", $"The index memory limit must be {ObjectIndexLimits.MinMemoryMiB} to {ObjectIndexLimits.MaxMemoryMiB} MiB.");
        search.SetMemoryLimit(mib);
        ReportIndexMemory(wait: false);
        return new IndexMemoryLimitResult(search.Budget.Limit);
    }

    /// <summary>explorer.indexStore.clear (Clear Saved Search Indexes): deletes the saved index files, drops cold/over-cap
    /// units, re-announces fully hot units to the new file when saving is on, and emits <c>invalidated</c> so connected indexed
    /// sources clear lookup caches and rebuild.</summary>
    private async Task<object> ClearIndexStoreAsync(IndexStoreClearArgs _)
    {
        // Not configured yet (main waits for its settings, or for a key store that has not answered): the backend does not know
        // the folder, and "nothing to clear" would not be true.
        if (!search.Store.Configured) throw new RequestException("NOT_READY", "The saved search indexes cannot be cleared yet: Varia is still waiting for the system key store or its settings. Nothing was deleted.");
        var cleared = await search.Store.ClearAsync();
        ReportIndexMemory(wait: false);
        return cleared;
    }

    string? IObjectSearchHost.HomeDatabase(string connectionId) =>
        connections.TryGetValue(connectionId, out var connectionString) ? DatabaseOf(connectionId, connectionString) : null;

    IReadOnlyList<string> IObjectSearchHost.PriorityDatabases(string connectionId)
    {
        var active = language.ActiveDatabases(connectionId);
        var home = ((IObjectSearchHost)this).HomeDatabase(connectionId);
        if (string.IsNullOrEmpty(home)) return active;
        if (active.Count == 0) return [home];
        var result = new List<string>(active.Count + 1);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var db in active)
            if (seen.Add(db)) result.Add(db);
        if (seen.Add(home)) result.Add(home);
        return result;
    }

    /// <summary>Help › Clear Entra ID Token Cache.</summary>
    private object ClearEntra(EntraCacheArgs _)
    {
        entra.Clear();
        return new EntraCacheClearResult(true);
    }

    /// <summary>Reads the default credential cache's principal for connections.identity (KerberosProbe.Identity); the checks
    /// replace it.</summary>
    internal Func<KerberosIdentity> IdentityProbe { get; set; } = KerberosProbe.Identity;
    private readonly Lock identityGate = new();
    private Task<KerberosIdentity>? identityLookup;

    /// <summary>The Connect dialog's User Name under Windows Authentication off Windows. Each dialog asks, so a credential
    /// cache that does not answer (a stuck KCM daemon) holds one pool thread, every caller waits on that one lookup, and
    /// each request still ends (and frees its metadata slot) at its deadline.</summary>
    internal async Task<IntegratedIdentity> IdentityAsync(IdentityArgs _, CancellationToken token)
    {
        Task<KerberosIdentity> lookup;
        lock (identityGate)
        {
            if (identityLookup is not { IsCompleted: false }) identityLookup = Task.Run(IdentityProbe, CancellationToken.None);
            lookup = identityLookup;
        }
        var identity = await lookup.WaitAsync(token);
        return new(identity.State == KerberosState.Valid ? KerberosProbe.Bounded(identity.Principal) : null);
    }

    private async Task<object> DisconnectAsync(ConnectionArgs args)
    {
        // A BigQuery handle has none of the SQL Server state below.
        if (bigQuery.Owns(args.ConnectionId))
        {
            // Its running queries end as cancelled before the client they read through is disposed (a job left running was
            // detached first); its idle sessions end, and those holding a detached job are left to BigQuery.
            foreach (var query in queries.Values.Where(query => query.ConnectionIds.Contains(args.ConnectionId))) query.Cancel();
            // Its Job History views end with disconnected before the client they read through is disposed.
            live.Forget(args.ConnectionId);
            var disconnected = await bigQuery.DisconnectAsync(args.ConnectionId, CancellationToken.None);
            await language.ForgetConnectionAsync(args.ConnectionId);
            bqFormatCatalogCache.ForgetConnection(args.ConnectionId);
            search.Forget(args.ConnectionId);
            IndexChanges.Forget(args.ConnectionId);
            ReportIndexMemory();
            return disconnected;
        }
        bool removed;
        string? connectionString;
        lock (bindingGate)
        {
            removed = connections.TryRemove(args.ConnectionId, out connectionString);
            bindingRevisions.Remove(args.ConnectionId);
        }
        profiles.TryRemove(args.ConnectionId, out _);
        serverScopeInMaster.TryRemove(args.ConnectionId, out _);
        homes.TryRemove(args.ConnectionId, out _);
        ownSessions.Forget(args.ConnectionId);
        poolSessions.Forget(args.ConnectionId);
        explorer.Forget(args.ConnectionId);
        search.Forget(args.ConnectionId);
        IndexChanges.Forget(args.ConnectionId);
        ReportIndexMemory();
        scripting.Forget(args.ConnectionId);
        actions.Forget(args.ConnectionId);
        ssis.Forget(args.ConnectionId);
        ssisActions.Forget(args.ConnectionId);
        live.Forget(args.ConnectionId);
        sessionActions.Forget(args.ConnectionId);
        queryStore.Forget(args.ConnectionId);
        deadlocks.Forget(args.ConnectionId);
        foreach (var query in queries.Values.Where(query => query.ConnectionIds.Contains(args.ConnectionId))) query.Cancel();
        // Session() checks the target and stores a new session under sessionGate, so one it was creating as the target went
        // is either found here or refused NOT_CONNECTED, never left behind. Closing waits on the network, so it is outside.
        var closing = new List<QuerySession>();
        lock (sessionGate)
            foreach (var item in sessions.Where(item => item.Value.ConnectionId == args.ConnectionId))
                if (sessions.TryRemove(item.Key, out var session)) closing.Add(session);
        foreach (var session in closing) session.Close();
        // Results stay readable, copyable and saveable after a disconnect, as in SSMS.
        // Each initial catalog has its own pool; clear every one this connection used.
        entraPools.TryRemove(args.ConnectionId, out var authentication);
        if (removed && pools.TryRemove(args.ConnectionId, out var used))
            foreach (var pooled in used.Keys)
            {
                using var connection = new SqlConnection(pooled);
                authentication?.Configure(connection);
                SqlConnection.ClearPool(connection);
            }
        await language.ForgetConnectionAsync(args.ConnectionId);
        return new { Disconnected = removed };
    }

    internal SqlConnection CreateConnection(string id, string? database = null, bool stateful = false)
    {
        if (!connections.TryGetValue(id, out var connectionString))
            throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString);
        if (database is not null) builder.InitialCatalog = Name(database);
        else if (!stateful && serverScopeInMaster.ContainsKey(id)) builder.InitialCatalog = "master";
        if (stateful)
        {
            // Never let idle connection recovery silently replace a tab's SQL session state.
            builder.ConnectRetryCount = 0;
            // Closing a tab must end its server session so open transactions roll back and release locks;
            // a pooled connection would keep them open until the pool reused or pruned it.
            builder.Pooling = false;
        }
        else if (pools.TryGetValue(id, out var used)) used.TryAdd(builder.ConnectionString, 0);
        return Owned(new SqlConnection(builder.ConnectionString), id, own: false);
    }

    ServerProfile IExplorerHost.Profile(string connectionId) => Profile(connectionId);
    ServerProfile IScriptingHost.Profile(string connectionId) => Profile(connectionId);
    ServerProfile IActionHost.Profile(string connectionId) => Profile(connectionId);

    /// <summary>Object actions' own connection: unpooled, so DDL settings and a database it used never outlive the request,
    /// and never retried, so a DDL request is never sent twice. It starts in master on box servers, so it never holds the
    /// database it renames or drops.</summary>
    SqlConnection IActionHost.Connection(string connectionId)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString) { Pooling = false, ConnectRetryCount = 0, CommandTimeout = 0, InitialCatalog = "master" };
        builder.ApplicationName = Program(builder.ApplicationName, ActionsProgram);
        return Owned(new SqlConnection(builder.ConnectionString), connectionId);
    }

    SqlConnection IActionHost.DatabaseConnection(string connectionId, string database)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString) { Pooling = false, ConnectRetryCount = 0, CommandTimeout = 0, InitialCatalog = Name(database) };
        builder.ApplicationName = Program(builder.ApplicationName, ActionsProgram);
        return Owned(new SqlConnection(builder.ConnectionString), connectionId);
    }

    ServerProfile IQueryStoreHost.Profile(string connectionId) => Profile(connectionId);
    SqlConnection IQueryStoreHost.Connection(string connectionId, string database) => PoolConnection(connectionId, Name(database), QueryStorePool);
    Task IQueryStoreHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);

    Task IActionHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);

    /// <summary>Critic A5, for every connection of this backend to the same server: when its own database (the Connect dialog's
    /// Database, or the login's default) is the one an action needs to itself, its server-scope pools open in master from now on,
    /// unless its login cannot open master (a contained database user, or a sign-in the probe could not check); then its idle
    /// pools in the database are cleared. True when it cleared a pool.</summary>
    public bool FreeDatabase(string connectionId, string database)
    {
        var cleared = false;
        foreach (var id in SameServer(connectionId))
        {
            if (connections.TryGetValue(id, out var current) && string.Equals(DatabaseOf(id, current), database, StringComparison.OrdinalIgnoreCase)
                && profiles.TryGetValue(id, out var profile) && profile.ServerScopeInMaster)
                serverScopeInMaster.TryAdd(id, 0);
            cleared |= ClearPoolsFor(id, database);
        }
        return cleared;
    }

    /// <summary>The session ids of the pooled connections of every connection to the server: those still in a database a moment
    /// after FreeDatabase cleared its pools are the backend's own, which the server is ending.</summary>
    public IReadOnlySet<int> PoolSessions(string connectionId) => poolSessions.Sessions(connectionId, ServerOf);

    /// <summary>The SPIDs of the open query sessions on connections to the server (IActionHost.QuerySessions).</summary>
    public IReadOnlySet<int> QuerySessions(string connectionId)
    {
        var server = ServerOf(connectionId);
        return server is null ? new HashSet<int>() : sessions.Values.Where(session => session.Spid is not null && session.Connection.State == System.Data.ConnectionState.Open
            && ServerOf(session.ConnectionId) == server).Select(session => session.Spid!.Value).ToHashSet();
    }

    /// <summary>The open query sessions on connections to the server by SPID, each with its session id (IActionHost.QueryTabs).</summary>
    public IReadOnlyDictionary<int, string> QueryTabs(string connectionId)
    {
        var server = ServerOf(connectionId);
        var tabs = new Dictionary<int, string>();
        if (server is null) return tabs;
        foreach (var (id, session) in sessions)
            if (session.Spid is { } spid && session.Connection.State == System.Data.ConnectionState.Open && ServerOf(session.ConnectionId) == server) tabs[spid] = id;
        return tabs;
    }

    private static string Program(string application, string suffix)
    {
        return ActivityCatalog.ProgramName(application, suffix);
    }

    IReadOnlyList<string> IActionHost.SameServer(string connectionId) => SameServer(connectionId);

    /// <summary>The connection itself, then every other connection of this backend that reaches its server (ServerOf).</summary>
    private List<string> SameServer(string connectionId)
    {
        if (ServerOf(connectionId) is not { } server) return [];
        return [connectionId, .. connections.Keys.Where(id => id != connectionId && ServerOf(id) == server)];
    }

    /// <summary>The database a connection string's sessions open in: its Initial Catalog, or the connection's home (the login's
    /// default, read at connect) when it names none.</summary>
    private string? DatabaseOf(string connectionId, string connectionString) =>
        new SqlConnectionStringBuilder(connectionString).InitialCatalog is { Length: > 0 } catalog ? catalog : homes.TryGetValue(connectionId, out var home) ? home : null;

    /// <summary>Where a connection's server-scope pools open: null (its own database) until an action freed that database, then master.</summary>
    internal string? ServerScopeDatabase(string connectionId) => serverScopeInMaster.ContainsKey(connectionId) ? "master" : null;

    /// <summary>Idle pooled connections in the database (Object Explorer's and scripting's per-database pools, and a server-scope
    /// pool whose database it is, named or the login's default) keep it in use: DROP DATABASE and MODIFY NAME would fail while the
    /// server stays connected. Clearing them closes the idle ones; busy ones are discarded when they return. True when it cleared a pool.</summary>
    public bool ClearPoolsFor(string connectionId, string database)
    {
        language.Reset();
        if (!pools.TryGetValue(connectionId, out var used)) return false;
        var cleared = false;
        foreach (var pooled in used.Keys)
        {
            if (!string.Equals(DatabaseOf(connectionId, pooled), database, StringComparison.OrdinalIgnoreCase)) continue;
            using var connection = new SqlConnection(pooled);
            if (entraPools.TryGetValue(connectionId, out var authentication)) authentication.Configure(connection);
            SqlConnection.ClearPool(connection);
            cleared = true;
        }
        return cleared;
    }

    /// <summary>After a rename or drop of a database that a connection to this server was opened in (the Connect dialog's Database,
    /// or the login's default), every connection derived from it would fail to open: each such connection moves to the new name,
    /// or to master after a drop, and the old database's pools are cleared.</summary>
    public void DatabaseChanged(string connectionId, string database, string? newName)
    {
        lock (bindingGate)
        {
            foreach (var id in SameServer(connectionId))
            {
                // First: a pool whose settings name no database is in the home, which changes below.
                ClearPoolsFor(id, database);
                if (!connections.TryGetValue(id, out var current) || !string.Equals(DatabaseOf(id, current), database, StringComparison.OrdinalIgnoreCase)) continue;
                var builder = new SqlConnectionStringBuilder(current) { InitialCatalog = newName ?? "master" };
                var revision = NextBindingRevision(id);
                if (!connections.TryUpdate(id, builder.ConnectionString, current)) continue;
                homes[id] = builder.InitialCatalog;
                if (pools.TryGetValue(id, out var used)) used.TryAdd(builder.ConnectionString, 0);
                BindingChanged(new(id, revision, NewDatabase: builder.InitialCatalog));
            }
        }
    }

    /// <summary>After Login Properties changed a SQL Server login's password: each connection to the same server that signed in as
    /// that login with SQL Server authentication (its profile's SUSER_SNAME, so never a contained database user or another login of a
    /// similar name) keeps the new password for its later sessions. Sessions already open stay signed in.</summary>
    public void PasswordChanged(string connectionId, string login, string password)
    {
        lock (bindingGate)
        {
            foreach (var id in SameServer(connectionId))
            {
                if (!connections.TryGetValue(id, out var current) || !profiles.TryGetValue(id, out var profile) || profile.Contained || !string.Equals(profile.Login, login, StringComparison.Ordinal)) continue;
                var builder = new SqlConnectionStringBuilder(current);
                if (builder.IntegratedSecurity || builder.Authentication is not (SqlAuthenticationMethod.NotSpecified or SqlAuthenticationMethod.SqlPassword)) continue;
                // An idle old-password session is still authenticated: a later explicit Connect must not borrow it and
                // falsely prove the retired password. ClearPool retires idle sessions and busy ones on return; it does
                // not close accepted query sessions or interrupt active work.
                if (pools.TryGetValue(id, out var used))
                    foreach (var pooled in used.Keys)
                    {
                        using var stale = new SqlConnection(pooled);
                        SqlConnection.ClearPool(stale);
                    }
                builder.Password = password;
                var revision = NextBindingRevision(id);
                if (connections.TryUpdate(id, builder.ConnectionString, current)) BindingChanged(new(id, revision, PasswordChanged: true));
            }
        }
    }

    internal ServerProfile Profile(string connectionId) =>
        connections.ContainsKey(connectionId) && profiles.TryGetValue(connectionId, out var profile) ? profile : throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");

    private async Task<SqlConnectionProbeResult> ProbeSqlServerConnectionAsync(string connectionId, CancellationToken token)
    {
        _ = Profile(connectionId);
        await using var conn = PoolConnection(connectionId, null, ExplorerPool);
        await OpenConnectionAsync(conn, token).ConfigureAwait(false);
        return new SqlConnectionProbeResult(conn.ServerVersion, conn.DataSource, conn.Database);
    }

    private async Task<List<DescribedSqlColumn>> DescribeSqlServerMetadataAsync(
        string connectionId,
        string? database,
        string? tsql,
        string? schema,
        string? table,
        int timeoutSeconds,
        CancellationToken token)
    {
        _ = Profile(connectionId);
        await using var conn = PoolConnection(connectionId, null, ExplorerPool);
        await OpenConnectionAsync(conn, token).ConfigureAwait(false);
        return await SsisMetadataRefreshService.ExecuteDescribeCommandAsync(conn, database, tsql, schema, table, timeoutSeconds, token).ConfigureAwait(false);
    }

    /// <summary>Object Explorer's own pool: the connection's settings under a distinct program name (as SSMS does), so its
    /// READ UNCOMMITTED and LOCK_TIMEOUT never reach query tabs, SMO or databases.list. It keeps the login's initial
    /// catalog (contained-database users), and is cleared with the connection's other pools on disconnect.</summary>
    SqlConnection IExplorerHost.Connection(string connectionId, string? database) => PoolConnection(connectionId, database, ExplorerPool);
    private const string ExplorerPool = " - Object Explorer", ScriptingPool = " - Scripting", SearchPool = " - Object Search", QueryStorePool = " - Query Store";
    /// <summary>The object index's pooled sessions' lifetime (Load Balance Timeout): a session that comes back to the pool older is
    /// closed rather than kept.</summary>
    internal const int SearchPoolLifetimeSeconds = 900;

    /// <summary>Whether <paramref name="pooled"/> is the object index's pool for a connection whose own program name is
    /// <paramref name="application"/> (that name with the index's suffix, exactly), in <paramref name="database"/> when one is given:
    /// the pools <see cref="IObjectSearchHost.ClearSearchPools"/> clears, and no other.</summary>
    internal static bool IsSearchPool(string pooled, string application, string? database)
    {
        var builder = new SqlConnectionStringBuilder(pooled);
        return string.Equals(builder.ApplicationName, Program(application, SearchPool), StringComparison.Ordinal)
            && (database is null || string.Equals(builder.InitialCatalog, database, StringComparison.OrdinalIgnoreCase));
    }

    private long searchPoolClears;
    /// <summary>How many times the index's pools of a connected server were cleared (the live checks read it).</summary>
    internal long SearchPoolClears => Interlocked.Read(ref searchPoolClears);

    /// <summary>Clears the connection's object index pools: a full build, an explicit refresh, or a fingerprint whose permissions
    /// changed, then reads on sessions that sign in again, with the login's token as it is now. Busy sessions are discarded when they
    /// return. With <paramref name="database"/> (Azure SQL Database's pools, one per database) only that database's. SqlClient pools
    /// by connection string, so another connection of this backend with the same settings (the same login) shares the pool and
    /// signs in again too.</summary>
    void IObjectSearchHost.ClearSearchPools(string connectionId, string? database)
    {
        if (!pools.TryGetValue(connectionId, out var used) || !connections.TryGetValue(connectionId, out var text)) return;
        var application = new SqlConnectionStringBuilder(text).ApplicationName;
        Interlocked.Increment(ref searchPoolClears);
        foreach (var pooled in used.Keys)
        {
            if (!IsSearchPool(pooled, application, database)) continue;
            using var connection = new SqlConnection(pooled);
            if (entraPools.TryGetValue(connectionId, out var authentication)) authentication.Configure(connection);
            SqlConnection.ClearPool(connection);
        }
    }

    ServerProfile IObjectSearchHost.Profile(string connectionId) => Profile(connectionId);
    /// <summary>The object index's own pool, so its reads never wait behind (or hold) Object Explorer's, under its own program name.</summary>
    SqlConnection IObjectSearchHost.Connection(string connectionId, string? database) => PoolConnection(connectionId, database, SearchPool);
    Task IObjectSearchHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);

    /// <summary>Scripting's own pool, for the same reasons: its READ COMMITTED, LOCK_TIMEOUT 10 s and SMO's USE never
    /// reach the other pools, and each job restores its database before the connection returns to the pool.</summary>
    SqlConnection IScriptingHost.Connection(string connectionId, string? database) => PoolConnection(connectionId, database, ScriptingPool);

    Task IExplorerHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);

    /// <summary>The SSIS read pool (D-ssis 1.4): tree listings, describes and later live reads, under its own program name, in
    /// the catalog's database on every engine, so no statement crosses databases. Its prologues fix isolation and lock timeouts.</summary>
    SqlConnection IExplorerHost.SsisConnection(string connectionId) => PoolConnection(connectionId, ssis.Options.CatalogDatabase, SsisPool);
    string IExplorerHost.SsisCatalog => ssis.Options.CatalogDatabase;
    ServerProfile ISsisHost.Profile(string connectionId) => Profile(connectionId);
    SqlConnection ISsisHost.SsisConnection(string connectionId, string catalogDatabase) => PoolConnection(connectionId, catalogDatabase, SsisPool);
    SqlConnection ISsisHost.SsisServerConnection(string connectionId) => PoolConnection(connectionId, null, SsisPool);
    Task ISsisHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);
    private const string SsisPool = " - Integration Services";
    private const string ActionsProgram = " - Object Actions", SsisActionsProgram = " - Integration Services Actions";
    /// <summary>Every program-name suffix Varia's own connections open under; the Activity Monitor's catalogue must name each one
    /// (the checks hold it), or its sessions show as a user's and only the ledger refuses Kill.</summary>
    internal static readonly string[] OwnSuffixes = [ExplorerPool, ScriptingPool, SearchPool, QueryStorePool, SsisPool, ActionsProgram, SsisActionsProgram, LiveConnections.ServerSuffix, LiveConnections.SsisSuffix];

    /// <summary>A write's own connection (D-ssis 4.4), as object actions have: unpooled, so its settings and session end with the
    /// request, and never retried, so a write is never sent twice.</summary>
    SqlConnection ISsisHost.SsisActionConnection(string connectionId, string catalogDatabase)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString) { Pooling = false, ConnectRetryCount = 0, CommandTimeout = 0, InitialCatalog = catalogDatabase };
        builder.ApplicationName = Program(builder.ApplicationName, SsisActionsProgram);
        return Owned(new SqlConnection(builder.ConnectionString), connectionId, own: true);
    }

    /// <summary>How a connection signed in, from its settings: Windows (Kerberos off Windows), Microsoft Entra ID, or SQL Server authentication.</summary>
    string ISsisHost.Authentication(string connectionId)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString);
        return builder.IntegratedSecurity ? "integrated" : builder.Authentication is SqlAuthenticationMethod.NotSpecified or SqlAuthenticationMethod.SqlPassword ? "sql" : "entra";
    }
    Task IScriptingHost.OpenAsync(SqlConnection connection, CancellationToken token) => Open(connection, token);

    private SqlConnection PoolConnection(string connectionId, string? database, string suffix, bool reconnect = true)
    {
        if (!connections.TryGetValue(connectionId, out var connectionString)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        var builder = new SqlConnectionStringBuilder(connectionString) { Pooling = true, CommandTimeout = 30 };
        if (!reconnect) builder.ConnectRetryCount = 0;
        builder.ApplicationName = Program(builder.ApplicationName, suffix);
        // A pooled session keeps the Windows or Entra groups it signed in with (its roles are read again as it enters another
        // database, so not on Azure SQL Database, in master or in a contained user's own; grants are read as they are): the index's are closed when they come back to the pool past 15 minutes, so a group change reaches its reads
        // soon after, or at once on an explicit refresh.
        if (suffix == SearchPool) builder.LoadBalanceTimeout = SearchPoolLifetimeSeconds;
        // Server scope (no database) keeps the connection's own database, which a contained user signs in to, until an action
        // freed that database (critic A5).
        if ((database ?? ServerScopeDatabase(connectionId)) is { } catalog) builder.InitialCatalog = catalog;
        if (pools.TryGetValue(connectionId, out var used)) used.TryAdd(builder.ConnectionString, 0);
        return Owned(new SqlConnection(builder.ConnectionString), connectionId);
    }

    private async Task<List<DatabaseInfo>> DatabasesAsync(ConnectionArgs args, CancellationToken token)
    {
        await using var connection = CreateConnection(args.ConnectionId);
        await Open(connection, token);
        return await ReadDatabasesAsync(connection, token);
    }

    internal const string DatabasesSql = OwnSql.Marker + "SELECT name, CONVERT(bit, CASE WHEN database_id <= 4 THEN 1 ELSE 0 END), CONVERT(bit, CASE WHEN source_database_id IS NOT NULL THEN 1 ELSE 0 END) FROM sys.databases WHERE HAS_DBACCESS(name) = 1 ORDER BY name;";
    private static async Task<List<DatabaseInfo>> ReadDatabasesAsync(SqlConnection connection, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        // The caller's token carries the deadline; a CommandTimeout expiring with it could desynchronise the connection.
        command.CommandTimeout = 0;
        command.CommandText = DatabasesSql;
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<DatabaseInfo>();
        while (await reader.ReadAsync(token)) result.Add(new(reader.GetString(0), reader.GetBoolean(1), reader.GetBoolean(2)));
        return result;
    }

    private const int MaxColumns = 4096;

    /// <summary>tables.columns' statement, run in the object's database through sp_executesql: the table's or view's id by
    /// schema and name (sys.all_objects, not OBJECT_ID, so no name is parsed), then its columns.</summary>
    internal const string ColumnsSql = OwnSql.Marker + "DECLARE @id int = (SELECT o.object_id FROM sys.all_objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
        + "WHERE s.name = @schema AND o.name = @name AND o.type IN ('U', 'V'));\n"
        + "SELECT CONVERT(bit, CASE WHEN @id IS NULL THEN 0 ELSE 1 END);\n"
        + "SELECT TOP (4097) c.name, TYPE_NAME(c.user_type_id) FROM sys.all_columns AS c WHERE c.object_id = @id"
        + " AND (c.is_hidden = 0 OR c.generated_always_type <> 0) ORDER BY c.column_id;";
    /// <summary>Runs <see cref="ColumnsSql"/> in the object's database, which reaches T-SQL only through QUOTENAME.</summary>
    internal const string ColumnsCall = "DECLARE @module nvarchar(300) = QUOTENAME(@db) + N'.sys.sp_executesql';\n"
        + "EXEC @module @stmt, N'@schema sysname, @name sysname', @schema = @schema, @name = @name;";
    /// <summary>What tables.columns sends: the statement itself on a connection already in the object's database (Azure SQL
    /// Database, or Object Explorer's ForcePerDatabaseScope test seam), else the cross-database call.</summary>
    internal static string ColumnsText(bool perDatabase) => perDatabase ? ColumnsSql : ColumnsCall;
    /// <summary>Whether tables.columns opens its connection in the object's database: on Azure SQL Database, which refuses a
    /// three-part module name (Msg 40515).</summary>
    internal static bool ColumnsPerDatabase(ServerProfile profile, bool force) => profile.Explorer(ExplorerCatalog.Current).Cloud || force;

    // Select Top N Rows lists the columns; QUOTENAME and parameters keep the names out of the SQL text. Hidden internal
    // columns (graph tables' graph_id and node ids) cannot be selected, unlike hidden temporal period and ledger columns,
    // which are GENERATED ALWAYS. On box servers the connection keeps the login's database and reaches the object's through
    // sp_executesql, so no idle pooled connection is left in the object's database to block DROP or MODIFY NAME. Azure SQL
    // Database opens it in the object's database, as Object Explorer does there; object actions are not offered there.
    private async Task<TableColumnsResult> ColumnsAsync(TableArgs args, CancellationToken token)
    {
        Name(args.Database);
        Name(args.Schema);
        Name(args.Name);
        var perDatabase = ColumnsPerDatabase(Profile(args.ConnectionId), explorer.Options.ForcePerDatabaseScope);
        await using var connection = perDatabase ? CreateConnection(args.ConnectionId, args.Database) : CreateConnection(args.ConnectionId);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        await Open(connection, deadline.Token);
        await using var command = connection.CreateCommand();
        // Only the token's deadline: on a pooled connection that opens at once, a 30 s CommandTimeout would expire on the
        // same tick and could leave the connection a response behind for its next user.
        command.CommandTimeout = 0;
        command.CommandText = ColumnsText(perDatabase);
        if (!perDatabase)
        {
            command.Parameters.Add(new SqlParameter("@db", System.Data.SqlDbType.NVarChar, 128) { Value = args.Database });
            command.Parameters.Add(new SqlParameter("@stmt", System.Data.SqlDbType.NVarChar, -1) { Value = ColumnsSql });
        }
        command.Parameters.Add(new SqlParameter("@schema", System.Data.SqlDbType.NVarChar, 128) { Value = args.Schema });
        command.Parameters.Add(new SqlParameter("@name", System.Data.SqlDbType.NVarChar, 128) { Value = args.Name });
        SqlDataReader reader;
        try { reader = await command.ExecuteReaderAsync(deadline.Token); }
        // Inside EXEC [db].sys.sp_executesql, a missing procedure can only be the wrapper's: the database is gone.
        catch (SqlException error) when (error.Number is 2812 or 911 && !deadline.IsCancellationRequested) { throw new RequestException("NOT_FOUND", "The table or view no longer exists."); }
        await using var reading = reader;
        if (!await reader.ReadAsync(deadline.Token) || !reader.GetBoolean(0)) throw new RequestException("NOT_FOUND", "The table or view no longer exists.");
        await reader.NextResultAsync(deadline.Token);
        var columns = new List<ColumnInfo>();
        while (await reader.ReadAsync(deadline.Token)) columns.Add(new(reader.GetString(0), reader.IsDBNull(1) ? "" : reader.GetString(1)));
        var truncated = columns.Count > MaxColumns;
        if (truncated) columns.RemoveAt(MaxColumns);
        return new(columns, truncated);
    }

    private async Task<ClassifySafetyResult> ClassifySafetyAsync(ClassifySafetyArgs args, CancellationToken token)
    {
        if (args.Sql is null || args.Sql.Length > StatementSafetyClassifier.MaxScriptCharacters || args.StartLine is < 1 or > 1_000_000)
            throw new RequestException("INVALID_PARAMS", "Query text or start line is out of range for safety classification.");
        string dialect;
        if (!string.IsNullOrEmpty(args.ConnectionId))
        {
            var connProvider = ConnectionProvider(args.ConnectionId)
                ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
            if (!string.IsNullOrEmpty(args.Dialect) && !string.Equals(args.Dialect, connProvider, StringComparison.Ordinal))
                throw new RequestException("INVALID_PARAMS", "Dialect does not match the connection provider.");
            dialect = connProvider;
        }
        else if (string.IsNullOrEmpty(args.Dialect))
        {
            dialect = Providers.SqlServer;
        }
        else if (args.Dialect is Providers.SqlServer or Providers.BigQuery)
        {
            dialect = args.Dialect;
        }
        else
        {
            throw new RequestException("INVALID_PARAMS", "Dialect must be sqlserver or bigquery.");
        }

        var result = await StatementSafetyClassifier.ClassifyAsync(args with { Dialect = dialect }, token);
        return await QueryCtePreviews.VerifyAsync(args, result, token);
    }

    private async Task<ResolveStatementResult> ResolveStatementAsync(ResolveStatementArgs args, CancellationToken token)
    {
        if (args.Sql is null || args.Sql.Length > StatementScopeResolver.MaxScriptCharacters
            || args.Line is < 1 or > QueryMessages.MaxLineNumber
            || args.Column is < 1 or > QueryMessages.MaxLineNumber)
            throw new RequestException("INVALID_PARAMS", "Query text or caret position is out of range for statement resolution.");
        if (args.Mode is not (null or "execute" or "format"))
            throw new RequestException("INVALID_PARAMS", "Statement resolution mode must be 'execute' or 'format'.");
        string dialect;
        if (!string.IsNullOrEmpty(args.ConnectionId))
        {
            var connProvider = ConnectionProvider(args.ConnectionId)
                ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
            if (!string.IsNullOrEmpty(args.Dialect) && !string.Equals(args.Dialect, connProvider, StringComparison.Ordinal))
                throw new RequestException("INVALID_PARAMS", "Dialect does not match the connection provider.");
            dialect = connProvider;
        }
        else if (string.IsNullOrEmpty(args.Dialect))
        {
            dialect = Providers.SqlServer;
        }
        else if (args.Dialect is Providers.SqlServer or Providers.BigQuery)
        {
            dialect = args.Dialect;
        }
        else
        {
            throw new RequestException("INVALID_PARAMS", "Dialect must be sqlserver or bigquery.");
        }

        return await StatementScopeResolver.ResolveAsync(args with { Dialect = dialect }, token);
    }

    private async Task<QueryResult> ExecuteAsync(QueryArgs args, RequestContext? context)
    {
        if (string.IsNullOrWhiteSpace(args.Sql) || args.Sql.Length > 1_000_000 || args.MaxRows < 0 || args.MaxResultSets is < 1 or > 1000
            || args.TimeoutSeconds is < 0 or > 86400 || args.StartLine is < 1 or > 1_000_000 || !Guid.TryParse(args.QueryId, out _) || !Guid.TryParse(args.SessionId, out _))
            throw new RequestException("INVALID_PARAMS", "Query text, ID, session, timeout, or row limit is invalid.");
        QueryMessages.ValidateLineMap(args.LineMap);
        var cellCaps = CellCaps.Resolve(args.MaxTextChars, args.MaxDocumentChars, args.MaxBinaryBytes);
        if (bigQuery.Find(args.ConnectionId) is { } bigQueryConnection)
            return args.Preview is { } preview ? await PreviewBigQueryAsync(args, preview, bigQueryConnection, context) : await ExecuteBigQueryAsync(args, bigQueryConnection, context);
        if (args.Preview is not null) throw new RequestException("INVALID_PARAMS", "Preview Rows through tabledata.list applies only to BigQuery connections.");
        if (args.Dataset is not null || args.NoDefaultDataset) throw new RequestException("INVALID_PARAMS", "A dataset applies only to BigQuery connections.");
        if (args.MaximumBytesBilled is not null || args.Prices is not null) throw new RequestException("INVALID_PARAMS", "Maximum bytes billed and prices apply only to BigQuery connections.");
        if (args.Residence is not null || args.WindowCacheMiB is not null) throw new RequestException("INVALID_PARAMS", "Result residence and the window cache apply only to BigQuery connections.");
        if (args.Parameters is not null) throw new RequestException("UNSUPPORTED_PROVIDER", "BigQuery query parameters apply only to BigQuery connections.");
        if (args.ReadOnly)
        {
            var effectiveStart = args.LineMap is { Count: > 0 } ? 1 : args.StartLine;
            var violations = await StatementSafetyClassifier.ValidateSqlServerReadOnlyAsync(
                args.Sql, effectiveStart, args.AllowDeclareInReadOnly, Token(context));
            if (violations.Count > 0)
            {
                var first = violations[0];
                var msg = first.Message;
                if (args.LineMap is { Count: > 0 } && QueryMessages.TranslateLine(args.LineMap, first.Line) is { } mappedLine)
                {
                    var prefix = $"Line {first.Line.ToString(CultureInfo.InvariantCulture)}:";
                    if (msg.StartsWith(prefix, StringComparison.Ordinal))
                        msg = $"Line {mappedLine.ToString(CultureInfo.InvariantCulture)}:{msg[prefix.Length..]}";
                }
                throw new RequestException("READ_ONLY_VIOLATION", msg);
            }
        }
        Name(args.Database);
        using var cancellation = args.TimeoutSeconds == 0 ? new CancellationTokenSource() : new CancellationTokenSource(TimeSpan.FromSeconds(args.TimeoutSeconds));
        var running = new RunningQuery(args.ConnectionId, args.SessionId, cancellation) { RunsSqlBatches = true };
        // Registered before the script is parsed, so a Stop during parsing finds it; a Stop that came even earlier waits in
        // earlyStops.
        if (!Register(args.QueryId, running)) throw new RequestException("DUPLICATE_QUERY", "This query is already running.");
        // Validate the whole script before opening a session or submitting any SQL.
        var scriptStartLine = args.LineMap is { Count: > 0 } ? 1 : args.StartLine;
        List<SqlBatch> batches;
        var unbatched = new List<ResultMarker>();
        try { batches = SqlScript.Parse(args.Sql, scriptStartLine, unbatched); }
        catch
        {
            queries.TryRemove(new(args.QueryId, running));
            running.Ended.TrySetResult();
            throw;
        }
        // A CANCEL frame for this request: main's backstop means its deadline passed; any other reason stops it like query.cancel.
        using var cancelled = context?.Token.Register(() => { if (context.Reason == CancelReason.Deadline) TryCancel(cancellation); else running.Cancel(); });
        using var events = new QueryEventSink(context is null ? null : context.SendEvent);
        QuerySession? session = null;
        string? observedEpoch = null;
        RunStatement? observedStatement = null;
        RunObservations? observations = null;
        var entered = false;
        var sessionEntered = false;
        // The error that ended the script, which can end the session before managed SNI's asynchronous close updates its state.
        SqlException? ended = null;
        var messages = new QueryMessages(events.Message);
        // Named result sets (ResultNames.cs): each batch's plan is made before its first execution; notes go to Messages.
        var nameNotes = new ResultNameNotes(text => messages.Add(text));
        var namePlans = new ResultNamePlan?[batches.Count];
        // The running batch execution's binder until its notes are out; one an exception ended reports them in finally.
        ResultNameBinder? pendingNames = null;
        // The batches whose plans are made (their notes out); those after them that the run never reached are noted in finally.
        var plannedBatches = 0;
        var pendingRepetition = 0;
        // The next repetition of the last planned batch to start, and whether the batch loop began (a refused or failed
        // request says nothing about names).
        var nextRepetition = 1;
        var namesBegun = false;
        // Made once, not per row: a lambda that captures allocates a delegate each time it is evaluated.
        Action<string> warn = text => messages.Add(text);
        var sets = new List<ResultSetBuffer>();
        var plans = new List<ResultDescriptor>();
        ActualPlanCapture? capture = null;
        Statistics.ClientStatisticsCollector? statistics = null;
        Statistics.ClientStatisticsSample? statisticsSample = null;
        var omittedPlans = false;
        var lostPlanEvents = false;
        var noPlanEvents = false;
        List<uint>? planOrder = null;
        ResultSetBuffer? currentSet = null;
        // How long this query's rows have waited for room in all (MaxRoomWaitMs).
        var roomWaited = new RoomWaited();
        var token = cancellation.Token;
        var watch = Stopwatch.StartNew();
        int? spid = null;
        string? login = null;
        QuerySession? observedSession = null;
        var observedAlive = false;
        long observedTrackerSeq = 0;
        var preObserved = false;
        (int? TranCount, string? TranState, string? XactState, long? TranOpenedAt) preObservedTxn = default;
        var completed = 0;
        var batchNumber = 0;
        var iteration = 0;
        var totalBatches = batches.Sum(batch => batch.RepeatCount);
        long storedRows = 0;
        // Sets discarded on request, past maxResultSets, whose descriptors would not fit in the summary, or after the budget stopped.
        var tally = new ResultSetTally();
        long descriptorBytes = 0;
        QueryBudget? budget = null;
        long recordsAffected = -1;
        QueryFailure? failure = null;
        var status = "completed";
        var database = args.Database!;
        // Only the first errors are reported in the summary; a looping statement can raise millions while its batch keeps
        // running. Messages keep them all, in order, up to their own caps.
        var errors = new List<string>();
        var suppressedErrors = 0;
        // Every severity 11+ error so far: a batch raised one when this grew while it ran.
        var raised = 0;
        var syntaxOnly = true;
        (int Batch, int Iteration)? firstError = null;
        // Errors InfoMessage delivered, so the exception that may carry them again does not repeat them in Messages.
        var delivered = new Queue<(int Number, byte State, int Line, string Message)>();
        int? SourceLine(SqlError item) => batchNumber > 0 && batchNumber <= batches.Count && batches[batchNumber - 1].SourceLinesSafe
            ? QueryMessages.ScriptLine(args.StartLine, batches[batchNumber - 1].StartLine, item.LineNumber, item.Procedure, args.LineMap) : null;
        // SSMS's two-line form: the line is absolute within the script (or the selection), or the procedure's own.
        string Describe(SqlError item)
        {
            var mappedLine = batchNumber > 0 && batchNumber <= batches.Count && item.LineNumber > 0
                ? QueryMessages.ScriptLine(args.StartLine, batches[batchNumber - 1].StartLine, item.LineNumber, procedure: null, args.LineMap)
                : null;
            var location = !string.IsNullOrEmpty(item.Procedure) ? "Procedure " + item.Procedure + ", Line " + item.LineNumber
                : mappedLine is { } line ? "Line " + line
                : "Line " + item.LineNumber;
            return "Msg " + item.Number + ", Level " + item.Class + ", State " + item.State + ", " + location + "\n" + item.Message;
        }
        Microsoft.Data.SqlClient.SqlInfoMessageEventHandler onInfo = (sender, e) =>
        {
            // onInfo subscribes before each batch attaches StatementStop; mark the batch streaming before messages.Add
            // can publish a live message event that triggers Stop from another thread.
            if (sender is SqlConnection source) ActionService.StatementStop.NoteMessage(source);
            // With FireInfoMessageEventOnUserErrors, severity 11-16 errors arrive here instead of aborting the reader,
            // so SQL Server (not the client) decides whether the rest of the batch runs, as in SSMS.
            foreach (SqlError error in e.Errors)
            {
                if (error.Class <= 10) { if (!IsContextChange(error)) messages.Add(error.Message, InformationalKind(error)); continue; }
                // An error while rows stream means the statement producing the current result set stopped early.
                if (currentSet is not null) currentSet.Incomplete = true;
                lock (errors)
                {
                    delivered.Enqueue((error.Number, error.State, error.LineNumber, error.Message));
                    if (delivered.Count > 20) delivered.Dequeue();
                }
                Raise(Describe(error), SourceLine(error), error);
            }
        };
        void Raise(string text, int? line = null, SqlError? error = null)
        {
            messages.Add(text, MessageKind.Error, line);
            lock (errors)
            {
                raised++;
                syntaxOnly &= IsSyntaxError(error);
                if (errors.Count < 20) errors.Add(text); else suppressedErrors++;
            }
        }
        bool Delivered(SqlError item)
        {
            lock (errors) return delivered.Contains((item.Number, item.State, item.LineNumber, item.Message));
        }
        int Raised()
        {
            lock (errors) return raised;
        }
        static bool IsSyntaxError(SqlError? error) =>
            error is { Class: 15, Number: 102 or 156, Procedure: null or "" };
        bool RefusedSyntax()
        {
            if (totalBatches != 1 || sets.Count != 0 || tally.Discarded != 0 || recordsAffected >= 0) return false;
            lock (errors)
            {
                if (!syntaxOnly) return false;
                if (ended is null) return raised > 0;
                var reported = ended.Errors.Cast<SqlError>().Where(item => item.Class > 10);
                return reported.Any() && reported.All(IsSyntaxError);
            }
        }
        // A batch's exception ends only that batch while the session survives it: SQL Server closes the connection for
        // severity 20 and above, and a cancel or the deadline ends the whole script.
        bool Continues(SqlException error, SqlConnection connection) => !args.StopOnError && !token.IsCancellationRequested
            && connection.State == System.Data.ConnectionState.Open && error.Errors.Cast<SqlError>().All(item => item.Class < 20);
        // Messages a batch's exception carries, in order, except errors InfoMessage already reported.
        void Report(SqlException error)
        {
            foreach (SqlError item in error.Errors)
                if (item.Class <= 10) { if (!IsContextChange(item)) messages.Add(item.Message, InformationalKind(item)); }
                else if (!Delivered(item)) Raise(Describe(item), SourceLine(item), item);
            if (!error.Errors.Cast<SqlError>().Any(item => item.Class > 10)) Raise(error.Message);
        }
        // The error that stopped execution comes first, then those SQL Server reported while the script continued.
        string ErrorText(IEnumerable<string> terminating)
        {
            var lines = terminating.Take(20).Concat(errors);
            if (suppressedErrors > 0) lines = lines.Append("… and " + suppressedErrors + " more errors.");
            var text = string.Join(Environment.NewLine, lines);
            return text.Length > 16384 ? text[..16384] + "…" : text;
        }
        // The reason leads, and the whole text stays under the same cap as any other error text.
        string Stopped(string reason) => errors.Count == 0 ? reason : ErrorText([reason]);

        try
        {
            sessionEntered = TryBeginSessionRun(args.SessionId, args.QueryId);
            if (!sessionEntered) throw new RequestException("SESSION_BUSY", "A query is already running in this tab.");
            session = Session(args, token);
            entered = session.TryEnter();
            if (!entered) throw new RequestException("SESSION_BUSY", "A query is already running in this tab.");
            if (!args.NoSession) TrackerFor(session).AdvanceSequence();
            // This query now owns the session, so the session's earlier results are released before any new row is stored.
            // Any unobserved command can affect the following run (SET, USE, temporary objects).
            observedEpoch = QueryRunEvidence.Begin(args, session.HasOpened, session.ObservedEpoch);
            if (args.RunHints?.Guarded == true && (observedEpoch is null || args.RunHints.EstimateEpoch is not null ||
                string.IsNullOrWhiteSpace(args.Database) || session.HasOpened && session.Connection.Database != args.Database))
                throw new RequestException("INVALID_PARAMS", "The statement session changed. Review the query and try again.");
            if (observedEpoch is not null && args.RunHints?.Schema == true) observations = new();
            session.ObservedEpoch = null;
            budget = store.BeginQuery(args.SessionId);
            var connection = session.Connection;
            connection.FireInfoMessageEventOnUserErrors = false;
            connection.InfoMessage += onInfo;
            await OpenSessionAsync(session, token);
            if (session.Spid is { } openedSpid) events.SessionOpened(openedSpid, session.Login);
            // DatabaseSwitch.UseAsync must still throw for a missing database, so user errors become events only for script batches.
            if (!string.Equals(connection.Database, args.Database, StringComparison.Ordinal))
            {
                var before = connection.Database;
                bool confirmed;
                connection.InfoMessage -= onInfo;
                try
                {
                    await DatabaseSwitch.UseAsync(connection, args.Database!, token);
                    // SqlClient learns the catalog only from SQL Server's change notice, and a session with NOEXEC, PARSEONLY,
                    // FMTONLY or SHOWPLAN_* on compiles the USE without running it and sends none, so the script would run in
                    // the old database. So an unchanged catalog is confirmed by the server (a case-only difference from the
                    // session's name leaves it unchanged too). Both USE and confirmation are Varia's own commands, so their
                    // informational messages (such as SET STATISTICS TIME) stay out of Messages.
                    confirmed = !string.Equals(connection.Database, before, StringComparison.Ordinal) || await InDatabaseAsync(connection, args.Database!, token);
                }
                finally { connection.InfoMessage += onInfo; }
                if (!confirmed)
                {
                    status = "failed";
                    var text = DatabaseNotChanged(args.Database!, before);
                    messages.Add(text, MessageKind.Error);
                    failure = new("SQL_ERROR", text, 0, 0);
                }
            }
            database = connection.Database;
            if (database != args.Database) observedEpoch = null;
            if (failure is null && (args.IncludeActualPlan || args.IncludeLivePlan) && session.Spid is { } captureSpid)
            {
                var profile = Profile(args.ConnectionId);
                if (profile.Major is > 0 and < 14 && profile.EngineEdition is not (5 or 8))
                    messages.Add(ActualPlanCapture.UnsupportedServerMessage);
                else
                {
                    using var setup = CancellationTokenSource.CreateLinkedTokenSource(token);
                    setup.CancelAfter(TimeSpan.FromSeconds(5));
                    try
                    {
                        var observer = CreateConnection(args.ConnectionId, database, stateful: true);
                        capture = new ActualPlanCapture(observer, profile.EngineEdition == 5, open: Open);
                        await Open(observer, setup.Token);
                        if (await capture.StartAsync(captureSpid, connection.ClientConnectionId, profile.Major, args.TimeoutSeconds, setup.Token) is { } unavailable)
                        {
                            messages.Add(unavailable);
                            if (!capture.Started)
                            {
                                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                                if (await capture.CloseAsync(cleanup.Token) is { } notice) messages.Add(notice);
                                capture = null;
                            }
                        }
                    }
                    catch (Exception error) when (error is SqlException or RequestException or InvalidOperationException or OperationCanceledException or IOException)
                    {
                        string? closeNotice = null;
                        if (capture is not null)
                        {
                            using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                            closeNotice = await capture.CloseAsync(cleanup.Token);
                            capture = null;
                        }
                        token.ThrowIfCancellationRequested();
                        messages.Add(ActualPlanCapture.StartFailedMessage);
                        if (closeNotice is not null) messages.Add(closeNotice);
                    }
                }
            }
            connection.FireInfoMessageEventOnUserErrors = true;
            if (args.IncludeClientStatistics) statistics = new(connection);
            foreach (var rawMarker in unbatched.Where(marker => marker.Name is not null))
            {
                var marker = args.LineMap is { Count: > 0 }
                    ? rawMarker with { Line = QueryMessages.TranslateLine(args.LineMap, rawMarker.Line) ?? rawMarker.Line }
                    : rawMarker;
                nameNotes.Add(ResultNames.Unbatched(marker));
            }
            namesBegun = true;
            using var worker = new SqlBatchWorker();
            for (var b = 0; b < batches.Count && failure is null; b++)
            {
                batchNumber = b + 1;
                var batch = batches[b];
                // Parsed once, however often GO n repeats the batch; a batch without a marker is not parsed.
                if (batch.Markers is { Count: > 0 } && await ResultNamePlan.BuildAsync(batch, scriptStartLine, token, args.LineMap) is { } namePlan)
                {
                    namePlans[b] = namePlan;
                    foreach (var note in namePlan.Notes) nameNotes.Add(note);
                }
                plannedBatches = b + 1;
                nextRepetition = 1;
                for (iteration = 1; iteration <= batch.RepeatCount; iteration++)
                {
                    token.ThrowIfCancellationRequested();
                    events.Progress(completed, totalBatches, batchNumber, iteration);
                    var raisedBefore = Raised();
                    var names = namePlans[b] is { Slots.Count: > 0 } placed ? new ResultNameBinder(placed) : null;
                    pendingNames = names;
                    pendingRepetition = batch.RepeatCount > 1 ? iteration : 0;
                    nextRepetition = iteration + 1;
                    await using var command = connection.CreateCommand();
                    command.CommandText = batch.Sql;
                    // The token alone carries the script's deadline. A CommandTimeout would arm a second timer expiring with
                    // it, and when both fire on the same tick SqlClient can leave the session one response behind, so each
                    // later execution in the tab would show the previous one's results. Cancel also stops the synchronous
                    // reads (ColumnPlan) that only check the token between chunks.
                    command.CommandTimeout = 0;
                    // From another thread, SqlClient's cancel waits while the batch streams info messages (a loop of PRINT or
                    // RAISERROR WITH NOWAIT) until they stop, and the batch's later statements run meanwhile; StatementStop
                    // cancels inside the next message instead. So the token reaches no SqlClient call of the batch: SqlClient's
                    // own registration would cancel from another thread too, and the two together deadlock.
                    var stop = new SqlBatchStop(command, token, () => messages.Add(SqlBatchStop.Unconfirmed, MessageKind.Error));
                    command.StatementCompleted += (_, e) => { if (e.RecordCount >= 0) messages.Add(e.RecordCount == 1 ? "(1 row affected)" : "(" + e.RecordCount + " rows affected)"); };
                    SqlDataReader? reader = null;
                    // The token fired before the reader reported the batch's end.
                    var cutShort = false;
                    try
                    {
                        // Sequential access streams each value once, in column order, so a huge value is never materialised
                        // (ColumnPlan reads past the rest of a truncated one).
                        // A Stop between the loop's check and here found no statement to cancel.
                        token.ThrowIfCancellationRequested();
                        if (args.IncludeLivePlan && session.ServerConnectionId is { } serverConnectionId)
                            Volatile.Write(ref running.PlanTarget, new Plans.LivePlanTarget(session.Spid!.Value, serverConnectionId, database, batchNumber, iteration));
                        if (capture?.Started == true) capture.BatchSubmitted(batchNumber, iteration);
                        reader = await worker.ExecuteAsync(command, token);
                        // Positioned on a result set not yet read, or on the batch's end.
                        var unread = true;
                        while (true)
                        {
                            try
                            {
                                if (unread)
                                {
                                    unread = false;
                                    ColumnPlan? plan = null;
                                    bool? hasLong = null;
                                    var skipped = false;
                                    var prefetched = false;
                                    var unkept = false;
                                    if (reader.FieldCount > 0)
                                    {
                                        // Discard results: only a plan is looked for (its first row says), and kept as ever, within
                                        // the limits on sets as ever (ResultSetTally). A discarded set is read to its end here.
                                        var current = reader;
                                        (var fate, prefetched, plan) = await tally.SortAsync(reader, args.DiscardResults, sets.Count, args.MaxResultSets, prefix =>
                                        {
                                            var built = ColumnPlan.From(current, prefix, cellCaps,
                                                observe: observations is not null && sets.Count < QueryRunEvidence.MaxParts && current.FieldCount <= observations.Remaining);
                                            return (built, built.IsPlan, built.DescriptorBytes + descriptorBytes > MaxSummaryDescriptorBytes);
                                        }, token);
                                        // Every set with columns is counted, kept or not; once sets are no longer kept, none is named.
                                        string? name = null;
                                        if (fate is ResultSetTally.Fate.Overflow or ResultSetTally.Fate.Oversize) names?.Stop("the run kept no more result sets");
                                        else name = names?.Take(reader, fate == ResultSetTally.Fate.Open && plan!.IsPlan, Raised() != raisedBefore);
                                        if (fate == ResultSetTally.Fate.Open)
                                        {
                                            if (store.Open(budget, sets.Count, batchNumber, iteration, plan!.IsPlan ? "executionPlan" : "rows", plan.Columns, plan.Wires, lengths: plan.Lengths, name: name) is { } opened)
                                            {
                                                // A name's bytes count with the columns', toward the summary's bound.
                                                descriptorBytes += plan.DescriptorBytes + (name is null ? 0 : System.Text.Encoding.UTF8.GetByteCount(name) + 8);
                                                currentSet = opened;
                                                observations?.Add(sets.Count, plan.Observed);
                                                sets.Add(opened);
                                                events.Opened(opened);
                                            }
                                            else { tally.Refused(); plan = null; names?.Refused(); }
                                        }
                                        unkept = fate == ResultSetTally.Fate.Unkept;
                                    }
                                    if (unkept) { /* SortAsync read it to its end, counting its rows as they passed. */ }
                                    else if (plan?.ForXml is not null && currentSet is not null)
                                    {
                                        // FOR XML and FOR JSON output: every row is a chunk of one value, stored as the set's one row.
                                        using var collector = new ForXmlCollector(store, budget!, cellCaps.Document);
                                        while (await reader.ReadAsync(CancellationToken.None)) collector.AppendRow(reader, token);
                                        if (collector.Rows > 0)
                                        {
                                            currentSet.CountRow();
                                            events.RowsChanged();
                                            if (args.MaxRows > 0 && storedRows >= args.MaxRows) currentSet.Skip(TruncationReason.RowLimit);
                                            else if (collector.Stopped is not TruncationReason.None and var refused) { currentSet.Skip(refused); budget!.Stop(refused, collector.RefusedBytes); }
                                            else if (currentSet.BeginRow() is { } row)
                                            {
                                                bool cut;
                                                try { cut = collector.Write(row); }
                                                catch { currentSet.AbortRow(); throw; }
                                                if (currentSet.TryCommitRow(cut ? 1 : 0)) storedRows++;
                                            }
                                        }
                                    }
                                    else
                                    {
                                        PageBuilder? staging = null;
                                        if (currentSet is not null) currentSet.AutoSeal = true;
                                        try
                                        {
                                            while (true)
                                            {
                                                // A row is not stored only for reasons that last for the rest of the set, so once one has been
                                                // skipped the rest of a set with a long column is read past in one go; rows already stored
                                                // become readable first.
                                                if (skipped && (hasLong ??= plan?.HasLong ?? ColumnPlan.HasLongColumns(reader)))
                                                {
                                                    if (currentSet?.HasPendingRows == true)
                                                    {
                                                        currentSet.Seal();
                                                        events.Sealed(currentSet);
                                                    }
                                                    await SkipRowsAsync(reader, currentSet, events, token);
                                                    break;
                                                }
                                                if (currentSet?.TrySealIfDue(Environment.TickCount64) == true) events.Sealed(currentSet);
                                                var hasRow = prefetched || await reader.ReadAsync(CancellationToken.None);
                                                prefetched = false;
                                                if (!hasRow) break;
                                                if (RowFault?.Invoke() is { } fault) throw fault;
                                                skipped = true;
                                                if (currentSet is null) continue;
                                                currentSet.CountRow();
                                                events.RowsChanged();
                                                // A plan is told by its first row, and is that row: a set of more rows under a plan's column name is rows.
                                                var planRow = plan?.IsPlan == true && currentSet.RowsRead == 1;
                                                if (!ResultSetTally.Stores(args.DiscardResults, args.MaxRows, storedRows, planRow)) { currentSet.Skip(TruncationReason.RowLimit); continue; }
                                                var sealedBefore = currentSet.SealedPages;
                                                int truncatedCells;
                                                bool committed;
                                                if (!plan!.HasLong)
                                                {
                                                    if (!currentSet.CanStoreRow()) continue;
                                                    skipped = false;
                                                    // Stage non-LOB rows off-lock so reader.Get* never holds SyncRoot across TDS packet waits
                                                    // and AutoSeal can seal committed rows at any point, while committing under one lock per row.
                                                    staging ??= PageBuilder.CreateStaging(currentSet.ResultId, currentSet.Wires);
                                                    staging.BeginRow();
                                                    try { truncatedCells = plan.ReadRow(reader, staging, warn, token); }
                                                    catch { staging.AbortRow(); throw; }
                                                    try { committed = currentSet.TryStoreRow(staging, truncatedCells, mayWait: true); }
                                                    finally { staging.AbortRow(); }
                                                }
                                                else
                                                {
                                                    var builder = currentSet.BeginRow(synchronized: true, out var lockBuilder);
                                                    if (builder is null) continue;
                                                    skipped = false;
                                                    try { truncatedCells = plan.ReadRow(reader, builder, warn, token, lockBuilder ? currentSet.SyncRoot : null); }
                                                    catch { currentSet.AbortRow(); throw; }
                                                    // A row the budget refuses waits, outside every lock, while packing complete results can make
                                                    // room for it, and is committed again; with no room to wait for it is refused as before.
                                                    committed = currentSet.TryCommitRow(truncatedCells, mayWait: true);
                                                }
                                                if (!committed && currentSet.RoomWanted > 0) committed = await WaitAndCommitAsync(store, currentSet, truncatedCells, roomWaited, token);
                                                // A plan's row is not one of the limit's.
                                                if (committed && !planRow) storedRows++;
                                                if (currentSet.SealedPages != sealedBefore || currentSet.TrySealIfDue(Environment.TickCount64)) events.Sealed(currentSet);
                                            }
                                        }
                                        finally
                                        {
                                            if (currentSet is not null) currentSet.AutoSeal = false;
                                        }
                                    }
                                    if (currentSet is not null)
                                    {
                                        currentSet.Complete();
                                        events.Closed(currentSet);
                                        currentSet = null;
                                    }
                                }
                                if (!await worker.NextAsync(reader, token)) break;
                                unread = true;
                            }
                            catch (SqlException error) when (!reader.IsClosed && Continues(error, connection))
                            {
                                // A severity 17 to 19 error after the batch's first result set: SqlClient raises it when it
                                // reaches it but keeps the reader, so the batch's later result sets and messages follow it
                                // in order, as SQL Server sent them and SSMS shows them.
                                Report(error);
                                if (currentSet is not null)
                                {
                                    currentSet.Incomplete = true;
                                    currentSet.Complete();
                                    events.Closed(currentSet);
                                    currentSet = null;
                                }
                            }
                        }
                        ReaderEnded?.Invoke();
                        cutShort = token.IsCancellationRequested;
                        if (reader.RecordsAffected >= 0) recordsAffected = Math.Max(0, recordsAffected) + reader.RecordsAffected;
                    }
                    catch (Exception error)
                    {
                        // Do not drain a failed command into later statements unnecessarily.
                        if (reader is not null) await stop.AbortReaderAsync();
                        if (error is not SqlException sql || !Continues(sql, connection)) throw;
                        // A severity 17 to 19 error before the batch's first result set: SqlClient reads the rest of the batch
                        // inside ExecuteReader, discarding its result sets and delivering its messages, and only then raises
                        // the error. SQL Server ran the whole batch; what SqlClient discarded cannot be recovered short of
                        // forking it (docs/ipc.md, Batches). The script goes on with the next batch.
                        Report(sql);
                        if (currentSet is not null)
                        {
                            currentSet.Incomplete = true;
                            currentSet.Complete();
                            events.Closed(currentSet);
                            currentSet = null;
                        }
                    }
                    finally
                    {
                        await stop.FinishAsync(reader);
                    }
                    // Now and then (about once in 600 of the live check's timed WAITFORs under load) SqlClient ends a cancelled
                    // batch's reader as if the batch had finished and raises no "Operation cancelled", though SQL Server
                    // stopped the batch where the attention found it (after 1 s of a 5 s WAITFOR). A batch whose token fired
                    // before its end was stopped, not finished: the script times out or is cancelled, as when SqlClient
                    // does raise it, and the batch does not count as completed.
                    if (cutShort) throw new OperationCanceledException(token);
                    database = connection.Database;
                    var failed = Raised() != raisedBefore;
                    if (names is not null) foreach (var note in names.Unapplied(failed, null, batch.RepeatCount > 1 ? iteration : 0)) nameNotes.Add(note);
                    pendingNames = null;
                    // SSMS runs the remaining batches after one that raised an error; stopOnError (SQLCMD's :on error exit) does not.
                    if (failed && args.StopOnError) { status = "failed"; failure = new("SQL_ERROR", ErrorText([]), batchNumber, iteration); break; }
                    if (failed) firstError ??= (batchNumber, iteration);
                    completed++;
                    events.Progress(completed, totalBatches, batchNumber, iteration);
                    if (failed && completed < totalBatches)
                        messages.Add("Batch " + batchNumber + (batch.RepeatCount > 1 ? ", repetition " + iteration + "," : "") + " raised an error; execution continued with the next "
                            + (iteration < batch.RepeatCount ? "repetition." : "batch."));
                }
            }
            if (firstError is { } first)
            {
                status = "completedWithErrors";
                failure = new("SQL_ERROR", ErrorText([]), first.Batch, first.Iteration);
            }
        }
        catch (RequestException error) when (error.Code == "CANCEL_UNCONFIRMED")
        {
            running.CancelUnconfirmed = true;
            if (currentSet is not null) currentSet.Incomplete = true;
            status = "failed";
            failure = new(error.Code, Stopped(error.Message), batchNumber, iteration);
        }
        catch (SqlException error)
        {
            ended = error;
            if (currentSet is not null) currentSet.Incomplete = true;
            // Before the first batch, -2 is a connect timeout while opening the session, not the script deadline.
            status = running.UserCancelled ? "cancelled" : cancellation.IsCancellationRequested || error.Number == -2 && batchNumber > 0 ? "timedOut" : "failed";
            // Messages delivered with the exception (e.g. PRINT before a severe error, or the error itself) belong in Messages,
            // in order, except errors InfoMessage already reported.
            foreach (SqlError item in error.Errors)
                if (item.Class <= 10) { if (!IsContextChange(item)) messages.Add(item.Message, InformationalKind(item)); }
                else if (status == "failed" && !Delivered(item)) messages.Add(Describe(item), MessageKind.Error, SourceLine(item));
            var details = error.Errors.Cast<SqlError>().Where(item => item.Class > 10).Select(Describe).ToList();
            if (details.Count == 0)
            {
                details.Add(error.Message);
                if (status == "failed") messages.Add(error.Message, MessageKind.Error);
            }
            if (status != "failed") messages.Add(status == "cancelled" ? CancelledSentence : TimedOutSentence, MessageKind.Error);
            var text = status == "cancelled" ? Stopped(CancelledSentence) : status == "timedOut" ? Stopped(TimedOutSentence) : ErrorText(details);
            failure = new(status == "failed" ? "SQL_ERROR" : status == "cancelled" ? "CANCELLED" : "TIMEOUT", text, batchNumber, iteration);
        }
        catch (OperationCanceledException)
        {
            if (currentSet is not null) currentSet.Incomplete = true;
            status = running.UserCancelled ? "cancelled" : "timedOut";
            var sentence = running.UserCancelled ? CancelledSentence : TimedOutSentence;
            messages.Add(sentence, MessageKind.Error);
            failure = new(running.UserCancelled ? "CANCELLED" : "TIMEOUT", Stopped(sentence), batchNumber, iteration);
        }
        catch (TimeoutException error)
        {
            if (currentSet is not null) currentSet.Incomplete = true;
            status = "timedOut";
            messages.Add(error.Message, MessageKind.Error);
            failure = new("TIMEOUT", Stopped(error.Message), batchNumber, iteration);
        }
        catch (Exception error) when (error is not RequestException)
        {
            // Keep earlier result sets and messages when the provider fails outside SQL Server error handling.
            if (currentSet is not null) currentSet.Incomplete = true;
            status = "failed";
            messages.Add("Execution stopped unexpectedly: " + error.Message, MessageKind.Error);
            failure = new("BACKEND_ERROR", ErrorText(["Execution stopped unexpectedly: " + error.Message]), batchNumber, iteration);
        }
        finally
        {
            if (pendingNames is not null) foreach (var note in pendingNames.Unapplied(true, "its batch stopped before its result set arrived", pendingRepetition)) nameNotes.Add(note);
            if (namesBegun)
            {
                // The planned batch's repetitions that never started, then the batches never reached.
                if (plannedBatches > 0 && namePlans[plannedBatches - 1] is { Slots.Count: > 0 } lastPlan && nextRepetition <= batches[plannedBatches - 1].RepeatCount)
                    foreach (var note in ResultNameBinder.Unrun(lastPlan, nextRepetition, batches[plannedBatches - 1].RepeatCount, batches[plannedBatches - 1].RepeatCount > 1)) nameNotes.Add(note);
                for (var b = plannedBatches; b < batches.Count; b++)
                    foreach (var marker in batches[b].Markers ?? [])
                        if (marker.Name is not null) nameNotes.Add(ResultNames.Note(marker, "was not applied: the run ended before its batch ran."));
            }
            nameNotes.Finish();
            // Every reader (including a failed or cancelled one) has drained/disposed. Stop before observer reads and session cleanup.
            statisticsSample = statistics?.Finish();
            watch.Stop();
            try
            {
                // A set cut short keeps the rows it stored.
                foreach (var set in sets.Where(set => set.IsOpen))
                {
                    set.Complete();
                    events.Closed(set);
                }
                if (capture is not null)
                {
                    try
                    {
                        if (capture.Started)
                        {
                            // Read plans after all grids have finished, even if cancellation stopped a later batch.
                            using var collect = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                            if (PlanReadFault?.Invoke() is { } fault) throw fault;
                            var snapshot = await capture.ReadAsync(collect.Token);
                            var idsByEvent = PlanExecutionDeduplication.Pair(snapshot, sets, MaxActualPlanBytes);
                            omittedPlans = StoreActualPlans(args.SessionId, snapshot.Plans, idsByEvent, plans);
                            if (idsByEvent is not null) planOrder = [.. idsByEvent.OrderBy(pair => pair.Key).Select(pair => pair.Value)];
                            lostPlanEvents = snapshot.Incomplete;
                            noPlanEvents = snapshot.Plans.Count == 0;
                        }
                    }
                    catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException or System.Xml.XmlException or IOException)
                    {
                        // SqlClient's TextReader wraps a failed SQL read in IOException.
                        messages.Add("Actual plans could not be read from the Extended Events session.");
                    }
                    finally
                    {
                        using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                        if (await capture.CloseAsync(cleanup.Token) is { } notice) messages.Add(notice);
                    }
                }
            }
            finally
            {
                if (entered && session is not null)
                {
                    try
                    {
                        var pendingAbandoned = ConnectionFailures.HasPendingAbandonedOpen(session.Connection);
                        if (!pendingAbandoned)
                        {
                            session.Connection.FireInfoMessageEventOnUserErrors = false;
                            session.Connection.InfoMessage -= onInfo;
                        }
                        var state = pendingAbandoned ? System.Data.ConnectionState.Closed : session.Connection.State;
                        // A severity 20 error ends the session even while its connection still reads Open (IsSessionLost).
                        // A session whose initial open never completed (e.g. cancelled mid-open) must always be removed so the next run opens fresh.
                        var lost = failure?.Code == "CANCEL_UNCONFIRMED" || !session.HasOpened || pendingAbandoned || state is System.Data.ConnectionState.Closed or System.Data.ConnectionState.Broken || ended is not null && IsSessionLost(ended, state);
                        if (!args.NoSession)
                        {
                            observedSession = session;
                            observedAlive = !lost && state == System.Data.ConnectionState.Open;
                            observedTrackerSeq = TrackerFor(session).AdvanceSequence();
                        }
                        if (!lost && state == System.Data.ConnectionState.Open)
                        {
                            // Nothing runs on the user's session after the script, preserving @@ROWCOUNT and @@ERROR.
                            database = session.Connection.Database;
                            spid = session.Spid;
                            login = session.Login;
                            var successful = status == "completed" && completed == totalBatches && Raised() == 0 && failure is null;
                            var sqlError = !args.NoSession && status is "failed" or "completedWithErrors"
                                && failure is { Code: "SQL_ERROR", BatchNumber: > 0 };
                            if (observedEpoch is not null && (successful || sqlError) && spid is > 0 && database == args.Database)
                            {
                                observedStatement = await QueryRunEvidence.SqlAsync(args.Sql, batches, token, failedSelectOnly: sqlError,
                                    syntaxRejected: sqlError && RefusedSyntax());
                                if (observedStatement is not null) session.ObservedEpoch = observedEpoch;
                            }
                        }
                        if (lost)
                        {
                            ((ICollection<KeyValuePair<string, QuerySession>>)sessions).Remove(new(args.SessionId, session));
                            session.Close();
                            // A session that failed to open had no state to lose.
                            if (session.HasOpened && !running.CancelUnconfirmed)
                                messages.Add("The SQL session closed. The next execution opens a new session; previous SET options and temporary objects will be lost.");
                        }
                        else if (!args.NoSession && observedSession is not null && observedAlive && args.ProbeTransactionFallback)
                        {
                            // Complete opt-in fallback observation while still holding session.gate so concurrent tab
                            // operations cannot interleave between batch completion and probeFallback or hit spurious SESSION_BUSY.
                            preObservedTxn = await ObserveTransactionAfterExecutionCoreAsync(
                                args.ConnectionId, database, observedSession, observedAlive,
                                ContainsError3930(messages.Snapshot(), failure), probeFallback: true,
                                observedTrackerSeq, CancellationToken.None, sessionHeld: true);
                            preObserved = true;
                        }
                    }
                    finally { session.Exit(); }
                }
                if (sessionEntered) EndSessionRun(args.SessionId, args.QueryId);
                queries.TryRemove(new(args.QueryId, running));
                running.Ended.TrySetResult();
            }
        }
        var output = messages.Snapshot();
        void Note(string text) => output.Add(new(text, QueryMessages.Info));
        var descriptors = sets.Select(set => set.Describe()).ToList();
        var reasons = descriptors.Select(set => set.Truncated).ToHashSet();
        if (budget?.Stopped is { } stopped and not TruncationReason.None) reasons.Add(ResultSetBuffer.Name(stopped));
        if (reasons.Contains("rowLimit") || descriptors.Any(set => set.TruncatedCells > 0)) Note("Results were truncated by display limits. Display limits do not stop script execution.");
        if (reasons.Contains("queryBudget") || reasons.Contains("globalBudget"))
            // The figure the query stopped at, not today's: the limit may have changed since (results.setMemoryLimit).
            Note(BudgetFullNote(budget?.StoppedBytes ?? (reasons.Contains("queryBudget") ? (budget is null ? store.QueryBytes : store.QueryLimit(budget)) : store.GlobalBytes)));
        if (reasons.Contains("systemMemory")) Note("Results were truncated because the computer is low on memory. Execution continued.");
        foreach (var note in tally.Notes(args.MaxResultSets)) Note(note);
        if (omittedPlans || plans.Any(set => set.Truncated is not null || set.TruncatedCells > 0))
            Note("Some actual execution plans could not be stored in full within the plan capture or result memory limits.");
        if (lostPlanEvents)
            Note("SQL Server's actual plan event buffer did not retain every plan. Any collected plans are available in Execution Plan.");
        else if (noPlanEvents && status == "completed")
            Note("SQL Server did not return an actual execution plan for this run.");
        // Only when something stopped the script before a later batch: SQL Server may have run the failing batch to its end.
        if (failure is not null && batchNumber > 0 && completed + 1 < totalBatches)
        {
            var repeated = batches[batchNumber - 1].RepeatCount > 1;
            Note(status == "failed"
                ? "Batch " + batchNumber + (repeated ? ", repetition " + iteration + "," : "") + " raised an error; later batches were not executed."
                : "Stopped at batch " + batchNumber + (repeated ? ", repetition " + iteration : "") + "; " + completed + " of " + totalBatches + " batch executions completed.");
        }
        if (context is not null) context.Unsent = () => store.Release(descriptors.Concat(plans).Select(set => set.ResultId));
        // DDL the script may have run marks the databases it ran in stale: the index checks them at its next use (docs/object-search.md, Freshness).
        if (completed > 0 || batchNumber > 0) MarkIndexStale(args.ConnectionId, args.Sql, args.Database, database);
        var completedAt = DateTimeOffset.Now.ToString("yyyy-MM-ddTHH:mm:ss.fffffffzzz", CultureInfo.InvariantCulture);
        var txn = preObserved
            ? preObservedTxn
            : observedSession is not null && !args.NoSession
                ? await ObserveTransactionAfterExecutionAsync(args.ConnectionId, database, observedSession, observedAlive, ContainsError3930(output, failure), args.ProbeTransactionFallback, observedTrackerSeq, CancellationToken.None)
                : default;
        return new(descriptors, tally.Discarded, output, recordsAffected, watch.ElapsedMilliseconds, status, failure, completed,
            totalBatches, database, messages.Truncated, SummaryBudget(budget?.StoppedBytes), completedAt, spid, login, plans.Count > 0 ? plans : null, planOrder,
            statisticsSample ?? (args.IncludeClientStatistics ? new([], null, "Execution ended before statistics collection could start.") : null),
            IndexStale: search.StaleMarkOf(args.ConnectionId),
            TranCount: txn.TranCount, TranState: txn.TranState, XactState: txn.XactState, TranOpenedAt: txn.TranOpenedAt,
            RunProof: QueryRunEvidence.Finish(args, observedEpoch, observedStatement, descriptors,
                tally.Discarded, observations?.Columns.GetValueOrDefault(0), observations: observations));
    }

    private bool StoreActualPlans(string sessionId, List<ActualPlanCapture.CapturedPlan> captured, Dictionary<int, uint>? idsByEvent, List<ResultDescriptor> plans)
    {
        // A refused plan can only stop the plan budget. All grids were already stored on their own budget.
        var budget = new QueryBudget(sessionId, maxBytes: MaxActualPlanBytes);
        for (var index = 0; index < captured.Count; index++)
        {
            if (idsByEvent?.ContainsKey(index) == true) continue;
            if (plans.Count == MaxActualPlans) return true;
            var plan = captured[index];
            var set = store.Open(budget, plans.Count, plan.Batch, plan.Iteration, "executionPlan",
                [new(ColumnPlan.ShowplanColumn, "xml", "text", "plan", Nullable: false)], [WireKind.Text]);
            if (set is null) return true;
            set.CountRow();
            var kept = false;
            if (set.BeginRow() is { } row)
            {
                var length = Math.Min(plan.Xml.Length, ColumnPlan.DocumentCap);
                row.AppendText(plan.Xml.AsSpan(0, length), truncated: length < plan.Xml.Length);
                row.Measure(plan.Xml.Length, 2L * plan.Xml.Length);
                kept = set.TryCommitRow(length < plan.Xml.Length ? 1 : 0);
            }
            set.Complete();
            if (!kept) { store.Release(set.ResultId); return true; }
            plans.Add(set.Describe());
            idsByEvent?.Add(index, set.ResultId);
        }
        return false;
    }

    /// <summary>Streams the sealed pages that cover a row range, as stored (never copied), within the request's credit; rows
    /// still being built are not served, so the worker reads again after the next progress event.</summary>
    private async Task<ResultsReadResult> ReadResultsAsync(ResultsReadArgs args, RequestContext? context)
    {
        if (args.ResultId == 0 || args.FirstRow is < 0 or > MaxSafeInteger || args.MaxRows is < 1 or > 65_536 || args.Viewer is 0 or > int.MaxValue)
            throw new RequestException("INVALID_PARAMS", "The result range is invalid.");
        if (context is not { IsStream: true }) throw new RequestException("INVALID_REQUEST", "Result pages are read as a stream with credit.");
        var set = store.Find(args.ResultId) ?? throw Unavailable(args.ResultId);
        // A windowed result's rows come from its block cache, fetched from BigQuery; it has no views (sort and filter run in BigQuery).
        if (set.Remote is { } remote) return args.ViewId is null ? await ReadRemoteAsync(args, set, remote, context) : throw RemoteRefused();
        if (args.ViewId is { } viewId) return await ReadViewAsync(args, FindView(args.ResultId, viewId), context);
        var next = args.FirstRow;
        int pages = 0, rows = 0;
        foreach (var page in set.PagesFor(args.FirstRow, args.MaxRows))
        {
            // A release ends the read after the page already sent. The pin covers taking the page's bytes, not the wait for
            // credit to send them, so a read stalled on credit never keeps a released result's budget.
            byte[] body;
            using (set.Pin())
            {
                if (set.IsReleased) throw Unavailable(args.ResultId);
                body = page.Body();
            }
            await context.SendDataAsync(body);
            next = page.FirstRow + page.Rows;
            pages++;
            rows += page.Rows;
        }
        var available = set.RowsAvailable;
        return new ResultsReadResult(next, available, set.IsComplete && next >= available, pages, rows);
    }

    /// <summary>The most rows one results.rowBytes answers (src/shared/ipc/wire/protocol.ts limits.rowSizes.maxRows).</summary>
    public const int MaxRowBytesRows = 16_384;

    /// <summary>How many times one row waits for packing to make room (<see cref="ResultStore.WaitForRoomAsync"/>) before it is
    /// refused: room made and taken again by another query's rows is waited for again, a few times at most.</summary>
    internal const int MaxRoomWaits = 4;
    /// <summary>The longest one query's rows wait for room in all, however many rows and result sets wait: each wait ends as soon as
    /// packing has made room or has nothing more to give, so this only bounds passes a reader keeps stopping. While a row
    /// waits, the rows committed before it are not sealed (the open row is in the same page), so a grid sees them when the
    /// wait ends.</summary>
    internal const long MaxRoomWaitMs = 30_000;

    /// <summary>How long one query's rows have waited for room so far, in milliseconds (<see cref="MaxRoomWaitMs"/>).</summary>
    internal sealed class RoomWaited
    {
        public long Ms;
    }

    /// <summary>A row the budget refused while packing could make room (<see cref="ResultSetBuffer.RoomWanted"/>): waits for
    /// room outside every lock (<see cref="ResultStore.WaitForRoomAsync"/>), at most <see cref="MaxRoomWaits"/> times for the
    /// row and <paramref name="maxMs"/> for the query in all (<paramref name="waited"/>), committing the same row again after
    /// each; the last try refuses it for real, so the set stops as it would have. Returns whether the row was stored. A
    /// cancelled query aborts the open row and throws. The ingestion's and the checks' one path.</summary>
    internal static async Task<bool> WaitAndCommitAsync(ResultStore store, ResultSetBuffer set, int truncatedCells, RoomWaited waited, CancellationToken token, long maxMs = MaxRoomWaitMs)
    {
        var committed = false;
        for (var tries = 0; !committed && set.RoomWanted is > 0 and var wanted; tries++)
        {
            bool made;
            var left = maxMs - waited.Ms;
            var started = Environment.TickCount64;
            try { made = tries < MaxRoomWaits && left > 0 && await store.WaitForRoomAsync(set.Budget, wanted, token, (int)Math.Min(left, ResultStore.RoomWaitMs)); }
            catch
            {
                set.AbortRow();
                throw;
            }
            finally { waited.Ms += Environment.TickCount64 - started; }
            committed = set.TryCommitRow(truncatedCells, mayWait: made);
        }
        return committed;
    }

    /// <summary>Each row's bytes (the sum of DATALENGTH over its cells) for a range of a result's sealed rows; fewer than asked
    /// past the rows available, as results.read serves them.</summary>
    private ResultsRowBytesResult RowBytes(ResultsRowBytesArgs args)
    {
        if (args.ResultId == 0 || args.FirstRow is < 0 or > MaxSafeInteger || args.Count is < 1 or > MaxRowBytesRows)
            throw new RequestException("INVALID_PARAMS", "The result range is invalid.");
        var set = store.Find(args.ResultId) ?? throw Unavailable(args.ResultId);
        var estimated = new List<long>();
        // A windowed result answers from its cache only: this runs on the control lane and never reaches BigQuery.
        if (set.Remote is { } remote) return args.ViewId is null ? new ResultsRowBytesResult(args.FirstRow, remote.RowBytes(args.FirstRow, args.Count), remote.Rows, []) : throw RemoteRefused();
        if (args.ViewId is { } viewId)
        {
            var view = FindView(args.ResultId, viewId);
            var sizes = ViewPages.RowBytes(view, args.FirstRow, args.Count, estimated);
            if (set.IsReleased) throw Unavailable(args.ResultId);
            return new ResultsRowBytesResult(args.FirstRow, sizes, view.Rows, [.. estimated]);
        }
        var bytes = set.RowBytes(args.FirstRow, args.Count, estimated);
        if (set.IsReleased) throw Unavailable(args.ResultId);
        return new ResultsRowBytesResult(args.FirstRow, bytes, set.RowsAvailable, [.. estimated]);
    }

    /// <summary>Streams a view's rows (results.read with a viewId) as pages built in view order, within the request's
    /// credit; a view is fixed once built, so the read is complete at its end.</summary>
    private async Task<ResultsReadResult> ReadViewAsync(ResultsReadArgs args, ResultView view, RequestContext context)
    {
        var set = view.Set;
        var pages = 0;
        long sent = 0;
        foreach (var page in ViewPages.Build(view, args.FirstRow, args.MaxRows, context.Token))
        {
            // A release or a closed view ends the read after the page already sent.
            if (set.IsReleased) throw Unavailable(args.ResultId);
            if (!store.HasView(view)) throw ViewClosed();
            await context.SendDataAsync(page.Body());
            pages++;
            sent += page.Rows;
        }
        var next = Math.Max(args.FirstRow, Math.Min(view.Rows, args.FirstRow + args.MaxRows));
        // The pages end early when the set is released between two of them.
        if (sent < next - args.FirstRow) throw Unavailable(args.ResultId);
        return new ResultsReadResult(next, view.Rows, true, pages, (int)(next - args.FirstRow));
    }

    private ResultView FindView(uint resultId, uint viewId) => store.FindView(resultId, viewId) ?? throw ViewClosed();

    private static RequestException ViewClosed() => new("VIEW_NOT_FOUND", "This sorted view was closed. Sort the results again.");

    /// <summary>results.view: sorts a result's sealed rows (ViewSorter) off the frame loop, charging the sort's working
    /// memory and then the view's order to the result's query budget; TOO_LARGE when the budget has no room.</summary>
    private async Task<ResultsViewResult> ViewAsync(ResultsViewArgs args, RequestContext? context)
    {
        var token = Token(context);
        if (args.ResultId == 0 || args.Sort is not { Length: <= ViewSorter.MaxKeys } || args.Replaces == 0
            || args.Filters is { Length: > ViewSorter.MaxFilters } || args.Sort.Length + (args.Filters?.Length ?? 0) == 0)
            throw new RequestException("INVALID_PARAMS", "A view needs up to 16 sort keys and up to 16 filters, and at least one of either.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        var filters = ViewFilters(args, set);
        var keys = new ViewKey[args.Sort.Length];
        for (var i = 0; i < keys.Length; i++)
        {
            var sort = args.Sort[i];
            if (!Shown(set, sort.Column) || Array.FindIndex(args.Sort, 0, i, other => other.Column == sort.Column) >= 0)
                throw new RequestException("INVALID_PARAMS", "Each sort key needs a distinct column of the result.");
            keys[i] = new ViewKey(sort.Column, sort.Descending, sort.Mode switch
            {
                "value" => SortMode.Value,
                "chars" => SortMode.Chars,
                "bytes" => SortMode.Bytes,
                _ => throw new RequestException("INVALID_PARAMS", "A sort mode is value, chars or bytes.")
            });
        }
        var complete = set.IsComplete;
        // A packed result stays packed: the build reads it fused, page by page on its workers (ViewSorter.PageSource).
        using var pin = set.Pin();
        var selection = ViewSorter.OnlyKeepRows(keys, filters);
        var pages = selection is null ? set.SealedSnapshot() : [];
        var rows = selection is null ? 0L : set.SealedRowCount();
        foreach (var page in pages) rows += page.Rows;
        var (working, maxRows) = ViewSorter.ViewMemory(rows, keys, filters);
        // A diff's view keeps its running totals of change units too (DiffIndex.ViewBlocks), at most one block's for its rows.
        var index = set.DiffIndex;
        var kept = 4 * maxRows + ResultStore.ViewOverhead + (index is null ? 0 : DiffIndex.ViewBlockBytes(maxRows));
        if (!store.TryReserveWork(set.Budget, working + kept))
            throw TooLarge(filters.Length > 0
                ? "There is not enough result memory to filter these rows. Close other results and try again."
                : "There is not enough result memory to sort these rows. Close other results and try again.");
        (int[] Order, bool Approximate, ViewFilter[] Filters) built;
        long[]? unitBlocks = null;
        // A collated column's whole sort keys come out of the budget as they are built, and go back with the build.
        var keyMemory = new ViewSorter.KeyMemory((bytes, large) => store.TryReserveSpare(set.Budget, bytes, large), bytes => store.Return(set.Budget, bytes));
        try
        {
            built = await UntilReleased(work =>
            {
                var order = selection is null
                    ? ViewSorter.Build(set, pages, keys, filters, work, keyMemory)
                    : ViewSorter.BuildSelection(selection, rows, work);
                unitBlocks = index?.ViewBlocks(order.Order, work);
                return order;
            }, token, ProgressOf(context), set);
            // Cancelled or already settled by a CANCEL/deadline: release working memory without mutating views or args.Replaces.
            token.ThrowIfCancellationRequested();
            if (context?.IsSettled == true) throw new OperationCanceledException();
        }
        // A packed result's rooms or extracts (a fused read) refused: the result released meanwhile, or low system memory,
        // answers as it would anywhere else.
        // Only those: a limit with its own reason (too many values, rows or comparisons) is answered as it is.
        catch (RequestException error) when (error.Code == "TOO_LARGE" && error.Message is ViewSorter.SortTooLarge or ViewSorter.FilterTooLarge or ViewSorter.NoRoomToRead)
        {
            store.Return(set.Budget, working + kept);
            if (set.IsReleased) throw Unavailable(args.ResultId);
            throw TooLarge(error.Message);
        }
        catch
        {
            store.Return(set.Budget, working + kept);
            throw;
        }
        // A filtered view keeps only its rows' order (and a diff's, their running totals).
        var charged = 4L * built.Order.Length + ResultStore.ViewOverhead + (unitBlocks is null ? 0 : 8L * unitBlocks.Length);
        store.Return(set.Budget, working + kept - charged);
        // Under a protocol request, keep args.Replaces and existing views alive until TrySettle wins so a late cancel or unsent
        // response never destroys the grid's active views or leaks the new view's budget.
        var view = store.AddView(set, built.Order, keys, built.Approximate, complete, charged,
            replaces: context is null ? args.Replaces : null, rows, unitBlocks,
            deferEviction: context is not null);
        if (context is not null)
        {
            var settled = 0;
            var evicted = 0;
            context.BeforeSettle = () =>
            {
                if (Interlocked.Exchange(ref settled, 1) == 0)
                    evicted = store.CommitView(args.ResultId, view.ViewId, args.Replaces);
            };
            context.Committed = () => { if (evicted > 0) ReportMemory(); };
            context.Unsent = context.Dropped = () =>
            {
                if (Interlocked.Exchange(ref settled, 1) == 0 && store.CloseViews(args.ResultId, [view.ViewId]) > 0)
                    ReportMemory();
            };
        }
        return new ResultsViewResult(view.ViewId, view.Rows, rows, view.Complete, view.Approximate, args.Filters is null ? null : [.. built.Filters.Select(FilterResult)]);
    }

    /// <summary>A column a request may name: one of the result's, and not hidden (ResultTextWriter.Hidden: a tone, a diff's
    /// marker, row numbers or previous values).</summary>
    private static bool Shown(ResultSetBuffer set, int column) => column >= 0 && column < set.Columns.Count && !ResultTextWriter.Hidden(set.Columns[column]);

    /// <summary>A view request's filters, checked against the result; cells name positions in the result or a view of it.</summary>
    private ViewFilter[] ViewFilters(ResultsViewArgs args, ResultSetBuffer set)
    {
        if (args.Filters is null) return [];
        var filters = new ViewFilter[args.Filters.Length];
        var columns = set.Columns.Count;
        for (var i = 0; i < filters.Length; i++)
        {
            var filter = args.Filters[i];
            if (filter.Kinds is not null && filter.Op != "kind") throw new RequestException("INVALID_PARAMS", "Only a kind filter names kinds.");
            if (filter.Op == "duplicates")
            {
                if (filter.Column is not null || filter.Rows is not null || filter.Nulls is not null || filter.Cells is not null
                    || filter.Columns is not { Length: >= 1 } || filter.Columns.Length > columns
                    || filter.Columns.Any(column => !Shown(set, column)) || filter.Columns.Distinct().Count() != filter.Columns.Length)
                    throw new RequestException("INVALID_PARAMS", "A duplicates filter needs distinct columns of the result.");
                filters[i] = new ViewFilter(FilterOp.Duplicates, -1, null, false, null, filter.Columns);
                continue;
            }
            if (filter.Op == "groups")
            {
                if (filter.Column is not { } listed || !Shown(set, listed) || filter.SnapshotId is not { } snapshotId || snapshotId == 0 || filter.Rows is not null || filter.Nulls is not null
                    || filter.Cells is not null || filter.Columns is not null)
                    throw new RequestException("INVALID_PARAMS", "A groups filter needs a column and a value list of it.");
                var snapshot = store.FindSnapshot(args.ResultId, snapshotId) ?? throw SnapshotClosed();
                if (snapshot.Column != listed) throw new RequestException("INVALID_PARAMS", "A groups filter's value list is of another column.");
                var (kept, rows, nulls) = snapshot.Freeze();
                filters[i] = new ViewFilter(kept, listed, rows, nulls, null, [], snapshotId, snapshot.Digest());
                continue;
            }
            if (filter.Op == "kind")
            {
                // A comparison's rows of 1 to 4 kinds, read from its change index; no column, rows or cells.
                if (filter.Column is not null || filter.Rows is not null || filter.Nulls is not null || filter.Cells is not null || filter.Columns is not null || filter.SnapshotId is not null
                    || filter.Kinds is not { Length: >= 1 and <= DiffIndex.MaxKinds } kindNames || kindNames.Distinct(StringComparer.Ordinal).Count() != kindNames.Length)
                    throw new RequestException("INVALID_PARAMS", "A kind filter names 1 to 4 different kinds: same, changed, added or removed.");
                if (set.Kind != "diff" || set.DiffIndex is null) throw new RequestException("INVALID_PARAMS", "Only a comparison's rows can be filtered by kind.");
                filters[i] = new ViewFilter(FilterOp.Kind, -1, null, false, null, [], Kinds: DiffIndex.KindsOf(kindNames));
                continue;
            }
            if (filter.SnapshotId is not null) throw new RequestException("INVALID_PARAMS", "Only a groups filter names a value list.");
            if (filter.Op == "keepRows")
            {
                // Rows of the result themselves, not a column's values: resolved rows, or the cells a selection covers.
                if (filter.Column is not null || filter.Nulls is not null || filter.Columns is not null || (filter.Rows is null) == (filter.Cells is null)
                    || filter.Rows is { Length: 0 or > ViewSorter.MaxKeepRows })
                    throw new RequestException("INVALID_PARAMS", "A keepRows filter needs either 1 to 4,095 rows or the selected cells, and no column.");
                filters[i] = new ViewFilter(FilterOp.KeepRows, -1, filter.Rows, false, filter.Cells is { } kept ? SelectedCells(args.ResultId, kept) : null, []);
                continue;
            }
            var op = filter.Op switch
            {
                "in" => FilterOp.In,
                "notIn" => FilterOp.NotIn,
                "between" => FilterOp.Between,
                _ => throw new RequestException("INVALID_PARAMS", "A filter's op is in, notIn, between, duplicates, groups, keepRows or kind.")
            };
            if (filter.Column is not { } column || !Shown(set, column) || filter.Columns is not null
                || (filter.Rows is null) == (filter.Cells is null) || (filter.Cells is not null && filter.Nulls is not null)
                || filter.Rows is { Length: > ViewSorter.MaxFilterValues })
                throw new RequestException("INVALID_PARAMS", "A filter needs a column of the result and either up to 4,096 rows or the selected cells.");
            filters[i] = new ViewFilter(op, column, filter.Rows, filter.Nulls ?? false, filter.Cells is { } named ? SelectedCells(args.ResultId, named) : null, []);
        }
        return filters;
    }

    /// <summary>A filter's selected cells, checked: 1 to 256 [first, count] ranges of positions in a view of the result, or in
    /// the result's own order.</summary>
    private ViewCells SelectedCells(uint resultId, ViewCellsArgs named)
    {
        if (named.Ranges is not { Length: >= 1 and <= ViewSorter.MaxFilterRanges } || named.ViewId == 0
            || named.Ranges.Any(range => range is not [>= 0 and <= MaxSafeInteger, >= 1 and <= MaxSafeInteger]))
            throw new RequestException("INVALID_PARAMS", "Selected cells are 1 to 256 ranges of rows.");
        var order = named.ViewId is { } viewId ? FindView(resultId, viewId).Order : null;
        return new ViewCells(order, [.. named.Ranges.Select(range => (range[0], range[1]))]);
    }

    private static ViewFilterResult FilterResult(ViewFilter filter) => filter.Op switch
    {
        FilterOp.Duplicates => new ViewFilterResult("duplicates", Columns: filter.Columns),
        FilterOp.KeepRows => new ViewFilterResult("keepRows", Rows: filter.Rows),
        FilterOp.Kind => new ViewFilterResult("kind", Kinds: DiffIndex.NamesOf(filter.Kinds)),
        _ when filter.Snapshot is { } snapshot => new ViewFilterResult("groups", filter.Column, Nulls: filter.Nulls, SnapshotId: snapshot, Keep: filter.Op == FilterOp.In,
            Values: filter.Rows!.Length, Row: filter.Rows.Length == 1 ? filter.Rows[0] : null, Digest: filter.Digest),
        _ => new ViewFilterResult(filter.Op switch { FilterOp.In => "in", FilterOp.NotIn => "notIn", _ => "between" }, filter.Column, filter.Rows, filter.Nulls)
    };

    /// <summary>results.search: finds the cells containing a text (ResultSearcher) off the frame loop, over the rows sealed now
    /// or a view's; what it holds is a run of at most 10,000 matches and one row's and at most 1 MiB of page layouts, so it
    /// reserves nothing for them; a packed result is read fused, through rooms it reserves, and through a view far from its pages' order with the view's
    /// inverse, 4 bytes a row of the result, reserved too (ResultSearcher.Search). It
    /// stops at its next checkpoint once the result is released or the view closed.</summary>
    private async Task<ResultsSearchResult> SearchAsync(ResultsSearchArgs args, CancellationToken token)
    {
        if (args.ResultId == 0 || args.Text is not { Length: >= 1 and <= ResultSearcher.MaxText } || args.FromRow is < 0 or > MaxSafeInteger
            || args.MaxMatches is < 1 or > ResultSearcher.MaxMatches || args.ViewId == 0)
            throw new RequestException("INVALID_PARAMS", "A search needs 1 to 1,024 characters of text and 1 to 10,000 matches from a row of the result.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var complete = view?.Complete ?? set.IsComplete;
        var revision = set.Revision;
        using var pin = set.Pin();
        var pages = set.SealedSnapshot();
        // A packed result is read fused, never unpacked whole: in page order through a view far from its pages' (a sort),
        // each row placed at its view position (ResultSearcher.ByPages); in base order or near it, row by row.
        var stopped = ResultSearcher.Stopped(store, set, view);
        var found = await LowMemoryAware(Task.Run(() => ResultSearcher.Search(set, pages, view, args.Text, args.FromRow, args.Backward, args.MaxMatches, token, stopped, revision: revision), token), ResultSearcher.TooLarge);
        // A release can also come between FindView and the snapshot (which it empties): the search then answers no outcome.
        if (set.IsReleased) throw Unavailable(args.ResultId);
        // Switched to windowed under the search (and perhaps back): its pages were the older revision's.
        if (set.Revision != revision) throw RemoteRefused();
        if (found is null && view is null) throw Unavailable(args.ResultId);
        if (found is null || (view is not null && !store.HasView(view))) throw ViewClosed();
        return new ResultsSearchResult(found.Searched, found.Total, found.First, found.Rows, found.Columns, complete, found.Approximate, found.MatchedColumns);
    }

    /// <summary>results.profile: a column profile (ColumnProfiler) of a result's sealed rows or a view's, off the frame loop,
    /// charging its working memory to the result's query budget while it runs; TOO_LARGE when the budget has no room.</summary>
    private async Task<ResultsProfileResult> ProfileAsync(ResultsProfileArgs args, RequestContext? context)
    {
        var token = Token(context);
        var progress = ProgressOf(context);
        if (args.ResultId == 0 || args.Columns is not { Length: <= ColumnProfiler.MaxColumns } || args.ViewId == 0)
            throw new RequestException("INVALID_PARAMS", "Up to 32 columns are profiled at a time.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        for (var i = 0; i < args.Columns.Length; i++)
            if (!Shown(set, args.Columns[i]) || Array.IndexOf(args.Columns, args.Columns[i], 0, i) >= 0)
                throw new RequestException("INVALID_PARAMS", "Each profiled column must be a distinct column of the result.");
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var complete = view?.Complete ?? set.IsComplete;
        // A packed result stays packed: each of the profile's runs unpacks the page it reads into a room of its own.
        using var pin = set.Pin();
        var pages = set.SealedSnapshot();
        long rows = 0;
        foreach (var page in pages) rows += page.Rows;
        // Each thread reading the pages holds figures of its own. They are taken only with room to spare (a query still
        // loading into this budget goes on storing rows): half the threads while there is none, down to one.
        const string tooLarge = "There is not enough result memory to profile these rows. Close other results and try again.";
        var workers = ColumnProfiler.WorkersFor(pages.Length);
        long working = 0;
        for (; workers > 1; workers /= 2)
        {
            working = ColumnProfiler.WorkingBytes(rows, args.Columns.Length, workers, ColumnProfiler.RunRows(pages, workers));
            if (store.TryReserveSpare(set.Budget, working)) break;
        }
        while (true)
        {
            if (workers == 1)
            {
                working = ColumnProfiler.WorkingBytes(rows, args.Columns.Length);
                if (!store.TryReserveWork(set.Budget, working)) throw TooLarge(tooLarge);
            }
            // Large values (a long lowest or highest key, a long sort key) are charged as the profile meets them, asking the
            // system's memory load once for every 64 MiB of them.
            var steps = new WorkSteps(store, set.Budget);
            var charges = new ColumnProfiler.Charges(steps.TryReserve);
            try
            {
                var threads = workers;
                var result = await UntilReleased(work => ColumnProfiler.Profile(set, pages, view, args.Columns, complete, work, charges, threads), token, progress, set);
                if (set.IsReleased) throw Unavailable(args.ResultId);
                if (view is not null && !store.HasView(view)) throw ViewClosed();
                return result;
            }
            catch (ColumnProfiler.ProfileTooLargeException) when (workers > 1)
            {
                // Every thread keeps long values of its own: one thread's may still fit, and under high memory load they
                // may stay under the 64 MiB at which the threads' values together asked it.
                workers = 1;
            }
            catch (ColumnProfiler.ProfileTooLargeException)
            {
                throw steps.LowMemory ? new RequestException("TOO_LARGE", LowMemory) : TooLarge(tooLarge);
            }
            finally { store.Return(set.Budget, working + charges.Extra); }
        }
    }

    /// <summary>results.selectionStats: live Excel-style summary over 1 to 64 selection parts of a stored result or view,
    /// computed off the frame loop within a 500 ms wall-clock budget and working memory reservation.</summary>
    private async Task<ResultsSelectionStatsResult> SelectionStatsAsync(ResultsSelectionStatsArgs args, RequestContext? context)
    {
        var token = Token(context);
        var maxScanCells = args.MaxScanCells ?? SelectionStats.DefaultMaxScanCells;
        if (args.ResultId == 0 || args.ViewId == 0 || args.Parts is not { Length: >= 1 and <= SelectionStats.MaxParts }
            || maxScanCells is <= 0 or > SelectionStats.DefaultMaxScanCells)
            throw new RequestException("INVALID_PARAMS", "Selection summary requires 1 to 64 valid selection parts.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        static bool ValidRanges(long[][]? ranges, long max)
        {
            if (ranges is not { Length: >= 1 and <= SelectionStats.MaxParts }) return false;
            long prev = -1;
            foreach (var r in ranges)
            {
                if (r is not [>= 0, _] || r[0] > r[1] || r[1] > max || r[0] <= prev) return false;
                prev = r[1];
            }
            return true;
        }
        static bool ValidColRanges(int[][]? ranges, int max)
        {
            if (ranges is not { Length: >= 1 and <= SelectionStats.MaxParts }) return false;
            var prev = -1;
            foreach (var r in ranges)
            {
                if (r is not [>= 0, _] || r[0] > r[1] || r[1] > max || r[0] <= prev) return false;
                prev = r[1];
            }
            return true;
        }
        var maxCol = set.Columns.Count - 1;
        if (maxCol < 0) return new ResultsSelectionStatsResult(0, 0, 0, 0, true, 0);
        foreach (var part in args.Parts)
        {
            if (!ValidRanges(part.Rows, 9_007_199_254_740_991L) || !ValidColRanges(part.Columns, maxCol))
                throw new RequestException("INVALID_PARAMS", "Selection parts must hold ascending, disjoint row and column ranges.");
        }
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        using var pin = set.Pin();
        var revision = set.Revision;
        var pages = set.SealedSnapshot();
        const string tooLarge = "There is not enough result memory to summarize this selection. Close other results and try again.";
        var working = SelectionStats.WorkingBytes(args.Parts.Length);
        if (!store.TryReserveWork(set.Budget, working)) throw TooLarge(tooLarge);
        var steps = new WorkSteps(store, set.Budget);
        try
        {
            var result = await UntilReleased(work => SelectionStats.Compute(set, pages, view, args.Parts, args.Rotated, maxScanCells, steps.TryReserve, work), token, set);
            if (set.IsReleased) throw Unavailable(args.ResultId);
            if (set.Revision != revision || set.IsRemote) throw RemoteRefused();
            if (view is not null && !store.HasView(view)) throw ViewClosed();
            return result;
        }
        catch (SelectionStats.SelectionStatsTooLargeException)
        {
            throw steps.LowMemory ? new RequestException("TOO_LARGE", LowMemory) : TooLarge(tooLarge);
        }
        finally { store.Return(set.Budget, working + steps.Held); }
    }

    /// <summary>results.distinct: keeps a column's distinct values with their counts (ViewSorter.DistinctValues) over a
    /// result's sealed rows or a view's as a snapshot, built off the frame loop; its working memory is charged to the
    /// result's query budget while it runs and the snapshot's own while it is kept (TOO_LARGE when the budget has no room).</summary>
    private async Task<ResultsDistinctResult> DistinctAsync(ResultsDistinctArgs args, RequestContext? context)
    {
        var token = Token(context);
        var progress = ProgressOf(context);
        if (args.ResultId == 0 || args.ViewId == 0 || args.KeptViewId == 0)
            throw new RequestException("INVALID_PARAMS", "Distinct values need a result, a column and views of that result.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        // A BigQuery value list is already grouped (SqlService.BigQueryViews.cs).
        if (set.ValueList is { } valueList) return ValueListSnapshot(set, valueList, args, context);
        if (!Shown(set, args.Column))
            throw new RequestException("INVALID_PARAMS", "The column is not one of the result's.");
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var keptView = args.KeptViewId is { } keptId ? FindView(args.ResultId, keptId) : null;
        var complete = view?.Complete ?? set.IsComplete;
        using var pin = set.Pin();
        // A packed result is read fused (ViewSorter.DistinctValues), and its snapshot reads its pages through the set.
        var pages = set.SealedSnapshot();
        long rows = 0;
        foreach (var page in pages) rows += page.Rows;
        var working = ViewSorter.DistinctWorkingBytes(rows);
        if (!store.TryReserveWork(set.Budget, working))
            throw TooLarge(ViewSorter.DistinctTooLarge);
        DistinctSnapshot snapshot;
        try
        {
            var keyMemory = new ViewSorter.KeyMemory((bytes, large) => store.TryReserveSpare(set.Budget, bytes, large), bytes => store.Return(set.Budget, bytes));
            snapshot = await LowMemoryAware(UntilReleased(work => ViewSorter.DistinctValues(set, pages, view, args.Column, complete, work, keptView, keyMemory), token, progress, set), ViewSorter.DistinctTooLarge);
            if (set.IsReleased) throw Unavailable(args.ResultId);
            if ((view is not null && !store.HasView(view)) || (keptView is not null && !store.HasView(keptView))) throw ViewClosed();
            // Cancelled once built: nobody waits for it, so it is not kept.
            token.ThrowIfCancellationRequested();
            if (context?.IsSettled == true) throw new OperationCanceledException();
        }
        catch
        {
            store.Return(set.Budget, working);
            throw;
        }
        // The snapshot keeps its share of what was reserved (never more: it has at most one group a row).
        snapshot.Charged = ViewSorter.DistinctSnapshotBytes(snapshot.Distinct);
        store.Return(set.Budget, working - snapshot.Charged);
        store.AddSnapshot(snapshot);
        if (context is not null)
        {
            var id = snapshot.SnapshotId;
            context.Unsent = context.Dropped = () => { if (store.CloseSnapshots(args.ResultId, [id]) > 0) ReportMemory(); };
        }
        var (ticked, nullTicked) = snapshot.Ticks;
        return new ResultsDistinctResult(snapshot.SnapshotId, snapshot.Rows, snapshot.Complete, snapshot.Nulls, snapshot.Distinct, snapshot.Approximate, ticked, nullTicked);
    }

    private DistinctSnapshot FindSnapshot(uint resultId, uint snapshotId)
    {
        Stored(store.Find(resultId) ?? throw Unavailable(resultId));
        return store.FindSnapshot(resultId, snapshotId) ?? throw SnapshotClosed();
    }

    private static RequestException SnapshotClosed() => new("VIEW_NOT_FOUND", "This column's value list was closed. Open the column's filter again.");

    /// <summary>results.distinctRead: a window of a snapshot's values in either order, narrowed to a search's matches (found
    /// once and kept until the next search), off the frame loop.</summary>
    private async Task<ResultsDistinctReadResult> DistinctReadAsync(ResultsDistinctReadArgs args, CancellationToken token)
    {
        var order = args.Order switch { "count" => DistinctOrder.Count, "value" => DistinctOrder.Value, _ => (DistinctOrder?)null };
        if (args.ResultId == 0 || args.SnapshotId == 0 || order is null || args.Offset is < 0 or > int.MaxValue || args.Count is < 1 or > ViewSorter.MaxDistinctWindow
            || args.Search is { Length: < 1 or > ResultSearcher.MaxText })
            throw new RequestException("INVALID_PARAMS", "A window of values needs an order of count or value, an offset, 1 to 512 values and at most 1,024 characters of search text.");
        var snapshot = FindSnapshot(args.ResultId, args.SnapshotId);
        var (total, values, ticked, nullTicked) = await Task.Run(() => snapshot.Read(order.Value, (int)args.Offset, args.Count, args.Search, token), token);
        if (snapshot.Set.IsReleased) throw Unavailable(args.ResultId);
        return new ResultsDistinctReadResult(total, args.Offset, values, ticked, nullTicked);
    }

    /// <summary>results.distinctTick: ticks or clears some of a snapshot's values, every value, those a search finds, or
    /// ranges of the list in an order (a search's matches with one), or flips every value, and NULL; refused once a filter
    /// uses the snapshot.</summary>
    private async Task<ResultsDistinctTickResult> DistinctTickAsync(ResultsDistinctTickArgs args, CancellationToken token)
    {
        var all = args.All == true;
        var invert = args.Invert == true;
        var ranged = args.Ranges is not null;
        var order = args.Order switch { null => DistinctOrder.Value, "count" => DistinctOrder.Count, "value" => DistinctOrder.Value, _ => (DistinctOrder?)null };
        var modes = (all ? 1 : 0) + (args.Groups is not null ? 1 : 0) + (ranged ? 1 : 0) + (invert ? 1 : 0);
        if (args.ResultId == 0 || args.SnapshotId == 0 || args.All == false || args.Invert == false || args.Toggle == false || modes > 1 || order is null
            || (args.Search is not null && !all && !ranged) || (args.Order is null) == ranged || (args.Toggle == true && !ranged)
            || args.Groups is { Length: < 1 or > ViewSorter.MaxDistinctWindow } || args.Search is { Length: < 1 or > ResultSearcher.MaxText }
            || args.Ranges is { Length: < 1 or > ViewSorter.MaxDistinctWindow } || (args.Ranges?.Any(range => range is not [>= 0 and <= int.MaxValue, >= 1 and <= int.MaxValue]) ?? false)
            || (args.Ranges is { } ranges && Enumerable.Range(1, ranges.Length - 1).Any(at => ranges[at][0] < ranges[at - 1][0] + ranges[at - 1][1]))
            || (modes == 0 && args.Nulls is null))
            throw new RequestException("INVALID_PARAMS", "Tick 1 to 512 values, every value (or those a search of at most 1,024 characters finds), 1 to 512 sorted, disjoint ranges of the list in an order, every value flipped, or NULL.");
        var snapshot = FindSnapshot(args.ResultId, args.SnapshotId);
        var (ticked, nullTicked) = await Task.Run(() => snapshot.Tick(args.Checked, args.Groups, all, args.Search, args.Nulls, token, order.Value, args.Ranges, args.Toggle == true, invert), token);
        return new ResultsDistinctTickResult(ticked, nullTicked);
    }

    private ResultsDistinctCloseResult CloseSnapshots(ResultsDistinctCloseArgs args)
    {
        if (args.ResultId == 0 || args.SnapshotIds is not { Length: >= 1 and <= MaxViewIds } || args.SnapshotIds.Contains(0u))
            throw new RequestException("INVALID_PARAMS", "Close 1 to 64 value lists by id.");
        return new ResultsDistinctCloseResult(store.CloseSnapshots(args.ResultId, args.SnapshotIds));
    }

    private ResultsViewCloseResult CloseViews(ResultsViewCloseArgs args)
    {
        if (args.ResultId == 0 || args.ViewIds is not { Length: >= 1 and <= MaxViewIds } || args.ViewIds.Contains(0u))
            throw new RequestException("INVALID_PARAMS", "Between 1 and 64 view IDs are required.");
        return new ResultsViewCloseResult(store.CloseViews(args.ResultId, args.ViewIds));
    }

    /// <summary>results.identify: hashes each row's identity (RowIdentity) off the frame loop, charging the check's working
    /// memory and then the identities to the result's query budget; replaces the result's identities.</summary>
    private async Task<ResultsIdentifyResult> IdentifyAsync(ResultsIdentifyArgs args, RequestContext? context)
    {
        var token = Token(context);
        var by = args.By switch { "auto" => IdentityBy.Auto, "column" => IdentityBy.Column, "row" => IdentityBy.Row, _ => (IdentityBy?)null };
        if (args.ResultId == 0 || by is null || (by == IdentityBy.Column) != args.Column.HasValue)
            throw new RequestException("INVALID_PARAMS", "Rows are told apart by auto, column (with a column) or row.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        if (args.Column is { } column && !Shown(set, column))
            throw new RequestException("INVALID_PARAMS", "The column is not one of the result's.");
        // A diff's rows are told apart only by their entries (RowIdentity.Entries): no column of it is a key.
        if (set.Kind == "diff" && by == IdentityBy.Column)
            throw new RequestException("INVALID_PARAMS", "A comparison's rows are told apart by their entries, not by a column.");
        if (!set.IsComplete) throw new RequestException("RESULT_OPEN", "Highlight rows after this result set finishes loading.");
        using var pin = set.Pin();
        // A packed result is read fused (RowIdentity.Build).
        var pages = set.SealedSnapshot();
        long rows = 0;
        foreach (var page in pages) rows += page.Rows;
        var working = RowIdentity.WorkingBytes(rows);
        var kept = 8 * rows + ResultStore.ViewOverhead;
        if (!store.TryReserveWork(set.Budget, working + kept))
            throw TooLarge(RowIdentity.TooLarge);
        (int Column, bool Unique, bool Approximate, long[] Ids) built;
        try
        {
            built = await LowMemoryAware(UntilReleased(work => RowIdentity.Build(set, pages, by.Value, args.Column ?? -1, work), token, set), RowIdentity.TooLarge);
            if (set.IsReleased) throw Unavailable(args.ResultId);
            if (set.IsRemote) throw RemoteRefused();
            token.ThrowIfCancellationRequested();
            if (context?.IsSettled == true) throw new OperationCanceledException();
        }
        catch
        {
            store.Return(set.Budget, working + kept);
            throw;
        }
        store.Return(set.Budget, working);
        var identity = new ResultIdentity(set, built.Column, built.Unique, built.Approximate, built.Ids, kept);
        if (context is null)
        {
            store.SetIdentity(identity);
        }
        else
        {
            var settled = 0;
            context.BeforeSettle = () =>
            {
                if (Interlocked.Exchange(ref settled, 1) == 0)
                    store.SetIdentity(identity);
            };
            context.Committed = ReportMemory;
            context.Unsent = context.Dropped = () =>
            {
                if (Interlocked.Exchange(ref settled, 1) == 0)
                {
                    store.Return(set.Budget, kept);
                    ReportMemory();
                }
            };
        }
        return new ResultsIdentifyResult(built.Column, built.Unique, built.Approximate, built.Ids.LongLength);
    }

    /// <summary>The most rows one results.rowIds names, and the most identities one results.findRows looks for and rows it
    /// lists (src/shared/ipc/wire/protocol.ts limits.identity).</summary>
    public const int MaxRowIds = 16_384, MaxFindIds = 10_000, MaxFindMatches = 100_000;

    private ResultIdentity IdentityOf(uint resultId) =>
        store.FindIdentity(resultId) ?? throw new RequestException("IDENTITY_NOT_FOUND", "Tell this result's rows apart first (results.identify).");

    /// <summary>results.rowIds: identities of a range of rows, or of view positions; past the rows identified, fewer.</summary>
    private ResultsRowIdsResult RowIds(ResultsRowIdsArgs args)
    {
        if (args.ResultId == 0 || args.FirstRow is < 0 or > MaxSafeInteger || args.Count is < 1 or > MaxRowIds || args.ViewId == 0)
            throw new RequestException("INVALID_PARAMS", "The result range is invalid.");
        Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        var identity = IdentityOf(args.ResultId);
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var rows = view?.Rows ?? identity.Rows;
        var end = Math.Min(rows, args.FirstRow + args.Count);
        var ids = new long[Math.Max(0, end - args.FirstRow)];
        for (var p = args.FirstRow; p < end; p++)
        {
            long row = view is null ? p : view.Order[p];
            ids[p - args.FirstRow] = row < identity.Ids.Length ? identity.Ids[row] : -1;
        }
        return new ResultsRowIdsResult(args.FirstRow, ids, rows);
    }

    /// <summary>results.findRows: scans the result's identities (in a view's order with ViewId) for the ones asked.</summary>
    private async Task<ResultsFindRowsResult> FindRowsAsync(ResultsFindRowsArgs args, CancellationToken token)
    {
        if (args.ResultId == 0 || args.Ids is not { Length: >= 1 and <= MaxFindIds } || args.ViewId == 0 || args.Ids.Any(id => id is < 0 or > RowIdentity.Mask))
            throw new RequestException("INVALID_PARAMS", "Between 1 and 10,000 row identities are required.");
        Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        var identity = IdentityOf(args.ResultId);
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var (positions, marks, truncated) = await Task.Run(() => IdentityMatches.Find(identity, view, args.Ids, MaxFindMatches, token), token);
        return new ResultsFindRowsResult([.. positions], [.. marks], truncated, view?.Rows ?? identity.Rows);
    }

    /// <summary>The most unchanged rows a diff shows around a change, and the most one-sided column names it lists
    /// (src/shared/ipc/wire/protocol.ts limits.diff).</summary>
    public const int MaxDiffContext = 100, MaxDiffColumnNames = 64;

    /// <summary>A query that stopped storing keeps nothing more, whatever memory is free now, so a pivot or diff of
    /// its results says why (BUDGET_STOPPED) rather than blame memory. Only the budgets and low system memory stop a query:
    /// a row limit marks its set and leaves the budget open.</summary>
    private static void ThrowIfStopped(QueryBudget budget)
    {
        if (BudgetStopped(budget) is { } stopped) throw stopped;
    }

    private static RequestException? BudgetStopped(QueryBudget budget) => budget.Stopped switch
    {
        TruncationReason.None => null,
        TruncationReason.SystemMemory => new RequestException("BUDGET_STOPPED", BudgetStoppedLowMemory),
        // Every query's results together filled the memory: this one may be small, so fewer rows is not the advice.
        TruncationReason.GlobalBudget => new RequestException("BUDGET_STOPPED", BudgetStoppedGlobal),
        _ => new RequestException("BUDGET_STOPPED", BudgetStoppedFull)
    };

    /// <summary>Why a pivot or diff was refused memory or not stored whole. Its sources are complete, but their
    /// query may still be reading later sets and its tab may run again, so a source released or a query stopped while it
    /// was built is the reason, not the memory left: only otherwise is it <paramref name="tooLarge"/>, or (a refusal at
    /// a page's seal or of working memory being as likely the machine's as the budget's) that the computer is low on memory.</summary>
    private RequestException NotStored(QueryBudget budget, string tooLarge, params (ResultSetBuffer Set, uint Id)[] sources) =>
        NotStored(budget, TooLarge(tooLarge), sources);

    /// <summary>As above, for a refusal that has its own reason (too many rows to compare), which low memory does not replace.</summary>
    private RequestException NotStored(QueryBudget budget, RequestException refusal, params (ResultSetBuffer Set, uint Id)[] sources)
    {
        foreach (var (set, id) in sources) if (set.IsReleased) return Unavailable(id);
        return BudgetStopped(budget) ?? refusal;
    }

    internal const string BudgetStoppedFull = "This query's results filled its result memory, so it can store nothing more. Run the query again returning fewer rows.";
    internal const string BudgetStoppedGlobal = "The result memory filled while this query ran, so it can store nothing more. Close other results, then run the query again.";
    /// <summary>Working memory was refused: by the budget, with the request's own sentence, or (the budget having room)
    /// because the machine is short of memory, which closing results here may not cure.</summary>
    private RequestException TooLarge(string budget) => new("TOO_LARGE", store.IsSystemMemoryLow() ? LowMemory : budget);

    /// <summary>An operation refused inside (a room, a column extract) answers as one refused before it began: the
    /// low-memory sentence while the machine is short of memory, its own sentence otherwise.</summary>
    private async Task<T> LowMemoryAware<T>(Task<T> operation, string sentence)
    {
        try { return await operation; }
        catch (RequestException error) when (error.Code == "TOO_LARGE" && error.Message == sentence) { throw TooLarge(sentence); }
    }

    internal const string LowMemory = "The computer is low on memory, so there is no room to do this now. Close other programs or other results and try again.";

    internal const string BudgetStoppedLowMemory = "The computer was low on memory while this query ran, so it can store nothing more. Run the query again.";

    internal const string NotTablesSentence = "Only a query's own result sets can be compared: not a pivot, a comparison or an execution plan set.";

    /// <summary>results.diff: aligns two complete results (same query, cross-tab, or against a pinned baseline) off the frame
    /// loop (ResultDiffer), pinning both in canonical ascending resultId order, charging working memory and the derived diff
    /// set to the initiating query's budget (<c>targetBudget</c>, never <see cref="BaselineBudget"/>). With Replaces it runs
    /// under an allowance of the replaced comparison's charge (ResultStore.Allow), kept by the new set until it is freed, or
    /// let go at once when the diff fails.</summary>
    private async Task<ResultsDiffResult> DiffAsync(ResultsDiffArgs args, RequestContext? context)
    {
        var token = Token(context);
        if (args.Left == 0 || args.Right == 0 || args.Left == args.Right || args.Context is < -1 or > MaxDiffContext || args.Layout is not (null or "unified" or "entry") || args.Replaces == 0 || args.Owner == 0)
            throw new RequestException("INVALID_PARAMS", "Two different results, a context of -1 to 100 rows and a layout of unified or entry are required.");
        if (args.Owner is { } explicitOwner && explicitOwner != args.Left && explicitOwner != args.Right)
            throw new RequestException("INVALID_PARAMS", "The comparison owner must be one of the compared results.");
        var entry = args.Layout == "entry";
        var match = DiffMatchOf(args.Match);
        var left = Stored(store.Find(args.Left) ?? throw Unavailable(args.Left));
        var right = Stored(store.Find(args.Right) ?? throw Unavailable(args.Right));
        // Tables only (grouped results PR 16): a pivot's aggregate would be ranked ahead of its group column as the key, and
        // a plan set, live table or another comparison has no rows of its own to align.
        if (left.Kind != "rows" || right.Kind != "rows" || left.Budget.Live is not null || right.Budget.Live is not null)
            throw new RequestException("INVALID_PARAMS", NotTablesSentence);
        if (left.Budget.Baseline is not null && right.Budget.Baseline is not null)
            throw new RequestException("INVALID_PARAMS", "At least one compared result must belong to a query tab.");
        var owner = args.Owner is { } ownerId
            ? (ownerId == args.Left ? left : right)
            : (right.Budget.Baseline is not null ? left : right);
        if (owner.Budget.Baseline is not null)
            throw new RequestException("INVALID_PARAMS", "A pinned baseline cannot own a comparison.");
        var targetBudget = owner.Budget;
        if (!left.IsComplete || !right.IsComplete) throw new RequestException("RESULT_OPEN", "Compare the results after they finish loading.");
        if (left.Budget.Executing || right.Budget.Executing) throw new RequestException("BUSY", "Compare the results after the query finishes executing.");
        // The one-row layout's data and previous-value columns and suffix fit a page's columns (D12): the renderer asks for
        // two rows itself past that, so there is no silent fallback here.
        if (entry && ResultDiffer.Pairs(left.Columns, right.Columns, left.Wires, right.Wires).Length > UnifiedDiff.MaxEntryPairs)
            throw new RequestException("INVALID_PARAMS", "These results share more than " + UnifiedDiff.MaxEntryPairs.ToString("N0", CultureInfo.InvariantCulture) + " columns, too many to show one row per entry.");
        ThrowIfStopped(targetBudget);
        // A replace (D14): the old comparison of the same two results, either way round, lends its whole charge as an
        // allowance on the target query's limit, so old and new fit together until the renderer releases the old.
        var hold = args.Replaces is { } replacedId ? Allowance(replacedId, targetBudget, args) : null;
        try { return await DiffWritten(args, context, token, entry, match, left, right, owner, targetBudget, hold); }
        catch
        {
            hold?.Dispose();
            throw;
        }
    }

    /// <summary>The allowance a replace runs under: <paramref name="replacedId"/> must be a comparison of the same owning
    /// query budget and the same two inputs (in either order, so a swap can replace).</summary>
    private AllowanceHold Allowance(uint replacedId, QueryBudget targetBudget, ResultsDiffArgs args)
    {
        var replaced = store.Find(replacedId) ?? throw Unavailable(replacedId);
        if (replaced.Kind != "diff" || !ReferenceEquals(replaced.Budget, targetBudget) || replaced.DiffInputs is not { } inputs
            || !(inputs == (args.Left, args.Right) || inputs == (args.Right, args.Left)))
            throw new RequestException("INVALID_PARAMS", "Only a comparison of the same two results can be replaced.");
        return store.Allow(targetBudget, replaced) ?? throw Unavailable(replacedId);
    }

    internal const string DiffRowsTooLarge = "There is not enough result memory for all rows of the differences. Show changes only, or close other results and try again.";

    /// <summary>Messages' note when the result memory budget stopped a query's rows (SQL Server and BigQuery alike), its figure
    /// written as the results strip writes it (formatBytes in src/renderer/src/results/status.ts): "&lt;1 MB" below a MiB, whole
    /// MB with thousands separators, then GB to one decimal, so a small budget never reads "(0 MB)".</summary>
    internal static string BudgetFullNote(long bytes) =>
        "Results were truncated because the result memory budget (" + MemoryFigure(bytes) + ") is full. Execution continued; close other query results to free memory.";

    internal static string MemoryFigure(long bytes)
    {
        var mb = bytes / 1048576d;
        if (mb < 1) return "<1 MB";
        if (mb < 9999.5) return Math.Round(mb, MidpointRounding.AwayFromZero).ToString("N0", CultureInfo.InvariantCulture) + " MB";
        return (bytes / 1073741824d).ToString("N1", CultureInfo.InvariantCulture) + " GB";
    }

    /// <summary>What a refused diff answers once its sources are known to be there and its query storing (NotStored decides
    /// those first): DIFF_ROWS_TOO_LARGE only when a reservation that grows with the rows stored (the rows, their previous
    /// values, the change index and its cut rows' lists) was refused for an All rows diff (context -1), which Changes only
    /// may fit; low system memory says so; anything else is TOO_LARGE with <paramref name="tooLarge"/>.</summary>
    internal static RequestException DiffRefusal(int diffContext, bool storedRows, bool systemMemory, string tooLarge) =>
        systemMemory ? new RequestException("TOO_LARGE", LowMemory)
        : storedRows && diffContext == -1 ? new RequestException("DIFF_ROWS_TOO_LARGE", DiffRowsTooLarge)
        : new RequestException("TOO_LARGE", tooLarge);

    private async Task<ResultsDiffResult> DiffWritten(ResultsDiffArgs args, RequestContext? context, CancellationToken token, bool entry, DiffMatch match, ResultSetBuffer left, ResultSetBuffer right,
        ResultSetBuffer owner, QueryBudget targetBudget, AllowanceHold? hold)
    {
        // Pin both buffers in canonical ascending resultId order to eliminate lock-order deadlocks and eviction races.
        var (first, second) = left.ResultId < right.ResultId ? (left, right) : (right, left);
        using var firstPin = first.Pin();
        using var secondPin = second.Pin();
        // Packed results are read fused (ResultDiffer.Compare, UnifiedDiff.Write); when the first result is read far from
        // its pages' order it is unpacked in place for same-budget non-baseline sets, or into temporary bodies charged to
        // targetBudget (released in finally) for pinned baselines and foreign-budget sets.
        var progress = ProgressOf(context);
        var leftPages = left.SealedSnapshot();
        var rightPages = right.SealedSnapshot();
        long leftRows = 0, rightRows = 0;
        foreach (var page in leftPages) leftRows += page.Rows;
        foreach (var page in rightPages) rightRows += page.Rows;
        var working = ResultDiffer.WorkingBytes(leftRows, rightRows);
        if (!store.TryReserveWork(targetBudget, working))
            throw TooLarge(ResultDiffer.TooLarge);
        // The differing cells are charged a chunk at a time, asking the system's memory load once for every 64 MiB of them.
        var cells = new WorkSteps(store, targetBudget);
        // Temporary unpacked left bodies when a packed baseline or foreign-budget left side is read far out of page order.
        using var leftTemp = new TempPages();
        // The change index's reservation until the diff's set takes it over: before writing, then the builder's.
        DiffIndex.Builder? builder = null;
        long indexHeld = 0;
        try
        {
            DiffModel model;
            try { model = await UntilReleased(work => ResultDiffer.Compare(left, leftPages, right, rightPages, args.Exact, work, cells.TryReserve, match: match, workBudget: targetBudget, leftTemp: leftTemp), token, progress, left, right); }
            catch (RequestException error) when (error.Code == "TOO_LARGE")
            {
                // A room or the first result's unpacking refused may be the machine's memory as much as the budget's.
                var refusal = cells.LowMemory ? new RequestException("TOO_LARGE", LowMemory) : error.Message == ResultDiffer.TooLarge ? TooLarge(ResultDiffer.TooLarge) : error;
                throw NotStored(targetBudget, refusal, (left, args.Left), (right, args.Right));
            }
            if (left.IsReleased) throw Unavailable(args.Left);
            if (right.IsReleased) throw Unavailable(args.Right);
            // UnifiedDiff.Write only reads left for Changed and Removed entries; free temporary left bodies early if none exist.
            if (leftTemp.Bodies is not null && !Array.Exists(model.Entries, e => e.Kind is DiffKind.Changed or DiffKind.Removed)) leftTemp.Dispose();
            const string tooLarge = "There is not enough result memory to show the differences. Close other results and try again.";
            // A refusal of what grows with the rows stored: DIFF_ROWS_TOO_LARGE for All rows, whose Changes only may fit.
            RequestException RowsRefused(bool systemMemory = false) =>
                NotStored(targetBudget, DiffRefusal(args.Context, true, systemMemory || store.IsSystemMemoryLow(), tooLarge), (left, args.Left), (right, args.Right));
            // The change index is reserved before any row is written, so the rows never take its room; refused, the diff is
            // refused whole, as its rows are.
            var storedRows = UnifiedDiff.StoredRows(model, args.Context, entry);
            if (storedRows > Array.MaxLength) throw new RequestException("TOO_LARGE", "These results have too many rows to compare.");
            var indexBytes = DiffIndex.BytesFor(storedRows, model.Possible.Count);
            if (!store.TryReserveWork(targetBudget, indexBytes)) throw RowsRefused();
            indexHeld = indexBytes;
            // Same-budget diffs preserve main's convention of opening under right's index/batch/iteration; cross-budget diffs use owner's.
            var meta = ReferenceEquals(left.Budget, right.Budget) ? right : owner;
            var set = store.Open(targetBudget, meta.Index, meta.BatchNumber, meta.Iteration, "diff", UnifiedDiff.Columns(left, right, model, entry), UnifiedDiff.Wires(left, right, model, entry),
                lengths: UnifiedDiff.Lengths(left, right, model, entry), derived: true)
                ?? throw NotStored(targetBudget, tooLarge, (left, args.Left), (right, args.Right));
            set.DiffInputs = (args.Left, args.Right);
            void Release()
            {
                if (store.Release([set.ResultId]) > 0) ReportMemory();
            }
            try
            {
                progress?.Phase("write", 0.98);
                long trailing;
                // A cut row's list of changed pairs (the one-row layout) is charged as it is written, with the index.
                builder = new DiffIndex.Builder((int)storedRows, model.Possible.Count, indexBytes, model.Pairs.Length, bytes => store.TryReserveWork(targetBudget, bytes));
                indexHeld = 0;
                try { trailing = await UntilReleased(work => UnifiedDiff.Write(set, left, leftPages, right, rightPages, model, args.Context, work, tooLarge, index: builder, oneRow: entry, leftBodies: leftTemp.Bodies), token, progress, left, right); }
                catch (RequestException error) when (error.Code == "TOO_LARGE") { throw NotStored(targetBudget, TooLarge(tooLarge), (left, args.Left), (right, args.Right)); }
                // A diff is never kept in part: its counts would describe rows it does not show. The writer counts each row
                // before trying to store it and stops at the first one refused: by the budget, by low system memory at a
                // seal, or for a cut row's list.
                var written = set.Describe();
                if (written.RowsStored < written.RowsRead || builder.Refused || builder.Build() is not { } index)
                    throw RowsRefused(systemMemory: set.Truncated == TruncationReason.SystemMemory);
                // The set takes over the index's reservation: returned when it is freed.
                set.KeepDiffIndex(index);
                builder = null;
                var (same, changed, added, removed, soft) = model.Counts();
                var paired = model.Pairs;
                string[] OneSided(IReadOnlyList<ResultColumn> columns, Func<(int Left, int Right), int> side) =>
                    [.. columns.Select((column, index) => (column, index)).Where(item => !ResultTextWriter.Hidden(item.column) && !paired.Any(pair => side(pair) == item.index))
                        .Take(MaxDiffColumnNames).Select(item => item.column.Name)];
                var used = new DiffMatchResult(model.Mode switch { DiffMatchMode.Auto => "auto", DiffMatchMode.Position => "position", DiffMatchMode.Rows => "rows", _ => "columns" },
                    [.. model.KeyPairs.Select(pair => right.Columns[paired[pair].Right].Name)]);
                var answer = new ResultsDiffResult(set.Describe(), used, same, changed, added, removed, soft,
                    model.Approximate, OneSided(left.Columns, pair => pair.Left), OneSided(right.Columns, pair => pair.Right), model.Repeated(), model.Possible.Count / 2,
                    model.PossibleSkipped, same + changed == 0 && leftRows > 0 && rightRows > 0, [.. model.ColumnChanges().Select(change => new DiffColumnChange(change.Changed, change.Soft))], trailing,
                    index.Overview(), index.Units, entry ? "entry" : "unified");
                // The allowance lasts while the new set is kept: until the old one is freed (which ends it), or this one is.
                if (hold is not null) set.KeepAllowance(hold);
                // Main owns the diff only once it has the answer: one not sent goes at once.
                if (context is not null) context.Unsent = context.Dropped = Release;
                return answer;
            }
            catch
            {
                Release();
                throw;
            }
        }
        finally { store.Return(targetBudget, working + cells.Held + indexHeld + (builder?.Bytes ?? 0)); }
    }

    /// <summary>results.diffSeek: the next or previous change unit from a position of a comparison (stored rows, or a view's
    /// positions with ViewId), wrapping round, or the position of a look-alike row's partner. Reads the change index's running
    /// totals and per-row counts (the view's own totals under a view), and a tone only for the one row it lands on; finding a
    /// partner under a view is one pass over its order. Answers None when nothing is found, Hidden when the partner exists
    /// but the view does not show it. A windowed result is refused first (Stored, REMOTE_RESULT).</summary>
    private async Task<ResultsDiffSeekResult> DiffSeekAsync(ResultsDiffSeekArgs args, CancellationToken token)
    {
        var seeking = args.From is not null || args.Direction is not null;
        if (args.ResultId == 0 || args.ViewId == 0 || seeking == (args.PartnerOf is not null)
            || (seeking && (args.From is not (>= -1 and <= MaxSafeInteger) || args.Direction is not ("next" or "previous"))) || args.PartnerOf is < 0 or > MaxSafeInteger)
            throw new RequestException("INVALID_PARAMS", "A seek names a position and a direction (next or previous), or the position whose possible match it finds.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        if (set.Kind != "diff" || set.DiffIndex is not { } index) throw new RequestException("INVALID_PARAMS", "Only a comparison's changes can be sought.");
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        var answer = await Task.Run(() =>
        {
            using var pin = set.Pin();
            var totals = view is null ? null : view.UnitBlocks ?? index.ViewBlocks(view.Order, token);
            var positions = index.Over(view?.Order, totals);
            if (args.PartnerOf is { } of)
            {
                if (of >= positions.Count || index.PartnerOf(positions.RowAt((int)of)) is not (>= 0 and var partner)) return new ResultsDiffSeekResult(None: true);
                var at = view is null ? partner : Array.IndexOf(view.Order, partner);
                if (at < 0) return new ResultsDiffSeekResult(Hidden: true);
                // A partner is an added or removed row: one unit, its first column.
                return new ResultsDiffSeekResult(at, 0, positions.Before(at) + 1, positions.Total, Rows: positions.Count);
            }
            var forward = args.Direction == "next";
            var found = positions.Seek(args.From!.Value, forward);
            if (found < 0) return new ResultsDiffSeekResult(None: true);
            var row = positions.RowAt(found);
            var kind = index.KindOf(row);
            var cut = index.IsCut(row);
            var tone = kind is DiffRowKind.Added or DiffRowKind.Removed ? null : DiffIndex.ToneOf(set, row);
            var before = positions.Before(found);
            return new ResultsDiffSeekResult(found, DiffIndex.Column(kind, cut, tone, forward), forward ? before + 1 : before + positions.UnitsAt(found), positions.Total, Rows: positions.Count);
        }, token);
        if (set.IsReleased) throw Unavailable(args.ResultId);
        return answer;
    }

    /// <summary>results.diff's match parameter: absent is Auto; Columns takes 1 to 16 distinct pair indexes (checked against
    /// the pairs by ResultDiffer.Compare), the other modes none.</summary>
    internal static DiffMatch DiffMatchOf(DiffMatchArgs? args)
    {
        if (args is null) return DiffMatch.Auto;
        var mode = args.Mode switch
        {
            "auto" => DiffMatchMode.Auto,
            "position" => DiffMatchMode.Position,
            "rows" => DiffMatchMode.Rows,
            "columns" => DiffMatchMode.Columns,
            _ => throw new RequestException("INVALID_PARAMS", "Match rows by auto, position, rows or columns.")
        };
        if (mode != DiffMatchMode.Columns)
            return args.Columns is null ? new DiffMatch(mode, []) : throw new RequestException("INVALID_PARAMS", "Only a match by columns takes columns.");
        if (args.Columns is not { Length: >= 1 and <= ResultDiffer.MaxKeyColumns } columns || columns.Any(pair => pair < 0) || columns.Distinct().Count() != columns.Length)
            throw new RequestException("INVALID_PARAMS", "Choose 1 to 16 different paired columns to match rows by.");
        return new DiffMatch(mode, columns);
    }

    /// <summary>results.pivot: groups and aggregates a complete result's rows (ResultPivoter), or its view's, off the frame
    /// loop, charging its keys and figures to the result's query budget while it runs, and stores the pivot as a new result of
    /// the query, released with its others, or at once when its answer is not sent (a CANCEL or the deadline came first).</summary>
    private async Task<ResultsPivotResult> PivotAsync(ResultsPivotArgs args, RequestContext? context)
    {
        var token = Token(context);
        var progress = ProgressOf(context);
        if (args.ResultId == 0 || args.ViewId == 0 || args.Rows is not { Length: <= ResultPivoter.MaxRowFields } || args.Values is not { Length: >= 1 and <= ResultPivoter.MaxValues })
            throw new RequestException("INVALID_PARAMS", "A pivot takes up to 8 row columns and 1 to 16 values.");
        var set = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        // Only a query's own rows (a group's Table): a pivot's figures, a diff's or a live table's columns are not data to
        // summarise, and a pivot is never made of a pivot.
        if (set.Kind is not ("rows" or "combined") || set.Budget.Baseline is not null || set.Budget.Live is not null)
            throw new RequestException("INVALID_PARAMS", "Only a query's results can be pivoted.");
        var spec = PivotSpecOf(args, set);
        if (!set.IsComplete) throw new RequestException("RESULT_OPEN", "Pivot the results after they finish loading.");
        if (set.Budget.Executing) throw new RequestException("BUSY", "Pivot the results after the query finishes executing.");
        ThrowIfStopped(set.Budget);
        var view = args.ViewId is { } viewId ? FindView(args.ResultId, viewId) : null;
        const string tooLarge = "There is not enough result memory to pivot these rows. Close other results and try again.";
        // A packed result stays packed: the build reads it fused, and its output reads the rows it copies together.
        using var pin = set.Pin();
        var pages = set.SealedSnapshot();
        long rows = 0;
        foreach (var page in pages) rows += page.Rows;
        var working = ResultPivoter.WorkingBytes(rows, ResultPivoter.KeyColumns(spec));
        if (!store.TryReserveWork(set.Budget, working)) throw TooLarge(tooLarge);
        // The figures and the bounds of Distinct Count's runs, charged as the build meets them.
        var figures = new WorkSteps(store, set.Budget);
        try
        {
            PivotModel model;
            var keyMemory = new ViewSorter.KeyMemory((bytes, large) => store.TryReserveSpare(set.Budget, bytes, large), bytes => store.Return(set.Budget, bytes));
            try { model = await UntilReleased(work => ResultPivoter.Build(set, pages, view?.Order, spec, work, figures.TryReserve, keyMemory), token, progress, set); }
            catch (PivotTooLargeException)
            {
                // Thrown only for the figures, the first step: a refused Distinct Count bounds step (also LowMemory) comes
                // later and is not an error, the build sorts by cell and value instead.
                throw figures.LowMemory ? NotStored(set.Budget, new RequestException("TOO_LARGE", LowMemory), (set, args.ResultId)) : NotStored(set.Budget, tooLarge, (set, args.ResultId));
            }
            // A packed result's rooms and extracts (a fused read) refused: why, as for the figures.
            catch (RequestException error) when (error.Code == "TOO_LARGE" && error.Message == ResultPivoter.TooLarge) { throw NotStored(set.Budget, tooLarge, (set, args.ResultId)); }
            if (set.IsReleased) throw Unavailable(args.ResultId);
            if (view is not null && !store.HasView(view)) throw ViewClosed();
            IReadOnlyList<ResultColumn> columns;
            IReadOnlyList<WireKind> wires;
            IReadOnlyList<ColumnLength> lengths;
            try { (columns, wires, lengths) = PivotOutput.Shape(set, pages, spec, model, token); }
            catch (RequestException error) when (error.Code == "TOO_LARGE" && error.Message == ResultPivoter.TooLarge) { throw NotStored(set.Budget, tooLarge, (set, args.ResultId)); }
            var pivot = store.Open(set.Budget, set.Index, set.BatchNumber, set.Iteration, "pivot", columns, wires, lengths: lengths, derived: true)
                ?? throw NotStored(set.Budget, tooLarge, (set, args.ResultId));
            void Release()
            {
                if (store.Release([pivot.ResultId]) > 0) ReportMemory();
            }
            try
            {
                // The rows it copies from a packed result are read together (RowAccess.Hold): refused, why, as above.
                progress?.Phase("write", 0.98);
                try { await UntilReleased(work => PivotOutput.Write(pivot, set, pages, spec, model, work), token, progress, set); }
                catch (RequestException error) when (error.Code == "TOO_LARGE" && error.Message == ResultPivoter.TooLarge) { throw NotStored(set.Budget, tooLarge, (set, args.ResultId)); }
                // A pivot is never kept in part: rows the budget refused would leave groups out of the summary.
                if (pivot.Describe().RowsStored < model.RowGroups) throw NotStored(set.Budget, tooLarge, (set, args.ResultId));
                var answer = new ResultsPivotResult(pivot.Describe(), model.Rows, model.RowGroups, model.ColumnGroups, model.Approximate);
                // Main owns the pivot only once it has the answer: one not sent goes at once.
                if (context is not null) context.Unsent = context.Dropped = Release;
                return answer;
            }
            catch
            {
                Release();
                throw;
            }
        }
        finally { store.Return(set.Budget, working + figures.Held); }
    }

    private static bool IsSafeMultiText(string value, int maxLength)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > maxLength) return false;
        foreach (var rune in value.EnumerateRunes())
            if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator) return false;
        return true;
    }

    private async Task<QueryMultiResult> ExecuteMultiAsync(QueryMultiArgs args, RequestContext? context)
    {
        if (string.IsNullOrEmpty(args.QueryId) || !BigQueryLimits.Uuid().IsMatch(args.QueryId)
            || string.IsNullOrEmpty(args.SessionId) || !BigQueryLimits.Uuid().IsMatch(args.SessionId)
            || (args.JobKey is not null && !BigQueryLimits.Uuid().IsMatch(args.JobKey))
            || args.Mode is not ("transaction" or "fireAndForget" or "crossEngineReadOnly")
            || args.MaxRows is not >= 0 || args.MaxResultSets is < 1 or > 1000
            || args.TimeoutSeconds is not (>= 0 and <= 86400)
            || args.Targets is not { Length: >= 1 and <= 32 }
            || (args.Sequential is not null && args.Mode != "fireAndForget")
            || (args.StopOnError is not null && args.Mode != "fireAndForget"))
            throw new RequestException("INVALID_PARAMS", "Multi-server query arguments are invalid.");
        ResidenceOf(args.Residence);
        CacheBytesOf(args.WindowCacheMiB);
        CellCaps.Resolve(args.MaxTextChars, args.MaxDocumentChars, args.MaxBinaryBytes);
        if (args.Mode == "crossEngineReadOnly")
        {
            if (args.Sql is not null || args.StartLine is not null || args.StartColumn is not null
                || args.Scripts is not { Sqlserver: var sqlserver, Bigquery: var bigquery }
                || string.IsNullOrWhiteSpace(sqlserver) || sqlserver.Length > 1_000_000
                || string.IsNullOrWhiteSpace(bigquery) || bigquery.Length > 1_000_000
                || Encoding.UTF8.GetByteCount(sqlserver) + Encoding.UTF8.GetByteCount(bigquery) > 3_000_000
                || args.StartLines?.Sqlserver is < 1 or > 1_000_000
                || args.StartLines?.Bigquery is < 1 or > 1_000_000)
                throw new RequestException("INVALID_PARAMS", "Cross-engine query scripts or line offsets are invalid.");
        }
        else
        {
            if (args.Scripts is not null || args.StartLines is not null
                || string.IsNullOrWhiteSpace(args.Sql) || args.Sql.Length > 1_000_000
                || args.StartLine is < 1 or > 1_000_000
                || args.StartColumn is < 1 or > 1_000_000)
                throw new RequestException("INVALID_PARAMS", "Query text or line offsets are invalid.");
        }
        var seenConnections = new HashSet<string>(StringComparer.Ordinal);
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var target in args.Targets)
        {
            if (target is null
                || !IsSafeMultiText(target.TargetKey, 64)
                || string.IsNullOrEmpty(target.ConnectionId) || !BigQueryLimits.Uuid().IsMatch(target.ConnectionId)
                || !IsSafeMultiText(target.Label, 128)
                || (target.Environment is not null && (!IsSafeMultiText(target.Environment, 32)
                    || !string.Equals(target.Environment.Trim(), target.Environment, StringComparison.Ordinal)
                    || !ConnectionSettings.IsEnvironmentLabel(target.Environment)))
                || (target.Database is not null && (string.IsNullOrWhiteSpace(target.Database) || target.Database.Length > 128))
                || (target.Dataset is not null && (target.Dataset.Length is 0 or > BigQueryLimits.Dataset || !BigQueryLimits.DatasetId().IsMatch(target.Dataset)))
                || target.MaximumBytesBilled is < 1 or > MaxSafeInteger
                || (target.Database is not null && (target.Dataset is not null || target.NoDefaultDataset || target.MaximumBytesBilled is not null))
                || (target.Dataset is not null && target.NoDefaultDataset))
                throw new RequestException("INVALID_PARAMS", "One or more multi-server targets are invalid.");
            if (!seenConnections.Add(target.ConnectionId) || !seenKeys.Add(target.TargetKey))
                throw new RequestException("INVALID_PARAMS", "Multi-server targets must have distinct connections and target keys.");
        }
        var hasSqlServer = false;
        var hasBigQuery = false;
        var hasMissing = false;
        foreach (var target in args.Targets)
        {
            if (bigQuery.Find(target.ConnectionId) is not null)
            {
                hasBigQuery = true;
                if (target.Database is not null) throw new RequestException("UNSUPPORTED_PROVIDER", "A database applies only to SQL Server targets.");
            }
            else if (connections.ContainsKey(target.ConnectionId))
            {
                hasSqlServer = true;
                if (target.Dataset is not null || target.NoDefaultDataset || target.MaximumBytesBilled is not null)
                    throw new RequestException("UNSUPPORTED_PROVIDER", "A dataset and maximum bytes billed apply only to BigQuery targets.");
            }
            else
            {
                hasMissing = true;
            }
        }
        if (args.Mode is "transaction" or "fireAndForget" && hasSqlServer && hasBigQuery)
            throw new RequestException("UNSUPPORTED_PROVIDER", "Transaction and Fire and Forget require all targets to use the same database engine.");
        if (args.StopOnError is not null && (args.Mode != "fireAndForget" || hasBigQuery))
            throw new RequestException("UNSUPPORTED_PROVIDER", "Stop on error applies only to SQL Server Fire and Forget.");
        if (hasMissing)
            throw new RequestException("NOT_CONNECTED", "Connect to each target server first.");
        if (args.Mode == "crossEngineReadOnly" && (!hasSqlServer || !hasBigQuery))
            throw new RequestException("UNSUPPORTED_PROVIDER", "Cross-Engine SELECT requires at least one SQL Server target and at least one BigQuery target.");
        if (!hasBigQuery && (args.PreflightDryRun is not null || args.Prices is not null || args.Residence is not null || args.WindowCacheMiB is not null))
            throw new RequestException("UNSUPPORTED_PROVIDER", "BigQuery execution options apply only when a BigQuery target is included.");
        if (MultiQueryCoordinator is { } coordinator) return await coordinator.ExecuteAsync(args, context);
        throw new RequestException("BACKEND_ERROR", "Multi-server query execution is not available in this build.");
    }

    private async Task<ResultsCombineResult> CombineAsync(ResultsCombineArgs args, RequestContext? context)
    {
        if (args.ResultIds is not { Length: >= 2 and <= 32 } || args.ResultIds.Contains(0u) || args.ResultIds.Distinct().Count() != args.ResultIds.Length)
            throw new RequestException("INVALID_PARAMS", "Between 2 and 32 distinct result IDs are required.");
        if (args.StatementName is { } statementName && (statementName.Length is 0 or > ResultNames.MaxChars
            || !string.Equals(statementName.Trim(), statementName, StringComparison.Ordinal)
            || statementName.Any(ResultNames.IsRefused)))
            throw new RequestException("INVALID_PARAMS", "The combined statement name is invalid.");
        var sources = new List<ResultSetBuffer>(args.ResultIds.Length);
        foreach (var id in args.ResultIds) sources.Add(Stored(store.Find(id) ?? throw Unavailable(id)));
        var first = sources[0];
        for (var i = 0; i < sources.Count; i++)
        {
            var set = sources[i];
            if (!ReferenceEquals(first.Budget, set.Budget))
                throw new RequestException("INVALID_PARAMS", "Only result sets of the same query can be combined.");
            if (set.Kind != "rows")
                throw new RequestException("INVALID_PARAMS", "Only table result sets can be combined.");
            if (set.TargetKey is null)
                throw new RequestException("INVALID_PARAMS", "Only multi-server result sets can be combined.");
        }
        if (first.Budget.Executing)
            throw new RequestException("BUSY", "Cannot combine results while the query is still executing.");
        if (first.Budget.Loading)
            throw new RequestException("BUSY", "Cannot combine results while another result of this query is loading into memory.");
        var token = Token(context);
        var revisions = new long[sources.Count];
        var tokens = new CancellationToken[sources.Count + 1];
        tokens[0] = token;
        for (var i = 0; i < sources.Count; i++)
        {
            var set = sources[i];
            revisions[i] = set.Revision;
            tokens[i + 1] = set.Released;
            if (set.IsReleased)
                throw Unavailable(set.ResultId);
            if (set.IsRemote)
                throw RemoteRefused();
            if (!set.IsComplete)
                throw new RequestException("RESULT_OPEN", "Combine results after they finish loading.");
        }
        ThrowIfStopped(first.Budget);
        if (ResultCombiner is { } combiner)
        {
            void ThrowIfSourceGone()
            {
                if (first.Budget.Executing)
                    throw new RequestException("BUSY", "Cannot combine results while the query is still executing.");
                if (first.Budget.Loading)
                    throw new RequestException("BUSY", "Cannot combine results while another result of this query is loading into memory.");
                for (var i = 0; i < sources.Count; i++)
                {
                    if (sources[i].IsReleased) throw Unavailable(sources[i].ResultId);
                    if (sources[i].IsRemote || sources[i].Revision != revisions[i]) throw RemoteRefused();
                    if (!sources[i].IsComplete) throw new RequestException("RESULT_OPEN", "Combine results after they finish loading.");
                }
            }
            CombineOutput output;
            using (var work = CancellationTokenSource.CreateLinkedTokenSource(tokens))
            {
                try
                {
                    output = await combiner.CombineAsync(store, first.Budget, sources, first.Index, first.BatchNumber, first.Iteration, args.StatementName, true, work.Token);
                }
                catch (OperationCanceledException) when (!token.IsCancellationRequested)
                {
                    ThrowIfSourceGone();
                    throw;
                }
                catch (RequestException error) when (error.Code == "TOO_LARGE")
                {
                    ThrowIfSourceGone();
                    ThrowIfStopped(first.Budget);
                    throw TooLarge(error.Message);
                }
            }
            var buffer = output.Buffer;
            void Release()
            {
                if (buffer is not null && store.Release([buffer.ResultId]) > 0) ReportMemory();
            }
            try
            {
                ThrowIfSourceGone();
                token.ThrowIfCancellationRequested();
                if (buffer is null)
                {
                    ThrowIfStopped(first.Budget);
                    throw new RequestException("BACKEND_ERROR", "The combined result could not be stored.");
                }
                // Main owns the combined result only once it receives the answer: one not sent goes at once.
                if (context is not null) context.Unsent = context.Dropped = Release;
                return new ResultsCombineResult(buffer.Describe(), output.Warnings.Count > 0 ? output.Warnings : null);
            }
            catch
            {
                Release();
                throw;
            }
        }
        throw new RequestException("BACKEND_ERROR", "Result combination is not available in this build.");
    }

    /// <summary>A pivot request checked against its result: distinct row columns, a column group that is not one of them, and
    /// values whose aggregates suit their columns (SUM and AVG only of numbers).</summary>
    private static PivotSpec PivotSpecOf(ResultsPivotArgs args, ResultSetBuffer set)
    {
        bool Shown(int column) => SqlService.Shown(set, column);
        for (var i = 0; i < args.Rows.Length; i++)
            if (!Shown(args.Rows[i]) || Array.IndexOf(args.Rows, args.Rows[i], 0, i) >= 0)
                throw new RequestException("INVALID_PARAMS", "Each row column must be a distinct column of the result.");
        if (args.Column is { } grouped && (!Shown(grouped) || args.Rows.Contains(grouped)))
            throw new RequestException("INVALID_PARAMS", "The column group must be a column of the result that is not a row column.");
        var values = new PivotValue[args.Values.Length];
        for (var i = 0; i < values.Length; i++)
        {
            var value = args.Values[i] ?? throw new RequestException("INVALID_PARAMS", "A pivot value needs an aggregate.");
            var aggregate = value.Aggregate switch
            {
                "count" => PivotAggregate.Count,
                "countDistinct" => PivotAggregate.CountDistinct,
                "sum" => PivotAggregate.Sum,
                "avg" => PivotAggregate.Avg,
                "min" => PivotAggregate.Min,
                "max" => PivotAggregate.Max,
                _ => throw new RequestException("INVALID_PARAMS", "A pivot value's aggregate is count, countDistinct, sum, avg, min or max.")
            };
            if (value.Column is not { } column)
            {
                if (aggregate != PivotAggregate.Count) throw new RequestException("INVALID_PARAMS", "Only Count can count rows without a column.");
                values[i] = new PivotValue(aggregate, -1);
                continue;
            }
            if (!Shown(column)) throw new RequestException("INVALID_PARAMS", "A pivot value's column must be a column of the result.");
            if (aggregate is PivotAggregate.Sum or PivotAggregate.Avg && !ResultPivoter.IsNumeric(set.Columns[column], set.Wires[column]))
                throw new RequestException("INVALID_PARAMS", "Sum and Average need a numeric column.");
            values[i] = new PivotValue(aggregate, column);
        }
        return new PivotSpec([.. args.Rows], args.Column ?? -1, values);
    }

    /// <summary>The most views one results.viewClose names (src/shared/ipc/wire/protocol.ts limits.views.maxClose).</summary>
    public const int MaxViewIds = 64;

    /// <summary>The droppable op.progress EVENTs of a results request (view, profile, distinct, pivot, diff), or none for a
    /// call without a request (the checks).</summary>
    private static OperationProgress? ProgressOf(RequestContext? context) => context is null ? null
        : new OperationProgress((phase, percent) => context.SendEvent(new OperationProgressEvent("op.progress", phase, percent), droppable: true));

    /// <summary>Runs an operation over whole results on the thread pool, stopped by the request's cancellation or by the
    /// release of any of <paramref name="sets"/> (<see cref="ResultSetBuffer.Released"/>), so it never holds a released
    /// result's pinned pages, and their budget, until it finishes. A release answers RESULT_RELEASED.</summary>
    internal Task<T> UntilReleased<T>(Func<CancellationToken, T> operation, CancellationToken token, params ResultSetBuffer[] sets) =>
        UntilReleased(operation, token, null, sets);

    /// <summary>As above, reporting how far it got through <paramref name="progress"/> (<see cref="OperationProgress.Current"/>
    /// on the operation's flow, so the leases it takes count their items there).</summary>
    internal async Task<T> UntilReleased<T>(Func<CancellationToken, T> operation, CancellationToken token, OperationProgress? progress, params ResultSetBuffer[] sets)
    {
        var revisions = sets.Select(set => set.Revision).ToArray();
        using var work = CancellationTokenSource.CreateLinkedTokenSource([token, .. sets.Select(set => set.Released)]);
        try
        {
            return await Task.Run(() =>
            {
                OperationProgress.Current = progress;
                return operation(work.Token);
            }, work.Token);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested && sets.FirstOrDefault(set => set.IsReleased) is { } released)
        {
            throw Unavailable(released.ResultId);
        }
        // A set switched to windowed under the operation (a misestimate), perhaps loaded back already: its pages are gone.
        catch (OperationCanceledException) when (!token.IsCancellationRequested && sets.Select((set, i) => set.IsRemote || set.Revision != revisions[i]).Any(moved => moved))
        {
            throw RemoteRefused();
        }
    }

    internal Task UntilReleased(Action<CancellationToken> operation, CancellationToken token, params ResultSetBuffer[] sets) =>
        UntilReleased(work => { operation(work); return true; }, token, sets);

    internal Task UntilReleased(Action<CancellationToken> operation, CancellationToken token, OperationProgress? progress, params ResultSetBuffer[] sets) =>
        UntilReleased(work => { operation(work); return true; }, token, progress, sets);

    private RequestException Unavailable(uint resultId) => store.WasReleased(resultId)
        ? new RequestException("RESULT_RELEASED", "These results were closed. Execute the query again to see them.")
        : new RequestException("RESULT_NOT_FOUND", "These results do not exist.");

    private ResultsCloseResult CloseResults(ResultsCloseArgs args)
    {
        if (args.ResultIds is not { Length: >= 1 and <= 1024 } || args.ResultIds.Contains(0u)) throw new RequestException("INVALID_PARAMS", "Between 1 and 1024 result IDs are required.");
        var closed = store.Release(args.ResultIds);
        visibility.Forget(args.ResultIds);
        // The fall goes out as an event before this answer, in order with the other results.memory events; the status bar
        // follows only those, so an answer overtaken by a newer event cannot show stale usage.
        if (closed > 0) ReportMemory();
        return new ResultsCloseResult(closed, store.UsedBytes);
    }

    private ResultsPinBaselineResult PinBaseline(ResultsPinBaselineArgs args, RequestContext? context = null)
    {
        if (args.ResultId == 0 || args.Generation <= 0)
            throw new RequestException("INVALID_PARAMS", "A result ID and generation are required.");
        var source = Stored(store.Find(args.ResultId) ?? throw Unavailable(args.ResultId));
        var baseline = store.PinBaseline(source, out var info, args.Label);
        void Release()
        {
            if (store.UnpinBaseline(baseline.ResultId))
            {
                visibility.Forget([baseline.ResultId]);
                lock (memoryGate) detailPending = true;
                ReportMemory();
            }
        }
        if (context is not null) context.Unsent = context.Dropped = Release;
        lock (memoryGate) detailPending = true;
        ReportMemory();
        return new ResultsPinBaselineResult(baseline.Describe(), info.Label, info.CreatedAt, info.SourceResultId, store.BaselineUsedBytes, store.BaselineBytes);
    }

    private ResultsUnpinBaselineResult UnpinBaseline(ResultsUnpinBaselineArgs args)
    {
        if (args.ResultId == 0 || args.Generation <= 0)
            throw new RequestException("INVALID_PARAMS", "A result ID and generation are required.");
        var unpinned = store.UnpinBaseline(args.ResultId);
        if (unpinned)
        {
            visibility.Forget([args.ResultId]);
            lock (memoryGate) detailPending = true;
            ReportMemory();
        }
        return new ResultsUnpinBaselineResult(unpinned, store.UsedBytes, store.BaselineUsedBytes, store.BaselineBytes);
    }

    private ResultsRenameBaselineResult RenameBaseline(ResultsRenameBaselineArgs args)
    {
        if (args.ResultId == 0 || args.Generation <= 0 || string.IsNullOrWhiteSpace(args.Label))
            throw new RequestException("INVALID_PARAMS", "A baseline ID, generation and label are required.");
        var info = store.RenameBaseline(args.ResultId, args.Label);
        lock (memoryGate) detailPending = true;
        ReportMemory();
        return new ResultsRenameBaselineResult(info.ResultId, info.Label);
    }

    /// <summary>Which results' grids are shown in any window (the whole set, replacing the last): bookkeeping only, for a
    /// memory policy over hidden results (<see cref="ResultVisibility"/>). Ids of results not stored are ignored.</summary>
    private ResultsVisibilityResult SetVisibility(ResultsVisibilityArgs args)
    {
        if (args.Visible is not { Length: <= ResultVisibility.MaxResults } ids || ids.Contains(0u) || ids.Distinct().Count() != ids.Length
            || args.Seq is not (>= 1 and <= int.MaxValue) || args.Source is not { Length: 36 } text || !Guid.TryParseExact(text, "D", out var source))
            throw new RequestException("INVALID_PARAMS", $"A source ID, a sequence number and at most {ResultVisibility.MaxResults} distinct result IDs are required.");
        var applied = visibility.Set(source, args.Seq.Value, ids, out var kept);
        // A result shown again stops packing at its next page; one hidden starts its delay.
        if (applied) packer?.Poke();
        return new ResultsVisibilityResult(kept, applied);
    }

    /// <summary>Which results are shown, for a memory policy over hidden ones and for the checks.</summary>
    internal ResultVisibility Visibility => visibility;

    /// <summary>The hidden-result packing policy, or null when the service was not asked to pack hidden results (the checks read it).</summary>
    internal ResultPacker? Packer => packer;

    /// <summary>The most a user's limit is, in GiB, as Tools › Options allows (queryResults.grid.memoryLimitGiB).</summary>
    internal const int MaxMemoryLimitGiB = 1024;

    /// <summary>Tools › Options' result memory limit, applied at once (main sends it when the setting changes and as each
    /// backend becomes ready): 0 is automatic, otherwise GiB, clamped as at launch (ResultStore.GlobalBytesFor). What it
    /// does to what is stored and storing is ResultStore.Resize's. The status bar's figure follows by a results.memory
    /// event before this answers, or at the timer's next check if the control lane refuses it.</summary>
    private ResultsMemoryLimitResult SetMemoryLimit(ResultsMemoryLimitArgs args)
    {
        if (args.LimitGiB is not { } gib || gib < 0 || gib > MaxMemoryLimitGiB) throw new RequestException("INVALID_PARAMS", "The result memory limit must be 0 to 1024 GiB.");
        var applied = store.SetLimit(gib == 0 ? null : (long)gib << 30);
        ReportMemory();
        return new ResultsMemoryLimitResult(applied, store.GlobalBytes, store.QueryBytes);
    }

    /// <summary>Stores synthetic rows (SyntheticRows shapes) through the same budgeted path as a query.</summary>
    private ResultDescriptor Synthesize(SynthesizeArgs args, CancellationToken token)
    {
        if (!SyntheticRows.Shapes.Contains(args.Shape) || args.Rows is < 1 or > 5_000_000) throw new RequestException("INVALID_PARAMS", "Shape must be W1, B1, N1, X1, L1 or M1 with 1 to 5,000,000 rows.");
        var columns = SyntheticRows.Columns(args.Shape);
        var set = store.Open(store.BeginQuery("debug:" + Guid.NewGuid()), 0, 1, 1, "rows",
            [.. columns.Select(column => new ResultColumn(column.Name, column.DataType, column.Wire == WireKind.Text ? "text" : "binary", column.Role))], [.. columns.Select(column => column.Wire)])
            ?? throw new RequestException("BACKEND_ERROR", "The result memory budget is full.");
        // Raw unless asked to pack, as the checks and benchmarks that compare raw and packed results expect.
        set.SealRaw = true;
        try
        {
            for (long row = 0; row < args.Rows; row++)
            {
                if ((row & 4095) == 0) token.ThrowIfCancellationRequested();
                set.CountRow();
                if (set.BeginRow() is not { } builder) continue;
                SyntheticRows.WriteCells(args.Shape, row, builder);
                set.TryCommitRow();
            }
            set.Complete();
            if (args.Pack)
            {
                if (store.Packing == PagePacking.Off) throw new RequestException("INVALID_PARAMS", "Page packing is off in this backend.");
                set.Pack();
            }
            return set.Describe();
        }
        catch
        {
            store.Release(set.ResultId);
            throw;
        }
    }

    /// <summary>"Changed database context to 'x'." (5701) and "Changed language setting to x." (5703): SQL Server sends
    /// them for USE, a session's login, and the toolbar's database change, and SSMS leaves them out of Messages.</summary>
    internal static bool IsContextChange(SqlError error) => error.Number is 5701 or 5703;
    /// <summary>PRINT arrives as number 0 and RAISERROR as 50000 or a user message's number (above 50000): what the script itself
    /// printed, which opens the Messages strip. Every other informational number is SQL Server's own (8153's NULL warning,
    /// STATISTICS output, DBCC, sp_rename's caution).</summary>
    private static MessageKind InformationalKind(SqlError error) => InformationalKind(error.Number);
    internal static MessageKind InformationalKind(int number) => number == 0 || number >= 50000 ? MessageKind.Print : MessageKind.Server;

    /// <summary>A global results.memory EVENT on the first sample and whenever sampled usage or the budget changes. The timer checks
    /// once a second and results.close checks before it answers. A refused event is retried at the next check. Its detail
    /// (the Memory panel's Nerd metrics) is read only when an event goes out, so it adds no work to an unchanged check. A
    /// query summary's budget counts as a report but has no detail, so the next check after one sends an event even when the
    /// figures are unchanged, and the panel's results follow the query.</summary>
    internal void ReportMemory()
    {
        lock (memoryGate)
        {
            var used = store.UsedBytes;
            var global = store.GlobalBytes;
            if (publish is null || used == reportedBytes && global == reportedGlobalBytes && !detailPending) return;
            if (!publish(new ResultsMemoryEvent(used, global, memorySeq + 1, store.MemoryDetail()))) return;
            memorySeq++;
            reportedBytes = used;
            reportedGlobalBytes = global;
            detailPending = false;
        }
    }

    /// <summary>The shared index budget, sampled while builds run and after a disconnect releases an index; also after a build or
    /// search finished, whose time the detail shows. The detail (the Memory panel's Nerd metrics) walks the held indexes, so it is
    /// read only when an event goes out, never by a search, and walked again at once after a build ends or a disconnect, else at most every few seconds. The timer's check
    /// (<paramref name="wait"/> false) skips a tick while another report is still walking, so slow walks never pile up threads.</summary>
    internal void ReportIndexMemory(bool wait = true)
    {
        if (!wait && !Monitor.TryEnter(indexMemoryGate)) return;
        if (wait) Monitor.Enter(indexMemoryGate);
        try
        {
            // The counters before the budget: a build's end or a disconnect landing between the two shows as a changed counter at
            // the next check (which then walks), never as a new counter beside a budget read before it.
            var finished = search.Finished;
            var builds = search.Builds;
            var forgets = search.Forgets;
            IndexCountersRead?.Invoke();
            var used = search.MemoryUsed;
            var limit = search.Budget.Limit;
            // The saved index's figures and live non-walked counters ride the same event: any move sends it again.
            var storeChanges = search.Store.Changes;
            var (leased, scratch, pending, sqlite) = search.LiveMemoryCounters();
            var now = IndexDetailClock();
            // A read held changes no byte (its records and texts were charged while it ran), so a last walk that still shows
            // reading is walked again once the interval has passed, though nothing else moved.
            var due = walkedIndexDetail is { Detail.ReadingBytes: > 0 } last && now - last.WalkedAt >= IndexDetailWalkMs;
            var liveSame = reportedIndexDetail is { } prev
                && prev.LeasedEvictedBytes == leased && prev.ScratchBytes == scratch
                && prev.PendingWriteBytes == pending && prev.SqliteNativeBytes == sqlite;
            var sent = used == reportedIndexBytes && finished == reportedIndexFinished && limit == reportedIndexLimit && storeChanges == reportedStoreChanges && liveSame;
            if (publish is null || sent && !due && ReferenceEquals(walkedIndexDetail?.Detail, reportedIndexDetail)) return;
            // The last walk still holds while the budget's use and LeasedEvictedBytes are unchanged and no build ended or index
            // dropped since: a search, live counter change, or refused event's retry refreshes times and live counters without
            // walking. Between walks, at most every few seconds, a budget at or above the last walk's with unchanged
            // LeasedEvictedBytes is brought up to date without walking (the parts still add up, growth showing as reading). Any
            // fall below the last walk's figure (eviction, lowered limit, released lease), any change in LeasedEvictedBytes (so
            // detached tiers never double-count against stale hot buckets), a build's end, or a disconnect walks at once.
            var (build, searched) = search.Times();
            IndexMemoryDetail detail;
            var (walkedAt, walkedUsed) = (now, used);
            if (!due && walkedIndexDetail is { } kept && kept.Builds == builds && kept.Forgets == forgets
                && kept.Detail.LeasedEvictedBytes == leased
                && (kept.Used == used || (used >= kept.WalkedUsed && now - kept.WalkedAt < IndexDetailWalkMs)))
            {
                detail = kept.Used == used
                    ? search.RefreshLiveCounters(kept.Detail, used, build, searched, leased, scratch, pending, sqlite)
                    : search.Refresh(kept.Detail, used, leased, scratch, pending, sqlite);
                (walkedAt, walkedUsed) = (kept.WalkedAt, kept.WalkedUsed);
            }
            else detail = search.MemoryDetail(used);
            var unchanged = sent && detail == reportedIndexDetail;
            walkedIndexDetail = (used, builds, forgets, detail, walkedAt, walkedUsed);
            // A walk that finds nothing new beside what was sent (a read still running, nothing new held) sends nothing; the walk's
            // time moves on. One whose event is refused stays unsent, and the next check sends it.
            if (unchanged)
            {
                walkedIndexDetail = (used, builds, forgets, reportedIndexDetail!, walkedAt, walkedUsed);
                return;
            }
            if (!publish(new IndexMemoryEvent(used, limit, indexMemorySeq + 1, detail, search.Store.Status))) return;
            reportedStoreChanges = storeChanges;
            indexMemorySeq++;
            reportedIndexBytes = used;
            reportedIndexLimit = limit;
            reportedIndexFinished = finished;
            reportedIndexDetail = detail;
        }
        finally { Monitor.Exit(indexMemoryGate); }
    }

    /// <summary>A summary's budget counts as reported, so a subsequent close reports any fall from the summary. The
    /// summary is written only after this returns, so an event published meanwhile (a close in another tab) can reach main
    /// first; both take their sequence number under this lock with the usage they carry, and the status bar ignores a
    /// figure older than the one it shows.</summary>
    internal ResultBudget SummaryBudget(long? stoppedBytes = null)
    {
        lock (memoryGate)
        {
            var used = store.UsedBytes;
            var global = store.GlobalBytes;
            reportedBytes = used;
            reportedGlobalBytes = global;
            detailPending = true;
            return new ResultBudget(used, global, store.QueryBytes, ++memorySeq, stoppedBytes);
        }
    }

    /// <summary>Reads past the rest of a result set that stores no more rows and has a long column, counting its rows.
    /// ReadAsync would skip each long value by buffering all of it, in time quadratic in its size and deaf to the token; a
    /// synchronous Read skips it in linear time, and Cancel stops it. That Read also blocks while the server is slow to
    /// send the next row (a lock, a slow plan, a remote server), so it runs on a thread of its own: on pool threads, a
    /// few such queries delayed every other request, cancels included, by seconds. The batch's StatementStop cancels it;
    /// a cancel of its own from another thread could deadlock with that one.</summary>
    /// <param name="passed">Counts the rows read past in its first element, as they pass: what it holds when the read
    /// is stopped or fails is what was read.</param>
    internal static Task SkipRowsAsync(DbDataReader reader, ResultSetBuffer? set, QueryEventSink? events, CancellationToken token, long[]? passed = null) =>
        Task.Factory.StartNew(() =>
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                if (!reader.Read()) return;
                if (passed is not null) passed[0]++;
                if (set is null) continue;
                set.CountRow();
                events?.RowsChanged();
            }
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    /// <summary>Sends an attention for a command when its token is cancelled. Cancel throws when the connection has broken, and
    /// a callback's exception would escape on the deadline's timer thread, ending the backend, or out of the loops that
    /// cancel every query of a connection.</summary>
    internal static void Attention(object? command)
    {
        try { ((SqlCommand)command!).Cancel(); }
        catch (Exception error) when (error is InvalidOperationException or SqlException or ObjectDisposedException) { }
    }

    /// <summary>query.cancel. `cancelled` says whether the query was running; a Stop for one not yet registered is kept
    /// (earlyStops) and stops it as it registers, since main sends query.cancel only for a query it started.</summary>
    private object Cancel(CancelArgs args)
    {
        RunningQuery? query;
        if (args.Detach == true)
        {
            // Leave it running ends a BigQuery query's request and leaves its job; a query not running has nothing to leave.
            query = queries.GetValueOrDefault(args.QueryId);
            if (query is null) return new { Cancelled = false };
            if (!query.Detachable) throw new RequestException("UNSUPPORTED_PROVIDER", "Only a BigQuery query's job can be left running.");
            query.Detach();
            return new { Cancelled = true };
        }
        lock (cancelGate)
        {
            if (!queries.TryGetValue(args.QueryId, out query) && Guid.TryParse(args.QueryId, out _)) RememberEarlyStop(args.QueryId, Environment.TickCount64);
        }
        // Outside the gate: cancelling runs the token's callbacks, which reach SqlClient.
        query?.Cancel();
        return new { Cancelled = query is not null };
    }

    /// <summary>Adds a running query unless its id is taken; a Stop that came first cancels it at once.</summary>
    internal bool Register(string queryId, RunningQuery running)
    {
        bool early;
        lock (cancelGate)
        {
            if (!queries.TryAdd(queryId, running)) return false;
            early = earlyStops.Remove(queryId);
        }
        if (early) running.Cancel();
        return true;
    }

    private void RememberEarlyStop(string queryId, long now)
    {
        foreach (var (id, at) in earlyStops)
            if (now - at > EarlyStopLifetime.TotalMilliseconds) earlyStops.Remove(id);
        if (earlyStops.Count >= MaxEarlyStops && !earlyStops.ContainsKey(queryId))
            earlyStops.Remove(earlyStops.MinBy(entry => entry.Value).Key);
        earlyStops[queryId] = now;
    }

    /// <summary>Test seam: the early Stops kept.</summary>
    internal int EarlyStopCount { get { lock (cancelGate) return earlyStops.Count; } }

    private static void TryCancel(CancellationTokenSource source)
    {
        try { source.Cancel(); } catch (ObjectDisposedException) { /* Query completed concurrently. */ }
    }

    /// <summary>query.session.state: the open transaction (@@TRANCOUNT) of an idle session about to end, read on demand as
    /// SSMS reads it when a query window closes or disconnects. It never waits: a session running a script answers
    /// SESSION_BUSY, an unknown one SESSION_CLOSED, and one found lost is closed and answers SESSION_LOST (SQL Server rolled
    /// back its transaction). Under SET SHOWPLAN_*, NOEXEC, PARSEONLY or FMTONLY ON the SELECT returns no count, and the
    /// options stay as they are, since the user may still keep the session: the answer is then unchecked, and a commit
    /// turns them off first (CommitAsync).</summary>
    private async Task<SessionState> SessionStateAsync(SessionStateArgs args, CancellationToken token)
    {
        if (!Guid.TryParse(args.SessionId, out _)) throw new RequestException("INVALID_PARAMS", "A valid session ID is required.");
        // A BigQuery tab's transaction is tracked, not read: nothing is sent to BigQuery.
        if (bigQuery.OwnsSession(args.SessionId)) return bigQuery.State(args.SessionId, args.InspectXactState);
        if (!sessions.TryGetValue(args.SessionId, out var session)) throw new RequestException("SESSION_CLOSED", "This query has no open SQL session.");
        if (!session.TryEnter()) throw new RequestException("SESSION_BUSY", "A query is running in this tab.");
        try
        {
            var connection = session.Connection;
            if (connection.State != System.Data.ConnectionState.Open)
            {
                if (!session.HasOpened) throw new RequestException("SESSION_CLOSED", "This query has no open SQL session.");
                throw Lost(args.SessionId, session, LostMessage(session, committing: false, commit: false));
            }
            try
            {
                if (args.InspectXactState)
                {
                    var tuple = await ProbeXactTupleAsync(connection, TxnObserverSql.XactProbeSql, token);
                    return tuple is { } t
                        ? new SessionState(t.TranCount, true, XactState: XactStateName(t.XactCode))
                        : new SessionState(0, false, XactState: TxnObserverSql.XactUnknown);
                }
                var open = await CountAsync(connection, TransactionCountSql, token);
                return new SessionState(open ?? 0, open is not null);
            }
            catch (Exception error) when (error is SqlException or InvalidOperationException && !token.IsCancellationRequested && IsSessionLost(error, connection.State))
            {
                throw Lost(args.SessionId, session, LostMessage(session, committing: false, commit: false));
            }
        }
        finally { session.Exit(); }
    }

    /// <summary>Forgets a session found lost and closes it; the answer is SESSION_LOST with <paramref name="message"/>.</summary>
    private RequestException Lost(string sessionId, QuerySession session, string message)
    {
        ((ICollection<KeyValuePair<string, QuerySession>>)sessions).Remove(new(sessionId, session));
        session.Close();
        return new RequestException("SESSION_LOST", message);
    }

    // Managed SNI can report a fatal transport error before its asynchronous close updates Connection.State.
    // Severity 20 and above ends the session even while the connection still appears open.
    internal static bool IsSessionLost(Exception error, System.Data.ConnectionState state) =>
        state != System.Data.ConnectionState.Open || error is SqlException sql && sql.Errors.Cast<SqlError>().Any(item => item.Class >= 20);

    internal const string LostRolledBack = "The SQL session was lost, so SQL Server rolled back its transaction.";
    internal const string LostNothingCommitted = LostRolledBack + " Nothing was committed.";
    internal const string LostWhileCommitting = "The SQL session was lost while committing, so it is not known whether its transaction was committed. Check the data before running the work again.";
    internal const string LostAfterUnfinishedCommit = "The SQL session was lost after a commit that did not finish (it was canceled or timed out), so it is not known whether that commit took effect. Check the data before running the work again.";

    /// <summary>What a lost session's answer says became of its transaction: SQL Server rolled back what was open, unless a
    /// commit was running (<paramref name="committing"/>) or one sent earlier never answered (<see cref="QuerySession.CommitInDoubt"/>).
    /// <paramref name="commit"/> is a close with commit, which also says that nothing was committed.</summary>
    internal static string LostMessage(QuerySession session, bool committing, bool commit) =>
        committing ? LostWhileCommitting : session.CommitInDoubt ? LostAfterUnfinishedCommit : commit ? LostNothingCommitted : LostRolledBack;

    /// <summary>@@TRANCOUNT after the batch, or null when the batch compiled without executing. The token alone carries the
    /// deadline (see ExecuteAsync).</summary>
    private async Task<int?> CountAsync(SqlConnection connection, string sql, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (SessionFault?.Invoke(sql) is { } fault) throw fault;
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 0;
        using var stop = token.Register(Attention, command);
        try
        {
            await using var reader = await command.ExecuteReaderAsync(CancellationToken.None);
            return await reader.ReadAsync(CancellationToken.None) && reader.FieldCount == 1 && reader.GetFieldType(0) == typeof(int) ? reader.GetInt32(0) : null;
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new OperationCanceledException(token);
        }
    }

    private async Task<object> CloseSessionAsync(SessionArgs args, CancellationToken token)
    {
        if (!Guid.TryParse(args.SessionId, out _)) throw new RequestException("INVALID_PARAMS", "A valid session ID is required.");
        if (args.Transaction is not (null or "commit" or "rollback")) throw new RequestException("INVALID_PARAMS", "A transaction ends by commit or rollback.");
        var keepJob = args.KeepJob == true;
        var cancelJob = args.CancelJob == true;
        // A tab holding a job gets a job answer only: it is asked in the first box, never about its transaction.
        if (keepJob && cancelJob || (keepJob || cancelJob) && args.Transaction is not null)
            throw new RequestException("INVALID_PARAMS", "A job is left running or canceled, and its transaction is not asked about.");
        // A re-attach outside the tab's session is in no session the close below sees: it stops following its job (which
        // belongs to another session, or to none), and only Cancel the job cancels it.
        foreach (var query in queries.Values.Where(query => query.SessionId == args.SessionId && query.ReadsOutside))
        {
            if (cancelJob) query.Cancel();
            else query.Detach();
        }
        if (bigQuery.OwnsSession(args.SessionId))
        {
            // Cancel the job stops the tab's running job, then waits for it before ending the session; a plain close and
            // Leave it running leave a session holding a job.
            return await bigQuery.CloseAsync(args.SessionId, args.Transaction, args.AbortOnRefusedCommit ?? true, token, keepJob, cancelJob);
        }
        if ((keepJob || cancelJob) && sessions.ContainsKey(args.SessionId))
            throw new RequestException("UNSUPPORTED_PROVIDER", "Leaving a job running and canceling a job apply only to BigQuery queries.");
        // A rollback is the close itself: SQL Server rolls back what a closed session left open, on its own time. An explicit
        // ROLLBACK would hold this request until the rollback finished, since an attention waits for it too.
        if (args.Transaction == "commit" && sessions.TryGetValue(args.SessionId, out var open)) await CommitAsync(args.SessionId, open, token);
        return await CloseSessionAsync(args.SessionId, token);
    }

    /// <summary>Commits the session's transaction before it closes. A commit that fails (an uncommittable error, a script
    /// still running, SET options that keep it from executing even after they are turned off) throws and leaves the session
    /// open, so its tab stays open with its transaction for the user to decide again. A session found lost before the
    /// commit was sent had its transaction rolled back by SQL Server; for one lost while the commit ran, the outcome is
    /// unknown, and the error says so. Either way the lost session is closed. A commit the deadline or a cancel interrupts
    /// is answered by the request's TIMEOUT or CANCELLED, and the session stays open; its outcome is unknown too, so the
    /// session remembers it (<see cref="QuerySession.CommitInDoubt"/>) for whatever finds it lost later.</summary>
    private async Task CommitAsync(string sessionId, QuerySession session, CancellationToken token)
    {
        if (!session.TryEnter()) throw new RequestException("SESSION_BUSY", "A query is running in this tab. Cancel it before committing its transaction.");
        var committing = false;
        var tracker = TrackerFor(session);
        tracker.AdvanceSequence();
        try
        {
            var connection = session.Connection;
            RequestException Lost() => this.Lost(sessionId, session, LostMessage(session, committing, commit: true));
            if (connection.State != System.Data.ConnectionState.Open)
            {
                if (!session.HasOpened) return;
                throw Lost();
            }
            // The token alone carries the deadline (see ExecuteAsync).
            async Task Run(string sql)
            {
                token.ThrowIfCancellationRequested();
                if (SessionFault?.Invoke(sql) is { } fault) throw fault;
                await using var command = connection.CreateCommand();
                command.CommandText = sql;
                command.CommandTimeout = 0;
                using var stop = token.Register(Attention, command);
                try
                {
                    await command.ExecuteNonQueryAsync(CancellationToken.None);
                    token.ThrowIfCancellationRequested();
                }
                catch (SqlException) when (token.IsCancellationRequested)
                {
                    throw new OperationCanceledException(token);
                }
            }
            Task<int?> Count(string sql) => CountAsync(connection, sql, token);
            try
            {
                var open = await Count(TransactionCountSql);
                if (open is null)
                {
                    // The session is about to close, so the options it would lose anyway are turned off now.
                    foreach (var sql in ExecuteAgainSql) await Run(sql);
                    open = await Count(TransactionCountSql);
                }
                if (open is null) throw new RequestException("SQL_ERROR", "The transaction was not committed, and the query stays open. The session's SET options keep a COMMIT from executing.");
                if (open == 0) { tracker.ForceClear(); return; }
                committing = true;
                var remaining = await Count(CommitSql);
                committing = false;
                if (remaining is not 0) throw new RequestException("SQL_ERROR", "The transaction was not committed, and the query stays open. @@TRANCOUNT is " + (remaining?.ToString(CultureInfo.InvariantCulture) ?? "unknown") + " after COMMIT.");
                tracker.ForceClear();
            }
            catch (Exception error) when (error is SqlException or InvalidOperationException && !token.IsCancellationRequested)
            {
                if (IsSessionLost(error, connection.State)) throw Lost();
                if (error is not SqlException failed) throw;
                // SQL Server answered the commit with an error, so it is known not to have committed.
                committing = false;
                var details = string.Join(Environment.NewLine, failed.Errors.Cast<SqlError>().Where(item => item.Class > 10)
                    .Select(item => "Msg " + item.Number + ", Level " + item.Class + ", State " + item.State + "\n" + item.Message));
                throw new RequestException("SQL_ERROR", "The transaction was not committed, and the query stays open. " + (details.Length == 0 ? failed.Message : details));
            }
        }
        finally
        {
            // The commit ended without an answer (the deadline or a cancel, or a failure outside SQL Server's errors) while the
            // session stays open: a loss found later cannot say that nothing was committed.
            if (committing) session.CommitInDoubt = true;
            session.Exit();
        }
    }

    private async Task<SessionCloseResult> CloseSessionAsync(string sessionId, CancellationToken token)
    {
        var runs = queries.Values.Where(query => query.SessionId == sessionId).ToArray();
        foreach (var query in runs) query.Cancel();
        // Pair with Session's cancellation check so a run still opening cannot escape this close.
        QuerySession? session;
        lock (sessionGate) sessions.TryRemove(sessionId, out session);
        if (session is not null) TrackerFor(session).ForceClear();
        session?.Close();
        // Close on an active session only marks it for disposal by Exit. Wait for that handoff, never
        // for SQL Server to finish undoing a large transaction. A multi-server run owns its own connections.
        var sql = runs.Where(run => run.RunsSqlBatches).ToArray();
        if (sql.Length > 0)
        {
            try { await Task.WhenAll(sql.Select(run => run.Ended.Task)).WaitAsync(TimeSpan.FromSeconds(8), token); }
            catch (TimeoutException) { throw new RequestException("CANCEL_UNCONFIRMED", SqlBatchStop.Unconfirmed); }
            if (sql.Any(run => run.CancelUnconfirmed)) throw new RequestException("CANCEL_UNCONFIRMED", SqlBatchStop.Unconfirmed);
        }
        // The session's results stay until the renderer closes them (results.close) or its next query replaces them.
        return new SessionCloseResult(session is not null);
    }

    private async Task OpenSessionAsync(QuerySession session, CancellationToken token)
    {
        var connection = session.Connection;
        if (connection.State != System.Data.ConnectionState.Open)
        {
            if (session.HasOpened) throw new RequestException("SESSION_LOST", "The SQL session was lost. This script was not executed. Execute again to open a new session; previous SET options, temporary objects, and open transactions are gone.");
            // A Kerberos or Entra failure answers the request (AUTH_KERBEROS, AUTH_ENTRA), as SESSION_LOST does: no batch was sent.
            await Open(connection, token);
            try
            {
                await using var prologue = connection.CreateCommand();
                prologue.CommandText = Prologue + " " + LoginSql;
                prologue.CommandTimeout = 0;
                await using var reader = await prologue.ExecuteReaderAsync(token);
                if (await reader.ReadAsync(token))
                {
                    session.Login = reader.FieldCount >= 1 && !reader.IsDBNull(0) ? reader.GetString(0) : null;
                    session.ServerConnectionId = reader.FieldCount >= 2 && !reader.IsDBNull(1) ? reader.GetGuid(1) : null;
                }
                // The SPID comes with the login acknowledgement: no round trip, and it never changes, since idle
                // connection recovery is off for query sessions.
                session.Spid = connection.ServerProcessId;
            }
            catch
            {
                // A session without SSMS's settings must not run a script later; closing it makes the next execution open
                // a new one.
                connection.Close();
                throw;
            }
            session.HasOpened = true;
        }
    }

    private QuerySession Session(QueryArgs args, CancellationToken token)
    {
        lock (sessionGate)
        {
            if (queries.Values.Count(query => query.SessionId == args.SessionId) > 1)
                throw new RequestException("SESSION_BUSY", "A query is already running in this tab.");
            if (!connections.ContainsKey(args.ConnectionId)) throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
            if (sessions.TryGetValue(args.SessionId, out var existing))
            {
                if (existing.ConnectionId != args.ConnectionId) throw new RequestException("SESSION_TARGET", "Close this query session before selecting another server.");
                return existing;
            }
            token.ThrowIfCancellationRequested();
            if (sessions.Count + activeEphemeralSqlConnections >= SessionLimit)
                throw new RequestException("SESSION_LIMIT", "This query was not executed: " + SessionLimit.ToString("N0", CultureInfo.InvariantCulture) + " query tabs already hold SQL sessions, the most Varia SQL Manager keeps open. "
                    + "Close query tabs you no longer need, or disconnect idle ones (Query > Connection > Disconnect), then execute again.");
            var session = new QuerySession(args.ConnectionId, CreateConnection(args.ConnectionId, args.Database, stateful: true));
            sessions[args.SessionId] = session;
            return session;
        }
    }

    /// <summary>A stop never cancels a BigQuery job: each running BigQuery request leaves its job before shutdown cancels it.</summary>
    public void BeginShutdown()
    {
        // First: a restarted backend waits for the saved index's lock, which this lets go of within 1 s (D18).
        search.Store.BeginShutdown();
        foreach (var query in queries.Values) if (query.Detachable || query.AbandonBigQueryOnShutdown) query.Abandon();
    }
    public void CancelAll()
    {
        foreach (var query in queries.Values) query.Cancel();
        scripting.CancelAll();
        actions.CancelAll();
        ssis.CancelAll();
        ssisActions.CancelAll();
        ssisStudio.CancelAll();
        live.CancelAll();
    }
    /// <summary>Waits, side by side, for a Create Catalog past its restore and for long object actions (a restore) with their cleanup,
    /// each within its own bound, which main's drainMs for the pending request covers.</summary>
    public void DrainCommitted()
    {
        var restores = Task.Run(actions.DrainLong);
        ssisActions.DrainCommitted();
        restores.Wait();
    }
    public void Dispose()
    {
        // First, so packing stops before the results it packs are released.
        packer?.Dispose();
        memoryTimer?.Dispose();
        IndexChanges.Dispose();
        language.Dispose();
        explorer.Dispose();
        search.Dispose();
        scripting.Dispose();
        actions.Dispose();
        queryStore.Dispose();
        ssis.Dispose();
        ssisActions.Dispose();
        ssisStudio.Dispose();
        // Disposal is a stop too, so it never cancels a BigQuery job, also without the host's BeginShutdown first: a request
        // cancelled while still holding its job would send a jobs.cancel that races the client's disposal below.
        BeginShutdown();
        CancelAll();
        bigQuery.Dispose();
        foreach (var session in sessions.Values) session.Close();
        sessions.Clear();
        pools.Clear();
        entraPools.Clear();
        profiles.Clear();
        serverScopeInMaster.Clear();
        homes.Clear();
        lock (bindingGate) { connections.Clear(); bindingRevisions.Clear(); }
        store.ReleaseAll();
        visibility.Clear();
        SqlConnection.ClearAllPools();
    }
}
