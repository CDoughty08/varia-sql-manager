// Multi-Server / Fleet SQL Server Agent Job Activity Monitor service (QOL-19, docs/sql-server-agent.md).
// Opens bounded `LiveService` `agent.jobs` subscriptions (default cap 16, configurable up to 24, poll >= 15 s,
// persisted through `SettingsService`) exclusively for connected servers passing `agentPlatform()`, staggers
// initial slot waves (3 servers / <= 6 concurrent statements per wave under `limits.live.statements = 8`),
// merges job rows incrementally with change detection for `GridView`, and dispatches per-server bulk verbs
// via `ActionService` (`actions.execute`).
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult } from '../../../shared/actions/schema'
import { agentLimits } from '../../../shared/agent/catalog'
import {
  clampFleetMaxServers, clampFleetPollIntervalMs, computeFleetKpisFromServers, filterFleetRows, fleetBulkUnavailable,
  fleetJobActivityTitle, fleetLimits, fleetScopeId, fleetServicePollIntervalMs, groupFleetSelection, isFleetRowDisabled,
  isFleetRowFailed, isFleetRowRunning, partitionFleetTargets,
  type FleetBulkPlan, type FleetFilterState, type FleetJobRow, type FleetKpis, type FleetOutcomeFilter,
  type FleetServerBulkGroup, type FleetServerState, type FleetServerStatus
} from '../../../shared/agent/fleet'
import {
  agentAvailability, agentJobsProbe, agentJobsSource, agentServiceProbe,
  type AgentAvailability, type AgentBulkVerb, type AgentJobView, type AgentServiceSample
} from '../../../shared/agent/jobs'
import {
  buildSuspendSnapshot, durableServerTargetId, planSuspendJobs, validateSuspendLabel,
  type SuspendCandidateJob, type SuspendSnapshot
} from '../../../shared/agent/suspend-snapshot'
import { liveProbes } from '../../../shared/live/catalog'
import type { SettingsService } from '../settings/SettingsService'
import { onUnexpectedError } from '../core/errors'
import { findInWindows, listFocus } from '../core/focus'
import type { NotificationService } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { documentOwner, isTransientResultError, type LiveHandle, type LiveService } from '../live/LiveService'
import type { GridViewState } from '../results/ResultsService'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { bulkLine, endBulk, jobActivityText, type BulkLineState, type BulkOwner, type SelectedJob } from './JobActivityService'
import { agentBinding, freshStartEvidence, noStarts, type AgentJobStarts, type StartResult } from './AgentJobStarts'
import type { SuspendSnapshotService } from './SuspendSnapshotService'

const listColumns = liveProbes[agentJobsProbe].tables![0]!.columns
const colIndex = Object.fromEntries(listColumns.map((column, index) => [column.id, index])) as Record<string, number>
const readColCount = listColumns.length

const bulkPublishMs = 50

export interface FleetBulkLine {
  readonly activity?: StartResult['activity']
  readonly rowKey: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly jobId: string
  readonly name: string
  readonly state: BulkLineState
  readonly message?: string
}

export interface FleetBulkRun {
  readonly verb: AgentBulkVerb
  readonly lines: readonly FleetBulkLine[]
  readonly running: boolean
  readonly stopping: boolean
}

/** What waits for an answer before anything is sent: a verb on Production servers, or Suspend Jobs' label. The jobs are the ones
 *  selected when it was asked, so a sample arriving under the dialog cannot change them. */
export type FleetRequest =
  | { readonly kind: 'bulk'; readonly verb: AgentBulkVerb; readonly plan: FleetBulkPlan }
  | { readonly kind: 'suspend'; readonly group: FleetServerBulkGroup; readonly selected: readonly SelectedJob[] }

export interface FleetOverflowServer {
  readonly connectionId: string
  readonly label: string
  readonly color?: string
  readonly environment?: string
}

export interface FleetJobActivityState {
  readonly documentId?: string
  readonly maxServers: number
  readonly pollIntervalMs: number
  readonly servers: readonly FleetServerState[]
  readonly overflowServers: readonly FleetOverflowServer[]
  readonly excludedCount: number
  readonly rows: readonly FleetJobRow[]
  readonly filteredRows: readonly FleetJobRow[]
  readonly kpis: FleetKpis
  readonly filter: FleetFilterState
  readonly selectedRowKeys: readonly string[]
  readonly selectedRows: readonly FleetJobRow[]
  readonly bulk?: FleetBulkRun
  readonly request?: FleetRequest
  /** Optional explicit server scope when opened from Object Explorer multi-select (`fleetScopeId`), which its servers' reconnects keep; cleared by "Include all". */
  readonly scopedIds?: readonly string[]
}

export function focusFleetJobs(id: string): void { listFocus(findInWindows(`[data-agent-fleet="${CSS.escape(id)}"]`))?.focus() }

export interface FleetJobActivityServiceOptions {
  readonly starts?: AgentJobStarts
  readonly notifications?: Pick<NotificationService, 'notify'>
  readonly api: Pick<VariaApi, 'executeObjectAction'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly settings?: Pick<SettingsService, 'getSnapshot' | 'subscribe' | 'update'>
  readonly suspendSnapshots?: SuspendSnapshotService
  readonly focus?: (id: string) => void
  readonly now?: () => Date
  readonly newId?: () => string
  /** Optional override for wave stagger delay in ms (defaults to `fleetLimits.staggerWaveMs = 750`). */
  readonly staggerWaveMs?: number
  /** Bounded wait for a fresh `agent.jobs.list` sample triggered before Maintenance Suspend (default 5_000 ms). */
  readonly preSuspendRefreshTimeoutMs?: number
}

interface ServerSlot {
  readonly current: () => boolean
  readonly connectionId: string
  readonly handle: LiveHandle
  readonly stopTick: () => void
  readonly stopState: () => void
  staggerTimer?: ReturnType<typeof setTimeout>
  rows: FleetJobRow[]
  runningCount: number
  failedCount: number
  disabledCount: number
  metaKey: string
  service?: AgentServiceSample
  truncated: boolean
  readSeq: number
  tableVersion?: string
}

/** A Fleet row as the single-server monitor's verbs take a job. */
export const fleetSelectedJob = (row: FleetJobRow): SelectedJob => ({
  id: row.jobId, name: row.name, enabled: row.enabled === 'Yes', status: row.status, lastRun: row.lastRun, owner: row.owner, category: row.category
})

function countRowStats(rows: readonly FleetJobRow[]): { readonly runningCount: number; readonly failedCount: number; readonly disabledCount: number } {
  let runningCount = 0
  let failedCount = 0
  let disabledCount = 0
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (isFleetRowRunning(row)) runningCount++
    if (isFleetRowFailed(row)) failedCount++
    if (isFleetRowDisabled(row)) disabledCount++
  }
  return { runningCount, failedCount, disabledCount }
}

function sameServerState(a: FleetServerState, b: FleetServerState): boolean {
  return a.connectionId === b.connectionId
    && a.targetId === b.targetId
    && a.server === b.server
    && a.label === b.label
    && a.color === b.color
    && a.environment === b.environment
    && a.linux === b.linux
    && a.status === b.status
    && a.availability === b.availability
    && a.jobCount === b.jobCount
    && a.runningCount === b.runningCount
    && a.failedCount === b.failedCount
    && a.disabledCount === b.disabledCount
    && a.truncated === b.truncated
    && a.lastSampleAt === b.lastSampleAt
    && a.error === b.error
    && a.errorCode === b.errorCode
}

function sameServerList(a: readonly FleetServerState[], b: readonly FleetServerState[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!sameServerState(a[i]!, b[i]!)) return false
  return true
}

function sameOverflowList(a: readonly FleetOverflowServer[], b: readonly FleetOverflowServer[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.connectionId !== y.connectionId || x.label !== y.label || x.color !== y.color || x.environment !== y.environment) return false
  }
  return true
}

function sameKpis(a: FleetKpis, b: FleetKpis): boolean {
  return a.running === b.running
    && a.failed === b.failed
    && a.disabled === b.disabled
    && a.serversActive === b.serversActive
    && a.serversWithIssues === b.serversWithIssues
}

function readSettingsMaxServers(settings: FleetJobActivityServiceOptions['settings']): number {
  const value = settings?.getSnapshot().values['liveData.fleetMaxServers']
  return clampFleetMaxServers(typeof value === 'number' ? value : undefined)
}

function readSettingsPollMs(settings: FleetJobActivityServiceOptions['settings']): number {
  const seconds = settings?.getSnapshot().values['liveData.fleetPollIntervalSeconds']
  return clampFleetPollIntervalMs(typeof seconds === 'number' ? seconds * 1_000 : undefined)
}

export class FleetJobActivityService extends SnapshotStore<FleetJobActivityState> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentFleetJobActivity' as const
  readonly saves = false
  readonly inSaveAll = false

  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly stopConnections: () => void
  private readonly stopSettings?: () => void
  private readonly slots = new Map<string, ServerSlot>()
  private batch?: BulkOwner
  private pending?: { readonly current: () => boolean; invalidated: boolean }
  private review?: { readonly cancel: () => void; readonly confirm: () => Promise<void> }
  private readonly gridStates = new Map<string, GridViewState>()
  private readonly staggerWaveMs: number
  private rowsRevision = 0
  private publishedRowsRevision = -1
  private publishedActiveOrderKey = ''
  private publishedFilter?: FleetFilterState
  private disposed = false

  constructor(private readonly options: FleetJobActivityServiceOptions) {
    const initialMax = readSettingsMaxServers(options.settings)
    const initialPoll = readSettingsPollMs(options.settings)
    super({
      maxServers: initialMax,
      pollIntervalMs: initialPoll,
      servers: [],
      overflowServers: [],
      excludedCount: 0,
      rows: [],
      filteredRows: [],
      kpis: { running: 0, failed: 0, disabled: 0, serversActive: 0, serversWithIssues: 0 },
      filter: { view: 'all', serverIds: [], outcome: '', text: '' },
      selectedRowKeys: [],
      selectedRows: []
    })
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.staggerWaveMs = options.staggerWaveMs ?? fleetLimits.staggerWaveMs
    this.registration = options.documents.registerProvider(this)
    this.stopConnections = options.connections.subscribe(() => {
      try {
        if (this.getSnapshot().documentId) this.reconcile()
      } catch (failure) { onUnexpectedError(failure) }
    })
    this.stopSettings = options.settings?.subscribe(() => {
      try {
        this.syncFromSettings()
      } catch (failure) { onUnexpectedError(failure) }
    })
  }

  private syncFromSettings(): void {
    if (this.disposed || !this.options.settings) return
    const snap = this.getSnapshot()
    const nextMax = readSettingsMaxServers(this.options.settings)
    const nextPoll = readSettingsPollMs(this.options.settings)
    const maxChanged = nextMax !== snap.maxServers
    const pollChanged = nextPoll !== snap.pollIntervalMs
    if (!maxChanged && !pollChanged) return
    if (pollChanged) {
      const serviceInterval = fleetServicePollIntervalMs(nextPoll)
      for (const slot of this.slots.values()) {
        slot.handle.setProbe(agentJobsProbe, { intervalMs: nextPoll })
        slot.handle.setProbe(agentServiceProbe, { intervalMs: serviceInterval })
      }
    }
    this.publish({ ...snap, maxServers: nextMax, pollIntervalMs: nextPoll })
    if (maxChanged && snap.documentId) this.reconcile()
  }

  get(id: string | undefined): FleetJobActivityState | undefined {
    const snap = this.getSnapshot()
    return id !== undefined && snap.documentId === id ? snap : undefined
  }

  gridState(id: string): GridViewState {
    let state = this.gridStates.get(id)
    if (!state) this.gridStates.set(id, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }

  /**
   * Opens (or focuses) the singleton Fleet Job Activity Monitor tab.
   * Optional `connectionIds` (e.g. from Object Explorer multi-select) scopes active targets to those servers
   * after strict `agentPlatform()` filtering.
   */
  open(options?: { readonly connectionIds?: readonly string[] }): string {
    if (this.disposed) throw new Error('Fleet Job Activity Monitor is not available.')
    const current = this.getSnapshot()
    const connections = this.options.connections.getSnapshot()
    const scopedIds = options?.connectionIds?.length ? [...new Set(options.connectionIds.map(id => {
      const connection = connections.find(item => item.id === id)
      return connection ? fleetScopeId(connection) : id
    }))] : undefined
    let documentId = current.documentId
    if (documentId && this.options.documents.get(documentId)) {
      this.options.documents.activate(documentId)
    } else {
      const doc = this.options.documents.openCustom('agentFleetJobActivity', fleetJobActivityTitle, undefined, '')
      documentId = doc.id
    }
    this.publish({
      ...this.getSnapshot(),
      documentId,
      ...(scopedIds ? { scopedIds, filter: { ...this.getSnapshot().filter, serverIds: [] } } : { scopedIds: undefined })
    })
    this.reconcile()
    void this.options.suspendSnapshots?.ensureLoaded()
    return documentId
  }

  /** Clears any Object Explorer multi-select scope so all connected Agent-capable servers participate (up to cap). */
  includeAllServers(): void {
    if (!this.getSnapshot().scopedIds) return
    this.publish({ ...this.getSnapshot(), scopedIds: undefined })
    this.reconcile()
  }

  /** Main authenticated the two targets as one server: a scope naming the old one names the one that stays. */
  coalesceScope(from: string, to: string): void {
    const { scopedIds } = this.getSnapshot()
    if (!scopedIds?.includes(from)) return
    this.publish({ ...this.getSnapshot(), scopedIds: [...new Set(scopedIds.map(id => id === from ? to : id))] })
    this.reconcile()
  }

  setMaxServers(cap: number): void {
    const next = clampFleetMaxServers(cap)
    if (next === this.getSnapshot().maxServers) return
    this.publish({ ...this.getSnapshot(), maxServers: next })
    if (this.getSnapshot().documentId) this.reconcile()
    void this.options.settings?.update({ 'liveData.fleetMaxServers': next }).catch(onUnexpectedError)
  }

  setPollIntervalMs(intervalMs: number): void {
    const next = clampFleetPollIntervalMs(intervalMs)
    if (next === this.getSnapshot().pollIntervalMs) return
    const serviceInterval = fleetServicePollIntervalMs(next)
    for (const slot of this.slots.values()) {
      slot.handle.setProbe(agentJobsProbe, { intervalMs: next })
      slot.handle.setProbe(agentServiceProbe, { intervalMs: serviceInterval })
    }
    this.publish({ ...this.getSnapshot(), pollIntervalMs: next })
    void this.options.settings?.update({ 'liveData.fleetPollIntervalSeconds': Math.round(next / 1_000) }).catch(onUnexpectedError)
  }

  refreshAll(): void {
    for (const slot of this.slots.values()) {
      if (slot.staggerTimer !== undefined) {
        clearTimeout(slot.staggerTimer)
        slot.staggerTimer = undefined
        slot.handle.setUserPaused(false)
      }
      slot.handle.refresh()
    }
  }

  // --- Filters & selection --------------------------------------------------------------------------------------------

  setView(view: AgentJobView): void {
    const snap = this.getSnapshot()
    if (snap.filter.view === view) return
    this.applyFilter({ ...snap.filter, view })
  }

  toggleView(view: Exclude<AgentJobView, 'all'>): void {
    const current = this.getSnapshot().filter.view
    this.setView(current === view ? 'all' : view)
  }

  toggleServerFilter(connectionId: string): void {
    const snap = this.getSnapshot()
    const current = snap.filter.serverIds
    const next = current.includes(connectionId) ? current.filter(id => id !== connectionId) : [...current, connectionId]
    this.applyFilter({ ...snap.filter, serverIds: next })
  }

  clearServerFilter(): void {
    const snap = this.getSnapshot()
    if (snap.filter.serverIds.length === 0) return
    this.applyFilter({ ...snap.filter, serverIds: [] })
  }

  /** Filters the Fleet view to a single server in one pass (avoids double recompute on Show server). */
  selectOnlyServer(connectionId: string): void {
    const snap = this.getSnapshot()
    if (snap.filter.serverIds.length === 1 && snap.filter.serverIds[0] === connectionId) return
    this.applyFilter({ ...snap.filter, serverIds: [connectionId] })
  }

  setOutcome(outcome: FleetOutcomeFilter): void {
    const snap = this.getSnapshot()
    if (snap.filter.outcome === outcome) return
    this.applyFilter({ ...snap.filter, outcome })
  }

  setText(text: string): void {
    const snap = this.getSnapshot()
    if (snap.filter.text === text) return
    this.applyFilter({ ...snap.filter, text })
  }

  clearFilters(): void {
    const snap = this.getSnapshot()
    if (snap.filter.view === 'all' && snap.filter.serverIds.length === 0 && snap.filter.outcome === '' && snap.filter.text === '') return
    this.applyFilter({ view: 'all', serverIds: [], outcome: '', text: '' })
  }

  setSelection(rows: readonly FleetJobRow[]): void {
    const snap = this.getSnapshot()
    const nextKeys = rows.map(row => row.rowKey)
    if (nextKeys.length === snap.selectedRowKeys.length && nextKeys.every((key, i) => key === snap.selectedRowKeys[i])) return
    this.publish({ ...snap, selectedRowKeys: nextKeys, selectedRows: [...rows] })
  }

  /** Computes the grouped per-server bulk plan for the current selection. */
  bulkPlan(): FleetBulkPlan {
    return groupFleetSelection(this.getSnapshot().selectedRows)
  }

  bulkUnavailable(verb?: AgentBulkVerb): string | undefined {
    const snap = this.getSnapshot()
    return fleetBulkUnavailable(snap.selectedRows, !!snap.bulk?.running, verb)
  }

  /** The one server the selected jobs are on, for a verb that works on one server at a time. */
  selectedServer(): FleetServerBulkGroup | undefined {
    const { groups } = this.bulkPlan()
    return groups.length === 1 ? groups[0] : undefined
  }

  /** The bar's and the row menu's Start, Stop, Enable and Disable: Production servers are asked about first. */
  async askBulk(verb: AgentBulkVerb): Promise<void> {
    if (this.bulkUnavailable(verb)) return
    const rows = [...this.getSnapshot().selectedRows], plan = groupFleetSelection(rows)
    if (!plan.productionServers.length) return this.runBulk(verb, rows)
    this.review = this.prepareBulk(verb, rows)
    this.publish({ ...this.getSnapshot(), request: { kind: 'bulk', verb, plan } })
  }

  suspendUnavailable(): string | undefined {
    return this.bulkUnavailable('disable') ?? (this.selectedServer() ? undefined : 'Select jobs from one server to suspend them.')
  }
  askSuspend(): void {
    const group = this.selectedServer()
    if (!group || this.suspendUnavailable()) return
    this.publish({ ...this.getSnapshot(), request: { kind: 'suspend', group, selected: group.jobs.map(fleetSelectedJob) } })
  }

  /** Answers the open request. Confirming a bulk verb runs it; Suspend's own dialog sends its jobs with its label. */
  closeRequest(confirmed: boolean): void {
    const { request } = this.getSnapshot(), review = this.review
    if (!request) return
    this.review = undefined
    this.publish({ ...this.getSnapshot(), request: undefined })
    if (request.kind !== 'bulk') return
    if (confirmed) void review?.confirm()
    else review?.cancel()
  }

  /**
   * Executes a bulk Start / Stop / Enable / Disable across selected Fleet rows, grouped per server (`connectionId`),
   * via `ActionService` (`actions.execute`). Caller handles Production confirmation before invoking.
   */
  async runBulk(verb: AgentBulkVerb, rows = this.getSnapshot().selectedRows): Promise<void> {
    await this.prepareBulk(verb, rows).confirm()
  }

  /** Capture the reviewed rows AND their original live slots before a Production confirmation can yield. */
  prepareBulk(verb: AgentBulkVerb, rows: readonly FleetJobRow[]) {
    const reviewed = rows.map(row => ({ ...row }))
    const pending = { current: this.ownerOf(reviewed, true), invalidated: false }
    this.pending = pending
    const cancel = () => { if (this.pending === pending) this.pending = undefined }
    return {
      cancel,
      confirm: async () => {
        if (this.pending !== pending) return
        cancel()
        if (pending.invalidated || !pending.current()) { this.selectionChanged(); return }
        await this.executeBulk(verb, reviewed)
      }
    }
  }

  private selectionChanged(): void {
    this.options.notifications?.notify({ severity: 'warning', message: 'Nothing was sent. The selected servers changed. Review the selection and try again.' })
  }

  private ownerOf(rows: readonly FleetJobRow[], reviewed = false): () => boolean {
    const { documentId } = this.getSnapshot()
    const servers = new Map(rows.map(row => [row.connectionId, { slot: this.slots.get(row.connectionId),
      environment: reviewed ? row.serverEnvironment : this.options.connections.getSnapshot().find(c => c.id === row.connectionId)?.environment,
      targetId: row.targetId }]))
    return () => {
      if (!documentId || this.disposed || documentId !== this.getSnapshot().documentId) return false
      for (const [id, { slot, environment, targetId }] of servers) {
        const current = this.options.connections.getSnapshot().find(c => c.id === id)
        if (!slot?.current() || this.slots.get(id) !== slot || current?.environment !== environment || targetId && current?.targetId !== targetId) return false
      }
      return true
    }
  }

  private async executeBulk(
    verb: AgentBulkVerb,
    rows?: readonly FleetJobRow[],
    onSettled?: (row: FleetJobRow, status: 'done' | 'uncertain' | 'failed' | 'skipped' | 'alreadyDisabled') => void,
    checkAlreadyDisabled?: (row: FleetJobRow) => Promise<boolean>
  ): Promise<void> {
    const snap = this.getSnapshot()
    const targetRows = rows ?? snap.selectedRows
    if (fleetBulkUnavailable(targetRows, !!snap.bulk?.running, verb)) return
    const plan = groupFleetSelection(targetRows)
    const orderedRows = plan.groups.flatMap(group => group.jobs)
    const owners = new Map(plan.groups.map(group => [group.connectionId, this.ownerOf(group.jobs)]))
    if ([...owners.values()].some(owns => !owns())) {
      for (const row of orderedRows) onSettled?.(row, 'skipped')
      if (!this.disposed && snap.documentId) this.selectionChanged()
      return
    }
    this.pending = undefined
    const lines: FleetBulkLine[] = orderedRows.map(row => ({
      rowKey: row.rowKey,
      connectionId: row.connectionId,
      serverLabel: row.serverLabel,
      jobId: row.jobId,
      name: row.name,
      state: 'waiting'
    }))

    const starts = verb === 'startJob' ? this.options.starts?.batch(orderedRows.map(row => ({
      connectionId: row.connectionId, id: row.jobId, name: row.name, lastRun: row.lastRun
    }))) ?? noStarts : undefined
    const batch: BulkOwner = {
      starts, cancelled: false,
      // Losing one server must not discard a reply from another or cancel its waiting jobs.
      current: () => this.batch === batch && !this.disposed && this.getSnapshot().documentId === snap.documentId
        && [...owners.values()].some(owns => owns()),
      invalidate: () => {
        if (this.batch !== batch) return
        this.batch = undefined
        starts?.cancel()
        const current = this.getSnapshot()
        if (current.documentId === snap.documentId) this.publish({ ...current, bulk: { verb, lines: endBulk(lines, verb), running: false, stopping: false } })
      }
    }
    this.batch = batch
    let published = -Infinity
    let trailing: ReturnType<typeof setTimeout> | undefined
    const publishRun = (running: boolean, force = true) => {
      if (!batch.current()) return
      const now = Date.now()
      if (!force && now - published < bulkPublishMs) {
        trailing ??= setTimeout(() => {
          trailing = undefined
          if (!this.disposed && this.getSnapshot().documentId && this.getSnapshot().bulk?.running) publishRun(true)
        }, bulkPublishMs - (now - published))
        return
      }
      if (trailing !== undefined) { clearTimeout(trailing); trailing = undefined }
      published = now
      const current = this.getSnapshot()
      this.publish({
        ...current,
        bulk: { verb, lines: [...lines], running, stopping: running && !!current.bulk?.stopping }
      })
    }

    publishRun(true)
    const touchedConnections = new Set<string>()
    try {
      for (let index = 0; index < orderedRows.length; index++) {
        if (!batch.current()) {
          for (let at = index; at < orderedRows.length; at++) onSettled?.(orderedRows[at]!, 'skipped')
          break
        }
        const row = orderedRows[index]!
        if (batch.cancelled) {
          for (let at = index; at < lines.length; at++) {
            if (lines[at]!.state === 'waiting') {
              lines[at] = { ...lines[at]!, state: 'skipped', message: jobActivityText.skipped }
              onSettled?.(orderedRows[at]!, 'skipped')
            }
          }
          break
        }
        const owns = owners.get(row.connectionId)!
        if (!owns()) {
          // Never sent to SQL Server: mark skipped (not lost-in-flight) so unsent jobs are never recorded as disabled.
          lines[index] = { ...lines[index]!, state: 'skipped', message: 'The connection changed.' }
          onSettled?.(row, 'skipped')
          continue
        }
        const alreadyDisabled = checkAlreadyDisabled && await checkAlreadyDisabled(row)
        if (!batch.current() || batch.cancelled || !owns()) {
          lines[index] = { ...lines[index]!, state: 'skipped', message: jobActivityText.skipped }
          onSettled?.(row, 'skipped')
          continue
        }
        if (alreadyDisabled) {
          lines[index] = { ...lines[index]!, state: 'done', message: 'Already disabled' }
          onSettled?.(row, 'alreadyDisabled')
          continue
        }
        lines[index] = { ...lines[index]!, state: 'running' }
        publishRun(true, false)
        if (!batch.current() || batch.cancelled || !owns()) {
          lines[index] = { ...lines[index]!, state: 'skipped', message: jobActivityText.skipped }
          onSettled?.(row, 'skipped')
          continue
        }
        touchedConnections.add(row.connectionId)
        if (verb === 'startJob') {
          const outcome = await starts!.send(index, this.newId())
          if (batch.current()) lines[index] = { ...lines[index]!, ...outcome }
          continue
        }
        let outcome: Pick<FleetBulkLine, 'state' | 'message'>
        let settledStatus: 'done' | 'uncertain' | 'failed' = 'failed'
        try {
          const result: ApiResult<ActionExecuteResult> = await this.options.api.executeObjectAction({
            action: verb,
            connectionId: row.connectionId,
            requestId: this.newId(),
            target: { kind: 'agentJob', name: row.name },
            agentIdentity: { jobId: row.jobId }
          })
          outcome = bulkLine(verb, result)
          if (outcome.state === 'done') {
            settledStatus = 'done'
          } else if (!result.ok && (result.code === 'CONNECTION_LOST' || result.code === 'BACKEND_LOST')) {
            settledStatus = 'uncertain'
          }
        } catch (failure) {
          outcome = bulkLine(verb, undefined, failure)
          settledStatus = 'failed'
        }
        // Closing the monitor must still let Suspend record confirmed disables that were in flight.
        if (!owns() && batch.current() && outcome.state !== 'done') {
          settledStatus = 'uncertain'
          outcome = { state: 'unconfirmed', message: 'The connection changed. Check the job state.' }
        }
        lines[index] = { ...lines[index]!, ...outcome }
        onSettled?.(row, settledStatus)
      }
    } finally {
      if (trailing !== undefined) { clearTimeout(trailing); trailing = undefined }
      starts?.cancel()
      if (batch.current()) {
        publishRun(false)
        for (const connectionId of touchedConnections) if (batch.current() && owners.get(connectionId)?.()) this.slots.get(connectionId)?.handle.refresh()
        if (this.batch === batch) this.batch = undefined
      } else batch.invalidate()
    }
  }

  /**
   * Triggers a live refresh on the server's slot before Maintenance Suspend and awaits the next fresh non-resorted
   * `agent.jobs.list` sample (bounded by `preSuspendRefreshTimeoutMs`, default 5 s) so jobs disabled elsewhere
   * between Fleet's 15 s–300 s polls are seen before planning/saving the snapshot.
   */
  private refreshSlotBeforeSuspend(connectionId: string): Promise<void> {
    const slot = this.slots.get(connectionId)
    const timeoutMs = this.options.preSuspendRefreshTimeoutMs ?? 5_000
    if (!slot || !this.isConnectionLive(connectionId)) return Promise.resolve()
    if (slot.staggerTimer !== undefined) {
      clearTimeout(slot.staggerTimer)
      slot.staggerTimer = undefined
      slot.handle.setUserPaused(false)
    }
    const isLiveHandle = slot.handle.getSnapshot().status === 'live'
    slot.handle.refresh()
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
      const tickSub = slot.handle.onTick(({ tick }) => {
        if (tick.samples.some(sample => sample.probe === agentJobsProbe && !sample.resorted)) finish()
      })
      const stateSub = slot.handle.subscribe(() => {
        const status = slot.handle.getSnapshot().status
        if (this.slots.get(connectionId) !== slot || status === 'ended' || status === 'lost' || status === 'paused' || status === 'dormant' || !this.isConnectionLive(connectionId) || this.disposed) finish()
      })
      const timer = setTimeout(finish, timeoutMs)
    })
  }

  /** Reads fresh job rows directly from a server slot's live table (falling back cleanly on transient release errors). */
  private async readFreshSlotJobMap(connectionId: string): Promise<{ readonly byId: Map<string, FleetJobRow>; readonly tableVersion?: string } | undefined> {
    const slot = this.slots.get(connectionId)
    if (!slot) return undefined
    const table = slot.handle.table(agentJobsProbe, 0)
    if (table) {
      const version = `${table.descriptor.generation}:${table.descriptor.resultId}:${table.revision ?? 0}`
      if (version !== slot.tableVersion) {
        try {
          const freshRows = await this.readTableRows(slot)
          if (freshRows) {
            slot.rows = freshRows.rows
            const stats = countRowStats(freshRows.rows)
            slot.runningCount = stats.runningCount
            slot.failedCount = stats.failedCount
            slot.disabledCount = stats.disabledCount
            slot.truncated = freshRows.truncated
            slot.tableVersion = version
            this.rowsRevision++
          }
        } catch (error) {
          if (!isTransientResultError(error)) onUnexpectedError(error)
        }
      }
    }
    if (slot.rows.length === 0) return undefined
    return {
      byId: new Map(slot.rows.map(row => [row.jobId.toLowerCase(), row])),
      tableVersion: slot.tableVersion
    }
  }

  /**
   * Maintenance Suspend from Fleet JAM when selected rows all belong to a single server.
   * Validates label, re-reads fresh enabled state, persists a pending snapshot BEFORE the first disable (refusing up front
   * with zero disables if unreadable, at 20-cap, or >512 KiB), then trims or removes the snapshot afterwards.
   */
  async suspendSingleServerSelection(label: string, rows?: readonly FleetJobRow[]): Promise<{
    readonly snapshot?: SuspendSnapshot
    readonly disabledCount: number
    readonly uncertainCount: number
    readonly alreadyDisabledCount: number
    readonly failedCount: number
    readonly skippedCount: number
    readonly error?: string
  }> {
    const snap = this.getSnapshot()
    const targetRows = rows ?? snap.selectedRows
    if (snap.bulk?.running) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'A bulk action is running in Fleet Job Activity Monitor.' }
    const plan = groupFleetSelection(targetRows)
    if (plan.groups.length !== 1) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'Select jobs from a single server to create a Maintenance Suspend snapshot.' }
    const group = plan.groups[0]!
    if (!this.isConnectionLive(group.connectionId)) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'Connect to the server first.' }

    const labelCheck = validateSuspendLabel(label)
    if (!labelCheck.ok) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: labelCheck.error }

    // Trigger a fresh live read before planning so jobs disabled elsewhere between Fleet's 15 s–300 s polls are
    // NOT recorded as originally enabled.
    await this.refreshSlotBeforeSuspend(group.connectionId)
    if (this.getSnapshot().bulk?.running) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'A bulk action is running in Fleet Job Activity Monitor.' }
    if (!this.isConnectionLive(group.connectionId)) return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: 0, failedCount: 0, skippedCount: 0, error: 'Connect to the server first.' }

    let fresh = await this.readFreshSlotJobMap(group.connectionId)
    const candidates: SuspendCandidateJob[] = group.jobs.map(row => {
      const liveRow = fresh?.byId.get(row.jobId.toLowerCase())
      return {
        id: row.jobId,
        name: liveRow?.name ?? row.name,
        enabled: (liveRow ?? row).enabled === 'Yes'
      }
    })
    const suspendPlan = planSuspendJobs(candidates)
    if (suspendPlan.originallyEnabled.length === 0) {
      return {
        disabledCount: 0,
        uncertainCount: 0,
        alreadyDisabledCount: suspendPlan.alreadyDisabled.length,
        failedCount: 0,
        skippedCount: 0,
        error: suspendPlan.alreadyDisabled.length > 0 ? 'All selected jobs are already disabled; no snapshot was created.' : 'Select one or more enabled jobs to suspend.'
      }
    }
    if (suspendPlan.originallyEnabled.length > agentLimits.startJobs) {
      return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: suspendPlan.alreadyDisabled.length, failedCount: 0, skippedCount: 0, error: `Select at most ${agentLimits.startJobs} jobs.` }
    }

    const connection = this.options.connections.getSnapshot().find(item => item.id === group.connectionId)
    const serverTargetId = durableServerTargetId(connection ?? { server: group.serverLabel })
    const serverLabel = connection?.displayName || connection?.server || group.serverLabel
    const snapshotId = this.newId()
    const createdAt = (this.options.now?.() ?? new Date()).toISOString()

    // Persist pending snapshot BEFORE sending the first disable.
    let pendingSnapshot: SuspendSnapshot
    try {
      pendingSnapshot = buildSuspendSnapshot({
        id: snapshotId,
        serverTargetId,
        serverLabel,
        createdAt,
        label: labelCheck.label,
        disabledJobs: suspendPlan.originallyEnabled,
        alreadyDisabledJobs: suspendPlan.alreadyDisabled
      })
    } catch (error) {
      return {
        disabledCount: 0,
        uncertainCount: 0,
        alreadyDisabledCount: suspendPlan.alreadyDisabled.length,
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
          alreadyDisabledCount: suspendPlan.alreadyDisabled.length,
          failedCount: 0,
          skippedCount: 0,
          error: preSaved.error
        }
      }
    }

    const enabledIds = new Set(suspendPlan.originallyEnabled.map(item => item.id))
    const enabledRows = group.jobs
      .filter(row => enabledIds.has(row.jobId.toLowerCase()))
      .map(row => {
        const liveRow = fresh?.byId.get(row.jobId.toLowerCase())
        return liveRow ? { ...row, name: liveRow.name, enabled: liveRow.enabled } : row
      })

    // Accumulate outcomes locally so closing the Fleet tab mid-run STILL finalizes the snapshot for jobs already disabled.
    const confirmedDisabled: { readonly id: string; readonly name: string }[] = []
    const uncertainDisabled: { readonly id: string; readonly name: string }[] = []
    const extraAlreadyDisabled: { readonly id: string; readonly name: string }[] = []
    let failedCount = 0
    let skippedCount = 0

    await this.executeBulk(
      'disable',
      enabledRows,
      (row, status) => {
        if (status === 'done') {
          confirmedDisabled.push({ id: row.jobId, name: row.name })
        } else if (status === 'uncertain') {
          uncertainDisabled.push({ id: row.jobId, name: row.name })
          failedCount++
        } else if (status === 'failed') {
          failedCount++
        } else if (status === 'alreadyDisabled') {
          extraAlreadyDisabled.push({ id: row.jobId, name: row.name })
        } else {
          skippedCount++
        }
      },
      async row => {
        const latest = await this.readFreshSlotJobMap(row.connectionId)
        if (latest) fresh = latest
        const liveRow = fresh?.byId.get(row.jobId.toLowerCase())
        return !!liveRow && liveRow.enabled !== 'Yes'
      }
    )

    const alreadyDisabledCount = suspendPlan.alreadyDisabled.length + extraAlreadyDisabled.length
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
      serverLabel,
      createdAt,
      label: labelCheck.label,
      disabledJobs: recordedDisabled,
      alreadyDisabledJobs: [...suspendPlan.alreadyDisabled, ...extraAlreadyDisabled]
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
    return { snapshot: finalSnapshot, disabledCount: confirmedDisabled.length, uncertainCount: uncertainDisabled.length, alreadyDisabledCount, failedCount, skippedCount }
  }

  stopBulk(): void {
    this.pending = undefined
    const snap = this.getSnapshot()
    if (snap.bulk?.running && !snap.bulk.stopping) {
      if (this.batch) { this.batch.cancelled = true; this.batch.starts?.cancel() }
      this.publish({ ...snap, bulk: { ...snap.bulk, stopping: true } })
    }
  }

  closeBulk(): void {
    const snap = this.getSnapshot()
    if (!snap.bulk) return
    if (snap.bulk.running) { this.stopBulk(); return }
    const { bulk: _bulk, ...rest } = snap
    this.publish(rest)
    if (snap.documentId) this.options.focus?.(snap.documentId)
  }

  // --- Subscription reconciliation -----------------------------------------------------------------------------------

  private disposeSlot(slot: ServerSlot): void {
    if (slot.staggerTimer !== undefined) {
      clearTimeout(slot.staggerTimer)
      slot.staggerTimer = undefined
    }
    slot.stopTick()
    slot.stopState()
    slot.handle.dispose()
  }

  private reconcile(): void {
    const snap = this.getSnapshot()
    const documentId = snap.documentId
    if (!documentId || this.disposed) return
    const allConnections = this.options.connections.getSnapshot()
    const partition = partitionFleetTargets(allConnections, {
      maxServers: snap.maxServers,
      preferredIds: snap.scopedIds,
      scopedToPreferred: !!snap.scopedIds?.length
    })

    const activeIds = new Set(partition.active.map(connection => connection.id))

    // Dispose handles for connections that disconnected, became ineligible, or left the active cap.
    let rowsChanged = false
    for (const [connectionId, slot] of [...this.slots]) {
      if (!activeIds.has(connectionId) || !slot.current()) {
        if (slot.rows.length > 0) rowsChanged = true
        this.disposeSlot(slot)
        this.slots.delete(connectionId)
      }
    }

    if (this.batch && !this.batch.current()) this.batch.invalidate()
    if (this.pending && !this.pending.current()) this.pending.invalidated = true

    // Open handles for newly admitted active servers in staggered waves of `staggerWaveSize` (3 servers = <= 6
    // statements) so initial opens and aligned ticks stay under `limits.live.statements = 8`.
    const pollMs = clampFleetPollIntervalMs(snap.pollIntervalMs)
    const serviceMs = fleetServicePollIntervalMs(pollMs)
    let newlyAdmitted = 0
    for (const connection of partition.active) {
      if (this.slots.has(connection.id)) continue
      const waveIndex = Math.floor(newlyAdmitted / fleetLimits.staggerWaveSize)
      newlyAdmitted++
      const staggerDelay = waveIndex > 0 && this.staggerWaveMs > 0 ? waveIndex * this.staggerWaveMs : 0
      const owner = documentOwner(documentId, this.options.documents, this.options.panes, this.options.groups)
      const handle = this.options.live.open({
        connectionId: connection.id,
        source: agentJobsSource,
        args: {},
        ...(staggerDelay > 0 ? { paused: true } : {}),
        probes: [
          { probe: agentJobsProbe, intervalMs: pollMs },
          { probe: agentServiceProbe, intervalMs: serviceMs }
        ]
      }, {
        ...owner,
        key: `${owner.key}:fleet:${connection.id}`,
        connectionId: () => this.isConnectionLive(connection.id) ? connection.id : undefined
      })

      const label = connection.displayName || connection.server
      const slot: ServerSlot = {
        current: agentBinding(this.options.connections, connection.id)!.current,
        connectionId: connection.id,
        handle,
        stopTick: () => {},
        stopState: () => {},
        rows: [],
        runningCount: 0,
        failedCount: 0,
        disabledCount: 0,
        metaKey: `${label}\u0000${connection.color ?? ''}\u0000${connection.environment ?? ''}`,
        truncated: false,
        readSeq: 0
      }

      if (staggerDelay > 0) {
        slot.staggerTimer = setTimeout(() => {
          slot.staggerTimer = undefined
          if (this.slots.get(connection.id) === slot && !this.disposed) {
            slot.handle.setUserPaused(false)
          }
        }, staggerDelay)
      }

      const tickSub = handle.onTick(({ tick }) => {
        if (this.slots.get(connection.id) !== slot || this.disposed) return
        let serviceChanged = false
        let listSampled = false
        let fresh = false
        for (const sample of tick.samples) {
          if (sample.probe === agentJobsProbe) { listSampled = true; fresh = freshStartEvidence(tick, sample) }
          if (sample.probe === agentServiceProbe && sample.status) {
            const val = (id: string) => {
              const entry = sample.status!.find(item => item.id === id)
              return typeof entry?.value === 'number' ? entry.value : undefined
            }
            const nextService: AgentServiceSample = {
              agentXps: val('agentXps'),
              serviceState: val('serviceState'),
              startupType: val('startupType'),
              clustered: val('clustered')
            }
            const prev = slot.service
            if (prev?.agentXps !== nextService.agentXps || prev?.serviceState !== nextService.serviceState || prev?.startupType !== nextService.startupType || prev?.clustered !== nextService.clustered) {
              slot.service = nextService
              serviceChanged = true
            }
            if (agentAvailability(nextService) === 'running' && handle.getSnapshot().probes[agentJobsProbe]?.error?.code === 'AGENT_DISABLED') {
              handle.refresh()
            }
          }
        }
        if (listSampled) void this.readSlotTable(slot, fresh)
        else if (serviceChanged) this.rebuild()
      })

      const stateSub = handle.subscribe(() => {
        if (this.slots.get(connection.id) !== slot || this.disposed) return
        this.rebuild()
      })

      ;(slot as { stopTick: () => void }).stopTick = () => tickSub.dispose()
      ;(slot as { stopState: () => void }).stopState = stateSub
      this.slots.set(connection.id, slot)
      // If a table is already available synchronously (e.g. cached/test handle), read it right away.
      if (handle.table(agentJobsProbe, 0)) void this.readSlotTable(slot)
    }

    if (rowsChanged) this.rowsRevision++
    this.rebuild(partition)
  }

  private async readTableRows(slot: ServerSlot): Promise<{ readonly rows: FleetJobRow[]; readonly truncated: boolean } | undefined> {
    const table = slot.handle.table(agentJobsProbe, 0)
    if (!table) return undefined
    const total = Math.min(table.descriptor.rowsAvailable, agentLimits.listRows)
    const connection = this.options.connections.getSnapshot().find(item => item.id === slot.connectionId)
    const serverLabel = connection?.displayName || connection?.server || slot.connectionId
    const serverColor = connection?.color
    const serverEnvironment = connection?.environment
    const targetId = connection?.targetId
    const rows: FleetJobRow[] = []
    for (let first = 0; first < total;) {
      const window = await table.handle.getWindow(first, total - first, { colStart: 0, colEnd: readColCount, display: false })
      if (this.slots.get(slot.connectionId) !== slot || this.disposed) return undefined
      if (window.count <= 0) break
      for (let r = 0; r < window.count; r++) {
        const cell = (col: string) => {
          const idx = r * readColCount + colIndex[col]!
          return (window.flags[idx]! & 1) !== 0 ? '' : window.text[idx] ?? ''
        }
        const jobId = cell('jobId').toLowerCase()
        if (!jobId) continue
        rows.push({
          rowKey: `${slot.connectionId}:${jobId}`,
          connectionId: slot.connectionId,
          ...(targetId ? { targetId } : {}),
          serverLabel,
          ...(serverColor ? { serverColor } : {}),
          ...(serverEnvironment ? { serverEnvironment } : {}),
          jobId,
          name: cell('name'),
          enabled: cell('enabled'),
          status: cell('status'),
          step: cell('step'),
          lastOutcome: cell('lastOutcome'),
          lastRun: cell('lastRun'),
          elapsed: cell('elapsed'),
          nextRun: cell('nextRun'),
          category: cell('category'),
          runnable: cell('runnable'),
          scheduled: cell('scheduled'),
          owner: cell('owner'),
          created: cell('created'),
          tone: cell('tone')
        })
      }
      first += window.count
    }
    return { rows, truncated: !!table.descriptor.truncated }
  }

  private async readSlotTable(slot: ServerSlot, fresh = false): Promise<void> {
    const table = slot.handle.table(agentJobsProbe, 0)
    if (!table) return
    const seq = ++slot.readSeq
    const completed = fresh && this.options.starts?.completions(slot.connectionId)
    const version = `${table.descriptor.generation}:${table.descriptor.resultId}:${table.revision ?? 0}`
    try {
      const result = await this.readTableRows(slot)
      if (!result || this.slots.get(slot.connectionId) !== slot || slot.readSeq !== seq || this.disposed) return
      if (completed) for (const row of result.rows) if (row.status) completed(row.jobId, row.lastRun ?? '', row.status !== 'Idle')
      const stats = countRowStats(result.rows)
      slot.rows = result.rows
      slot.runningCount = stats.runningCount
      slot.failedCount = stats.failedCount
      slot.disabledCount = stats.disabledCount
      slot.truncated = result.truncated
      slot.tableVersion = version
      const connection = this.options.connections.getSnapshot().find(item => item.id === slot.connectionId)
      const label = connection?.displayName || connection?.server || slot.connectionId
      slot.metaKey = `${label}\u0000${connection?.color ?? ''}\u0000${connection?.environment ?? ''}`
      this.rowsRevision++
      this.rebuild()
    } catch (error) {
      if (this.slots.get(slot.connectionId) === slot && slot.readSeq === seq && !this.disposed && !isTransientResultError(error)) {
        onUnexpectedError(error)
      }
    }
  }

  private rebuild(precomputed?: ReturnType<typeof partitionFleetTargets<LiveConnection>>): void {
    const snap = this.getSnapshot()
    if (!snap.documentId || this.disposed) return
    const partition = precomputed ?? partitionFleetTargets(this.options.connections.getSnapshot(), {
      maxServers: snap.maxServers,
      preferredIds: snap.scopedIds,
      scopedToPreferred: !!snap.scopedIds?.length
    })

    const servers: FleetServerState[] = []
    let activeOrderKey = ''
    let metadataChanged = false

    for (const connection of partition.active) {
      const slot = this.slots.get(connection.id)
      const label = connection.displayName || connection.server
      const metaKey = `${label}\u0000${connection.color ?? ''}\u0000${connection.environment ?? ''}`
      activeOrderKey += connection.id + '\u0000'
      if (slot && slot.metaKey !== metaKey) {
        slot.metaKey = metaKey
        if (slot.rows.length > 0) {
          slot.rows = slot.rows.map(row => ({
            ...row,
            serverLabel: label,
            ...(connection.color ? { serverColor: connection.color } : { serverColor: undefined }),
            ...(connection.environment ? { serverEnvironment: connection.environment } : { serverEnvironment: undefined })
          }))
          metadataChanged = true
        }
      }

      const liveSnap = slot?.handle.getSnapshot()
      const listProbe = liveSnap?.probes[agentJobsProbe]
      const availability: AgentAvailability = agentAvailability(slot?.service)
      const listError = listProbe?.error && !listProbe.error.tables ? listProbe.error : undefined
      const endCode = liveSnap?.ended?.code ?? liveSnap?.error?.code ?? listError?.code
      const endMessage = liveSnap?.ended?.message ?? liveSnap?.error?.message ?? listError?.message
      let status: FleetServerStatus = 'connecting'
      if (endCode === 'PERMISSION_DENIED') status = 'denied'
      else if (listProbe?.state === 'unavailable') status = 'unavailable'
      else if (liveSnap?.status === 'paused' || liveSnap?.status === 'dormant') status = 'paused'
      else if (liveSnap?.status === 'ended' || (listError && listError.code !== 'AGENT_DISABLED' && (listProbe?.state === 'failing' || listProbe?.state === 'stale'))) status = 'error'
      else if (liveSnap?.status === 'live') status = 'live'

      servers.push({
        connectionId: connection.id,
        ...(connection.targetId ? { targetId: connection.targetId } : {}),
        server: connection.server,
        label,
        ...(connection.color ? { color: connection.color } : {}),
        ...(connection.environment ? { environment: connection.environment } : {}),
        linux: !!connection.linux,
        status,
        availability,
        jobCount: slot?.rows.length ?? 0,
        runningCount: slot?.runningCount ?? 0,
        failedCount: slot?.failedCount ?? 0,
        disabledCount: slot?.disabledCount ?? 0,
        truncated: !!slot?.truncated,
        ...(listProbe?.lastSampleAt !== undefined ? { lastSampleAt: listProbe.lastSampleAt } : {}),
        ...(endMessage ? { error: endMessage } : {}),
        ...(endCode ? { errorCode: endCode } : {})
      })
    }

    if (metadataChanged) this.rowsRevision++

    const activeIdSet = new Set(servers.map(server => server.connectionId))
    const prunedServerFilter = snap.filter.serverIds.filter(id => activeIdSet.has(id))
    const filterPruned = prunedServerFilter.length !== snap.filter.serverIds.length
    const filter: FleetFilterState = filterPruned ? { ...snap.filter, serverIds: prunedServerFilter } : snap.filter
    const filterChanged = filterPruned || this.publishedFilter !== filter

    const rowsDirty = this.rowsRevision !== this.publishedRowsRevision || activeOrderKey !== this.publishedActiveOrderKey
    let allRows: readonly FleetJobRow[] = snap.rows
    let filteredRows: readonly FleetJobRow[] = snap.filteredRows
    let selectedRows = snap.selectedRows
    let selectedRowKeys = snap.selectedRowKeys

    if (rowsDirty || filterChanged) {
      if (rowsDirty) {
        const merged: FleetJobRow[] = []
        for (const connection of partition.active) {
          const slotRows = this.slots.get(connection.id)?.rows
          if (slotRows?.length) {
            for (let i = 0; i < slotRows.length; i++) merged.push(slotRows[i]!)
          }
        }
        allRows = merged
        this.publishedRowsRevision = this.rowsRevision
        this.publishedActiveOrderKey = activeOrderKey
      }
      filteredRows = filterFleetRows(allRows, filter)
      if (snap.selectedRowKeys.length > 0) {
        const wanted = new Set(snap.selectedRowKeys)
        const byKey = new Map<string, FleetJobRow>()
        for (let i = 0; i < filteredRows.length && byKey.size < wanted.size; i++) {
          const row = filteredRows[i]!
          if (wanted.has(row.rowKey)) byKey.set(row.rowKey, row)
        }
        selectedRows = snap.selectedRowKeys.map(key => byKey.get(key)).filter((row): row is FleetJobRow => !!row)
        selectedRowKeys = selectedRows.map(row => row.rowKey)
      }
    }

    const kpis = computeFleetKpisFromServers(servers)
    const overflowServers: FleetOverflowServer[] = partition.overflow.map(connection => ({
      connectionId: connection.id,
      label: connection.displayName || connection.server,
      ...(connection.color ? { color: connection.color } : {}),
      ...(connection.environment ? { environment: connection.environment } : {})
    }))
    const excludedCount = partition.excluded.filter(item => item.reason !== 'disconnected').length

    // Skip publishing when neither rows, servers, overflow, KPIs, nor filters actually changed.
    if (
      !rowsDirty
      && !filterChanged
      && excludedCount === snap.excludedCount
      && sameKpis(kpis, snap.kpis)
      && sameServerList(servers, snap.servers)
      && sameOverflowList(overflowServers, snap.overflowServers)
    ) {
      return
    }

    this.publishedFilter = filter
    this.publish({
      ...snap,
      servers,
      overflowServers,
      excludedCount,
      rows: allRows,
      filteredRows,
      kpis,
      filter,
      selectedRowKeys,
      selectedRows
    })
  }

  private applyFilter(filter: FleetFilterState): void {
    const snap = this.getSnapshot()
    const filteredRows = filterFleetRows(snap.rows, filter)
    let selectedRows = snap.selectedRows
    let selectedRowKeys = snap.selectedRowKeys
    if (snap.selectedRowKeys.length > 0) {
      const wanted = new Set(snap.selectedRowKeys)
      const byKey = new Map<string, FleetJobRow>()
      for (let i = 0; i < filteredRows.length && byKey.size < wanted.size; i++) {
        const row = filteredRows[i]!
        if (wanted.has(row.rowKey)) byKey.set(row.rowKey, row)
      }
      selectedRows = snap.selectedRowKeys.map(key => byKey.get(key)).filter((row): row is FleetJobRow => !!row)
      selectedRowKeys = selectedRows.map(row => row.rowKey)
    }
    this.publishedFilter = filter
    this.publish({ ...snap, filter, filteredRows, selectedRowKeys, selectedRows })
  }

  private isConnectionLive(connectionId: string): boolean {
    return this.options.connections.getSnapshot().some(connection =>
      connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected')
    )
  }

  // --- CustomDocumentProvider ----------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(): boolean { return false }

  closed(id: string): void {
    if (this.getSnapshot().documentId !== id) return
    this.pending = undefined
    this.review = undefined
    this.batch?.starts?.cancel()
    this.batch = undefined
    for (const slot of this.slots.values()) this.disposeSlot(slot)
    this.slots.clear()
    this.gridStates.delete(id)
    this.rowsRevision++
    this.publishedRowsRevision = -1
    this.publishedActiveOrderKey = ''
    this.publishedFilter = undefined
    const current = this.getSnapshot()
    this.publish({
      maxServers: current.maxServers,
      pollIntervalMs: current.pollIntervalMs,
      servers: [],
      overflowServers: [],
      excludedCount: 0,
      rows: [],
      filteredRows: [],
      kpis: { running: 0, failed: 0, disabled: 0, serversActive: 0, serversWithIssues: 0 },
      filter: { view: 'all', serverIds: [], outcome: '', text: '' },
      selectedRowKeys: [],
      selectedRows: []
    })
  }

  dispose(): void {
    if (this.disposed) return
    const id = this.getSnapshot().documentId
    if (id) this.closed(id)
    this.disposed = true
    this.registration.dispose()
    this.stopConnections()
    this.stopSettings?.()
    this.clearListeners()
  }
}
