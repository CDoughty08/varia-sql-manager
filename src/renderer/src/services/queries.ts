import { multiQueryTargetStatuses, type ApiResult, type BigQuerySessionInfo, type ConnectionInfo, type MessageEntry, type MultiQueryMode, type MultiQueryOptions, type MultiQueryTarget, type QueryEvent, type QueryMultiResult, type QueryResult, type TransactionActionKind, type TransactionStateKind, type VariaApi, type XactStateKind } from '../../../shared/contracts'
import type { JobsWithoutTabReview, RestoredJob } from '../../../shared/bigquery/jobs'
import type { BigQueryPreviewTarget } from '../../../shared/bigquery/objects'
import { estimatedPlanCacheCharacters, type EstimatedPlanMode, type EstimatedPlanResult } from '../../../shared/estimated-plans'
import { mayChangeSessionNames } from '../../../shared/googlesql/session-names'
import type { QueryParseResult } from '../../../shared/query-parse'
import { limits as wire, type ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { ProviderId } from '../../../shared/providers'
import { buildCtePreview, verifiedCteRead, type QueryCteAnchor } from '../../../shared/query-hints/cte-preview'
import { cancelNotesText, sessionCloseNoteText, sessionPromptLimits, type SessionAction, type SessionCloseNote, type SessionJob, type SessionLocationSwitch, type SessionPlanEntry } from '../../../shared/sessions'
import { defaultSettings, type SettingsValues } from '../../../shared/settings/catalog'
import type { ClassifiedStatement } from '../../../shared/safety/guardrails'
import type { LineMapSegment } from '../../../shared/statement-scope'
import { queryHistoryTargetSchema, type QueryHistoryRecordInput } from '../../../shared/query-history'
import { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { applyMultiOutcomes, applyTargetStateEvent, displayTargetPhase, initialMultiTargetStates, successfulTargetCount, type MultiResultsSink, type MultiTargetIdentity, type MultiTargetLiveState } from '../results/multi-results-contract'
import type { OutputViewName } from '../results/ResultsService'
import type { CellCapLimits } from '../results/status'
import { isQueryDocument, runsFresh, type BigQueryMode, type SessionNotice } from '../documents'
import { DocumentService } from './documents'
import { ClientStatisticsService } from '../statistics/ClientStatisticsService'
import type { PlanExecutionContext, RetainedPlansService } from '../plans/RetainedPlansService'
import { isLiveConnection, type ConnectionAvailability } from './connection-availability'

/** `attach`: a re-attach to a BigQuery job (query.attach), which Stop cancels as it would the query. */
type SqlStop = Extract<QueryEvent, { type: 'query.stopping' }>
export interface RunningQuery {
  readonly queryId: string
  readonly connectionId: string
  /** Multi-server runs list every participating connection handle so disconnect/rename/running checks cover all of them. */
  readonly connectionIds?: readonly string[]
  readonly multi?: true
  readonly mode?: MultiQueryMode
  /** Before dispatch (safety check, dry run or a prompt): nothing of the run was sent yet; Cancel stops locally. */
  readonly gated?: true
  /** Asked to stop, until it ends or the request fails: the server can take a while (a rollback, a slow network). */
  readonly canceling?: true
  /** Main has acknowledged this entire run's cancellation, as distinct from a pending request or one target's timeout. */
  readonly stopAcknowledged?: true
  readonly sqlStops?: readonly SqlStop[]
  readonly startedAt: number
  /** When it was asked for, where that is not `startedAt`: before its checks and prompts, or a re-attach to an older job. */
  readonly requestedAt?: number
  readonly kind?: 'estimate' | 'parse' | 'attach' | 'preview'
  readonly estimateMode?: EstimatedPlanMode
  readonly jobId?: string
  readonly jobProject?: string
  /** Restoring a detached queue does not read the job's output. */
  readonly detached?: true
  /** A re-attach to a finished job, which only reads its results. */
  readonly finished?: true
  /** BigQuery: the dry run's estimate as the run started, which the job prompt names. */
  readonly estimateBytes?: number
}
/** Request parameters for `QueryService.executeMulti`. */
export interface MultiExecuteRequest {
  readonly mode: MultiQueryMode
  readonly sequential?: boolean
  readonly preflightDryRun?: boolean
  readonly stopOnError?: boolean
  readonly autoCombine?: boolean
  readonly sql?: string
  readonly startLine?: number
  readonly startColumn?: number
  readonly scripts?: { readonly sqlserver: string; readonly bigquery: string }
  readonly startLines?: { readonly sqlserver?: number; readonly bigquery?: number }
  readonly targets?: readonly MultiQueryTarget[]
  readonly readOnly?: boolean
  readonly allowDeclareInReadOnly?: boolean
}
export interface ReadOnlyBlockedState {
  readonly revision: number
  readonly statements: readonly ClassifiedStatement[]
  readonly summary: string
  /** The statement Next blocked statement goes to. */
  readonly cursor: number
  /** The statement it went to last, which the popover describes; the first until then. */
  readonly shown?: number
  readonly at: number
}
/** A read-only violation refused locally before any IPC is sent (`QueryService.refuseReadOnly`). */
export interface ReadOnlyRefusalItem {
  readonly line: number
  readonly column?: number
  readonly message: string
  readonly dialect?: ProviderId
}
/** A BigQuery job the tab holds but does not follow (docs/bigquery.md, Re-attaching to jobs): handed back by a restore, kept
 *  when the backend was lost mid-job, left running (`detached`, Leave it running on Close Results), or opened from Job History.
 *  `adopt` false (Job History's Open Results) attaches without taking over the session the job ran in, which another tab may
 *  still use. */
export type TabJob = RestoredJob & { readonly adopt?: false }
const jobIdentity = (job: Pick<TabJob, 'project' | 'jobId'>) => `${job.project}:${job.jobId}`
/** A held reference has no execution to reveal. */
export interface JobHolder { readonly tabId: string; readonly queryId?: string }
export interface EstimatedPlanState {
  readonly requestId: string; readonly connectionId?: string; readonly mode?: EstimatedPlanMode; readonly result?: EstimatedPlanResult
  readonly error?: string; readonly loading?: true; readonly released?: true; readonly view?: OutputViewName
  readonly retention?: { readonly characters: number; readonly order: number }
}
/** The tab's SQL session as its execution reported it: its SPID and login, read when it opened (SSMS's status bar
 *  shows them). It belongs to the connection it ran on, so a query moved elsewhere (or a connection lost) no longer has
 *  it. Its open transaction is not kept here: it is read from the session only when the session is about to end. */
export interface QuerySession { readonly connectionId: string; readonly spid?: number; readonly login?: string }
export interface TransactionIndicatorState {
  readonly connectionId: string
  readonly tranCount: number
  readonly tranState: TransactionStateKind
  readonly xactState: XactStateKind
  readonly tranOpenedAt?: number
  readonly inspected?: true
  readonly actionInFlight?: TransactionActionKind
  readonly actionError?: string
}
/** Retained output belongs to the execution's original transport, even when its tab later reconnects elsewhere. */
export interface QueryProvenance { readonly queryId: string; readonly connectionId: string; readonly generation: number; readonly database: string; readonly targetId?: string; readonly ctePreview?: true }
/** A tab's last run: its summary (the rows stay in the backend; ResultsService shows them) or main's failure. */
export interface QueryState {
  /** Retain the outcome for review if a close was already waiting for this execution to stop. */
  readonly unconfirmedQueryId?: string
  /** The tab's BigQuery jobs it holds without following them, newest last: re-attached once its connection is live. */
  readonly jobs?: readonly TabJob[]
  /** A failed execution can keep the running job without returning a summary. Its Messages still belong to that job. */
  readonly heldOutputJob?: Pick<TabJob, 'project' | 'jobId'>
  /** A BigQuery tab's session as its last run (or Reset) reported it, on the connection it ran on: the query bar's Session
   *  chip and Dataset override show it (docs/bigquery.md, Session defaults). */
  readonly bigQuerySession?: { readonly connectionId: string; readonly info: BigQuerySessionInfo }
  /** Live transaction indicator for this tab's open session (SQL Server observer DMV or BigQuery tracked transaction). */
  readonly transaction?: TransactionIndicatorState
  /** A Reset of the BigQuery session's defaults in flight: Reset waits for it rather than sending another. */
  readonly resettingBigQuery?: true
  readonly reset?: never
  readonly running?: RunningQuery; readonly summary?: QueryResult; readonly multiSummary?: QueryMultiResult; readonly multiTargets?: readonly MultiTargetLiveState[]; readonly error?: string; readonly session?: QuerySession; readonly provenance?: QueryProvenance; readonly estimated?: EstimatedPlanState; readonly livePlan?: { queryId: string; connectionId: string }; readonly readOnlyBlocked?: ReadOnlyBlockedState }
export type QueryApi = Pick<VariaApi, 'execute' | 'cancel' | 'confirmSessions' | 'querySessionState'> & Partial<Pick<VariaApi, 'classifySafety' | 'executeMulti' | 'parseQuery' | 'estimatePlan' | 'attach' | 'dropJobRecords' | 'cancelRestoredJobs' | 'confirmRunningJob' | 'bigQueryResetSessionDefaults' | 'transactionAction'>>
// A prompt keeps the estimate in the published state. Cancellation must use its latest view and never restore evicted XML.
function withoutEstimate(state: QueryState | undefined): QueryState | undefined {
  if (!state?.estimated) return state
  const { estimated: _estimate, ...rest } = state
  return rest
}
const estimateDuringGate = (state?: QueryState) => state?.estimated ? { estimated: state.estimated } : {}
const withoutResetMark = ({ resettingBigQuery: _mark, ...state }: QueryState): QueryState => state
const withoutSession = ({ session: _session, bigQuerySession: _bigQuery, transaction: _transaction, readOnlyBlocked: _readOnlyBlocked, ...state }: QueryState): QueryState => state
export type QuerySnapshot = Readonly<Record<string, QueryState>>
/** The last reported session only belongs to a tab while it is still on that live connection. */
export function liveQuerySession(query: QueryState | undefined, connection: { readonly id: string; readonly lost?: true } | undefined): { spid: number; login?: string } | undefined {
  const session = query?.session
  if (connection && !connection.lost && session?.connectionId === connection.id && session.spid !== undefined)
    return { spid: session.spid, login: session.login }
}
/** The tab's live transaction indicator, only while the tab stays on that live connection. */
export function liveQueryTransaction(query: QueryState | undefined, connection: { readonly id: string; readonly lost?: true } | undefined): TransactionIndicatorState | undefined {
  const txn = query?.transaction
  if (!connection || connection.lost || txn?.connectionId !== connection.id) return undefined
  return txn
}
/** BigQuery can lose certainty about a session transaction on a failed statement. SQL Server's
 *  unknown zero count can simply mean no observer was available for an ordinary query. */
export function hasActiveTransaction(txn: TransactionIndicatorState | undefined, provider?: ProviderId): txn is TransactionIndicatorState {
  return !!txn && (txn.tranCount > 0 || txn.tranState === 'open' || txn.tranState === 'uncommittable'
    || provider === 'bigquery' && txn.tranState === 'unknown')
}
/** A BigQuery tab's session info, only while the tab is on the live connection it was reported on. */
export function liveBigQuerySession(query: QueryState | undefined, connection: { readonly id: string; readonly lost?: true } | undefined): BigQuerySessionInfo | undefined {
  const session = query?.bigQuerySession
  if (connection && !connection.lost && session?.connectionId === connection.id) return session.info
}
/** The temp tables a query tab's BigQuery session holds, as its Session chip lists them: none in a tab that runs fresh. */
export function bigQueryTabTempTables(id: string, documents: Pick<DocumentService, 'get'>, queries: QuerySnapshot, connections: { get(id: string): { readonly id: string; readonly lost?: true } | undefined }, mode: BigQueryMode): readonly string[] {
  const tab = documents.get(id)
  if (!tab || !isQueryDocument(tab) || runsFresh(tab, mode)) return []
  return liveBigQuerySession(queries[id], tab.connectionId ? connections.get(tab.connectionId) : undefined)?.tempTables ?? []
}
/** How each tab's session ends after the user answered: its open transaction committed or rolled back first, or its
 *  BigQuery job left running or cancelled. Tabs it does not name have nothing to end. */
export type SessionPlan = ReadonlyMap<string, SessionPlanEntry>
/** Approved choices without cancellation or session completion. The coordinator revalidates before applying them. */
export interface PreparedSessions {
  readonly plan: SessionPlan
  readonly stopping: readonly { readonly id: string; readonly queryId: string; readonly abandonSql?: true }[]
  /** Whether the reviewed tabs are as they were, or only those among `ids`: a disconnect of several servers detaches them in turn. */
  readonly current: (ids?: ReadonlySet<string>) => boolean
}
/** An idle session's open transaction as read just before it ends; `unchecked` means it may hold one. */
export interface TransactionState { readonly transactions: number; readonly unchecked?: true }
const errorText = (error: unknown): string => error instanceof Error ? error.message : 'The operation failed.'
export const newSessionMessage = 'This query opened a new SQL session. The previous session ended when the SQL backend restarted, so its SET options, temporary tables, and open transaction no longer exist.'
export const lostSessionMessage = 'This query opened a new SQL session. The previous session was lost (SQL Server ended it, or its connection broke), so SQL Server rolled back its open transaction, and its SET options and temporary tables no longer exist.'
export const disconnectedSessionMessage = 'This query opened a new SQL session. The previous session ended when you disconnected, so its SET options and temporary tables no longer exist.'
const noticeMessages: Readonly<Record<SessionNotice, string>> = { restarted: newSessionMessage, lost: lostSessionMessage, disconnected: disconnectedSessionMessage }
/** The `lost` notice for a BigQuery query: BigQuery ends a session itself (BigQueryService.ExpiredNotice says the same). */
export const bigQueryLostSessionMessage = 'This query started a new BigQuery session. The previous session expired (BigQuery ends a session after 24 hours idle or 7 days), so its temp tables, variables and any open transaction are gone.'
/** The `disconnected` notice for a BigQuery query. A job left running keeps its session open, so this does not say it ended. */
export const bigQueryDisconnectedSessionMessage = 'This query started a new BigQuery session because you disconnected. Temp tables and variables from the earlier session are not in it.'
const bigQueryNoticeMessages: Readonly<Record<SessionNotice, string>> = { restarted: newSessionMessage, lost: bigQueryLostSessionMessage, disconnected: bigQueryDisconnectedSessionMessage }
/** A live connection: its Advanced properties' command timeout, when the profile set one, wins over Tools › Options. */
type QueryConnection = ConnectionInfo & ConnectionAvailability & { readonly targetId?: string; readonly options?: { readonly provider?: string; readonly maximumBytesBilled?: number; readonly advanced?: { readonly commandTimeout?: number } } }

function historyTarget(connection: ConnectionInfo): QueryHistoryRecordInput['target'] {
  if (!connection.targetId || !connection.authentication) return
  const parsed = queryHistoryTargetSchema.safeParse({
    id: connection.targetId, endpoint: connection.server, principal: connection.authentication.principal
  })
  return parsed.success ? parsed.data : undefined
}
/** Failures after which the tab has no session, so no open transaction. */
const sessionGone: ReadonlySet<ErrorCode | undefined> = new Set<ErrorCode | undefined>(['SESSION_LOST', 'SESSION_CLOSED', 'NOT_CONNECTED', 'CONNECTION_LOST', 'BACKEND_LOST'])
/** Wait bound for strict disconnects and operations that cannot hand cleanup to a SQL batch reader. */
export const cancelSettleMs = 15_000
/** Requests ending sessions keeps in flight at once (state reads before the prompt, then cancels): Close All may cover
 *  hundreds of tabs, and main keeps only 32 requests in reserve for the control lane once 256 scripts are running. */
export const sessionRequests = 8
/** How long the state reads before a prompt may take in all; a session not read by then may hold a transaction, so an
 *  unresponsive backend or server delays the prompt by this much, not by every read's deadline in turn. */
export const stateBudgetMs = 5_000
const nothingOpen: TransactionState = { transactions: 0 }
const mayBeOpen: TransactionState = { transactions: 0, unchecked: true }
const unconfirmedStop = (code: ErrorCode | undefined) => code === 'TIMEOUT' || code === 'STREAM_PROTOCOL' || code === 'CANCEL_UNCONFIRMED'
const terminalMultiPhases: ReadonlySet<string> = new Set<string>(multiQueryTargetStatuses)
const multiControlChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu
const maxMultiTargets = 32
const cleanMultiLabel = (value: string | undefined): string => (value ?? '').replace(multiControlChars, '').trim().slice(0, 128).trim() || 'Server'
const cleanSqlServerDatabase = (value: string | undefined, fallback?: string): string => {
  const pick = (candidate: string | undefined) => {
    if (!candidate) return undefined
    const sliced = candidate.slice(0, 128)
    return sliced.trim().length > 0 ? sliced : undefined
  }
  return pick(value) ?? pick(fallback) ?? 'master'
}

const backendGone: ReadonlySet<ErrorCode | undefined> = new Set<ErrorCode | undefined>(['BACKEND_LOST', 'CONNECTION_LOST', 'NOT_CONNECTED'])
// A re-attach's failures that say nothing about its job: it is kept and tried again on the next connection.
const attachPassing: ReadonlySet<string> = new Set(['QUOTA', 'TIMEOUT', 'AUTH_EXPIRED', 'PERMISSION_DENIED', 'SESSION_BUSY'])
/**
 * The jobs a tab holds after a run (docs/bigquery.md, Re-attaching to jobs). Leave it running keeps the run's running jobs
 * detached. A lost backend or connection keeps them (and a re-attach's own job) to re-attach to. A summary otherwise means
 * the run's jobs reached the tab; a normal run waited behind the detached ones, and a re-attach leaves the others for theirs.
 * A re-attach that failed for a passing reason (quota, a timeout, an expired sign-in, a busy session, a permission) keeps
 * its running job, tried again on the next connection (once per connection, never in a loop). Any other failure of a
 * re-attach (Stop cancels its job; another principal's job; results gone) drops its job. A re-attach's own job keeps its
 * reference (left running, its age) with the state the backend reported. A normal run that failed while its job still ran
 * keeps that job, which the backend holds in the tab's session until it is DONE.
 */
export function heldAfter(attach: TabJob | undefined, held: readonly TabJob[] = [], reported: readonly TabJob[], summary: QueryResult | undefined, code: ErrorCode | undefined): TabJob[] {
  const attached = attach && { ...attach, state: reported.find(job => jobIdentity(job) === jobIdentity(attach))?.state ?? attach.state }
  const own = attached ? [attached] : reported
  if (summary?.status === 'detached') return [...held, ...own.filter(job => job.state === 'running').map(job => ({ ...job, detached: true }))]
  // AUTH_IDENTITY before the run is the project check (another project's job): kept for a connection to that project.
  const failedCode = summary ? summary.status === 'failed' ? summary.error?.code : undefined : code
  // AUTH_IDENTITY after the job was reported is a sign-in check failing mid-poll (its identity check passed): kept too.
  if (attached && attached.state === 'running' && (attachPassing.has(failedCode ?? '') || !summary && code === 'AUTH_IDENTITY'
    || failedCode === 'AUTH_IDENTITY' && reported.some(job => jobIdentity(job) === jobIdentity(attached)))) return [...held, attached]
  if (summary) return attach || summary.status === 'superseded' ? [...held]
    // A run that failed mid-job (its job never reported done) leaves it held in the session, polled until DONE.
    : summary.status === 'failed' ? [...held.filter(job => !job.detached), ...reported.filter(job => job.state === 'running' && !held.some(other => jobIdentity(other) === jobIdentity(job)))]
    : held.filter(job => !job.detached)
  if (backendGone.has(code)) return [...held, ...attached ? [attached] : reported.filter(job => job.state === 'running')]
  return [...held]
}
const jobList = (ids: readonly string[]) => ids.length === 1 ? `BigQuery job ${ids[0]} is` : `BigQuery jobs ${ids.join(', ')} are`
/** A run that failed while its job still ran: the session holds the job. */
export const jobHeldAfterFailure = (ids: readonly string[]) => `${jobList(ids)} still running in BigQuery and ${ids.length === 1 ? 'holds' : 'hold'} this tab's BigQuery session: the next query waits for ${ids.length === 1 ? 'it' : 'them'}, and closing the tab asks whether to cancel ${ids.length === 1 ? 'it' : 'them'} or leave ${ids.length === 1 ? 'it' : 'them'} running (unless a choice is remembered).`
/** A re-attach whose results BigQuery no longer keeps, in a tab that holds the query's SQL. */
export const attachExpiredRerun = 'This tab holds the job\'s SQL: Execute runs it again in BigQuery, after its estimate and the cost prompts.'
/** A run whose backend or connection was lost while its job ran: the job carries on in BigQuery. */
export const jobStillRunning = (ids: readonly string[]) => `${jobList(ids)} still running in BigQuery. Varia re-attaches to ${ids.length === 1 ? 'it' : 'them'} once this query's connection is back.`
/** A restored tab that is not connected: its job from the last session runs on unseen otherwise. */
export const restoredJobRunning = (ids: readonly string[]) => `${ids.length === 1 ? `BigQuery job ${ids[0]} from the last session is` : `BigQuery jobs ${ids.join(', ')} from the last session are`} still running in BigQuery. The tab re-attaches once it is connected.`
/** Idle BigQuery sessions whose ABORT_SESSION failed (a Disconnect, a Reload or a backend restart). */
/** `retried` false: the sessions were in a backend that a stop or restart then ended, so nothing tries again. */
export const failedAbortsText = (count: number, retried = true) => `Varia could not end ${count === 1 ? 'an idle BigQuery session' : `${count} idle BigQuery sessions`}. Any transaction in ${count === 1 ? 'it' : 'them'} stays open until ${count === 1 ? 'it expires' : 'they expire'}, other transactions on ${count === 1 ? 'its' : 'their'} tables fail meanwhile, and ${count === 1 ? 'its' : 'their'} temporary tables are billed as storage.${retried ? ' Varia tries again the next time the connection reaches BigQuery.' : ''}`
/** BigQuery's estimate and prompts before a run: the text, where it starts in the document (a selection's line and
 *  column, for dry-run markers), and a signal Cancel aborts. Resolves whether to run. */
interface CteOrigin {
  readonly provider: ProviderId
  readonly anchor: QueryCteAnchor
  readonly rows: number
  readonly target: string
}

/** Explicit SQL slice & bounded line-map override for Execute Current Statement (`query.executeStatementAtCaret`). */
export interface StatementExecuteOverride {
  readonly lens?: {
    readonly kind: import('../../../shared/query-hints/ipc').QueryRunAnchor['kind']
    readonly request: import('../../../shared/query-hints/run-evidence').QueryRunHints
    readonly cte?: CteOrigin
    current(): boolean
  }
  readonly sql: string
  readonly startLine: number
  readonly startColumn: number
  readonly lineMap?: readonly LineMapSegment[]
  readonly notes?: readonly string[]
}
/** `rerunOf`: the job a Job History Re-run runs again, which the prompts name. */
export type CostGate = (tabId: string, sql: string, origin: { readonly line: number; readonly column: number }, signal: AbortSignal, rerunOf?: string, lineMap?: readonly LineMapSegment[], prebuiltParams?: Extract<import('../bigquery/BigQueryParameterService').BuiltParametersResult, { readonly ok: true }>) => Promise<boolean>
export type SafetyGateResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly blocked?: readonly ClassifiedStatement[]; readonly summary?: string; readonly unverified?: true }
export type SafetyGate = (tabId: string, sql: string, origin: { readonly line: number; readonly column: number }, signal: AbortSignal, lineMap?: readonly LineMapSegment[], guard?: StatementExecuteOverride['lens']) => Promise<SafetyGateResult>
export class QueryService extends SnapshotStore<QuerySnapshot> implements Disposable {
  runEvidence?: import('./query-run-evidence').QueryRunEvidenceService
  readonly statistics = new ClientStatisticsService()
  private disposed = false
  private lastReadOnlyBlockedAt = -1
  /** Called as a run of query `id` starts; the answer says whether the user is still with it, so a refusal may move its caret. */
  followUser?: (id: string) => () => boolean
  private estimateOrder = 0
  /** Each running execution, so closing its tab can wait for the cancel to land. */
  private readonly runs = new Map<string, Promise<void>>()
  private readonly closingResults = new Map<string, Promise<boolean>>()
  // Per tab, older jobs left as references beside a newer one re-attached: never attached on a later connection either.
  private readonly passedOver = new Map<string, Set<string>>()
  // Cancel the job answers carried out through main (tabs whose jobs the backend does not follow): a quit waits for them.
  private readonly restoredCancels = new Set<Promise<boolean>>()
  // Per tab, jobs a lost connection kept while this backend's session held them (by attach key): the next run on that
  // connection waits for them, so its summary means they finished.
  private readonly heldBySession = new Map<string, Map<string, string>>()
  // Per tab, the attach keys of jobs a detached summary left running in this backend's session (holdsJob may let them go).
  private readonly detachedHere = new Map<string, Set<string>>()
  /** Per tab, the attach keys of jobs a failed run left held in this backend's session (keptFailed): seen to end there. */
  private readonly heldHere = new Map<string, Set<string>>()
  private readonly executionVersions = new Map<string, number>()
  /** Per tab, how many runs left their checks and prompts to be sent: executionVersion rose when they started. */
  private readonly sends = new Map<string, number>()
  /** Source versions, without SQL text, so an old error never points into a query edited or re-executed since. */
  private readonly sources = new Map<string, { readonly queryId: string; readonly revision: number; readonly generated?: CteOrigin & { lines: number } }>()
  showGeneratedLine?: (data: { sql: string; title: string; target: string; line: number }) => void
  private readonly subscription: Disposable
  /** Each BigQuery query's session location, from its last job: a dataset in another location ends the session. */
  private readonly locations = new Map<string, string>()
  /** Tabs whose BigQuery session a run may have given other default names, or a temporary table that hides one. */
  private readonly namesChanged = new Set<string>()
  /** Shows a query warning as a notification. Set once the workbench is built. */
  notify?: (text: string) => void
  /** BigQuery's estimate and cost prompts before a run (BigQueryCostService.beforeExecute); resolves whether to run. */
  private costGate?: CostGate
  statementEstimate?: import('./bigquery-cost').BigQueryCostService['approveStatement']
  /** Safety & Read-Only pre-flight gate (before BigQuery dry-run / cost prompts); resolves whether to run. */
  private safetyGate?: SafetyGate
  /** Runs waiting on the cost gate, which Cancel stops before anything is sent: the tab goes back as it was at once. */
  /** Tabs with a Reset of their BigQuery session's defaults in flight: the guard itself, apart from the state's mark, which
   *  run starts and restores rebuild. */
  private readonly resetting = new Set<string>()
  private readonly gated = new Map<string, { readonly queryId: string; readonly stop: AbortController; readonly before: QueryState | undefined }>()
  // Once Results begins, cancellation must finish the local run instead of restoring the previous grid.
  private readonly dispatchingStatements = new Map<string, AbortController>()
  /** Each tab's re-attaches tried, by job and connection generation: a job is re-attached once per connection. */
  private readonly attachTried = new Map<string, Map<string, number>>()
  // A Job History request belongs to one tab and attach key. Held jobs and retries never carry it.
  private readonly requestedAttach = new Map<string, string>()
  /** Bounded window-lifetime set of BigQuery jobs (`lower(project):jobId`) started by this renderer, so in-session recoveries count once while Hot Exit restores do not. */
  private readonly startedBigQueryJobs = new Set<string>()
  private rememberStartedBigQueryJob(project: string, jobId: string): void {
    if (!project || !jobId) return
    const key = `${project.toLowerCase()}:${jobId}`
    if (this.startedBigQueryJobs.has(key)) return
    this.startedBigQueryJobs.add(key)
    if (this.startedBigQueryJobs.size > 10_000) {
      const oldest = this.startedBigQueryJobs.values().next().value
      if (oldest !== undefined) this.startedBigQueryJobs.delete(oldest)
    }
  }
  private readonly reattachWaiting = new Set<string>()
  /** Each tab's job key as last seen, so its records go when it closes (the document is gone by then). */
  private readonly jobKeys = new Map<string, string>()
  /** Runs whose job was left running or cancelled by a session end: they keep no job references when they settle. */
  private readonly forgotten = new Set<string>()
  private readonly txnWarningTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly txnWarnedOpenedAt = new Map<string, number>()
  /** Shows that BigQuery jobs were left running, with their ids to copy (no tab follows them any more). Set by the workbench. */
  notifyJobs?: (text: string, jobIds: readonly string[]) => void
  /** BigQuery: the dry-run estimate in bytes of exactly `sql` (BigQueryCostService), kept with a run for the job prompt. */
  estimateOf?: (tabId: string, sql: string, slice?: import('../bigquery/BigQueryParameterService').BigQueryParameterSliceContext, prebuiltParams?: Extract<import('../bigquery/BigQueryParameterService').BuiltParametersResult, { readonly ok: true }>) => number | undefined
  /** BigQuery: builds session-only query parameter payloads (never persisted); returns an error when mixed-mode or invalid. */
  bigQueryParametersForSql?: (tabId: string, sql: string, slice?: import('../bigquery/BigQueryParameterService').BigQueryParameterSliceContext, exact?: true) => import('../bigquery/BigQueryParameterService').BuiltParametersResult
  /** BigQuery: invoked when Execute is blocked due to unset, mixed-mode, or invalid parameter values (opens the ParameterPopover). */
  onBigQueryParametersBlocked?: (tabId: string, error: string, parameterKey?: string) => void
  /** Optional hook called after each completed/failed/cancelled SQL execution to record local query history. */
  onQueryRecorded?: (record: QueryHistoryRecordInput, stored?: (entryId: string) => void) => void
  constructor(private documents: DocumentService, private api: QueryApi, private getConnection: (id: string) => QueryConnection | undefined, private events: EventBus,
    private results: MultiResultsSink, private now: () => number = () => Date.now(), private wait: (ms: number) => Promise<void> = ms => new Promise(resolve => { setTimeout(resolve, ms) }),
    private settings: () => SettingsValues = () => defaultSettings, private retainedPlans?: RetainedPlansService,
    private isEstimateOnScreen: (tabId: string, requestId: string) => boolean = () => false) {
    super({})
    this.subscription = events.subscribe(event => {
      if (event.type === 'session.ended') this.sessionEnded(event.tabId)
      if (event.type === 'documents.closed') {
        const gated = this.gated.get(event.tabId)
        if (gated) this.stopGated(event.tabId, gated.queryId)
        // No tab will re-attach to a closed tab's jobs: their records go (a quit keeps them, since it closes no tab).
        const key = this.jobKeys.get(event.tabId)
        this.jobKeys.delete(event.tabId)
        this.requestedAttach.delete(event.tabId)
        if (key) void this.api.dropJobRecords?.(key).catch(() => {})
        this.attachTried.delete(event.tabId); this.passedOver.delete(event.tabId); this.heldBySession.delete(event.tabId); this.detachedHere.delete(event.tabId); this.heldHere.delete(event.tabId); this.statistics.reset(event.tabId); this.sources.delete(event.tabId); this.executionVersions.delete(event.tabId); this.sends.delete(event.tabId); this.locations.delete(event.tabId); this.namesChanged.delete(event.tabId); this.clearTxnWarningTimer(event.tabId); this.txnWarnedOpenedAt.delete(event.tabId) }
      if (event.type === 'query.outputSelected') this.selectEstimateView(event.tabId, event.view)
    })
  }
  /** Keep an independent estimate when the ordinary results close, without requesting an output reveal. */
  selectEstimateView(tabId: string, view: OutputViewName): void {
    const state = this.getSnapshot()[tabId]
    if (state?.estimated && state.estimated.view !== view)
      this.update(tabId, { ...state, estimated: { ...state.estimated, view } })
  }
  /** The location of a BigQuery query's session, while it has one Varia knows of. */
  sessionLocation(id: string): string | undefined { return this.locations.get(id) }
  /** Whether a table name without its project may mean another table in this BigQuery query's session than the tab's project and
   *  dataset say, by what its runs sent or because the session was adopted from a job. */
  sessionNamesChanged(id: string): boolean { return this.namesChanged.has(id) }
  /** Appends a line to the query's Messages at once, outside any execution (a messages-only view when no results are open). */
  addSessionMessage(tabId: string, text: string, kind: 'info' | 'error' = 'info', direct = false): void {
    if (!this.disposed && this.documents.get(tabId)) this.results.addMessage?.(tabId, text, kind, direct)
  }
  /** Shows a BigQuery close's note: in the query's Messages while it is open, else as a notification naming it (`name`,
   *  since a closed query has none left to read), so a commit that did not happen is never unseen. */
  sessionNote(tabId: string, note: SessionCloseNote, name?: string, direct = false): void {
    const document = this.documents.get(tabId), text = sessionCloseNoteText(name ?? document?.name ?? 'A query', note)
    if (document) this.addSessionMessage(tabId, text, note.code === 'sessionExpired' ? 'info' : 'error', direct)
    else this.notify?.(text)
  }
  /** Asks before a BigQuery query's dataset moves its session to another location: true for Switch. */
  async confirmLocationSwitch(tabId: string, location: SessionLocationSwitch): Promise<boolean> {
    const document = this.documents.get(tabId)
    if (!document || this.disposed) return false
    const response = await this.api.confirmSessions({ action: 'switchLocation', tabs: [{ name: document.name.slice(0, sessionPromptLimits.name), transactions: 0, running: false, provider: 'bigquery' }], location })
    if (!response.ok) throw new Error(response.error)
    return !this.disposed && response.value === 'proceed'
  }
  setCostGate(gate: CostGate): void { this.costGate = gate }
  setSafetyGate(gate: SafetyGate): void { this.safetyGate = gate }
  /** `revealed`: the caller puts the caret on the first statement itself, so Next goes on to the second. */
  setReadOnlyBlocked(tabId: string, statements: readonly ClassifiedStatement[], summary: string, revealed = false): void {
    if (this.disposed || !this.documents.get(tabId)) return
    const current = this.getSnapshot()[tabId]
    const at = Math.max(this.now(), (current?.readOnlyBlocked?.at ?? -1) + 1, this.lastReadOnlyBlockedAt + 1)
    this.lastReadOnlyBlockedAt = at
    this.update(tabId, {
      ...current,
      readOnlyBlocked: {
        revision: this.documents.revision(tabId),
        statements,
        summary,
        cursor: revealed && statements.length > 1 ? 1 : 0,
        at
      }
    })
  }
  clearReadOnlyBlocked(tabId: string): void {
    const current = this.getSnapshot()[tabId]
    if (!current?.readOnlyBlocked) return
    const { readOnlyBlocked: _cleared, ...rest } = current
    if (Object.values(rest).some(value => value !== undefined)) this.update(tabId, rest)
    else {
      const next = { ...this.getSnapshot() }
      delete next[tabId]
      this.publish(next)
    }
  }
  nextReadOnlyBlockedStatement(tabId: string): ClassifiedStatement | undefined {
    const current = this.getSnapshot()[tabId]
    const blocked = current?.readOnlyBlocked
    if (!blocked?.statements.length) return undefined
    const index = blocked.cursor % blocked.statements.length
    const target = blocked.statements[index]!
    const nextCursor = (index + 1) % blocked.statements.length
    this.update(tabId, { ...current, readOnlyBlocked: { ...blocked, cursor: nextCursor, shown: index } })
    this.documents.revealLine(tabId, target.startLine, blocked.revision)
    return target
  }
  /** Whether the tab's run is still in its pre-dispatch estimate or prompt gate (nothing sent yet). */
  isGated(tabId: string): boolean { const running = this.getSnapshot()[tabId]?.running; return !!running && this.gated.get(tabId)?.queryId === running.queryId }
  /** Reserves a multi-target tab in a reactive pre-dispatch `running` state (without bumping `executionVersions`) while
   *  async dry-runs or prompts run, so `queryRunning` turns on, Execute morphs to Cancel, and Cancel/close/dispose abort it. */
  beginMultiGate(tabId: string): AbortSignal | undefined {
    if (this.disposed || this.documents.getSnapshot().busy || this.isRunning(tabId)) return undefined
    const document = this.documents.get(tabId)
    if (!document || !isQueryDocument(document) || !document.multiMode) return undefined
    const queryId = crypto.randomUUID()
    const stop = new AbortController()
    const before = withoutEstimate(this.getSnapshot()[tabId])
    const connectionIds = [...new Set(
      (document.multiTargets ?? [])
        .filter(target => target.enabled && !!target.connectionId && isLiveConnection(this.getConnection(target.connectionId)))
        .map(target => target.connectionId!)
    )]
    this.gated.set(tabId, { queryId, stop, before })
    this.update(tabId, {
      ...estimateDuringGate(this.getSnapshot()[tabId]),
      running: {
        queryId,
        connectionId: connectionIds[0] ?? '',
        ...connectionIds.length ? { connectionIds } : {},
        multi: true,
        gated: true,
        startedAt: this.now()
      }
    })
    return stop.signal
  }
  /** Releases an active pre-dispatch gate; when `restore` is true (default), aborts its signal and restores the prior state. */
  endMultiGate(tabId: string, restore = true, signal?: AbortSignal): void {
    const gated = this.gated.get(tabId)
    if (!gated || (signal && gated.stop.signal !== signal)) return
    if (restore) {
      this.stopGated(tabId, gated.queryId)
      return
    }
    this.gated.delete(tabId)
    const current = this.getSnapshot()[tabId]
    if (current?.running?.queryId === gated.queryId) {
      const { running: _running, estimated: _estimated, ...rest } = current
      const next = { ...this.getSnapshot() }
      if (Object.keys(rest).length) next[tabId] = rest
      else delete next[tabId]
      this.publish(next)
    }
  }
  private stopGated(tabId: string, queryId: string): boolean {
    const gated = this.gated.get(tabId)
    if (gated?.queryId !== queryId) return false
    this.gated.delete(tabId)
    this.runEvidence?.invalidate(tabId)
    gated.stop.abort()
    const current = this.getSnapshot()[tabId]
    if (current?.running?.queryId === queryId) {
      const next = { ...this.getSnapshot() }
      if (!this.documents.get(tabId)) {
        delete next[tabId]
      } else {
        // As it was, but with the session as it is now: one that ended while the run waited stays ended.
        const { session, bigQuerySession, resettingBigQuery, transaction, readOnlyBlocked } = current
        const now: QueryState = {
          ...estimateDuringGate(current),
          ...session ? { session } : {},
          ...bigQuerySession ? { bigQuerySession } : {},
          ...resettingBigQuery ? { resettingBigQuery } : {},
          ...transaction ? { transaction } : {},
          ...readOnlyBlocked ? { readOnlyBlocked } : {}
        }
        const kept = gated.before ? withoutResetMark(gated.before) : undefined
        const restored = kept ? { ...withoutSession(kept), ...now } : Object.keys(now).length ? now : undefined
        if (restored) next[tabId] = restored
        else delete next[tabId]
      }
      this.publish(next)
      this.scheduleTxnWarning(tabId, next[tabId]?.transaction)
    }
    return true
  }
  isRunning(id: string): boolean { return !!this.getSnapshot()[id]?.running }
  /** Monotonic per-tab counter incremented on every execution start (stays constant across cancel and completion). */
  executionVersion(id: string): number { return this.executionVersions.get(id) ?? 0 }
  private bumpExecutionVersion(tabId: string): number {
    const version = this.executionVersion(tabId) + 1
    this.executionVersions.set(tabId, version)
    return version
  }
  private startSingle(tabId: string, start: () => Promise<void>): Promise<void> {
    const before = this.getSnapshot()
    const version = this.bumpExecutionVersion(tabId)
    // Retire previous results before capturing a new origin. A listener may start a newer run or close the tab.
    this.runEvidence?.invalidate(tabId)
    if (this.disposed || this.executionVersion(tabId) !== version) return Promise.resolve()
    const run = start()
    if (this.disposed || this.executionVersion(tabId) !== version) return run
    this.runs.set(tabId, run)
    // Normally the running state notifies version observers. Whitespace or blocked parameters can
    // return before that point. Register this run first, since a listener may start a newer one.
    if (this.getSnapshot() === before) this.publish(before)
    return run.finally(() => { if (this.runs.get(tabId) === run) this.runs.delete(tabId) })
  }
  /** The tab's job key, given now when it has none: main records its BigQuery jobs under it. */
  private jobKeyOf(tabId: string): string {
    const key = this.documents.get(tabId)?.jobKey ?? crypto.randomUUID()
    if (!this.documents.get(tabId)?.jobKey) this.documents.update(tabId, { jobKey: key })
    this.jobKeys.set(tabId, key)
    return key
  }
  private attachKey(job: TabJob, connection: QueryConnection): string { return `${jobIdentity(job)}@${connection.id}:${connection.generation}` }
  /** A detached job only holds the session's queue and reads no results. */
  private attachRequest(tabId: string, queryId: string, connectionId: string, jobKey: string, job: TabJob,
    options: { maxRows: number; maxResultSets: number; residence?: 'automatic' | 'memory' | 'windowed'; windowCacheMiB?: number; prices?: boolean }, owned = false) {
    return this.api.attach!({
      connectionId, sessionId: tabId, queryId, jobKey, jobId: job.jobId, project: job.project, ...job.location ? { location: job.location } : {},
      maxRows: options.maxRows, maxResultSets: Math.max(1, options.maxResultSets), adoptSession: job.adopt !== false, transaction: job.transaction,
      ...job.detached ? { detached: true } : {}, ...options.residence ? { residence: options.residence } : {},
      ...options.windowCacheMiB ? { windowCacheMiB: options.windowCacheMiB } : {}, ...options.prices === false ? { prices: false } : {},
      ...owned ? { owned: true } : {}
    })
  }
  /**
   * A restored BigQuery tab's jobs (hot exit, Reload Window, AutoRecover): held until its connection is live, then
   * re-attached. A running job of a tab that cannot connect now says so in its Messages, so it is never unseen.
   */
  restoreJobs(tabId: string, jobs: readonly TabJob[], origin: 'restore' | 'jobHistory' = 'restore'): void {
    const document = this.documents.get(tabId)
    if (this.disposed || !document || !jobs.length) return
    if (document.jobKey) this.jobKeys.set(tabId, document.jobKey)
    const state = this.getSnapshot()[tabId], known = new Set(state?.jobs?.map(jobIdentity))
    const added = jobs.filter(job => !known.has(jobIdentity(job)))
    const connection = document.connectionId && this.getConnection(document.connectionId)
    this.requestedAttach.delete(tabId)
    if (origin === 'jobHistory' && added.length === 1 && this.api.attach && connection && this.canExecute(tabId))
      this.requestedAttach.set(tabId, this.attachKey(added[0], connection))
    this.update(tabId, { ...state, jobs: [...state?.jobs ?? [], ...added] })
    const running = jobs.filter(job => job.state === 'running' && !job.detached)
    if (running.length && !this.connected(tabId)) this.addSessionMessage(tabId, restoredJobRunning(running.map(job => job.jobId)), 'info', origin === 'jobHistory')
    this.reattach()
  }
  /**
   * Re-attaches each tab holding jobs it does not follow, once its BigQuery connection is live and it runs nothing: the
   * newest job, which opens its results; older ones stay as references (finished ones are dropped). Each job is tried once per
   * connection generation, so a failed re-attach waits for the next connect. The workbench calls this when connections
   * or tabs change; a run that keeps jobs calls it as it ends.
   */
  reattach(): void {
    if (this.disposed || !this.api.attach) return
    for (const [tabId, state] of Object.entries(this.getSnapshot())) {
      if (!state.jobs?.length || state.running) continue
      // A run that just ended is still settling: look again once it has.
      const settling = this.runs.get(tabId)
      if (settling) { if (!this.reattachWaiting.has(tabId)) { this.reattachWaiting.add(tabId); void settling.finally(() => { this.reattachWaiting.delete(tabId); this.reattach() }) } continue }
      if (!this.canExecute(tabId)) continue
      const document = this.documents.get(tabId), connection = document?.connectionId ? this.getConnection(document.connectionId) : undefined
      if (!connection || connection.providerId !== 'bigquery' || !isQueryDocument(document)) continue
      const tried = this.attachTried.get(tabId) ?? new Map<string, number>()
      const passed = this.passedOver.get(tabId)
      const job = [...state.jobs].reverse().find(candidate => !tried.has(this.attachKey(candidate, connection)) && !passed?.has(jobIdentity(candidate)))
      const requested = this.requestedAttach.get(tabId)
      this.requestedAttach.delete(tabId)
      if (!job) continue
      // Only the newest job is re-attached: an attach releases the tab's results, so an older one would replace the newest's.
      // Older finished jobs are dropped; older running ones (in another session, since a session runs one job at a time)
      // stay with the tab as references its prompt asks about, cancelled from their records (session.cancelRestoredJobs).
      const generation = `@${connection.id}:${connection.generation}`
      if ([...tried].some(([key, createdAt]) => key.endsWith(generation) && createdAt > job.createdAt)) {
        const older = state.jobs.filter(candidate => !tried.has(this.attachKey(candidate, connection)))
        for (const candidate of older) tried.set(this.attachKey(candidate, connection), candidate.createdAt)
        this.attachTried.set(tabId, tried)
        // On every later connection too (Reconnect, a backend restart): an attach would replace the tab's results.
        this.passedOver.set(tabId, new Set([...passed ?? [], ...older.map(jobIdentity)].slice(-sessionPromptLimits.jobIds * 8)))
        const kept = state.jobs.filter(candidate => !older.includes(candidate) || candidate.state === 'running')
        if (kept.length !== state.jobs.length) { const { jobs: _jobs, ...rest } = state; this.update(tabId, kept.length ? { ...rest, jobs: kept } : rest) }
        continue
      }
      tried.set(this.attachKey(job, connection), job.createdAt)
      this.attachTried.set(tabId, tried)
      const attachOrigin: 'jobHistory' | 'recover' | 'restore' = requested === this.attachKey(job, connection)
        ? 'jobHistory'
        : this.startedBigQueryJobs.has(`${job.project.toLowerCase()}:${job.jobId}`)
          ? 'recover'
          : 'restore'
      void this.startSingle(tabId, () => this.run(tabId, undefined, job, attachOrigin))
    }
  }
  /** Whether the tab holds a job `reattach` would still take over on its BigQuery connection (one not tried there, not
   *  passed over): a new run first would have its results and session replaced once that job re-attaches. */
  holdsUnattachedJobs(tabId: string): boolean {
    // Without an attach, reattach() never takes a job over, so none may hold Execute back.
    if (!this.api.attach) return false
    const state = this.getSnapshot()[tabId], document = this.documents.get(tabId)
    const connection = document?.connectionId ? this.getConnection(document.connectionId) : undefined
    if (!state?.jobs?.length || !connection || connection.providerId !== 'bigquery') return false
    const tried = this.attachTried.get(tabId), passed = this.passedOver.get(tabId)
    return state.jobs.some(job => !tried?.has(this.attachKey(job, connection)) && !passed?.has(jobIdentity(job)))
  }
  /** Idle BigQuery sessions whose end failed: a notification, since their tabs may be gone. */
  failedAborts(count: number, retried = true): void { if (!this.disposed && count > 0) this.notify?.(failedAbortsText(count, retried)) }
  /** The ids of the BigQuery jobs the tab holds: its running request's, then those it holds without following. */
  private heldJobIds(tabId: string): string[] {
    const state = this.getSnapshot()[tabId]
    return [...new Set([...state?.running?.jobId && !state.running.finished ? [state.running.jobId] : [], ...state?.jobs?.filter(job => job.state === 'running').map(job => job.jobId) ?? []])]
  }
  /**
   * A query's session ended as the prompt planned (DocumentService.endSession). A job left running is no tab's any more:
   * the tab forgets it, its records go, and a notification shows its id to copy. A cancelled job is forgotten too.
   */
  sessionClosed(tabId: string, planned: SessionPlanEntry | undefined): void {
    // A session ended with a commit or rollback beside jobs left running outside it: its jobs are left as Leave leaves them.
    const entry = planned === 'leaveCommit' || planned === 'leaveRollback' ? 'leave' : planned
    if (this.disposed || (entry !== 'leave' && entry !== 'cancelJob')) return
    this.requestedAttach.delete(tabId)
    const ids = this.heldJobIds(tabId), state = this.getSnapshot()[tabId]
    const running = !!state?.running && state.running.kind !== 'estimate' && state.running.kind !== 'parse'
    if (running) this.forgotten.add(state!.running!.queryId)
    if (state?.jobs) { const { jobs: _jobs, ...rest } = state; this.update(tabId, rest) }
    const key = this.documents.get(tabId)?.jobKey ?? this.jobKeys.get(tabId)
    const name = this.documents.get(tabId)?.name ?? 'A query'
    // Jobs the tab holds without running them (a restored tab not connected, or an older job not re-attached): the
    // backend's session knows none of them, so main cancels them from their records first. A job this backend's session
    // left running on a connected tab is the session's own, which the backend cancels with the session; so is the running
    // request's. A restored detached job whose re-attach failed is in no session here: main cancels it too.
    const connected = this.connected(tabId), connectionId = this.documents.get(tabId)?.connectionId, connection = connectionId ? this.getConnection(connectionId) : undefined
    const here = this.detachedHere.get(tabId)
    const heldHere = this.heldHere.get(tabId)
    const sessionOwn = (job: TabJob) => connected && !!connection && !!(job.detached ? here : heldHere)?.has(this.attachKey(job, connection))
    const targets = (state?.jobs ?? []).filter(job => job.state === 'running' && job.jobId !== state?.running?.jobId && !sessionOwn(job)).map(job => job.jobId)
    if (entry === 'cancelJob' && targets.length && key && this.api.cancelRestoredJobs) {
      const cancelling = this.cancelRestored(name, key, targets)
      this.restoredCancels.add(cancelling)
      void cancelling.finally(() => this.restoredCancels.delete(cancelling))
      return
    }
    if (key) void this.api.dropJobRecords?.(key).catch(() => {})
    if (entry === 'leave' && ids.length) {
      const name = this.documents.get(tabId)?.name ?? 'A query'
      this.notifyJobs?.(`${name}: ${ids.length === 1 ? `BigQuery job ${ids[0]} was` : `BigQuery jobs ${ids.join(', ')} were`} left running. Find ${ids.length === 1 ? 'it' : 'them'} in BigQuery's job history.`, ids)
    }
  }
  /** Cancels a tab's recorded jobs through main, then forgets its records; what could not be cancelled is shown by id. */
  /** Cancels through main still under way settled; whether any said something (a quit stops so it can be read). */
  async restoredCancelsSettled(): Promise<boolean> {
    return (await Promise.all([...this.restoredCancels])).some(Boolean)
  }
  private async cancelRestored(name: string, key: string, targets: readonly string[]): Promise<boolean> {
    let failed: string[], said = false
    try {
      const response = await this.api.cancelRestoredJobs!([key])
      // Main cancels every running record under the key; only the jobs the backend did not cancel itself are reported.
      // A held job main has no record of (a deleted connection's, its records dropped) was not cancelled either.
      const known = response.ok ? new Set([...response.value.uncancellable, ...response.value.jobs.map(job => job.jobId)]) : undefined
      failed = response.ok ? [...response.value.uncancellable, ...response.value.jobs.filter(job => !job.cancelled).map(job => job.jobId)].filter(id => targets.includes(id)).concat(targets.filter(id => !known!.has(id))) : []
      // A commit before the cancel, an unknown outcome or a session not ended: never unseen.
      if (response.ok && !this.disposed) for (const text of cancelNotesText(name, response.value.jobs.filter(job => targets.includes(job.jobId)))) { this.notify?.(text); said = true }
      if (!response.ok && !this.disposed) { this.notify?.(`${name}: its BigQuery jobs could not be canceled. ${response.error}`); said = true }
    } catch { failed = [] }
    // Main dropped the records it read for the cancel (what could not be cancelled stays in BigQuery's job history); a
    // job the tab started meanwhile keeps its record.
    if (failed.length) said = true
    if (failed.length && !this.disposed) this.notifyJobs?.(`${name}: ${failed.length === 1 ? `BigQuery job ${failed[0]} could not be canceled` : `BigQuery jobs ${failed.join(', ')} could not be canceled`}. Cancel ${failed.length === 1 ? 'it' : 'them'} in BigQuery's job history.`, failed)
    return said
  }
  /**
   * After a restore: running jobs no open tab (or AutoRecover copy) will re-attach to are asked about once, in main's box.
   * The outcome's failures are shown by id to copy; Show in Job History's jobs go to `show`, by project.
   */
  async reviewJobsWithoutTab(api: Partial<Pick<VariaApi, 'reviewJobsWithoutTab'>>, show?: (projects: NonNullable<JobsWithoutTabReview['show']>) => void, liveProjects: () => readonly string[] = () => []): Promise<void> {
    if (this.disposed || !api.reviewJobsWithoutTab) return
    const keys = [...new Set(this.documents.getSnapshot().documents.flatMap(document => isQueryDocument(document) && document.jobKey ? [document.jobKey] : []))]
    let review
    try { const response = await api.reviewJobsWithoutTab({ keys, liveProjects: [...liveProjects()] }); if (!response.ok) return; review = response.value } catch { return }
    if (review?.answer === 'show' && review.show?.length && !this.disposed) { show?.(review.show); return }
    if (!review || review.answer !== 'cancel' || !review.cancel || this.disposed) return
    for (const text of cancelNotesText('BigQuery', review.cancel.jobs)) this.notify?.(text)
    const failed = [...review.cancel.uncancellable, ...review.cancel.jobs.filter(job => !job.cancelled).map(job => job.jobId)]
    if (failed.length) this.notifyJobs?.(`${failed.length === 1 ? `BigQuery job ${failed[0]} could not be canceled` : `BigQuery jobs ${failed.join(', ')} could not be canceled`}. Cancel ${failed.length === 1 ? 'it' : 'them'} in BigQuery's job history.`, failed)
  }
  /** Whether the run a tab shows is a BigQuery job, which the session prompt offers to leave running. A run still in its
   *  estimate or cost prompt sent nothing, and Preview Rows reads a table without a job: both are stopped like any query. */
  runsJob(id: string): boolean {
    const document = this.documents.get(id), connection = document?.connectionId ? this.getConnection(document.connectionId) : undefined, running = this.getSnapshot()[id]?.running
    if (!running || !isQueryDocument(document) || document?.multiMode || (connection ? connection.providerId !== 'bigquery' : document?.provider !== 'bigquery')) return false
    return running.kind !== 'estimate' && running.kind !== 'parse' && running.kind !== 'preview' && !running.finished && !this.isGated(id)
  }
  /**
   * Whether the tab holds a BigQuery job (docs/bigquery.md, The prompt): its query or re-attach runs, it holds job references
   * not yet attached, or a detached job the backend still sees running (`query.session.state`'s `job`, read now). A read that
   * fails falls back to the tab's own references, so such a tab is asked about its job.
   */
  async holdsJob(id: string): Promise<boolean> {
    const document = this.documents.get(id), connection = document?.connectionId ? this.getConnection(document.connectionId) : undefined
    // Multi-server and cross-engine runs never detach or hold persistent BigQuery jobs: Close/Disconnect/Quit always cancel via query.cancel.
    if (!isQueryDocument(document) || document?.multiMode || (connection ? connection.providerId !== 'bigquery' : document?.provider !== 'bigquery')) return false
    const state = this.getSnapshot()[id]
    if (this.runsJob(id)) return true
    // A finished job's reference waits only for its results: nothing to cancel or leave running.
    const jobs = (state?.jobs ?? []).filter(job => job.state === 'running')
    if (!jobs.length) return false
    const heldHere = this.heldHere.get(id)
    if (jobs.some(job => !job.detached && !(connection && heldHere?.has(this.attachKey(job, connection)))) || !this.connected(id)) return true
    try {
      const response = await this.api.querySessionState(id)
      if (!response.ok || response.value.job === undefined) return true
      if (response.value.job === 'running') return true
      // The backend saw the detached jobs it left running end: those are held no more. A detached job it never held (a
      // restored one whose re-attach failed) is still the tab's.
      const current = this.getSnapshot()[id], here = this.detachedHere.get(id)
      if (current?.jobs?.length && connection) {
        const { jobs: _jobs, ...rest } = current, kept = current.jobs.filter(job => !(job.detached ? here : heldHere)?.has(this.attachKey(job, connection)))
        this.update(id, kept.length ? { ...rest, jobs: kept } : rest)
      }
      return !!this.getSnapshot()[id]?.jobs?.some(job => job.state === 'running')
    } catch { return true }
  }
  /** Prefer the execution that owns the job over a tab that merely holds its reference. */
  tabHoldingJob(jobId: string, project: string): JobHolder | undefined {
    const matches = (job: Pick<TabJob, 'project' | 'jobId'>) => job.jobId === jobId && job.project === project
    let held: JobHolder | undefined
    for (const [tabId, state] of Object.entries(this.getSnapshot())) {
      if (!this.documents.get(tabId)) continue
      const { running, summary, provenance } = state
      if (running?.jobId === jobId && running.jobProject === project) {
        if (!running.detached) return { tabId, queryId: running.queryId }
        held ??= { tabId }
      }
      if (summary?.job && matches(summary.job) && summary.status !== 'detached' && provenance)
        return { tabId, queryId: provenance.queryId }
      if (state.jobs?.some(matches)) {
        if (state.heldOutputJob && matches(state.heldOutputJob) && provenance) return { tabId, queryId: provenance.queryId }
        held ??= { tabId }
      }
    }
    return held
  }
  isConnectionRunning(id: string): boolean {
    return Object.values(this.getSnapshot()).some(state => state.running?.connectionId === id || !!state.running?.connectionIds?.includes(id))
  }
  /** Never map a generated line into a source editor. Keep only the bounded dependency spans while
   * results live, then reconstruct on explicit navigation against the unchanged source revision. */
  revealGeneratedLine(tabId: string, queryId: string, line: number): boolean {
    const source = this.sources.get(tabId), generated = source?.generated
    if (!generated || source.queryId !== queryId) return false
    const model = this.documents.getModel(tabId)
    if (model && !model.isDisposed() && this.sourceLine(tabId, queryId, line) === line) {
      const preview = buildCtePreview(generated.provider, model.getValue(), generated.anchor, generated.rows)
      if (preview) this.showGeneratedLine?.({ line, sql: preview.sql, title: 'Preview CTE ' + generated.anchor.name, target: generated.target })
    }
    return true
  }

  /** A location from this exact execution while the submitted document is still unchanged. */
  sourceLine(tabId: string, queryId: string, line: number | undefined, dialect?: ProviderId): number | undefined {
    const source = this.sources.get(tabId), model = this.documents.modelFor(tabId, dialect)
    return source?.queryId === queryId && model && source.revision === this.documents.revision(tabId) && Number.isSafeInteger(line) && line! > 0 && line! <= (source.generated?.lines ?? model.getLineCount()) ? line : undefined
  }
  canRunCte(id: string): boolean {
    if (!this.canExecute(id) || !this.safetyGate || !this.api.classifySafety) return false
    const doc = this.documents.get(id), state = this.getSnapshot()[id]
    // An unknown transaction can have a reported count of zero.
    return !!doc?.connectionId && !doc.multiMode && !state?.transaction &&
      (doc.provider !== 'bigquery' || !!(this.costGate && this.statementEstimate && this.bigQueryParametersForSql))
  }

  canExecute(id = this.documents.getSnapshot().activeId): boolean {
    if (this.disposed || this.documents.getSnapshot().busy || this.isRunning(id)) return false
    const document = this.documents.get(id)
    if (!document || !isQueryDocument(document)) return false
    if (document.multiMode) {
      const enabled = (document.multiTargets ?? []).filter(target => target.enabled)
      const isLive = (connectionId: string | undefined) => !!connectionId && isLiveConnection(this.getConnection(connectionId))
      if (document.multiMode === 'cross') {
        return enabled.some(target => target.provider === 'sqlserver' && isLive(target.connectionId))
          && enabled.some(target => target.provider === 'bigquery' && isLive(target.connectionId))
      }
      return enabled.some(target => isLive(target.connectionId))
    }
    const connection = document.connectionId ? this.getConnection(document.connectionId) : undefined
    return isLiveConnection(connection)
  }
  /**
   * Reads the open transaction of an idle query's session from the backend (query.session.state), as SSMS asks its
   * session when a query window closes or disconnects. A query without a live connection, or whose session is gone (never
   * opened, closed, lost, or ended with the backend), has nothing open; a lost one makes the query's next execution say
   * that it runs in a new session, since the user may keep the query. Anything else that keeps the count from being read
   * (SET options that keep the SELECT from executing, a session still busy, no answer in time) may hold one.
   */
  async transactionState(id: string): Promise<TransactionState> {
    if (!this.connected(id)) return nothingOpen
    try {
      const response = await this.api.querySessionState(id)
      if (response.ok) return response.value.checked ? { transactions: response.value.transactionCount } : mayBeOpen
      if (!sessionGone.has(response.code)) return mayBeOpen
      if (response.code === 'SESSION_LOST' || response.code === 'SESSION_CLOSED') this.sessionEnded(id)
      if (response.code === 'SESSION_LOST' && this.documents.get(id) && !this.documents.get(id)?.sessionNotice) this.documents.update(id, { sessionNotice: 'lost' })
      return nothingOpen
    } catch { return mayBeOpen }
  }
  /** Teardown may still need to inspect an existing session while its connection is disconnecting. */
  private connected(id: string): boolean {
    // Only a query has a session: a table designer's connection is not one to read.
    const document = this.documents.get(id), connectionId = isQueryDocument(document) ? document?.connectionId : undefined, connection = connectionId ? this.getConnection(connectionId) : undefined
    return !this.disposed && !!connection && !connection.lost
  }
  /**
   * The names of this window's queries on `connectionId` in `database` that are running or may hold an open transaction,
   * read from their sessions a few at a time within `stateBudgetMs` (one not read by then may hold one), for a prompt that
   * closes the database's connections and so rolls them back (critic A7). Names compare without case.
   */
  async transactionTabs(connectionId: string, database: string): Promise<string[]> {
    const wanted = database.toLowerCase()
    const snapshot = this.getSnapshot()
    const tabs: { readonly id: string; readonly name: string; readonly multi: boolean; open: boolean }[] = []
    for (const document of this.documents.getSnapshot().documents) {
      if (!isQueryDocument(document)) continue
      if (document.multiMode) {
        const running = snapshot[document.id]?.running
        if (!running?.connectionIds?.includes(connectionId)) continue
        const matches = (document.multiTargets ?? []).some(target => target.connectionId === connectionId && target.database.toLowerCase() === wanted)
        if (matches) tabs.push({ id: document.id, name: document.name, multi: true, open: true })
        continue
      }
      if (document.connectionId === connectionId && document.database.toLowerCase() === wanted) {
        tabs.push({ id: document.id, name: document.name, multi: false, open: this.isRunning(document.id) || this.connected(document.id) })
      }
    }
    const reads = tabs.filter(tab => !tab.multi && tab.open && !this.isRunning(tab.id))
    if (reads.length) {
      let expired = false
      const reading = (async () => {
        for (let next = 0; next < reads.length && !expired; next += sessionRequests)
          await Promise.all(reads.slice(next, next + sessionRequests).map(async tab => { const state = await this.transactionState(tab.id); if (!expired) tab.open = state.transactions > 0 || !!state.unchecked }))
      })()
      await Promise.race([reading, this.wait(stateBudgetMs)])
      expired = true
    }
    return tabs.filter(tab => tab.open).map(tab => tab.name)
  }
  /**
   * The names of the open query tabs among `ids`, in tab order. A query's session id is its tab's id, so the backend, which sees
   * each session's transactions on the server, says which tabs hold one in a database (A7: Delete Object names them), whatever
   * database the tab is in.
   */
  tabNames(ids: readonly string[]): string[] {
    const wanted = new Set(ids)
    return this.documents.getSnapshot().documents.filter(document => isQueryDocument(document) && wanted.has(document.id)).map(document => document.name)
  }
  /** Whether the idle query's session may hold a transaction (read now, as transactionState does). */
  async mayHaveTransaction(id: string): Promise<boolean> {
    const state = await this.transactionState(id)
    return state.transactions > 0 || !!state.unchecked
  }
  private update(id: string, state: QueryState): void { this.publish({ ...this.getSnapshot(), [id]: state }) }
  forget(id: string): void {
    this.requestedAttach.delete(id)
    this.sources.delete(id)
    this.executionVersions.delete(id)
    this.sends.delete(id)
    this.statistics.reset(id)
    if (!this.getSnapshot()[id]) return
    const next = { ...this.getSnapshot() }; delete next[id]; this.publish(next)
  }
  /** The tab's session ended (closed, or lost), and its transaction with it. */
  sessionEnded(id: string): void {
    this.requestedAttach.delete(id)
    this.statistics.sessionEnded(id)
    this.locations.delete(id)
    this.namesChanged.delete(id)
    this.clearTxnWarningTimer(id)
    this.txnWarnedOpenedAt.delete(id)
    const state = this.getSnapshot()[id]
    if (state?.session || state?.bigQuerySession || state?.transaction)
      this.update(id, { ...state, session: undefined, bigQuerySession: undefined, transaction: undefined })
  }
  private clearTxnWarningTimer(tabId: string): void {
    const timer = this.txnWarningTimers.get(tabId)
    if (timer !== undefined) { clearTimeout(timer); this.txnWarningTimers.delete(tabId) }
  }
  private scheduleTxnWarning(tabId: string, txn: TransactionIndicatorState | undefined): void {
    this.clearTxnWarningTimer(tabId)
    if (this.disposed || !txn || !hasActiveTransaction(txn, this.getConnection(txn.connectionId)?.providerId)) {
      if (!txn) this.txnWarnedOpenedAt.delete(tabId)
      return
    }
    if (this.getSnapshot()[tabId]?.running) return
    const minutes = this.settings()['queryExecution.sqlServer.openTransactionWarningMinutes']
    if (!minutes || minutes <= 0) return
    const openedAt = txn.tranOpenedAt ?? this.now()
    if (this.txnWarnedOpenedAt.get(tabId) === openedAt) return
    const delayMs = Math.max(0, openedAt + minutes * 60_000 - this.now())
    const timer = setTimeout(() => {
      this.txnWarningTimers.delete(tabId)
      if (this.disposed) return
      const snapshot = this.getSnapshot()[tabId]
      const current = snapshot?.transaction
      const doc = this.documents.get(tabId)
      if (!doc || snapshot?.running || !current || doc.connectionId !== current.connectionId || !this.connected(tabId)) return
      if (current.actionInFlight || !hasActiveTransaction(current, this.getConnection(current.connectionId)?.providerId)) return
      this.txnWarnedOpenedAt.set(tabId, openedAt)
      const age = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
      this.notify?.(current.tranState === 'unknown'
        ? `${doc.name} may hold an open transaction. Check the TXN indicator.`
        : `${doc.name} has held an open transaction idle for ${age}. Commit or roll back in the TXN indicator.`)
    }, delayMs)
    this.txnWarningTimers.set(tabId, timer)
  }
  /** Re-arms idle open-transaction warning timers after Tools › Options changes. */
  reconcileTransactionWarnings(): void {
    const snapshot = this.getSnapshot()
    for (const [tabId, state] of Object.entries(snapshot)) this.scheduleTxnWarning(tabId, state.transaction)
  }
  /** Lazily reads `SELECT @@TRANCOUNT, XACT_STATE()` on an idle tab session for the TXN popover or after closing database connections. */
  async inspectTransaction(tabId: string, reason?: 'databaseAction'): Promise<void> {
    const version = this.executionVersion(tabId), session = this.getSnapshot()[tabId]?.session
    const document = this.documents.get(tabId), connectionId = document?.connectionId
    if (!document || !connectionId || !this.connected(tabId) || this.isRunning(tabId)) return
    let response: ApiResult<import('../../../shared/contracts').SessionState>
    try { response = await this.api.querySessionState(tabId, { inspectXactState: true }) } catch { return }
    if (this.disposed || this.isRunning(tabId) || this.documents.get(tabId)?.connectionId !== connectionId || !this.connected(tabId)) return
    // An earlier probe must never clear a session a newer execution just opened on the same connection.
    if (version !== this.executionVersion(tabId) || session !== this.getSnapshot()[tabId]?.session) return
    if (!response.ok) {
      if (sessionGone.has(response.code)) {
        if (reason !== 'databaseAction') this.addSessionMessage(tabId, response.error, 'error', true)
        this.sessionEnded(tabId)
      }
      if (reason === 'databaseAction' && session && (response.code === 'SESSION_LOST' || response.code === 'SESSION_CLOSED')) {
        this.documents.update(tabId, { sessionNotice: 'lost' })
        this.addSessionMessage(tabId, 'This SQL session was closed. Any open transaction was rolled back.')
      }
      return
    }
    const state = this.getSnapshot()[tabId]
    if (!state) return
    const prev = state.transaction?.connectionId === connectionId ? state.transaction : undefined
    const value = response.value
    if (!value.checked) {
      if (prev) {
        const nextTxn: TransactionIndicatorState = { ...prev, xactState: value.xactState ?? prev.xactState, inspected: true }
        this.update(tabId, { ...state, transaction: nextTxn })
      }
      return
    }
    if (value.transactionCount === 0) {
      this.clearTxnWarningTimer(tabId)
      this.txnWarnedOpenedAt.delete(tabId)
      this.update(tabId, { ...state, transaction: undefined })
      return
    }
    const xactState = value.xactState ?? prev?.xactState ?? 'unknown'
    const tranState: TransactionStateKind = xactState === 'uncommittable' ? 'uncommittable' : 'open'
    const nextTxn: TransactionIndicatorState = {
      connectionId,
      tranCount: value.transactionCount,
      tranState,
      xactState,
      ...prev?.tranOpenedAt !== undefined ? { tranOpenedAt: prev.tranOpenedAt } : { tranOpenedAt: this.now() },
      inspected: true
    }
    this.update(tabId, { ...state, transaction: nextTxn })
    this.scheduleTxnWarning(tabId, nextTxn)
  }
  /** Executes Commit, Commit All, or Roll Back on an idle tab session. Resolves with an error sentence or undefined on success. */
  async executeTransactionAction(tabId: string, action: TransactionActionKind): Promise<string | undefined> {
    const document = this.documents.get(tabId), connectionId = document?.connectionId
    if (!document || !connectionId || !this.connected(tabId)) return 'The query is not connected.'
    if (this.isRunning(tabId)) return 'Wait for the query to finish before acting on its transaction.'
    if (document.readOnlyLock && (action === 'commit' || action === 'commitAll')) {
      const msg = 'Tab is Read-Only — Roll Back or unlock tab to commit'
      const current = this.getSnapshot()[tabId]
      const prevTxn = current?.transaction?.connectionId === connectionId ? current.transaction : undefined
      if (prevTxn) this.update(tabId, { ...current, transaction: { ...prevTxn, actionError: msg } })
      return msg
    }
    const actionFn = this.api.transactionAction
    if (!actionFn) return 'Transaction actions are unavailable.'
    const current = this.getSnapshot()[tabId]
    const prevTxn = current?.transaction?.connectionId === connectionId ? current.transaction : undefined
    if (prevTxn?.actionInFlight) return undefined
    const version = this.executionVersion(tabId)
    const pendingTxn: TransactionIndicatorState = prevTxn
      ? { ...prevTxn, actionInFlight: action, actionError: undefined }
      : { connectionId, tranCount: 0, tranState: 'unknown', xactState: 'unknown', actionInFlight: action }
    this.update(tabId, { ...current, transaction: pendingTxn })
    let response: Awaited<ReturnType<NonNullable<QueryApi['transactionAction']>>>
    try { response = await actionFn({ connectionId, sessionId: tabId, tabId, action }) } catch (failure) {
      const msg = errorText(failure)
      if (!this.disposed && this.documents.get(tabId)?.connectionId === connectionId) {
        const after = this.getSnapshot()[tabId]
        if (after?.transaction) {
          const updated = { ...after.transaction, actionInFlight: undefined, actionError: msg }
          this.update(tabId, { ...after, transaction: updated })
          this.scheduleTxnWarning(tabId, updated)
        }
      }
      return msg
    }
    if (this.disposed || this.documents.get(tabId)?.connectionId !== connectionId) return undefined
    const after = this.getSnapshot()[tabId]
    if (!response.ok) {
      if (sessionGone.has(response.code)) {
        // The chip disappears with the session. Keep the server's exact commit outcome in Messages,
        // even when a newer execution has already replaced the session that failed.
        this.addSessionMessage(tabId, response.error, 'error', true)
        if (version === this.executionVersion(tabId) || after?.transaction === pendingTxn) this.sessionEnded(tabId)
        return response.error
      }
      if (after?.transaction) {
        const error3930 = response.error.includes('3930')
        const updated: TransactionIndicatorState = {
          ...after.transaction,
          actionInFlight: undefined,
          actionError: response.error,
          ...error3930 ? { tranState: 'uncommittable' as const, xactState: 'uncommittable' as const } : {}
        }
        this.update(tabId, { ...after, transaction: updated })
        this.scheduleTxnWarning(tabId, updated)
      }
      return response.error
    }
    const result = response.value
    if (result.tranState === 'none' || result.tranCount === 0) {
      this.clearTxnWarningTimer(tabId)
      this.txnWarnedOpenedAt.delete(tabId)
      const nextBigQuery = after?.bigQuerySession?.connectionId === connectionId
        ? { connectionId, info: { ...after.bigQuerySession.info, transaction: 'none' as const } }
        : after?.bigQuerySession
      this.update(tabId, { ...after, transaction: undefined, ...nextBigQuery ? { bigQuerySession: nextBigQuery } : {} })
      return undefined
    }
    const nextTxn: TransactionIndicatorState = {
      connectionId,
      tranCount: result.tranCount,
      tranState: result.tranState,
      xactState: result.xactState,
      ...(result.tranOpenedAt ?? prevTxn?.tranOpenedAt) !== undefined ? { tranOpenedAt: result.tranOpenedAt ?? prevTxn?.tranOpenedAt } : {},
      inspected: true
    }
    this.update(tabId, { ...after, transaction: nextTxn })
    this.scheduleTxnWarning(tabId, nextTxn)
    return undefined
  }
  /**
   * Reset in the query bar: sets the tab's BigQuery session's @@dataset_project_id and @@dataset_id back to NULL, so the
   * tab's Dataset box applies again. Resolves with an error sentence, or undefined once the session reported back.
   */
  async resetBigQueryDefaults(tabId: string): Promise<string | undefined> {
    const document = this.documents.get(tabId), connectionId = document?.connectionId
    const reset = this.api.bigQueryResetSessionDefaults
    if (!document || !connectionId || !reset) return 'The query is not connected.'
    if (this.getSnapshot()[tabId]?.running) return 'Wait for the query to finish, then reset.'
    // A double click, or the palette while one is in flight: the first Reset answers for both.
    if (this.resetting.has(tabId)) return undefined
    this.resetting.add(tabId)
    this.update(tabId, { ...this.getSnapshot()[tabId], resettingBigQuery: true })
    let response: Awaited<ReturnType<NonNullable<QueryApi['bigQueryResetSessionDefaults']>>>
    try { response = await reset({ connectionId, sessionId: tabId }) } catch (failure) { return errorText(failure) } finally { this.resetDone(tabId) }
    if (this.disposed || this.documents.get(tabId)?.connectionId !== connectionId) return undefined
    if (!response.ok) {
      if (response.code === 'SESSION_CLOSED' || response.code === 'SESSION_LOST') this.sessionEnded(tabId)
      return response.error
    }
    const state = this.getSnapshot()[tabId]
    if (state) this.update(tabId, { ...state, bigQuerySession: { connectionId, info: response.value } })
    return undefined
  }
  private resetDone(tabId: string): void {
    this.resetting.delete(tabId)
    const state = this.getSnapshot()[tabId]
    if (!state?.resettingBigQuery) return
    const { resettingBigQuery: _done, ...rest } = state
    if (Object.values(rest).some(value => value !== undefined)) this.update(tabId, rest)
    else { const next = { ...this.getSnapshot() }; delete next[tabId]; this.publish(next) }
  }
  /** What Tools › Options and the connection's Advanced properties ask of an execution; `stopOnError` only when on. Rows
   *  are bounded by the backend's memory budget, and by Options' limit on rows kept when one is set (0 is none); with
   *  Discard results after execution none are kept. */
  private executionOptions(connection: QueryConnection) {
    const settings = this.settings()
    return {
      maxRows: settings['queryResults.grid.maxRows'], maxResultSets: settings['queryResults.grid.maxResultSets'],
      maxTextChars: settings['queryResults.grid.maxTextChars'], maxDocumentChars: settings['queryResults.grid.maxDocumentChars'], maxBinaryBytes: settings['queryResults.grid.maxBinaryBytes'],
      timeoutSeconds: connection.options?.advanced?.commandTimeout ?? settings['queryExecution.executionTimeout'],
      // Stop on error is SQL Server's (GO batches); a BigQuery query is one job, and main refuses the option for it.
      ...settings['queryExecution.stopOnError'] && connection.providerId !== 'bigquery' ? { stopOnError: true } : {},
      ...settings['queryExecution.sqlServer.openTransactionFallbackProbe'] && connection.providerId !== 'bigquery' ? { probeTransactionFallback: true } : {},
      ...settings['queryResults.grid.discardResults'] ? { discardResults: true } : {},
      // BigQuery: Options' cap goes with every job when the connection sets none (the backend prefers the connection's),
      // and Bytes only leaves the dollars out of Messages.
      ...connection.providerId === 'bigquery' && settings['queryExecution.bigQuery.maximumBytesBilled'] > 0 ? { maximumBytesBilled: settings['queryExecution.bigQuery.maximumBytesBilled'] * 2 ** 30 } : {},
      ...connection.providerId === 'bigquery' && settings['queryExecution.bigQuery.showCost'] === 'bytes' ? { prices: false } : {},
      // BigQuery: where results live and each windowed result's block cache (docs/bigquery.md, Residence); SQL Server refuses both.
      ...connection.providerId === 'bigquery' ? { residence: settings['queryResults.bigQuery.residence'], windowCacheMiB: settings['queryResults.bigQuery.windowCacheMiB'] } : {}
    }
  }
  private planContext(tabId: string, executionId: string, sql: string, startLine: number, startedAt: number, estimateMode?: EstimatedPlanMode, sqlScope?: 'document' | 'selection'): PlanExecutionContext {
    const document = this.documents.get(tabId)!, connection = this.getConnection(document.connectionId!)
    return Object.freeze({ executionId, tabId, name: document.name, file: document.file?.path,
      connectionId: document.connectionId!, server: connection?.server, database: document.database,
      sql, startLine, sqlScope: sqlScope ?? (sql === this.documents.getModel(tabId)?.getValue() ? 'document' : 'selection'), startedAt,
      includeActualPlan: !estimateMode && !!document.includeActualPlan, includeLivePlan: !estimateMode && !!document.includeLivePlan,
      ...estimateMode ? { estimateMode } : {} })
  }
  /** Refuses a Cross-Engine execution locally (zero IPC), logging clickable READ_ONLY_VIOLATION lines and focusing the first violation. */
  refuseReadOnly(tabId: string, violations: readonly ReadOnlyRefusalItem[]): void {
    if (this.disposed || !violations.length || !this.documents.get(tabId) || (this.isRunning(tabId) && !this.isGated(tabId)) || this.documents.getSnapshot().busy) return
    const gated = this.gated.get(tabId)
    if (gated && this.isGated(tabId)) {
      this.gated.delete(tabId)
      gated.stop.abort()
    }
    const queryId = crypto.randomUUID()
    const revision = this.documents.revision(tabId)
    this.sources.set(tabId, { queryId, revision })
    const messages: MessageEntry[] = violations.map(violation => ({
      text: `READ_ONLY_VIOLATION (Line ${violation.line}): ${violation.message}`,
      kind: 'error',
      line: violation.line,
      ...violation.dialect ? { dialect: violation.dialect } : {}
    }))
    this.results.begin(tabId, queryId)
    void this.results.finish(tabId, queryId, { error: messages[0]!.text, code: 'READ_ONLY_VIOLATION', messages })
    this.update(tabId, { error: messages[0]!.text })
    const first = violations[0]!
    if (this.follow(tabId)()) this.documents.revealLine(tabId, first.line, revision, first.dialect)
    this.events.emit({ type: 'query.outputSelected', tabId, view: 'messages' })
  }
  private follow(tabId: string): () => boolean { return this.followUser?.(tabId) ?? (() => this.documents.getSnapshot().activeId === tabId) }
  /** Runs a multi-server or cross-engine query via `window.varia.executeMulti` with a fresh ephemeral `jobKey` (never persisted). */
  executeMulti(tabId: string, request: MultiExecuteRequest): Promise<void> {
    if (this.disposed || this.documents.getSnapshot().busy || (this.isRunning(tabId) && !this.isGated(tabId))) return Promise.resolve()
    const document = this.documents.get(tabId)
    if (!document || !isQueryDocument(document) || !document.multiMode) return Promise.resolve()
    const run = this.runMulti(tabId, request)
    this.runs.set(tabId, run)
    return run.finally(() => { if (this.runs.get(tabId) === run) this.runs.delete(tabId) })
  }
  private async runMulti(tabId: string, request: MultiExecuteRequest): Promise<void> {
    const document = this.documents.get(tabId)
    if (!document || !document.multiMode) return
    const settings = this.settings()
    const defaultMaxBytes = settings['queryExecution.bigQuery.maximumBytesBilled'] > 0
      ? settings['queryExecution.bigQuery.maximumBytesBilled'] * 2 ** 30 : undefined
    const resolvedTargets: MultiQueryTarget[] = []
    const identities: MultiTargetIdentity[] = []
    const historyTargets = new Map<string, QueryHistoryRecordInput['target']>()
    let hasSqlServer = false, hasBigQuery = false
    let maxCommandTimeout: number | undefined
    const mergeTimeout = (connection: QueryConnection) => {
      const timeout = connection.options?.advanced?.commandTimeout ?? settings['queryExecution.executionTimeout']
      maxCommandTimeout = maxCommandTimeout === 0 || timeout === 0 ? 0 : Math.max(maxCommandTimeout ?? 0, timeout)
    }
    const releaseGate = () => {
      const g = this.gated.get(tabId)
      if (g) this.stopGated(tabId, g.queryId)
    }
    const reportLocalError = async (message: string, code?: ErrorCode): Promise<void> => {
      this.gated.delete(tabId)
      if (!this.disposed && this.documents.get(tabId)) this.update(tabId, { error: message })
      const errorQueryId = crypto.randomUUID()
      this.results.begin(tabId, errorQueryId)
      await this.results.finish(tabId, errorQueryId, { error: message, ...code ? { code } : {} })
      if (this.disposed || !this.documents.get(tabId)) return
      this.events.emit({ type: 'query.outputSelected', tabId, view: 'messages' })
    }
    if (request.targets?.length) {
      for (const target of request.targets) {
        const connection = this.getConnection(target.connectionId)
        if (!isLiveConnection(connection)) {
          await reportLocalError(`Target "${cleanMultiLabel(target.label)}" is no longer connected. Reconnect or update targets before executing.`, 'NOT_CONNECTED')
          return
        }
        const provider: ProviderId = connection.providerId === 'bigquery' ? 'bigquery' : 'sqlserver'
        if (provider === 'bigquery') hasBigQuery = true; else hasSqlServer = true
        mergeTimeout(connection)
        const label = cleanMultiLabel(target.label)
        const database = provider === 'sqlserver' && target.database !== undefined ? cleanSqlServerDatabase(target.database) : undefined
        historyTargets.set(target.connectionId, historyTarget(connection))
        resolvedTargets.push({ ...target, label, ...database !== undefined ? { database } : {} })
        identities.push({
          targetKey: target.targetKey,
          connectionId: target.connectionId,
          provider,
          label,
          ...target.environment ? { environment: target.environment } : {},
          ...database !== undefined ? { database } : target.dataset !== undefined ? { database: target.dataset } : {}
        })
      }
    } else {
      const seenKeys = new Set<string>(), seenConnections = new Set<string>()
      for (const target of document.multiTargets ?? []) {
        if (!target.enabled || !target.connectionId || seenConnections.has(target.connectionId)) continue
        const connection = this.getConnection(target.connectionId)
        if (!isLiveConnection(connection)) continue
        seenConnections.add(connection.id)
        historyTargets.set(connection.id, historyTarget(connection))
        const provider: ProviderId = connection.providerId === 'bigquery' ? 'bigquery' : 'sqlserver'
        if (provider === 'bigquery') hasBigQuery = true; else hasSqlServer = true
        mergeTimeout(connection)
        let targetKey = target.targetId ?? connection.id
        if (seenKeys.has(targetKey)) targetKey = connection.id
        seenKeys.add(targetKey)
        const label = cleanMultiLabel(connection.displayName || connection.server)
        const database = provider === 'sqlserver' ? cleanSqlServerDatabase(target.database, connection.database) : undefined
        const dataset = provider === 'bigquery' && /^\w{1,1024}$/.test(target.database) ? target.database : undefined
        const cap = provider === 'bigquery' ? (connection.options?.maximumBytesBilled ?? defaultMaxBytes) : undefined
        resolvedTargets.push({
          targetKey,
          connectionId: connection.id,
          label,
          ...connection.environment ? { environment: connection.environment } : {},
          ...database ? { database } : {},
          ...provider === 'bigquery' ? (dataset ? { dataset } : { noDefaultDataset: true as const }) : {},
          ...cap !== undefined ? { maximumBytesBilled: cap } : {}
        })
        identities.push({
          targetKey,
          connectionId: connection.id,
          provider,
          label,
          ...connection.environment ? { environment: connection.environment } : {},
          database: database ?? target.database
        })
      }
    }
    if (!resolvedTargets.length) { releaseGate(); return }
    if (resolvedTargets.length > maxMultiTargets) {
      await reportLocalError(`Multi-server queries support at most ${maxMultiTargets} targets per execution. Disable some targets and try again.`, 'INVALID_PARAMS')
      return
    }
    if (request.mode === 'crossEngineReadOnly' && (!hasSqlServer || !hasBigQuery)) { releaseGate(); return }

    let payload: Pick<MultiQueryOptions, 'sql' | 'startLine' | 'startColumn' | 'scripts' | 'startLines'>
    if (request.mode === 'crossEngineReadOnly') {
      const parsed = request.scripts
        ? { ok: true as const, sqlserver: request.scripts.sqlserver, bigquery: request.scripts.bigquery, sqlServerStartLine: request.startLines?.sqlserver ?? 1, bigQueryStartLine: request.startLines?.bigquery ?? 1 }
        : this.documents.getCrossEngineScripts(tabId)
      if (!parsed.ok || !parsed.sqlserver.trim() || !parsed.bigquery.trim()) { releaseGate(); return }
      payload = {
        scripts: { sqlserver: parsed.sqlserver, bigquery: parsed.bigquery },
        ...parsed.sqlServerStartLine > 1 || parsed.bigQueryStartLine > 1
          ? { startLines: { sqlserver: parsed.sqlServerStartLine, bigquery: parsed.bigQueryStartLine } } : {}
      }
    } else {
      const source = request.sql !== undefined
        ? { sql: request.sql, startLine: request.startLine ?? 1, startColumn: request.startColumn ?? 1 }
        : this.documents.getExecuteText(tabId)
      if (!source.sql.trim()) { releaseGate(); return }
      payload = {
        sql: source.sql,
        ...source.startLine > 1 ? { startLine: source.startLine } : {},
        ...source.startColumn > 1 ? { startColumn: source.startColumn } : {}
      }
    }

    const queryId = crypto.randomUUID()
    // Consume any active pre-dispatch gate right as the real execution commits.
    this.gated.delete(tabId)
    // Bump executionVersion once the run commits to starting (stays constant across cancel and completion).
    this.bumpExecutionVersion(tabId)
    // Fresh ephemeral jobKey per execution — never persisted on QueryDocument or stored in this.jobKeys.
    const jobKey = hasBigQuery ? crypto.randomUUID() : undefined
    const revision = this.documents.revision(tabId)
    this.sources.set(tabId, { queryId, revision })
    const connectionIds = resolvedTargets.map(target => target.connectionId)
    const initialTargets = initialMultiTargetStates(identities)
    const multiStartedAt = this.now(), checked = this.getSnapshot()[tabId]?.running
    this.update(tabId, {
      running: { queryId, connectionId: connectionIds[0]!, connectionIds, multi: true, mode: request.mode, startedAt: multiStartedAt, ...checked?.gated ? { requestedAt: checked.startedAt } : {} },
      multiTargets: initialTargets
    })

    const discardResults = settings['queryResults.grid.discardResults'] === true
    const options: MultiQueryOptions = {
      queryId,
      sessionId: tabId,
      ...jobKey ? { jobKey } : {},
      mode: request.mode,
      targets: resolvedTargets,
      ...payload,
      ...request.sequential && request.mode === 'fireAndForget' ? { sequential: true } : {},
      ...request.preflightDryRun && hasBigQuery ? { preflightDryRun: true } : {},
      ...request.autoCombine !== undefined ? { autoCombine: request.autoCombine } : { autoCombine: true },
      ...request.mode === 'fireAndForget' && !hasBigQuery && (request.stopOnError ?? settings['queryExecution.stopOnError']) ? { stopOnError: true } : {},
      timeoutSeconds: maxCommandTimeout ?? settings['queryExecution.executionTimeout'],
      maxRows: settings['queryResults.grid.maxRows'],
      maxResultSets: settings['queryResults.grid.maxResultSets'],
      maxTextChars: settings['queryResults.grid.maxTextChars'],
      maxDocumentChars: settings['queryResults.grid.maxDocumentChars'],
      maxBinaryBytes: settings['queryResults.grid.maxBinaryBytes'],
      ...discardResults ? { discardResults: true } : {},
      ...hasBigQuery && settings['queryExecution.bigQuery.showCost'] === 'bytes' ? { prices: false } : {},
      ...hasBigQuery ? { residence: settings['queryResults.bigQuery.residence'], windowCacheMiB: settings['queryResults.bigQuery.windowCacheMiB'] } : {},
      ...request.readOnly ? { readOnly: true, ...request.allowDeclareInReadOnly ? { allowDeclareInReadOnly: true } : {} } : {}
    }

    const cellCaps = customCellCaps(
      settings['queryResults.grid.maxTextChars'],
      settings['queryResults.grid.maxDocumentChars'],
      settings['queryResults.grid.maxBinaryBytes']
    )
    let multiSummary: QueryMultiResult | undefined, error: string | undefined, code: ErrorCode | undefined
    try {
      this.results.begin(tabId, queryId, undefined, {
        discard: discardResults,
        ...cellCaps ? { cellCaps } : {},
        multi: { mode: request.mode, targets: identities },
        onStopping: event => this.sqlStopping(tabId, queryId, event),
        onTargetState: event => {
          const current = this.getSnapshot()[tabId]
          if (current?.running?.queryId !== queryId) return
          const updated = applyTargetStateEvent(current.multiTargets ?? initialTargets, event)
          const running = current.running
          this.update(tabId, { ...current, multiTargets: updated, running: event.phase !== 'running' && running.sqlStops
            ? { ...running, sqlStops: running.sqlStops.filter(stop => stop.targetKey !== event.targetKey) } : running })
        }
      })
      this.events.emit({ type: 'query.started', tabId, queryId })
      if (!this.api.executeMulti) throw new Error('This SQL backend does not support multi-server query execution.')
      const response = await this.api.executeMulti(options)
      if (response.ok) multiSummary = response.value
      else { error = response.error; code = response.code }
    } catch (failure) { error = errorText(failure) }
    if (this.disposed) return
    const resolveMultiFinalTargets = () => {
      const currentTargets = this.getSnapshot()[tabId]?.multiTargets ?? initialTargets
      return multiSummary
        ? applyMultiOutcomes(currentTargets, multiSummary.targets)
        : error
          ? currentTargets.map(target => terminalMultiPhases.has(target.phase)
            ? target
            : { ...target, phase: code === 'CANCELLED' ? 'cancelled' as const : 'failed' as const, ...code ? { errorCode: code } : {}, errorMessage: error })
          : currentTargets
    }
    let multiHistoryRecorded = false
    const recordMultiHistory = (targetsForRecord: readonly MultiTargetLiveState[]): void => {
      if (multiHistoryRecorded || !this.onQueryRecorded) return
      multiHistoryRecorded = true
      const durationMs = multiSummary?.elapsedMs ?? Math.max(0, this.now() - multiStartedAt)
      const resultSetsById = new Map((multiSummary?.resultSets ?? []).map(set => [set.resultId, set]))
      const targetFailedStatuses = new Set<string>(['failed', 'completedWithErrors', 'rolledBack', 'commitInDoubt', 'timedOut'])
      const summaryFailedStatuses = new Set<string>(['failed', 'completedWithErrors', 'partialFailure', 'rolledBack', 'commitInDoubt', 'timedOut'])
      const multiStatusFallback = multiSummary?.status === 'timedOut'
        ? 'Query execution timed out.'
        : multiSummary?.status === 'rolledBack'
          ? 'Multi-server transaction rolled back.'
          : multiSummary?.status === 'commitInDoubt'
            ? 'Multi-server commit outcome is in doubt.'
            : multiSummary?.status === 'partialFailure'
              ? 'One or more targets failed.'
              : multiSummary?.status === 'completedWithErrors'
                ? 'Completed with errors.'
                : undefined
      const summarizeSubset = (subset: readonly MultiTargetIdentity[]) => {
        const keys = new Set(subset.map(target => target.targetKey))
        const liveSubset = targetsForRecord.filter(target => keys.has(target.targetKey))
        const outcomeSubset = (multiSummary?.targets ?? []).filter(target => keys.has(target.targetKey))
        // The reconciled targets include earlier batch errors even when the server finished the script.
        const subsetFailed = liveSubset.some(target => targetFailedStatuses.has(displayTargetPhase(target)))
        const outcomeHasCancelled = outcomeSubset.some(outcome => outcome.status === 'cancelled')
        const liveHasCancelled = liveSubset.some(target => target.phase === 'cancelled')
        const allSubsetSucceeded = liveSubset.length > 0 && successfulTargetCount(liveSubset) === liveSubset.length
        const applyWholeStatus = subset.length === identities.length || !allSubsetSucceeded
        const wholeCancelled = applyWholeStatus && multiSummary?.status === 'cancelled'
        const wholeFailed = applyWholeStatus && !!multiSummary && summaryFailedStatuses.has(multiSummary.status)
        const status = code === 'CANCELLED'
          ? 'cancelled' as const
          : (subsetFailed || wholeFailed || !!error)
            ? 'failed' as const
            : (outcomeHasCancelled || liveHasCancelled || wholeCancelled)
              ? 'cancelled' as const
              : 'succeeded' as const
        const subsetErr = error
          ?? liveSubset.find(target => target.errorMessage)?.errorMessage
          ?? outcomeSubset.find(target => target.error?.message)?.error?.message
          ?? (status === 'failed' ? multiStatusFallback : undefined)
        let rowSum = 0
        let hasRows = false
        let bytesSum = 0
        let hasBytes = false
        for (const outcome of outcomeSubset) {
          if (outcome.resultSetIds.length) {
            for (const rid of outcome.resultSetIds) {
              const set = resultSetsById.get(rid)
              if (set) { rowSum += set.rowsRead; hasRows = true }
            }
          } else if (outcome.rowsAffected >= 0) {
            rowSum += outcome.rowsAffected
            hasRows = true
          }
          const bytes = outcome.bytesProcessed ?? outcome.job?.bytesProcessed
          if (bytes !== undefined) { bytesSum += bytes; hasBytes = true }
        }
        return {
          status,
          ...subsetErr ? { errorSummary: subsetErr } : {},
          ...hasRows ? { rowCount: rowSum } : {},
          ...hasBytes ? { bytesProcessed: bytesSum } : {}
        }
      }
      if (payload.scripts) {
        const sqlTargets = identities.filter(t => t.provider === 'sqlserver')
        const bqTargets = identities.filter(t => t.provider === 'bigquery')
        if (payload.scripts.sqlserver.trim() && sqlTargets.length) {
          const stats = summarizeSubset(sqlTargets)
          this.onQueryRecorded({
            sqlText: payload.scripts.sqlserver,
            dialect: 'sqlserver',
            server: sqlTargets.length === 1 ? sqlTargets[0]!.label : `${sqlTargets[0]!.label} (+${sqlTargets.length - 1})`,
            target: sqlTargets.length === 1 ? historyTargets.get(sqlTargets[0]!.connectionId) : undefined,
            ...sqlTargets[0]?.database ? { database: sqlTargets[0].database } : {},
            ...sqlTargets[0]?.environment ? { environment: sqlTargets[0].environment } : {},
            durationMs,
            executedAt: multiStartedAt,
            ...stats
          })
        }
        if (payload.scripts.bigquery.trim() && bqTargets.length) {
          const stats = summarizeSubset(bqTargets)
          this.onQueryRecorded({
            sqlText: payload.scripts.bigquery,
            dialect: 'bigquery',
            server: bqTargets.length === 1 ? bqTargets[0]!.label : `${bqTargets[0]!.label} (+${bqTargets.length - 1})`,
            target: bqTargets.length === 1 ? historyTargets.get(bqTargets[0]!.connectionId) : undefined,
            ...bqTargets[0]?.database ? { database: bqTargets[0].database } : {},
            ...bqTargets[0]?.environment ? { environment: bqTargets[0].environment } : {},
            durationMs,
            executedAt: multiStartedAt,
            ...stats
          })
        }
      } else if (payload.sql?.trim() && identities.length) {
        const dialect = identities[0]!.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
        const stats = summarizeSubset(identities)
        this.onQueryRecorded({
          sqlText: payload.sql,
          dialect,
          server: identities.length === 1 ? identities[0]!.label : `${identities[0]!.label} (+${identities.length - 1})`,
          target: identities.length === 1 ? historyTargets.get(identities[0]!.connectionId) : undefined,
          ...identities[0]?.database ? { database: identities[0].database } : {},
          ...identities[0]?.environment ? { environment: identities[0].environment } : {},
          durationMs,
          executedAt: multiStartedAt,
          ...stats
        })
      }
    }
    if (!this.documents.get(tabId)) {
      recordMultiHistory(resolveMultiFinalTargets())
      void this.results.finish(tabId, queryId, { multiSummary, error, code })
      return
    }
    if (this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
      recordMultiHistory(resolveMultiFinalTargets())
      return
    }
    await this.results.finish(tabId, queryId, { multiSummary, error, code })
    if (this.disposed) return
    if (!this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
      recordMultiHistory(resolveMultiFinalTargets())
      return
    }
    const finalTargets = resolveMultiFinalTargets()
    const unconfirmed = unconfirmedStop(code) || multiSummary?.targets.some(target => target.error?.code === 'CANCEL_UNCONFIRMED')
    this.update(tabId, { multiSummary, multiTargets: finalTargets, error, ...unconfirmed ? { unconfirmedQueryId: queryId } : {} })
    if (request.readOnly) {
      const readOnlyTarget = multiSummary?.targets.find(target => target.error?.code === 'READ_ONLY_VIOLATION')
      if (code === 'READ_ONLY_VIOLATION') this.setReadOnlyBlocked(tabId, [], error ?? 'Blocked in Read-Only mode.')
      else if (readOnlyTarget) this.setReadOnlyBlocked(tabId, [], readOnlyTarget.error?.message ?? 'Blocked in Read-Only mode.')
    }
    this.events.emit({ type: 'query.finished', tabId, queryId, multiSummary, error })
    recordMultiHistory(finalTargets)
  }
  /** Runs the active query, or the query `tabId` names. `preview`: a BigQuery tab's Preview Rows, read with tabledata.list
   *  (free, no job, so no cost prompt) instead of running the text, which is the SELECT it stands for. `rerunOf`: the
   *  BigQuery job Job History's Re-run runs again, which the cost prompts name. */
  execute(tabId = this.documents.getSnapshot().activeId, preview?: BigQueryPreviewTarget, rerunOf?: string, override?: StatementExecuteOverride): Promise<void> {
    if (!this.canExecute(tabId) || this.documents.get(tabId)?.multiMode) return Promise.resolve()
    return this.startSingle(tabId, () => this.run(tabId, preview, undefined, undefined, rerunOf, override))
  }
  /** Runs SQL Server syntax-only parse (`SET PARSEONLY ON`) on an isolated connection without touching the tab's session. */
  parse(tabId = this.documents.getSnapshot().activeId): Promise<void> {
    const document = this.documents.get(tabId)
    if (!this.canExecute(tabId) || !document || !isQueryDocument(document) || document.multiMode || !document.connectionId) return Promise.resolve()
    const connection = this.getConnection(document.connectionId)
    if (!connection || connection.providerId === 'bigquery') return Promise.resolve()
    return this.startSingle(tabId, () => this.runParse(tabId))
  }
  private async runParse(tabId: string): Promise<void> {
    const document = this.documents.get(tabId)
    if (!document || !document.connectionId) return
    const connectionId = document.connectionId
    const { sql, startLine } = this.documents.getExecuteText(tabId)
    if (!sql.trim()) return
    const requestId = crypto.randomUUID(), previous = this.getSnapshot()[tabId]
    const revision = this.documents.revision(tabId)
    this.sources.set(tabId, { queryId: requestId, revision })
    this.update(tabId, { ...previous, running: { queryId: requestId, connectionId, startedAt: this.now(), kind: 'parse' }, error: undefined })
    this.results.begin(tabId, requestId, undefined, { parseOnly: true })
    this.events.emit({ type: 'query.outputSelected', tabId, view: 'messages' })
    let result: QueryParseResult | undefined, error: string | undefined, code: ErrorCode | undefined
    try {
      if (!this.api.parseQuery) throw new Error('This SQL backend does not support query parsing.')
      const response = await this.api.parseQuery({ connectionId, sessionId: tabId, database: document.database, sql, startLine, requestId })
      if (response.ok) result = response.value
      else { error = response.error; code = response.code }
    } catch (failure) { error = errorText(failure) }
    if (this.disposed || !this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== requestId) return
    if (result) {
      await this.results.finish(tabId, requestId, { parse: result })
      if (this.disposed || !this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== requestId) return
      const current = this.getSnapshot()[tabId]
      const firstError = result.status === 'completed' ? undefined : result.messages.find(entry => entry.kind === 'error')?.text
      this.update(tabId, { ...current, running: undefined, error: firstError })
    } else {
      await this.results.finish(tabId, requestId, { error, code })
      if (this.disposed || !this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== requestId) return
      const current = this.getSnapshot()[tabId]
      this.update(tabId, { ...current, running: undefined, error })
    }
    this.events.emit({ type: 'query.outputSelected', tabId, view: 'messages' })
  }
  /** Shares only the tab's busy/cancel lifecycle. Estimates neither begin result streaming nor replace stored grids. */
  estimate(tabId = this.documents.getSnapshot().activeId, mode: EstimatedPlanMode = 'isolated'): Promise<void> {
    const document = this.documents.get(tabId)
    if (!this.canExecute(tabId) || !document || !isQueryDocument(document) || document.multiMode) return Promise.resolve()
    return this.startSingle(tabId, () => this.runEstimate(tabId, mode))
  }
  private async runEstimate(tabId: string, mode: EstimatedPlanMode): Promise<void> {
    const document = this.documents.get(tabId)!, connectionId = document.connectionId!
    const { sql, startLine, startColumn } = this.documents.getExecuteText(tabId)
    if (!sql.trim()) return
    const requestId = crypto.randomUUID()
    const observer = this.runEvidence
    const prior = mode === 'session' ? this.getSnapshot()[tabId]?.session : undefined
    const owner = prior && observer?.executionContext(tabId)
    observer?.capture(tabId, requestId, sql, startLine, startColumn, undefined, { estimate: mode })
    const planContext = this.retainedPlans ? this.planContext(tabId, requestId, sql, startLine, this.now(), mode) : undefined
    this.update(tabId, { ...this.getSnapshot()[tabId], running: { queryId: requestId, connectionId, startedAt: this.now(), kind: 'estimate', estimateMode: mode }, estimated: { requestId, connectionId, mode, loading: true, view: 'plan' } })
    this.events.emit({ type: 'query.estimateStarted', tabId })
    let result: EstimatedPlanResult | undefined, error: string | undefined, code: ErrorCode | undefined
    try {
      if (!this.api.estimatePlan) throw new Error('This SQL backend does not support estimated execution plans.')
      const observeScope = observer?.dispatchEstimate(tabId, requestId)
      const response = await this.api.estimatePlan({ connectionId, sessionId: tabId, database: document.database, sql, startLine, requestId,
        ...mode === 'session' ? { mode } : {}, ...observeScope ? { observeScope: true as const } : {} })
      if (response.ok) result = response.value
      else { error = response.error; code = response.code }
    } catch (failure) { error = errorText(failure) }
    if (this.disposed || !this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== requestId) return
    if (mode === 'session' && sessionGone.has(code)) {
      this.sessionEnded(tabId)
      if (code === 'SESSION_LOST') this.documents.update(tabId, { sessionNotice: 'lost' })
    }
    if (result && planContext && this.retainedPlans) {
      await this.retainedPlans.capture(planContext, { status: 'completed', endedAt: this.now(), database: result.database,
        spid: result.session?.spid, login: result.session?.login }, result.plans.map((plan, index) => ({
        key: `${requestId}:${index}`, label: `Estimated plan ${index + 1}`, captureType: 'estimated',
        batchNumber: plan.batchNumber, iteration: plan.iteration, read: async () => ({ text: plan.xml })
      })))
    }
    const snapshot = this.getSnapshot(), current = snapshot[tabId]
    if (this.disposed || !this.documents.get(tabId) || current?.running?.queryId !== requestId) return
    const reported = mode === 'session' && result && this.documents.get(tabId)?.connectionId === connectionId && this.connected(tabId)
      ? { connectionId, ...result.session } : undefined
    // A successful estimate restores the borrowed session. Preserve its proof before publishing,
    // independently of optional plan links. A replacement can reuse the same SPID.
    const session = reported?.spid && prior && current.session === prior && prior.connectionId === connectionId &&
      prior.spid === reported.spid && prior.login === reported.login && owner?.request.session === 'reuse' && owner.current()
      ? prior : reported
    const characters = result?.plans.reduce((sum, plan) => sum + plan.xml.length, 0) ?? 0
    // The optional source observation belongs only to this request's hint owner.
    const observed = result
    if (result && 'scope' in result) {
      const { scope: _scope, ...estimate } = result
      result = estimate
    }
    const estimated: EstimatedPlanState = {
      requestId, connectionId, mode, result, error, view: current.estimated?.view,
      ...characters ? { retention: { characters, order: ++this.estimateOrder } } : {}
    }
    const next = { ...snapshot, [tabId]: { ...current, ...session ? { session } : {}, running: undefined, estimated } }
    if (characters) this.trimEstimates(next, tabId)
    this.publish(next)
    observer?.completeEstimate(tabId, requestId, observed)
    if (this.getSnapshot()[tabId]?.estimated?.requestId === requestId && this.documents.get(tabId))
      this.events.emit({ type: 'query.estimateFinished', tabId, requestId })
  }
  private trimEstimates(next: Record<string, QueryState>, requester: string): void {
    let characters = 0
    for (const id in next) characters += next[id].estimated?.retention?.characters ?? 0
    if (characters <= estimatedPlanCacheCharacters) return
    // Decide at completion, after capture. A tab can have changed views or acquired a newer estimate in the meantime.
    const candidates: { id: string; visible: boolean; order: number }[] = []
    for (const id in next) {
      const estimated = next[id].estimated
      if (id !== requester && estimated?.retention)
        candidates.push({ id, visible: this.isEstimateOnScreen(id, estimated.requestId), order: estimated.retention.order })
    }
    candidates.sort((a, b) => Number(a.visible) - Number(b.visible) || a.order - b.order)
    for (const { id } of candidates) {
      const { result: _xml, retention, ...estimate } = next[id].estimated!
      next[id] = { ...next[id], estimated: { ...estimate, released: true } }
      characters -= retention!.characters
      if (characters <= estimatedPlanCacheCharacters) break
    }
  }
  /** Runs the tab's text, or re-attaches it to one of its BigQuery jobs (`attach`, query.attach): the same lifecycle, events
   *  and results, without the text, its cost gate or plans. */
  private async run(tabId: string, preview?: BigQueryPreviewTarget, attach?: TabJob, origin?: 'restore' | 'recover' | 'jobHistory', rerunOf?: string, override?: StatementExecuteOverride): Promise<void> {
    const lens = override?.lens
    const cte = lens?.cte
    if (lens && (preview || attach || rerunOf || !this.safetyGate || !lens.current())) return
    let approved: { epoch: string, bytes?: number, current(): boolean } | undefined
    const document = this.documents.get(tabId)
    if (!document || document.multiMode || !document.connectionId) return
    const connection = this.getConnection(document.connectionId)
    if (!connection) return
    if ((preview || attach) && connection.providerId !== 'bigquery') return
    const version = this.executionVersion(tabId)
    const { sql, startLine, startColumn } = attach
      ? { sql: '', startLine: 1, startColumn: 1 }
      : override
        ? { sql: override.sql, startLine: override.startLine, startColumn: override.startColumn }
        : this.documents.getExecuteText(tabId)
    const lineMap = !attach && override?.lineMap?.length ? [...override.lineMap] : undefined
    if (!attach && !sql.trim()) return
    const bigQuery = connection.providerId === 'bigquery'
    if (cte) {
      const model = this.documents.getModel(tabId)
      if (!model || model.isDisposed() || lens?.kind !== 'select' || !cte.anchor.verifiedDependencies ||
        (connection.providerId ?? 'sqlserver') !== cte.provider || startLine !== 1 || startColumn !== 1 || lineMap ||
        buildCtePreview(cte.provider, model.getValue(), cte.anchor, cte.rows)?.sql !== sql) return
    }
    if (lens && bigQuery && (!this.costGate || !this.statementEstimate || !this.bigQueryParametersForSql)) return
    // Validate and build session-only BigQuery query parameters ONCE before safety/cost gates so the approved
    // estimate covers the exact parameter payload sent to query.execute (blocks unset, mixed-mode, or invalid values).
    const paramSlice = { startLine, startColumn, ...lineMap?.length ? { lineMap } : {} }
    let builtParams: Extract<import('../bigquery/BigQueryParameterService').BuiltParametersResult, { readonly ok: true }> | undefined
    let queryParameters: import('../../../shared/bigquery/parameters').BigQueryQueryParameter[] | undefined
    if (bigQuery && !attach && !preview && this.bigQueryParametersForSql) {
      // A generated CTE read cannot map back to one editor slice. It must be parameter-free.
      const built = lens && !cte ? this.bigQueryParametersForSql(tabId, sql, paramSlice, true)
        : this.bigQueryParametersForSql(tabId, sql, paramSlice)
      if (!built.ok) {
        this.onBigQueryParametersBlocked?.(tabId, built.error, built.parameterKey)
        return
      }
      builtParams = built
      queryParameters = built.parameters
      if (lens && queryParameters?.length && (cte || !built.proof?.slots.length)) {
        this.notify?.('Use Execute to run a statement with unverified BigQuery parameters.')
        return
      }
    }
    if (this.executionVersion(tabId) !== version) return
    const queryId = crypto.randomUUID(), before = withoutEstimate(this.getSnapshot()[tabId]), previous = before?.session, previousBigQuery = before?.bigQuerySession
    // The hint observer takes only an immutable origin and revision. It cannot alter the query or either prompt.
    const observer = !cte && !attach && !preview && !rerunOf && (!queryParameters?.length || builtParams?.proof?.slots.length)
      ? this.runEvidence : undefined
    observer?.capture(tabId, queryId, sql, startLine, startColumn, lineMap, {
      guarded: lens?.request, parameterRevision: builtParams?.proof?.revision
    })
    const provenance: QueryProvenance = Object.freeze({ queryId, connectionId: connection.id, generation: connection.generation, database: document.database, ...cte ? { ctePreview: true as const } : {}, ...connection.targetId ? { targetId: connection.targetId } : {} })
    // A BigQuery query has no SQL Server options (plans, client statistics) and takes the tab's dataset, not a database.
    // Fresh each run: the query runs outside any session and opens none, Preview Rows included (a re-attach takes no session
    // choice; neither stamps the tab's mode).
    // The setting names how new tabs run: a tab keeps the mode of its first run, so changing it later never leaves a session
    // behind a tab that has started running fresh (or the reverse).
    if (bigQuery && !attach && !preview && !document.bigQueryMode) this.documents.update(tabId, { bigQueryMode: runsFresh(document, this.settings()['queryExecution.bigQuery.queryMode']) ? 'fresh' : 'session' })
    const sqlServerOnly: { includeActualPlan?: boolean; includeLivePlan?: boolean; includeClientStatistics?: boolean } = bigQuery || cte ? {} : document
    // Reserve before the first await so repeated commands cannot start a second script.
    const livePlan = sqlServerOnly.includeLivePlan ? { queryId, connectionId: connection.id } : undefined
    // A BigQuery query's job key, given at its first execution: main records its jobs under it (Re-attaching to jobs).
    const jobKey = bigQuery ? this.jobKeyOf(tabId) : undefined
    // Publishing a tab's mode or job key can synchronously start a newer run before reservation.
    if (this.executionVersion(tabId) !== version) return
    // The jobs the tab holds without following them stay held while this runs (the backend waits behind a detached one);
    // a re-attach takes its own job over.
    const held = before?.jobs?.filter(job => !attach || jobIdentity(job) !== jobIdentity(attach))
    const reported = new Map<string, TabJob>()
    // A re-attached job has run since it was created, which the job prompt names.
    this.clearTxnWarningTimer(tabId)
    const previousTxn = before?.transaction?.connectionId === connection.id ? { ...before.transaction, actionError: undefined } : undefined
    const willGate = !preview && !attach && (this.safetyGate || bigQuery && this.costGate)
    const withUser = this.follow(tabId)
    // Publishing running may synchronously trigger Cancel before the safety gate starts.
    const reservation = lens ? new AbortController() : undefined
    if (reservation) this.gated.set(tabId, { queryId, stop: reservation, before })
    const atGate = this.getSnapshot()[tabId]
    this.update(tabId, {
      ...willGate ? estimateDuringGate(atGate) : {},
      // A CTE preview checks generated SQL. Leave source markers under the edit and unlock watchers.
      ...cte && atGate?.readOnlyBlocked && { readOnlyBlocked: atGate.readOnlyBlocked },
      running: { queryId, connectionId: connection.id, ...willGate ? { gated: true as const } : {}, startedAt: attach ? Math.min(this.now(), attach.createdAt) : this.now(),
        ...attach ? { requestedAt: this.now(), kind: 'attach' as const, jobId: attach.jobId, jobProject: attach.project, ...attach.detached ? { detached: true as const } : {}, ...attach.state === 'running' ? {} : { finished: true as const } } : preview ? { kind: 'preview' as const } : {} },
      session: previous, ...previousBigQuery ? { bigQuerySession: previousBigQuery } : {}, ...previousTxn ? { transaction: previousTxn } : {},
      ...atGate?.resettingBigQuery ? { resettingBigQuery: true as const } : {}, provenance, ...livePlan ? { livePlan } : {}, ...held?.length ? { jobs: held } : {}
    })
    if (reservation && (reservation.signal.aborted || this.disposed || this.getSnapshot()[tabId]?.running?.queryId !== queryId)) return
    // The text's version and scope as sent, read before the gate: an edit while it waits must not make the run's error
    // locations point into the edited text.
    const revision = this.documents.revision(tabId)
    const capturedConnectionId = connection.id
    const capturedGeneration = connection.generation
    const capturedEnvironment = connection.environment
    const capturedDatabase = document.database
    const capturedReadOnlyLock = !!document.readOnlyLock
    const hasRunContextDrifted = (): boolean => {
      const liveDoc = this.documents.get(tabId)
      if (!liveDoc || liveDoc.multiMode || liveDoc.connectionId !== capturedConnectionId) return true
      if (liveDoc.database !== capturedDatabase || !!liveDoc.readOnlyLock !== capturedReadOnlyLock) return true
      const liveConn = this.getConnection(capturedConnectionId)
      return !isLiveConnection(liveConn) || liveConn.generation !== capturedGeneration || liveConn.environment !== capturedEnvironment
    }
    const activeModel = this.documents.getModel(tabId)
    const sqlScope = activeModel && (typeof activeModel.getValueLength !== 'function' || sql.length === activeModel.getValueLength()) && sql === activeModel.getValue()
      ? 'document' as const
      : 'selection' as const
    // Safety & Read-Only pre-flight runs BEFORE BigQuery dry-run / cost prompts so blocked or cancelled queries cost nothing.
    if (this.safetyGate && !preview && !attach) {
      const stop = reservation ?? new AbortController()
      if (!reservation) this.gated.set(tabId, { queryId, stop, before })
      const stopped = new Promise<undefined>(resolve => { stop.signal.addEventListener('abort', () => resolve(undefined), { once: true }) })
      let safetyResult: SafetyGateResult = { allowed: true }
      try {
        // Reserve before either preview check so Cancel can retire the approved action immediately.
        // SafetyGuardService independently verifies the bounded read again before dispatch.
        if (cte && lens) {
          const params = { sql, dialect: cte.provider, connectionId: connection.id, startLine, allowDeclareInReadOnly: false, ctePreviewRows: cte.rows }
          const answer = this.api.classifySafety && await Promise.race([this.api.classifySafety(params), stopped])
          if (stop.signal.aborted || !lens.current()) safetyResult = { allowed: false }
          else if (!answer?.ok || !verifiedCteRead(params, answer.value)) safetyResult = { allowed: false, unverified: true }
        }
        if (safetyResult.allowed) {
          const origin = { line: startLine, column: startColumn }
          const gate = lens ? this.safetyGate(tabId, sql, origin, stop.signal, lineMap, lens)
            : lineMap ? this.safetyGate(tabId, sql, origin, stop.signal, lineMap)
            : this.safetyGate(tabId, sql, origin, stop.signal)
          safetyResult = await Promise.race([gate, stopped]) ?? { allowed: false }
        }
      } catch { safetyResult = { allowed: false, unverified: true } }
      if (stop.signal.aborted || this.disposed || this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
        if (this.gated.get(tabId)?.queryId === queryId) this.gated.delete(tabId)
        return
      }
      if (lens && !lens.current()) { this.stopGated(tabId, queryId); return }
      if (!safetyResult.allowed) {
        const drifted = hasRunContextDrifted()
        this.stopGated(tabId, queryId)
        if (!drifted && !cte && safetyResult.blocked?.length) {
          const revealed = withUser() && this.documents.revealLine(tabId, safetyResult.blocked[0]!.startLine, revision, bigQuery ? 'bigquery' : 'sqlserver')
          this.setReadOnlyBlocked(tabId, safetyResult.blocked, safetyResult.summary ?? 'Blocked in Read-Only mode.', revealed)
        } else if (!drifted && lens && safetyResult.unverified) {
          this.notify?.('Varia could not verify statement safety. The statement was not run.')
        }
        return
      }
      if (hasRunContextDrifted()) { this.stopGated(tabId, queryId); return }
      this.gated.delete(tabId)
    }
    // BigQuery dry-runs first (free) and may ask (docs/bigquery.md, Cost). Declined or cancelled, the tab is as it was.
    if (bigQuery && this.costGate && !preview && !attach) {
      const stop = new AbortController()
      this.gated.set(tabId, { queryId, stop, before })
      const stopped = new Promise<false>(resolve => { stop.signal.addEventListener('abort', () => resolve(false), { once: true }) })
      let run = false
      try {
        const gateCall = lens
          ? this.statementEstimate!(tabId, sql, lens.kind, lens.request.session === 'fresh', lens.request.session === 'reuse',
            stop.signal, lens.current, lineMap, cte ? { generated: true } : builtParams)
            .then(receipt => { approved = receipt; return !!receipt?.current() })
          : builtParams !== undefined
          ? this.costGate(tabId, sql, { line: startLine, column: startColumn }, stop.signal, rerunOf, lineMap, builtParams)
          : lineMap !== undefined
            ? this.costGate(tabId, sql, { line: startLine, column: startColumn }, stop.signal, rerunOf, lineMap)
            : this.costGate(tabId, sql, { line: startLine, column: startColumn }, stop.signal, rerunOf)
        run = await Promise.race([gateCall, stopped])
      } catch { run = !lens }
      if (stop.signal.aborted || this.disposed || this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
        if (this.gated.get(tabId)?.queryId === queryId) this.gated.delete(tabId)
        return
      }
      if (!run || hasRunContextDrifted() || lens && (!lens.current() || !approved?.current())) { this.stopGated(tabId, queryId); return }
      this.gated.delete(tabId)
    }
    // Snapshot, result and query.started listeners may cancel before the first IPC send.
    if (reservation) this.dispatchingStatements.set(queryId, reservation)
    // The time shown is the run's own: the checks above, and the user's answer to their prompts, are not part of it. It shows
    // from the update that ends the gate, so it never goes back.
    if (willGate) {
      this.sends.set(tabId, (this.sends.get(tabId) ?? 0) + 1)
      const current = this.getSnapshot()[tabId]
      if (current?.running?.queryId === queryId) {
        const { gated: _gated, ...running } = current.running
        this.update(tabId, { ...current, running: { ...running, requestedAt: running.startedAt, startedAt: this.now() } })
      }
    }
    // The estimate the job prompt names: the dry run of the text sent (the gate's), never the whole document's or an
    // earlier text's.
    // The mode as it is now: the user may have switched it while the cost prompt waited (the switch ended the session then).
    const fresh = bigQuery && !attach && runsFresh(this.documents.get(tabId), this.settings()['queryExecution.bigQuery.queryMode'])
    const estimateBytes = lens ? approved?.bytes
      : bigQuery && !attach && !preview ? this.estimateOf?.(tabId, sql, paramSlice, builtParams) : undefined
    if (estimateBytes !== undefined || this.getSnapshot()[tabId]?.estimated) {
      const current = this.getSnapshot()[tabId]
      if (current?.running?.queryId === queryId)
        this.update(tabId, { ...withoutEstimate(current), running: estimateBytes === undefined ? current.running : { ...current.running, estimateBytes } })
    }
    if (!attach) this.sources.set(tabId, { queryId, revision,
      ...cte && { generated: { ...cte, lines: sql.split(/\r\n?|\n/).length } } })
    const planContext = this.retainedPlans && !attach && !cte ? this.planContext(tabId, queryId, sql, startLine, this.now(), undefined, sqlScope) : undefined
    if (sqlServerOnly.includeClientStatistics) this.statistics.begin(tabId, queryId, connection.id, document.database, !!(document.includeActualPlan || document.includeLivePlan), connection.server, !!document.includeLivePlan)
    let summary: QueryResult | undefined, error: string | undefined, code: ErrorCode | undefined
    let submitted = false
    let runProof: QueryResult['runProof']
    // M7: Measure execution start strictly AFTER safetyGate and costGate complete (excluding user prompt dwell time).
    const execStartedAt = this.now()
    let ended: SessionNotice | undefined
    try {
      // The options are read once, so the Results view's discard notice and cell-cap labels describe what this run was asked.
      const options = this.executionOptions(connection)
      if (cte) options.maxRows = Math.min(options.maxRows || cte.rows, cte.rows)
      const cellCaps = customCellCaps(options.maxTextChars, options.maxDocumentChars, options.maxBinaryBytes)
      // The run's events are followed before the script is sent, so no early result set is missed.
      this.results.begin(tabId, queryId, ({ spid, login }) => {
        const state = this.getSnapshot()[tabId]
        if (state?.running?.queryId === queryId && this.documents.get(tabId)?.connectionId === connection.id && this.connected(tabId))
          this.update(tabId, { ...state, session: { connectionId: connection.id, spid, login } })
      }, { discard: options.discardResults === true, ...preview ? { preview: true } : {}, ...cellCaps ? { cellCaps } : {},
        onStopping: event => this.sqlStopping(tabId, queryId, event),
        ...bigQuery ? { onJob: (job: Extract<QueryEvent, { type: 'query.job' }>) => {
        if (!attach) this.rememberStartedBigQueryJob(job.project, job.jobId)
        const state = this.getSnapshot()[tabId]
        if (state?.running?.queryId === queryId && !state.running.jobId) this.update(tabId, { ...state, running: { ...state.running, jobId: job.jobId, jobProject: job.project } })
        reported.set(job.jobId, { jobId: job.jobId, project: job.project, ...job.location ? { location: job.location } : {}, state: job.state, transaction: job.transaction, createdAt: reported.get(job.jobId)?.createdAt ?? this.now() }) } } : {} })
      this.events.emit({ type: 'query.started', tabId, queryId, ...attach && origin !== 'jobHistory' ? { passive: true } : {} })
      const target = !bigQuery ? { database: capturedDatabase } : /^\w{1,1024}$/.test(capturedDatabase) ? { dataset: capturedDatabase } : { noDefaultDataset: true as const }
      // A BigQuery error names a column too, so a selection's first column maps it back to the editor.
      const readOnly = !!cte || capturedReadOnlyLock
      const allowDeclareInReadOnly = readOnly && !cte && this.settings()['queryExecution.safety.allowDeclareInReadOnly']
      const observation = observer?.dispatch(tabId, queryId, fresh)
      if (lens && (!lens.current() || bigQuery && !approved?.current() || (lens.request.session === 'fresh') !== fresh))
        throw new Error('The statement context changed. Review the query and try again.')
      const runHints = lens ? { ...lens.request, schema: observation?.schema ?? false, guarded: true as const,
        ...approved && { estimateEpoch: approved.epoch } } : observation
      // This run opens the new session, so why the last one ended is its to say; a notice set while it runs is about its own.
      // A re-attach adopts the job's session (its transaction included), so there the notice waits for a run in a new one.
      ended = attach ? undefined : this.documents.get(tabId)?.sessionNotice
      if (ended) this.documents.update(tabId, { sessionNotice: undefined })
      if (reservation) {
        this.dispatchingStatements.delete(queryId)
        if (reservation.signal.aborted || this.disposed || this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
          code = 'CANCELLED'
          throw new Error('Statement canceled before execution.')
        }
      }
      if (!attach && !preview && hasRunContextDrifted()) {
        code = 'CANCELLED'
        throw new Error('The query context changed before execution.')
      }
      submitted = true
      if (bigQuery && !attach && !preview && !fresh && !this.namesChanged.has(tabId) && mayChangeSessionNames(sql)) {
        this.namesChanged.add(tabId)
        this.publish(this.getSnapshot())
      }
      const response = attach ? await this.attachRequest(tabId, queryId, connection.id, jobKey!, attach, options, origin === 'recover')
        : await this.api.execute({ connectionId: connection.id, sessionId: tabId, ...target, sql, startLine, ...bigQuery && startColumn > 1 ? { startColumn } : {}, queryId, ...jobKey ? { jobKey } : {},
        ...options, ...sqlServerOnly.includeActualPlan ? { includeActualPlan: true } : {},
        ...sqlServerOnly.includeClientStatistics ? { includeClientStatistics: true } : {}, ...sqlServerOnly.includeLivePlan ? { includeLivePlan: true } : {}, ...preview ? { preview } : {}, ...fresh ? { noSession: true as const } : {},
        ...readOnly ? { readOnly: true, ...allowDeclareInReadOnly ? { allowDeclareInReadOnly: true } : {} } : {},
        ...lineMap ? { lineMap } : {},
        ...runHints ? { runHints } : {}, ...queryParameters?.length ? { parameters: queryParameters } : {} })
      if (response.ok) {
        // Never place observation metadata in retained summaries, history, result entries or events.
        if (response.value.runProof !== undefined) {
          const { runProof: evidence, ...rest } = response.value
          runProof = evidence
          summary = rest
        } else summary = response.value
        if (summary.status === 'failed' && summary.error?.code === 'READ_ONLY_VIOLATION' && readOnly && !cte) {
          this.setReadOnlyBlocked(tabId, [], summary.error.message)
        }
      }
      else {
        error = response.error; code = response.code
        if (code === 'READ_ONLY_VIOLATION' && readOnly && !cte) this.setReadOnlyBlocked(tabId, [], error)
      }
    } catch (failure) {
      if (reservation) this.dispatchingStatements.delete(queryId)
      error = errorText(failure)
    }
    if (this.disposed) return
    let singleHistoryRecorded = false
    const recordSingleHistory = (): void => {
      if (singleHistoryRecorded || !this.onQueryRecorded || lens && !submitted || attach || preview || !sql.trim() || summary?.status === 'superseded') return
      singleHistoryRecorded = true
      const rawStatus = summary?.status
      const status = rawStatus === 'detached'
        ? 'detached' as const
        : rawStatus === 'cancelled' || code === 'CANCELLED'
          ? 'cancelled' as const
          : rawStatus === 'failed' || rawStatus === 'completedWithErrors' || rawStatus === 'timedOut' || !!error
            ? 'failed' as const
            : 'succeeded' as const
      const durationMs = summary?.elapsedMs ?? Math.max(0, this.now() - execStartedAt)
      const rowCount = summary?.resultSets?.length
        ? summary.resultSets.reduce((sum, set) => sum + set.rowsRead, 0)
        : undefined
      const bytesProcessed = summary?.job?.bytesProcessed
      const hasParameters = Boolean(queryParameters?.length)
      const rawErrorSummary = rawStatus !== 'completed'
        ? (summary?.error?.message
          ?? error
          ?? summary?.messages?.find(entry => entry.kind === 'error')?.text
          ?? (rawStatus === 'timedOut' ? 'Query execution timed out.' : undefined))
        : error
      // Parameter values are strictly session-only: omit raw BigQuery error text on parameterized runs so cast/syntax
      // errors quoting a parameter value are never written to Query History.
      const errorCode = summary?.error?.code ?? code
      const errorSummary = hasParameters && rawErrorSummary
        ? (errorCode
          ? `Parameterized query failed (${errorCode}). Error details omitted to protect parameter values.`
          : 'Parameterized query failed. Error details omitted to protect parameter values.')
        : rawErrorSummary
      // USE can move the live session. A replay still needs the context of the first batch.
      const db = bigQuery ? summary?.database ?? capturedDatabase : capturedDatabase
      const finalDatabase = !bigQuery && summary?.database !== db ? summary?.database : undefined
      const record: QueryHistoryRecordInput = {
        sqlText: sql,
        dialect: bigQuery ? 'bigquery' : 'sqlserver',
        server: connection.displayName || connection.server,
        target: historyTarget(connection),
        ...db ? { database: db } : {},
        ...finalDatabase ? { finalDatabase } : {},
        ...connection.environment ? { environment: connection.environment } : {},
        status,
        durationMs,
        ...rowCount !== undefined ? { rowCount } : {},
        ...bytesProcessed !== undefined ? { bytesProcessed } : {},
        ...errorSummary ? { errorSummary } : {},
        executedAt: execStartedAt
      }
      const receipt = observer?.historyReceipt(tabId, queryId)
      if (receipt) this.onQueryRecorded(record, receipt)
      else this.onQueryRecorded(record)
    }
    this.statistics.finish(tabId, queryId, summary)
    if (sessionGone.has(code) || summary && summary.spid === undefined) this.statistics.sessionEnded(tabId)
    // A run that settles after its tab closed (a cancel that took longer than cancelSettleMs) still frees its results and records history.
    if (!this.documents.get(tabId)) {
      recordSingleHistory()
      // Closed with Leave it running or Cancel the job: a job reported after that is no tab's, so its record goes too.
      if (this.forgotten.delete(queryId) && jobKey) void this.api.dropJobRecords?.(jobKey).catch(() => {})
      this.results.finish(tabId, queryId, { summary, error, code })
      return
    }
    if (this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
      recordSingleHistory()
      this.forgotten.delete(queryId)
      return
    }
    if (summary?.database) this.documents.update(tabId, { database: summary.database })
    if (bigQuery && summary?.job?.location) this.locations.set(tabId, summary.job.location)
    // A summary means the backend ran the script in a session; the first one after a reconnect is a new session.
    let notice: string | undefined
    if (summary && ended) {
      // A Fresh each run query never had what the notice says is gone.
      if (!fresh) notice = (bigQuery ? bigQueryNoticeMessages : noticeMessages)[ended]
    } else if (ended && code !== 'BACKEND_LOST' && this.documents.get(tabId)?.connectionId === connection.id && !this.documents.get(tabId)?.sessionNotice) {
      // It ran in no session, so the next run says it. One the backend stopped under ended with the backend instead.
      this.documents.update(tabId, { sessionNotice: ended })
    }
    if (override?.notes?.length) {
      const notesText = override.notes.join(' ')
      notice = notice ? `${notice} ${notesText}` : notesText
    }
    // A summary carries the session's SPID and login while it is open (none when it was lost or never opened); a failure
    // that left no session ends it, and any other failure leaves the session as it was.
    const session: QuerySession | undefined = summary ? summary.spid === undefined ? undefined : { connectionId: connection.id, spid: summary.spid, login: summary.login }
      : sessionGone.has(code) ? undefined : this.getSnapshot()[tabId]?.session
    // A new backend execution releases this session's old results. Keep Execute reserved until original XML is copied.
    await this.results.finish(tabId, queryId, { summary, error, code, notice, ...planContext ? { planContext } : {} })
    if (this.disposed) return
    if (!this.documents.get(tabId) || this.getSnapshot()[tabId]?.running?.queryId !== queryId) {
      recordSingleHistory()
      return
    }
    // Backend/connection loss can arrive while XML is copied; never restore that execution's now-dead session.
    const liveSession = this.documents.get(tabId)?.connectionId === connection.id && this.connected(tabId) ? session : undefined
    const forgotten = this.forgotten.delete(queryId)
    // Left running or cancelled through the prompt: a job reported after that answer is not the tab's either.
    if (forgotten && jobKey) void this.api.dropJobRecords?.(jobKey).catch(() => {})
    const sessionHeld = this.heldBySession.get(tabId)
    // The backend reports a network failure mid-job as a failed summary (it holds the job in the session), not as an error.
    const lostInSummary = summary?.status === 'failed' && backendGone.has(summary.error?.code as ErrorCode | undefined)
    const lostCode = lostInSummary ? summary!.error!.code as ErrorCode : code
    // Preview Rows reads without a job and never waits behind the session's held jobs: its summary settles none.
    const settledBy = lostInSummary || preview ? undefined : summary
    let jobs = forgotten ? [] : heldAfter(attach, held, [...reported.values()], settledBy, lostCode)
    // A run's summary settles only the detached jobs this backend's session left running (it waited behind those); a
    // restored detached job it never held (its re-attach failed) is still the tab's. A failed run may have failed waiting
    // for them, so it settles none.
    if (!forgotten && settledBy && !attach && settledBy.status !== 'superseded' && settledBy.status !== 'detached' && held?.length) {
      const here = this.detachedHere.get(tabId)
      const kept = held.filter(job => job.detached && (settledBy.status === 'failed' || !here?.has(this.attachKey(job, connection))) && !jobs.includes(job))
      if (kept.length) jobs = [...held.filter(job => jobs.includes(job) || kept.includes(job)), ...jobs.filter(job => !held.includes(job))]
    }
    // A failed run may have failed waiting for them: only a run that got past them settles them.
    if (settledBy && !attach && settledBy.status !== 'superseded' && settledBy.status !== 'failed' && sessionHeld?.size) {
      jobs = jobs.filter(job => job.detached || sessionHeld.get(job.jobId) !== this.attachKey(job, connection))
      this.heldBySession.delete(tabId)
    }
    // A re-attach that failed in its run for a passing reason after its identity check (the backend reported the job, so it
    // adopted the job's session): the next run waits for it too. One that failed at the check holds nothing in the session.
    const keptAttach = attach && settledBy?.status === 'failed' && reported.has(attach.jobId) && jobs.some(job => job.jobId === attach.jobId && job.state === 'running')
    // So does a normal run's job that was still running when the run failed.
    const keptFailed = !attach && settledBy?.status === 'failed' ? jobs.filter(job => !job.detached && job.state === 'running' && reported.has(job.jobId) && !held?.includes(job)) : []
    if ((lostCode === 'CONNECTION_LOST' || keptAttach || keptFailed.length) && bigQuery) {
      const kept = jobs.filter(job => !job.detached && job.state === 'running' && (!held?.includes(job) || job.jobId === attach?.jobId))
      if (kept.length) this.heldBySession.set(tabId, new Map([...[...sessionHeld ?? []].slice(-sessionPromptLimits.jobIds * 8), ...kept.map(job => [job.jobId, this.attachKey(job, connection)] as const)]))
    }
    // The session as the run left it: a run in it reports it; a run outside it (Fresh each run, or Job History's Open Results)
    // leaves it as it was, and a failure that ended it, or a summary that says no session is open, clears it.
    // Left as it was means as it is now: a session that ended while the run went on (a switch to Fresh each run, Leave it
    // running) stays ended.
    const currentBigQuery = this.getSnapshot()[tabId]?.bigQuerySession
    const reportedBigQuery = summary?.bigQuerySession ? { connectionId: connection.id, info: summary.bigQuerySession }
      : fresh || attach?.adopt === false || preview || summary?.status === 'superseded' ? currentBigQuery : summary || sessionGone.has(code) ? undefined : currentBigQuery
    const bigQuerySession = this.documents.get(tabId)?.connectionId === connection.id && this.connected(tabId) && reportedBigQuery?.connectionId === connection.id ? reportedBigQuery : undefined
    // What an adopted session ran before is not known. One that is gone took its names with it.
    if (attach && bigQuerySession) this.namesChanged.add(tabId)
    else if (!bigQuerySession && !jobs.length && !lostInSummary && (summary && summary.status !== 'superseded' || sessionGone.has(code))) this.namesChanged.delete(tabId)
    // A re-attach that adopted its job's session (a tab restored after a restart) runs in that session from now on, whatever
    // the setting says for new tabs.
    if (attach && bigQuerySession && !this.documents.get(tabId)?.bigQueryMode) this.documents.update(tabId, { bigQueryMode: 'session' })
    const prevTabTxn = before?.transaction?.connectionId === connection.id ? before.transaction : undefined
    let liveTxn: TransactionIndicatorState | undefined
    if (this.documents.get(tabId)?.connectionId === connection.id && this.connected(tabId)) {
      if (summary?.tranState !== undefined) {
        if (summary.tranState !== 'none') {
          const openedAt = summary.tranOpenedAt ?? prevTabTxn?.tranOpenedAt ?? (bigQuery ? this.now() : undefined)
          liveTxn = {
            connectionId: connection.id,
            tranCount: summary.tranCount ?? (summary.tranState === 'open' ? 1 : 0),
            tranState: summary.tranState,
            xactState: summary.xactState ?? 'unknown',
            ...openedAt !== undefined ? { tranOpenedAt: openedAt } : {}
          }
        }
      } else if (sessionGone.has(code) || (!bigQuery && summary && !fresh && summary.spid === undefined)) {
        liveTxn = undefined
      } else if (bigQuerySession) {
        if (bigQuerySession.info.transaction === 'open') {
          liveTxn = { connectionId: connection.id, tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: prevTabTxn?.tranOpenedAt ?? this.now() }
        } else if (bigQuerySession.info.transaction === 'unknown') {
          liveTxn = { connectionId: connection.id, tranCount: 0, tranState: 'unknown', xactState: 'unknown', tranOpenedAt: prevTabTxn?.tranOpenedAt ?? this.now() }
        }
      } else if (fresh || attach?.adopt === false || preview || summary?.status === 'superseded') {
        liveTxn = prevTabTxn
      } else {
        liveTxn = prevTabTxn
      }
    }
    const readOnlyBlocked = this.getSnapshot()[tabId]?.readOnlyBlocked
    const running = this.getSnapshot()[tabId]?.running
    const owner = !summary?.job && summary?.status !== 'detached' && running && !running.detached
      ? jobs.find(job => !job.detached && job.jobId === running.jobId && job.project === running.jobProject) : undefined
    const heldOutputJob = owner && { jobId: owner.jobId, project: owner.project }
    const unconfirmed = !bigQuery && (unconfirmedStop(code) || summary?.error?.code === 'CANCEL_UNCONFIRMED')
    this.update(tabId, { summary, error, session: liveSession, ...unconfirmed ? { unconfirmedQueryId: queryId } : {}, ...heldOutputJob ? { heldOutputJob } : {}, ...bigQuerySession ? { bigQuerySession } : {}, ...liveTxn ? { transaction: liveTxn } : {}, ...this.getSnapshot()[tabId]?.resettingBigQuery ? { resettingBigQuery: true as const } : {}, provenance, ...livePlan ? { livePlan } : {}, ...jobs.length ? { jobs } : {}, ...readOnlyBlocked ? { readOnlyBlocked } : {} })
    this.scheduleTxnWarning(tabId, liveTxn)
    // A job that carries on in BigQuery is never unseen: the tab says so, and re-attaches once its connection is back.
    // A re-attach that failed for a passing reason on a live connection is not one whose connection went away.
    const lost = jobs.filter(job => !job.detached && job.state === 'running' && !held?.includes(job) && !keptFailed.includes(job) && (job.jobId !== attach?.jobId || backendGone.has(lostCode)))
    if (lost.length) this.addSessionMessage(tabId, jobStillRunning(lost.map(job => job.jobId)), 'info')
    // Results BigQuery no longer keeps: only Open Results' own tab (adopt false) holds just the job's SQL, which Execute runs
    // again. A restored tab may hold a whole script the job was a selection of, or text edited while it ran.
    if (attach?.adopt === false && (code ?? (summary?.status === 'failed' ? summary.error?.code : undefined)) === 'REMOTE_EXPIRED' && this.documents.getModel(tabId)?.getValue().trim())
      this.addSessionMessage(tabId, attachExpiredRerun, 'info')
    if (keptFailed.length) this.addSessionMessage(tabId, jobHeldAfterFailure(keptFailed.map(job => job.jobId)), 'info')
    // A job left running, or held after a failed run, is followed by this backend already: it is re-attached only after a
    // restart.
    if (keptFailed.length) {
      const tried = this.attachTried.get(tabId) ?? new Map<string, number>()
      for (const job of keptFailed) tried.set(this.attachKey(job, connection), job.createdAt)
      this.attachTried.set(tabId, tried)
    }
    // Both are the session's own: its close ends them, and its state says when they finish.
    if (keptFailed.length || keptAttach) {
      const heldHere = new Set([...this.heldHere.get(tabId) ?? []].slice(-sessionPromptLimits.jobIds * 8))
      for (const job of keptAttach ? [attach] : keptFailed) heldHere.add(this.attachKey(job, connection))
      this.heldHere.set(tabId, heldHere)
    }
    if (summary?.status === 'detached') {
      const tried = this.attachTried.get(tabId) ?? new Map<string, number>()
      for (const job of jobs) tried.set(this.attachKey(job, connection), job.createdAt)
      this.attachTried.set(tabId, tried)
      // The jobs this backend's session left running: only these can be seen to end there (holdsJob).
      const here = new Set([...this.detachedHere.get(tabId) ?? []].slice(-sessionPromptLimits.jobIds * 8))
      for (const job of jobs) if (job.detached && (reported.has(job.jobId) || job.jobId === attach?.jobId)) here.add(this.attachKey(job, connection))
      this.detachedHere.set(tabId, here)
    }
    if (jobs.length) this.reattach()
    observer?.complete(tabId, queryId, summary, runProof)
    if (cte && lens) this.runEvidence?.completePreview(tabId, queryId, lens.request, sql.length, summary, runProof)
    this.events.emit({ type: 'query.finished', tabId, queryId, summary, ...attach ? { attach: { adopt: attach.adopt !== false, origin } } : {}, error })
    recordSingleHistory()
  }
  /** Whether Close Results may ask about the tab's run: a BigQuery job it runs or follows (not an estimate, cost prompt, or multi-target run). */
  canCloseRunningJob(tabId: string): boolean {
    const running = this.getSnapshot()[tabId]?.running
    const document = this.documents.get(tabId)
    return !!running && !!document && !running.multi && !document.multiMode && running.kind !== 'estimate' && !running.finished && running.jobId !== undefined
      && !!this.api.confirmRunningJob && !this.disposed && !this.closingResults.has(running.queryId)
  }
  /** A finish still updates history, memory and the job card while the prompt is open. Only its reveal waits. */
  pendingResultClose(queryId: string): Promise<boolean> | undefined { return this.closingResults.get(queryId) }
  /**
   * Close Results while a BigQuery job runs (docs/bigquery.md): asks Cancel the job, Leave it running or Don't Close. Cancel
   * stops the run as Stop does; Leave sends query.cancel with `detach`, so the run answers `detached` and the tab keeps the
   * job (holdsJob). Resolves, once the run settled, to whether the results may close.
   */
  closeRunningJob(tabId: string): Promise<boolean> {
    const running = this.getSnapshot()[tabId]?.running, run = this.runs.get(tabId)
    if (!running || !run || !this.canCloseRunningJob(tabId)) return Promise.resolve(false)
    const closing = this.confirmResultClose(tabId, running, run).finally(() => {
      this.closingResults.delete(running.queryId)
      if (!this.disposed) this.publish(this.getSnapshot())
    })
    this.closingResults.set(running.queryId, closing)
    this.publish(this.getSnapshot())
    return closing
  }
  private async confirmResultClose(tabId: string, running: RunningQuery, run: Promise<void>): Promise<boolean> {
    const version = this.executionVersion(tabId)
    const current = () => !this.disposed && !!this.documents.get(tabId) && this.executionVersion(tabId) === version
      && (!this.runs.has(tabId) || this.runs.get(tabId) === run)
    const name = this.documents.get(tabId)?.name ?? 'Query'
    let answer
    try {
      const response = await this.api.confirmRunningJob!({ name: name.slice(0, sessionPromptLimits.name), job: { elapsedMs: Math.max(0, this.now() - running.startedAt), ...running.estimateBytes !== undefined ? { estimateBytes: running.estimateBytes } : {}, jobIds: this.heldJobIds(tabId).slice(0, sessionPromptLimits.jobIds) } })
      if (!response.ok) throw new Error(response.error)
      answer = response.value
    } catch (error) { this.notify?.(`Close Results: ${errorText(error)}`); return false }
    // The run may have finished while the box was open: its results close as usual.
    if (answer === 'cancel' || !current()) return false
    if (this.getSnapshot()[tabId]?.running?.queryId === running.queryId) {
      const leave = answer === 'leave'
      try {
        const response = leave ? await this.api.cancel(running.queryId, { detach: true }) : await this.sendCancel(tabId, running.queryId)
        if (!response.ok) throw new Error(response.error)
        if (!response.value.cancelled) throw new Error('The backend no longer has this query running.')
      } catch (error) { this.notify?.(`Close Results: the job could not be ${leave ? 'left running' : 'canceled'}. ${errorText(error)}`); return false }
    }
    if (!current()) return false
    try { await run } catch (error) { this.notify?.(`Close Results: ${errorText(error)}`); return false }
    return current() && !this.isRunning(tabId)
  }
  private sqlStopping(tabId: string, queryId: string, event: SqlStop): void {
    const state = this.getSnapshot()[tabId]
    if (this.disposed || state?.running?.queryId !== queryId) return
    if (state.running.multi ? !state.multiTargets?.some(t => t.targetKey === event.targetKey && t.provider === 'sqlserver') : event.targetKey !== undefined) return
    const stops = [...state.running.sqlStops ?? []]
    const index = stops.findIndex(stop => stop.targetKey === event.targetKey)
    stops[index < 0 ? stops.length : index] = event
    // An individual multi-server target can time out while other targets still need the ordinary Cancel action.
    this.update(tabId, { ...state, running: { ...state.running, ...!state.running.multi ? { canceling: true as const, stopAcknowledged: true as const } : {}, sqlStops: stops } })
    this.results.announce?.(tabId, event.rollingBack ? 'SQL Server is rolling back.' : 'Waiting for SQL Server to finish cancellation.')
  }

  private readonly closingConnections = new Set<string>()
  /** Main confirms the destructive choice. Both main and the backend check that this offer still belongs to this run. */
  async closeStoppingConnection(tabId: string, closeId: string): Promise<void> {
    const running = this.getSnapshot()[tabId]?.running
    if (this.disposed || this.closingConnections.has(closeId) || !running?.sqlStops?.some(stop => stop.closeId === closeId)) return
    this.closingConnections.add(closeId)
    try {
      const result = await this.api.cancel(running.queryId, { closeId })
      if (!result.ok) throw new Error(result.error)
      const state = this.getSnapshot()[tabId]
      if (!this.disposed && result.value.cancelled && state?.running?.queryId === running.queryId) {
        this.update(tabId, { ...state, running: { ...state.running, sqlStops: state.running.sqlStops?.filter(stop => stop.closeId !== closeId) } })
      }
    } catch (error) {
      if (!this.disposed) this.notify?.(`Close Connection: ${errorText(error)}`)
    } finally { this.closingConnections.delete(closeId) }
  }

  /** Cancels the active query, or the one running in `tabId`. */
  async cancel(tabId = this.documents.getSnapshot().activeId): Promise<void> {
    const running = this.getSnapshot()[tabId]?.running
    if (!running || running.canceling || this.disposed) return
    this.runEvidence?.invalidate(tabId)
    // Still waiting on its estimate or cost prompt: nothing was sent, so stopping it is local.
    if (this.stopGated(tabId, running.queryId)) return
    const pending = this.dispatchingStatements.get(running.queryId)
    if (pending) { pending.abort(); return }
    this.results.announce?.(tabId, 'Canceling the query.')
    try {
      const response = await this.sendCancel(tabId, running.queryId)
      if (!response.ok) throw new Error(response.error)
    } catch (error) {
      const state = this.getSnapshot()[tabId]
      if (!this.disposed && state?.running?.queryId === running.queryId) {
        const message = errorText(error)
        this.update(tabId, { ...state, error: message })
        this.notify?.(`${this.documents.get(tabId)?.name ?? 'Query'} could still be running. Varia could not confirm cancellation. ${message}`)
      }
    }
    // A cancel acknowledgement is not completion; keep running until execute settles.
  }
  /** Sends the cancel, with the run marked as stopping at once. A request that fails, or finds nothing to stop, takes the mark back. */
  private async sendCancel(tabId: string, queryId: string): ReturnType<QueryApi['cancel']> {
    const mark = (canceling: boolean) => {
      const state = this.getSnapshot()[tabId]
      if (this.disposed || state?.running?.queryId !== queryId || !!state.running.canceling === canceling || state.running.stopAcknowledged) return
      const { canceling: _canceling, ...running } = state.running
      this.update(tabId, { ...state, running: canceling ? { ...running, canceling } : running })
    }
    mark(true)
    let accepted = false
    try {
      const response = await this.api.cancel(queryId)
      accepted = response.ok && response.value.cancelled
      const state = this.getSnapshot()[tabId]
      if (accepted && !this.disposed && state?.running?.queryId === queryId)
        this.update(tabId, { ...state, running: { ...state.running, canceling: true, stopAcknowledged: true } })
      return response
    } finally { if (!accepted) mark(false) }
  }
  /**
   * Before sessions end (`action`), reads the open transaction of each idle query among `tabIds` from its session (a few
   * at a time, within `stateBudgetMs` in all), then asks in main's message box: first whether to cancel the executing
   * queries (Keep Running is the default), then separately about Read-Only transactions (Roll Back or Cancel) and other
   * open transactions (Yes, commit, is the default). A confirmed SQL tab close hands a pending rollback to the backend.
   * Resolves to how each session ends, or undefined on Cancel or Keep Running. With nothing to ask it returns an empty
   * plan. Varia never commits an executing query's transaction when closing its session. A run still in its
   * checks or prompts has sent nothing, so it is stopped without a question and its idle session is read like any other.
   */
  async confirmSessions(action: SessionAction, tabIds: readonly string[], connectingTo?: { readonly bigQuery: boolean }): Promise<SessionPlan | undefined> {
    const prepared = await this.prepareSessions(action, tabIds, connectingTo)
    if (!prepared?.current()) return undefined
    await this.cancelPreparedSessions(prepared, false)
    return prepared.current() ? prepared.plan : undefined
  }
  /** Read and ask only: a later cancelled save or prompt cannot have already cancelled another tab's execution. */
  async prepareSessions(action: SessionAction, tabIds: readonly string[], connectingTo?: { readonly bigQuery: boolean }): Promise<PreparedSessions | undefined> {
    for (;;) {
      const prepared = await this.askSessions(action, tabIds, connectingTo)
      if (prepared !== 'sent') return prepared
    }
  }
  /** One round of prepareSessions; `sent` when a run that had sent nothing was sent meanwhile, so it is asked about after all. */
  private async askSessions(action: SessionAction, tabIds: readonly string[], connectingTo?: { readonly bigQuery: boolean }): Promise<PreparedSessions | 'sent' | undefined> {
    const candidates = tabIds.flatMap(id => {
      const document = this.documents.get(id), operation = this.getSnapshot()[id]?.running
      const unsent = this.isGated(id)
      // Stopped without a question: an isolated estimate or parse, and a run of which nothing was sent.
      const quiet = unsent || (operation?.kind === 'estimate' && operation.estimateMode !== 'session') || operation?.kind === 'parse', running = !!operation && !quiet
      const multi = !!document?.multiMode
      const targets = multi ? this.getSnapshot()[id]?.multiTargets : undefined
      const bigQueryTargetsOnly = !!targets?.length && targets.every(t => t.provider === 'bigquery')
      // Multi-server tabs use ephemeral per-run sessions (no persistent idle transactions, no detachable BigQuery jobs):
      // running multi-target tabs are always prompted as ordinary executing queries and cancelled via query.cancel.
      const connection = !multi && document?.connectionId ? this.getConnection(document.connectionId) : undefined
      const multiHandles = multi
        ? [...new Set(operation?.connectionIds ?? [])]
          .map(connectionId => {
            const conn = this.getConnection(connectionId)
            return { connectionId, generation: conn?.generation, live: !!conn && !conn.lost }
          })
        : []
      // A BigQuery query holding a job is asked only about it, in the first box (docs/bigquery.md, The prompt): its query
      // runs, or it holds jobs it does not follow, which holdsJob confirms below.
      const bigQuery = !multi && (connection ? connection.providerId === 'bigquery' : isQueryDocument(document) && document?.provider === 'bigquery')
      // Connecting a tab with no live connection to BigQuery (a recovered tab, Change Connection) is how its jobs re-attach:
      // they go with it to the new connection and are not asked about. A SQL Server connection would re-attach nothing.
      const connecting = action === 'changeConnection' && !!connectingTo?.bigQuery && !running && !this.connected(id)
      const holding = bigQuery && (running || (!connecting && !!this.getSnapshot()[id]?.jobs?.length))
      return document ? [{ id, name: document.name.slice(0, sessionPromptLimits.name), multi, running, unsent, quiet, operation, bigQuery, bigQueryTargetsOnly, holding, job: undefined as SessionJob | undefined, outside: undefined as TransactionState | undefined,
        connectionId: document.connectionId, generation: connection?.generation, lost: !!connection?.lost, locked: !!document.readOnlyLock, multiHandles, version: this.executionVersions.get(id), sends: this.sends.get(id),
        state: !multi && !running && this.connected(id) ? mayBeOpen : nothingOpen }] : []
    })
    // A detached job is asked about while the backend still sees it running; a read that fails keeps it asked about.
    const holders = candidates.filter(tab => tab.holding)
    if (holders.length) {
      let expired = false
      const reading = Promise.all(holders.map(async tab => { const holds = await this.holdsJob(tab.id); if (!expired) tab.holding = holds }))
      await Promise.race([reading, this.wait(stateBudgetMs)])
      expired = true
      if (this.disposed) return undefined
    }
    for (const tab of candidates.filter(candidate => candidate.holding)) {
      const state = this.getSnapshot()[tab.id], held = this.heldJobIds(tab.id), jobIds = held.slice(0, sessionPromptLimits.jobIds)
      // A job it does not run is one left running (detached) or held after a failed run, or a restored one not re-attached yet.
      const following = tab.running && !!state?.running && state.running.kind !== 'preview' && state.running.kind !== 'estimate' && state.running.kind !== 'parse', estimateBytes = following ? state.running!.estimateBytes : undefined
      const connectionOf = this.documents.get(tab.id)?.connectionId, live = connectionOf ? this.getConnection(connectionOf) : undefined, heldHere = this.heldHere.get(tab.id)
      const inSession = (job: TabJob) => job.detached || !!live && !!heldHere?.has(this.attachKey(job, live))
      tab.job = { elapsedMs: tab.running && tab.operation ? Math.max(0, this.now() - tab.operation.startedAt) : 0, ...following ? {} : state?.jobs?.some(job => job.state === 'running') && state.jobs.filter(job => job.state === 'running').every(inSession) ? { detached: true as const } : { unattached: true as const }, ...estimateBytes !== undefined ? { estimateBytes } : {}, ...jobIds.length ? { jobIds } : {}, ...held.length > jobIds.length ? { moreJobIds: held.length - jobIds.length } : {} }
      // Its session is asked about only through its job: Cancel the job rolls a transaction back, Leave it running keeps it.
      tab.state = nothingOpen
    }
    // Unless its session holds no job (its jobs are references outside it: restored, or kept from a failed re-attach): Leave
    // it running cannot keep that session's transaction for a job, so the transaction is read and asked about after it.
    const outside = candidates.filter(tab => tab.holding && !tab.running && this.connected(tab.id))
    if (outside.length) {
      let expired = false
      const reading = Promise.all(outside.map(async tab => {
        try {
          const response = await this.api.querySessionState(tab.id)
          if (!expired && response.ok && response.value.job === 'none') tab.outside = response.value.checked ? { transactions: response.value.transactionCount } : mayBeOpen
        } catch { /* Not read: the session is left to keepJob, which refuses a close it cannot carry out. */ }
      }))
      await Promise.race([reading, this.wait(stateBudgetMs)])
      expired = true
      if (this.disposed) return undefined
    }
    const reads = candidates.filter(tab => tab.state !== nothingOpen)
    if (reads.length) {
      let expired = false
      const reading = (async () => {
        for (let next = 0; next < reads.length && !expired; next += sessionRequests)
          await Promise.all(reads.slice(next, next + sessionRequests).map(async tab => { const state = await this.transactionState(tab.id); if (!expired) tab.state = state }))
      })()
      await Promise.race([reading, this.wait(stateBudgetMs)])
      expired = true
      if (this.disposed) return undefined
    }
    const sent = () => !this.disposed && candidates.some(tab => tab.unsent && !!this.documents.get(tab.id) && (this.sends.get(tab.id) !== tab.sends || this.executionVersions.get(tab.id) !== tab.version))
    if (sent()) return 'sent'
    const tabs = candidates.filter(tab => tab.job || tab.running || tab.state.transactions > 0 || tab.state.unchecked)
    if (tabs.length > sessionPromptLimits.tabs) throw new Error('Too many query sessions to review together. Disconnect fewer queries at a time.')
    const running = tabs.filter(tab => tab.running || tab.job), open = tabs.filter(tab => !tab.running && !tab.job)
    const current = (ids?: ReadonlySet<string>) => !this.disposed && candidates.every(tab => {
      if (ids && !ids.has(tab.id)) return true
      const document = this.documents.get(tab.id)
      if (!document || !!document.readOnlyLock !== tab.locked || this.executionVersions.get(tab.id) !== tab.version || this.sends.get(tab.id) !== tab.sends) return false
      if (tab.multi) {
        return !!document.multiMode && tab.multiHandles.every(handle => {
          const conn = this.getConnection(handle.connectionId)
          return handle.live
            ? conn !== undefined && conn.generation === handle.generation && !conn.lost
            : !conn || !!conn.lost
        })
      }
      const connection = tab.connectionId ? this.getConnection(tab.connectionId) : undefined
      // An already-lost connection can still have its tab closed. A strict disconnect requires a live handle.
      return !document.multiMode && document.connectionId === tab.connectionId && connection?.generation === tab.generation
        && (action === 'disconnect' ? !connection?.lost : !!connection?.lost === tab.lost)
    })
    const ask = async (asked: typeof tabs) => {
      if (sent()) return 'sent'
      if (!current()) return 'cancel'
      const response = await this.api.confirmSessions({
        action, tabs: asked.map(tab => ({ name: tab.name, running: tab.running, transactions: tab.running ? 0 : tab.state.transactions, ...!tab.running && tab.state.unchecked ? { unchecked: true as const } : {},
          ...tab.locked && !tab.running && !tab.job ? { readOnlyLock: true as const } : {}, ...tab.bigQuery || tab.bigQueryTargetsOnly ? { provider: 'bigquery' as const } : {}, ...tab.job ? { job: tab.job } : {} }))
      })
      if (!response.ok) throw new Error(response.error)
      return response.value !== 'cancel' && sent() ? 'sent' : current() ? response.value : 'cancel'
    }
    // The first box: executing queries, and BigQuery jobs (Cancel the job, or Leave it running).
    const first = running.length ? await ask(running) : 'proceed'
    if (first === 'sent') return 'sent'
    if (first !== 'proceed' && first !== 'leave') return undefined
    const opened = (state?: TransactionState) => !!state && (state.transactions > 0 || !!state.unchecked)
    // A job left running outside its session can still have a separate transaction to end in that session.
    const leavingOutside = first === 'leave' ? running.filter(tab => tab.job && opened(tab.outside)) : []
    const transactions = [...open, ...leavingOutside.map(tab => ({ ...tab, job: undefined, state: tab.outside! }))]
    // Never apply an unlocked tab's Yes to a Read-Only tab. Rollback also needs an explicit answer.
    const locked = transactions.filter(tab => tab.locked), unlocked = transactions.filter(tab => !tab.locked)
    const lockedAnswer = locked.length ? await ask(locked) : 'rollback'
    if (lockedAnswer !== 'rollback') return lockedAnswer === 'sent' ? 'sent' : undefined
    const answer = unlocked.length ? await ask(unlocked) : 'rollback'
    if (answer === 'sent') return 'sent'
    if (answer !== 'commit' && answer !== 'rollback') return undefined
    const plan = new Map<string, SessionPlanEntry>()
    for (const tab of tabs) {
      // Multi-target runs have no persistent session. An executing query cannot have an approved commit.
      if (tab.multi) continue
      const commit = !tab.running && !tab.locked && answer === 'commit'
      if (!tab.job) plan.set(tab.id, commit ? 'commit' : 'rollback')
      else if (first !== 'leave') plan.set(tab.id, 'cancelJob')
      else if (opened(tab.outside)) plan.set(tab.id, commit ? 'leaveCommit' : 'leaveRollback')
      else plan.set(tab.id, 'leave')
    }
    // A BigQuery job is cancelled or left by its session's close (cancelJob, keepJob), never by query.cancel here.
    // A run still in its checks or prompts is stopped even beside held jobs: it sent nothing.
    const stopping = [...running.filter(tab => !tab.job), ...candidates.filter(tab => tab.quiet)]
    return {
      plan,
      stopping: stopping.map(tab => {
        const targets = this.getSnapshot()[tab.id]?.multiTargets
        const sql = !tab.bigQuery && !tab.quiet && !tab.operation?.kind && (!tab.multi || !!targets?.length && targets.every(t => t.provider === 'sqlserver'))
        return { id: tab.id, queryId: tab.operation!.queryId,
          ...sql && (action === 'close' || action === 'closeAll' || action === 'exit') ? { abandonSql: true as const } : {} }
      }),
      current
    }
  }
  /** Strict disconnects stop on a failed cancellation or unknown outcome, retaining every tab and the live root. */
  async cancelPreparedSessions(prepared: PreparedSessions, strict = true): Promise<void> {
    if (strict && !prepared.current()) throw new Error('A query session changed while confirming disconnect. Review the disconnect again.')
    if (!prepared.stopping.length) return
    for (let next = 0; next < prepared.stopping.length; next += sessionRequests) {
      await Promise.all(prepared.stopping.slice(next, next + sessionRequests).map(async tab => {
        if (this.getSnapshot()[tab.id]?.running?.queryId !== tab.queryId) return
        if (!strict) { await this.cancel(tab.id); return }
        if (this.stopGated(tab.id, tab.queryId)) return
        try {
          const response = await this.sendCancel(tab.id, tab.queryId)
          if (!response.ok) throw new Error(response.error)
        } catch (error) { throw new Error(`Query cancellation failed: ${errorText(error)} The execution outcome may be unknown; no tabs were closed.`) }
      }))
    }
    // A confirmed close gives up the SQL session. Its reader owns the connection until any rollback ends.
    // Keep waiting for strict disconnects, mixed-provider jobs and unacknowledged cancellation requests.
    const waitFor = prepared.stopping.filter(tab => strict || !tab.abandonSql || !this.getSnapshot()[tab.id]?.running?.stopAcknowledged)
    if (waitFor.length) {
      const stopped = Promise.all(waitFor.map(tab => this.runs.get(tab.id)?.catch(() => {})))
      await Promise.race([stopped, this.wait(cancelSettleMs)])
    }
    // Only a persistent session has a second chance to stop the query through query.session.close.
    for (const tab of prepared.stopping) {
      const state = this.getSnapshot()[tab.id]
      if (state?.unconfirmedQueryId === tab.queryId || (state?.running?.queryId === tab.queryId && (strict || state.running.multi && waitFor.includes(tab))))
        throw new Error('A query has not reported completion after cancellation was requested. It may still be running. No tabs were closed. Check its status on the server before trying again.')
    }
  }
  dispose(): void { this.disposed = true; this.requestedAttach.clear(); this.startedBigQueryJobs.clear(); for (const timer of this.txnWarningTimers.values()) clearTimeout(timer); this.txnWarningTimers.clear(); this.txnWarnedOpenedAt.clear(); for (const gated of this.gated.values()) gated.stop.abort(); this.gated.clear(); this.subscription.dispose(); this.statistics.dispose(); this.sources.clear(); this.executionVersions.clear(); this.sends.clear(); this.clearListeners(); this.publish({}) }
}

/** Captures non-default per-cell storage caps for a run so truncation labels reflect the run's actual limits. */
function customCellCaps(text: number, document: number, binary: number): CellCapLimits | undefined {
  if (text === wire.cell.text && document === wire.cell.document && binary === wire.cell.binary) return undefined
  return { text, document, binary }
}
