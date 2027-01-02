// SQL Server Agent's Job Activity Monitor (AG-3, docs/sql-server-agent.md): one document per connection showing every job
// msdb lets the login see, live. The backend reads and filters the jobs (the agent.jobs source); this service owns each
// document's view chip, filter box and column value filters, the expanded job whose last run shows in place, the grid's kept
// state and selection, the tiles' counts, Agent's state from the service probe, and the bulk verbs (Start, Stop, Enable,
// Disable), which send one AG-2 job verb per selected job, one after another, each with its own result line. Change owner and Attach
// schedule (AG-3b) first ask for a login or a shared schedule in a form under the list, then go the same way. Failures are values
// in the snapshot; nothing throws into React.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteRequest, ActionExecuteResult } from '../../../shared/actions/schema'
import type { AgentSchedulesModel } from '../../../shared/actions/agent-schedule'
import { agentBulkText, attachPlan, ownerPlan, ownerUnavailable, type BulkJobPlan } from '../../../shared/agent/bulk'
import { categoryPlan, categoryUnavailable, jobCategoriesDescribe, jobCategoryText, type AgentJobCategory } from '../../../shared/agent/categories'
import { agentLimits } from '../../../shared/agent/catalog'
import { agentHistoryProbe, agentHistorySource, type HistoryRunKey } from '../../../shared/agent/history'
import { sameRun } from '../../../shared/agent/job-history'
import { environmentPreset } from '../../../shared/environments'
import { agentSeesAllJobs, type AgentProfileState } from '../../../shared/agent/profile'
import {
  buildSuspendSnapshot, durableServerTargetId, planSuspendJobs, remainingSnapshotAfterRestore,
  validateSuspendLabel, type ServerSnapshotMatch, type SuspendCandidateJob, type SuspendRestoreDiff, type SuspendSnapshot
} from '../../../shared/agent/suspend-snapshot'
import type { SuspendSnapshotService } from './SuspendSnapshotService'
import {
  agentAvailability, agentBanner, agentBulkTitles, agentJobFilterLimits, agentJobTextColumns, agentJobsProbe, agentJobsSource, agentServiceProbe, bulkCap, bulkUnavailable, jobActivityTabName,
  type AgentAvailability, type AgentBulkFormVerb, type AgentBulkVerb, type AgentJobColumnFilter, type AgentJobsArgs, type AgentJobView, type AgentServiceSample
} from '../../../shared/agent/jobs'
import { liveProbes } from '../../../shared/live/catalog'
import { actionContextValues, actionMenuReasons, actionMenuState } from '../../../shared/actions/catalog'
import type { CommandArgs } from '../core/types'
import type { AgentLongRunSource, ExplorerService } from '../explorer/ExplorerService'
import { isAgentServiceAction } from '../../../shared/actions/catalog'
import type { LiveFacet } from '../../../shared/live/schema'
import { onUnexpectedError } from '../core/errors'
import { findInWindows, listFocus } from '../core/focus'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { gridLimits } from '../grid/constants'
import { portBusy } from '../grid/data'
import { blockRange, type GridSelection } from '../grid/selection'
import type { LiveGrid, LiveGridState } from '../live/LiveGrid'
import { documentOwner, isTransientResultError, type LiveHandle, type LiveProbeSnapshot, type LiveService, type LiveTable } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { agentBinding, freshStartEvidence, noStarts, startResult, type AgentJobStarts, type StartBatch, type StartResult } from './AgentJobStarts'

/** The list's stored columns the service reads back from a selected row (catalogue order, src/shared/live/catalog.ts). */
const columnIndex = Object.fromEntries(liveProbes[agentJobsProbe].tables![0].columns.map((column, index) => [column.id, index])) as Record<string, number>
const readColumns = columnIndex.jobId + 1
/** The selected jobs kept as the selection changes: one over the cap most bulk verbs take. Change category takes more, read when it opens. */
const keptCap = agentLimits.startJobs
/** How often a running bulk verb publishes its lines at most (a frame or so: the count and the lines still move as they go). */
const bulkPublishMs = 50
type GridTable = NonNullable<ReturnType<LiveGrid['getSnapshot']>['table']>

/** The jobs of the selected (sorted) rows: each contiguous run read in windows, which the results worker caps (wire.worker.windowRows). */
async function readJobs(table: GridTable, rows: readonly number[]): Promise<SelectedJob[]> {
  const selected: SelectedJob[] = []
  for (let at = 0; at < rows.length;) {
    let end = at
    while (end + 1 < rows.length && rows[end + 1] === rows[end] + 1) end++
    let window: Awaited<ReturnType<GridTable['handle']['getWindow']>>
    try { window = await table.handle.getWindow(rows[at], end - at + 1, { colStart: 0, colEnd: readColumns, display: false }) } catch (error) {
      // A full results port has room a moment later, as for the grid's own reads: the jobs are still picked.
      if (!portBusy(error)) throw error
      await new Promise(done => setTimeout(done, gridLimits.busyRetryMs))
      continue
    }
    if (window.count <= 0 || window.count > end - at + 1) return []
    for (let row = 0; row < window.count; row++) {
      const cell = (column: string) => window.text[row * readColumns + columnIndex[column]] ?? ''
      if (!cell('jobId') || !cell('name')) return []
      selected.push({ id: cell('jobId').toLowerCase(), name: cell('name'), enabled: cell('enabled') === 'Yes', status: cell('status'), lastRun: cell('lastRun'), owner: cell('owner'), category: cell('category') })
    }
    // A clamped window leaves the rest for the next read. Missing or duplicated identities invalidate the selection.
    at += window.count
  }
  return new Set(selected.map(job => job.id)).size === rows.length ? selected : []
}

/** A job selected in the grid, as its cells read: what a bulk verb sends (its name and the identity msdb listed) and shows. */
export interface SelectedJob {
  readonly id: string
  readonly name: string
  /** Whether the job is currently enabled (`Yes` in `agent.jobs.list`). */
  readonly enabled?: boolean
  readonly status: string
  /** Its last run's start as the grid shows it (yyyy-MM-dd HH:mm:ss, server time), or '' when it never ran. */
  readonly lastRun: string
  /** Its owner as the grid shows it ('' where msdb hides the login); Change owner skips a job that already has the one chosen. */
  readonly owner?: string
  /** Its category as the grid (or Object Explorer's listing) shows it; Change category skips a job already in the one chosen. */
  readonly category?: string
}
export type BulkLineState = 'waiting' | 'running' | StartResult['state']
export interface BulkLine { readonly id: string; readonly name: string; readonly state: BulkLineState; readonly message?: string; readonly activity?: StartResult['activity'] }
export interface BulkOwner {
  readonly current: () => boolean
  readonly starts?: StartBatch
  readonly invalidate: () => void
  cancelled: boolean
}
export const bulkWords: Readonly<Record<BulkLineState, string>> = {
  waiting: 'Waiting', running: 'Sending…', done: 'Done', failed: 'Failed', skipped: 'Not sent', alreadyRunning: 'Already running', unconfirmed: 'Unconfirmed'
}
export function bulkSummary(bulk: Pick<BulkRun, 'running' | 'verb'> & { readonly lines: readonly { readonly state: BulkLineState }[] }): string {
  const count = (state: BulkLineState) => bulk.lines.filter(line => line.state === state).length
  if (bulk.running) return `${bulk.lines.length - count('waiting') - count('running')} of ${bulk.lines.length}`
  const parts = [`${count('done')} ${bulk.verb === 'startJob' ? 'requested' : 'done'}`]
  for (const state of ['alreadyRunning', 'unconfirmed', 'failed', 'skipped'] as const)
    if (count(state)) parts.push(`${count(state)} ${bulkWords[state].toLowerCase()}`)
  return parts.join(', ')
}

/** Only the original owner may end its queue on disconnect. A send in progress may have reached SQL Server. */
export function endBulk<T extends { readonly state: BulkLineState }>(lines: readonly T[], verb: BulkRunVerb): T[] {
  const message = verb === 'startJob' ? 'The connection changed. Check activity.' : 'The connection changed. Check the job state.'
  return lines.map(line => line.state === 'waiting' ? { ...line, state: 'skipped', message: 'The connection changed.' }
    : line.state === 'running' ? { ...line, state: 'unconfirmed', message } : line)
}
/** A bulk verb's run: one line per job, in the order they go; Stop sends no more after the one on its way. */
export interface BulkRun { readonly verb: BulkRunVerb; readonly lines: readonly BulkLine[]; readonly running: boolean; readonly stopping: boolean }
export type BulkRunVerb = AgentBulkVerb | AgentBulkFormVerb
/** Change owner's or Attach schedule's form (AG-3b): the jobs selected when it opened, what its read found, and the value chosen. */
interface BulkFormBase { readonly key: string; readonly jobs: readonly SelectedJob[]; readonly state: 'loading' | 'ready' | 'failed'; readonly error?: string }
export interface OwnerForm extends BulkFormBase { readonly verb: 'changeOwner'; readonly owner: string; readonly sysadmin?: boolean; readonly owners?: readonly string[] }
export interface ScheduleForm extends BulkFormBase { readonly verb: 'attachSchedule'; readonly search: string; readonly picked?: number; readonly model?: AgentSchedulesModel }
/** Change category's form: the categories its read found (each with the jobs the login sees in it) and the one chosen. */
export interface CategoryForm extends BulkFormBase { readonly verb: 'changeCategory'; readonly category: string; readonly categories?: readonly AgentJobCategory[] }
export type BulkForm = OwnerForm | ScheduleForm | CategoryForm

/** Only identity survives hiding the drawer. An inspected run never follows a different occurrence. */
export interface ExpandedJob {
  readonly id: string
  readonly name: string
  readonly current?: boolean
  /** Opened by an activity link, which goes to Last run once the job is known to have ended. */
  readonly fallback?: boolean
  readonly revision?: number
  readonly run?: HistoryRunKey
  readonly step?: number
}

export interface JobActivityState {
  readonly id: string
  readonly connectionId?: string
  /** The drawer's live binding. A reconnect can reuse the previous connection ID. */
  readonly connectionGeneration?: number
  /** Durable server target identity preserved across disconnects so offline Maintenance Suspend snapshots remain inspectable/dismissible. */
  readonly targetId: string
  /** Optional connection-target UUID preserved for matching legacy targetId-keyed snapshots. */
  readonly connectionTargetId?: string
  readonly server: string
  readonly label: string
  readonly linux: boolean
  readonly profile?: AgentProfileState
  readonly view: AgentJobView
  readonly text: string
  readonly columnFilters: readonly AgentJobColumnFilter[]
  /** The job inspected below the grid, independent of the bulk selection. */
  readonly expanded?: ExpandedJob
  /** The expanded job or its connection changed. Wait for a fresh last-run table before using the retained rows. */
  readonly lastRunPending?: boolean
  readonly selected: readonly SelectedJob[]
  /** The selection holds more jobs than most bulk verbs take (agentLimits.startJobs); only Change category (bulkCap) takes them all. */
  readonly overCap: boolean
  /** How many rows are selected, to one over Change category's cap. Known at once, where `selected` waits for the rows to be read: the bar's
   *  count and what is enabled follow this. */
  readonly selectionCount?: number
  readonly bulk?: BulkRun
  readonly form?: BulkForm
  /** True when the Suspend Jobs confirmation dialog/popover is open for this monitor. */
  readonly suspendOpen?: boolean
  /** The tiles' counts from the last list sample, in the probe's series order (null where none yet). */
  readonly counts?: readonly (number | null)[]
  readonly service?: AgentServiceSample
  readonly facets: Readonly<Record<string, LiveFacet>>
}
export interface JobActivitySnapshot { readonly documents: Readonly<Record<string, JobActivityState>> }

/** How the document's view ended by failing (a login msdb refuses, PERMISSION_DENIED; Agent XPs off at open, AGENT_DISABLED). */
export interface JobActivityEnd { readonly code?: string; readonly message: string; readonly denied: boolean }

export function focusJobActivity(id: string): void { listFocus(findInWindows(`[data-agent-jobs="${CSS.escape(id)}"]`))?.focus() }

export interface JobActivityServiceOptions extends CustomDocumentTargetOptions {
  readonly starts?: AgentJobStarts
  /** The Agent node's service verbs (AG-10): Start Agent on the Agent stopped chip runs explorer.startAgent on this node. */
  readonly explorer?: Pick<ExplorerService, 'agentMenuNode'>
  /** The long-run registry: a start, stop or restart of Agent ending on a monitor's connection reads it again at once (AG-10). */
  readonly longRuns?: AgentLongRunSource
  readonly api: Pick<VariaApi, 'executeObjectAction' | 'describeObject'> & Partial<Pick<VariaApi, 'agentHistoryMessage' | 'cancelObjectActions' | 'writeClipboardText' | 'agentProfile'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe' | 'focusActive'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly focus?: (id: string) => void
  /** A Change category run that changed at least one job (or found it already there): its connection's listed categories are read again. */
  readonly categoriesChanged?: (connectionId: string) => void
  readonly jobChanged?: (connectionId: string, jobId: string, name: string) => void
  /** Persisted Maintenance "Suspend & Restore" Snapshots store. */
  readonly suspendSnapshots?: SuspendSnapshotService
  /** Bounded wait for a fresh `agent.jobs.list` sample triggered before Maintenance Suspend (default 5_000 ms). */
  readonly preSuspendRefreshTimeoutMs?: number
  readonly now?: () => Date
  readonly newId?: () => string
}

export const jobActivityText = {
  denied: "This login cannot read SQL Server Agent's jobs: msdb grants them to sysadmin and to members of SQLAgentUserRole, SQLAgentReaderRole and SQLAgentOperatorRole.",
  failed: 'Job Activity Monitor stopped reading the jobs.',
  bulkDone: (verb: BulkRunVerb, done: number, total: number) => `${agentBulkTitles[verb].line}: ${done} of ${total} ${total === 1 ? 'job' : 'jobs'} done.`,
  lineDone: { startJob: 'Start requested', stopJob: 'Stop requested', enable: 'Enabled', disable: 'Disabled', changeOwner: 'Owner changed', attachSchedule: 'Attached', changeCategory: 'Category changed' } satisfies { readonly [V in BulkRunVerb]: string },
  skipped: 'Canceled.',
  lost: 'The connection closed; the outcome is unknown.'
} as const

/** The args a document's state sends: only what applies. */
export function jobActivityArgs(state: Pick<JobActivityState, 'expanded' | 'columnFilters'>): AgentJobsArgs {
  // Only filters both schemas accept: one that names something, and an excluding one only with values and without (Non-blanks).
  const filters = state.columnFilters.filter(filter => (filter.values?.length || filter.blanks || filter.nonBlanks) && !(filter.exclude && (!filter.values?.length || filter.nonBlanks))).map(filter => ({
    ...filter, ...filter.values ? { values: filter.values.slice(0, agentJobFilterLimits.values).map(value => value.slice(0, agentJobFilterLimits.chars)) } : {}
  }))
  return { ...state.expanded && !state.expanded.current ? { expand: state.expanded.id } : {}, ...filters.length ? { filters } : {} }
}
/** How many filters Clear filters clears: the view chip, the filter box and each column's. */
export const activeFilters = (state: Pick<JobActivityState, 'view' | 'text' | 'columnFilters'>): number => (state.view === 'all' ? 0 : 1) + (state.text.trim() ? 1 : 0) + state.columnFilters.length

/** What the list probe's state says about the document: a failure of the list itself (an error naming no table: one beside a
 *  sample names the part it left empty, the elapsed times or the last run; AGENT_DISABLED the banner explains), whether the rows
 *  are stale, and why the last run could not be read. */
export function listProblems(probe: LiveProbeSnapshot | undefined): { readonly failure?: { readonly code?: string; readonly message: string }; readonly stale: boolean; readonly lastRun?: string } {
  const error = probe?.error
  const list = !!error && !error.tables
  const failure = list && error.code !== 'AGENT_DISABLED' && (probe.state === 'failing' || probe.state === 'stale') ? { code: error.code, message: error.message } : undefined
  return { ...failure ? { failure } : {}, stale: probe?.state === 'stale' || (probe?.state === 'failing' && list), ...error?.tables?.includes(1) ? { lastRun: error.message } : {} }
}

/** A result line's words for one job's verb. */
export function bulkLine(verb: BulkRunVerb, result: ApiResult<ActionExecuteResult> | undefined, thrown?: unknown): Pick<BulkLine, 'state' | 'message'> {
  if (verb === 'startJob') return startResult(result)
  if (thrown !== undefined) return { state: 'failed', message: thrown instanceof Error ? thrown.message : String(thrown) }
  if (!result) return { state: 'failed', message: jobActivityText.lost }
  if (!result.ok) return { state: 'failed', message: result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST' ? jobActivityText.lost : result.error }
  if (result.value.error) return { state: 'failed', message: result.value.error.message }
  return { state: 'done', message: jobActivityText.lineDone[verb] }
}

/** The rows a selection holds, in order, at most `cap` (a bulk verb's limit plus one, to know the limit is passed). */
export function selectionRows(selection: GridSelection, rows: number, columns: number, cap: number): number[] {
  const set = new Set<number>()
  for (const block of selection.blocks) {
    const range = blockRange(block, rows, columns)
    for (let row = range.top; row <= range.bottom && set.size < cap; row++) set.add(row)
    if (set.size >= cap) break
  }
  if (set.size < cap && selection.active.row >= 0 && selection.active.row < rows) set.add(selection.active.row)
  return [...set].sort((a, b) => a - b)
}

/**
 * The Job Activity Monitor documents (custom document kind 'agentJobActivity'), one per connection: the Agent node's and the
 * Job Activity Monitor node's menus and the palette open it, or show the open one.
 */
export class JobActivityService extends SnapshotStore<JobActivitySnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentJobActivity' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly stopFollowing: () => void
  private readonly handles = new Map<string, LiveHandle>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly grids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number; reading?: Promise<void>; picked?: { readonly table: GridTable; readonly rows: readonly number[] } }>()
  private readonly watches = new Map<string, () => void>()
  private readonly drawerAnnouncements = new Map<string, string>()
  private readonly listSampleSeq = new Map<string, number>()
  private readonly listFilteredPending = new Map<string, boolean>()
  private readonly listFilteredRequiredSeq = new Map<string, number>()
  private readonly unfilteredWaiters = new Map<string, Set<{ readonly minSeq: number; readonly requiredSeq: number; readonly resolve: (ok: boolean) => void }>>()
  private readonly profileReads = new Map<string, { readonly connectionId: string; readonly promise: Promise<AgentProfileState | undefined> }>()
  private readonly targetBindings: CustomDocumentTargets
  private readonly batches = new Map<string, BulkOwner>()
  private disposed = false

  constructor(private readonly options: JobActivityServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    const follow = () => { try { this.following() } catch (failure) { onUnexpectedError(failure) } }
    const stopDocuments = options.documents.subscribe(follow), stopConnections = options.connections.subscribe(follow)
    let running = this.agentRuns()
    const stopRuns = options.longRuns?.subscribe(() => {
      const now = this.agentRuns()
      const ended = [...running].filter(connectionId => !now.has(connectionId))
      running = now
      for (const state of Object.values(this.getSnapshot().documents)) if (state.connectionId && ended.includes(state.connectionId)) this.refresh(state.id)
    })
    this.stopFollowing = () => { stopDocuments(); stopConnections(); stopRuns?.() }
  }
  /** The connections a start, stop or restart of Agent runs on now. */
  private agentRuns(): Set<string> {
    return new Set((this.options.longRuns?.getSnapshot().runs ?? []).filter(run => isAgentServiceAction(run.kind)).map(run => run.connectionId))
  }

  get(id: string | undefined): JobActivityState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.handles.get(id) }
  gridState(id: string): LiveGridState {
    let state = this.gridStates.get(id)
    if (!state) this.gridStates.set(id, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }
  /** Agent's state for a document, by its service probe's last sample. */
  availability(id: string): AgentAvailability { return agentAvailability(this.get(id)?.service) }
  /** While the expanded job's last run is unread, what the panel says in place of table 1 (another job's, or none). */
  lastRunWaiting(id: string): { readonly text: string; readonly failed: boolean } | undefined {
    if (!this.get(id)?.lastRunPending) return undefined
    if (!this.live(id)) return { text: 'The last run is read when the server is connected again.', failed: false }
    // The list failing whole reads no last run: say so rather than reading forever.
    const error = this.handles.get(id)?.getSnapshot().probes[agentJobsProbe]?.error
    if (error && !error.tables?.length) return { text: error.code === 'AGENT_DISABLED' ? 'The last run is read once SQL Server Agent can run jobs again.' : `The last run could not be read: ${error.message}`, failed: true }
    return { text: 'Reading the last run…', failed: false }
  }
  /** What the header shows of Agent's state: a lost connection's last service reading is no news, so they wait (pending) for a live one. */
  shownAvailability(id: string): AgentAvailability { return this.live(id) ? this.availability(id) : 'pending' }
  /** Whether the header's Agent stopped chip offers Start (Agent stopped, its service not Disabled): only then does the monitor follow the
   *  Agent node's verb, so the tree's and the status's publishes cost a running monitor nothing. */
  startAgentOffered(id: string): boolean {
    const state = this.get(id)
    return !!state && agentBanner(this.shownAvailability(id), state.service, true, state.linux)?.start === true
  }
  /**
   * What Start Agent on the Agent stopped chip runs (AG-10): explorer.startAgent on the connection's Agent node (the tree's row, or the
   * object with the same facts), with the monitor's own service reading where the tree has none, and why the verb is greyed (Varia off
   * Windows, a Linux server, Managed Instance, a cluster, a start or stop already running, a Disabled service); undefined without a server.
   */
  startAgentTarget(id: string): { readonly args: CommandArgs; readonly reason?: string } | undefined {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id)) return undefined
    const node = this.options.explorer?.agentMenuNode(state.connectionId, { ...state.service?.serviceState !== undefined ? { state: state.service.serviceState } : {}, ...state.service?.startupType !== undefined ? { startup: state.service.startupType } : {}, ...state.service?.clustered === 1 ? { clustered: true } : {} })
    if (!node) return undefined
    const reason = actionMenuReasons(node).startAgent
    // The verb's precondition reads the selection's action keys: the node's stand in for them, as a Search Objects result's do.
    return { args: { target: { kind: 'explorer', node }, state: actionContextValues(actionMenuState(node)) }, ...reason ? { reason } : {} }
  }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  open(connectionId: string): string {
    if (this.disposed) throw new Error('Job Activity Monitor is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    const existing = Object.values(this.getSnapshot().documents).find(state => state.connectionId === connectionId)
    if (existing) { this.options.documents.activate(existing.id); return existing.id }
    const label = connection.displayName || connection.server
    const document = this.options.documents.openCustom('agentJobActivity', jobActivityTabName(label), connection.id, 'msdb')
    this.targetBindings.bind(document.id, connection.id)
    const state: JobActivityState = {
      id: document.id, connectionId: connection.id, connectionGeneration: connection.generation, targetId: durableServerTargetId(connection), ...connection.targetId ? { connectionTargetId: connection.targetId } : {}, server: connection.server, label, linux: !!connection.linux, view: 'all', text: '', columnFilters: [], selected: [], overCap: false, facets: {}
    }
    this.put(state)
    this.subscribeLive(state)
    void this.ensureProfile(document.id)
    void this.options.suspendSnapshots?.ensureLoaded()
    return document.id
  }

  private subscribeLive(state: JobActivityState): void {
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    const handle = this.options.live.open({
      connectionId: state.connectionId!, source: agentJobsSource, args: jobActivityArgs(state),
      probes: [{ probe: agentJobsProbe, intervalMs: liveProbes[agentJobsProbe].intervalMs.default }, { probe: agentServiceProbe, intervalMs: liveProbes[agentServiceProbe].intervalMs.default }]
    }, {
      ...owner,
      connectionId: () => this.live(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined,
      connectionGeneration: () => this.get(state.id)?.connectionGeneration,
      subscribe: listener => {
        const stopOwner = owner.subscribe(listener), stopConnections = this.options.connections.subscribe(listener)
        return () => { stopOwner(); stopConnections() }
      }
    })
    this.handles.set(state.id, handle)
    // Capture the eligible requests with the sample, even when an older read is still in flight.
    let version: string | undefined, reading = false
    let queued: (() => Promise<void>) | undefined
    const readLatest = async () => {
      if (reading) return
      reading = true
      try {
        while (queued && this.handles.get(state.id) === handle) {
          const read = queued
          queued = undefined
          await read()
        }
      } finally { reading = false }
    }
    const ticks = handle.onTick(({ tick }) => {
      let patch: Partial<JobActivityState> = {}
      for (const sample of tick.samples) {
        if (sample.probe === agentJobsProbe) {
          // A real read only: a resorted sample re-sends the rows held from before the expand change.
          const argsState = handle.argsState?.(agentJobsProbe)
          if (!sample.resorted && this.get(state.id)?.lastRunPending && this.live(state.id) && (!argsState || argsState.appliedSeq === argsState.seq)
            && sample.tables?.some(table => table.table === 1)
            && !tick.errors?.some(error => error.probe === agentJobsProbe && (!error.tables || error.tables.includes(1)))) {
            patch = { ...patch, lastRunPending: false }
          }
          if (sample.metrics) patch = { ...patch, counts: [...sample.metrics] }
          const list = sample.tables?.find(table => table.table === 0)
          const facets = list?.facets
          if (facets?.length) patch = { ...patch, facets: { ...this.get(state.id)?.facets, ...patch.facets, ...Object.fromEntries(facets.map(facet => [facet.column, facet])) } }
          const nextSeq = (this.listSampleSeq.get(state.id) ?? 0) + 1
          this.listSampleSeq.set(state.id, nextSeq)
          const currentState = this.get(state.id)
          if (list && currentState?.connectionId && freshStartEvidence(tick, sample)) {
            const next = `${list.descriptor.generation}:${list.descriptor.resultId}:${list.revision}`
            if (version !== next) {
              version = next
              const table = handle.table(agentJobsProbe, 0)
              const completed = this.options.starts?.completions(currentState.connectionId)
              // A repeated tick can wrap the very same revision in a new LiveTable.
              const current = () => this.handles.get(state.id) === handle && version === next
              queued = table && completed ? () => this.matchCompletions(table, completed, current) : undefined
              if (queued) void readLatest()
            }
          }
          const requiredPendingSeq = this.listFilteredRequiredSeq.get(state.id) ?? 0
          const argsAppliedForPending = argsState === undefined || argsState.appliedSeq >= requiredPendingSeq
          if (currentState && activeFilters(currentState) === 0 && !sample.resorted && argsAppliedForPending) {
            this.listFilteredPending.set(state.id, false)
            const waiters = this.unfilteredWaiters.get(state.id)
            if (waiters) {
              for (const waiter of [...waiters]) {
                const argsApplied = argsState === undefined || argsState.appliedSeq >= waiter.requiredSeq
                if (nextSeq > waiter.minSeq && argsApplied) {
                  waiters.delete(waiter)
                  waiter.resolve(true)
                }
              }
              if (waiters.size === 0) this.unfilteredWaiters.delete(state.id)
            }
          }
        }
        if (sample.probe === agentServiceProbe && sample.status) {
          // Every service sample carries what it read; a value left out is unknown, so the sample replaces the last whole.
          const value = (id: string) => { const entry = sample.status!.find(item => item.id === id); return typeof entry?.value === 'number' ? entry.value : undefined }
          const service: AgentServiceSample = { agentXps: value('agentXps'), serviceState: value('serviceState'), startupType: value('startupType'), clustered: value('clustered') }
          const before = this.get(state.id)?.service
          if (before?.agentXps !== service.agentXps || before?.serviceState !== service.serviceState || before?.startupType !== service.startupType || before?.clustered !== service.clustered) patch = { ...patch, service }
          // Agent usable while the list stopped on AGENT_DISABLED (it may have restarted between two service samples): read again
          // so the list resumes by itself.
          if (agentAvailability(service) === 'running' && handle.getSnapshot().probes[agentJobsProbe]?.error?.code === 'AGENT_DISABLED') handle.refresh()
        }
      }
      if (Object.keys(patch).length) this.patch(state.id, patch)
    })
    this.watches.set(state.id, () => ticks.dispose())
  }

  /** Read three columns from the same snapshot, even for jobs outside the watch cap. */
  private async matchCompletions(table: LiveTable, completed: import('./AgentJobStarts').CompletedJob, current: () => boolean): Promise<void> {
    const total = Math.min(table.descriptor.rowsAvailable, agentLimits.listRows)
    try {
      for (let first = 0; first < total && current();) {
        let count = total - first
        const read = async (colStart: number) => {
          const page = await table.handle.getWindow(first, count, { colStart, colEnd: colStart + 1, display: false })
          count = Math.min(count, page.count)
          return page.text
        }
        const status = await read(columnIndex.status)
        if (!current() || count <= 0) return
        const lastRun = await read(columnIndex.lastRun)
        if (!current() || count <= 0) return
        const jobs = await read(columnIndex.jobId)
        if (!current() || count <= 0) return
        for (let row = 0; row < count; row++) {
          if (jobs[row] && status[row]) completed(jobs[row], lastRun[row] ?? '', status[row] !== 'Idle')
        }
        first += count
      }
    } catch (error) {
      if (current() && !isTransientResultError(error)) onUnexpectedError(error)
    }
  }

  private following(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      const batch = this.batches.get(state.id)
      if (batch && !batch.current()) batch.invalidate()
      const connectionGeneration = this.liveConnection(state.id, connectionId)?.generation
      if (connectionId === state.connectionId && connectionGeneration === state.connectionGeneration) continue
      // Keep the inspected identity, but never its snapshot or message across loss, even if React batches the reconnect.
      const drawer = {
        connectionGeneration,
        expanded: state.expanded && { ...state.expanded, revision: (state.expanded.revision ?? 0) + 1 },
        lastRunPending: !!jobActivityArgs(state).expand
      }
      if (connectionId !== state.connectionId) {
        const connection = connectionId ? this.options.connections.getSnapshot().find(item => item.id === connectionId) : undefined
        // Preserve durable targetId across disconnects so offline snapshots stay accessible.
        const targetId = connection ? durableServerTargetId(connection) : state.targetId
        this.profileReads.delete(state.id)
        this.patch(state.id, {
          connectionId, targetId,
          ...(connection?.targetId ? { connectionTargetId: connection.targetId } : {}),
          ...(connection ? { server: connection.server } : {}),
          profile: undefined, selected: [], overCap: false, form: undefined, ...drawer
        })
        if (!connectionId) this.cancelUnfilteredWaiters(state.id)
        else void this.ensureProfile(state.id)
      } else this.patch(state.id, drawer)
    }
  }

  /** How the view ended, when it failed: the document then says why in place of its rows. */
  ended(id: string): JobActivityEnd | undefined {
    const snapshot = this.handles.get(id)?.getSnapshot()
    // msdb refusing the list stops only that probe (the service probe needs no permission), so the view itself stays live.
    const list = snapshot?.probes[agentJobsProbe]?.error
    if (snapshot?.status !== 'ended' && list?.code === 'PERMISSION_DENIED' && !list.tables) return { code: list.code, message: jobActivityText.denied, denied: true }
    if (snapshot?.status !== 'ended' || (snapshot.ended ? snapshot.ended.ended !== 'failed' : !snapshot.error)) return undefined
    const code = snapshot.ended?.code ?? snapshot.error?.code
    const denied = code === 'PERMISSION_DENIED'
    return { ...code ? { code } : {}, message: denied ? jobActivityText.denied : snapshot.ended?.message ?? snapshot.error?.message ?? jobActivityText.failed, denied }
  }

  // --- View, filters and the expanded job --------------------------------------------------------------------------------

  setView(id: string, view: AgentJobView): void {
    const state = this.get(id)
    if (!state || state.view === view) return
    this.patch(id, { view })
    this.handles.get(id)?.setProbe(agentJobsProbe, { view: view === 'all' ? undefined : view })
  }
  setText(id: string, text: string): void {
    const state = this.get(id)
    if (!state || state.text === text) return
    this.patch(id, { text })
    const trimmed = text.trim()
    this.handles.get(id)?.setProbe(agentJobsProbe, { filter: trimmed ? { text: trimmed.slice(0, 128), columns: [...agentJobTextColumns] } : undefined })
  }
  setColumnFilter(id: string, column: AgentJobColumnFilter['column'], filter: { readonly values?: readonly string[]; readonly blanks?: boolean; readonly nonBlanks?: boolean; readonly exclude?: boolean } | undefined): void {
    const state = this.get(id)
    if (!state) return
    const others = state.columnFilters.filter(item => item.column !== column)
    const { values, ...flags } = filter ?? {}
    this.setState(id, { columnFilters: filter ? [...others, { column, ...flags, ...values ? { values: [...values] } : {} }] : others })
  }
  /** A tile pressed: its view chip, or Between retries' Status filter; pressed again, back to All (or that filter off). */
  applyTile(id: string, applies: { readonly view: Exclude<AgentJobView, 'all'> } | { readonly status: string }): void {
    const state = this.get(id)
    if (!state) return
    if ('view' in applies) {
      const nextView = state.view === applies.view ? 'all' : applies.view
      // Activating a view tile clears any conflicting Status column filter (e.g. Between retries) so tiles stay mutually exclusive.
      if (nextView !== 'all' && state.columnFilters.some(filter => filter.column === 'status')) {
        this.setView(id, nextView)
        this.setColumnFilter(id, 'status', undefined)
        return
      }
      this.setView(id, nextView)
      return
    }
    const current = state.columnFilters.find(filter => filter.column === 'status')
    const on = isStatusTileFilter(current, applies.status)
    // Activating the Between retries tile clears any conflicting view tile (Running / Failed / Disabled).
    if (!on && state.view !== 'all') this.setView(id, 'all')
    this.setColumnFilter(id, 'status', on ? undefined : { values: [applies.status] })
  }
  tilePressed(id: string, applies: { readonly view: Exclude<AgentJobView, 'all'> } | { readonly status: string }): boolean {
    const state = this.get(id)
    if (!state) return false
    if ('view' in applies) return state.view === applies.view
    const current = state.columnFilters.find(filter => filter.column === 'status')
    return isStatusTileFilter(current, applies.status)
  }
  clearColumnFilters(id: string): void {
    if (this.get(id)?.columnFilters.length) this.setState(id, { columnFilters: [] })
  }
  clearFilters(id: string): void {
    const state = this.get(id)
    if (!state) return
    const hadView = state.view !== 'all'
    const hadText = state.text !== ''
    const hadColumns = state.columnFilters.length > 0
    if (!hadView && !hadText && !hadColumns) return
    this.listFilteredPending.set(id, true)
    if (hadView || hadText) {
      this.patch(id, { view: 'all', text: '' })
      this.handles.get(id)?.setProbe(agentJobsProbe, {
        ...hadView ? { view: undefined } : {},
        ...hadText ? { filter: undefined } : {}
      })
    }
    if (hadColumns) this.setState(id, { columnFilters: [] })
    const requiredSeq = this.handles.get(id)?.argsState?.(agentJobsProbe).seq ?? 0
    this.listFilteredRequiredSeq.set(id, requiredSeq)
  }
  /** An explicit activity link must not toggle an already visible job closed. */
  viewRunActivity(connectionId: string, jobId: string, jobName: string): string {
    const id = this.open(connectionId)
    this.setState(id, { expanded: { id: jobId.toLowerCase(), name: jobName, current: true, fallback: true, revision: (this.get(id)?.expanded?.revision ?? 0) + 1 } })
    this.options.documents.focusActive()
    return id
  }

  /** The drawer's Current run says the job is not running. An activity link then shows Last run, except while a requested start is still unanswered:
   *  Agent may not have begun that run yet, and Last run would be the one before it. */
  currentRunIdle(id: string): void {
    const state = this.get(id), job = state?.expanded
    if (!job?.fallback || !job.current || !state?.connectionId || this.options.starts?.pending(state.connectionId, job.id)) return
    this.showRun(id, false)
  }

  showRun(id: string, current: boolean): void {
    const job = this.get(id)?.expanded
    if (job) this.setState(id, { expanded: { id: job.id, name: job.name, current, revision: (job.revision ?? 0) + 1 } })
  }

  inspectRun(id: string, job: ExpandedJob, run: HistoryRunKey, step?: number): void {
    if (this.get(id)?.expanded !== job || run.job !== job.id || (sameRun(job.run, run) && job.step === step)) return
    this.patch(id, { expanded: { ...job, run, step } })
  }

  drawerOwner(id: string) {
    return documentOwner(id, this.options.documents, this.options.panes, this.options.groups)
  }

  /** The drawer remounts on tab switches and connection renewal. Only a different inspected run or event can announce again. */
  claimRunNotice(id: string, run: HistoryRunKey, event: 'finished' | 'newer'): string | undefined {
    const state = this.get(id)
    if (!state || !sameRun(state.expanded?.run, run)) return
    const key = JSON.stringify(['agent.drawer', id, state.targetId, run.job, run.instance, event])
    if (this.drawerAnnouncements.get(id) === key) return
    this.drawerAnnouncements.set(id, key)
    return key
  }

  /** Only a visible drawer can request history. The jobs list already supplies the latest finished run. */
  openRunPreview(id: string, jobId: string, requested?: HistoryRunKey): LiveHandle | undefined {
    const owner = this.drawerOwner(id), state = this.get(id)
    if (!state?.connectionId || !this.live(id) || state.expanded?.id !== jobId || !owner.visible() || (requested && requested.job !== jobId)) return
    return this.options.live.open({
      connectionId: state.connectionId, source: agentHistorySource,
      args: { jobs: [jobId], ...requested ? { run: requested, fixed: true } : { discover: true } },
      probes: [{ probe: agentHistoryProbe, intervalMs: liveProbes[agentHistoryProbe].intervalMs.default }]
    }, { ...owner, key: 'agent-run-preview:' + id, connectionId: () => this.live(id) && owner.connectionId?.() === state.connectionId ? state.connectionId : undefined })
  }

  /** The chevron: show (or, for the job shown, hide) a job's last run below the grid. */
  toggleExpanded(id: string, job: { readonly id: string; readonly name: string } | undefined): void {
    const state = this.get(id)
    if (!state) return
    const same = !!job && state.expanded?.id.toLowerCase() === job.id.toLowerCase()
    this.setState(id, { expanded: !job || same ? undefined : { id: job.id.toLowerCase(), name: job.name } })
  }

  /** The bar's Last run: the one picked job's, once it is read. */
  async toggleLastRun(id: string): Promise<void> {
    const jobs = await this.settledSelection(id)
    if (jobs.length === 1) this.toggleExpanded(id, jobs[0])
  }

  private setState(id: string, patch: Pick<Partial<JobActivityState>, 'expanded' | 'columnFilters'>): void {
    const before = this.get(id)
    if (!before) return
    const next = { ...before, ...patch }
    const changed = jobActivityArgs(before).expand !== jobActivityArgs(next).expand
    this.patch(id, { ...'expanded' in patch && !patch.expanded ? { ...patch, expanded: undefined } : patch, ...changed ? { lastRunPending: !!jobActivityArgs(next).expand } : {} })
    if (JSON.stringify(jobActivityArgs(next)) === JSON.stringify(jobActivityArgs(before))) return
    const handle = this.handles.get(id)
    if (!handle) return
    // Set while disconnected too: the subscription after a reconnect takes the args set meanwhile.
    // An expanded-job change reads SQL, so carry refresh in the same update while live (bypassing load-guard slowdowns); column filters recompute in memory.
    handle.setArgs(jobActivityArgs(next), changed && this.live(id) ? { refresh: true } : undefined)
    if (!this.live(id)) return
    const snapshot = handle.getSnapshot()
    if (snapshot.status === 'ended' || snapshot.status === 'dormant' || (!changed && snapshot.probes[agentJobsProbe]?.error?.terminal)) handle.refresh()
  }

  // --- The grid and its selection ----------------------------------------------------------------------------------------

  attachGrid(id: string, grid: LiveGrid | undefined): void {
    this.grids.get(id)?.stop()
    this.grids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.selectionChanged(id)), read: 0 }
    this.grids.set(id, entry)
    this.selectionChanged(id)
  }
  grid(id: string): LiveGrid | undefined { return this.grids.get(id)?.grid }
  /** The selected jobs once the grid's selection has been read: a click just before (Enter, a double-click) is read first. */
  async settledSelection(id: string, verb?: BulkRunVerb): Promise<readonly SelectedJob[]> {
    const entry = this.grids.get(id)
    for (let reading = entry?.reading; entry && reading; reading = entry.reading === reading ? undefined : entry.reading) await reading.catch(() => {})
    const state = this.get(id)
    // Past the kept jobs a verb that takes more (Change category) reads the whole selection now, up to its cap.
    if (!entry || !state?.overCap || bulkCap(verb) <= keptCap) return state?.selected ?? []
    const { table, selection } = entry.grid.getSnapshot()
    if (!table || !selection) return []
    const read = entry.read
    try {
      const jobs = await readJobs(table, selectionRows(selection, table.descriptor.rowsAvailable, table.descriptor.columns.length, bulkCap(verb)))
      // A selection changed during the read is read again from the start; the jobs read for the old one are not acted on.
      return entry.read === read ? jobs : this.settledSelection(id, verb)
    } catch {
      // The table went away (a new sample, the connection lost): nothing is acted on.
      return []
    }
  }

  /**
   * How many jobs are selected now, as the grid knows at once (capped at one over the bulk cap). A menu or a button decides
   * from this, since the selected jobs themselves are read from the rows after a click (a right-click selects its row just
   * before its menu opens); a verb's run waits for them (`settledSelection`).
   */
  selectedCount(id: string, verb?: BulkRunVerb): number {
    const entry = this.grids.get(id)
    if (!entry) return this.get(id)?.selected.length ?? 0
    const { table, selection } = entry.grid.getSnapshot()
    if (!table || !selection) return 0
    return selectionRows(selection, table.descriptor.rowsAvailable, table.descriptor.columns.length, bulkCap(verb) + 1).length
  }

  private selectionChanged(id: string): void {
    const entry = this.grids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const table = snapshot.table, selection = snapshot.selection
    if (!table || !selection) {
      // A read still in flight is for a selection that is gone: it must not bring it back.
      entry.read++
      entry.picked = undefined
      if (this.get(id)?.selected.length || this.get(id)?.selectionCount) this.patch(id, { selected: [], overCap: false, selectionCount: 0 })
      return
    }
    const selectionCount = selectionRows(selection, table.descriptor.rowsAvailable, table.descriptor.columns.length, bulkCap('changeCategory') + 1).length
    if (this.get(id)?.selectionCount !== selectionCount) this.patch(id, { selectionCount })
    const rows = selectionRows(selection, table.descriptor.rowsAvailable, table.descriptor.columns.length, keptCap + 1)
    // Other rows of the revision already read: the jobs known are not the picked ones, so nothing names or takes them meanwhile. A new
    // revision keeps them, since the grid keeps the picked jobs through it.
    if (entry.picked?.table === table && entry.picked.rows.join() !== rows.join() && this.get(id)?.selected.length) this.patch(id, { selected: [], overCap: false })
    entry.picked = { table, rows }
    const read = ++entry.read
    entry.reading = (async () => {
      const selected = await readJobs(table, rows)
      if (this.grids.get(id) !== entry || entry.read !== read) return
      const overCap = selected.length > keptCap
      const kept = selected.slice(0, keptCap)
      const before = this.get(id)
      if (!before || (before.overCap === overCap && JSON.stringify(before.selected) === JSON.stringify(kept))) return
      this.patch(id, { selected: kept, overCap })
    })().catch(error => {
      if (this.grids.get(id) !== entry || entry.read !== read || this.disposed) return
      this.patch(id, { selected: [], overCap: false })
      if (!isTransientResultError(error)) onUnexpectedError(error)
    })
  }

  // --- Bulk verbs ----------------------------------------------------------------------------------------------------------

  /** Why a bulk verb is not offered now, or undefined when it is. */
  bulkUnavailable(id: string, verb?: BulkRunVerb): string | undefined {
    const state = this.get(id)
    if (!state || !this.live(id)) return 'Connect to the server first.'
    if (state.bulk?.running) return 'A bulk action is running in this monitor.'
    return bulkUnavailable(this.selectedCount(id, verb), verb)
  }
  canBulk(id: string, verb?: BulkRunVerb): boolean { return this.bulkUnavailable(id, verb) === undefined }

  /** One AG-2 verb per selected job, one after another; each job's result is its own line. */
  async runBulk(id: string, verb: AgentBulkVerb): Promise<void> {
    // Bind even the pending selection read to this document, grid revision and live generation.
    const entry = this.grids.get(id), read = entry?.read, handle = this.handles.get(id)
    const before = this.get(id)?.connectionId
    const binding = before && agentBinding(this.options.connections, before)
    await entry?.reading
    const state = this.get(id)
    if (!binding || !binding.current() || state?.connectionId !== binding.connectionId || handle !== this.handles.get(id)
      || this.grids.get(id) !== entry || entry?.read !== read || !this.canBulk(id, verb)
      || !state.selected.length || state.selected.length !== this.selectedCount(id, verb)) return
    const connectionId = state.connectionId
    const jobs = [...state.selected]
    const starts = verb === 'startJob' ? this.options.starts?.batch(jobs.map(({ id, name, lastRun }) => ({ connectionId, id, name, lastRun }))) ?? noStarts : undefined
    await this.runLines(id, verb, connectionId, jobs, async (job, index) => {
      const requestId = this.newId()
      if (verb === 'startJob') return starts!.send(index, requestId)
      const target = { kind: 'agentJob' as const, name: job.name }
      const agentIdentity = { jobId: job.id }
      return bulkLine(verb, await this.executeJobAction(job, { action: verb, connectionId, requestId, target, agentIdentity }))
    }, starts)
  }

  /** Notify even if the monitor closed while a write was in flight, but never follow a replacement connection.
   *  Plans that were already satisfied do not send a request. Starting and stopping affect only live status. */
  private async executeJobAction(job: SelectedJob, request: ActionExecuteRequest): Promise<ApiResult<ActionExecuteResult>> {
    const binding = agentBinding(this.options.connections, request.connectionId)
    const result = await this.options.api.executeObjectAction(request)
    if (request.action !== 'stopJob' && result.ok && !result.value.error && !this.disposed && binding?.current()) {
      this.options.jobChanged?.(request.connectionId, job.id, request.target.name ?? job.name)
    }
    return result
  }

  /** The jobs one after another, each sent by `send` (or decided by it without a request) as its own result line; Stop, closing the
   *  document or losing the connection sends no more. */
  private async runLines(id: string, verb: BulkRunVerb, connectionId: string, jobs: readonly SelectedJob[], send: (job: SelectedJob, index: number) => Promise<Pick<BulkLine, 'state' | 'message'>>, starts?: StartBatch): Promise<BulkRun | undefined> {
    // Lines change in place and publish as a copy, at most every bulkPublishMs while running: a run of thousands of jobs (Change category)
    // would otherwise copy and render every line twice per job. A line not changed keeps its object, so its row is not rendered again.
    const lines: BulkLine[] = jobs.map(job => ({ id: job.id, name: job.name, state: 'waiting' }))
    const binding = agentBinding(this.options.connections, connectionId)
    const batch: BulkOwner = {
      starts, cancelled: false,
      current: () => this.batches.get(id) === batch && !this.disposed && !!binding?.current()
        && this.get(id)?.connectionId === connectionId && this.options.documents.get(id)?.connectionId === connectionId,
      invalidate: () => {
        if (this.batches.get(id) !== batch) return
        this.batches.delete(id)
        starts?.cancel()
        if (this.get(id)?.connectionId === connectionId) this.patch(id, { bulk: { verb, lines: endBulk(lines, verb), running: false, stopping: false } })
      }
    }
    this.batches.set(id, batch)
    let published = -Infinity, trailing: ReturnType<typeof setTimeout> | undefined, completed: BulkRun | undefined
    const publish = (running: boolean, force = true) => {
      if (!batch.current()) return
      const now = Date.now()
      if (!force && now - published < bulkPublishMs) {
        // One trailing publish, so a job still on its way after the wait shows as running.
        trailing ??= setTimeout(() => { trailing = undefined; if (!this.disposed && this.get(id)?.bulk?.running) publish(true) }, bulkPublishMs - (now - published))
        return
      }
      if (trailing !== undefined) { clearTimeout(trailing); trailing = undefined }
      published = now
      const bulk = { verb, lines: [...lines], running, stopping: running && !!this.get(id)?.bulk?.stopping }
      this.patch(id, { bulk })
      return bulk
    }
    publish(true)
    try {
      for (let index = 0; index < jobs.length; index++) {
        const job = jobs[index]
        if (!batch.current()) return
        if (batch.cancelled || !this.live(id)) {
          const message = this.live(id) ? jobActivityText.skipped : jobActivityText.lost
          for (let at = index; at < lines.length; at++) if (lines[at].state === 'waiting') lines[at] = { ...lines[at], state: 'skipped', message }
          break
        }
        lines[index] = { ...lines[index], state: 'running' }
        publish(true, false)
        if (!batch.current()) return
        if (batch.cancelled) { lines[index] = { ...lines[index], state: 'skipped', message: jobActivityText.skipped }; continue }
        let outcome: Pick<BulkLine, 'state' | 'message'>
        try { outcome = await send(job, index) } catch (failure) { outcome = bulkLine(verb, undefined, failure) }
        if (!batch.current()) return
        lines[index] = { ...lines[index], ...outcome }
      }
    } finally {
      if (trailing !== undefined) { clearTimeout(trailing); trailing = undefined }
      starts?.cancel()
      if (batch.current()) {
        completed = publish(false)
        // The rows change on their own from the live view; reading now shows the verbs' effect at once.
        if (batch.current()) this.handles.get(id)?.refresh()
        if (this.batches.get(id) === batch) this.batches.delete(id)
      } else batch.invalidate()
    }
    return completed
  }

  // --- Change owner and Attach schedule (AG-3b) ------------------------------------------------------------------------------

  /** Reads a failed form again for the jobs it names, which may not be the selection now (the Agent overview's form never was). */
  async retryForm(id: string): Promise<void> {
    const form = this.get(id)?.form
    if (!form) return
    const refused = await this.openForm(id, form.verb, form.jobs)
    const now = this.get(id)?.form
    if (refused && now?.key === form.key) this.patch(id, { form: { ...now, state: 'failed', error: refused } })
  }

  /** Opens Change owner's or Attach schedule's form for the jobs selected now, and reads what it offers: New Job's describe (whether the login
   *  is sysadmin, and the logins) or the Schedules describe (the shared schedules with their guards, the jobs' versions and, for sysadmin,
   *  which job uses which). A form opened again replaces the last; a read for one replaced or closed is dropped. With `given` it opens for
   *  those jobs instead of the selection (the Agent overview's Change Owner… names the jobs its check found, AG-15). */
  async openForm(id: string, verb: AgentBulkFormVerb, given?: readonly SelectedJob[]): Promise<string | undefined> {
    const selection = given ? undefined : await this.settledSelection(id, verb)
    if (selection && !selection.length) return undefined
    const state = this.get(id)
    if (!state?.connectionId) return agentBulkText.formUnavailable
    // With `given` the caller is another document, which shows why no form opened (the monitor's own bar greys its buttons instead).
    if (given) {
      const refused = !this.live(id) ? agentBulkText.formUnavailable : state.bulk?.running ? agentBulkText.formBusy : bulkUnavailable(given.length, verb)
      if (refused) return refused
    } else if (!this.canBulk(id, verb)) return undefined
    const connectionId = state.connectionId
    const key = this.newId(), jobs = [...given ?? selection ?? state.selected]
    this.patch(id, { form: verb === 'changeOwner' ? { verb, key, jobs, state: 'loading', owner: '' } : verb === 'changeCategory' ? { verb, key, jobs, state: 'loading', category: '' } : { verb, key, jobs, state: 'loading', search: '' } })
    const requestId = this.newId()
    let failure: string | undefined, value: Awaited<ReturnType<VariaApi['describeObject']>> | undefined
    try {
      value = await this.options.api.describeObject({ connectionId, requestId, dialog: verb === 'changeOwner' ? 'agentJob' : verb === 'changeCategory' ? jobCategoriesDescribe : 'agentSchedules', target: { kind: 'agent' } })
    } catch (thrown) { failure = thrown instanceof Error ? thrown.message : String(thrown) }
    const form = this.get(id)?.form
    if (form?.key !== key) return
    if (value && !value.ok) failure = value.error
    else if (value?.value.error) failure = value.value.error.message
    const read = value?.ok ? value.value : undefined
    if (failure !== undefined || !read) { this.patch(id, { form: { ...form, state: 'failed', error: failure ?? agentBulkText.readFailed } }); return }
    if (form.verb === 'changeOwner') {
      const model = read.agentJobDocument
      this.patch(id, { form: model ? { ...form, state: 'ready', sysadmin: model.sysadmin, ...model.owners ? { owners: model.owners } : {} } : { ...form, state: 'failed', error: agentBulkText.readFailed } })
    } else if (form.verb === 'changeCategory') {
      const model = read.agentJobCategories
      this.patch(id, { form: model ? { ...form, state: 'ready', categories: model.categories } : { ...form, state: 'failed', error: agentBulkText.readFailed } })
    } else {
      const model = read.agentSchedules
      this.patch(id, { form: model ? { ...form, state: 'ready', model } : { ...form, state: 'failed', error: agentBulkText.readFailed } })
    }
  }
  setFormOwner(id: string, owner: string): void {
    const form = this.get(id)?.form
    if (form?.verb === 'changeOwner' && form.owner !== owner) this.patch(id, { form: { ...form, owner } })
  }
  setFormCategory(id: string, category: string): void {
    const form = this.get(id)?.form
    if (form?.verb === 'changeCategory' && form.category !== category) this.patch(id, { form: { ...form, category } })
  }
  setFormSearch(id: string, search: string): void {
    const form = this.get(id)?.form
    if (form?.verb === 'attachSchedule' && form.search !== search) this.patch(id, { form: { ...form, search } })
  }
  pickFormSchedule(id: string, schedule: number | undefined): void {
    const form = this.get(id)?.form
    if (form?.verb !== 'attachSchedule' || form.picked === schedule) return
    const { picked: _picked, ...rest } = form
    this.patch(id, { form: schedule === undefined ? rest : { ...rest, picked: schedule } })
  }
  /** Cancel: the form closes and focus goes back to the grid. */
  closeForm(id: string): void {
    if (!this.get(id)?.form) return
    this.patch(id, { form: undefined })
    this.options.focus?.(id)
  }
  /** Why the form's Change or Attach is not offered now, or undefined when it is. */
  formUnavailable(id: string): string | undefined {
    const state = this.get(id), form = state?.form
    if (!state || !form) return 'Open Change Owner, Attach Schedule or Change Category first.'
    if (!this.live(id)) return 'Connect to the server first.'
    if (state.bulk?.running) return 'A bulk action is running in this monitor.'
    if (form.state === 'loading') return 'Reading…'
    if (form.state === 'failed') return form.error ?? agentBulkText.readFailed
    if (form.verb === 'changeOwner') return ownerUnavailable(form)
    if (form.verb === 'changeCategory') return categoryUnavailable(form.jobs, form.category)
    const record = form.picked === undefined ? undefined : form.model?.schedules.find(item => item.id === form.picked)
    if (!record) return agentBulkText.scheduleNone
    if (record.version === undefined || !record.modified) return agentBulkText.scheduleUnguarded
    return undefined
  }
  /** Change or Attach: the form closes (focus back to the grid) and its jobs go one request each, every result its own line, as the other bulk verbs. */
  async submitForm(id: string): Promise<void> {
    const state = this.get(id), form = state?.form
    if (!state?.connectionId || !form || this.formUnavailable(id)) return
    const connectionId = state.connectionId
    this.patch(id, { form: undefined })
    // The form held focus; the grid takes it back, as after Cancel.
    this.options.focus?.(id)
    const run = async <T>(plan: BulkJobPlan<T>, sendIt: (value: T) => Promise<ApiResult<ActionExecuteResult>>, done: string): Promise<Pick<BulkLine, 'state' | 'message'>> => {
      if (!('send' in plan)) return plan
      const outcome = bulkLine(form.verb, await sendIt(plan.send))
      return outcome.state === 'done' ? { ...outcome, message: done } : outcome
    }
    if (form.verb === 'changeOwner') {
      const owner = form.owner.trim()
      await this.runLines(id, form.verb, connectionId, form.jobs, job => run(ownerPlan(job, owner), jobOwner => this.executeJobAction(job, {
        action: 'changeJobOwner', connectionId, requestId: this.newId(), target: { kind: 'agentJob', name: job.name }, agentIdentity: { jobId: job.id }, jobOwner
      }), agentBulkText.ownerDone(owner)))
      return
    }
    if (form.verb === 'changeCategory') {
      const category = form.category
      let changed = false
      await this.runLines(id, form.verb, connectionId, form.jobs, async job => {
        const outcome = await run(categoryPlan(job, category), jobCategory => this.executeJobAction(job, {
          action: 'changeJobCategory', connectionId, requestId: this.newId(), target: { kind: 'agentJob', name: job.name }, agentIdentity: { jobId: job.id }, jobCategory
        }), jobCategoryText.done(category))
        if (outcome.state === 'done' && outcome.message === jobCategoryText.done(category)) changed = true
        return outcome
      })
      // Object Explorer's Jobs folder and Filter by category's counts show the categories as listed: a job changed here lists them again,
      // even when the monitor closed during the run.
      if (changed) this.options.categoriesChanged?.(connectionId)
      return
    }
    const record = form.model!.schedules.find(item => item.id === form.picked)!
    await this.runLines(id, form.verb, connectionId, form.jobs, job => run(attachPlan(job.id, record, form.model?.jobs, form.model?.links), agentSchedule => this.executeJobAction(job, {
      action: 'agentSchedule', connectionId, requestId: this.newId(), target: { kind: 'agent' }, agentSchedule
    }), agentBulkText.scheduleDone(record.name)))
  }

  /** Stop: no job after the one on its way gets its verb. */
  stopBulk(id: string): void {
    const bulk = this.get(id)?.bulk
    if (bulk?.running && !bulk.stopping) {
      const batch = this.batches.get(id)
      if (batch) { batch.cancelled = true; batch.starts?.cancel() }
      this.patch(id, { bulk: { ...bulk, stopping: true } })
    }
  }
  /** Close the result lines (Stop first when they still run). */
  closeBulk(id: string): void {
    const bulk = this.get(id)?.bulk
    if (!bulk) return
    if (bulk.running) { this.stopBulk(id); return }
    this.patch(id, { bulk: undefined })
    this.options.focus?.(id)
  }

  /** Live subscriptions can stay selected while SSIS Studio covers the SQL workspace. */
  monitorVisible(id: string): boolean {
    const owner = this.drawerOwner(id)
    return owner.visible() && (this.options.panes.getSnapshot().editor || !!owner.popout?.())
  }

  /** While a snapshot is being saved, the user can close or replace its result lines or leave the monitor. */
  showingBulk(id: string, bulk: BulkRun | undefined): boolean {
    return !!bulk && this.get(id)?.bulk === bulk && this.monitorVisible(id)
  }

  /** Durable server target identifier for persisted Maintenance Suspend snapshots (retained across disconnects). */
  serverTargetId(id: string): string | undefined {
    const state = this.get(id)
    if (!state) return undefined
    const connection = state.connectionId ? this.options.connections.getSnapshot().find(item => item.id === state.connectionId) : undefined
    return connection ? durableServerTargetId(connection) : state.targetId
  }

  /** Match criteria for this monitor's snapshots (matches normalized server identity and legacy targetId UUID). */
  serverMatch(id: string): ServerSnapshotMatch | undefined {
    const state = this.get(id)
    if (!state) return undefined
    const connection = state.connectionId ? this.options.connections.getSnapshot().find(item => item.id === state.connectionId) : undefined
    return {
      serverTargetId: connection ? durableServerTargetId(connection) : state.targetId,
      server: connection?.server ?? state.server,
      ...(connection?.targetId ?? state.connectionTargetId ? { targetId: connection?.targetId ?? state.connectionTargetId } : {})
    }
  }

  /** Reads and caches the login's `agent.profile` for the current connection so Restore knows whether all jobs are visible. */
  async ensureProfile(id: string): Promise<AgentProfileState | undefined> {
    const state = this.get(id)
    const connectionId = state?.connectionId
    if (!state || !connectionId || !this.live(id)) return state?.profile
    if (state.profile?.status === 'ready') return state.profile
    const existing = this.profileReads.get(id)
    if (existing && existing.connectionId === connectionId) return existing.promise
    const readFn = this.options.api.agentProfile
    if (!readFn) return state.profile
    let promise!: Promise<AgentProfileState | undefined>
    promise = (async (): Promise<AgentProfileState | undefined> => {
      let profile: AgentProfileState
      try {
        const result = await readFn({ connectionId, requestId: this.newId() })
        profile = !result.ok
          ? { status: 'failed', error: { code: 'SQL_ERROR', message: result.error, retryable: true } }
          : result.value.profile
            ? { status: 'ready', profile: result.value.profile }
            : { status: 'failed', error: result.value.error ?? { code: 'SQL_ERROR', message: 'Could not read Agent profile.', retryable: true } }
      } catch (error) {
        profile = { status: 'failed', error: { code: 'SQL_ERROR', message: error instanceof Error ? error.message : String(error), retryable: true } }
      }
      if (!this.disposed && this.get(id)?.connectionId === connectionId) this.patch(id, { profile })
      if (this.profileReads.get(id)?.promise === promise) this.profileReads.delete(id)
      return profile
    })()
    this.profileReads.set(id, { connectionId, promise })
    return promise
  }

  /** Whether this monitor's connected server is tagged as Production. */
  isProduction(id: string): boolean {
    const state = this.get(id)
    if (!state?.connectionId) return false
    const connection = this.options.connections.getSnapshot().find(item => item.id === state.connectionId)
    return environmentPreset(connection?.environment) === 'Production'
  }

  /** Suspend Jobs…: asks once the picked jobs are read, so the dialog names those and no others. */
  async askSuspend(id: string): Promise<void> {
    if ((await this.settledSelection(id)).length && this.canBulk(id, 'disable')) this.setSuspendOpen(id, true)
  }
  setSuspendOpen(id: string, open: boolean): void {
    const state = this.get(id)
    if (!state || !!state.suspendOpen === open) return
    this.patch(id, { suspendOpen: open || undefined })
  }

  private cancelUnfilteredWaiters(id: string): void {
    const waiters = this.unfilteredWaiters.get(id)
    if (!waiters) return
    this.unfilteredWaiters.delete(id)
    for (const waiter of waiters) waiter.resolve(false)
  }

  /**
   * Clears active filters, triggers a backend refresh, and deterministically awaits a fresh non-resorted
   * `agent.jobs.list` sample whose `argsState.appliedSeq >= seq` captured after the clear so Restore diffing
   * never inspects stale in-flight filtered rows.
   */
  clearFiltersAndWaitUnfiltered(id: string, signal?: AbortSignal, timeoutMs = 15_000): Promise<boolean> {
    const state = this.get(id), handle = this.handles.get(id)
    if (!state || !handle || !this.live(id) || signal?.aborted) return Promise.resolve(false)
    const currentArgs = handle.argsState?.(agentJobsProbe)
    const pendingArgs = currentArgs !== undefined && currentArgs.appliedSeq < currentArgs.seq
    if (activeFilters(state) === 0 && !this.listFilteredPending.get(id) && !pendingArgs) return Promise.resolve(true)
    const minSeq = this.listSampleSeq.get(id) ?? 0
    this.listFilteredPending.set(id, true)
    this.clearFilters(id)
    const requiredSeq = handle.argsState?.(agentJobsProbe).seq ?? 0
    this.listFilteredRequiredSeq.set(id, requiredSeq)
    handle.refresh()
    return new Promise<boolean>(resolve => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const set = this.unfilteredWaiters.get(id)
        set?.delete(waiter)
        if (set && set.size === 0) this.unfilteredWaiters.delete(id)
        resolve(ok)
      }
      const onAbort = () => done(false)
      const waiter = { minSeq, requiredSeq, resolve: done }
      let set = this.unfilteredWaiters.get(id)
      if (!set) { set = new Set(); this.unfilteredWaiters.set(id, set) }
      set.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => done(false), timeoutMs)
    })
  }

  /** Reads every currently listed job in table 0 for live Suspend/Restore diffing. */
  async readAllLiveJobs(id: string): Promise<{ readonly jobs: readonly SuspendCandidateJob[]; readonly truncated: boolean; readonly filtered: boolean; readonly fullVisibility: boolean; readonly tableVersion: string } | undefined> {
    const state = this.get(id), handle = this.handles.get(id)
    const table = handle?.table(agentJobsProbe, 0)
    if (!state || !table) return undefined
    const profile = await this.ensureProfile(id)
    const total = Math.min(table.descriptor.rowsAvailable, agentLimits.listRows)
    const jobs: SuspendCandidateJob[] = []
    for (let first = 0; first < total;) {
      const window = await table.handle.getWindow(first, total - first, { colStart: 0, colEnd: readColumns, display: false })
      if (window.count <= 0) break
      for (let row = 0; row < window.count; row++) {
        const cell = (column: string) => window.text[row * readColumns + columnIndex[column]] ?? ''
        const jobId = cell('jobId').toLowerCase()
        if (jobId) jobs.push({ id: jobId, name: cell('name'), enabled: cell('enabled') === 'Yes' })
      }
      first += window.count
    }
    const latestState = this.get(id) ?? state
    const argsState = handle?.argsState?.(agentJobsProbe)
    const argsPending = argsState !== undefined && argsState.appliedSeq < argsState.seq
    return {
      jobs,
      truncated: !!table.descriptor.truncated,
      filtered: activeFilters(latestState) > 0 || !!this.listFilteredPending.get(id) || argsPending,
      fullVisibility: agentSeesAllJobs(profile),
      tableVersion: `${table.descriptor.generation}:${table.descriptor.resultId}:${table.revision ?? 0}`
    }
  }

  /**
   * Triggers a live refresh before Maintenance Suspend and awaits the next fresh non-resorted `agent.jobs.list`
   * sample (bounded by `preSuspendRefreshTimeoutMs`, default 5 s) so jobs disabled elsewhere between polls are seen
   * before planning/saving the snapshot. Falls back cleanly if the handle is not live, disconnects, or times out.
   */
  private refreshBeforeSuspend(id: string): Promise<void> {
    const handle = this.handles.get(id)
    const timeoutMs = this.options.preSuspendRefreshTimeoutMs ?? 5_000
    if (!handle || !this.live(id)) return Promise.resolve()
    const isLiveHandle = handle.getSnapshot().status === 'live'
    handle.refresh()
    if (!isLiveHandle || timeoutMs <= 0) return Promise.resolve()
    return new Promise<void>(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        tickSub.dispose()
        stateSub()
        resolve()
      }
      const tickSub = handle.onTick(({ tick }) => {
        if (tick.samples.some(sample => sample.probe === agentJobsProbe && !sample.resorted)) finish()
      })
      const stateSub = handle.subscribe(() => {
        const status = handle.getSnapshot().status
        if (status === 'ended' || status === 'lost' || status === 'paused' || status === 'dormant' || !this.live(id) || this.disposed) finish()
      })
      const timer = setTimeout(finish, timeoutMs)
    })
  }

  /** Reads `readAllLiveJobs` safely, ignoring transient `getWindow` release errors so Suspend falls back cleanly. */
  private async safeReadAllLiveJobs(id: string) {
    try {
      return await this.readAllLiveJobs(id)
    } catch (error) {
      if (!isTransientResultError(error)) onUnexpectedError(error)
      return undefined
    }
  }

  /**
   * Suspends selected jobs for maintenance:
   * 1. Validates label, triggers a fresh live refresh, and re-reads live enabled state (treating unknown as disabled).
   * 2. Persists a pending snapshot BEFORE sending any `sp_update_job @enabled=0` (refusing up front with zero disables
   *    sent if the store is unreadable, at the 20-snapshot cap, or would exceed 512 KiB).
   * 3. Disables ONLY originally-enabled jobs via ActionService, skipping any job discovered already disabled.
   * 4. Trims the pending snapshot to confirmed + uncertain IDs afterwards, or removes it if 0 jobs were disabled/uncertain.
   */
  async suspendSelected(id: string, input: { readonly label: string; readonly jobs?: readonly SelectedJob[] }): Promise<{
    readonly snapshot?: SuspendSnapshot
    readonly bulk?: BulkRun
    readonly disabledCount: number
    readonly uncertainCount: number
    readonly alreadyDisabledCount: number
    readonly failedCount: number
    readonly skippedCount: number
    readonly error?: string
  }> {
    const selection = input.jobs ?? await this.settledSelection(id)
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id)) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'Connect to the server first.' }
    if (state.bulk?.running) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'A bulk action is running in this monitor.' }

    const labelCheck = validateSuspendLabel(input.label)
    if (!labelCheck.ok) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: labelCheck.error }

    // Trigger a fresh live read before planning so jobs disabled by another DBA between polls are NOT recorded as
    // originally enabled. Treat unknown `enabled` as disabled (`=== true`).
    await this.refreshBeforeSuspend(id)
    const latestState = this.get(id)
    if (!latestState?.connectionId || !this.live(id)) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'Connect to the server first.' }
    if (latestState.bulk?.running) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'A bulk action is running in this monitor.' }

    let liveRead = await this.safeReadAllLiveJobs(id)
    let liveById = liveRead ? new Map(liveRead.jobs.map(job => [job.id.toLowerCase(), job])) : undefined
    let lastTableVersion = liveRead?.tableVersion

    const candidates: SuspendCandidateJob[] = selection.map(job => {
      const liveJob = liveById?.get(job.id.toLowerCase())
      return {
        id: job.id,
        name: liveJob?.name ?? job.name,
        enabled: liveJob ? liveJob.enabled : job.enabled === true
      }
    })
    const plan = planSuspendJobs(candidates)
    if (plan.originallyEnabled.length === 0) {
      return {
        disabledCount: 0,
        uncertainCount: 0,
        alreadyDisabledCount: plan.alreadyDisabled.length,
        failedCount: 0,
        skippedCount: 0,
        error: plan.alreadyDisabled.length > 0 ? 'All selected jobs are already disabled; no snapshot was created.' : 'Select one or more enabled jobs to suspend.'
      }
    }
    const unavailable = bulkUnavailable(plan.originallyEnabled.length, 'disable')
    if (unavailable) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: plan.alreadyDisabled.length, failedCount: 0, skippedCount: 0, error: unavailable }

    const connectionId = state.connectionId
    const serverTargetId = this.serverTargetId(id)!
    const snapshotId = this.newId()
    const createdAt = (this.options.now?.() ?? new Date()).toISOString()

    // Write the pending snapshot BEFORE sending the first disable so unreadable store / 20-cap / 512 KiB limit
    // refuses up front with zero disables sent, and mid-run crashes retain the restore record on disk.
    let pendingSnapshot: SuspendSnapshot
    try {
      pendingSnapshot = buildSuspendSnapshot({
        id: snapshotId,
        serverTargetId,
        serverLabel: state.label,
        createdAt,
        label: labelCheck.label,
        disabledJobs: plan.originallyEnabled,
        alreadyDisabledJobs: plan.alreadyDisabled
      })
    } catch (error) {
      return {
        disabledCount: 0,
        uncertainCount: 0,
        alreadyDisabledCount: plan.alreadyDisabled.length,
        failedCount: 0,
        skippedCount: 0,
        error: error instanceof Error ? error.message : 'Invalid maintenance suspend snapshot.'
      }
    }

    if (this.options.suspendSnapshots) {
      const preSaved = await this.options.suspendSnapshots.save(pendingSnapshot)
      if (!preSaved.ok) {
        return {
          disabledCount: 0,
          uncertainCount: 0,
          alreadyDisabledCount: plan.alreadyDisabled.length,
          failedCount: 0,
          skippedCount: 0,
          error: preSaved.error
        }
      }
    }

    const confirmedDisabled: { readonly id: string; readonly name: string }[] = []
    const uncertainDisabled: { readonly id: string; readonly name: string }[] = []
    const extraAlreadyDisabled: { readonly id: string; readonly name: string }[] = []
    const attemptedIds = new Set<string>()
    let failedCount = 0
    const enabledSelected: SelectedJob[] = plan.originallyEnabled.map(job => {
      const existing = selection.find(item => item.id.toLowerCase() === job.id)
      return existing ? { ...existing, name: job.name, enabled: true } : { id: job.id, name: job.name, enabled: true, status: '', lastRun: '' }
    })

    const bulk = await this.runLines(id, 'disable', connectionId, enabledSelected, async job => {
      attemptedIds.add(job.id.toLowerCase())
      // If a newer live table arrived mid-run, re-check whether someone else already disabled this job.
      const table = this.handles.get(id)?.table(agentJobsProbe, 0)
      const currentVersion = table ? `${table.descriptor.generation}:${table.descriptor.resultId}:${table.revision ?? 0}` : undefined
      if (currentVersion && currentVersion !== lastTableVersion) {
        liveRead = await this.safeReadAllLiveJobs(id)
        if (liveRead) {
          liveById = new Map(liveRead.jobs.map(item => [item.id.toLowerCase(), item]))
          lastTableVersion = liveRead.tableVersion
        }
      }
      const freshLive = liveById?.get(job.id.toLowerCase())
      if (freshLive && !freshLive.enabled) {
        extraAlreadyDisabled.push({ id: job.id, name: freshLive.name })
        return { state: 'done', message: 'Already disabled' }
      }
      try {
        const result = await this.executeJobAction(job, {
          action: 'disable',
          connectionId,
          requestId: this.newId(),
          target: { kind: 'agentJob', name: freshLive?.name ?? job.name },
          agentIdentity: { jobId: job.id }
        })
        const outcome = bulkLine('disable', result)
        if (outcome.state === 'done') {
          confirmedDisabled.push({ id: job.id, name: freshLive?.name ?? job.name })
        } else {
          failedCount++
          // If the connection dropped mid-flight the job may have been disabled server-side; recording it in the snapshot
          // is safe because Restore diffs against live state and skips jobs that are still enabled. Never inflate disabledCount.
          if (!result.ok && (result.code === 'CONNECTION_LOST' || result.code === 'BACKEND_LOST')) {
            uncertainDisabled.push({ id: job.id, name: freshLive?.name ?? job.name })
          }
        }
        return outcome
      } catch (failure) {
        failedCount++
        return bulkLine('disable', undefined, failure)
      }
    })

    const skippedCount = Math.max(0, enabledSelected.length - attemptedIds.size)
    const alreadyDisabledCount = plan.alreadyDisabled.length + extraAlreadyDisabled.length
    const recordedDisabled = [...confirmedDisabled, ...uncertainDisabled]
    if (recordedDisabled.length === 0) {
      if (this.options.suspendSnapshots) {
        const removed = await this.options.suspendSnapshots.remove(pendingSnapshot.id)
        if (!removed.ok) {
          return {
            snapshot: pendingSnapshot,
            disabledCount: 0,
            uncertainCount: 0,
            alreadyDisabledCount,
            failedCount,
            skippedCount,
            error: `No jobs were disabled, but the pending snapshot could not be removed: ${removed.error}`
          }
        }
      }
      return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount, failedCount, skippedCount, error: 'No jobs were disabled, so no snapshot was saved.' }
    }

    const finalSnapshot = buildSuspendSnapshot({
      id: snapshotId,
      serverTargetId,
      serverLabel: state.label,
      createdAt,
      label: labelCheck.label,
      disabledJobs: recordedDisabled,
      alreadyDisabledJobs: [...plan.alreadyDisabled, ...extraAlreadyDisabled]
    })
    const needsUpdate =
      finalSnapshot.originallyEnabledJobIds.length !== pendingSnapshot.originallyEnabledJobIds.length ||
      finalSnapshot.alreadyDisabledJobIds.length !== pendingSnapshot.alreadyDisabledJobIds.length ||
      finalSnapshot.originallyEnabledJobIds.some((jobId, i) => jobId !== pendingSnapshot.originallyEnabledJobIds[i])
    if (needsUpdate && this.options.suspendSnapshots) {
      const updated = await this.options.suspendSnapshots.save(finalSnapshot)
      if (!updated.ok) {
        return { snapshot: pendingSnapshot, disabledCount: confirmedDisabled.length, uncertainCount: uncertainDisabled.length, alreadyDisabledCount, failedCount, skippedCount, error: updated.error }
      }
    }
    return { snapshot: finalSnapshot, bulk, disabledCount: confirmedDisabled.length, uncertainCount: uncertainDisabled.length, alreadyDisabledCount, failedCount, skippedCount }
  }

  /**
   * Restores a persisted Maintenance Suspend snapshot: executes `enable` via ActionService ONLY on `diff.toRestore`
   * (still-disabled originally-enabled jobs), never on `alreadyDisabledJobIds`. Removes or trims the snapshot afterwards.
   * When `options.truncated` is true (server > 5,000 jobs) OR the login's msdb role does not confirm full job visibility
   * (`sysadmin` / `SQLAgentOperatorRole` / `SQLAgentReaderRole`), unlisted jobs in `diff.deleted` are NOT marked settled
   * so they are never silently dropped from the snapshot.
   */
  async restoreSnapshot(id: string, snapshot: SuspendSnapshot, diff: SuspendRestoreDiff, options: { readonly truncated?: boolean; readonly fullVisibility?: boolean } = {}): Promise<{
    readonly bulk?: BulkRun
    readonly restoredCount: number
    readonly failedCount: number
    readonly skippedCount: number
    readonly remainingSnapshot?: SuspendSnapshot
    readonly error?: string
  }> {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id)) return { restoredCount: 0, failedCount: 0, skippedCount: 0, error: 'Connect to the server first.' }
    if (state.bulk?.running) return { restoredCount: 0, failedCount: 0, skippedCount: 0, error: 'A bulk action is running in this monitor.' }
    const connectionId = state.connectionId
    const fullVisibility = options.fullVisibility ?? agentSeesAllJobs(await this.ensureProfile(id))
    const canSettleDeleted = !options.truncated && fullVisibility
    const settled = new Set<string>([
      ...diff.alreadyEnabled.map(item => item.id.toLowerCase()),
      ...(canSettleDeleted ? diff.deleted.map(item => item.id.toLowerCase()) : [])
    ])
    const attemptedIds = new Set<string>()
    let restoredCount = 0
    let failedCount = 0

    let bulk: BulkRun | undefined
    if (diff.toRestore.length > 0) {
      const jobs: SelectedJob[] = diff.toRestore.map(entry => ({ id: entry.id, name: entry.name, enabled: false, status: '', lastRun: '' }))
      bulk = await this.runLines(id, 'enable', connectionId, jobs, async job => {
        attemptedIds.add(job.id.toLowerCase())
        try {
          const result = await this.executeJobAction(job, {
            action: 'enable',
            connectionId,
            requestId: this.newId(),
            target: { kind: 'agentJob', name: job.name },
            agentIdentity: { jobId: job.id }
          })
          const outcome = bulkLine('enable', result)
          if (outcome.state === 'done') {
            restoredCount++
            settled.add(job.id.toLowerCase())
          } else {
            failedCount++
          }
          return outcome
        } catch (failure) {
          failedCount++
          return bulkLine('enable', undefined, failure)
        }
      })
    }

    const skippedCount = Math.max(0, diff.toRestore.length - attemptedIds.size)
    const remaining = remainingSnapshotAfterRestore(snapshot, settled)
    if (this.options.suspendSnapshots) {
      if (!remaining) {
        const removed = await this.options.suspendSnapshots.remove(snapshot.id)
        if (!removed.ok) return { restoredCount, failedCount, skippedCount, error: removed.error }
      } else {
        const saved = await this.options.suspendSnapshots.save(remaining)
        if (!saved.ok) return { restoredCount, failedCount, skippedCount, remainingSnapshot: remaining, error: saved.error }
      }
    }
    return { restoredCount, failedCount, skippedCount, bulk, ...(remaining ? { remainingSnapshot: remaining } : {}) }
  }

  refresh(id: string): void { if (this.live(id)) this.handles.get(id)?.refresh() }

  /** Reads the full untruncated message for a step row in the Last Run drawer when the grid preview was cut. */
  async readLastRunMessage(connectionId: string, jobId: string, instanceId: number,
    filter: { readonly stepId: number; readonly runDate: number }, signal: AbortSignal): Promise<string | undefined> {
    if (!this.options.api.agentHistoryMessage || signal.aborted) return undefined
    const requestId = this.newId()
    const cancel = () => { void this.options.api.cancelObjectActions?.([requestId]).catch(onUnexpectedError) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.options.api.agentHistoryMessage({ connectionId, requestId, jobId, instanceId, ...filter })
      return !signal.aborted && result.ok && !result.value.error ? result.value.message : undefined
    } finally { signal.removeEventListener('abort', cancel) }
  }

  /** Copies text to the clipboard via Varia's preload bridge. */
  async copyText(text: string): Promise<boolean> {
    try {
      if (this.options.api.writeClipboardText) {
        const result = await this.options.api.writeClipboardText(text)
        return result.ok
      }
    } catch { /* clipboard unavailable */ }
    return false
  }

  private liveConnection(id: string, connectionId: string | undefined): LiveConnection | undefined {
    if (!this.targetBindings.matchesConnection(id, connectionId)) return
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private live(id: string): boolean { return !!this.liveConnection(id, this.get(id)?.connectionId) }
  isLive(id: string): boolean { return this.live(id) }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  /** A bulk run still going stops at the job on its way: closing the document is its Stop. */
  closed(id: string): void {
    this.batches.get(id)?.starts?.cancel()
    this.batches.delete(id)
    this.cancelUnfilteredWaiters(id)
    this.listSampleSeq.delete(id)
    this.listFilteredPending.delete(id)
    this.listFilteredRequiredSeq.delete(id)
    this.profileReads.delete(id)
    this.targetBindings.forget(id)
    this.attachGrid(id, undefined)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.drawerAnnouncements.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.gridStates.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }

  dispose(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().documents)) this.closed(id)
    this.disposed = true
    this.targetBindings.clear()
    this.registration.dispose()
    this.stopFollowing()
    this.clearListeners()
  }

  private patch(id: string, patch: Partial<JobActivityState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as JobActivityState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: JobActivityState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
}

/** Whether a Status column filter matches only the single status of a KPI tile (neither excluded nor combined with blanks). */
function isStatusTileFilter(filter: AgentJobColumnFilter | undefined, status: string): boolean {
  return filter?.values?.length === 1 && filter.values[0] === status && !filter.exclude && !filter.blanks && !filter.nonBlanks
}
