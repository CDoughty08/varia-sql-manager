// BigQuery's Job History (docs/bigquery.md, Job History): one document per BigQuery connection showing the jobs of its
// billing project live. The backend lists them (the bigquery.jobs source, free jobs.list and jobs.get calls); this service owns
// each document's scope and filters, the filter box, the expanded scripts, the grid's kept state and selection, the details
// pane (bigquery.jobs.get), the cancel prompt (bigquery.jobs.cancel), what BigQuery refused on the connection, and the row
// actions that open query tabs: Open Results and Re-attach (query.attach through QueryService), Open SQL and Re-run. Failures
// are values in the snapshot; nothing throws into React.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import {
  agoText, cancelQuestion, rerunAsks, rerunQuestion, consoleJobLink, defaultJobHistoryFilters, jobHistoryActionState, jobHistoryArgs, jobHistoryLimits, jobHistoryProbe, jobHistorySource,
  jobHistoryStateLabels, jobHistoryStates, jobHistoryTabName, jobHistoryTextColumns, jobHistoryTypeLabels, jobHistoryTypes, qualifiedJobId,
  type HistoryJobRef, type JobHistoryAction, type JobHistoryCancelResult, type JobHistoryDetails, type JobHistoryFilters, type JobHistoryRow, type JobHistoryStatus, type JobHistoryState as JobState
} from '../../../shared/bigquery/history'
import { isPermissionRefusal } from '../../../shared/bigquery/errors'
import { liveProbes } from '../../../shared/live/catalog'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { jobHistoryJobKeys, type JobHistoryContextState, type JobHistoryKeys } from '../core/contextkeys'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveGrid, LiveGridSnapshot, LiveGridState } from '../live/LiveGrid'
import { documentOwner, type LiveHandle, type LiveService } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import { connectionLabels } from '../connection-labels'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { MenuTarget } from '../menus/targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import type { QueryService } from '../services/queries'
import type { QueryRunJob } from '../services/query-run-evidence'
import type { QueryOutputService } from '../services/query-output'
import type { NotificationService } from '../core/notifications'
import type { ResultsService } from '../results/ResultsService'

/** The stored columns the service reads back from a selected row (catalogue order, src/shared/live/catalog.ts). */
const columns = liveProbes[jobHistoryProbe].tables![0].columns.map(column => column.id)
const column = Object.fromEntries(columns.map((id, index) => [id, index])) as Record<string, number>
const stateByLabel = new Map(jobHistoryStates.map(state => [jobHistoryStateLabels[state], state]))
const typeByLabel = new Map(jobHistoryTypes.map(type => [jobHistoryTypeLabels[type], type]))

/** The job the grid's active row shows, read from its cells; `pending` until they are read (every action stays offered, so a
 *  menu opened by the click that chose the row never finds it greyed, and each action waits for the read). */
export interface SelectedJob extends JobHistoryRow { readonly createdAt?: number; readonly pending?: true }
export interface JobHistoryNotice { readonly tone: 'info' | 'error'; readonly text: string; readonly code?: string }
/** The details pane's job: loading, its details, or why they could not be read. */
export interface JobDetailsState {
  readonly jobId: string
  readonly loading: boolean
  readonly value?: JobHistoryDetails
  readonly error?: { readonly message: string; readonly code?: string }
}
/** What the last sample said beyond its rows (the probe's status values). */
/** What BigQuery refused on a connection, remembered for it: listing other users' jobs (All users), reading one (jobs.get) and cancelling one. */
export interface JobHistoryRefusals { readonly all?: string; readonly get?: string; readonly cancel?: string }
export interface JobHistoryState {
  readonly id: string
  readonly connectionId?: string
  /** The billing project the history lists; Copy Job ID and the console link name it. */
  readonly project: string
  readonly label: string
  readonly filters: JobHistoryFilters
  /** The verified View job pin outlives the Details pane and the grid mount. */
  readonly runPin?: QueryRunJob
  /** The scripts whose statements show under them in the grid, oldest first (at most jobHistoryLimits.expanded). */
  readonly expanded: readonly HistoryJobRef[]
  /** The filter box (job id, user, destination, SQL preview), applied by the backend. */
  readonly text: string
  readonly selected?: SelectedJob
  readonly detailsOpen: boolean
  readonly details?: JobDetailsState
  /** Cancel Job, or Re-run of a statement that may change data or of another user's job, waits for the user's answer. */
  readonly confirm?: { readonly action: 'cancel' | 'rerun'; readonly job: SelectedJob; readonly question: string }
  /** Jobs a cancel is on its way for. */
  readonly cancelling: readonly string[]
  /** What the last sample of this range and scope said; undefined until one is read. */
  readonly status?: JobHistoryStatus
}
export interface JobHistorySnapshot { readonly documents: Readonly<Record<string, JobHistoryState>> }
/** How a document's view ended by failing: the document shows why in place of its rows, with Retry (Refresh). */
export interface JobHistoryEnd { readonly code?: string; readonly message: string }
export type { JobHistoryContextState, JobHistoryKeys }

export interface JobHistoryServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'bigQueryJob' | 'bigQueryCancelJob' | 'writeClipboardText'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe' | 'newQuery' | 'update'>
  readonly notifications: Pick<NotificationService, 'notify'> & Partial<Pick<NotificationService, 'dismissByKey'>>
  readonly results: Pick<ResultsService, 'getSnapshot'>
  readonly output: Pick<QueryOutputService, 'get' | 'raise' | 'reveal'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly settings: ExternalStore<{ readonly values: SettingsValues }>
  /** Open Results and Re-attach (query.attach), Re-run (Execute, with the cost rules), and which tab already holds a job. */
  readonly queries: Pick<QueryService, 'restoreJobs' | 'tabHoldingJob' | 'execute' | 'addSessionMessage'>
  /** Focuses a document's grid (the app's DOM); tests leave it out. */
  readonly focus?: (id: string) => void
  readonly openPlan?: (params: { readonly connectionId: string; readonly jobId: string; readonly location?: string; readonly allUsers?: boolean }) => void
  readonly now?: () => number
}

export const jobHistoryText = {
  rowUnread: 'Job History could not read the job on that row. Select it and try again.',
  allUsersDenied: (message?: string) => `BigQuery refused listing every user's jobs on this connection${message ? `: ${message}` : ''}. Job History shows your jobs; All users needs the bigquery.jobs.list permission on the project.`,
  allUsersRefused: 'All users is not available on this connection: BigQuery refused listing every user\'s jobs.',
  cancelSent: (jobId: string) => `Cancel sent for job ${jobId}. BigQuery ends it shortly.`,
  cancelDone: (jobId: string) => `Job ${jobId} had already finished.`,
  cancelled: (jobId: string) => `Job ${jobId} is canceled.`,
  cancelFailed: (message: string) => `Cancel Job failed: ${message}`,
  cancelDenied: (message: string) => `BigQuery refused canceling another user's job: ${message} Canceling other users' jobs needs bigquery.jobs.update on the project.`,
  getDenied: (message: string) => `BigQuery refused reading another user's job: ${message} Reading other users' jobs needs bigquery.jobs.get on the project.`,
  noSql: 'BigQuery returned no SQL for this job.',
  sqlTruncated: 'The job\'s SQL is longer than Varia reads: the tab holds its first part only.',
  externalDataset: (dataset: string) => `The job ran with default dataset ${dataset} in another project, so it was opened without running. Choose a dataset or qualify its table names before running.`,
  copied: (what: string) => `Copied ${what}.`,
  copyFailed: (message: string) => `Could not copy: ${message}`,
  failed: 'Job History stopped reading the jobs.',
  focused: (name: string) => `${name} already holds this job.`,
  notConnected: 'Connect to BigQuery first.'
} as const

const live = (connection: LiveConnection | undefined): boolean => !!connection && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected')
const pinnedKey = (jobs?: readonly HistoryJobRef[]): string => jobs ? jobs.map(job => `${job.jobId}/${job.location ?? ''}`).sort().join('\u001f') : ''
/** Whether two filter states require a different BigQuery REST listing (scope, range or pinned jobs). */
function listingChanged(before: JobHistoryFilters, after: JobHistoryFilters): boolean {
  return before.scope !== after.scope
    || before.hours !== after.hours
    || before.custom?.from !== after.custom?.from
    || before.custom?.to !== after.custom?.to
    || pinnedKey(before.jobs) !== pinnedKey(after.jobs)
}
/** How long Show in Job History waits for its project's connection to go live (the Connect dialog it opened). */
export const jobHistoryPendingMs = 10 * 60_000
export const bigQueryProject = (connection: LiveConnection | undefined): string | undefined => connection?.options && 'provider' in connection.options && connection.options.provider === 'bigquery' ? connection.options.project : undefined
/** A created cell's text (yyyy-MM-dd HH:mm:ss in local time) as Unix ms. */
function createdMs(text: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text)
  if (!match) return undefined
  const [, y, mo, d, h, mi, s] = match.map(Number)
  const value = new Date(y, mo - 1, d, h, mi, s).getTime()
  return Number.isFinite(value) ? value : undefined
}
const bit = (text: string | undefined): boolean => text === '1' || text?.toLowerCase() === 'true'
/** A job read from its row's cells (the probe's column order); undefined for a row that names no job. */
function jobFromCells(text: readonly (string | null | undefined)[]): SelectedJob | undefined {
  const cell = (name: string) => text[column[name]] ?? ''
  const key = cell('job')
  if (!key) return undefined
  const created = cell('created')
  const createdAt = createdMs(created)
  return {
    jobId: key, state: stateByLabel.get(cell('state')) ?? 'done', type: typeByLabel.get(cell('type')) ?? 'other',
    ...cell('location') ? { location: cell('location') } : {}, ...cell('statement') ? { statement: cell('statement') } : {}, ...cell('user') ? { user: cell('user') } : {},
    ...created ? { created } : {}, ...createdAt !== undefined ? { createdAt } : {}, ...cell('parent') ? { parentJobId: cell('parent') } : {},
    mine: bit(cell('mine')), hidden: bit(cell('hidden')), children: Number(cell('children')) || 0
  }
}

/** The notification a document's outcomes share. */
export const noticeKey = (id: string): string => `bigquery-jobs:${id}`

const changedRunMessage = 'The job details no longer match this run. Open Job History to select a job again.'

type RunPin = NonNullable<JobHistoryState['runPin']>

/** A script pin admits its own expanded statements. A direct child link names only the SELECT that produced its grid. */
function matchesRunRole(pin: RunPin, job: Pick<SelectedJob, 'jobId' | 'parentJobId' | 'statement'>, hasChildren: boolean): boolean {
  if (job.jobId !== pin.jobId) return !!pin.script && job.parentJobId === pin.jobId && !hasChildren && job.statement !== 'SCRIPT'
  if (job.parentJobId !== pin.parentJobId || pin.statement !== undefined && job.statement !== pin.statement) return false
  if (pin.script) return !pin.parentJobId && job.statement === 'SCRIPT'
  return !hasChildren && job.statement !== 'SCRIPT' && (!pin.parentJobId || pin.parentJobId !== pin.jobId && job.statement === 'SELECT')
}

function verifiedRunDetails(pin: RunPin, value: JobHistoryDetails, requested?: SelectedJob): boolean {
  const detail = value.job
  // An expanded child and its siblings share a pin. Check the exact selected or pressed job on every response.
  if (!detail.referenceVerified || detail.jobId !== (requested?.jobId ?? pin.jobId) || detail.location !== pin.location
    || detail.project !== pin.project || detail.type !== 'query' || detail.state !== 'done' || detail.error || detail.hidden) return false
  if (detail.jobId !== pin.jobId && requested?.statement !== undefined && detail.statement !== requested.statement) return false
  return matchesRunRole(pin, detail, !!detail.childCount || !!value.children.length || !!value.childrenMore || value.childrenError !== undefined)
}

/** A resumed grid may still show an old All users page. Trust a different key only for a
 * statement under the expanded script, using the sampler's hidden job and parent columns. */
function matchesRunPin(state: JobHistoryState, job: SelectedJob): boolean {
  const pin = state.runPin
  if (!pin) return true
  if (!job.mine || job.location !== pin.location || job.type !== 'query' || job.state !== 'done' || job.hidden) return false
  return matchesRunRole(pin, job, !!job.children) && (job.jobId === pin.jobId ||
    state.expanded.some(item => item.jobId === pin.jobId && item.location === pin.location))
}

/** What Job History's row menu is for (`MenuTarget`'s jobHistory). */
export type JobMenuTarget = Extract<MenuTarget, { kind: 'jobHistory' }>

/** The context keys of an action on the selected job (JobHistoryKeys): a job still being read keeps every action offered. */
export function actionKeys(job: SelectedJob | undefined, refused: JobHistoryRefusals, cancelling: readonly string[], usable: boolean): Omit<JobHistoryKeys, 'paused' | 'refreshable' | 'pausable'> {
  const can = (action: JobHistoryAction) => usable && !!job && (!!job.pending || jobHistoryActionState(action, job, refused).enabled)
  return {
    selected: usable && !!job, openResults: can('openResults'), reattach: can('reattach'), viewPlan: can('viewPlan'), openSql: can('openSql'), rerun: can('rerun'),
    cancel: can('cancel') && !!job && !cancelling.includes(job.jobId)
  }
}

/** What Cancel Job's answer says: sent (BigQuery ends it shortly), cancelled, already finished (information, never a failure),
 *  or why it failed. */
export function cancelNotice(job: Pick<SelectedJob, 'jobId' | 'mine'>, result: ApiResult<JobHistoryCancelResult>): JobHistoryNotice {
  if (!result.ok) return { tone: 'error', text: isPermissionRefusal(result.code, result.error) && !job.mine ? jobHistoryText.cancelDenied(result.error) : jobHistoryText.cancelFailed(result.error), code: result.code }
  const state = result.value.state
  return { tone: 'info', text: state === 'cancelled' ? jobHistoryText.cancelled(job.jobId) : state === 'done' || state === 'failed' ? jobHistoryText.cancelDone(job.jobId) : jobHistoryText.cancelSent(job.jobId) }
}

/**
 * The Job History documents (custom document kind 'bigQueryJobs'), one per BigQuery connection: the Explorer menus, the palette,
 * a Messages job id and the records dialog open it, or show the open one (filtered to the jobs they name).
 */
export class JobHistoryService extends SnapshotStore<JobHistorySnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'bigQueryJobs' as const
  /** A live view with nothing to save: File › Save is not offered on it, and Save All passes it by. */
  readonly saves = false
  readonly inSaveAll = false
  private readonly registration: Disposable
  private readonly stopFollowing: () => void
  private readonly stopSettings: () => void
  private readonly handles = new Map<string, LiveHandle>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly grids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number; verifiedRead?: number; reading?: Promise<void> }>()
  private readonly watches = new Map<string, () => void>()
  /** Last full sample's status (used to derive held/open accurately on resorted in-memory recompute ticks). */
  private readonly baseStatuses = new Map<string, JobHistoryStatus>()
  /** The args each document last asked a new listing with: samples of earlier ones no longer count. */
  private readonly listingSeqs = new Map<string, number>()
  /** What BigQuery refused, per connection (docs/bigquery.md: remembered for the connection). */
  private readonly refusals = new Map<string, JobHistoryRefusals>()
  /** Requests whose answers a document still waits for: a details read or a cancel, dropped when it closes. */
  private readonly generations = new Map<string, number>()
  /** Show in Job History for jobs on a project not connected yet: opened once a connection to it is live. */
  /** Show in Job History waiting for its project's connection; it lapses after jobHistoryPendingMs (a Connect given up). */
  private pending: { readonly project: string; readonly jobs: readonly HistoryJobRef[]; readonly at: number }[] = []
  private readonly contextStore = new (class extends SnapshotStore<JobHistoryContextState> { set(value: JobHistoryContextState) { this.publish(value) } clear() { this.clearListeners() } })({ byDocument: {} })
  private readonly targetBindings: CustomDocumentTargets
  private prices: boolean
  private disposed = false
  private navigation = 0

  constructor(private readonly options: JobHistoryServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.registration = options.documents.registerProvider(this)
    this.prices = this.pricesSetting()
    // A Reconnect moves a document to the new connection (DocumentService); a lost or closed one disables the actions.
    const follow = () => { try { this.following() } catch (failure) { onUnexpectedError(failure) } }
    const stopDocuments = options.documents.subscribe(follow), stopConnections = options.connections.subscribe(follow)
    this.stopFollowing = () => { stopDocuments(); stopConnections() }
    // Show cost as Bytes only: the Cost column is left empty from the next sample (in-memory recompute, zero REST).
    this.stopSettings = options.settings.subscribe(() => {
      const prices = this.pricesSetting()
      if (prices === this.prices) return
      this.prices = prices
      for (const state of Object.values(this.getSnapshot().documents)) this.sendArgs(state.id, false)
    })
  }

  private pricesSetting(): boolean { return this.options.settings.getSnapshot().values['queryExecution.bigQuery.showCost'] !== 'bytes' }
  private now(): number { return this.options.now?.() ?? Date.now() }
  /** The documents' context keys (activeDocumentIsJobHistory is the document kind's; these are the rest). */
  get context(): ExternalStore<JobHistoryContextState> { return this.contextStore }
  get(id: string | undefined): JobHistoryState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.handles.get(id) }
  refused(id: string): JobHistoryRefusals { const connectionId = this.get(id)?.connectionId; return connectionId ? this.refusals.get(connectionId) ?? {} : {} }
  /** The grid's state, kept across remounts (a tab switch) so its scroll, selection and kept keys survive. */
  gridState(id: string): LiveGridState {
    let state = this.gridStates.get(id)
    if (!state) this.gridStates.set(id, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /** A run link identifies the exact job or verified script child created by this tab. Never widen a details request to All users. */
  async openOwnJob(job: QueryRunJob, current: () => boolean): Promise<boolean> {
    const { connectionId, project, jobId, location } = job
    const connection = () => this.options.connections.getSnapshot().find(item => item.id === connectionId)
    const bound = connection()
    if (this.disposed || !current() || !bound || !live(bound) || bigQueryProject(bound) !== project) return false
    const generation = ++this.navigation
    const { documents } = this.options
    const source = documents.getSnapshot().activeId
    const target = () => Object.values(this.getSnapshot().documents).find(state => state.connectionId === connectionId)
    const targetId = target()?.id
    // An explicit tab switch supersedes a pending reveal, even if the user then comes back.
    // Stop watching before our own activation parks the source editor.
    const stop = documents.subscribe(() => {
      if (generation === this.navigation && documents.getSnapshot().activeId !== source) this.navigation++
    })
    const result = await this.request(() => this.options.api.bigQueryJob({ connectionId, jobId, location })).finally(stop)
    const now = connection()
    if (!result.ok || this.disposed || generation !== this.navigation || !current() || !now || !live(now)
      || now.generation !== bound.generation || bigQueryProject(now) !== project) return false
    const detail = result.value.job
    if (!verifiedRunDetails(job, result.value)) return false
    const existing = target()
    if (existing?.id !== targetId) return false
    if (existing) {
      this.bump(existing.id, 'details')
      this.bump(existing.id, 'action')
      this.pressed.delete(existing.id)
      this.patch(existing.id, { expanded: [], runPin: undefined, selected: undefined, confirm: undefined, details: undefined, detailsOpen: false })
      this.setFilters(existing.id, { ...defaultJobHistoryFilters, scope: 'mine', jobs: [{ jobId, location }] })
      this.setText(existing.id, '')
    }
    const id = this.open(connectionId, existing ? undefined : [{ jobId, location }])
    if (!current() || this.get(id)?.connectionId !== connectionId) return false
    const grid = this.grids.get(id)
    if (grid) grid.read++
    this.bump(id, 'details')
    this.unsay(id)
    this.patch(id, { runPin: { ...job, statement: detail.statement }, selected: {
      jobId, location, state: detail.state, type: detail.type, mine: true, hidden: false,
      parentJobId: detail.parentJobId, children: detail.childCount ?? 0,
      statement: detail.statement }, detailsOpen: true, details: { jobId, loading: false, value: result.value } })
    // Recheck the active row under this pin. A paused grid may not send another selection event.
    this.selectionChanged(id)
    return true
  }

  /** The connection's Job History, opened or shown; `jobs` filters it to those jobs (a Messages link, the records dialog). */
  open(connectionId: string, jobs?: readonly HistoryJobRef[]): string {
    if (this.disposed) throw new Error('Job History is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId)
    const project = bigQueryProject(connection)
    if (!connection || !live(connection) || !project) throw new Error(jobHistoryText.notConnected)
    const pinned = jobs?.length ? jobs.slice(0, jobHistoryLimits.pinned) : undefined
    const existing = Object.values(this.getSnapshot().documents).find(state => state.connectionId === connectionId)
    if (existing) {
      // The pinned jobs show whatever the filters say, the search box's included.
      if (pinned) { this.setText(existing.id, ''); this.setFilters(existing.id, { ...existing.filters, jobs: pinned }) }
      this.options.documents.activate(existing.id)
      return existing.id
    }
    const label = connectionLabels(this.options.connections.getSnapshot()).get(connection.id)?.shortLabel ?? project
    // No database: the project is no dataset, so a new query opened from Job History falls back to the connection's default dataset.
    const document = this.options.documents.openCustom('bigQueryJobs', jobHistoryTabName(label), connection.id, '')
    this.targetBindings.bind(document.id, connection.id)
    const state: JobHistoryState = {
      id: document.id, connectionId: connection.id, project, label, filters: { ...defaultJobHistoryFilters, ...pinned ? { jobs: pinned } : {} }, expanded: [], text: '',
      detailsOpen: false, cancelling: []
    }
    this.put(state)
    this.subscribeLive(state)
    return document.id
  }
  /**
   * Show in Job History for jobs of a project (the records dialog): its live connection's document, filtered to them; with
   * none connected, held until a connection to the project goes live (the caller opens the Connect dialog). True when opened.
   */
  show(project: string, jobs: readonly HistoryJobRef[]): boolean {
    const connection = this.liveFor(project)
    if (connection) { this.open(connection.id, jobs); return true }
    this.pending = [...this.pending.filter(item => item.project !== project), { project, jobs: jobs.slice(0, jobHistoryLimits.pinned), at: this.now() }]
    return false
  }
  /** A Show in Job History whose connection could not be opened waits no longer. */
  forget(project: string): void { this.pending = this.pending.filter(item => item.project !== project) }
  /** The BigQuery projects the page is connected to now (the records dialog offers Show in Job History for these). */
  liveProjects(): string[] { return [...new Set(this.options.connections.getSnapshot().flatMap(item => { const project = live(item) ? bigQueryProject(item) : undefined; return project ? [project] : [] }))] }

  private subscribeLive(state: JobHistoryState): void {
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    const handle = this.options.live.open({
      connectionId: state.connectionId!, source: jobHistorySource, args: jobHistoryArgs(state.filters, state.expanded, this.prices), probes: [{ probe: jobHistoryProbe }]
    }, { ...owner, connectionId: () => this.usable(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined })
    this.handles.set(state.id, handle)
    const stopWatch = handle.subscribe(() => this.publishContext())
    const ticks = handle.onTick(({ tick }) => {
      const sample = tick.samples.find(item => item.probe === jobHistoryProbe)
      if (sample?.status) { this.sampled(state.id, sample.status); return }
      // Resorted in-memory recompute carries tables only (no status per live.tick schema): keep held/open counts current.
      const rows = sample?.resorted ? sample.tables?.find(table => table.table === 0)?.descriptor.rowsAvailable : undefined
      const current = rows !== undefined ? this.get(state.id) : undefined
      if (current?.status && current.expanded.length === 0 && rows !== undefined) {
        const base = this.baseStatuses.get(state.id) ?? current.status
        const unfiltered = current.filters.states.length === 0
          && current.filters.types.length === 0
          && current.filters.statements.length === 0
          && !current.filters.varia
          && !current.text.trim()
        const onlyOpenStates = current.filters.states.length > 0
          && current.filters.states.every(item => item === 'running' || item === 'pending')
        const open = unfiltered ? Math.min(base.open, rows) : onlyOpenStates ? rows : 0
        if (current.status.held !== rows || current.status.open !== open) {
          this.patch(state.id, { status: { ...current.status, held: rows, open } })
        }
      }
    })
    this.watches.set(state.id, () => { stopWatch(); ticks.dispose() })
    this.publishContext()
  }

  /** A sample's status values: the counts and what the status line says, and a refused All users listing, which turns the
   *  document back to My jobs and is remembered for the connection. */
  private sampled(id: string, values: readonly { readonly id: string; readonly value: number | string }[]): void {
    const value = (key: string) => values.find(item => item.id === key)?.value
    const status: JobHistoryStatus = {
      held: Number(value('held') ?? 0), more: value('more') === 1, loading: value('loading') === 1, unreachable: String(value('unreachable') ?? ''), open: Number(value('open') ?? 0),
      progress: Number(value('progress') ?? 100), reached: Number(value('reached') ?? 0)
    }
    const state = this.get(id)
    if (!state) return
    if (value('allUsersDenied') === 1 && state.filters.scope === 'all' && state.connectionId) {
      this.refuse(state.connectionId, { all: jobHistoryText.allUsersRefused })
      // As a manual switch to My jobs does: another user's expanded script or open details go with All users.
      this.bump(id, 'details')
      this.patch(id, { expanded: [], details: undefined })
      this.setFilters(id, { ...state.filters, scope: 'mine' })
      this.say(id, { tone: 'info', text: jobHistoryText.allUsersDenied() })
      return
    }
    // Taken before the scope or range asked for now: its counts are another listing's.
    if ((this.handles.get(id)?.sampledSeq?.(jobHistoryProbe) ?? Infinity) < (this.listingSeqs.get(id) ?? 0)) return
    this.baseStatuses.set(id, status)
    const before = state.status
    if (!before || (Object.keys(status) as (keyof JobHistoryStatus)[]).some(key => before[key] !== status[key])) this.patch(id, { status })
  }

  private following(): void {
    const connections = this.options.connections.getSnapshot()
    const labels = connectionLabels(connections)
    for (const state of Object.values(this.getSnapshot().documents)) {
      const document = this.options.documents.get(state.id)
      const connectionId = document?.connectionId
      const current = connections.find(item => connectionId ? item.id === connectionId : document?.targetId && item.targetId === document.targetId)
      const label = current && labels.get(current.id)?.shortLabel
      if (document && label && state.label !== label) {
        this.patch(state.id, { label })
        this.options.documents.update(state.id, { name: jobHistoryTabName(label) })
      }
      if (connectionId !== state.connectionId) {
        const project = bigQueryProject(this.options.connections.getSnapshot().find(item => item.id === connectionId)) ?? state.project
        this.pressed.delete(state.id)
        this.patch(state.id, { connectionId, project, runPin: undefined, selected: undefined, confirm: undefined, cancelling: [], details: undefined })
      } else if (!this.usable(state.id) && (state.confirm || state.cancelling.length)) this.patch(state.id, { confirm: undefined, cancelling: [] })
    }
    // Show in Job History waiting for its project's connection.
    if (this.pending.length) {
      const waiting = this.pending.filter(item => this.now() - item.at < jobHistoryPendingMs)
      this.pending = []
      // One that fails to open is reported once and dropped, without taking the others with it.
      let failure: unknown
      for (const item of waiting) {
        const connection = this.liveFor(item.project)
        if (!connection) { this.pending.push(item); continue }
        try { this.open(connection.id, item.jobs) } catch (error) { failure ??= error }
      }
      if (failure !== undefined) { this.publishContext(); throw failure }
    }
    this.publishContext()
  }

  /** Whether the jobs of the current scope, range and filters have been read to the end, so that an empty list is really empty. */
  complete(id: string): boolean {
    const status = this.get(id)?.status, args = this.handles.get(id)?.argsState?.(jobHistoryProbe)
    return !!status && !status.loading && (!args || args.appliedSeq >= args.seq)
  }
  /** How the document's view ended, when it failed: the document then shows why in place of its rows. */
  ended(id: string): JobHistoryEnd | undefined {
    const snapshot = this.handles.get(id)?.getSnapshot()
    if (snapshot?.status !== 'ended' || (snapshot.ended ? snapshot.ended.ended !== 'failed' : !snapshot.error)) return undefined
    const code = snapshot.ended?.code ?? snapshot.error?.code
    return { ...code ? { code } : {}, message: snapshot.ended?.message ?? snapshot.error?.message ?? jobHistoryText.failed }
  }
  refreshable(id: string): boolean {
    if (!this.usable(id)) return false
    const snapshot = this.handles.get(id)?.getSnapshot()
    return !!snapshot && (snapshot.status !== 'ended' || !!this.ended(id))
  }
  pausable(id: string): boolean { const status = this.handles.get(id)?.getSnapshot().status; return this.usable(id) && status !== undefined && status !== 'ended' }
  paused(id: string): boolean { return this.handles.get(id)?.getSnapshot().pausedBy === 'user' }

  // --- Filters ---------------------------------------------------------------------------------------------------------

  /** New filters: scope, range or pinned-job changes refresh from BigQuery; state, type, statement and Varia filters recompute in memory. */
  setFilters(id: string, filters: JobHistoryFilters): void {
    const state = this.get(id)
    if (!state) return
    // Every state, or every type, chosen is no filter at all.
    const next: JobHistoryFilters = { ...filters, states: filters.states.length === jobHistoryStates.length ? [] : filters.states, types: filters.types.length === jobHistoryTypes.length ? [] : filters.types }
    const needsRefresh = listingChanged(state.filters, next)
    // The counts were another scope's or range's: none stand until this one is read.
    if (needsRefresh) { this.baseStatuses.delete(id); this.patch(id, { status: undefined }) }
    // A link from Messages starts its own listing, even for the same job ID.
    if (state.runPin && (next.scope !== 'mine' || next.jobs !== state.filters.jobs)) {
      this.bump(id, 'action')
      this.pressed.delete(id)
      const entry = this.grids.get(id)
      if (entry && entry.verifiedRead === entry.read && !needsRefresh) this.patch(id, { filters: next, runPin: undefined, confirm: undefined })
      else {
        this.bump(id, 'details')
        this.patch(id, { filters: next, runPin: undefined, confirm: undefined, selected: undefined, details: undefined })
      }
    } else this.patch(id, { filters: next })
    this.sendArgs(id, needsRefresh)
    if (needsRefresh) this.listingSeqs.set(id, this.handles.get(id)?.argsState?.(jobHistoryProbe).seq ?? 0)
  }
  update(id: string, change: (filters: JobHistoryFilters) => JobHistoryFilters): void { const state = this.get(id); if (state) this.setFilters(id, change(state.filters)) }
  /** My jobs or All users; All users stays off once BigQuery refused it on the connection, and says why. */
  setScope(id: string, scope: 'mine' | 'all'): void {
    const state = this.get(id)
    if (!state || state.filters.scope === scope) return
    const refused = this.refused(id).all
    if (scope === 'all' && refused) { this.say(id, { tone: 'info', text: refused }); return }
    // Rows of the other scope are other jobs: the scripts expanded and the details pane go with them (and any answer on its way).
    this.bump(id, 'details')
    this.patch(id, { expanded: [], details: undefined })
    this.setFilters(id, { ...state.filters, scope })
  }
  /** Clear filters: the default range, every state and type, no statement types, Varia, pinned jobs or search text; the scope stays. */
  clearFilters(id: string): void {
    const state = this.get(id)
    if (!state) return
    this.setText(id, '')
    const reset: JobHistoryFilters = { ...defaultJobHistoryFilters, scope: state.filters.scope }
    if (JSON.stringify(jobHistoryArgs(reset, state.expanded, this.prices)) !== JSON.stringify(jobHistoryArgs(state.filters, state.expanded, this.prices))) {
      this.setFilters(id, reset)
    }
  }
  /** The filter box: the backend searches job id, user, destination and the SQL preview. */
  setText(id: string, text: string): void {
    const state = this.get(id)
    const trimmed = text.trim().slice(0, 128)
    if (!state || state.text === trimmed) return
    this.patch(id, { text: trimmed })
    this.handles.get(id)?.setProbe(jobHistoryProbe, { filter: trimmed ? { text: trimmed, columns: [...jobHistoryTextColumns] } : undefined })
  }
  /** numChildJobs is optional, even when the separate statement listing returned children. */
  canToggleStatements(id: string): boolean {
    const state = this.get(id), selected = state?.selected
    if (!state || !selected) return false
    if (selected.children > 0) return true
    if (selected.statement !== 'SCRIPT') return false
    if (this.expanded(id, selected.jobId)) return true
    const value = state.details?.value
    return !!value?.job.referenceVerified && value.job.statement === 'SCRIPT' && value.job.project === state.project
      && value.job.jobId === selected.jobId && value.job.location === selected.location
      && (value.children.length > 0 || !!value.job.childCount)
  }

  /** Shows a script's statements under it in the grid, or hides them; at most jobHistoryLimits.expanded scripts at once. */
  toggleExpanded(id: string, job: HistoryJobRef): void {
    const state = this.get(id)
    if (!state) return
    const open = state.expanded.some(item => item.jobId === job.jobId)
    const expanded = open ? state.expanded.filter(item => item.jobId !== job.jobId) : [...state.expanded, job].slice(-jobHistoryLimits.expanded)
    this.patch(id, { expanded })
    this.sendArgs(id, !open)
  }
  expanded(id: string, jobId: string): boolean { return !!this.get(id)?.expanded.some(item => item.jobId === jobId) }

  private sendArgs(id: string, needsRefresh: boolean): void {
    const state = this.get(id), handle = this.handles.get(id)
    if (!state || !handle) return
    // Kept by the handle even with no stream open, so a view that subscribes again after a Reconnect sends what the filters say.
    // Listing or newly expanded script changes carry refresh while usable so an idle view lists at once; filter-only changes
    // recompute in memory without triggering redundant BigQuery REST calls.
    const usable = this.usable(id)
    const status = handle.getSnapshot().status
    const needsResubscribe = status === 'ended' || status === 'dormant'
    handle.setArgs(jobHistoryArgs(state.filters, state.expanded, this.prices), usable && needsRefresh && !needsResubscribe ? { refresh: true } : undefined)
    if (usable && needsResubscribe) handle.refresh()
  }

  // --- The grid and its selection ------------------------------------------------------------------------------------------

  attachGrid(id: string, grid: LiveGrid | undefined): void {
    this.grids.get(id)?.stop()
    if (this.get(id)?.runPin) this.pressed.delete(id)
    this.grids.delete(id)
    if (!grid) {
      // A run link owns an independent selection, even when the grid unmounts on a tab switch.
      const state = this.get(id)
      if (state?.selected && !state.runPin) this.patch(id, { selected: undefined })
      return
    }
    const entry = { grid, stop: grid.subscribe(() => this.selectionChanged(id)), read: 0 }
    this.grids.set(id, entry)
    this.selectionChanged(id)
  }
  grid(id: string): LiveGrid | undefined { return this.grids.get(id)?.grid }

  /** The context menu key and a right-click on the active row normally use the selected job.
   * During a run pin they must wait for the grid to prove it actually shows that job. A quick right-click opens the menu
   * before the row it just made active has been read, by the grid or here: that row is then read as any other pressed row. */
  gridMenuTarget(id: string, row?: number): JobMenuTarget | null {
    const entry = this.grids.get(id), snapshot = entry?.grid.getSnapshot(), active = snapshot?.selection?.active.row
    if (row === undefined || row === active) {
      const pinned = !!this.get(id)?.runPin
      if (pinned && (!entry || entry.verifiedRead !== entry.read)) return null
      if (pinned || active === undefined || snapshot?.activeKey !== undefined && !this.get(id)?.selected?.pending) return { kind: 'jobHistory', tabId: id }
      row = active
    }
    this.pressRow(id, row)
    return { kind: 'jobHistory', tabId: id, row }
  }
  /** The details pane's More acts on the job the pane shows, like its buttons, whatever the grid has read so far. */
  detailsMenuTarget(id: string): JobMenuTarget | null { return this.get(id)?.selected ? { kind: 'jobHistory', tabId: id } : null }
  /** What applies to the job a menu was opened on (`gridMenuTarget`'s row), once it is read: the open menu then greys the rest. */
  async readMenuTarget(target: JobMenuTarget): Promise<JobMenuTarget | undefined> {
    const { tabId: id, row } = target, pressed = this.pressed.get(id)
    if (row === undefined || pressed?.row !== row) return undefined
    const job = await pressed.job, state = this.get(id)
    if (!job || !state || !matchesRunPin(state, job)) return undefined
    return { ...target, state: jobHistoryJobKeys(actionKeys(job, this.refused(id), state.cancelling, this.usable(id))) }
  }

  private selectionChanged(id: string): void {
    const entry = this.grids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const key = snapshot.activeKey, row = snapshot.selection?.active.row, table = snapshot.table
    const state = this.get(id), current = state?.selected
    const pin = state?.runPin, read = ++entry.read
    entry.reading = undefined
    if (pin && key !== pin.jobId && (!pin.script || !this.expanded(id, pin.jobId))) return
    if (key === undefined || row === undefined || !table || !key) {
      if (!pin && current) this.patch(id, { selected: undefined })
      return
    }
    if (!pin && current?.jobId !== key) this.patch(id, { selected: { jobId: key, state: 'done', type: 'other', mine: false, hidden: false, children: 0, pending: true } })
    entry.reading = table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns.length, display: false }).then(window => {
      if (this.grids.get(id) !== entry || entry.read !== read || window.count < 1 || window.text[column.job] !== key) return
      const job = jobFromCells(window.text)!
      const latest = this.get(id)
      if (!latest || latest.connectionId !== state?.connectionId || latest.runPin !== pin || !matchesRunPin(latest, job)) return
      entry.verifiedRead = read
      const before = latest.selected
      if (!before || before.pending || JSON.stringify(before) !== JSON.stringify(job)) this.patch(id, { selected: job })
      // Another job, or the same one in a new state (it finished): its facts changed.
      const changed = this.get(id)?.details?.jobId !== key || !!before && !before.pending && before.jobId === key && before.state !== job.state
      if (this.get(id)?.detailsOpen && changed) void this.loadDetails(id)
    }, onUnexpectedError)
  }
  /** The selected job once its cells are read; undefined when none is selected or the document cannot act. */
  private async selectedJob(id: string): Promise<SelectedJob | undefined> {
    const before = this.get(id)
    await this.grids.get(id)?.reading
    const state = this.get(id), job = state?.selected
    if (!state || state.connectionId !== before?.connectionId || state.runPin !== before?.runPin) return undefined
    return job && !job.pending && this.usable(id) && matchesRunPin(state, job) ? job : undefined
  }
  /** The job a row action acts on: the pressed row's when its menu was opened on a row other than the active one (a
   *  right-click inside a multi-row selection keeps the selection), else the selected job. */
  private async jobFor(id: string, row?: number): Promise<SelectedJob | undefined> {
    const entry = this.grids.get(id), snapshot = entry?.grid.getSnapshot()
    const before = this.get(id), pressed = this.pressed.get(id)
    // A menu's own row keeps the job read as it opened, which is the one its items were weighed for.
    if (row === undefined || pressed?.row !== row && !before?.runPin && (!entry || snapshot?.selection?.active.row === row && snapshot.activeKey !== undefined)) return this.selectedJob(id)
    // The job read as the menu opened: a refresh that lists a new job meanwhile moves every row down one.
    const candidate = await (pressed?.row === row ? pressed.job : this.readRow(id, row))
    const state = this.get(id)
    if (!state || !entry || this.grids.get(id) !== entry || state.connectionId !== before?.connectionId || state.runPin !== before?.runPin) return undefined
    const job = candidate && this.usable(id) && matchesRunPin(state, candidate) ? candidate : undefined
    // A row that could not be read (the list moved on, or its read failed) says so rather than doing nothing.
    if (!job && this.get(id) && this.usable(id)) this.say(id, { tone: 'info', text: jobHistoryText.rowUnread })
    return job
  }
  /**
   * A menu opened on a row other than the active one: its job is read now, as the menu opens, and the menu's action acts
   * on that job whatever the list shows by then (Job History is live and newest first). The menu asks again for its target
   * while it opens, so the same row of the same list pressed within a second is read once; a refresh in between may have put
   * another job there, which is read again.
   */
  pressRow(id: string, row: number): void {
    const pressed = this.pressed.get(id), now = this.now(), table = this.grids.get(id)?.grid.getSnapshot().table
    if (pressed?.row === row && pressed.table === table && now - pressed.at < 1000) return
    const job = this.readRow(id, row)
    this.pressed.set(id, { row, table, at: now, job })
  }
  private readonly pressed = new Map<string, { readonly row: number; readonly table: LiveGridSnapshot['table']; readonly at: number; readonly job: Promise<SelectedJob | undefined> }>()
  private async readRow(id: string, row: number): Promise<SelectedJob | undefined> {
    const entry = this.grids.get(id), snapshot = entry?.grid.getSnapshot()
    const table = snapshot?.table
    if (!table || !Number.isSafeInteger(row) || row < 0) return undefined
    let window: Awaited<ReturnType<typeof table.handle.getWindow>>
    try { window = await table.handle.getWindow(row, 1, { colStart: 0, colEnd: columns.length, display: false }) } catch { return undefined }
    if (this.grids.get(id) !== entry || window.count < 1 || !this.usable(id)) return undefined
    return jobFromCells(window.text)
  }
  /** Whether an action applies to the selected job now, and why not (the menus' and the details pane's tooltips). */
  actionState(id: string, action: JobHistoryAction): { enabled: boolean; reason?: string } {
    const state = this.get(id), job = state?.selected
    if (!state || !job) return { enabled: false, reason: 'Select a job.' }
    if (!this.usable(id)) return { enabled: false, reason: jobHistoryText.notConnected }
    if (job.pending) return { enabled: true }
    if (action === 'cancel' && state.cancelling.includes(job.jobId)) return { enabled: false, reason: 'A cancel is on its way.' }
    return jobHistoryActionState(action, job, this.refused(id))
  }

  // --- Details ---------------------------------------------------------------------------------------------------------------

  /** Details (Enter): opens the pane on the selected job, or closes it. */
  async toggleDetails(id: string): Promise<void> {
    const state = this.get(id)
    if (!state) return
    if (state.detailsOpen) { this.patch(id, { detailsOpen: false }); return }
    this.patch(id, { detailsOpen: true })
    await this.loadDetails(id)
  }
  closeDetails(id: string): void { if (this.get(id)?.detailsOpen) { this.patch(id, { detailsOpen: false }); this.options.focus?.(id) } }
  /** Reads the selected job with bigquery.jobs.get. Another user's job without bigquery.jobs.get is refused once, remembered
   *  for the connection, and its pane shows the listed fields with "details hidden by BigQuery" from then on. */
  async loadDetails(id: string): Promise<void> {
    const pin = this.get(id)?.runPin
    const job = await this.selectedJob(id)
    const state = this.get(id)
    if (state?.runPin !== pin) return
    if (!job || !state?.connectionId) {
      // A job is selected but the document cannot read it (its connection is gone): say so rather than "Loading the job…".
      const selected = state?.selected
      if (state?.detailsOpen && selected && !selected.pending) {
        // A new generation, so an earlier job's answer still on its way cannot replace this.
        this.bump(id, 'details')
        this.patch(id, { details: { jobId: selected.jobId, loading: false, error: { message: jobHistoryText.notConnected } } })
      }
      return
    }
    if (!job.mine && this.refused(id).get) {
      this.bump(id, 'details')
      this.patch(id, { details: { jobId: job.jobId, loading: false, error: { message: this.refused(id).get!, code: 'PERMISSION_DENIED' } } })
      return
    }
    const generation = this.bump(id, 'details'), connectionId = state.connectionId
    this.patch(id, { details: { jobId: job.jobId, loading: true } })
    const result = await this.request(() => this.options.api.bigQueryJob({ connectionId, jobId: job.jobId, ...job.location ? { location: job.location } : {}, ...job.mine ? {} : { allUsers: true } }))
    if (!this.current(id, 'details', generation, connectionId)) return
    if (result.ok && pin && !verifiedRunDetails(pin, result.value, job)) {
      this.patch(id, { details: { jobId: job.jobId, loading: false, error: { message: changedRunMessage } } })
      return
    }
    if (result.ok) { this.patch(id, { details: { jobId: job.jobId, loading: false, value: result.value } }); return }
    if (isPermissionRefusal(result.code, result.error) && !job.mine) this.refuse(connectionId, { get: jobHistoryText.getDenied(result.error) })
    this.patch(id, { details: { jobId: job.jobId, loading: false, error: { message: isPermissionRefusal(result.code, result.error) && !job.mine ? jobHistoryText.getDenied(result.error) : result.error, ...result.code ? { code: result.code } : {} } } })
  }

  // --- Actions ---------------------------------------------------------------------------------------------------------------

  /** A tab can keep a job reference while another run owns its output. Opening Job History must never
   *  replace that output or start a second attach, even if the execution changes during activation. */
  private showHolder(jobId: string, project: string): boolean {
    const { queries, documents, results, output, notifications } = this.options
    const holder = queries.tabHoldingJob(jobId, project)
    if (!holder) return false
    const { tabId, queryId } = holder
    const name = documents.get(tabId)?.name ?? 'A query tab'
    if (queryId) {
      const current = () => {
        const now = queries.tabHoldingJob(jobId, project)
        return now?.tabId === tabId && now.queryId === queryId && results.getSnapshot()[tabId]?.queryId === queryId
      }
      const tab = results.getSnapshot()[tabId]
      // A re-run keeps the earlier run's Results view, still empty, until its first set: whichever of the two views is open stays.
      const waiting = !!tab?.heldViews && tab.sets.length === 0
      // Leave progress on automatic Messages so that the first set can still select Results.
      const view = !waiting && output.get(tabId).available.includes('results') ? 'results'
        : tab?.view === 'messages' && (waiting || !tab.manualView) || waiting && tab?.view === 'results' ? undefined : 'messages'
      if (output.reveal(tabId, view, current)) return true
      if (!current()) {
        notifications.notify({ severity: 'info', message: `${name} no longer shows that execution of BigQuery job ${jobId}. Open it again from Job History.` })
        return true
      }
    }
    documents.activate(tabId)
    output.raise(tabId)
    notifications.notify({ severity: 'info', message: `${name} holds a reference to BigQuery job ${jobId} in ${project}. That job has no output available in this tab.` })
    return true
  }
  /** Open Results (a finished query job of the principal's) or Re-attach (a running one): a tab already holding the job is
   *  focused; otherwise a new query tab on the connection attaches to it through query.attach. Open Results does not take
   *  over the job's session, which another tab may still use; Re-attach does, so the session ends with the new tab. */
  async attach(id: string, action: 'openResults' | 'reattach', row?: number): Promise<void> {
    const job = await this.jobFor(id, row)
    const state = this.get(id)
    if (!job || !state?.connectionId) return
    const allowed = jobHistoryActionState(action, job, this.refused(id))
    if (!allowed.enabled) { this.say(id, { tone: 'info', text: allowed.reason! }); return }
    if (this.showHolder(job.jobId, state.project)) return
    // Open Results holds the job's SQL (jobs.get, free), with the default dataset it ran with: when BigQuery no longer keeps
    // the result, Execute in that tab runs it again (docs/bigquery.md, Job History). Without it, an empty tab and no default
    // dataset (else the new tab takes the active document's: Job History's own is the project).
    let sql = '', dataset = ''
    if (action === 'openResults') {
      const connectionId = state.connectionId, generation = this.bump(id, 'action')
      const known = state.details?.jobId === job.jobId ? state.details.value : undefined
      const details = known ? { ok: true as const, value: known } : await this.request(() => this.options.api.bigQueryJob({ connectionId, jobId: job.jobId, ...job.location ? { location: job.location } : {} }))
      if (!this.current(id, 'action', generation, connectionId)) return
      if (details.ok && state.runPin && !verifiedRunDetails(state.runPin, details.value, job)) {
        this.say(id, { tone: 'error', text: changedRunMessage })
        return
      }
      // A tab may have opened the job while jobs.get answered.
      if (this.showHolder(job.jobId, state.project)) return
      if (details?.ok && details.value.job.sql && !details.value.job.sqlTruncated) {
        sql = details.value.job.sql
        dataset = details.value.job.dataset?.startsWith(state.project + '.') ? details.value.job.dataset.slice(state.project.length + 1) : ''
      }
    }
    const tab = this.options.documents.newQuery(sql, undefined, state.connectionId, dataset)
    this.options.queries.restoreJobs(tab.id, [{
      jobId: job.jobId, project: state.project, ...job.location ? { location: job.location } : {}, state: action === 'reattach' ? 'running' : 'done',
      transaction: 'unknown', createdAt: job.createdAt ?? this.now(), ...action === 'openResults' ? { adopt: false as const } : {}
    }], 'jobHistory')
  }
  /** View Query Plan (a completed query or script job): opens a dedicated BigQuery Query Plan tab. */
  async openPlan(id: string, row?: number): Promise<void> {
    const job = await this.jobFor(id, row)
    const state = this.get(id)
    if (!job || !state?.connectionId) return
    const allowed = jobHistoryActionState('viewPlan', job, this.refused(id))
    if (!allowed.enabled) { this.say(id, { tone: 'info', text: allowed.reason! }); return }
    this.options.openPlan?.({
      connectionId: state.connectionId,
      jobId: job.jobId,
      ...job.location ? { location: job.location } : {},
      ...!job.mine ? { allUsers: true } : {}
    })
  }
  /** Open SQL in New Tab, or Re-run (Execute in that tab, so the cost rules apply as to any query): the job's whole SQL.
   *  Re-run of a statement that may change table data, or of another user's job, asks first, naming the job. */
  async openSql(id: string, run: boolean, row?: number): Promise<void> {
    const job = await this.jobFor(id, row)
    const state = this.get(id)
    if (!job || !state?.connectionId) return
    const allowed = jobHistoryActionState(run ? 'rerun' : 'openSql', job, this.refused(id))
    if (!allowed.enabled) { this.say(id, { tone: 'info', text: allowed.reason! }); return }
    // A stale grid cannot turn an unknown statement from jobs.get into an unprompted SELECT.
    if (run && (rerunAsks(job) || state.runPin && !state.runPin.statement)) {
      this.patch(id, { confirm: { action: 'rerun', job, question: rerunQuestion(job, job.createdAt !== undefined ? agoText(job.createdAt, this.now()) : undefined) } })
      this.unsay(id)
      return
    }
    await this.sql(id, job, run)
  }
  private async sql(id: string, job: SelectedJob, run: boolean): Promise<void> {
    const state = this.get(id)
    if (!state?.connectionId || !this.usable(id)) return
    const connectionId = state.connectionId, generation = this.bump(id, 'action')
    const known = state.details?.jobId === job.jobId ? state.details.value : undefined
    const details = known ? { ok: true as const, value: known } : await this.request(() => this.options.api.bigQueryJob({ connectionId, jobId: job.jobId, ...job.location ? { location: job.location } : {}, ...job.mine ? {} : { allUsers: true } }))
    if (!this.current(id, 'action', generation, connectionId)) return
    if (!details.ok) {
      if (isPermissionRefusal(details.code, details.error) && !job.mine) this.refuse(connectionId, { get: jobHistoryText.getDenied(details.error) })
      this.say(id, { tone: 'error', text: isPermissionRefusal(details.code, details.error) && !job.mine ? jobHistoryText.getDenied(details.error) : details.error, ...details.code ? { code: details.code } : {} })
      return
    }
    if (state.runPin && !verifiedRunDetails(state.runPin, details.value, job)) {
      this.say(id, { tone: 'error', text: changedRunMessage })
      return
    }
    const sql = details.value.job.sql
    if (!sql) { this.say(id, { tone: 'info', text: jobHistoryText.noSql }); return }
    // The job's own default dataset when it is in this project, so its unqualified names resolve as they did; else none.
    const externalDataset = details.value.job.dataset && !details.value.job.dataset.startsWith(state.project + '.') ? details.value.job.dataset : undefined
    const dataset = details.value.job.dataset && !externalDataset ? details.value.job.dataset.slice(state.project.length + 1) : ''
    const tab = this.options.documents.newQuery(sql, undefined, connectionId, dataset)
    if (details.value.job.sqlTruncated) {
      this.say(id, { tone: 'info', text: jobHistoryText.sqlTruncated })
      this.options.queries.addSessionMessage(tab.id, jobHistoryText.sqlTruncated, 'info', true)
    } else if (run && externalDataset) {
      const text = jobHistoryText.externalDataset(externalDataset)
      this.say(id, { tone: 'info', text })
      this.options.queries.addSessionMessage(tab.id, text, 'info', true)
    }
    // The cost prompts name the job they would run again.
    else if (run) void this.options.queries.execute(tab.id, undefined, job.jobId).catch(onUnexpectedError)
  }
  /** Cancel Job on the selected (or pressed) job, once its cells are read: always asks first (it names the job, its user and
   *  its age). */
  async requestCancel(id: string, row?: number): Promise<void> {
    const job = await this.jobFor(id, row)
    const state = this.get(id)
    if (!job || !state || state.cancelling.includes(job.jobId)) return
    const allowed = jobHistoryActionState('cancel', job, this.refused(id))
    if (!allowed.enabled) { this.say(id, { tone: 'info', text: allowed.reason! }); return }
    this.patch(id, { confirm: { action: 'cancel', job, question: cancelQuestion(job, job.createdAt !== undefined ? agoText(job.createdAt, this.now()) : undefined) } })
    this.unsay(id)
  }
  /** The answer to the question Cancel Job or Re-run asked: `proceed` cancels the job, or opens and runs its SQL. The grid
   *  takes the focus unless the user went elsewhere (`refocus` false). */
  answerConfirm(id: string, proceed: boolean, refocus = true): void {
    const confirm = this.get(id)?.confirm
    if (!confirm) return
    this.patch(id, { confirm: undefined })
    if (proceed) void (confirm.action === 'cancel' ? this.cancel(id, confirm.job) : this.sql(id, confirm.job, true)).catch(onUnexpectedError)
    if (refocus) this.options.focus?.(id)
  }
  private async cancel(id: string, job: SelectedJob): Promise<void> {
    const state = this.get(id)
    if (!state?.connectionId || !this.usable(id) || state.cancelling.includes(job.jobId)) return
    const connectionId = state.connectionId
    this.patch(id, { cancelling: [...state.cancelling, job.jobId] })
    this.unsay(id)
    const result = await this.request(() => this.options.api.bigQueryCancelJob({ connectionId, jobId: job.jobId, ...job.location ? { location: job.location } : {} }))
    const now = this.get(id)
    if (!now || now.connectionId !== connectionId) return
    if (!result.ok && isPermissionRefusal(result.code, result.error) && !job.mine) this.refuse(connectionId, { cancel: jobHistoryText.cancelDenied(result.error) })
    this.patch(id, { cancelling: now.cancelling.filter(item => item !== job.jobId) })
    this.say(id, cancelNotice(job, result))
    // The row turns Cancelled on its own from the live view; reading it now shows the change at once.
    if (result.ok) this.handles.get(id)?.refresh()
  }
  /** Copy Job ID (project:LOCATION.job_id) or Copy Console Link, as text. */
  async copy(id: string, what: 'id' | 'link', row?: number): Promise<void> {
    const job = await this.jobFor(id, row)
    const state = this.get(id)
    if (!job || !state) return
    const text = what === 'id' ? qualifiedJobId(state.project, job.jobId, job.location) : consoleJobLink(state.project, job.jobId, job.location)
    const result = await this.request(() => this.options.api.writeClipboardText(text))
    if (!this.get(id)) return
    this.say(id, result.ok ? { tone: 'info', text: jobHistoryText.copied(what === 'id' ? 'the job ID' : 'the console link') } : { tone: 'error', text: jobHistoryText.copyFailed(result.error), code: result.code })
  }
  refresh(id: string): void { if (this.refreshable(id)) this.handles.get(id)?.refresh() }
  togglePause(id: string): void { const handle = this.handles.get(id); if (handle && this.pausable(id)) handle.setUserPaused(!this.paused(id)) }
  /** What an action or a refusal came to: one notification per document, the newest in place of the last, so nothing in the document moves. */
  private say(id: string, notice: JobHistoryNotice): void {
    if (!this.get(id) || this.disposed) return
    this.options.notifications.notify({ severity: notice.tone, message: notice.text, key: noticeKey(id), ...notice.tone === 'error' && notice.code ? { report: { code: notice.code } } : {} })
  }
  private unsay(id: string): void { this.options.notifications.dismissByKey?.(noticeKey(id)) }

  /** Whether the document's connection is live and still the one it was opened on (or followed to). */
  usable(id: string): boolean {
    const connectionId = this.get(id)?.connectionId
    return this.targetBindings.matchesConnection(id, connectionId) && live(this.options.connections.getSnapshot().find(connection => connection.id === connectionId))
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  /** A cancel the user confirmed still goes through when its document closes: only its answer is dropped. */
  closed(id: string): void {
    this.targetBindings.forget(id)
    this.generations.delete(`details:${id}`)
    this.generations.delete(`action:${id}`)
    this.attachGrid(id, undefined)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.baseStatuses.delete(id)
    this.listingSeqs.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.pressed.delete(id)
    this.gridStates.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
    this.publishContext()
  }
  dispose(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().documents)) this.closed(id)
    this.disposed = true
    this.pending = []
    this.targetBindings.clear()
    this.registration.dispose()
    this.stopFollowing()
    this.stopSettings()
    this.clearListeners()
    this.contextStore.clear()
  }

  // --- Internals ---------------------------------------------------------------------------------------------------------

  private liveFor(project: string): LiveConnection | undefined { return this.options.connections.getSnapshot().find(item => live(item) && bigQueryProject(item) === project) }
  private refuse(connectionId: string, refusal: JobHistoryRefusals): void { this.refusals.set(connectionId, { ...this.refusals.get(connectionId), ...refusal }); this.publishContext() }
  /** Details and actions count apart: an Open SQL does not drop the details pane's answer, nor a new selection an Open SQL. */
  private bump(id: string, kind: 'details' | 'action'): number { const key = `${kind}:${id}`, next = (this.generations.get(key) ?? 0) + 1; this.generations.set(key, next); return next }
  /** An answer still applies: its document is open, no later request of the same document replaced it, and it is on the same connection. */
  private current(id: string, kind: 'details' | 'action', generation: number, connectionId: string): boolean { return this.generations.get(`${kind}:${id}`) === generation && this.get(id)?.connectionId === connectionId }
  private async request<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    try { return await send() } catch (failure) { return { ok: false, error: failure instanceof Error ? failure.message : String(failure), code: 'BACKEND_ERROR' } }
  }
  private patch(id: string, patch: Partial<JobHistoryState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as JobHistoryState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: JobHistoryState): void {
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
    this.publishContext()
  }
  private publishContext(): void {
    const byDocument: Record<string, JobHistoryKeys> = {}
    for (const state of Object.values(this.getSnapshot().documents)) {
      const id = state.id
      byDocument[id] = { paused: this.paused(id), refreshable: this.refreshable(id), pausable: this.pausable(id), ...actionKeys(state.selected, this.refused(id), state.cancelling, this.usable(id)) }
    }
    const current = this.contextStore.getSnapshot().byDocument
    const same = Object.keys(byDocument).length === Object.keys(current).length
      && Object.entries(byDocument).every(([id, keys]) => (Object.keys(keys) as (keyof JobHistoryKeys)[]).every(key => current[id]?.[key] === keys[key]))
    if (!same) this.contextStore.set({ byDocument })
  }
}

/** A state's label in the grid, for tests and the details pane. */
export const stateLabel = (state: JobState): string => jobHistoryStateLabels[state]
