// Multi-Server / Fleet SQL Server Agent Job Activity Monitor service (QOL-19, docs/sql-server-agent.md).
// Opens bounded `LiveService` `agent.jobs` subscriptions (default cap 16, configurable up to 24, poll >= 15 s)
// exclusively for connected servers passing `agentPlatform()`, merges their job rows into one unified model for
// `GridView`, and dispatches per-server bulk verbs via `ActionService` (`actions.execute`).
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult } from '../../../shared/actions/schema'
import { agentLimits } from '../../../shared/agent/catalog'
import {
  clampFleetMaxServers, clampFleetPollIntervalMs, computeFleetKpis, filterFleetRows, fleetBulkUnavailable,
  fleetJobActivityTitle, fleetServicePollIntervalMs, groupFleetSelection, isFleetRowDisabled,
  isFleetRowFailed, isFleetRowRunning, partitionFleetTargets,
  type FleetBulkPlan, type FleetFilterState, type FleetJobRow, type FleetKpis, type FleetOutcomeFilter,
  type FleetServerState, type FleetServerStatus
} from '../../../shared/agent/fleet'
import {
  agentAvailability, agentJobsProbe, agentJobsSource, agentServiceProbe,
  type AgentAvailability, type AgentBulkVerb, type AgentJobView, type AgentServiceSample
} from '../../../shared/agent/jobs'
import {
  buildSuspendSnapshot, durableServerTargetId, planSuspendJobs,
  type SuspendCandidateJob, type SuspendSnapshot
} from '../../../shared/agent/suspend-snapshot'
import { liveProbes } from '../../../shared/live/catalog'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { documentOwner, isTransientResultError, type LiveHandle, type LiveService } from '../live/LiveService'
import type { GridViewState } from '../results/ResultsService'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { bulkLine, jobActivityText, type BulkLineState, type SelectedJob } from './JobActivityService'
import type { SuspendSnapshotService } from './SuspendSnapshotService'

const listColumns = liveProbes[agentJobsProbe].tables![0]!.columns
const colIndex = Object.fromEntries(listColumns.map((column, index) => [column.id, index])) as Record<string, number>
const readColCount = listColumns.length

const bulkPublishMs = 50
const storageCapKey = 'varia.agent.fleet.maxServers'
const storagePollKey = 'varia.agent.fleet.pollIntervalMs'

export interface FleetBulkLine {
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
  /** Optional explicit server scope when opened from Object Explorer multi-select; cleared by "Include all". */
  readonly scopedIds?: readonly string[]
}

export interface FleetJobActivityServiceOptions {
  readonly api: Pick<VariaApi, 'executeObjectAction'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly suspendSnapshots?: SuspendSnapshotService
  readonly started?: (connectionId: string, job: SelectedJob, sentAt: number) => void
  readonly focus?: (id: string) => void
  readonly now?: () => Date
  readonly newId?: () => string
}

interface ServerSlot {
  readonly connectionId: string
  readonly handle: LiveHandle
  readonly stopTick: () => void
  readonly stopState: () => void
  rows: FleetJobRow[]
  service?: AgentServiceSample
  truncated: boolean
  readSeq: number
}

function readStoredNumber(key: string): number | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const num = Number(raw)
    return Number.isFinite(num) ? num : undefined
  } catch {
    return undefined
  }
}

function writeStoredNumber(key: string, value: number): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(value))
  } catch { /* ignore storage errors */ }
}

export class FleetJobActivityService extends SnapshotStore<FleetJobActivityState> implements Disposable, CustomDocumentProvider {
  readonly kind = 'agentFleetJobActivity' as const
  readonly saves = false
  readonly inSaveAll = false

  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly stopConnections: () => void
  private readonly slots = new Map<string, ServerSlot>()
  private readonly gridStates = new Map<string, GridViewState>()
  private disposed = false

  constructor(private readonly options: FleetJobActivityServiceOptions) {
    const initialMax = clampFleetMaxServers(readStoredNumber(storageCapKey))
    const initialPoll = clampFleetPollIntervalMs(readStoredNumber(storagePollKey))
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
    this.registration = options.documents.registerProvider(this)
    this.stopConnections = options.connections.subscribe(() => {
      try {
        if (this.getSnapshot().documentId) this.reconcile()
      } catch (failure) { onUnexpectedError(failure) }
    })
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
    const scopedIds = options?.connectionIds?.length ? [...new Set(options.connectionIds)] : undefined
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

  setMaxServers(cap: number): void {
    const next = clampFleetMaxServers(cap)
    if (next === this.getSnapshot().maxServers) return
    writeStoredNumber(storageCapKey, next)
    this.publish({ ...this.getSnapshot(), maxServers: next })
    if (this.getSnapshot().documentId) this.reconcile()
  }

  setPollIntervalMs(intervalMs: number): void {
    const next = clampFleetPollIntervalMs(intervalMs)
    if (next === this.getSnapshot().pollIntervalMs) return
    writeStoredNumber(storagePollKey, next)
    const serviceInterval = fleetServicePollIntervalMs(next)
    for (const slot of this.slots.values()) {
      slot.handle.setProbe(agentJobsProbe, { intervalMs: next })
      slot.handle.setProbe(agentServiceProbe, { intervalMs: serviceInterval })
    }
    this.publish({ ...this.getSnapshot(), pollIntervalMs: next })
  }

  refreshAll(): void {
    for (const slot of this.slots.values()) slot.handle.refresh()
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

  /**
   * Executes a bulk Start / Stop / Enable / Disable across selected Fleet rows, grouped per server (`connectionId`),
   * via `ActionService` (`actions.execute`). Caller handles Production confirmation before invoking.
   */
  async runBulk(verb: AgentBulkVerb, rows?: readonly FleetJobRow[]): Promise<void> {
    await this.executeBulk(verb, rows)
  }

  private async executeBulk(
    verb: AgentBulkVerb,
    rows?: readonly FleetJobRow[],
    onSettled?: (row: FleetJobRow, status: 'done' | 'uncertain' | 'failed' | 'skipped') => void
  ): Promise<void> {
    const snap = this.getSnapshot()
    const targetRows = rows ?? snap.selectedRows
    if (fleetBulkUnavailable(targetRows, !!snap.bulk?.running, verb)) return
    const plan = groupFleetSelection(targetRows)
    const orderedRows = plan.groups.flatMap(group => group.jobs)
    const lines: FleetBulkLine[] = orderedRows.map(row => ({
      rowKey: row.rowKey,
      connectionId: row.connectionId,
      serverLabel: row.serverLabel,
      jobId: row.jobId,
      name: row.name,
      state: 'waiting'
    }))

    let published = -Infinity
    let trailing: ReturnType<typeof setTimeout> | undefined
    const publishRun = (running: boolean, force = true) => {
      if (this.disposed || !this.getSnapshot().documentId) return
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
    for (let index = 0; index < orderedRows.length; index++) {
      if (this.disposed || !this.getSnapshot().documentId) {
        for (let at = index; at < orderedRows.length; at++) onSettled?.(orderedRows[at]!, 'skipped')
        break
      }
      const row = orderedRows[index]!
      if (this.getSnapshot().bulk?.stopping) {
        for (let at = index; at < lines.length; at++) {
          if (lines[at]!.state === 'waiting') {
            lines[at] = { ...lines[at]!, state: 'skipped', message: jobActivityText.skipped }
            onSettled?.(orderedRows[at]!, 'skipped')
          }
        }
        break
      }
      if (!this.isConnectionLive(row.connectionId)) {
        // Never sent to SQL Server: mark skipped (not lost-in-flight) so unsent jobs are never recorded as disabled.
        lines[index] = { ...lines[index]!, state: 'skipped', message: 'Not sent: connection closed.' }
        onSettled?.(row, 'skipped')
        continue
      }
      lines[index] = { ...lines[index]!, state: 'running' }
      publishRun(true, false)
      touchedConnections.add(row.connectionId)
      const sentAt = performance.now()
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
          if (verb === 'startJob') {
            this.options.started?.(row.connectionId, { id: row.jobId, name: row.name, enabled: row.enabled === 'Yes', status: row.status, lastRun: row.lastRun, owner: row.owner, category: row.category }, sentAt)
          }
        } else if (!result.ok && (result.code === 'CONNECTION_LOST' || result.code === 'BACKEND_LOST')) {
          settledStatus = 'uncertain'
        }
      } catch (failure) {
        outcome = bulkLine(verb, undefined, failure)
        settledStatus = 'failed'
      }
      lines[index] = { ...lines[index]!, ...outcome }
      onSettled?.(row, settledStatus)
    }

    if (trailing !== undefined) { clearTimeout(trailing); trailing = undefined }
    if (this.disposed || !this.getSnapshot().documentId) return
    publishRun(false)
    for (const connectionId of touchedConnections) this.slots.get(connectionId)?.handle.refresh()
  }

  /** Maintenance Suspend from Fleet JAM when selected rows all belong to a single server. */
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
    const candidates: SuspendCandidateJob[] = group.jobs.map(row => ({ id: row.jobId, name: row.name, enabled: row.enabled === 'Yes' }))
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
    const enabledRows = group.jobs.filter(row => suspendPlan.originallyEnabled.some(item => item.id === row.jobId.toLowerCase()))

    // Accumulate outcomes locally so closing the Fleet tab mid-run STILL persists a snapshot for jobs already disabled.
    const confirmedDisabled: { readonly id: string; readonly name: string }[] = []
    const uncertainDisabled: { readonly id: string; readonly name: string }[] = []
    let failedCount = 0
    let skippedCount = 0
    await this.executeBulk('disable', enabledRows, (row, status) => {
      if (status === 'done') {
        confirmedDisabled.push({ id: row.jobId, name: row.name })
      } else if (status === 'uncertain') {
        uncertainDisabled.push({ id: row.jobId, name: row.name })
        failedCount++
      } else if (status === 'failed') {
        failedCount++
      } else {
        skippedCount++
      }
    })

    const recordedDisabled = [...confirmedDisabled, ...uncertainDisabled]
    if (recordedDisabled.length === 0) {
      return { disabledCount: 0, uncertainCount: 0, alreadyDisabledCount: suspendPlan.alreadyDisabled.length, failedCount, skippedCount, error: 'No jobs were disabled, so no snapshot was saved.' }
    }
    const snapshot = buildSuspendSnapshot({
      id: this.newId(),
      serverTargetId,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
      label,
      disabledJobs: recordedDisabled,
      alreadyDisabledJobs: suspendPlan.alreadyDisabled
    })
    const saved = this.options.suspendSnapshots ? await this.options.suspendSnapshots.save(snapshot) : { ok: true as const, pruned: 0 }
    if (!saved.ok) return { snapshot, disabledCount: confirmedDisabled.length, uncertainCount: uncertainDisabled.length, alreadyDisabledCount: suspendPlan.alreadyDisabled.length, failedCount, skippedCount, error: saved.error }
    return { snapshot, disabledCount: confirmedDisabled.length, uncertainCount: uncertainDisabled.length, alreadyDisabledCount: suspendPlan.alreadyDisabled.length, failedCount, skippedCount }
  }

  stopBulk(): void {
    const snap = this.getSnapshot()
    if (snap.bulk?.running && !snap.bulk.stopping) {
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
    for (const [connectionId, slot] of [...this.slots]) {
      if (!activeIds.has(connectionId)) {
        slot.stopTick()
        slot.stopState()
        slot.handle.dispose()
        this.slots.delete(connectionId)
      }
    }

    // Open handles for newly admitted active servers.
    const pollMs = clampFleetPollIntervalMs(snap.pollIntervalMs)
    const serviceMs = fleetServicePollIntervalMs(pollMs)
    for (const connection of partition.active) {
      if (this.slots.has(connection.id)) continue
      const owner = documentOwner(documentId, this.options.documents, this.options.panes, this.options.groups)
      const handle = this.options.live.open({
        connectionId: connection.id,
        source: agentJobsSource,
        args: {},
        probes: [
          { probe: agentJobsProbe, intervalMs: pollMs },
          { probe: agentServiceProbe, intervalMs: serviceMs }
        ]
      }, {
        ...owner,
        key: `${owner.key}:fleet:${connection.id}`,
        connectionId: () => this.isConnectionLive(connection.id) ? connection.id : undefined
      })

      const slot: ServerSlot = {
        connectionId: connection.id,
        handle,
        stopTick: () => {},
        stopState: () => {},
        rows: [],
        truncated: false,
        readSeq: 0
      }

      const tickSub = handle.onTick(({ tick }) => {
        if (this.slots.get(connection.id) !== slot || this.disposed) return
        let serviceChanged = false
        let listSampled = false
        for (const sample of tick.samples) {
          if (sample.probe === agentJobsProbe) listSampled = true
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
            slot.service = nextService
            serviceChanged = true
            if (agentAvailability(nextService) === 'running' && handle.getSnapshot().probes[agentJobsProbe]?.error?.code === 'AGENT_DISABLED') {
              handle.refresh()
            }
          }
        }
        if (listSampled) void this.readSlotTable(slot)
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

    this.rebuild(partition)
  }

  private async readSlotTable(slot: ServerSlot): Promise<void> {
    const table = slot.handle.table(agentJobsProbe, 0)
    if (!table) return
    const seq = ++slot.readSeq
    const total = Math.min(table.descriptor.rowsAvailable, agentLimits.listRows)
    const connection = this.options.connections.getSnapshot().find(item => item.id === slot.connectionId)
    const serverLabel = connection?.displayName || connection?.server || slot.connectionId
    const serverColor = connection?.color
    const serverEnvironment = connection?.environment
    const targetId = connection?.targetId

    try {
      const rows: FleetJobRow[] = []
      for (let first = 0; first < total;) {
        const window = await table.handle.getWindow(first, total - first, { colStart: 0, colEnd: readColCount, display: false })
        if (this.slots.get(slot.connectionId) !== slot || slot.readSeq !== seq || this.disposed) return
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
      if (this.slots.get(slot.connectionId) !== slot || slot.readSeq !== seq || this.disposed) return
      slot.rows = rows
      slot.truncated = !!table.descriptor.truncated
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
    const allRows: FleetJobRow[] = []

    for (const connection of partition.active) {
      const slot = this.slots.get(connection.id)
      const label = connection.displayName || connection.server
      const liveSnap = slot?.handle.getSnapshot()
      const listProbe = liveSnap?.probes[agentJobsProbe]
      const availability: AgentAvailability = agentAvailability(slot?.service)
      const rows = (slot?.rows ?? []).map(row =>
        row.serverLabel === label && row.serverColor === connection.color && row.serverEnvironment === connection.environment
          ? row
          : { ...row, serverLabel: label, ...(connection.color ? { serverColor: connection.color } : { serverColor: undefined }), ...(connection.environment ? { serverEnvironment: connection.environment } : { serverEnvironment: undefined }) }
      )
      if (slot) slot.rows = rows
      allRows.push(...rows)

      let runningCount = 0
      let failedCount = 0
      let disabledCount = 0
      for (const row of rows) {
        if (isFleetRowRunning(row)) runningCount++
        if (isFleetRowFailed(row)) failedCount++
        if (isFleetRowDisabled(row)) disabledCount++
      }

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
        jobCount: rows.length,
        runningCount,
        failedCount,
        disabledCount,
        truncated: !!slot?.truncated,
        ...(listProbe?.lastSampleAt !== undefined ? { lastSampleAt: listProbe.lastSampleAt } : {}),
        ...(endMessage ? { error: endMessage } : {}),
        ...(endCode ? { errorCode: endCode } : {})
      })
    }

    const activeIdSet = new Set(servers.map(server => server.connectionId))
    const prunedServerFilter = snap.filter.serverIds.filter(id => activeIdSet.has(id))
    const filter: FleetFilterState = prunedServerFilter.length === snap.filter.serverIds.length ? snap.filter : { ...snap.filter, serverIds: prunedServerFilter }
    const filteredRows = filterFleetRows(allRows, filter)
    const kpis = computeFleetKpis(allRows, servers)
    const byKey = new Map(filteredRows.map(row => [row.rowKey, row]))
    const selectedRows = snap.selectedRowKeys.map(key => byKey.get(key)).filter((row): row is FleetJobRow => !!row)
    const selectedRowKeys = selectedRows.map(row => row.rowKey)

    const overflowServers: FleetOverflowServer[] = partition.overflow.map(connection => ({
      connectionId: connection.id,
      label: connection.displayName || connection.server,
      ...(connection.color ? { color: connection.color } : {}),
      ...(connection.environment ? { environment: connection.environment } : {})
    }))

    const excludedCount = partition.excluded.filter(item => item.reason !== 'disconnected').length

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
    const byKey = new Map(filteredRows.map(row => [row.rowKey, row]))
    const selectedRows = snap.selectedRowKeys.map(key => byKey.get(key)).filter((row): row is FleetJobRow => !!row)
    const selectedRowKeys = selectedRows.map(row => row.rowKey)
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
    for (const slot of this.slots.values()) {
      slot.stopTick()
      slot.stopState()
      slot.handle.dispose()
    }
    this.slots.clear()
    this.gridStates.delete(id)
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
    this.clearListeners()
  }
}
