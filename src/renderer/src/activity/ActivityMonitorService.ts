import { pageTitle } from '../../../shared/page-title'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
// The Activity Monitor documents (docs/activity-monitor.md): one per connection, each a renderer-only tab whose content
// is one live subscription to the `activity` source. The service keeps each monitor's choices (interval, chart window,
// panes, expanded charts, Pause) outside React, so a tab switch remounts the view without losing them, and keeps the
// subscription in step with them: a probe runs only while a pane that reads it is shown, and the live layer pauses the
// whole view while its tab is hidden.
import {
  activityLiveProbes, activityPanes, chartWindowsMinutes, defaultChartWindowMinutes, defaultPanes, paneProbes, probeIntervalMs, tileSpecs,
  activityIntervalsSeconds, activityIntervalDefaults, activityLimits, fileLatencyDefaults, fileViews, probeSpecs, queryToggles, sessionToggles, viewChips, waitToggles, type ActivityPane, type ActivityProbe, type ActivityTable,
  type ChartWindowMinutes, type FileView, type ViewChip
} from '../../../shared/activity/catalog'
import type { ActivityBufferPoolSnapshotResult, ActivityColumnFilter, ActivityDetailsResult, SessionPlanMode } from '../../../shared/activity/schema'
import { planLimits } from '../../../shared/plans'
import type { VariaApi } from '../../../shared/contracts'
import type { LiveRowActions } from '../menus/targets'
import { jobUnavailable, killOffer, killReport, planTabTitle, sameSession, type KillReport, type SessionRef } from './session-actions'
import type { LiveFacet, LiveArgs } from '../../../shared/live/schema'

/** The activity source's args as the live layer sends them (src/shared/activity/schema.ts's ActivityLiveArgs, mutable). */
type ActivityArgs = Extract<LiveArgs, { focusSession?: number }>
type ActivityFilterArgs = NonNullable<ActivityArgs['filters']>[number]
import type { LiveGridState } from '../live/LiveGrid'
import type { LiveProbeId } from '../../../shared/live/catalog'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { ActivityContextState } from '../core/contextkeys'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { AppliedTick, LiveHandle, LiveOwner, LiveSpec } from '../live/LiveService'
import type { ConnectionService } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { TileTone } from '../../../shared/theme/tones'
import { crossings, type TileReading } from './tiles'
import { isBigQueryConnection } from '../services/connection-availability'

/** A monitor's two pane slots: the first, and the one split view adds. */
export type PaneSlot = 'primary' | 'secondary'
export interface MonitorState {
  readonly id: string
  /** The server it was opened on: a reconnect moves it only to a connection to that server. */
  readonly server: string
  readonly intervalSeconds: number
  /** Query statistics' own interval (activityMonitor.queriesIntervalSeconds): the plan cache costs more to read. */
  readonly queriesIntervalSeconds: number
  readonly windowMinutes: ChartWindowMinutes
  /** Pause: no SQL until Resume (SSMS's meaning); the charts keep their history and show a gap. */
  readonly paused: boolean
  readonly split: boolean
  readonly primary: ActivityPane
  readonly secondary: ActivityPane
  /** The first pane's share of the panes area in split view. */
  readonly splitRatio: number
  /** Tiles whose chart is expanded (tileSpecs indexes), in the order they were expanded; any number of them. */
  readonly expanded: readonly number[]
  /** Bumps when the monitor subscribes again (Retry), so the view takes the new handle. */
  readonly generation: number
  /** Sessions' view, Show chips, filter box and column value filters, sent as the source's args (the backend filters). */
  readonly processes: ProcessesFilter
  /** Resource Waits: by category or by type, and Hide benign waits (both tables), sent as the source's args. */
  readonly waits: WaitsFilter
  /** Recent Expensive Queries: whether Varia's own queries show, sent as the source's args. */
  readonly queries: QueriesFilter
  /** Data File I/O: its view, and the latency thresholds (the activityMonitor.fileLatency* settings) that tone rows. */
  readonly files: FilesFilter
  /** TempDB & Memory pane sub-view: live TempDB files, live TempDB sessions, live top 30 memory clerks, or manual one-shot buffer pool snapshot. */
  readonly tempdbMemory: TempDbMemoryView
  /** Manual one-shot buffer pool snapshot state (sys.dm_os_buffer_descriptors — NEVER polled on a live timer). */
  readonly bufferPool: BufferPoolPanel
  /** The buffer pool snapshot's confirm is open; the panel under it stays as it was. */
  readonly bufferPoolAsk?: true
  /** A Plan Peek RPC currently in flight (View Live Plan / View Cached Plan). */
  readonly planBusy?: { readonly sessionId: number; readonly mode: SessionPlanMode }
  /** The Details flyout, while it is open (nonmodal: the monitor goes on sampling beside it). */
  readonly details?: DetailsPanel
  /** Kill Process's confirm, while it asks or runs. */
  readonly kill?: KillPanel
  /** A Stop Job (AG-16) on its way, by job id: a second Stop of the same job waits for it. */
  readonly stopping?: readonly string[]
}
/** The Details flyout's session and what its last read answered. */
export interface DetailsPanel {
  readonly session: SessionRef
  /** loading: a read (the first, Refresh or Load locks) runs; ready: `result` came back (its state may say the session
   *  left); failed: the request itself failed (`error`). */
  readonly status: 'loading' | 'ready' | 'failed'
  readonly result?: ActivityDetailsResult
  readonly error?: string
  /** Load locks: the costly read the user asks for. */
  readonly locks: 'none' | 'loading' | 'loaded'
  /** Bumps on each read, so an older answer never replaces a newer one. */
  readonly read: number
}
export interface KillPanel {
  readonly session: SessionRef
  readonly phase: 'confirm' | 'running'
}
export interface WaitsFilter {
  readonly table: 'waitCategories' | 'waitTypes'
  readonly hideBenign: boolean
}
export interface FilesFilter {
  readonly view: FileView
  readonly warningMs: number
  readonly errorMs: number
}
export type TempDbMemoryView = 'tempdbSpace' | 'tempdbSessions' | 'memoryClerks' | 'bufferPool'
export interface BufferPoolPanel {
  readonly status: 'idle' | 'loading' | 'ready' | 'failed'
  readonly result?: ActivityBufferPoolSnapshotResult
  readonly error?: string
  readonly generation: number
}
export const defaultTempDbMemoryView: TempDbMemoryView = 'tempdbSpace'
export const defaultBufferPoolPanel: BufferPoolPanel = { status: 'idle', generation: 0 }
export const defaultWaitsFilter: WaitsFilter = { table: 'waitCategories', hideBenign: waitToggles.hideBenign.default }
export interface QueriesFilter { readonly showVaria: boolean }
export const defaultQueriesFilter: QueriesFilter = { showVaria: queryToggles.showVaria.default }
export const defaultFilesFilter: FilesFilter = { view: 'all', warningMs: fileLatencyDefaults.warning, errorMs: fileLatencyDefaults.error }
export interface ProcessesFilter {
  readonly view: ViewChip
  readonly showSystem: boolean
  readonly showVaria: boolean
  readonly text: string
  /** One per facet column, each with at least one choice. */
  readonly columnFilters: readonly ActivityColumnFilter[]
}
export const defaultProcessesFilter: ProcessesFilter = { view: 'all', showSystem: sessionToggles.showSystem.default, showVaria: sessionToggles.showVaria.default, text: '', columnFilters: [] }

/** What the samples told a monitor beyond its rows: each table's facets (column → values with counts, merged as they
 *  change) and the sessions probe's status values (serverState, canKill), until it subscribes again. */
export interface MonitorFacts {
  readonly facets: { readonly [T in ActivityTable]?: Readonly<Record<string, LiveFacet>> }
  readonly status: Readonly<Record<string, number | string>>
}
export interface ActivityFactsSnapshot { readonly byMonitor: Readonly<Record<string, MonitorFacts>> }
const noFacts: MonitorFacts = { facets: {}, status: {} }

/** A Sessions filter as the backend's `ActivityFilter` (src/shared/activity/schema.ts), bounded as the schema bounds it. */
export function processesActivityFilter(filter: ProcessesFilter): ActivityFilterArgs {
  const text = filter.text.trim().slice(0, activityLimits.filterText)
  const columnFilters = filter.columnFilters.filter(column => column.values?.length || column.blanks || column.nonBlanks).slice(0, activityLimits.columnFilters)
    .map(column => ({
      column: column.column,
      ...column.values?.length ? { values: column.values.slice(0, activityLimits.columnFilterValues).map(value => value.slice(0, activityLimits.columnFilterChars)) } : {},
      ...column.blanks ? { blanks: true } : {}, ...column.nonBlanks ? { nonBlanks: true } : {},
      // An excluding filter names the values it leaves out; without them it would exclude nothing, so it is never sent bare.
      ...column.exclude && column.values?.length && !column.nonBlanks ? { exclude: true } : {}
    }))
  return { table: 'sessions', view: filter.view, showSystem: filter.showSystem, showVaria: filter.showVaria, ...text ? { text } : {}, ...columnFilters.length ? { columnFilters } : {} }
}
/** A latency threshold from the settings, kept to what the files filter accepts (whole milliseconds, 1 to the limit). */
export function latencyMs(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(number) ? Math.min(activityLimits.fileLatencyMs, Math.max(1, Math.round(number))) : fallback
}
/** The monitor's live args: Sessions' filter, Hide benign waits for both of Resource Waits' tables, Varia's own in
 *  Recent Expensive Queries, and Data File I/O's view and thresholds. Blocking and Active Expensive Queries keep the catalogue's defaults. */
export const monitorArgs = (state: Pick<MonitorState, 'processes' | 'waits' | 'queries' | 'files'>): ActivityArgs => ({
  filters: [
    processesActivityFilter(state.processes),
    { table: 'waitCategories', hideBenign: state.waits.hideBenign },
    { table: 'waitTypes', hideBenign: state.waits.hideBenign },
    { table: 'recentQueries', showVaria: state.queries.showVaria },
    { table: 'files', fileView: state.files.view, latencyWarningMs: state.files.warningMs, latencyErrorMs: state.files.errorMs }
  ]
})

/** Merges a sample's facets (only the columns whose values changed come) into what the monitor knew. */
export function mergeFacets(known: Readonly<Record<string, LiveFacet>> | undefined, changed: readonly LiveFacet[]): Readonly<Record<string, LiveFacet>> {
  const next: Record<string, LiveFacet> = { ...known }
  for (const facet of changed) next[facet.column] = facet
  return next
}
export interface ActivityMonitorSnapshot { readonly monitors: Readonly<Record<string, MonitorState>> }

export const splitLimits = { minimum: 0.25, maximum: 0.75, default: 0.55, step: 0.05 } as const
/** Stacked in split view: neither pane goes below `pane` px (its tabs, toolbar and status line, the grid's header, one row and a `scrollbar` px scroll bar), both together keep `both`, and the charts give way until they have `comfortable`. */
export const stackedPanes = { pane: 142, scrollbar: 8, both: 392, comfortable: 432, splitter: 5 } as const
/** `pane` where the system draws a thicker scroll bar (high contrast), so the row above it stays whole. */
export const paneFloor = (scrollbar: number) => stackedPanes.pane + Math.max(0, scrollbar - stackedPanes.scrollbar)
/** The shares the splitter can reach: the limits above and, stacked in `height` px, what the pane floor leaves, so its value is always where it is drawn. */
export function splitRange(height?: number, floor: number = stackedPanes.pane): { readonly minimum: number; readonly maximum: number } {
  const room = (height ?? 0) - stackedPanes.splitter
  if (room <= 0) return splitLimits
  const least = Math.min(0.5, Math.ceil(floor / room * 100) / 100)
  return { minimum: Math.max(splitLimits.minimum, least), maximum: Math.min(splitLimits.maximum, Math.round((1 - least) * 100) / 100) }
}
const clampRatio = (ratio: number) => Number.isFinite(ratio) ? Math.round(Math.min(splitLimits.maximum, Math.max(splitLimits.minimum, ratio)) * 100) / 100 : splitLimits.default
export const monitorTitle = (server: string) => pageTitle('Activity Monitor', server)

export interface ActivityMonitorServiceOptions extends CustomDocumentTargetOptions {
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'focusActive'> & Partial<Pick<DocumentService, 'subscribe'>>
  readonly connections: Pick<ConnectionService, 'get'> & Partial<Pick<ConnectionService, 'subscribe'>>
  readonly live: { open(spec: LiveSpec, owner: LiveOwner): LiveHandle }
  /** What a monitor's subscription follows: its tab (documentOwner in the app). */
  readonly owner: (documentId: string) => LiveOwner
  readonly settings: () => SettingsValues
  /** Puts focus in the monitor's view once it has rendered. */
  readonly focus?: (documentId: string) => void
  /** Details, Kill Process, Plan Peek, Buffer Pool Snapshot, and Stop Job; without it they say they are unavailable. */
  readonly api?: Pick<VariaApi, 'activityDetails' | 'activityKill' | 'cancelActivity'>
    & Partial<Pick<VariaApi, 'executeObjectAction' | 'activitySessionPlan' | 'activityBufferPoolSnapshot'>>
  /** Open Job and the Agent Job links (AG-16): the job's document on the connection, focused if open, at its History. */
  readonly openJob?: (connectionId: string, name: string) => void
  /** Opens returned Showplan XML directly in Varia's Pixi Execution Plan tab with connection/database context. */
  readonly openPlan?: (xml: string, title: string, connectionId: string, database?: string) => void
  /** Routes transient plan-peek outcomes (unavailable, SPID reused, tooLarge, error) to toasts with zero layout shift. */
  readonly notify?: (kind: 'info' | 'warning' | 'error', message: string) => void
  /** Shows what Kill Process or Stop Job answered (`NotificationService.notify`). */
  readonly toast?: (toast: ToastInput) => void
  readonly newId?: () => string
}

/** The settings' choices for a new monitor, each kept to what the catalogue offers. */
export function initialMonitor(id: string, server: string, values: SettingsValues): MonitorState {
  const interval = Number(values['activityMonitor.refreshIntervalSeconds']), window = Number(values['activityMonitor.chartWindowMinutes'])
  const queries = Number(values['activityMonitor.queriesIntervalSeconds']), bounds = activityIntervalDefaults.queriesIntervalSeconds
  const pane = (value: string): ActivityPane | undefined => (activityPanes as readonly string[]).includes(value) ? value as ActivityPane : undefined
  const primary = pane(values['activityMonitor.primaryPane']) ?? defaultPanes.primary
  const second = values['activityMonitor.secondaryPane']
  // A second pane equal to the first, or none, starts unsplit; Split View then offers the default second pane.
  const secondary = pane(second) ?? defaultPanes.secondary
  return {
    id, server, primary, secondary: secondary === primary ? activityPanes.find(item => item !== primary)! : secondary, split: second !== 'none' && secondary !== primary,
    intervalSeconds: (activityIntervalsSeconds as readonly number[]).includes(interval) ? interval : activityIntervalDefaults.refreshIntervalSeconds,
    queriesIntervalSeconds: Number.isInteger(queries) && queries >= bounds.min && queries <= bounds.max ? queries : bounds.default,
    windowMinutes: (chartWindowsMinutes as readonly number[]).includes(window) ? window as ChartWindowMinutes : defaultChartWindowMinutes,
    processes: defaultProcessesFilter, waits: defaultWaitsFilter, queries: defaultQueriesFilter,
    files: { view: 'all', warningMs: latencyMs(values['activityMonitor.fileLatencyWarningMs'], fileLatencyDefaults.warning), errorMs: latencyMs(values['activityMonitor.fileLatencyErrorMs'], fileLatencyDefaults.error) },
    tempdbMemory: defaultTempDbMemoryView, bufferPool: defaultBufferPoolPanel,
    paused: false, splitRatio: splitLimits.default, expanded: tileSpecs.flatMap((tile, index) => tile.defaultExpanded ? [index] : []), generation: 0
  }
}

/** The panes a monitor shows: the first, and the second in split view. */
export const shownPanes = (state: Pick<MonitorState, 'primary' | 'secondary' | 'split'>): ActivityPane[] => state.split ? [state.primary, state.secondary] : [state.primary]
/** Every live probe of the source, with the monitor's interval and paused unless a shown pane reads it. */
export function probeSettings(state: MonitorState): { probe: LiveProbeId; intervalMs: number; paused: boolean }[] {
  const running = new Set<ActivityProbe>(paneProbes(shownPanes(state)))
  // Pause the live TempDB & Memory probe while the manual Buffer Pool sub-view is shown so it doesn't run three extra
  // queries every 5 s or share the remaining live gate during a manual snapshot.
  if (state.tempdbMemory === 'bufferPool') running.delete('activity.memory')
  return activityLiveProbes.map(probe => ({ probe, intervalMs: probeIntervalMs(probe, state.intervalSeconds, state.queriesIntervalSeconds), paused: !running.has(probe) }))
}

export class ActivityMonitorService extends SnapshotStore<ActivityMonitorSnapshot> implements CustomDocumentProvider, Disposable {
  readonly kind = 'activityMonitor' as const
  readonly saves = false
  /** Nothing to save, so Save All has nothing of it to save either. */
  readonly inSaveAll = false
  private readonly handles = new Map<string, LiveHandle>()
  private readonly ticks = new Map<string, Disposable>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly factsStore = new (class extends SnapshotStore<ActivityFactsSnapshot> { set(value: ActivityFactsSnapshot) { this.publish(value) } clear() { this.clearListeners() } })({ byMonitor: {} })
  /** Each monitor's tile tones as last shown, so a view remounted by a tab switch never repeats a crossing already said. */
  private readonly tones = new Map<string, readonly (TileTone | undefined)[]>()
  /** Each monitor's last known server facts, kept dimmed across disconnect/backend loss and tab switches. */
  private readonly lastServerFacts = new Map<string, readonly { readonly label: string; readonly value: string }[]>()
  private readonly registration: Disposable
  private readonly connectionsSubscription?: () => void
  private readonly documentsSubscription?: () => void
  private readonly contextStore = new (class extends SnapshotStore<ActivityContextState> { set(value: ActivityContextState) { this.publish(value) } clear() { this.clearListeners() } })({ byDocument: {} })
  /** Each monitor's session panes' row actions, the last focused first: what Details and Kill from the palette act on. */
  private readonly sessionRows = new Map<string, LiveRowActions[]>()
  /** Each monitor's Details read in flight, cancelled when the flyout closes or reads again. */
  private readonly detailsRequests = new Map<string, string>()
  /** Each monitor's Plan Peek read in flight, cancelled on close or re-invoke. */
  private readonly planRequests = new Map<string, string>()
  /** Each monitor's manual Buffer Pool Snapshot read in flight, cancelled on close or Cancel click. */
  private readonly bufferPoolRequests = new Map<string, string>()
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: ActivityMonitorServiceOptions) {
    super({ monitors: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.registration = options.documents.registerProvider(this)
    const sync = () => { try { this.syncConnections() } catch (failure) { onUnexpectedError(failure) } }
    this.connectionsSubscription = options.connections.subscribe?.(sync)
    this.documentsSubscription = options.documents.subscribe?.(sync)
  }

  private syncConnections(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().monitors)) {
      if (this.live(id)) {
        if (!this.handles.has(id)) {
          this.startView(id)
          const current = this.get(id)
          if (current && this.handles.has(id)) this.put({ ...current, generation: current.generation + 1 })
        }
        continue
      }
      if (this.detailsRequests.has(id)) this.cancelDetails(id)
      const current = this.get(id)
      if (current?.details?.status === 'loading') {
        this.put({
          ...current,
          details: {
            ...current.details,
            status: 'failed',
            locks: current.details.locks === 'loading' ? 'none' : current.details.locks,
            error: 'Details is not available: the monitor has no connection.'
          }
        })
      }
      const afterDetails = this.get(id)
      if (afterDetails?.kill) this.put({ ...afterDetails, kill: undefined })
      if (this.planRequests.has(id) || this.get(id)?.planBusy) this.cancelPlan(id)
      if (this.bufferPoolRequests.has(id)) this.cancelBufferPoolSnapshot(id)
      this.cancelBufferPoolConfirm(id)
    }
  }

  /** The monitors' context keys (activityPaused, activitySplit) for the active document. */
  get context(): ExternalStore<ActivityContextState> { return this.contextStore }
  get(id: string): MonitorState | undefined { return this.getSnapshot().monitors[id] }
  /** Facets and status values per monitor: a store of its own, so a sample that changes neither redraws nothing. */
  get facts(): ExternalStore<ActivityFactsSnapshot> { return this.factsStore }
  factsOf(id: string): MonitorFacts { return this.factsStore.getSnapshot().byMonitor[id] ?? noFacts }
  rememberServerFacts(id: string, facts: readonly { readonly label: string; readonly value: string }[]): void {
    if (facts.length > 0) this.lastServerFacts.set(id, facts)
  }
  serverFacts(id: string): readonly { readonly label: string; readonly value: string }[] {
    return this.lastServerFacts.get(id) ?? []
  }
  /** A pane grid's scroll, widths and selection, kept across tab switches and pane changes. */
  gridState(id: string, pane: ActivityPane | ActivityTable): LiveGridState {
    const key = id + '/' + pane
    let state = this.gridStates.get(key)
    if (!state) this.gridStates.set(key, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }

  /** Changes Sessions' filter; the backend samples Sessions again at once under it (live.update args), and the SQL stays the same. */
  setProcessesFilter(id: string, change: Partial<ProcessesFilter>): void {
    const state = this.get(id)
    if (!state) return
    const view = change.view !== undefined && (viewChips as readonly string[]).includes(change.view) ? change.view : state.processes.view
    this.filter(state, { ...state, processes: { ...state.processes, ...change, view } })
  }
  /** Resource Waits' table (the view's choice: both tables come in every sample) and Hide benign waits (the backend's). */
  setWaitsFilter(id: string, change: Partial<WaitsFilter>): void {
    const state = this.get(id)
    if (!state) return
    const table = change.table === 'waitCategories' || change.table === 'waitTypes' ? change.table : state.waits.table
    this.filter(state, { ...state, waits: { table, hideBenign: change.hideBenign ?? state.waits.hideBenign } })
  }
  /** Recent Expensive Queries' Varia's own: the backend rebuilds the last sample at once, with no SQL. */
  setQueriesFilter(id: string, change: Partial<QueriesFilter>): void {
    const state = this.get(id)
    if (state) this.filter(state, { ...state, queries: { ...state.queries, ...change } })
  }
  /** Data File I/O's view, and its thresholds as the settings change them. */
  setFilesFilter(id: string, change: Partial<FilesFilter>): void {
    const state = this.get(id)
    if (!state) return
    const view = change.view !== undefined && (fileViews as readonly string[]).includes(change.view) ? change.view : state.files.view
    const files: FilesFilter = { view, warningMs: latencyMs(change.warningMs ?? state.files.warningMs, state.files.warningMs), errorMs: latencyMs(change.errorMs ?? state.files.errorMs, state.files.errorMs) }
    this.filter(state, { ...state, files })
  }
  /** TempDB & Memory pane's active sub-view (TempDB Files, TempDB Sessions, Memory Clerks, or manual Buffer Pool). */
  setTempDbMemoryView(id: string, view: TempDbMemoryView): void {
    const state = this.get(id)
    if (state && state.tempdbMemory !== view) this.update(state, { ...state, tempdbMemory: view })
  }
  /** Keeps a filter change, and sends the args only when what the backend reads changed: the filter box's draft text and
   *  Resource Waits' table change the view alone. */
  private filter(state: MonitorState, next: MonitorState): void {
    if (JSON.stringify([next.processes, next.waits, next.queries, next.files]) === JSON.stringify([state.processes, state.waits, state.queries, state.files])) return
    const before = JSON.stringify(monitorArgs(state)), after = monitorArgs(next)
    this.put(next)
    if (before !== JSON.stringify(after)) this.handles.get(state.id)?.setArgs(after)
  }
  /** Clear filters: the view, the filter box and the column filters; the toggles stay as chosen. */
  clearProcessesFilter(id: string): void {
    const state = this.get(id)
    if (state) this.setProcessesFilter(id, { view: 'all', text: '', columnFilters: [] })
  }
  /** Puts the focus at the start of the monitor's view: for when what held it there went away. */
  focusView(id: string): void { this.options.focus?.(id) }
  handle(id: string): LiveHandle | undefined { return this.handles.get(id) }
  /** The open monitor of a connection: its document follows the connection, so a reconnect keeps it. */
  monitorOf(connectionId: string): string | undefined {
    return this.options.documents.getSnapshot().documents.find(document => document.kind === 'activityMonitor' && document.connectionId === connectionId && this.get(document.id))?.id
  }

  /** Opens the connection's monitor, or activates the one it has (one per connection, as in SSMS). */
  open(connectionId: string): string {
    if (this.disposed) throw new Error('The Activity Monitor is not available.')
    const existing = this.monitorOf(connectionId)
    if (existing) {
      this.options.documents.activate(existing)
      this.options.focus?.(existing)
      return existing
    }
    const connection = this.options.connections.get(connectionId)
    if (!connection) throw new Error('Connect to the server first.')
    if (connection.lost) throw new Error('This connection was lost because the SQL backend stopped. Reconnect it first.')
    if (isBigQueryConnection(connection)) throw new Error('Activity Monitor is available for SQL Server connections only.')
    if (connection.lifecycle && connection.lifecycle.state !== 'connected') throw new Error('Wait for this connection to finish changing before opening Activity Monitor.')
    const label = connection.displayName || connection.server
    const document = this.options.documents.openCustom('activityMonitor', monitorTitle(label), connection.id, 'master')
    this.targetBindings.bind(document.id, connection.id)
    this.put(initialMonitor(document.id, connection.server, this.options.settings()))
    this.startView(document.id)
    this.options.focus?.(document.id)
    return document.id
  }

  private startView(id: string): void {
    const state = this.get(id), connectionId = this.options.documents.get(id)?.connectionId
    if (!state || !connectionId || !this.live(id) || this.handles.has(id)) return
    // A paused monitor subscribes paused (Retry while paused): pausing after it opened would let a sample run first.
    const owner = this.options.owner(id)
    const handle = this.options.live.open({ connectionId, source: 'activity', args: monitorArgs(state), probes: probeSettings(state), ...state.paused ? { paused: true } : {} }, { ...owner, connectionId: () => this.live(id) ? this.options.documents.get(id)?.connectionId : undefined })
    this.handles.set(id, handle)
    this.ticks.set(id, handle.onTick(applied => this.noteTick(id, applied)))
  }

  /** Keeps what a sample says beyond its rows: facets (merged per table, as only changed columns come) and status values. */
  private noteTick(id: string, { tick }: AppliedTick): void {
    let facts = this.factsOf(id), changed = false
    for (const sample of tick.samples) {
      const spec = probeSpecs[sample.probe as ActivityProbe] as (typeof probeSpecs)[ActivityProbe] | undefined
      if (!spec) continue
      for (const entry of sample.tables ?? []) {
        const table = spec.tables[entry.table] as ActivityTable | undefined
        if (!table || !entry.facets?.length) continue
        facts = { ...facts, facets: { ...facts.facets, [table]: mergeFacets(facts.facets[table], entry.facets) } }
        changed = true
      }
      // Every sessions sample carries its status values: only a value that changed publishes.
      if (sample.status?.some(entry => facts.status[entry.id] !== entry.value)) {
        facts = { ...facts, status: { ...facts.status, ...Object.fromEntries(sample.status.map(entry => [entry.id, entry.value])) } }
        changed = true
      }
    }
    if (changed) this.setFacts(id, facts)
  }
  private setFacts(id: string, facts: MonitorFacts | undefined): void {
    const byMonitor = { ...this.factsStore.getSnapshot().byMonitor }
    if (!facts && !(id in byMonitor)) return
    if (facts) byMonitor[id] = facts
    else delete byMonitor[id]
    this.factsStore.set({ byMonitor })
  }

  // --- Session actions: Details and Kill Process (docs/activity-monitor.md, Session actions) ----------------------------

  /** A session pane's row actions while it is mounted, for the palette's Details and Kill (the last focused pane's). */
  registerSessionRows(id: string, rows: LiveRowActions): Disposable {
    // The newest pane comes first until one is focused: the palette acts on the pane just opened, not the first ever mounted.
    this.sessionRows.set(id, [rows, ...(this.sessionRows.get(id) ?? []).filter(item => item !== rows)])
    return {
      dispose: () => {
        const list = (this.sessionRows.get(id) ?? []).filter(item => item !== rows)
        if (list.length) this.sessionRows.set(id, list)
        else this.sessionRows.delete(id)
      }
    }
  }
  /** A session pane's grid took focus: the palette's Details and Kill act on its rows now. */
  focusSessionRows(id: string, rows: LiveRowActions): void {
    const list = this.sessionRows.get(id)
    if (list?.includes(rows) && list[0] !== rows) this.sessionRows.set(id, [rows, ...list.filter(item => item !== rows)])
  }
  activeSessionRows(id: string): LiveRowActions | undefined { return this.sessionRows.get(id)?.[0] }

  /** Opens the Details flyout on a session (or reads it again), cancelling a read still running. */
  openDetails(id: string, session: SessionRef): void {
    const details = this.get(id)?.details
    const same = sameSession(details?.session, session)
    this.readDetails(id, {
      session, status: 'loading', locks: same && details?.locks === 'loaded' ? 'loading' : 'none', read: (details?.read ?? 0) + 1,
      ...same && details?.result ? { result: details.result } : {}
    })
  }
  /** Refresh: reads the flyout's session again (with its locks when they were loaded). */
  refreshDetails(id: string): void {
    const details = this.get(id)?.details
    if (details) this.readDetails(id, { ...details, status: 'loading', locks: details.locks === 'none' ? 'none' : 'loading', read: details.read + 1 })
  }
  /** Load locks: reads every section again with the session's locks (costly, so only on request). */
  loadLocks(id: string): void {
    const details = this.get(id)?.details
    if (details && details.locks !== 'loading') this.readDetails(id, { ...details, status: 'loading', locks: 'loading', read: details.read + 1 })
  }
  /** Closing the flyout cancels its read (an attention ends it in SQL Server). */
  closeDetails(id: string): void {
    this.cancelDetails(id)
    const state = this.get(id)
    if (state?.details) this.put({ ...state, details: undefined })
  }
  private cancelDetails(id: string): void {
    const requestId = this.detailsRequests.get(id)
    this.detailsRequests.delete(id)
    if (requestId) this.options.api?.cancelActivity([requestId]).catch(onUnexpectedError)
  }
  private readDetails(id: string, details: DetailsPanel): void {
    const state = this.get(id), connectionId = this.options.documents.get(id)?.connectionId
    if (!state) return
    this.cancelDetails(id)
    const api = this.options.api
    if (!api || !connectionId || !this.live(id)) {
      this.put({ ...state, details: { ...details, status: 'failed', locks: 'none', error: 'Details is not available: the monitor has no connection.' } })
      return
    }
    const requestId = this.options.newId?.() ?? crypto.randomUUID()
    this.detailsRequests.set(id, requestId)
    this.put({ ...state, details })
    const withLocks = details.locks === 'loading'
    const settle = (change: Partial<DetailsPanel>) => {
      if (this.detailsRequests.get(id) !== requestId) return
      this.detailsRequests.delete(id)
      const now = this.get(id)
      // An answer to an older read (another session, Refresh since, the flyout closed) changes nothing.
      if (!now?.details || now.details.read !== details.read || this.options.documents.get(id)?.connectionId !== connectionId || !this.live(id)) return
      this.put({ ...now, details: { ...now.details, ...change } })
    }
    api.activityDetails({ requestId, connectionId, sessionId: details.session.sessionId, loginTime: details.session.loginTime, ...withLocks ? { locks: true } : {} }).then(result => {
      if (result.ok) settle({ status: 'ready', result: result.value, error: undefined, locks: withLocks ? 'loaded' : 'none' })
      else if (result.code !== 'CANCELLED') settle({ status: 'failed', error: result.error, locks: 'none' })
    }, (error: unknown) => settle({ status: 'failed', error: error instanceof Error ? error.message : 'Details could not be read.', locks: 'none' }))
  }

  /** Kill Process…: asks first; the confirm names the session and warns about rollback. */
  askKill(id: string, session: SessionRef): void {
    const state = this.get(id)
    if (!state || state.kill?.phase === 'running' || !this.live(id)) return
    this.put({ ...state, kill: { session, phase: 'confirm' } })
  }
  cancelKill(id: string): void {
    const state = this.get(id)
    if (state?.kill?.phase === 'confirm') this.put({ ...state, kill: undefined })
  }
  /** Whether Kill may run on a session now (the login's ALTER ANY CONNECTION, never Varia's own pools), and why not. */
  killOffer(id: string, session: SessionRef | undefined): ReturnType<typeof killOffer> { return this.live(id) ? killOffer(session, this.factsOf(id).status.canKill) : { allowed: false, reason: 'Reconnect this Activity Monitor before killing a session.' } }
  /** The confirm's Kill: one session, which the backend checks against the row's login time and host process id. */
  async confirmKill(id: string): Promise<void> {
    const state = this.get(id), connectionId = this.options.documents.get(id)?.connectionId
    const targetId = this.options.documents.get(id)?.targetId, generation = connectionId ? this.options.connections.get(connectionId)?.generation : undefined
    const session = state?.kill?.phase === 'confirm' ? state.kill.session : undefined
    if (!state || !session) return
    // The permission can go while the confirm is open (the next sample says so): say why, rather than doing nothing.
    const offer = this.killOffer(id, session)
    if (!offer.allowed) {
      this.put({ ...state, kill: undefined })
      this.report(state, `kill:${session.sessionId}`, killReport(session, undefined, offer.reason))
      return
    }
    const running = { session, phase: 'running' as const }
    this.put({ ...state, kill: running })
    let report: KillReport
    const api = this.options.api
    if (!api || !connectionId || !this.live(id)) report = killReport(session, undefined, 'Kill Process is not available: the monitor has no connection.')
    else {
      try {
        const result = await api.activityKill({ connectionId, sessions: [{ sessionId: session.sessionId, loginTime: session.loginTime, hostProcessId: session.hostProcessId }] })
        report = result.ok ? killReport(session, result.value) : killReport(session, undefined, result.error)
      } catch (error) {
        report = killReport(session, undefined, error instanceof Error ? error.message : undefined)
      }
    }
    const now = this.get(id)
    if (!now || now.kill !== running) return
    const document = this.options.documents.get(id), connection = connectionId ? this.options.connections.get(connectionId) : undefined
    if (document?.connectionId !== connectionId || document?.targetId !== targetId || connection?.generation !== generation || !this.live(id)) {
      this.put({ ...now, kill: undefined })
      return
    }
    this.put({ ...now, kill: undefined })
    this.report(now, `kill:${session.sessionId}`, report)
    // The next sample shows the session gone, or rolling back, without waiting for the interval.
    if (report.tone === 'success') this.refresh(id)
  }
  // --- Agent jobs (AG-16): Open Job and Stop Job on a session that runs a job step ------------------------------------------

  /** Why Open Job or Stop Job cannot act on a session now, or undefined when it can. */
  jobUnavailable(id: string, session: SessionRef | undefined, verb: 'open' | 'stop'): string | undefined {
    const why = jobUnavailable(session, verb)
    if (why) return why
    if (!this.live(id)) return `Reconnect this Activity Monitor before ${verb === 'open' ? 'opening' : 'stopping'} a job.`
    if (verb === 'open' ? !this.options.openJob : !this.options.api?.executeObjectAction) return `${verb === 'open' ? 'Open Job' : 'Stop Job'} is not available here.`
    if (verb === 'stop' && this.get(id)?.stopping?.includes(session!.job!.jobId)) return `Stop Job is already stopping ${session!.job!.name}.`
    return undefined
  }
  /** Open Job, or a click on an Agent Job link: the job's document at its History (its run shown live there), with the focus.
   *  Returns why it could not, for the caller to report. */
  openJob(id: string, session: SessionRef): string | undefined {
    const why = this.jobUnavailable(id, session, 'open'), connectionId = this.options.documents.get(id)?.connectionId
    if (why || !connectionId) return why ?? 'Reconnect this Activity Monitor before opening a job.'
    try { this.options.openJob!(connectionId, session.job!.name!); this.options.documents.focusActive() } catch (error) { return error instanceof Error ? error.message : 'The job could not be opened.' }
    return undefined
  }
  /** Stop Job: AG-2's `stopJob` on the session's job, by the id its program name carries (the backend refuses a job since replaced
   *  under the name), with the job's name for the words. Its answer is a toast; the next sample shows the session gone. */
  async stopJob(id: string, session: SessionRef): Promise<void> {
    const state = this.get(id), connectionId = this.options.documents.get(id)?.connectionId
    const why = this.jobUnavailable(id, session, 'stop')
    if (!state || !connectionId || why) {
      if (state) this.report(state, `stop:${session.job?.jobId ?? session.sessionId}`, { tone: 'error', title: 'Stop Job did not run.', detail: why ?? 'Reconnect this Activity Monitor first.' })
      return
    }
    const job = session.job!, name = job.name!
    this.put({ ...state, stopping: [...state.stopping ?? [], job.jobId] })
    let failure: string | undefined, unknown = false
    try {
      const result = await this.options.api!.executeObjectAction!({ action: 'stopJob', connectionId, requestId: this.options.newId?.() ?? crypto.randomUUID(), target: { kind: 'agentJob', name }, agentIdentity: { jobId: job.jobId } })
      failure = !result.ok ? result.error : result.value.error?.message
      // sp_stop_job may have run before the backend or the connection went (a disconnect answers CANCELLED at once): the outcome is unknown.
      unknown = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST' || result.code === 'CANCELLED')
    } catch (error) {
      failure = error instanceof Error ? error.message : 'The stop failed.'
    }
    const now = this.get(id)
    if (!now) return
    const stopping = (now.stopping ?? []).filter(item => item !== job.jobId)
    const report: KillReport = failure === undefined
      ? { tone: 'success', title: `Stop requested for job ${name}.`, detail: 'SQL Server Agent stops the job at its current step; the session ends when the step does, and the job\'s history records it as canceled.' }
      : unknown ? { tone: 'error', title: `Whether job ${name} stopped is unknown.`, detail: 'The connection or the SQL backend was lost while the stop ran. The job\'s History shows whether it stopped.' }
      : { tone: 'error', title: `Job ${name} was not stopped.`, detail: failure }
    this.put({ ...now, ...stopping.length ? { stopping } : { stopping: undefined } })
    this.report(now, `stop:${job.jobId}`, report)
    if (failure === undefined && this.live(id)) this.refresh(id)
  }

  /** An answer as a toast, naming the server since another tab may show by then; a second one about the same session or job replaces the first. */
  private report({ id, server }: MonitorState, about: string, { tone, title, detail }: KillReport): void {
    const connectionId = this.options.documents.get(id)?.connectionId, connection = connectionId ? this.options.connections.get(connectionId) : undefined
    this.options.toast?.({ key: `activity:${id}:${about}`, severity: tone, message: `${connection?.displayName || connection?.server || server} · ${title} ${detail}` })
  }

  // --- Direct Plan Peek (activity.sessionPlan) ------------------------------------------------------------------------

  private cancelPlan(id: string): void {
    const requestId = this.planRequests.get(id)
    this.planRequests.delete(id)
    if (requestId) this.options.api?.cancelActivity([requestId]).catch(onUnexpectedError)
    const state = this.get(id)
    if (state?.planBusy) this.put({ ...state, planBusy: undefined })
  }

  /** Fetches the live or cached Showplan XML for `session` and opens it in Varia's Pixi Execution Plan viewer. */
  async viewSessionPlan(id: string, session: SessionRef, mode: SessionPlanMode): Promise<void> {
    const state = this.get(id), document = this.options.documents.get(id), connectionId = document?.connectionId
    const targetId = document?.targetId, generation = connectionId ? this.options.connections.get(connectionId)?.generation : undefined
    const api = this.options.api
    if (!state) return
    if (!api?.activitySessionPlan || !this.options.openPlan || !connectionId || !this.live(id)) {
      this.options.notify?.('warning', 'Execution plan peek is not available: reconnect this Activity Monitor first.')
      return
    }
    const stillBound = () => {
      const currentDoc = this.options.documents.get(id)
      const currentConn = connectionId ? this.options.connections.get(connectionId) : undefined
      return currentDoc?.connectionId === connectionId && currentDoc?.targetId === targetId
        && currentConn?.generation === generation && this.live(id)
    }
    this.cancelPlan(id)
    const requestId = this.options.newId?.() ?? crypto.randomUUID()
    this.planRequests.set(id, requestId)
    this.put({ ...this.get(id)!, planBusy: { sessionId: session.sessionId, mode } })
    try {
      const result = await api.activitySessionPlan({
        requestId,
        connectionId,
        mode,
        sessionId: session.sessionId,
        loginTime: session.loginTime,
        ...session.sqlRequestId !== undefined ? { sqlRequestId: session.sqlRequestId } : {},
        ...session.startTime ? { startTime: session.startTime } : {},
        ...session.sqlConnectionId ? { sqlConnectionId: session.sqlConnectionId } : {}
      })
      if (this.planRequests.get(id) !== requestId) return
      this.planRequests.delete(id)
      const now = this.get(id)
      if (now?.planBusy) this.put({ ...now, planBusy: undefined })
      if (!stillBound()) return
      if (!result.ok) {
        if (result.code !== 'CANCELLED') this.options.notify?.('error', result.error)
        return
      }
      const value = result.value
      if (value.state === 'present' && value.planXml) {
        const title = planTabTitle(mode, value.sessionId, value.requestId ?? session.sqlRequestId)
        this.options.openPlan(value.planXml, title, connectionId, value.database ?? session.database)
        if (value.planXml.length > planLimits.characters) {
          this.options.notify?.('info', 'Execution plan exceeds the 8 MiB graph limit; opened in XML source view.')
        }
        return
      }
      if (value.error) {
        this.options.notify?.('error', value.error.message)
        return
      }
      this.options.notify?.('warning', value.note ?? `No ${mode} execution plan was available for session ${session.sessionId}.`)
    } catch (error) {
      if (this.planRequests.get(id) !== requestId) return
      this.planRequests.delete(id)
      const now = this.get(id)
      if (now?.planBusy) this.put({ ...now, planBusy: undefined })
      if (!stillBound()) return
      this.options.notify?.('error', error instanceof Error ? error.message : 'Execution plan could not be loaded.')
    }
  }

  // --- Manual One-Shot Buffer Pool Snapshot (activity.bufferPoolSnapshot) ---------------------------------------------

  /** Asks the user to confirm before scanning sys.dm_os_buffer_descriptors (never runs automatically on a live timer). */
  askBufferPoolSnapshot(id: string): void {
    const state = this.get(id)
    if (!state || state.bufferPool.status === 'loading') return
    if (!state.bufferPoolAsk) this.put({ ...state, bufferPoolAsk: true })
  }

  cancelBufferPoolConfirm(id: string): void {
    const state = this.get(id)
    if (state?.bufferPoolAsk) this.put({ ...state, bufferPoolAsk: undefined })
  }

  cancelBufferPoolSnapshot(id: string): void {
    const requestId = this.bufferPoolRequests.get(id)
    this.bufferPoolRequests.delete(id)
    if (requestId) this.options.api?.cancelActivity([requestId]).catch(onUnexpectedError)
    const state = this.get(id)
    if (state && (state.bufferPool.status === 'loading' || state.bufferPool.status === 'failed')) {
      this.put({ ...state, bufferPool: { ...state.bufferPool, status: state.bufferPool.result ? 'ready' : 'idle', error: undefined } })
    }
  }

  /** Runs the strictly manual one-shot buffer pool snapshot (OPTION (MAXDOP 1)) after explicit user confirmation. */
  async captureBufferPoolSnapshot(id: string): Promise<void> {
    const state = this.get(id), document = this.options.documents.get(id), connectionId = document?.connectionId
    const targetId = document?.targetId, generation = connectionId ? this.options.connections.get(connectionId)?.generation : undefined
    const api = this.options.api
    if (!state) return
    if (!api?.activityBufferPoolSnapshot || !connectionId || !this.live(id)) {
      this.put({ ...state, bufferPoolAsk: undefined, bufferPool: { ...state.bufferPool, status: 'failed', error: 'Buffer pool snapshot is not available: reconnect this Activity Monitor first.' } })
      return
    }
    const stillBound = () => {
      const currentDoc = this.options.documents.get(id)
      const currentConn = connectionId ? this.options.connections.get(connectionId) : undefined
      return currentDoc?.connectionId === connectionId && currentDoc?.targetId === targetId
        && currentConn?.generation === generation && this.live(id)
    }
    this.cancelBufferPoolSnapshot(id)
    const requestId = this.options.newId?.() ?? crypto.randomUUID()
    const current = this.get(id)!
    const generationNum = current.bufferPool.generation + 1
    this.bufferPoolRequests.set(id, requestId)
    this.put({ ...current, bufferPoolAsk: undefined, bufferPool: { ...current.bufferPool, status: 'loading', error: undefined, generation: generationNum } })
    try {
      const result = await api.activityBufferPoolSnapshot({ requestId, connectionId })
      if (this.bufferPoolRequests.get(id) !== requestId) return
      this.bufferPoolRequests.delete(id)
      const now = this.get(id)
      if (!now || now.bufferPool.generation !== generationNum) return
      if (!stillBound()) {
        this.put({ ...now, bufferPool: { ...now.bufferPool, status: now.bufferPool.result ? 'ready' : 'idle', error: undefined } })
        return
      }
      if (!result.ok) {
        if (result.code === 'CANCELLED') {
          this.put({ ...now, bufferPool: { ...now.bufferPool, status: now.bufferPool.result ? 'ready' : 'idle' } })
        } else {
          this.put({ ...now, bufferPool: { ...now.bufferPool, status: 'failed', error: result.error } })
        }
        return
      }
      if (result.value.error) {
        this.put({ ...now, bufferPool: { ...now.bufferPool, status: 'failed', error: result.value.error.message } })
        return
      }
      this.put({ ...now, bufferPool: { status: 'ready', result: result.value, error: undefined, generation: generationNum } })
    } catch (error) {
      if (this.bufferPoolRequests.get(id) !== requestId) return
      this.bufferPoolRequests.delete(id)
      const now = this.get(id)
      if (!now || now.bufferPool.generation !== generationNum) return
      if (!stillBound()) {
        this.put({ ...now, bufferPool: { ...now.bufferPool, status: now.bufferPool.result ? 'ready' : 'idle', error: undefined } })
        return
      }
      this.put({ ...now, bufferPool: { ...now.bufferPool, status: 'failed', error: error instanceof Error ? error.message : 'Buffer pool snapshot failed.' } })
    }
  }

  /** Subscribes again (Retry after an error, or after the view ended): history starts over with a new handle. */
  retry(id: string): void {
    const state = this.get(id)
    if (!state || !this.live(id)) return
    this.cancelPlan(id)
    this.cancelBufferPoolSnapshot(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.ticks.get(id)?.dispose()
    this.ticks.delete(id)
    // A new subscription sends its facets and status values again.
    this.setFacts(id, undefined)
    const fresh = this.get(id) ?? state
    this.put({ ...fresh, generation: fresh.generation + 1 })
    this.startView(id)
  }

  setPaused(id: string, paused: boolean): void {
    const state = this.get(id)
    if (!state || state.paused === paused) return
    this.put({ ...state, paused })
    this.handles.get(id)?.setUserPaused(paused)
  }
  /** Pause and Resume are for a monitor that samples: on a stopped one either would only change what the button says. */
  togglePause(id: string): void { const state = this.get(id); if (state && !this.stoppedReason(id)) this.setPaused(id, !state.paused) }
  refresh(id: string): void { if (!this.stoppedReason(id) && !this.get(id)?.paused) this.handles.get(id)?.refresh() }

  setInterval(id: string, seconds: number): void {
    const state = this.get(id)
    if (!state || state.intervalSeconds === seconds || !(activityIntervalsSeconds as readonly number[]).includes(seconds)) return
    this.update(state, { ...state, intervalSeconds: seconds })
  }
  setWindow(id: string, minutes: number): void {
    const state = this.get(id)
    if (!state || state.windowMinutes === minutes || !(chartWindowsMinutes as readonly number[]).includes(minutes)) return
    this.put({ ...state, windowMinutes: minutes as ChartWindowMinutes })
  }
  toggleSplit(id: string): void { const state = this.get(id); if (state) this.update(state, { ...state, split: !state.split }) }
  /** Shows a pane in a slot; the pane the other slot showed moves to this slot's old pane, so the two never match. */
  setPane(id: string, slot: PaneSlot, pane: ActivityPane): void {
    const state = this.get(id)
    if (!state || state[slot] === pane) return
    const other: PaneSlot = slot === 'primary' ? 'secondary' : 'primary'
    this.update(state, { ...state, [slot]: pane, ...state[other] === pane ? { [other]: state[slot] } : {} })
  }
  setSplitRatio(id: string, ratio: number): void {
    const state = this.get(id), next = clampRatio(ratio)
    if (state && state.splitRatio !== next) this.put({ ...state, splitRatio: next })
  }
  /** Expands or collapses a tile's chart; the others stay as they are. */
  toggleTile(id: string, index: number): void {
    const state = this.get(id)
    if (!state || !tileSpecs[index]) return
    const expanded = state.expanded.includes(index) ? state.expanded.filter(item => item !== index) : [...state.expanded, index]
    this.put({ ...state, expanded })
  }

  /** What the tiles' live region says for these readings: each threshold crossed upward since the monitor's last ones. */
  noteTones(id: string, readings: readonly Pick<TileReading, 'caption' | 'tone' | 'stale'>[]): string | undefined {
    if (!this.get(id)) return undefined
    const before = this.tones.get(id) ?? []
    const said = crossings(before, readings)
    // A held figure is no news either way: the tone before it stays the one the next sample is compared with.
    this.tones.set(id, readings.map((reading, index) => reading.stale ? before[index] : reading.tone))
    return said
  }

  /** A change of panes or interval: the probes whose settings moved are told, in one debounced live update. */
  private update(before: MonitorState, after: MonitorState): void {
    this.put(after)
    const handle = this.handles.get(after.id)
    if (!handle) return
    const old = new Map(probeSettings(before).map(entry => [entry.probe, entry]))
    for (const entry of probeSettings(after)) {
      const previous = old.get(entry.probe)!
      const patch = { ...previous.intervalMs !== entry.intervalMs ? { intervalMs: entry.intervalMs } : {}, ...previous.paused !== entry.paused ? { paused: entry.paused } : {} }
      if (Object.keys(patch).length) handle.setProbe(entry.probe, patch)
    }
  }

  private put(state: MonitorState): void {
    this.publish({ monitors: { ...this.getSnapshot().monitors, [state.id]: state } })
    this.publishContext()
  }
  private publishContext(): void {
    this.contextStore.set({ byDocument: Object.fromEntries(Object.values(this.getSnapshot().monitors).map(state => [state.id, { paused: state.paused, split: state.split }])) })
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  /** Nothing to save (`saves`): File › Save is disabled on a monitor, and a Save that reaches it saves nothing. */
  save(): Promise<boolean> { return Promise.resolve(false) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  /** What to do first where an action needs the server and the monitor has lost it. */
  offlineReason(id: string): string | undefined { return this.live(id) ? undefined : 'Reconnect to the server first.' }
  /** The same for an action on the sampling itself or on its rows, which also end with the view (an error, Retry's case). */
  stoppedReason(id: string): string | undefined {
    const status = this.handles.get(id)?.getSnapshot().status
    return this.offlineReason(id) ?? (status === 'ended' || status === 'lost' ? 'The monitor has stopped sampling.' : undefined)
  }
  /** Legacy server-name reassociation is refused; reconnect callers must supply durable identity. */
  private live(id: string): boolean {
    const connectionId = this.options.documents.get(id)?.connectionId
    const connection = connectionId ? this.options.connections.get(connectionId) : undefined
    return this.targetBindings.matchesConnection(id, connectionId) && !!connection && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected')
  }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  closed(id: string): void {
    this.targetBindings.forget(id)
    const handle = this.handles.get(id)
    this.handles.delete(id)
    this.tones.delete(id)
    this.lastServerFacts.delete(id)
    this.ticks.get(id)?.dispose()
    this.ticks.delete(id)
    for (const key of [...this.gridStates.keys()]) if (key.startsWith(id + '/')) this.gridStates.delete(key)
    this.setFacts(id, undefined)
    this.cancelDetails(id)
    this.cancelPlan(id)
    this.cancelBufferPoolSnapshot(id)
    this.sessionRows.delete(id)
    try { handle?.dispose() } catch (error) { onUnexpectedError(error) }
    if (!this.get(id)) return
    const monitors = { ...this.getSnapshot().monitors }
    delete monitors[id]
    this.publish({ monitors })
    this.publishContext()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    for (const handle of this.handles.values()) handle.dispose()
    this.handles.clear()
    for (const tick of this.ticks.values()) tick.dispose()
    this.ticks.clear()
    for (const id of [...this.detailsRequests.keys()]) this.cancelDetails(id)
    for (const id of [...this.planRequests.keys()]) this.cancelPlan(id)
    for (const id of [...this.bufferPoolRequests.keys()]) this.cancelBufferPoolSnapshot(id)
    this.sessionRows.clear()
    this.factsStore.clear()
    this.connectionsSubscription?.()
    this.documentsSubscription?.()
    this.registration.dispose()
    this.clearListeners()
    this.contextStore.clear()
  }
}
