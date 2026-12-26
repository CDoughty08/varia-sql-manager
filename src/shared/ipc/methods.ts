// How main sends each backend method over protocol v2 (docs/ipc.md). Erasable TypeScript with type-only imports, so
// the fake backend (tests/fixtures/backend.mjs) can load it through Node's type stripping; value imports name their .ts file.
// A new unary method needs one entry here, usually `metadata`; the C# lane table is SqlService.LaneOf.
import type { BackendMethod, BackendMethods } from '../contracts'
import { actionDrainMs } from '../actions/catalog.ts'
import { bothProviders, providersOf, type ProviderId } from '../providers.ts'
import { isLiveSource, liveSources } from '../live/catalog.ts'

export type MethodKind = 'unary' | 'stream'
/** Backend scheduling: control runs at once, metadata waits for one of 8 slots, query takes the session path, results
 *  one of 16 read slots, and explorer runs at once under Object Explorer's own gates (4 per connection, 8 in all; static
 *  folders need none), and actions runs object action DDL at once under the action service's own gates (1 per connection,
 *  2 in all), so a DROP waiting on a lock never holds a metadata slot; Kill Process runs there under gates of its own, so
 *  it never queues behind such a DROP. ssis runs SSIS Catalog reads and writes at once under the SSIS services' own gates
 *  (reads 2 per connection, 4 in all; writes 1 and 2), so a request waiting on SSISDB never holds a metadata slot either.
 *  Main reserves 32 extra pending requests for the control lane. A Microsoft Entra MFA connect or Load databases holds its
 *  metadata slot while the user signs in in the web browser, for up to 3 minutes; those sign-ins run one at a time. A live
 *  subscription (lane live) takes no slot: its own task samples on its own schedule, one tick at a time. Its statements,
 *  and those of a unary method on lane live, run under the live gates (2 per connection, 8 in all, each waited for at most
 *  the statement's budget, then BUSY). lookup runs editor lookups, completion and hover without holding metadata slots,
 *  under the search service's own waiter caps (at most 1 distinct cold load waited on per connection, 8 waiters in all).
 *  ssisStudio runs SSIS Studio workspace, XML model, and secret-slot operations isolated from metadata and SSISDB catalog lanes. */
export type MethodLane = 'control' | 'metadata' | 'query' | 'results' | 'explorer' | 'actions' | 'live' | 'ssis' | 'ssisStudio' | 'lookup'

export interface MethodPolicy<M extends BackendMethod = BackendMethod> {
  readonly kind: MethodKind
  readonly lane: MethodLane
  /** The REQUEST header deadline in ms (0 = none). The backend answers TIMEOUT when it passes. */
  readonly deadlineMs: number | ((params: BackendMethods[M]['params']) => number)
  /** Main's own backstop when the header carries no deadline; otherwise the backstop is the deadline plus 5 s. */
  readonly backstopMs?: (params: BackendMethods[M]['params']) => number
  /** The request carries a password: its frame is zeroed once written. */
  readonly sensitive?: boolean
  /** The response carries sensitive data (e.g. decrypted package XML): its wire frame is zeroed after writing/decoding. */
  readonly sensitiveResponse?: boolean
  /** While such a request is pending, how long a generation main closes may run after its stdin ends before main kills it, in ms
   *  (at least the usual stop grace): the backend first finishes work that must not end half done. */
  readonly drainMs?: (params: BackendMethods[M]['params']) => number
  /** Its EVENT frames are charged against its credit, and only one may be unacknowledged (docs/ipc.md, Live
   *  subscriptions). Only live.subscribe sets it; such a request has no DATA frames. */
  readonly creditedEvents?: boolean
  /** The engines it serves; absent, SQL Server only (`defaultProviders`), so a new method is SQL Server's until it says
   *  otherwise. Main refuses a request whose connection is another provider's with UNSUPPORTED_PROVIDER before sending it
   *  (`requestProvider`), and SqlService.DispatchAsync checks again (`Providers.BothMethods` mirrors this). Methods that name a
   *  query, session or result rather than a connection are declared for both and checked only in C#. */
  readonly providers?: readonly ProviderId[]
}

const metadata = { kind: 'unary', lane: 'metadata', deadlineMs: 45_000 } as const
const control = { kind: 'unary', lane: 'control', deadlineMs: 10_000 } as const
const both = { providers: bothProviders } as const
const backstopGraceMs = 5000
/** How long an Entra MFA connect or Load databases may wait for the browser sign-in (the backend's own limit). */
export const entraSignInMs = 180_000
const signIn = (params: { authentication: string }) => params.authentication === 'entraMfa' ? entraSignInMs : 0
/** A closing generation's grace while Create Catalog runs: the backend's own wait for one past its restore (the SSIS catalogue's
 *  createDrainMs, 120 s) plus room for the rest of its shutdown. */
export const createCatalogDrainMs = 130_000
/** One server file picker listing: the backend's own 10 s budget (actionLimits.browseMs) plus room for its answer. */
export const serverFilesDeadlineMs = 15_000
/** A Restore Database describe: the backend's own 120 s budget for reading backup media (restoreLimits.mediaReadMs) plus room for its answer (critic A2). */
export const restoreDescribeDeadlineMs = 130_000
/** Maximum Node.js setTimeout delay (2^31 - 1 ms, ~24.85 days); clamping avoids 32-bit timer overflow to 1 ms. */
const maxTimerMs = 2_147_483_647
/** Mode-aware backstop margin: transaction runs pre-flight (<=30 s), prepare (30 s), and commit (30 s) sequentially
 *  around Phase 1, plus 30 s guard; non-transaction runs pre-flight (<=30 s) plus 30 s guard. */
const multiQueryMarginSeconds = (params: BackendMethods['query.executeMulti']['params']): number =>
  params.mode === 'transaction' ? 120 : 60
/** Multi-server execution waves for main's backstop: transaction runs all targets in parallel (1 wave), sequential runs
 *  1 target per wave, and parallel Fire-and-Forget / Cross-Engine run up to 8 targets per wave. */
const multiQueryWaves = (params: BackendMethods['query.executeMulti']['params']): number => {
  const count = Array.isArray(params.targets) ? params.targets.length : 0
  if (count <= 1 || params.mode === 'transaction') return 1
  if (params.sequential) return count
  return Math.ceil(count / 8)
}

export const methodPolicies: { readonly [M in BackendMethod]: MethodPolicy<M> } = {
  'language.status': control,
  'language.complete': { kind: 'unary', lane: 'lookup', deadlineMs: 30_000 },
  'language.hover': { kind: 'unary', lane: 'lookup', deadlineMs: 30_000 },
  'language.diagnostics': { kind: 'unary', lane: 'metadata', deadlineMs: 30_000 },
  'language.queryHints': { kind: 'unary', lane: 'metadata', deadlineMs: 5_000, ...both },
  'language.describeOutput': { kind: 'unary', lane: 'metadata', deadlineMs: 15_000, sensitive: true },
  // Refresh cancels obsolete language work before rebuilding metadata, so it must reach an occupied metadata lane.
  'language.refresh': { kind: 'unary', lane: 'control', deadlineMs: 30_000 },
  'language.close': control,
  'language.definition': { kind: 'unary', lane: 'metadata', deadlineMs: 15_000 },
  'plans.parse': { kind: 'unary', lane: 'metadata', deadlineMs: 15_000 },
  // EstimatedPlanCapture: 30 s acquisition + 2 s isolated-session cleanup, inside this fixed deadline.
  'plans.estimate': { kind: 'unary', lane: 'query', deadlineMs: 35_000 },
  'system.health': { ...control, ...both },
  // The connect timeout plus 30 s, and 0 waits as long as the provider does; Entra MFA adds the browser sign-in's 3 minutes.
  // Stop (varia:connections-cancel) ends either at any time.
  'connections.connect': { kind: 'unary', lane: 'metadata', deadlineMs: params => params.nonInteractive ? 15_000 : params.provider === 'bigquery' ? 45_000 : params.advanced?.connectTimeout === 0 ? 0 : ((params.advanced?.connectTimeout ?? 15) + 30) * 1000 + signIn(params), sensitive: true, ...both },
  // BigQuery: the project's datasets (the dialog's Default dataset), signed in with main's credential like connect.
  'connections.databases': { kind: 'unary', lane: 'metadata', deadlineMs: params => params.nonInteractive ? 15_000 : 45_000 + signIn(params), sensitive: true, ...both },
  // SQL Server Authentication only (error 18487 expired / 18488 must change): bounded even when ConnectTimeout is 0.
  'connections.changePassword': { kind: 'unary', lane: 'metadata', deadlineMs: params => ((params.options.advanced?.connectTimeout || 15) + 30) * 1000, sensitive: true },
  'connections.discover': metadata,
  'connections.preview': { ...control, lane: 'metadata', sensitive: true },
  'connections.disconnect': { ...control, ...both, deadlineMs: 30_000 },
  // BigQuery before connecting (the dialog's account line and project picker): main injects the credential material.
  'bigquery.account': { ...control, deadlineMs: 30_000, sensitive: true, providers: ['bigquery'] },
  'bigquery.projects': { ...control, deadlineMs: 30_000, sensitive: true, providers: ['bigquery'] },
  // Connected handle project listing (projects.list, free) for Object Explorer's Star a Project… picker.
  'bigquery.connectionProjects': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  // A reused BigQuery connect's other default dataset: datasets.get (free) for an Automatic connection's location.
  'bigquery.setDefaultDataset': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  // Before every backend stop main makes: idle sessions' ABORT_SESSION jobs in parallel, bounded so a stop never waits long.
  'bigquery.endIdleSessions': { ...control, deadlineMs: 10_000, providers: ['bigquery'] },
  // A saved profile's jobs without a handle: sign in, then cancel, wait for DONE and end each job's session in parallel.
  'bigquery.cancelJobs': { ...control, deadlineMs: 60_000, sensitive: true, providers: ['bigquery'] },
  // The free estimate and dry-run diagnostics on a connected handle (docs/bigquery.md, Cost).
  // Metadata, as language.diagnostics: automatic edit-time requests must not take the pending slots kept for Cancel and closes.
  'bigquery.dryRun': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  // A table-like object's Properties facts: one tables.get, free (docs/bigquery.md, Properties).
  'bigquery.properties': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  // Job History (docs/bigquery.md, Job History): one job's details and a script's children (jobs.get and jobs.list, free), and
  // jobs.cancel, which BigQuery answers at once, so it fits the control lane.
  'bigquery.jobs.get': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  'bigquery.jobs.cancel': { ...control, deadlineMs: 30_000, providers: ['bigquery'] },
  // On-demand query plan stages, slot timeline, and script child jobs (jobs.get with fields mask, free).
  'bigquery.jobs.plan': { ...metadata, deadlineMs: 30_000, providers: ['bigquery'] },
  // Free BigQuery copy job from an unexpired query destination table to a user-chosen destination table.
  'bigquery.copyToTable': { ...metadata, deadlineMs: 120_000, providers: ['bigquery'] },
  // Opt-in push-down column profiling (free dryRun estimate or billed execution) on a windowed BigQuery result.
  // Runs on the query lane so billed runs never consume metadata slots or get cut off by a 120 s metadata deadline;
  // dryRun keeps a 30 s deadline, while billed runs honor timeoutSeconds and cancel via varia:bigquery-profile-cancel.
  'bigquery.windowedProfile': {
    kind: 'unary',
    lane: 'query',
    deadlineMs: params => params.dryRun ? 30_000 : 0,
    backstopMs: params => params.dryRun ? 35_000 : !params.timeoutSeconds ? 0 : Math.min((params.timeoutSeconds + 30) * 1000, maxTimerMs),
    providers: ['bigquery']
  },
  // Reset in the query bar: up to two SET jobs and a read of the defaults in the tab's session (docs/bigquery.md, Session defaults).
  'bigquery.resetSessionDefaults': { ...metadata, deadlineMs: 60_000, providers: ['bigquery'] },
  // The bulk index path's estimate: datasets.list per project and a dry run of each location's queries, all free (docs/object-search.md).
  'bigquery.indexEstimate': { ...metadata, deadlineMs: 120_000, providers: ['bigquery'] },
  // GSSAPI reads the credential cache without contacting the KDC; one lookup at a time (SqlService.IdentityAsync).
  'connections.identity': { ...control, lane: 'metadata' },
  // A BigQuery handle lists its billing project's datasets (a query tab's Dataset box).
  'databases.list': { ...metadata, ...both },
  'tables.columns': metadata,
  // The script's own timeout ends it inside the backend (status timedOut); main only guards against a lost answer.
  'query.execute': { kind: 'unary', lane: 'query', deadlineMs: 0, backstopMs: params => params.timeoutSeconds === 0 ? 0 : (params.timeoutSeconds + 30) * 1000, ...both },
  // Multi-server and cross-engine execution: per-target timers scale by wave count plus mode-aware margin for pre-flight and barrier prepare/commit/rollback.
  'query.executeMulti': {
    kind: 'unary',
    lane: 'query',
    deadlineMs: 0,
    backstopMs: params => params.timeoutSeconds === 0 ? 0 : Math.min((multiQueryWaves(params) * params.timeoutSeconds + multiQueryMarginSeconds(params)) * 1000, maxTimerMs),
    ...both
  },
  // ParseCapture: SQL Server SET PARSEONLY ON on an isolated connection; 30 s parse budget inside this 35 s deadline.
  'query.parse': { kind: 'unary', lane: 'query', deadlineMs: 35_000 },
  'query.cancel': { ...control, ...both },
  // A re-attached BigQuery job runs like a query, as long as BigQuery takes; Stop is query.cancel.
  'query.attach': { kind: 'unary', lane: 'query', deadlineMs: 0, backstopMs: () => 0, providers: ['bigquery'] },
  // Load into memory runs like a query, as long as BigQuery takes; Stop is query.cancel.
  'results.remoteQuery': { kind: 'unary', lane: 'query', deadlineMs: 0, backstopMs: () => 0, providers: ['bigquery'] },
  // A commit first waits for SQL Server's log flush; a rollback is bounded inside the backend (closing the session rolls back too).
  // A commit covers a queued COMMIT and the session's end inside the backend's budgets; every other close
  // allows one BigQuery ABORT_SESSION job and its poll. The deadline cannot see the provider.
  'query.session.close': { ...control, ...both, deadlineMs: params => params.transaction === 'commit' ? 60_000 : 30_000 },
  // One SELECT @@TRANCOUNT in an idle session (a busy one answers at once); a prompt waits on it, so it is short.
  'query.session.state': { ...control, ...both, deadlineMs: 5000 },
  // Explicit transaction commit / commitAll / rollback on an idle tab session; rollbacks ignore attention so allow 60 s.
  'query.transactionAction': { ...control, ...both, deadlineMs: 60_000 },
  // Bookkeeping only (ResultVisibility): answered at once, so it never queues behind reads.
  'results.visibility': { ...control, ...both },
  // Pages arrive as DATA frames within the stream's credit; the RESPONSE ends the stream.
  'results.read': { kind: 'stream', lane: 'results', deadlineMs: 60_000, ...both },
  'results.close': { ...control, ...both },
  // Pinned baselines: shallow page-reference clone, unpin, and rename under bounded BaselineBudget.
  'results.pinBaseline': { ...control, ...both },
  'results.unpinBaseline': { ...control, ...both },
  'results.renameBaseline': { ...control, ...both },
  // Tools › Options' result memory limit, from main: it changes two figures in memory, at once.
  'results.setMemoryLimit': { ...control, ...both },
  // Tools › Options › Environment › Network, from main: routes held in memory, applied at once.
  'network.configure': { ...control, ...both, sensitive: true },
  // Reads the lengths recorded beside stored pages: memory only, at most 16,384 numbers.
  'results.rowBytes': { ...control, ...both },
  // Sorts a result's stored rows in memory off the frame loop (5 million rows take seconds); Stop cancels it.
  'results.view': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  'results.viewClose': { ...control, ...both },
  // Hashes every row of a stored result off the frame loop (seconds for millions of rows when no key is unique).
  'results.identify': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Reads at most 16,384 stored identities.
  'results.rowIds': { ...control, ...both },
  // Scans a result's identities in memory: milliseconds per million rows.
  'results.findRows': { kind: 'unary', lane: 'results', deadlineMs: 60_000, ...both },
  // Aligns two stored results and writes their unified diff off the frame loop (seconds for millions of rows).
  'results.diff': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Searches a result's stored rows in memory off the frame loop, as results.view sorts them; a newer search cancels it.
  'results.search': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Profiles stored rows in memory off the frame loop, two passes over the pages; Stop and a newer profile cancel it.
  'results.profile': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Live selection summary over multi-range parts of stored rows (500 ms backend budget; a newer selection cancels it).
  'results.selectionStats': { kind: 'unary', lane: 'results', deadlineMs: 5_000, ...both },
  // Groups and aggregates stored rows in memory off the frame loop, then stores the pivot as a result; Stop cancels it.
  'results.pivot': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Combines 2 to 32 complete rows results of the same query into one stored result (`kind: 'combined'`).
  'results.combine': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // Groups a column's stored values in memory off the frame loop, as a filter compares them; a newer request cancels it.
  'results.distinct': { kind: 'unary', lane: 'results', deadlineMs: 120_000, ...both },
  // A window of a kept snapshot; a new search scans its values once, in memory, off the frame loop.
  'results.distinctRead': { kind: 'unary', lane: 'results', deadlineMs: 30_000, ...both },
  // Ticks in a kept snapshot; ticking a search's values scans them once, as a read does.
  'results.distinctTick': { kind: 'unary', lane: 'results', deadlineMs: 30_000, ...both },
  'results.distinctClose': { ...control, ...both },
  // Reads a comparison's change index and one row's tone; finding a partner under a view is one pass over its order.
  'results.diffSeek': { kind: 'unary', lane: 'results', deadlineMs: 10_000, ...both },
  // The backend answers its own 40 s budget as a TIMEOUT value; main cancels it from the renderer (varia:explorer-cancel).
  'explorer.children': { kind: 'unary', lane: 'explorer', deadlineMs: 45_000, ...both },
  // A build reads every database (each within its own 120 s budget) and only Stop (varia:explorer-cancel), a newer build or a
  // disconnect ends it; a search answers its own 5 s budget as a partial value.
  'explorer.index': { kind: 'unary', lane: 'explorer', deadlineMs: 0, ...both },
  // Reads the index's counters only: what a stopped build kept, since its CANCELLED answer carries no status.
  'explorer.indexStatus': { kind: 'unary', lane: 'explorer', deadlineMs: 5_000, ...both },
  'explorer.search': { kind: 'unary', lane: 'explorer', deadlineMs: 15_000, ...both },
  // Continues a live cold scan by searchId (15 s per-method deadline; returns empty batch rather than failing when slot-queued).
  'explorer.search.more': { kind: 'unary', lane: 'explorer', deadlineMs: 15_000, ...both },
  // Cancels a live cold scan's token and releases it immediately on the control lane.
  'explorer.search.close': { ...control, ...both },
  // The backend answers its own 15 s budget (peekLimits.budgetMs) as a TIMEOUT value, inside this deadline.
  'explorer.peek': { kind: 'unary', lane: 'explorer', deadlineMs: 30_000 },
  'explorer.peekDependencies': { kind: 'unary', lane: 'explorer', deadlineMs: 30_000 },
  'explorer.peekDefinition': { kind: 'unary', lane: 'explorer', deadlineMs: 30_000 },
  'explorer.dependencies': { kind: 'unary', lane: 'explorer', deadlineMs: 30_000 },
  // Copy streams its text as DATA within credit; an export writes the file the user chose and only CANCEL ends it.
  'results.copy': { kind: 'stream', lane: 'results', deadlineMs: 120_000, ...both },
  'results.export': { kind: 'unary', lane: 'results', deadlineMs: 0, ...both },
  // The backend answers its own 55 s budget as a TIMEOUT value, inside this deadline; main cancels it from the renderer (varia:scripting-cancel).
  'scripting.script': { kind: 'unary', lane: 'metadata', deadlineMs: 60_000, ...both },
  // Object actions: describe and script answer their own 40 s and 25 s budgets as TIMEOUT values. DDL waits for locks as
  // SSMS does, without a deadline; Stop (varia:actions-cancel) always ends it. Database Properties uses the same three
  // methods (describe 'databaseProperties', action 'properties'), so its reads and DDL keep these deadlines and lanes. The
  // server file picker's listing (describe 'serverFiles') answers its own 10 s budget the same way, inside 15 s, and
  // Restore Database's reads of msdb and backup media (describe 'restoreDatabase') their own 120 s budget, inside 130 s.
  // actions.execute is sensitive as a whole (critic A3): New Login and Login Properties carry passwords in it, and a
  // per-request flag would leave the frame unzeroed the day an action forgets to set it.
  'actions.describe': { kind: 'unary', lane: 'metadata', deadlineMs: params => params.dialog === 'serverFiles' ? serverFilesDeadlineMs : params.dialog === 'restoreDatabase' ? restoreDescribeDeadlineMs : 45_000 },
  'actions.script': { kind: 'unary', lane: 'metadata', deadlineMs: 30_000 },
  // A long action (a restore or backup) stops itself and runs its cleanup when its generation is closed, so main waits that long.
  'actions.execute': { kind: 'unary', lane: 'actions', deadlineMs: 0, sensitive: true, drainMs: params => actionDrainMs(params.action) },
  // SSIS Catalog reads answer their own 40 s budget as a TIMEOUT value; main cancels them from the renderer (varia:ssis-cancel).
  'ssis.describe': { kind: 'unary', lane: 'ssis', deadlineMs: 45_000 },
  // SSIS Catalog writes wait for locks as SSMS does, without a deadline; Stop (varia:ssis-cancel) ends them, except Create
  // Catalog once its restore began, which finishes or removes what it created, also when its generation is closed (a quit, a
  // reload, Restart Backend), so main waits longer before it kills that generation. Sensitive: Create Catalog carries the
  // catalog's encryption password, and later verbs sensitive parameter and variable values.
  'ssis.execute': { kind: 'unary', lane: 'ssis', deadlineMs: 0, sensitive: true, drainMs: params => params.action.verb === 'createCatalog' ? createCatalogDrainMs : 0 },
  // Create Catalog's dialog read answers its own 40 s budget as a TIMEOUT value, as a describe does.
  'ssis.catalogSetup': { kind: 'unary', lane: 'ssis', deadlineMs: 45_000 },
  // The execution messages view's read answers its own 40 s budget as a TIMEOUT value, as a describe does.
  'ssis.execution': { kind: 'unary', lane: 'ssis', deadlineMs: 45_000 },
  'ssis.packageRuns': { kind: 'unary', lane: 'ssis', deadlineMs: 45_000 },
  // Activity Monitor's session actions. Details answers its own 10 s budget as an error: TIMEOUT value, inside this deadline;
  // main cancels it from the renderer (varia:activity-cancel). Kill answers its own 25 s budget the same way, with the
  // outcomes of the sessions it tried, so the deadline never leaves a kill's outcome unknown; it is never re-sent.
  // Plan Peek (activity.sessionPlan, 15 s budget) and manual one-shot Buffer Pool Snapshot (activity.bufferPoolSnapshot,
  // 60 s budget for large-RAM pools) answer TIMEOUT values under the live gates and are cancellable via varia:activity-cancel; SQL Server only.
  'activity.details': { kind: 'unary', lane: 'live', deadlineMs: 15_000 },
  'activity.kill': { kind: 'unary', lane: 'actions', deadlineMs: 30_000 },
  'activity.sessionPlan': { kind: 'unary', lane: 'live', deadlineMs: 20_000 },
  'activity.bufferPoolSnapshot': { kind: 'unary', lane: 'live', deadlineMs: 65_000 },
  // Query Store read queries: DB-scoped parameterized reads under a 30 s backend budget (SQL Server only).
  'queryStore.query': { kind: 'unary', lane: 'metadata', deadlineMs: 35_000 },
  // Deadlock graph reads (system_health ring_buffer + bounded latest .xel rollover file; SQL Server only).
  'deadlocks.list': { kind: 'unary', lane: 'live', deadlineMs: 20_000 },
  'deadlocks.get': { kind: 'unary', lane: 'live', deadlineMs: 20_000 },
  // SQL Server Agent's capability read: one small batch in msdb on the Object Explorer pool, on its own slot per connection (as
  // Peek, never queued behind the tree's paging). Its own 10 s budget starts once it holds that slot and ends as a TIMEOUT value (unless msdb already refused the login: then the profile with no role). SQL Server only (no `providers`), so a BigQuery handle gets UNSUPPORTED_PROVIDER.
  'agent.profile': { kind: 'unary', lane: 'explorer', deadlineMs: 15_000 },
  // The Log File Viewer's whole message: the action service's read gates and DescribeBudget (TIMEOUT as a value) inside this deadline.
  'agent.historyMessage': { kind: 'unary', lane: 'metadata', deadlineMs: 45_000 },
  'agent.counterValues': { kind: 'unary', lane: 'metadata', deadlineMs: 45_000 },
  'agent.errorLogs': { kind: 'unary', lane: 'metadata', deadlineMs: 45_000 },
  'language.parse': { kind: 'unary', lane: 'metadata', deadlineMs: 15_000 },
  // Reads of the Search Objects index (both BigQuery and SQL Server): completion, hover and lazy preview drawers run on the
  // slotless lookup lane so cold-part waits (at most 8 s) never occupy metadata slots.
  'language.lookup': { kind: 'unary', lane: 'lookup', deadlineMs: 10_000, ...both },
  'language.classifySafety': { kind: 'unary', lane: 'lookup', deadlineMs: 5_000, ...both },
  'language.resolveStatement': { kind: 'unary', lane: 'lookup', deadlineMs: 5_000, ...both },
  'language.formatSql': { kind: 'unary', lane: 'lookup', deadlineMs: 10_000, ...both },
  // Free on-demand REST tables.get / routines.get hydration into the in-memory index, rate-limited per principal.
  'language.hydrate': { kind: 'unary', lane: 'metadata', deadlineMs: 15_000, providers: ['bigquery'] },
  // Help › Clear Entra ID Token Cache: empties memory only, at once.
  'entra.cache.clear': control,
  // The saved index's folder, key and limit, from main as each backend becomes ready: it checks them and queues a sweep.
  'explorer.indexStore.configure': { ...control, ...both, sensitive: true },
  // Clear Saved Search Indexes: deletes the store's files, a few thousand at most, off the frame loop.
  'explorer.indexStore.clear': { ...control, ...both, deadlineMs: 60_000 },
  // Tools › Options' index memory limit, from main: updates the index budget limit and shares in memory at once.
  'explorer.index.setMemoryLimit': { ...control, ...both },
  // No deadline and no backstop: only CANCEL, a disconnect, a loss or the source ending ends it.
  // Both engines: each source names its own (src/shared/live/catalog.ts), which main (optionsAllow) and the backend check.
  'live.subscribe': { kind: 'stream', lane: 'live', deadlineMs: 0, creditedEvents: true, ...both },
  // Applied at once to the subscription's settings; its next scheduler wake uses them.
  'live.update': { ...control, ...both },
  // SSIS Studio (main-only Varia.Backend RPCs on the dedicated ssisStudio lane; never renderer-callable).
  'ssisStudio.openSolution': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.openProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.createProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitive: true },
  'ssisStudio.closeSolution': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 10_000 },
  'ssisStudio.loadProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.unloadProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 10_000 },
  'ssisStudio.unlockProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitive: true },
  'ssisStudio.openStandalonePackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.createPackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.addExistingPackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.renamePackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.duplicatePackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.deletePackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.setEntryPointPackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.setSecret': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 10_000, sensitive: true },
  'ssisStudio.scripts.inspect': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.extract': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.stageTierA': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.finalizeTierA': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.stageTierB': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.finalizeTierB': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.discoverRefs': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.indexShared': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.scanContract': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.updateBindings': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.detach': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.inspectTarget': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.ensureExternalized': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.updateConfig': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.syncWrappers': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.linkShared': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.scripts.promoteToShared': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.getProjectParams': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.saveProjectParams': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.getPackageVariables': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.savePackageVariables': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.evaluateExpression': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 10_000 },
  'ssisStudio.listConnections': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.saveConnection': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.deleteConnection': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.moveConnectionScope': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.testConnection': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000 },
  'ssisStudio.loadPackageGraph': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.savePackageGraph': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.savePackageLayout': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.checkPackageFiles': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.getProjectProperties': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.saveProjectProperties': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitive: true },
  'ssisStudio.getPackageProperties': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.savePackageProperties': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.readPackageXml': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitiveResponse: true },
  'ssisStudio.applyPackageXml': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitive: true },
  'ssisStudio.loadDataFlow': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.saveDataFlow': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.refreshMetadata': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000 },
  'ssisStudio.planSchemaPropagation': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.applySchemaPropagation': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.buildIspac': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 60_000, sensitive: true },
  'ssisStudio.diffDeploy': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 60_000 },
  'ssisStudio.deployProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 0 },
  'ssisStudio.importProject': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 0, sensitive: true },
  'ssisStudio.diagnostics.lintPackage': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.diagnostics.buildValidationProjectStream': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 60_000, sensitiveResponse: true },
  'ssisStudio.diagnostics.readValidationProjectStreamChunk': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitiveResponse: true },
  'ssisStudio.search.query': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.search.references': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.envMatrix.load': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000 },
  'ssisStudio.envMatrix.generateSyncScript': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.envMatrix.applySync': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 0, sensitive: true },
  'ssisStudio.blueprints.list': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.blueprints.get': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.blueprints.save': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.blueprints.instantiate': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.blueprints.delete': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.blueprints.insertSharedScript': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.blueprints.checkUpdates': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.blueprints.previewReapply': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.blueprints.reapply': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.diff.stageBegin': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.diff.stageChunk': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000, sensitive: true },
  'ssisStudio.diff.stageAbort': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 10_000 },
  'ssisStudio.diff.semantic': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000, sensitive: true },
  'ssisStudio.perf.listRuns': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000 },
  'ssisStudio.perf.loadRun': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 45_000 },
  'ssisStudio.portability.analyze': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.portability.applyTierBMigration': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.plugins.list': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'ssisStudio.plugins.install': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 60_000 },
  'ssisStudio.plugins.remove': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.plugins.pin': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 15_000 },
  'ssisStudio.plugins.probeTools': { kind: 'unary', lane: 'ssisStudio', deadlineMs: 30_000 },
  'debug.results.synthesize': { kind: 'unary', lane: 'metadata', deadlineMs: 120_000 }
}

/** Methods only main sends, on its own behalf: no renderer schema (requestSchemas) or port schema accepts them. */
export const mainOnlyMethods = ['results.copy', 'results.export', 'entra.cache.clear', 'results.setMemoryLimit', 'debug.results.synthesize', 'bigquery.endIdleSessions', 'bigquery.cancelJobs', 'bigquery.setDefaultDataset',
  'explorer.indexStore.configure', 'explorer.indexStore.clear', 'explorer.index.setMemoryLimit', 'network.configure',
  'ssisStudio.openSolution', 'ssisStudio.openProject', 'ssisStudio.createProject', 'ssisStudio.closeSolution',
  'ssisStudio.loadProject', 'ssisStudio.unloadProject', 'ssisStudio.unlockProject', 'ssisStudio.openStandalonePackage',
  'ssisStudio.createPackage', 'ssisStudio.addExistingPackage', 'ssisStudio.renamePackage',
  'ssisStudio.duplicatePackage', 'ssisStudio.deletePackage', 'ssisStudio.setEntryPointPackage',
  'ssisStudio.setSecret',
  'ssisStudio.scripts.inspect', 'ssisStudio.scripts.extract', 'ssisStudio.scripts.stageTierA',
  'ssisStudio.scripts.finalizeTierA', 'ssisStudio.scripts.stageTierB', 'ssisStudio.scripts.finalizeTierB',
  'ssisStudio.scripts.discoverRefs', 'ssisStudio.scripts.indexShared', 'ssisStudio.scripts.scanContract',
  'ssisStudio.scripts.updateBindings', 'ssisStudio.scripts.detach',
  'ssisStudio.scripts.inspectTarget', 'ssisStudio.scripts.ensureExternalized',
  'ssisStudio.scripts.updateConfig', 'ssisStudio.scripts.syncWrappers',
  'ssisStudio.scripts.linkShared', 'ssisStudio.scripts.promoteToShared',
  'ssisStudio.getProjectParams', 'ssisStudio.saveProjectParams', 'ssisStudio.getPackageVariables',
  'ssisStudio.savePackageVariables', 'ssisStudio.evaluateExpression',
  'ssisStudio.listConnections', 'ssisStudio.saveConnection', 'ssisStudio.deleteConnection',
  'ssisStudio.moveConnectionScope', 'ssisStudio.testConnection',
  'ssisStudio.loadPackageGraph', 'ssisStudio.savePackageGraph', 'ssisStudio.savePackageLayout', 'ssisStudio.checkPackageFiles',
  'ssisStudio.getProjectProperties', 'ssisStudio.saveProjectProperties', 'ssisStudio.getPackageProperties', 'ssisStudio.savePackageProperties',
  'ssisStudio.readPackageXml', 'ssisStudio.applyPackageXml',
  'ssisStudio.loadDataFlow', 'ssisStudio.saveDataFlow', 'ssisStudio.refreshMetadata',
  'ssisStudio.planSchemaPropagation', 'ssisStudio.applySchemaPropagation',
  'ssisStudio.buildIspac', 'ssisStudio.diffDeploy', 'ssisStudio.deployProject', 'ssisStudio.importProject',
  'ssisStudio.diagnostics.lintPackage', 'ssisStudio.diagnostics.buildValidationProjectStream',
  'ssisStudio.diagnostics.readValidationProjectStreamChunk',
  'ssisStudio.search.query', 'ssisStudio.search.references',
  'ssisStudio.envMatrix.load', 'ssisStudio.envMatrix.generateSyncScript', 'ssisStudio.envMatrix.applySync',
  'ssisStudio.blueprints.list', 'ssisStudio.blueprints.get', 'ssisStudio.blueprints.save',
  'ssisStudio.blueprints.instantiate', 'ssisStudio.blueprints.delete', 'ssisStudio.blueprints.insertSharedScript',
  'ssisStudio.blueprints.checkUpdates', 'ssisStudio.blueprints.previewReapply', 'ssisStudio.blueprints.reapply',
  'ssisStudio.diff.stageBegin', 'ssisStudio.diff.stageChunk', 'ssisStudio.diff.stageAbort', 'ssisStudio.diff.semantic',
  'ssisStudio.perf.listRuns', 'ssisStudio.perf.loadRun',
  'ssisStudio.portability.analyze', 'ssisStudio.portability.applyTierBMigration',
  'ssisStudio.plugins.list', 'ssisStudio.plugins.install', 'ssisStudio.plugins.remove',
  'ssisStudio.plugins.pin', 'ssisStudio.plugins.probeTools'] as const satisfies readonly BackendMethod[]

/** Every method main may call; a backend whose HELLO lacks one of them is from a different build. `debug.*` methods
 *  exist only in a backend started with test hooks, so HELLO need not list them. */
export const backendMethods = (Object.keys(methodPolicies) as BackendMethod[]).filter(method => !method.startsWith('debug.')) as readonly BackendMethod[]

export function isBackendMethod(method: string): method is BackendMethod { return Object.hasOwn(methodPolicies, method) }

/** The engines a method serves (its policy's `providers`, or SQL Server only). */
export function methodProviders(method: BackendMethod): readonly ProviderId[] { return providersOf(methodPolicies[method]) }
/** The methods whose provider comes from their parameters (`provider`; absent: SQL Server): they open a connection. */
export const providerParamMethods = ['connections.connect', 'connections.databases', 'connections.preview'] as const satisfies readonly BackendMethod[]
/**
 * The provider a request is for, as main can tell it: the connection options' for a method that opens one, the handle's
 * (`providerOfConnection`, main's record of what each connect opened) for a method that names a `connectionId`, and
 * undefined for one that names neither (a query, session or result id: C# resolves those).
 */
export function requestProvider(method: BackendMethod, params: unknown, providerOfConnection: (id: string) => ProviderId | undefined): ProviderId | undefined {
  const record = params !== null && typeof params === 'object' ? params as Record<string, unknown> : {}
  if ((providerParamMethods as readonly string[]).includes(method)) return record.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
  if (method === 'query.executeMulti') {
    if (record.mode === 'crossEngineReadOnly' || !Array.isArray(record.targets) || record.targets.length === 0) return undefined
    let first: ProviderId | undefined
    for (const target of record.targets) {
      const id = target !== null && typeof target === 'object' ? (target as Record<string, unknown>).connectionId : undefined
      const provider = typeof id === 'string' ? providerOfConnection(id) : undefined
      if (provider === undefined) return undefined
      if (first === undefined) first = provider
      else if (first !== provider) return undefined
    }
    return first
  }
  // A language request names its connection in its context.
  const context = record.context !== null && typeof record.context === 'object' ? record.context as Record<string, unknown> : {}
  const connectionId = typeof record.connectionId === 'string' ? record.connectionId : typeof context.connectionId === 'string' ? context.connectionId : undefined
  return connectionId === undefined ? undefined : providerOfConnection(connectionId)
}
/** Whether `method` may be sent for a request of `provider` (undefined: main cannot tell, and C# checks). */
export function methodAllows(method: BackendMethod, provider: ProviderId | undefined): boolean { return provider === undefined || methodProviders(method).includes(provider) }

/** Whether a request's options mean anything to its connection's engine: query.execute's SQL Server options (stop on
 *  error, actual and live plans, client statistics) are not BigQuery's, and a dataset is not SQL Server's. C# checks again
 *  (SqlService.ExecuteAsync). */
export function optionsAllow(method: BackendMethod, provider: ProviderId | undefined, params: unknown): boolean {
  if (method === 'language.describeOutput') return provider === 'sqlserver'
  if (method === 'language.queryHints') {
    const context = (params as BackendMethods['language.queryHints']['params'])?.context
    return !!context && (!context.connectionId || context.providerId === provider)
  }
  if (provider === undefined || typeof params !== 'object' || params === null) return true
  // A live source serves only the engines it names (absent: SQL Server).
  if (method === 'live.subscribe') {
    const source = (params as { source?: unknown }).source
    return typeof source === 'string' && isLiveSource(source) && providersOf(liveSources[source]).includes(provider)
  }
  if (method === 'query.executeMulti') {
    const options = params as Partial<BackendMethods['query.executeMulti']['params']>
    const targets = Array.isArray(options.targets) ? options.targets : []
    if (provider === 'bigquery') return options.stopOnError === undefined && targets.every(target => target?.database === undefined)
    return options.preflightDryRun === undefined && options.prices === undefined && options.residence === undefined && options.windowCacheMiB === undefined
      && targets.every(target => target?.dataset === undefined && target?.noDefaultDataset === undefined && target?.maximumBytesBilled === undefined)
  }
  if (method !== 'query.execute') return true
  const options = params as Partial<BackendMethods['query.execute']['params']>
  if (provider === 'bigquery') return !options.stopOnError && !options.includeActualPlan && !options.includeLivePlan && !options.includeClientStatistics && !options.probeTransactionFallback
  return options.dataset === undefined && options.noDefaultDataset === undefined && options.maximumBytesBilled === undefined && options.prices === undefined && options.preview === undefined && options.residence === undefined && options.windowCacheMiB === undefined
    && options.noSession === undefined && options.parameters === undefined
}

/** The header deadline and main's backstop for one request, in ms (0 = none). */
export function deadlineFor<M extends BackendMethod>(method: M, params: BackendMethods[M]['params']): { deadlineMs: number; backstopMs: number } {
  const policy = methodPolicies[method] as MethodPolicy<M>
  const deadlineMs = typeof policy.deadlineMs === 'function' ? policy.deadlineMs(params) : policy.deadlineMs
  const backstopMs = policy.backstopMs ? policy.backstopMs(params) : deadlineMs === 0 ? 0 : deadlineMs + backstopGraceMs
  return { deadlineMs, backstopMs }
}
