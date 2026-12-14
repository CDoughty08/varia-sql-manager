import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
// The Integration Services document (D-ssis 6.2): one document per connection that drills in place from the SSIS Catalog's
// operations, live (SSMS's Active Operations dialog and its All Executions, All Validations and All Operations reports), to a
// package's runs and one run's page (SSMS's Overview, All Messages and Execution Performance reports), with Back and Forward
// through every place visited. The backend keeps the operations window (the ssis.operations live source); this service owns
// each document's history, its filters, its live view (reading only while the list is shown), its grid's kept state, the
// selected operation, the tiles' counts and Stop Operation; SsisPlacesService reads the package and run pages. Failures are
// values in the snapshot; nothing throws into React.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { liveProbes } from '../../../shared/live/catalog'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { messageTypeOf, openStatuses, operationKinds, operationStatuses, operationTiles, ssisLimits, type OperationKind, type OperationTile } from '../../../shared/ssis/catalog'
import {
  operationStatusByLabel, operationStoppable, operationsPresetSpecs, operationsTabName, operationTypeByLabel, type OperationsPreset
} from '../../../shared/ssis/operations'
import type { SsisExecuteResult, SsisExecutionDataFlow, SsisExecutionMessage, SsisExecutionModel, SsisExecutionTask, SsisOperationsArgs } from '../../../shared/ssis/schema'
import { executionOperationType, executionRunning, executionText, isExecutionId } from '../../../shared/ssis/execution'
import { readRows } from '../explorer/ExplorerStatusService'
import {
  canGoBack, canGoForward, currentPlace, keptKeys, pushPlace, startTrail, stepTrail, updatePlace, type SsisPlace, type SsisPlaceTarget, type SsisTrail
} from '../../../shared/ssis/navigation'
import type { SsisPlacesService, SsisRunState } from './SsisPlacesService'
import type { SsisOperationsContextState, SsisOperationsKeys } from '../core/contextkeys'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveGrid, LiveGridState } from '../live/LiveGrid'
import { documentOwner, type LiveHandle, type LiveService } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { PaneService } from '../services/panes'
import type { EditorGroupService } from '../services/editor-groups'

export const operationsProbe = 'ssis.operations.list' as const
export const operationsSource = 'ssis.operations' as const
export const executionLiveSource = 'ssis.execution' as const
export const executionLiveProbe = 'ssis.execution.live' as const
export const executionIntervals = [1000, 2000, 5000] as const

/** Live overlay for an open execution on the run page, updated from `ssis.execution.live` ticks. */
export interface LiveExecutionOverlay {
  readonly executionId: number
  readonly status: number
  readonly started?: string
  readonly ended?: string
  readonly stoppedBy?: string
  readonly now?: string
  readonly totalRows: number
  readonly errorCount: number
  readonly warningCount: number
  readonly totalMessages: number
  readonly truncated: boolean
  readonly tasksTruncated: boolean
  readonly settled: boolean
  readonly tasks?: readonly SsisExecutionTask[]
  readonly dataFlows?: readonly SsisExecutionDataFlow[]
  readonly counts?: SsisExecutionModel['counts']
}

/** The document's filters, as the source's args carry them; an absent member does not filter. */
export interface SsisOperationsFilters {
  readonly kinds?: readonly OperationKind[]
  readonly statuses?: readonly number[]
  readonly folder?: string
  readonly project?: string
  readonly package?: string
  readonly prefix?: boolean
  readonly caller?: string
  readonly windowHours: number
  readonly limit: number
}
/** The operation the grid's active row shows, read from its cells (the grid holds display text): its id, codes and name;
 *  `pending` until the cells are read. */
export interface SelectedOperation { readonly id: number; readonly type?: number; readonly status?: number; readonly name: string; readonly folder?: string; readonly project?: string; readonly package?: string; readonly pending?: true }
export interface SsisOperationsNotice { readonly tone: 'info' | 'error'; readonly text: string; readonly code?: string }
export interface SsisOperationsState {
  readonly id: string
  readonly connectionId?: string
  /** The connection's server, which a Reconnect must reach for the document to follow it. */
  readonly server: string
  /** The server as the document names it (its display name, else the server). */
  readonly label: string
  /** What opened it last (Active Operations, All Executions, …): the header's subtitle. */
  readonly preset: OperationsPreset
  readonly filters: SsisOperationsFilters
  readonly selected?: SelectedOperation
  /** Operations a Stop Operation is on its way for. */
  readonly stopping: readonly number[]
  /** Stop Operation waits for the user's answer about this operation (Tools › Options › Ask before Stop Operation). */
  readonly confirm?: SelectedOperation
  readonly notice?: SsisOperationsNotice
  /** The tiles' counts from the last sample, in the catalogue's tile order (null where the source has none yet). */
  readonly counts?: readonly (number | null)[]
  /** The places visited and the one shown: the list, a package's runs or a run's page. */
  readonly trail: SsisTrail
  /** Live telemetry overlay when the shown run page is actively streaming from `ssis.execution`. */
  readonly liveExecution?: LiveExecutionOverlay
  /** Current polling interval (ms) for the active live execution run page. */
  readonly executionIntervalMs: number
}
/** How a document's view ended by failing: the catalog is missing (nothing to retry until one exists), or another failure
 *  that Retry (Refresh) may get past, such as access granted since. */
export interface SsisOperationsEnd { readonly code?: string; readonly message: string; readonly missing: boolean }
export interface SsisOperationsSnapshot { readonly documents: Readonly<Record<string, SsisOperationsState>> }
export type { SsisOperationsContextState, SsisOperationsKeys }

export interface SsisOperationsServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'executeSsis' | 'cancelSsis'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  /** The editor groups: a document shown in any group is visible. */
  readonly groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>
  readonly live: Pick<LiveService, 'open'>
  /** Reads the package and run pages. */
  readonly places: SsisPlacesService
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly settings: ExternalStore<{ readonly values: SettingsValues }>
  /** Focuses a document's grid (the app's DOM); tests leave it out. */
  readonly focus?: (id: string) => void
  readonly newId?: () => string
}

export const operationsText = {
  stopQuestion: (name: string) => `Stop ${name}? It stops after its current work.`,
  stoppingOperation: (id: number) => `Stopping operation ${id}…`,
  stopSent: (id: number) => `Stop Operation sent for operation ${id}. The catalog shows it Stopping until it ends.`,
  stopFailed: (message: string) => `Stop Operation failed: ${message}`,
  notStoppable: (id: number) => `Operation ${id} cannot be stopped: only an execution or validation that is running or pending can be.`,
  noCatalog: 'This server has no SSIS Catalog. Create it on the Integration Services Catalogs node, or connect to a server that has one, then open Operations again.',
  failed: 'Operations stopped reading the catalog.',
  noRuns: (name: string) => `The catalog has no runs of ${name} that this login may read.`,
  copyFailed: (message: string) => `Could not copy the rows: ${message}`,
  permissions: 'The catalog shows each login only the operations it has permission to read.',
  wholeNames: 'Folder, Project and Package match whole names. Check Names start with to match names that start with the text.'
} as const

/** What a filter's text box may hold: the source's own bounds. */
export const filterBounds = { folder: ssisLimits.name, project: ssisLimits.name, package: ssisLimits.packageName, caller: ssisLimits.name } as const
export type TextFilter = keyof typeof filterBounds

/** The args a document's filters send: only what filters. */
export function operationsArgs(filters: SsisOperationsFilters): SsisOperationsArgs {
  const text = (value?: string) => value && value.length > 0 ? value : undefined
  const folder = text(filters.folder), project = text(filters.project), name = text(filters.package), caller = text(filters.caller)
  return {
    ...filters.kinds?.length ? { kinds: [...filters.kinds] } : {},
    ...filters.statuses?.length ? { statuses: [...filters.statuses] } : {},
    ...folder ? { folder } : {}, ...project ? { project } : {}, ...name ? { package: name } : {},
    ...filters.prefix && (folder || project || name) ? { prefix: true } : {},
    ...caller ? { caller } : {},
    windowHours: filters.windowHours, limit: filters.limit
  }
}

const sameSet = (left?: readonly number[], right?: readonly number[]) => (left?.length ?? 0) === (right?.length ?? 0) && (left ?? []).every(value => right!.includes(value))
/** Whether a tile is pressed: the status filter is exactly its statuses. */
export const tilePressed = (filters: SsisOperationsFilters, tile: OperationTile): boolean => sameSet(filters.statuses, tile.statuses)
/** The filters with a tile pressed (its statuses, and its window when it counts one) or released (every status). */
export function toggleTile(filters: SsisOperationsFilters, tile: OperationTile): SsisOperationsFilters {
  if (tilePressed(filters, tile)) return withoutStatuses(filters)
  return { ...filters, statuses: [...tile.statuses], ...tile.lastHours ? { windowHours: tile.lastHours } : {} }
}
const withoutStatuses = ({ statuses: _statuses, ...rest }: SsisOperationsFilters): SsisOperationsFilters => rest
const toggled = <T>(list: readonly T[] | undefined, value: T, all: readonly T[]): T[] | undefined => {
  const next = list?.includes(value) ? list.filter(item => item !== value) : [...list ?? [], value]
  // Every value on is no filter at all, as is none.
  return next.length === 0 || next.length === all.length ? undefined : all.filter(item => next.includes(item))
}
export const toggleKind = (filters: SsisOperationsFilters, kind: OperationKind): SsisOperationsFilters => {
  const kinds = toggled(filters.kinds, kind, operationKinds)
  const { kinds: _kinds, ...rest } = filters
  return kinds ? { ...rest, kinds } : rest
}
export const toggleStatus = (filters: SsisOperationsFilters, code: number): SsisOperationsFilters => {
  const statuses = toggled(filters.statuses, code, operationStatuses.map(status => status.code))
  const rest = withoutStatuses(filters)
  return statuses ? { ...rest, statuses } : rest
}
/** A name filter set to what was typed, cut to the source's bound, or cleared when empty. */
export function withText(filters: SsisOperationsFilters, field: TextFilter, value: string): SsisOperationsFilters {
  const { [field]: _old, ...rest } = filters
  const text = value.slice(0, filterBounds[field])
  return text.length > 0 ? { ...rest, [field]: text } : rest
}
/** Whether the filters narrow anything beyond the window and limit, so Clear filters has something to do. */
export const filtered = (filters: SsisOperationsFilters): boolean =>
  !!(filters.kinds?.length || filters.statuses?.length || filters.folder || filters.project || filters.package || filters.caller)

const openOperationStatuses = new Set<number>(openStatuses)

/** Whether every operation matching `next` is guaranteed to be held in an untruncated window fetched under `fetched`. */
export function operationsFiltersCovered(fetched: SsisOperationsFilters, next: SsisOperationsFilters): boolean {
  if (next.windowHours > fetched.windowHours) return false
  if (fetched.kinds?.length) {
    if (!next.kinds?.length || !next.kinds.every(kind => fetched.kinds!.includes(kind))) return false
  }
  if (fetched.statuses?.length) {
    if (!next.statuses?.length || !next.statuses.every(status => fetched.statuses!.includes(status) || openOperationStatuses.has(status))) return false
  }
  const text = (value?: string) => value && value.length > 0 ? value : undefined
  const fetchedPrefix = !!fetched.prefix && !!(text(fetched.folder) || text(fetched.project) || text(fetched.package))
  const nextPrefix = !!next.prefix && !!(text(next.folder) || text(next.project) || text(next.package))
  return text(fetched.folder) === text(next.folder)
    && text(fetched.project) === text(next.project)
    && text(fetched.package) === text(next.package)
    && text(fetched.caller) === text(next.caller)
    && fetchedPrefix === nextPrefix
}

/** Whether a finished run's message filter can be satisfied purely from the untruncated messages already in memory. */
export function canFilterRunLocally(run: SsisRunState | undefined, types: readonly number[] | undefined, source: string | undefined): boolean {
  if (!run?.model || run.loading || run.model.truncated || executionRunning(run.model.overview.status)) return false
  const typesCovered = run.fetchedTypes === undefined || (types !== undefined && types.every(type => run.fetchedTypes!.includes(type)))
  const sourceCovered = run.fetchedSource === undefined || (source !== undefined && source.toLowerCase() === run.fetchedSource.toLowerCase())
  return typesCovered && sourceCovered
}

/** Filters an untruncated finished run's messages in memory using the same event-type and source semantics as SSISDB SQL. */
export function filterRunMessages(messages: readonly SsisExecutionMessage[], types: readonly number[] | undefined, source: string | undefined): readonly SsisExecutionMessage[] {
  if (!types?.length && !source) return messages
  const allowed = types?.length ? new Set(types) : undefined
  const needle = source?.toLowerCase()
  return messages.filter(message =>
    (!allowed || allowed.has(messageTypeOf(message.type)))
    && (!needle || message.source?.toLowerCase() === needle)
  )
}

/** Why an empty window may be empty: names match whole unless Names start with is on, which a partial name typed without it
 *  would otherwise look like a filter that found nothing; and the catalog's row-level security. */
export function emptyDetail(filters: SsisOperationsFilters): string {
  const named = !!(filters.folder || filters.project || filters.package)
  return named && !filters.prefix ? `${operationsText.wholeNames} ${operationsText.permissions}` : operationsText.permissions
}

/**
 * What Stop Operation's answer says. Nothing left to stop (ALREADY_FINAL: it ended or a stop is on its way; NOT_STARTED: it
 * was created and never started) is information, as SSMS's message box is, never a failure.
 */
export function stopNotice(operation: SelectedOperation, result: ApiResult<SsisExecuteResult>): SsisOperationsNotice {
  if (!result.ok) {
    return result.code === 'CANCELLED'
      ? { tone: 'info', text: result.error, code: result.code }
      : { tone: 'error', text: operationsText.stopFailed(result.error), code: result.code }
  }
  const error = result.value.error
  if (!error) return { tone: 'info', text: operationsText.stopSent(operation.id) }
  return error.code === 'ALREADY_FINAL' || error.code === 'NOT_STARTED' || error.code === 'CANCELLED'
    ? { tone: 'info', text: error.message, code: error.code }
    : { tone: 'error', text: operationsText.stopFailed(error.message), code: error.code }
}

/**
 * The Integration Services Operations documents (custom document kind 'ssisOperations'), one per connection: Active
 * Operations, All Executions, All Validations and All Operations open it with their filters, or show the open one with them.
 */
export class SsisOperationsService extends SnapshotStore<SsisOperationsSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'ssisOperations' as const
  /** A live view with nothing to save: File › Save is not offered on it, and Save All passes it by. */
  readonly saves = false
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly stopSettings: () => void
  private readonly stopFollowing: () => void
  private readonly stopPlaces: () => void
  private readonly handles = new Map<string, LiveHandle>()
  private readonly fetchedFilters = new Map<string, SsisOperationsFilters>()
  private readonly execViews = new Map<string, { readonly executionId: number; readonly placeKey: string; readonly handle: LiveHandle; readonly stop: () => void; fetchedTypes?: readonly number[]; fetchedSource?: string; tickSeq: number; tasksSeq: number; flowsSeq: number; countsSeq: number; tasksDirty: boolean; flowsDirty: boolean; countsDirty: boolean; settledTriggered: boolean }>()
  private readonly pendingLastRuns = new Map<string, () => void>()
  private readonly execGridStates = new Map<string, LiveGridState>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly grids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number; reading?: Promise<void> }>()
  private readonly stopRequests = new Map<string, Map<number, string>>()
  private readonly watches = new Map<string, () => void>()
  private readonly contextStore = new (class extends SnapshotStore<SsisOperationsContextState> { set(value: SsisOperationsContextState) { this.publish(value) } clear() { this.clearListeners() } })({ byDocument: {} })
  private refreshSeconds: number
  private limit: number
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: SsisOperationsServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    this.refreshSeconds = this.values['integrationServices.operationsRefreshSeconds']
    this.limit = this.values['integrationServices.operationsLimit']
    // A Reconnect moves a document to the new connection (DocumentService); a lost or closed one disables Stop Operation.
    const follow = () => { try { this.following() } catch (failure) { onUnexpectedError(failure) } }
    const stopDocuments = options.documents.subscribe(follow), stopConnections = options.connections.subscribe(follow)
    this.stopFollowing = () => { stopDocuments(); stopConnections() }
    this.stopPlaces = options.places.subscribe(() => {
      try {
        for (const id of Object.keys(this.getSnapshot().documents)) this.syncLiveExecution(id)
        this.publishContext()
      } catch (failure) { onUnexpectedError(failure) }
    })
    // Both apply to open documents at once; a new limit reads each window again.
    this.stopSettings = options.settings.subscribe(() => {
      const seconds = this.values['integrationServices.operationsRefreshSeconds'], limit = this.values['integrationServices.operationsLimit']
      if (seconds !== this.refreshSeconds) {
        this.refreshSeconds = seconds
        for (const handle of this.handles.values()) handle.setProbe(operationsProbe, { intervalMs: this.intervalMs })
      }
      if (limit !== this.limit) {
        this.limit = limit
        for (const id of Object.keys(this.getSnapshot().documents)) this.update(id, filters => ({ ...filters, limit }))
      }
    })
  }

  private get values(): SettingsValues { return this.options.settings.getSnapshot().values }
  private get intervalMs(): number {
    const { min, max } = liveProbes[operationsProbe].intervalMs
    return Math.min(max, Math.max(min, this.refreshSeconds * 1000))
  }
  /** The documents' context keys (activeDocumentIsSsisOperations is the document kind's; these are the rest). */
  get context(): ExternalStore<SsisOperationsContextState> { return this.contextStore }
  get(id: string | undefined): SsisOperationsState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.handles.get(id) }
  /** Active live handle for the currently shown run page, while the execution is open or settling. */
  executionHandle(id: string): LiveHandle | undefined {
    const place = this.place(id)
    const view = this.execViews.get(id)
    return place?.kind === 'execution' && view && view.placeKey === place.key && view.executionId === place.executionId ? view.handle : undefined
  }
  /** The live messages grid's state for a run page, kept across tab switches. */
  executionGridState(id: string, placeKey: string): LiveGridState {
    const key = `${id}:${placeKey}`
    let state = this.execGridStates.get(key)
    if (!state) this.execGridStates.set(key, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }
  /** Changes the live execution run page polling interval (clamped to the probe's catalogue bounds). */
  setExecutionInterval(id: string, ms: number): void {
    const state = this.get(id)
    if (!state) return
    const { min, max } = liveProbes[executionLiveProbe].intervalMs
    const intervalMs = Math.min(max, Math.max(min, ms))
    if (state.executionIntervalMs !== intervalMs) this.patch(id, { executionIntervalMs: intervalMs })
    this.execViews.get(id)?.handle.setProbe(executionLiveProbe, { intervalMs })
  }
  /** The grid's state, kept across remounts (a tab switch) so its scroll, selection and kept keys survive. */
  gridState(id: string): LiveGridState {
    let state = this.gridStates.get(id)
    if (!state) this.gridStates.set(id, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /** Active Operations, All Executions, All Validations or All Operations for a connection: its document, with the preset's filters. */
  open(connectionId: string, preset: OperationsPreset): string {
    if (this.disposed) throw new Error('Integration Services Operations is not available.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    const existing = this.documentFor(connectionId)
    if (existing) {
      this.setFilters(existing.id, this.presetFilters(preset), preset)
      this.go(existing.id, { kind: 'list' })
      this.options.documents.activate(existing.id)
      return existing.id
    }
    return this.create(connection, preset)
  }

  /** An execution's run page in its connection's document (opened on the list when there is none, so Back reaches it). */
  openExecution(connectionId: string, executionId: number): string {
    if (!isExecutionId(executionId)) throw new Error('An SSIS execution id is a positive integer.')
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'execution', executionId })
    this.options.documents.activate(id)
    return id
  }
  /** A package's runs in its connection's document. */
  openPackage(connectionId: string, folder: string, project: string, name: string): string {
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'package', folder, project, package: name })
    this.options.documents.activate(id)
    return id
  }
  /** Side-by-side comparison of two executions in its connection's document. */
  openCompare(connectionId: string, leftExecutionId: number, rightExecutionId: number): string {
    if (!isExecutionId(leftExecutionId) || !isExecutionId(rightExecutionId)) {
      throw new Error('SSIS execution ids must be positive integers.')
    }
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'compare', leftExecutionId, rightExecutionId })
    this.options.documents.activate(id)
    return id
  }
  /** Swaps baseline (left) and target (right) executions in memory on the currently shown compare place. */
  swapCompare(id: string): void {
    const state = this.get(id)
    const place = state && currentPlace(state.trail)
    if (!state || place?.kind !== 'compare') return
    const swappedPlace: SsisPlace = {
      kind: 'compare',
      key: place.key,
      leftExecutionId: place.rightExecutionId,
      rightExecutionId: place.leftExecutionId
    }
    this.options.places.swapCompare(place.key, this.live(id))
    this.patch(id, { trail: updatePlace(state.trail, () => swappedPlace) })
  }
  private clearPendingLastRun(id: string): void {
    const stop = this.pendingLastRuns.get(id)
    if (!stop) return
    this.pendingLastRuns.delete(id)
    stop()
  }

  /** A package's newest run: its runs show at once, and its newest run's page follows when they arrive (still shown, with runs). */
  openLastRun(connectionId: string, folder: string, project: string, name: string): string {
    const id = this.openPackage(connectionId, folder, project, name)
    this.clearPendingLastRun(id)
    const state = this.get(id)
    const place = this.place(id)
    if (!state?.connectionId || place?.kind !== 'package') return id
    if (this.live(id) && !this.options.places.package(place.key)?.loading) {
      this.options.places.showPackage(place.key, state.connectionId, place.folder, place.project, place.package, { forceRefresh: true })
    }
    let active = true
    let unsubscribe = () => {}
    const cancel = () => {
      if (!active) return
      active = false
      if (this.pendingLastRuns.get(id) === cancel) this.pendingLastRuns.delete(id)
      unsubscribe()
    }
    const settle = () => {
      if (!active) return true
      if (this.place(id)?.key !== place.key) { cancel(); return true }
      const read = this.options.places.package(place.key)
      if (!read) { cancel(); return true }
      if (read.loading !== false) return false
      cancel()
      if (this.place(id)?.key !== place.key) return true
      const newest = read.model?.runs[0]
      if (newest) this.go(id, { kind: 'execution', executionId: newest.id })
      else if (read.model) this.patch(id, { notice: { tone: 'info', text: operationsText.noRuns(name) } })
      return true
    }
    unsubscribe = this.options.places.subscribe(() => { try { settle() } catch (failure) { onUnexpectedError(failure) } })
    this.pendingLastRuns.set(id, cancel)
    settle()
    return id
  }

  private documentFor(connectionId: string): SsisOperationsState | undefined {
    return Object.values(this.getSnapshot().documents).find(state => state.connectionId === connectionId)
  }
  /** The connection's document, opened on the list with All Executions' filters when there is none. */
  private ensure(connectionId: string): string {
    if (this.disposed) throw new Error('Integration Services is not available.')
    const existing = this.documentFor(connectionId)
    if (existing) return existing.id
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    return this.create(connection, 'executions')
  }
  private create(connection: LiveConnection, preset: OperationsPreset): string {
    const label = connection.displayName || connection.server
    const document = this.options.documents.openCustom('ssisOperations', operationsTabName(label), connection.id, 'SSISDB')
    this.targetBindings.bind(document.id, connection.id)
    const state: SsisOperationsState = {
      id: document.id, connectionId: connection.id, server: connection.server, label, preset, filters: this.presetFilters(preset),
      stopping: [], trail: startTrail(this.newId()), executionIntervalMs: liveProbes[executionLiveProbe].intervalMs.default
    }
    this.put(state)
    this.fetchedFilters.set(document.id, state.filters)
    this.subscribeLive(state)
    return document.id
  }

  // --- Places and history ------------------------------------------------------------------------------------------------

  /** The place the document shows. */
  place(id: string): SsisPlace | undefined { const state = this.get(id); return state ? currentPlace(state.trail) : undefined }
  canGoBack(id: string): boolean { const state = this.get(id); return !!state && canGoBack(state.trail) }
  canGoForward(id: string): boolean { const state = this.get(id); return !!state && canGoForward(state.trail) }
  /** Go to a place: a new step after the shown one (the steps ahead are dropped); the place shown already stays as it is. */
  go(id: string, target: SsisPlaceTarget): void {
    const state = this.get(id)
    if (!state) return
    const { trail } = pushPlace(state.trail, target, this.newId())
    if (trail === state.trail) { this.show(id); return }
    this.moved(id, trail)
  }
  /** Back (-1) or Forward (1) one step. */
  step(id: string, delta: -1 | 1): void {
    const state = this.get(id)
    const trail = state && stepTrail(state.trail, delta)
    if (trail) this.moved(id, trail)
  }
  /** The run page's event chips or task changed: the shown step remembers them, filtering in memory when untruncated or rereading otherwise. */
  setRunFilters(id: string, change: { readonly types?: readonly number[] | null; readonly source?: string | null }): void {
    const state = this.get(id), place = state && currentPlace(state.trail)
    if (!state || place?.kind !== 'execution') return
    // undefined keeps what the place had; null clears it (All, or every task).
    const types = change.types === undefined ? place.types : change.types ?? undefined
    const source = change.source === undefined ? place.source : change.source ?? undefined
    const next: SsisPlace = { kind: 'execution', key: place.key, executionId: place.executionId, ...types ? { types } : {}, ...source ? { source } : {}, ...place.view ? { view: place.view } : {} }
    const execView = this.execViews.get(id)
    const execHandle = execView && !execView.settledTriggered ? this.executionHandle(id) : undefined
    if (execHandle && execView) {
      this.patch(id, { trail: updatePlace(state.trail, () => next) })
      const snap = execHandle.getSnapshot()
      if (snap.status !== 'ended') {
        const dormant = snap.status === 'dormant'
        const liveExec = state.liveExecution?.executionId === place.executionId ? state.liveExecution : undefined
        const typesCovered = execView.fetchedTypes === undefined || (next.types !== undefined && next.types.every(type => execView.fetchedTypes!.includes(type)))
        const sourceCovered = execView.fetchedSource === undefined || (next.source !== undefined && next.source.toLowerCase() === execView.fetchedSource.toLowerCase())
        const canRecompute = !dormant && !!liveExec && !liveExec.truncated && typesCovered && sourceCovered
        if (!canRecompute) {
          execView.fetchedTypes = next.types ? [...next.types] : undefined
          execView.fetchedSource = next.source
        }
        execHandle.setArgs(executionLiveArgs(next.executionId, next.types, next.source), dormant || canRecompute ? undefined : { refresh: true })
        if (dormant) execHandle.refresh()
      } else if (snap.ended?.ended === 'failed') {
        execView.fetchedTypes = next.types ? [...next.types] : undefined
        execView.fetchedSource = next.source
        execHandle.setArgs(executionLiveArgs(next.executionId, next.types, next.source))
        execHandle.refresh()
      } else if (this.live(id)) {
        this.closeLiveExecution(id)
        this.patch(id, { liveExecution: undefined })
        this.options.places.refresh(place.key, next.types, next.source)
      }
      return
    }
    const runRead = this.options.places.run(place.key)
    const local = canFilterRunLocally(runRead, next.types, next.source)
    if (!local && !this.live(id)) return
    this.patch(id, { trail: updatePlace(state.trail, () => next) })
    if (!local && this.live(id)) {
      this.options.places.refresh(place.key, next.types, next.source)
    }
  }
  /** The run page's Messages (undefined), Data Flows or Details, kept by its step; nothing is read again. */
  setRunView(id: string, view: 'details' | 'dataFlows' | undefined): void {
    const state = this.get(id), place = state && currentPlace(state.trail)
    if (!state || place?.kind !== 'execution' || place.view === view) return
    const { view: _view, ...rest } = place
    this.patch(id, { trail: updatePlace(state.trail, () => view ? { ...rest, view } : rest) })
  }

  private moved(id: string, trail: SsisTrail): void {
    const state = this.get(id)
    if (!state) return
    this.clearPendingLastRun(id)
    const before = state.trail.places.map(place => place.key)
    this.patch(id, { trail, notice: undefined, confirm: undefined, liveExecution: undefined })
    // Places far from the shown one, or no longer in the history, give up what they read.
    this.options.places.keepOnly(keptKeys(trail), before)
    this.closeLiveExecution(id)
    this.show(id)
  }
  /** The shown place reads what it needs: a package's runs or a run's page, unless its read is kept; the list is live. */
  private show(id: string): void {
    const state = this.get(id), place = state && currentPlace(state.trail)
    if (!state?.connectionId || !place || !this.live(id)) return
    if (place.kind === 'execution') {
      this.options.places.showRun(place.key, state.connectionId, place.executionId, place.types, place.source)
      this.syncLiveExecution(id)
    } else if (place.kind === 'package') {
      this.options.places.showPackage(place.key, state.connectionId, place.folder, place.project, place.package)
    } else if (place.kind === 'compare') {
      this.options.places.showCompare(place.key, state.connectionId, place.leftExecutionId, place.rightExecutionId)
    }
  }
  /** Refresh (F5): the shown place reads again (the list's live view, or the page's read + live execution view). */
  refreshPlace(id: string): void {
    const place = this.place(id)
    if (!place) return
    if (place.kind === 'list') { this.refresh(id); return }
    if (!this.live(id)) return
    if (place.kind === 'execution') {
      const exec = this.executionHandle(id)
      if (exec?.getSnapshot().status === 'ended') {
        this.closeLiveExecution(id)
        this.patch(id, { liveExecution: undefined })
      } else {
        exec?.refresh()
      }
    }
    if (!this.options.places.get(place.key)) this.show(id)
    else this.options.places.refresh(place.key, place.kind === 'execution' ? place.types : undefined, place.kind === 'execution' ? place.source : undefined)
  }
  /** Whether Refresh applies to the shown place: the list's view, or a page on a connected server. */
  placeRefreshable(id: string): boolean {
    const place = this.place(id)
    return !!place && (place.kind === 'list' ? this.refreshable(id) : this.live(id))
  }

  private presetFilters(preset: OperationsPreset): SsisOperationsFilters {
    const spec = operationsPresetSpecs[preset]
    return {
      ...spec.kinds ? { kinds: [...spec.kinds] } : {}, ...spec.statuses ? { statuses: [...spec.statuses] } : {},
      windowHours: this.values['integrationServices.operationsWindowHours'], limit: this.values['integrationServices.operationsLimit']
    }
  }

  private subscribeLive(state: SsisOperationsState): void {
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    // The list reads only while it is shown: a package or run page pauses it, as a hidden tab does, and Back resumes it.
    const handle = this.options.live.open({
      connectionId: state.connectionId!, source: operationsSource, args: operationsArgs(state.filters), probes: [{ probe: operationsProbe, intervalMs: this.intervalMs }]
    }, {
      ...owner, connectionId: () => this.live(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined,
      visible: () => owner.visible() && this.place(state.id)?.kind === 'list',
      subscribe: listener => { const stopOwner = owner.subscribe(listener), stopSelf = this.subscribe(listener); return () => { stopOwner(); stopSelf() } }
    })
    this.handles.set(state.id, handle)
    // The view's status decides the Pause, Refresh and Stop Operation keys (an ended view says why in place of its rows);
    // each sample's metrics are the tiles' counts.
    const stopWatch = handle.subscribe(() => this.publishContext())
    const ticks = handle.onTick(({ tick }) => {
      const sample = tick.samples.find(item => item.probe === operationsProbe)
      if (sample?.metrics) this.patch(state.id, { counts: [...sample.metrics] })
      if (sample && !sample.resorted) {
        const table = handle.table(operationsProbe, 0)
        const current = this.get(state.id)
        const fetched = this.fetchedFilters.get(state.id)
        if (table && current && (table.descriptor.truncated || table.descriptor.rowsAvailable >= (fetched?.limit ?? current.filters.limit))) {
          this.fetchedFilters.set(state.id, current.filters)
        }
      }
    })
    this.watches.set(state.id, () => { stopWatch(); ticks.dispose() })
    this.publishContext()
  }

  private syncLiveExecution(id: string): void {
    const state = this.get(id), place = state && currentPlace(state.trail)
    if (!state?.connectionId || !place || place.kind !== 'execution' || !this.live(id)) {
      this.closeLiveExecution(id)
      return
    }
    const runRead = this.options.places.run(place.key)
    const runModel = runRead?.model
    if (!runModel || !executionRunning(runModel.overview.status)) {
      this.closeLiveExecution(id)
      if (state.liveExecution) this.patch(id, { liveExecution: undefined })
      return
    }
    const existing = this.execViews.get(id)
    if (existing && existing.placeKey === place.key && existing.executionId === place.executionId) {
      if (existing.settledTriggered && !runRead.loading && runRead.error) {
        this.closeLiveExecution(id)
        if (state.liveExecution) this.patch(id, { liveExecution: undefined })
        return
      }
      if (existing.handle.getSnapshot().status !== 'ended' || existing.settledTriggered) return
    }
    this.closeLiveExecution(id)
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    const handle = this.options.live.open({
      connectionId: state.connectionId,
      source: executionLiveSource,
      args: executionLiveArgs(place.executionId, place.types, place.source),
      probes: [{ probe: executionLiveProbe, intervalMs: state.executionIntervalMs }]
    }, {
      ...owner,
      key: `ssis-execution:${state.id}:${place.key}`,
      connectionId: () => this.live(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined,
      visible: () => owner.visible() && this.place(state.id)?.key === place.key,
      subscribe: listener => { const stopOwner = owner.subscribe(listener), stopSelf = this.subscribe(listener); return () => { stopOwner(); stopSelf() } }
    })
    if (handle.getSnapshot().status === 'ended') {
      handle.dispose()
      if (state.liveExecution) this.patch(id, { liveExecution: undefined })
      return
    }
    const entry = {
      executionId: place.executionId,
      placeKey: place.key,
      handle,
      stop: () => {},
      fetchedTypes: place.types ? [...place.types] : undefined,
      fetchedSource: place.source,
      tickSeq: 0,
      tasksSeq: 0,
      flowsSeq: 0,
      countsSeq: 0,
      tasksDirty: true,
      flowsDirty: true,
      countsDirty: true,
      settledTriggered: false
    }
    const stopWatch = handle.subscribe(() => {
      if (this.execViews.get(id) === entry && handle.getSnapshot().status === 'ended') {
        const ended = handle.getSnapshot().ended
        if (!ended || ended.ended !== 'failed') {
          queueMicrotask(() => {
            if (this.execViews.get(id) === entry) {
              this.closeLiveExecution(id)
              this.patch(id, { liveExecution: undefined })
            }
          })
          return
        }
      }
      this.publishContext()
    })
    const ticks = handle.onTick(({ tick }) => {
      if (this.execViews.get(id) !== entry) return
      const sample = tick.samples.find(item => item.probe === executionLiveProbe)
      if (!sample) return
      const statusMap = new Map((sample.status ?? []).map(item => [item.id, item.value]))
      const num = (key: string, fallback = 0) => { const v = statusMap.get(key); return typeof v === 'number' ? v : fallback }
      const str = (key: string) => { const v = statusMap.get(key); return typeof v === 'string' && v.length > 0 ? v : undefined }
      const prev = this.get(id)?.liveExecution
      const settled = num('settled') === 1
      const overlay: LiveExecutionOverlay = {
        executionId: place.executionId,
        status: num('status', prev?.status ?? runModel.overview.status),
        started: str('started') ?? prev?.started,
        ended: str('ended'),
        stoppedBy: str('stoppedBy'),
        now: str('now') ?? prev?.now,
        totalRows: num('totalRows', prev?.totalRows ?? 0),
        errorCount: num('errors', prev?.errorCount ?? 0),
        warningCount: num('warnings', prev?.warningCount ?? 0),
        totalMessages: num('totalMessages', prev?.totalMessages ?? 0),
        truncated: num('truncated') === 1,
        tasksTruncated: num('tasksTruncated') === 1,
        settled,
        ...prev?.tasks ? { tasks: prev.tasks } : {},
        ...prev?.dataFlows ? { dataFlows: prev.dataFlows } : {},
        ...prev?.counts ? { counts: prev.counts } : {}
      }
      const tasksTable = handle.table(executionLiveProbe, 1)
      const dataFlowsTable = handle.table(executionLiveProbe, 2)
      const countsTable = handle.table(executionLiveProbe, 3)
      const tasksChanged = Boolean(tasksTable) && (entry.tasksDirty || sample.tables?.some(t => t.table === 1 && (!t.diff || t.diff.added + t.diff.removed + t.diff.changed > 0)) || !overlay.tasks)
      const flowsChanged = Boolean(dataFlowsTable) && (entry.flowsDirty || sample.tables?.some(t => t.table === 2 && (!t.diff || t.diff.added + t.diff.removed + t.diff.changed > 0)) || !overlay.dataFlows)
      const countsChanged = Boolean(countsTable) && (entry.countsDirty || sample.tables?.some(t => t.table === 3 && (!t.diff || t.diff.added + t.diff.removed + t.diff.changed > 0)) || !overlay.counts)
      if (!tasksChanged && !flowsChanged && !countsChanged) {
        // Advance tickSeq so any in-flight async table read from an earlier tick merges onto this newer status overlay rather than overwriting it.
        ++entry.tickSeq
        this.patch(id, { liveExecution: overlay })
      } else {
        const tickSeq = ++entry.tickSeq
        const tasksSeq = tasksChanged ? ++entry.tasksSeq : 0
        const flowsSeq = flowsChanged ? ++entry.flowsSeq : 0
        const countsSeq = countsChanged ? ++entry.countsSeq : 0
        if (tasksChanged) entry.tasksDirty = true
        if (flowsChanged) entry.flowsDirty = true
        if (countsChanged) entry.countsDirty = true
        const tasksRead = tasksChanged
          ? readRows(tasksTable!, ssisLimits.executionTasks).then(
              r => ({ ok: true as const, rows: parseTasksRows(r.rows) }),
              () => ({ ok: false as const })
            )
          : Promise.resolve(undefined)
        const flowsRead = flowsChanged
          ? readRows(dataFlowsTable!, ssisLimits.executionDataFlows).then(
              r => ({ ok: true as const, rows: parseDataFlowRows(r.rows) }),
              () => ({ ok: false as const })
            )
          : Promise.resolve(undefined)
        const countsRead = countsChanged
          ? readRows(countsTable!, 64).then(
              r => ({ ok: true as const, rows: parseCountRows(r.rows) }),
              () => ({ ok: false as const })
            )
          : Promise.resolve(undefined)
        void Promise.all([tasksRead, flowsRead, countsRead]).then(([tasksRes, flowsRes, countsRes]) => {
          if (this.execViews.get(id) !== entry) return
          const base = tickSeq === entry.tickSeq ? overlay : (this.get(id)?.liveExecution ?? overlay)
          if (base.executionId !== place.executionId) return
          let tasks = base.tasks
          let dataFlows = base.dataFlows
          let counts = base.counts
          if (tasksRes && entry.tasksSeq === tasksSeq) {
            if (tasksRes.ok) { entry.tasksDirty = false; tasks = tasksRes.rows }
            else entry.tasksDirty = true
          }
          if (flowsRes && entry.flowsSeq === flowsSeq) {
            if (flowsRes.ok) { entry.flowsDirty = false; dataFlows = flowsRes.rows }
            else entry.flowsDirty = true
          }
          if (countsRes && entry.countsSeq === countsSeq) {
            if (countsRes.ok) { entry.countsDirty = false; counts = countsRes.rows }
            else entry.countsDirty = true
          }
          this.patch(id, {
            liveExecution: {
              ...base,
              ...tasks ? { tasks } : {},
              ...dataFlows ? { dataFlows } : {},
              ...counts ? { counts } : {}
            }
          })
        })
      }
      if (settled && !entry.settledTriggered) {
        entry.settledTriggered = true
        handle.setProbe(executionLiveProbe, { paused: true })
        this.publishContext()
        const activePlace = this.place(id)
        if (activePlace?.kind === 'execution' && activePlace.key === place.key && this.live(id)) {
          this.options.places.refresh(activePlace.key, activePlace.types, activePlace.source)
        } else {
          this.closeLiveExecution(id)
          this.patch(id, { liveExecution: undefined })
        }
      }
    })
    const mutable = entry as { stop: () => void }
    mutable.stop = () => { stopWatch(); ticks.dispose(); handle.dispose() }
    this.execViews.set(id, entry)
    this.publishContext()
  }

  private closeLiveExecution(id: string): void {
    const view = this.execViews.get(id)
    if (!view) return
    this.execViews.delete(id)
    view.stop()
    this.publishContext()
  }

  private following(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      if (connectionId !== state.connectionId) {
        this.closeLiveExecution(state.id)
        this.stopRequests.delete(state.id)
        this.fetchedFilters.set(state.id, state.filters)
        this.patch(state.id, { connectionId, selected: undefined, confirm: undefined, stopping: [], liveExecution: undefined })
        // A Reconnect: the shown page reads again on the new connection (its kept read was the old one's).
        this.show(state.id)
      }
      else if (!this.live(state.id) && (state.selected || state.confirm || state.stopping.length)) {
        this.stopRequests.delete(state.id)
        this.patch(state.id, { selected: undefined, confirm: undefined, stopping: [] })
      }
      // A lost connection ends the pages' reads; they keep what they showed.
      if (!this.live(state.id)) {
        this.closeLiveExecution(state.id)
        this.options.places.stopReads(state.trail.places.map(place => place.key))
      }
    }
    this.publishContext()
  }

  /** How the document's view ended, when it failed: the document then shows why in place of its rows. A view that was
   *  disconnected, or is lost with the backend, is not ended this way (a Reconnect resumes it). */
  ended(id: string): SsisOperationsEnd | undefined {
    const snapshot = this.handles.get(id)?.getSnapshot()
    if (snapshot?.status !== 'ended' || (snapshot.ended ? snapshot.ended.ended !== 'failed' : !snapshot.error)) return undefined
    const code = snapshot.ended?.code ?? snapshot.error?.code
    const missing = code === 'CATALOG_MISSING'
    return { ...code ? { code } : {}, message: missing ? operationsText.noCatalog : snapshot.ended?.message ?? snapshot.error?.message ?? operationsText.failed, missing }
  }
  /** Refresh (and Retry) apply: to a running view, and to one that failed for a reason other than a missing catalog. */
  refreshable(id: string): boolean {
    if (!this.live(id)) return false
    const snapshot = this.handles.get(id)?.getSnapshot()
    if (!snapshot) return false
    if (snapshot.status !== 'ended') return true
    const end = this.ended(id)
    return !!end && !end.missing
  }
  /** Pause applies while the active view (list or live execution run page) runs: an ended or settling one reads nothing to pause. */
  pausable(id: string): boolean {
    const place = this.place(id)
    if (place?.kind === 'execution' && this.execViews.get(id)?.settledTriggered) return false
    const handle = place?.kind === 'execution' ? this.executionHandle(id) : this.handles.get(id)
    const status = handle?.getSnapshot().status
    return this.live(id) && status !== undefined && status !== 'ended'
  }

  // --- Filters ---------------------------------------------------------------------------------------------------------

  /** New filters: narrows held untruncated operations in memory when possible, else reads the window again under them. */
  setFilters(id: string, filters: SsisOperationsFilters, preset?: OperationsPreset): void {
    const state = this.get(id)
    if (!state) return
    this.patch(id, { filters, ...preset ? { preset } : {} })
    const handle = this.handles.get(id)
    if (!handle || !this.live(id)) {
      this.fetchedFilters.set(id, filters)
      return
    }
    const status = handle.getSnapshot().status
    const needsResubscribe = status === 'ended' || status === 'dormant'
    const fetched = this.fetchedFilters.get(id)
    const table = handle.table(operationsProbe, 0)
    const hasUntruncatedData = table !== undefined && !table.descriptor.truncated && table.descriptor.rowsAvailable < (fetched?.limit ?? state.filters.limit)
    const canRecompute = !needsResubscribe && !!fetched && hasUntruncatedData && operationsFiltersCovered(fetched, filters)
    if (!canRecompute) this.fetchedFilters.set(id, filters)
    handle.setArgs(operationsArgs(filters), !needsResubscribe && !canRecompute ? { refresh: true } : undefined)
    // A view that failed or went dormant reads nothing: new filters subscribe again with them.
    if (needsResubscribe) handle.refresh()
  }
  /** Filters changed by a chip, tile or field; nothing is sent when the args stay the same. */
  update(id: string, change: (filters: SsisOperationsFilters) => SsisOperationsFilters): void {
    const state = this.get(id)
    if (!state) return
    const next = change(state.filters)
    if (JSON.stringify(operationsArgs(next)) === JSON.stringify(operationsArgs(state.filters))) this.patch(id, { filters: next })
    else this.setFilters(id, next)
  }
  /** Clear filters: every kind and status, no names, the window and limit kept. */
  clearFilters(id: string): void { this.update(id, ({ windowHours, limit }) => ({ windowHours, limit })) }

  // --- The grid and its selection -----------------------------------------------------------------------------------------

  /** The document's grid mounted (or, with undefined, unmounted): its selection says which operation the verbs act on. */
  attachGrid(id: string, grid: LiveGrid | undefined): void {
    this.grids.get(id)?.stop()
    this.grids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.selectionChanged(id)), read: 0 }
    this.grids.set(id, entry)
    this.selectionChanged(id)
  }
  grid(id: string): LiveGrid | undefined { return this.grids.get(id)?.grid }

  private selectionChanged(id: string): void {
    const entry = this.grids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const key = snapshot.activeKey, row = snapshot.selection?.active.row, table = snapshot.table
    const current = this.get(id)?.selected
    if (key === undefined || row === undefined || !table || !/^\d+$/.test(key)) {
      if (current) this.patch(id, { selected: undefined })
      return
    }
    const operation = Number(key)
    // Until its cells are read the operation is known by id only: Stop Operation stays offered (a menu opened by the click
    // that chose the row must not find it greyed) and waits for the read before it decides.
    if (current?.id !== operation) this.patch(id, { selected: { id: operation, name: `operation ${operation}`, pending: true } })
    const read = ++entry.read
    entry.reading = table.handle.getWindow(row, 1, { colStart: 0, colEnd: 7, display: false }).then(window => {
      if (this.grids.get(id) !== entry || entry.read !== read || window.count < 1 || window.text[0] !== key) return
      const [, type, status, folder, project, name, object] = window.text
      const selected: SelectedOperation = {
        id: operation,
        type: operationTypeByLabel.get(type),
        status: operationStatusByLabel.get(status),
        name: name || object || `operation ${operation}`,
        ...folder ? { folder } : {},
        ...project ? { project } : {},
        ...name ? { package: name } : {}
      }
      const before = this.get(id)?.selected
      if (before?.id !== selected.id || before.pending || before.status !== selected.status || before.type !== selected.type || before.name !== selected.name
        || before.folder !== selected.folder || before.project !== selected.project || before.package !== selected.package) this.patch(id, { selected })
    }, onUnexpectedError)
  }

  // --- Verbs -------------------------------------------------------------------------------------------------------------

  /** Whether Stop Operation can act on the document's selected operation (list) or shown execution (run page) now. */
  stoppable(id: string): boolean {
    const state = this.get(id), place = this.place(id)
    if (!state?.connectionId || !this.live(id)) return false
    if (place?.kind === 'execution') {
      const status = state.liveExecution?.executionId === place.executionId
        ? state.liveExecution.status
        : this.options.places.run(place.key)?.model?.overview.status
      return status !== undefined && operationStoppable(executionOperationType, status) && !state.stopping.includes(place.executionId)
    }
    const selected = state.selected
    return !!selected && (selected.pending || operationStoppable(selected.type, selected.status)) && !state.stopping.includes(selected.id)
  }
  paused(id: string): boolean {
    const place = this.place(id)
    const handle = place?.kind === 'execution' ? this.executionHandle(id) : this.handles.get(id)
    return handle?.getSnapshot().pausedBy === 'user'
  }

  /** Whether Open can act on the selected operation: an execution (or a row whose cells are still being read), on a live view. */
  executionSelected(id: string): boolean {
    const state = this.get(id), selected = state?.selected
    return !!selected && !!state.connectionId && (selected.pending || selected.type === executionOperationType) && this.live(id) && this.place(id)?.kind === 'list'
  }
  /** The selected execution once its cells are read, with the connection to read it on; an operation of another type says why
   *  in the document's notice instead. */
  async selectedExecution(id: string): Promise<{ readonly connectionId: string; readonly executionId: number; readonly folder?: string; readonly project?: string; readonly package?: string } | undefined> {
    await this.grids.get(id)?.reading
    const state = this.get(id), selected = state?.selected
    if (!selected || selected.pending || !state.connectionId || !this.live(id)) return undefined
    if (selected.type !== executionOperationType) { this.patch(id, { notice: { tone: 'info', text: executionText.notExecution(selected.id) } }); return undefined }
    return {
      connectionId: state.connectionId,
      executionId: selected.id,
      ...selected.folder ? { folder: selected.folder } : {},
      ...selected.project ? { project: selected.project } : {},
      ...selected.package ? { package: selected.package } : {}
    }
  }

  /** Stop Operation on the selected operation (list) or shown execution (run page): asks first unless Tools › Options says not to. */
  async requestStop(id: string): Promise<void> {
    const place = this.place(id)
    if (place?.kind === 'execution') {
      const state = this.get(id)
      if (!state?.connectionId || !this.live(id) || state.stopping.includes(place.executionId)) return
      const runModel = this.options.places.run(place.key)?.model
      const status = state.liveExecution?.executionId === place.executionId ? state.liveExecution.status : runModel?.overview.status
      if (!operationStoppable(executionOperationType, status)) {
        this.patch(id, { notice: { tone: 'info', text: operationsText.notStoppable(place.executionId) } })
        return
      }
      const target: SelectedOperation = { id: place.executionId, type: executionOperationType, status, name: runModel?.overview.package ?? `Execution ${place.executionId}` }
      if (this.values['integrationServices.confirmStop']) this.patch(id, { confirm: target, notice: undefined })
      else void this.stop(id, target)
      return
    }
    await this.grids.get(id)?.reading
    const state = this.get(id)
    if (!state?.selected || state.selected.pending || !state.connectionId || !this.live(id) || state.stopping.includes(state.selected.id)) return
    if (!operationStoppable(state.selected.type, state.selected.status)) { this.patch(id, { notice: { tone: 'info', text: operationsText.notStoppable(state.selected.id) } }); return }
    if (this.values['integrationServices.confirmStop']) this.patch(id, { confirm: state.selected, notice: undefined })
    else void this.stop(id, state.selected)
  }
  /** The answer to Stop Operation's question: stop, or keep it running. Either way the grid has focus again. */
  answerStop(id: string, stop: boolean): void {
    const confirm = this.get(id)?.confirm
    if (!confirm) return
    this.patch(id, { confirm: undefined })
    if (stop) void this.stop(id, confirm)
    this.options.focus?.(id)
  }

  /** Whether an in-flight Stop Operation request for `operationId` can be cancelled from the UI. */
  canCancelStop(id: string | undefined, operationId: number): boolean {
    if (id === undefined || this.disposed) return false
    return !!this.stopRequests.get(id)?.has(operationId)
  }

  /** Cancels an in-flight Stop Operation request waiting on SSISDB locks; the backend answers with what happened. */
  cancelStop(id: string, operationId: number): void {
    if (this.disposed) return
    const requestId = this.stopRequests.get(id)?.get(operationId)
    if (requestId) this.cancel([requestId])
  }

  private async stop(id: string, operation: SelectedOperation): Promise<void> {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id) || state.stopping.includes(operation.id)) return
    const connectionId = state.connectionId, targetId = this.options.documents.get(id)?.targetId
    const generation = this.options.connections.getSnapshot().find(connection => connection.id === connectionId)?.generation
    const requestId = this.newId()
    let requests = this.stopRequests.get(id)
    if (!requests) this.stopRequests.set(id, requests = new Map())
    requests.set(operation.id, requestId)
    this.patch(id, { stopping: [...state.stopping, operation.id], notice: undefined })
    let result: ApiResult<SsisExecuteResult>
    try {
      result = await this.options.api.executeSsis({ connectionId: state.connectionId, requestId, action: { verb: 'stopOperation', operationId: operation.id } })
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : String(failure), code: 'BACKEND_ERROR' }
    }
    const active = this.stopRequests.get(id) === requests && requests.get(operation.id) === requestId
    if (requests.get(operation.id) === requestId) requests.delete(operation.id)
    if (requests.size === 0 && this.stopRequests.get(id) === requests) this.stopRequests.delete(id)
    const now = this.get(id)
    if (!now || !active || now.connectionId !== connectionId || this.options.documents.get(id)?.targetId !== targetId
      || this.options.connections.getSnapshot().find(connection => connection.id === connectionId)?.generation !== generation || !this.live(id)) return
    this.patch(id, { stopping: now.stopping.filter(item => item !== operation.id), notice: stopNotice(operation, result) })
    // The row turns Stopping, then Canceled, on its own from the live view; reading it now shows the change at once.
    if (result.ok && !result.value.error) {
      this.handles.get(id)?.refresh()
      this.execViews.get(id)?.handle.refresh()
    }
  }

  refresh(id: string): void { if (this.refreshable(id)) this.handles.get(id)?.refresh() }
  togglePause(id: string): void {
    const place = this.place(id)
    const handle = place?.kind === 'execution' ? this.executionHandle(id) : this.handles.get(id)
    if (handle && this.pausable(id)) handle.setUserPaused(!this.paused(id))
  }
  dismissNotice(id: string): void { if (this.get(id)?.notice) this.patch(id, { notice: undefined }) }
  /** Copy (with headers): the rows selected in the grid, as the results grid copies them. */
  async copy(id: string, headers: boolean): Promise<void> {
    const result = await this.grids.get(id)?.grid.copy(headers)
    if (result && !result.ok && result.code !== 'CANCELLED') this.patch(id, { notice: { tone: 'error', text: operationsText.copyFailed(result.error), code: result.code } })
  }

  /** Whether the document's server is connected, so its pages can read. */
  connected(id: string): boolean { return this.live(id) }
  private live(id: string): boolean {
    const connectionId = this.get(id)?.connectionId
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  /** Nothing to save: the document shows the catalog as it is. */
  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  /** Legacy server-name reassociation is refused; reconnect callers must supply durable identity. */
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  /** A Stop Operation the user confirmed still goes through when its document closes: only its answer is dropped. */
  closed(id: string): void {
    this.clearPendingLastRun(id)
    const keys = this.get(id)?.trail.places.map(place => place.key) ?? []
    this.options.places.keepOnly(new Set(), keys)
    this.targetBindings.forget(id)
    this.stopRequests.delete(id)
    this.closeLiveExecution(id)
    for (const key of [...this.execGridStates.keys()]) if (key.startsWith(`${id}:`)) this.execGridStates.delete(key)
    this.attachGrid(id, undefined)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.fetchedFilters.delete(id)
    this.gridStates.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
    this.publishContext()
  }

  dispose(): void {
    if (this.disposed) return
    // The app is closing: stops still on their way are withdrawn rather than left behind with nothing to say how they ended.
    const requests = [...this.stopRequests.values()].flatMap(map => [...map.values()])
    if (requests.length) this.cancel(requests)
    for (const id of Object.keys(this.getSnapshot().documents)) this.closed(id)
    for (const stop of [...this.pendingLastRuns.values()]) stop()
    this.pendingLastRuns.clear()
    this.disposed = true
    this.targetBindings.clear()
    this.registration.dispose()
    this.stopSettings()
    this.stopFollowing()
    this.stopPlaces()
    this.clearListeners()
    this.contextStore.clear()
  }

  // --- Internals ---------------------------------------------------------------------------------------------------------

  private patch(id: string, patch: Partial<SsisOperationsState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SsisOperationsState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: SsisOperationsState): void {
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
    this.publishContext()
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
  private publishContext(): void {
    const byDocument: Record<string, SsisOperationsKeys> = {}
    for (const id of Object.keys(this.getSnapshot().documents)) {
      const place = this.place(id)?.kind ?? 'list'
      const livePlace = place === 'list' || place === 'execution'
      byDocument[id] = {
        stoppable: livePlace && this.stoppable(id), paused: this.paused(id), refreshable: this.placeRefreshable(id), pausable: livePlace && this.pausable(id),
        place, canGoBack: this.canGoBack(id), canGoForward: this.canGoForward(id)
      }
    }
    const current = this.contextStore.getSnapshot().byDocument
    const same = Object.keys(byDocument).length === Object.keys(current).length
      && Object.entries(byDocument).every(([id, keys]) => (Object.keys(keys) as (keyof SsisOperationsKeys)[]).every(key => current[id]?.[key] === keys[key]))
    if (!same) this.contextStore.set({ byDocument })
  }
}

function executionLiveArgs(executionId: number, types?: readonly number[], source?: string): { executionId: number; types?: number[]; source?: string } {
  return {
    executionId,
    ...types?.length ? { types: [...types] } : {},
    ...source ? { source } : {}
  }
}

const cellBit = (value: string | null) => value === '1' || value?.toLowerCase() === 'true'
const cellInt = (value: string | null): number | undefined => {
  if (value === null || value === '') return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseTasksRows(rows: (string | null)[][]): SsisExecutionTask[] {
  return rows.map(row => {
    const durationMs = cellInt(row[4] ?? null)
    const percentComplete = cellInt(row[8] ?? null)
    return {
      path: row[0] ?? '',
      name: row[1] ?? '',
      ...row[2] ? { started: row[2] } : {},
      ...row[3] ? { ended: row[3] } : {},
      ...durationMs !== undefined ? { durationMs } : {},
      runs: cellInt(row[5] ?? null) ?? 0,
      failed: cellBit(row[6] ?? null),
      running: cellBit(row[7] ?? null),
      ...percentComplete !== undefined ? { percentComplete } : {}
    }
  })
}

function parseDataFlowRows(rows: (string | null)[][]): SsisExecutionDataFlow[] {
  return rows.map(row => ({
    task: row[1] ?? '',
    path: row[2] ?? '',
    sourceComponent: row[3] ?? '',
    destinationComponent: row[4] ?? '',
    rowsSent: cellInt(row[5] ?? null) ?? 0,
    buffers: cellInt(row[6] ?? null) ?? 0
  }))
}

function parseCountRows(rows: (string | null)[][]): { readonly type: number; readonly count: number }[] {
  return rows.map(row => ({
    type: cellInt(row[0] ?? null) ?? 0,
    count: cellInt(row[1] ?? null) ?? 0
  })).filter(row => row.type !== 0)
}

/** The tiles, in the catalogue's order. */
export const tiles = operationTiles
