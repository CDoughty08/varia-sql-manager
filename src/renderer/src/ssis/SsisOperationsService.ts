import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
// The Integration Services document (D-ssis 6.2): one document per connection that drills in place from the SSIS Catalog's
// operations, live (SSMS's Active Operations dialog and its All Executions, All Validations and All Operations reports), to a
// package's runs and one run's page (SSMS's Overview, All Messages and Execution Performance reports), with Back and Forward
// through every place visited. The backend keeps the operations window (the ssis.operations live source); this service owns
// each document's history, its filters, its live view (reading only while the list is shown), its grid's kept state, the
// selected operation, the tiles' counts and Stop Operation; SsisPlacesService reads the package and run pages. Failures are
// values in the snapshot; nothing throws into React.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ToastInput } from '../core/notifications'
import { displayText } from '../../../shared/explorer/refs'
import { placeRunTab } from '../services/run-tab-placement'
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
  canGoBack, canGoForward, currentPlace, keptKeys, pushPlace, startTrail, stepTrail, updatePlace, navigationLimits, type SsisExecutionPlace, type SsisPlace, type SsisPlaceTarget, type SsisTrail
} from '../../../shared/ssis/navigation'
import type { SsisPlacesService, SsisRunState } from './SsisPlacesService'
import type { SsisOperationsContextState, SsisOperationsKeys } from '../core/contextkeys'
import { onUnexpectedError } from '../core/errors'
import { findInWindows } from '../core/focus'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveGrid, LiveGridState } from '../live/LiveGrid'
import { documentOwner, isTransientResultError, type LiveHandle, type LiveService, type LiveTable } from '../live/LiveService'
import type { MenuTarget } from '../menus/targets'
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
export interface SelectedOperation {
  readonly id: number
  readonly type?: number
  readonly status?: number
  readonly name: string
  readonly pending?: true
  readonly expectedExecution?: { readonly folder: string; readonly project: string; readonly package: string }
}
/** The row a gesture chose, as opposed to one the grid moved to by itself. */
interface Intent {
  /** The revision the gesture was made on, while it is the one shown. */
  table?: object
  /** The chosen operation, once known. */
  key?: string
  /** The row whose operation is read from that revision, until `done`. */
  naming?: { readonly row: number; done: boolean }
  /** A preview that waits for the row's key: only that row, while `table` still shows. */
  pending?: { readonly table?: object; readonly row?: number; readonly delay: number; readonly again?: boolean }
}
interface StopTarget extends SelectedOperation {
  readonly connectionId: string
  readonly generation: number
  readonly placeKey: string
}
/** The most a verb asked for on a row waits for the row to be read again, before it says nothing rather than act late. */
const choiceReadMs = 2000
const samePath = (left: SelectedOperation['expectedExecution'], right: SelectedOperation['expectedExecution']) =>
  left?.folder === right?.folder && left?.project === right?.project && left?.package === right?.package
const sameOperation = (left: SelectedOperation | undefined, right: SelectedOperation) =>
  left?.id === right.id && left.type === right.type && left.name === right.name && samePath(left.expectedExecution, right.expectedExecution)
/** What a step left from, so the page it leads to takes the focus there: the same arrow, the run's own bar, or its rows. */
export type SsisStepFrom = 'older' | 'newer' | 'history' | 'rows'
/** A step that led here from another document, whose page went with the focus or still has it in another group. `source` is
 *  that document until this one has the focus: a focus in it after that is the user's, gone back there. */
export interface SsisArrival { readonly from: SsisStepFrom; readonly source?: string }
export interface SsisOperationsNotice { readonly tone: 'info' | 'error'; readonly text: string; readonly code?: string }
export interface SsisOperationsState {
  readonly id: string
  /** Dedicated tabs own just one execution. Only Operations owns a list subscription. */
  readonly fixedExecutionId?: number
  readonly preview?: SsisExecutionPlace
  readonly protected?: boolean
  readonly previewFocused?: boolean
  /** A narrow tab shows the list, not the preview in its place. It lasts while the same run is previewed, also while the tab is not drawn,
   *  until the user works in the preview of a wide tab. */
  readonly listShown?: boolean
  readonly missingPreview?: boolean
  readonly failedStreamKey?: string
  readonly connectionId?: string
  /** The connection's server, which a Reconnect must reach for the document to follow it. */
  readonly server: string
  /** The server as the document names it (its display name, else the server). */
  readonly label: string
  /** What opened it last (Active Operations, All Executions, …); the header subtitle follows the active kind and status filters. */
  readonly preset: OperationsPreset
  readonly filters: SsisOperationsFilters
  readonly selected?: SelectedOperation
  /** Operations a Stop Operation is on its way for. */
  readonly stopping: readonly number[]
  /** Stop Operation waits for the user's answer about this operation (Tools › Options › Ask before Stop Operation). */
  readonly confirm?: StopTarget
  /** The tiles' counts from the last sample, in the catalogue's tile order (null where the source has none yet). */
  readonly counts?: readonly (number | null)[]
  /** The places visited and the one shown: the list, a package's runs or a run's page. */
  readonly trail: SsisTrail
  /** Live telemetry overlay when the shown run page is actively streaming from `ssis.execution`. */
  readonly liveExecution?: LiveExecutionOverlay
  /** Current polling interval (ms) for the active live execution run page. */
  readonly executionIntervalMs: number
  /** Set by a step from another document until the page has taken its focus (`arrived`). */
  readonly arrival?: SsisArrival
}
/** How a document's view ended by failing: the catalog is missing (nothing to retry until one exists), or another failure
 *  that Refresh may get past, such as access granted since. */
export interface SsisOperationsEnd { readonly code?: string; readonly message: string; readonly missing: boolean }
export interface SsisOperationsSnapshot { readonly documents: Readonly<Record<string, SsisOperationsState>> }
export type { SsisOperationsContextState, SsisOperationsKeys }

function actionPlaceOf(state: SsisOperationsState): SsisPlace {
  const place = currentPlace(state.trail)
  return place.kind === 'list' && state.previewFocused && state.preview ? state.preview : place
}

export interface SsisOperationsServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'executeSsis' | 'cancelSsis'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe' | 'update'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  /** The editor groups: a document shown in any group is visible. */
  readonly groups?: EditorGroupService
  readonly notify?: (toast: ToastInput) => void
  readonly live: Pick<LiveService, 'open'>
  /** Reads the package and run pages. */
  readonly places: SsisPlacesService
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly settings: ExternalStore<{ readonly values: SettingsValues }>
  /** Focuses a document's grid (the app's DOM); tests leave it out. */
  readonly focus?: (id: string, options?: FocusOptions) => void
  readonly newId?: () => string
}

/** A page's first control that works: an arrow with no run known beside it is on the page, but leads nowhere. */
export const firstWorkingControl = '.document-actions button:not(:disabled, [aria-disabled="true"])'

/** Focuses a document's rows, or in a narrow tab whose list is hidden the way back to it. A page without either has its
 *  first control, unless one has the focus already; a page still being read takes it once it is (StepFocus). */
export function focusOperations(id: string, options?: FocusOptions): void {
  const document = `[data-ssis-operations="${CSS.escape(id)}"]`, grid = findInWindows(`${document} [role="grid"]`)
  if (grid?.getClientRects().length) return grid.focus(options)
  const picker = findInWindows(`.ssis-monitor:has(${document}) .ssis-preview-picker`)
  if (picker) return picker.focus(options)
  const page = findInWindows(`${document}:not([data-ssis-reading], :has(.skeleton))`), active = page?.ownerDocument.activeElement
  if (!active || !page.contains(active) || active.matches(':disabled')) page?.querySelector<HTMLElement>(firstWorkingControl)?.focus(options)
}

export const operationsText = {
  stopQuestion: (name: string) => `Stop ${name}? It stops after its current work.`,
  stoppingOperation: (id: number) => `Stopping operation ${id}…`,
  stopSent: (id: number) => `Stop Operation sent for operation ${id}. The catalog shows it Stopping until it ends.`,
  stopFailed: (message: string) => `Stop Operation failed: ${message}`,
  stopSkipped: (id: number) => `Stop Operation was not sent for #${id}. The selection, connection or operation state changed. Check the run and try again if needed.`,
  notStoppable: (id: number) => `Operation ${id} cannot be stopped: only an execution or validation that is running or pending can be.`,
  noCatalog: 'This server has no SSIS Catalog. Create it on the Integration Services Catalogs node, or connect to a server that has one, then open Operations again.',
  failed: 'Operations stopped reading the catalog.',
  disconnected: (server: string) => `${server} is not connected. Connect to it again to refresh these operations.`,
  resumeFirst: 'Resume first: a paused view reads nothing.',
  copyNothing: 'Select an operation first.',
  waitingFilters: 'Paused, filters apply on resume',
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
/** Counts cover every operation kind, even on All Executions or All Validations. */
export const tilePressed = (filters: SsisOperationsFilters, tile: OperationTile): boolean =>
  !filters.kinds?.length && sameSet(filters.statuses, tile.statuses) && (tile.lastHours === undefined || tile.lastHours === filters.windowHours)
/** Apply the tile's scope while keeping the user's name filters and row limit. Press again for every status. */
export function toggleTile(filters: SsisOperationsFilters, tile: OperationTile): SsisOperationsFilters {
  if (tilePressed(filters, tile)) return withoutStatuses(filters)
  const { kinds: _kinds, ...rest } = filters
  return { ...rest, statuses: [...tile.statuses], windowHours: tile.lastHours ?? filters.windowHours }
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
/** How many of the filters narrow anything beyond the window and limit. */
export const filterCount = (filters: SsisOperationsFilters): number =>
  [filters.kinds?.length, filters.statuses?.length, filters.folder, filters.project, filters.package, filters.caller].filter(Boolean).length
/** Whether any does, so Clear filters has something to do. */
export const filtered = (filters: SsisOperationsFilters): boolean => filterCount(filters) > 0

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
  private readonly runRegistration: Disposable
  private readonly opening = new Set<string>()
  // Several tabs can acquire the same identity after connections coalesce. Keep their order and pick the first live owner.
  private readonly fixedOwners = new Map<string, Set<string>>()
  private readonly runPackages = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private readonly pausedPlaces = new Set<string>()
  private readonly previews = new Map<string, Map<number, SsisExecutionPlace>>()
  private readonly intent = new Map<string, Intent>()
  private readonly choices = new Map<string, number>()
  private readonly selectionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly savedGrids = new Map<string, SsisRunState['grids']>()
  private readonly stopSettings: () => void
  private readonly stopFollowing: () => void
  private readonly stopPlaces: () => void
  private readonly handles = new Map<string, LiveHandle>()
  private readonly fetchedFilters = new Map<string, SsisOperationsFilters>()
  /** The args (LiveHandle.argsState) a change of filters was sent with, until the rows that answer them place the chosen one. */
  private readonly refiltered = new Map<string, number>()
  private readonly execViews = new Map<string, { readonly executionId: number; readonly placeKey: string; readonly handle: LiveHandle; readonly stop: () => void; fetchedTypes?: readonly number[]; fetchedSource?: string; tickSeq: number; tasksSeq: number; flowsSeq: number; countsSeq: number; tasksDirty: boolean; flowsDirty: boolean; countsDirty: boolean; settledTriggered: boolean }>()
  private readonly pendingLastRuns = new Map<string, () => void>()
  /** The live view of a run its document stepped from, kept until the next run is read: the page shows its rows meanwhile. */
  private readonly leftViews = new Map<string, { readonly placeKey: string; readonly handle: LiveHandle; readonly stop: () => void }>()
  private readonly execGridStates = new Map<string, LiveGridState>()
  private readonly gridStates = new Map<string, LiveGridState>()
  private readonly grids = new Map<string, { readonly grid: LiveGrid; readonly stop: () => void; read: number; reading?: Promise<void>; shown?: { readonly table?: object; readonly key?: string; readonly row?: number; readonly cleared: boolean } }>()
  // A stop outlives its initiating tab. Request IDs remain unique even across a reconnect.
  private readonly stopRequests = new Map<string, { connectionId: string; generation: number; targetId?: string; operationId: number }>()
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
    this.runRegistration = options.documents.registerProvider({
      kind: 'ssisExecution', saves: false, inSaveAll: false,
      save: () => this.save(), canClose: () => this.canClose(), revision: () => this.revision(),
      focus: id => this.focus(id), closed: id => this.closed(id), follows: () => false,
      canFollowTarget: (id, target) => this.canFollowTarget(id, target),
      coalesceTarget: (id, from, to) => this.coalesceTarget(id, from, to)
    })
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
        for (const id of this.handles.keys()) this.update(id, filters => ({ ...filters, limit }))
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
    const place = this.detailPlace(id)
    const view = this.execViews.get(id)
    return place?.kind === 'execution' && view && view.placeKey === place.key && view.executionId === place.executionId ? view.handle : undefined
  }
  /** The live view of the run at `placeKey`, which the document has just stepped from, while the next run is read. */
  leftHandle(id: string, placeKey: string): LiveHandle | undefined {
    const view = this.leftViews.get(id)
    return view?.placeKey === placeKey ? view.handle : undefined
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
    const fixed = this.fixedOwner(connectionId, executionId)
    if (fixed) { this.options.documents.activate(fixed.id); return fixed.id }
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'execution', executionId })
    this.options.documents.activate(id)
    return id
  }
  private fixedOwner(connectionId: string, executionId: number): SsisOperationsState | undefined {
    const ids = this.fixedOwners.get(`${connectionId}:${executionId}`)
    if (ids) for (const id of ids) if (this.live(id)) return this.get(id)
  }

  private indexOwner(before?: SsisOperationsState, after?: SsisOperationsState): void {
    if (before?.connectionId === after?.connectionId && before?.fixedExecutionId === after?.fixedExecutionId) return
    if (before?.connectionId && before.fixedExecutionId) {
      const key = `${before.connectionId}:${before.fixedExecutionId}`
      const ids = this.fixedOwners.get(key)
      if (ids?.delete(before.id) && !ids.size) this.fixedOwners.delete(key)
    }
    if (after?.connectionId && after.fixedExecutionId) {
      const key = `${after.connectionId}:${after.fixedExecutionId}`
      const ids = this.fixedOwners.get(key) ?? new Set<string>()
      ids.add(after.id)
      this.fixedOwners.set(key, ids)
    }
  }

  /** History stays in Operations when the same execution has a dedicated owner. */
  shadowed(id: string): boolean {
    const state = this.get(id), place = this.detailPlace(id)
    if (!state || place?.kind !== 'execution') return false
    if (state.connectionId) {
      const owner = this.fixedOwner(state.connectionId, place.executionId)
      if (owner && owner.id !== id) return true
    }
    if (this.live(id)) return false
    // While disconnected, keep shadowing an execution whose standalone tab is still open on the same target (preferring a live owner, then first-opened order).
    const peers = Object.values(this.getSnapshot().documents).filter(other =>
      other.fixedExecutionId === place.executionId
      && !!this.options.documents.get(other.id) && this.targetBindings.sameTarget(id, other.id))
    const owner = peers.find(other => this.live(other.id)) ?? peers[0]
    return !!owner && owner.id !== id
  }

  canOpenTab(id: string): boolean {
    if (!this.live(id) || this.get(id)?.fixedExecutionId) return false
    return this.actionPlace(id)?.kind === 'execution' || this.executionSelected(id)
  }

  async openSelectedTab(id: string, beside = false): Promise<void> {
    if (!this.canOpenTab(id)) return
    const state = this.get(id)!, place = this.actionPlace(id)!
    let target = place.kind === 'execution' ? place.executionId : undefined
    if (!state.connectionId) return
    if (place.kind === 'list') {
      const selected = await this.selectedExecution(id)
      if (!selected || selected.connectionId !== state.connectionId || (state.selected && selected.executionId !== state.selected.id)
        || this.actionPlace(id)?.key !== place.key || this.options.documents.getSnapshot().activeId !== id) return
      target = selected.executionId
    }
    if (!target) return
    this.lead(id, this.openRunTab(state.connectionId, target, beside ? id : undefined), 'rows')
  }

  /** One transient tab per execution on an authenticated connection. Never repurpose another run's tab. */
  openRunTab(connectionId: string, executionId: number, beside?: string): string {
    if (this.disposed || !isExecutionId(executionId)) throw new Error('Choose a valid SSIS execution.')
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!connection) throw new Error('Connect to the server first.')
    const existing = this.fixedOwner(connectionId, executionId)
    const create = () => this.createRunTab(connection, executionId)
    const activate = (id: string) => this.options.documents.activate(id)
    if (!beside) {
      if (!existing) return create()
      activate(existing.id)
      return existing.id
    }
    const source = this.actionPlace(beside)
    const valid = () => {
      const state = this.get(beside)
      const sameSource = !!source && (this.actionPlace(beside)?.key === source.key
        || (source.kind === 'execution' && this.place(beside)?.kind === 'list' && state?.preview?.key === source.key && state.preview.executionId === executionId))
      return sameSource && state?.connectionId === connectionId && this.live(beside)
        && (source.kind !== 'list' || state.selected?.id === executionId)
        && this.options.connections.getSnapshot().some(c => c.id === connectionId && c.generation === connection.generation)
    }
    if (!valid()) throw new Error('The selected execution changed. Select it again.')
    const id = placeRunTab({ groups: this.options.groups, sourceId: beside, existingId: existing?.id, create, activate, valid, notify: this.options.notify })
    // Opened from the list, which the user goes on choosing from: another run's preview must not take its place once the split makes the group narrow.
    if (source?.kind === 'list') this.showList(beside, true)
    return id
  }

  private createRunTab(connection: LiveConnection, executionId: number): string {
    const key = JSON.stringify([this.options.targetIdOf?.(connection.id) ?? connection.id, executionId])
    if (this.opening.has(key)) throw new Error('This execution is already opening.')
    this.opening.add(key)
    try {
      const label = connection.displayName || connection.server
      const previous = this.documentFor(connection.id)
      const source = previous && this.detailPlace(previous.id)
      const original = source?.kind === 'execution' && source.executionId === executionId ? source : undefined
      const place = { kind: 'execution' as const, executionId, ...original, key: this.newId() }
      const document = this.options.documents.openCustom('ssisExecution', `Execution ${executionId} - ${label}`, connection.id, 'SSISDB')
      this.targetBindings.bind(document.id, connection.id)
      this.generations.set(document.id, connection.generation)
      const state: SsisOperationsState = {
        id: document.id, fixedExecutionId: executionId, connectionId: connection.id, server: connection.server, label,
        preset: 'executions', filters: this.presetFilters('executions'), stopping: [], trail: { places: [place], at: 0 },
        liveExecution: original && previous?.liveExecution?.executionId === executionId ? previous.liveExecution : undefined,
        executionIntervalMs: original ? previous!.executionIntervalMs : liveProbes[executionLiveProbe].intervalMs.default
      }
      if (previous && original && (this.pausedPlaces.has(original.key) || this.executionHandle(previous.id)?.getSnapshot().pausedBy === 'user')) this.pausedPlaces.add(place.key)
      this.put(state)
      if (previous && original && this.detailPlace(previous.id)?.key === original.key) {
        this.closeLiveExecution(previous.id)
        this.patch(previous.id, { liveExecution: undefined })
        const gridKey = `${previous.id}:${original.key}`
        const grid = this.execGridStates.get(gridKey)
        if (grid) this.execGridStates.set(`${document.id}:${place.key}`, { ...grid })
        this.options.places.transferRun(original.key, place.key)
        this.sizeAgain(document.id, place.key)
      }
      if (previous) {
        const stale = previous.trail.places.filter(item => item.kind === 'execution' && item.executionId === executionId)
        this.options.places.keepOnly(new Set(), stale.map(item => item.key))
      }
      this.syncStops()
      this.show(document.id)
      return document.id
    } finally {
      this.opening.delete(key)
    }
  }

  /** A package's runs in its connection's document. */
  openPackage(connectionId: string, folder: string, project: string, name: string): string {
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'package', folder, project, package: name })
    this.options.documents.activate(id)
    return id
  }
  /** Side-by-side comparison of two executions in its connection's document; `source` is the document that asked, if one did. */
  openCompare(connectionId: string, leftExecutionId: number, rightExecutionId: number, source?: string): string {
    if (!isExecutionId(leftExecutionId) || !isExecutionId(rightExecutionId)) {
      throw new Error('SSIS execution ids must be positive integers.')
    }
    const id = this.ensure(connectionId)
    this.go(id, { kind: 'compare', leftExecutionId, rightExecutionId })
    this.options.documents.activate(id)
    return source ? this.lead(source, id, 'rows') : id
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
      this.options.places.showPackage(place.key, state.connectionId, place.folder, place.project, place.package, { generation: this.generations.get(id), forceRefresh: true })
    }
    const generation = this.generations.get(id)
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
      if (read.error || !this.live(id) || this.options.documents.getSnapshot().activeId !== id
        || read.connectionId !== connectionId || this.generations.get(id) !== generation) return true
      const newest = read.model?.runs[0]
      if (newest) this.go(id, { kind: 'execution', executionId: newest.id })
      else if (read.model) this.tell(id, 'info', operationsText.noRuns(name))
      return true
    }
    unsubscribe = this.options.places.subscribe(() => { try { settle() } catch (failure) { onUnexpectedError(failure) } })
    this.pendingLastRuns.set(id, cancel)
    settle()
    return id
  }

  private documentFor(connectionId: string): SsisOperationsState | undefined {
    return Object.values(this.getSnapshot().documents).find(state => !state.fixedExecutionId && state.connectionId === connectionId && this.live(state.id))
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
    this.generations.set(document.id, connection.generation)
    const state: SsisOperationsState = {
      id: document.id, connectionId: connection.id, server: connection.server, label, preset, filters: this.presetFilters(preset),
      stopping: [], trail: startTrail(this.newId()), executionIntervalMs: liveProbes[executionLiveProbe].intervalMs.default
    }
    this.put(state)
    this.fetchedFilters.set(document.id, state.filters)
    this.subscribeLive(state)
    this.syncStops()
    return document.id
  }

  // --- Places and history ------------------------------------------------------------------------------------------------

  /** A preview belongs to the list, outside Back/Forward. The list retains its own selection and commands. */
  detailPlace(id: string): SsisPlace | undefined {
    const place = this.place(id)
    return place?.kind === 'list' ? this.get(id)?.preview ?? place : place
  }

  protect(id: string): void {
    const state = this.get(id)
    if (state && !state.fixedExecutionId && !state.protected) this.patch(id, { protected: true })
  }

  /** Only the original, untouched launch view may follow another foreground launch. */
  openLaunched(connectionId: string, executionId: number): string {
    if (!isExecutionId(executionId)) throw new Error('Choose a valid SSIS execution.')
    const existing = this.documentFor(connectionId)
    if (this.fixedOwner(connectionId, executionId) || (existing &&
      (existing.protected || existing.preset !== 'executions' || this.place(existing.id)?.kind !== 'list'
        || existing.confirm || this.paused(existing.id) || this.ended(existing.id)
        || JSON.stringify(existing.filters) !== JSON.stringify(this.presetFilters('executions'))))) {
      return this.openRunTab(connectionId, executionId)
    }
    const id = existing?.id ?? this.ensure(connectionId)
    this.preview(id, executionId, false)
    this.options.documents.activate(id)
    this.refresh(id)
    return id
  }

  /** Capture a user gesture, never a grid's automatic first cell or replacement after a swap. `again`: it asks for its row's
   *  preview even if that run is the one previewed, behind the list a narrow tab shows; other gestures there keep the list. */
  choosePreview(id: string, gesture: 'keyboard' | 'click' | 'context' = 'keyboard', again = false): void {
    this.protect(id)
    const entry = this.grids.get(id)
    const table = entry?.grid.getSnapshot().table
    if (!entry || !table) return
    const serial = (this.choices.get(id) ?? 0) + 1
    this.choices.set(id, serial)
    this.intent.set(id, { table })
    this.publishContext()
    clearTimeout(this.selectionTimers.get(id))
    // The gesture chose the operation the grid had active once it handled it, and no other: a refresh in the meantime keeps
    // the choice only while that operation is still the active one (selectionChanged cancels it otherwise).
    this.selectionTimers.set(id, setTimeout(() => {
      this.selectionTimers.delete(id)
      const guard = this.intent.get(id)
      if (this.grids.get(id) !== entry || this.choices.get(id) !== serial || !guard) return
      const now = entry.grid.getSnapshot(), row = now.selection?.active.row
      if (row !== undefined && gesture !== 'context' && this.get(id)?.preset === 'executions')
        guard.pending = { table: now.table, row, delay: gesture === 'click' ? 90 : 350, again }
      this.selectionChanged(id)
    }, 0))
  }

  /** A press on a row ended as a click. Only the run previewed waits for that: its press may still become a selection of cells. */
  clickedRow(id: string): void {
    const state = this.get(id), key = this.grids.get(id)?.grid.getSnapshot().activeKey
    if (!state?.preview || !state.listShown || (key !== undefined && key !== String(state.preview.executionId))) return
    this.choosePreview(id, 'click', true)
  }

  private schedulePreview(id: string, expected: string, delay: number, again = false): void {
    const entry = this.grids.get(id)
    const serial = this.choices.get(id)
    if (!entry || !serial) return
    clearTimeout(this.selectionTimers.get(id))
    // Chosen while its own tab showed it, the run previewed already has nothing to open here, not even if that tab closes meanwhile.
    if (this.shadowed(id) && String(this.get(id)?.preview?.executionId) === expected) return
    this.selectionTimers.set(id, setTimeout(() => {
      this.selectionTimers.delete(id)
      if (this.grids.get(id) !== entry || entry.grid.getSnapshot().activeKey !== expected || this.choices.get(id) !== serial) return
      void this.selectedExecution(id, true).then(target => {
        if (target && String(target.executionId) === expected && this.choices.get(id) === serial && this.grids.get(id) === entry && this.get(id)?.preset === 'executions') {
          this.preview(id, target.executionId)
          if (again && !this.shadowed(id)) this.showList(id, false)
        }
        // A refresh can retire the rows before the row is read: the next revision reads it again for the same choice.
        const guard = this.intent.get(id)
        if (!target && !this.get(id)?.selected && guard?.key === expected && this.choices.get(id) === serial && this.grids.get(id) === entry)
          guard.pending = { delay: 0, again }
      }).catch(onUnexpectedError)
    }, delay))
  }

  preview(id: string, executionId: number, manual = true): void {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id) || this.place(id)?.kind !== 'list' || !isExecutionId(executionId)) return
    if (manual) this.protect(id)
    if (state.preview?.executionId === executionId) return
    let cache = this.previews.get(id)
    if (!cache) this.previews.set(id, cache = new Map())
    const place = cache.get(executionId) ?? { kind: 'execution' as const, executionId, key: this.newId() }
    cache.delete(executionId)
    cache.set(executionId, place)
    while (cache.size > navigationLimits.places) {
      const oldest = cache.values().next().value!
      cache.delete(oldest.executionId)
      this.options.places.keepOnly(new Set(), [oldest.key])
      this.execGridStates.delete(`${id}:${oldest.key}`)
      this.savedGrids.delete(oldest.key)
      this.pausedPlaces.delete(oldest.key)
    }
    this.closeLiveExecution(id)
    this.sizeAgain(id, place.key)
    const old = state.preview
    this.patch(id, { preview: place, missingPreview: false, liveExecution: undefined, failedStreamKey: undefined })
    this.syncStops()
    // Keep a few recently visited final snapshots. A running, failed or pending read is never
    // reused as a settled one. The longer navigation history retains only the user's grid state.
    if (old) {
      const read = this.options.places.run(old.key)
      if (!read?.model || read.loading || read.error || read.gone || executionRunning(read.model.overview.status)) this.releaseRun(old.key)
    }
    for (const stale of [...cache.values()].slice(0, -navigationLimits.kept)) {
      if (this.options.places.run(stale.key)) this.releaseRun(stale.key)
    }
    this.show(id)
  }

  previewNote(id: string): string | undefined {
    const state = this.get(id)
    if (!state?.preview) return
    const { filters, preview } = state
    const read = this.options.places.run(preview.key)
    if (read?.gone) return 'Unavailable'
    const overview = read?.model?.overview
    const status = state.liveExecution?.status ?? overview?.status
    if (filters.kinds?.length && !filters.kinds.includes('execution')) return 'Outside current filters'
    if (status !== undefined && filters.statuses?.length && !filters.statuses.includes(status)) return 'Outside current filters'
    if (overview && (['folder', 'project', 'package', 'caller'] as const).some(key => {
      const expected = filters[key]?.toLowerCase(), actual = overview[key]?.toLowerCase()
      return expected && actual && !(filters.prefix && key !== 'caller' ? actual.startsWith(expected) : actual === expected)
    })) return 'Outside current filters'
    const table = this.handles.get(id)?.table(operationsProbe)
    const at = table?.tracked?.keys?.indexOf(String(preview.executionId)) ?? -1
    if (state.missingPreview || (table && (!table.descriptor.rowsAvailable || (at >= 0 && table.tracked?.rows[at] === -1)))) return 'Not in current results'
    return undefined
  }

  closePreview(id: string): void {
    const place = this.get(id)?.preview
    this.detachPreview(id)
    if (place) this.releaseRun(place.key)
  }

  /** The chosen row stays chosen, but the preview still to come of it does not open. */
  cancelPreviewChoice(id: string): void {
    this.choices.set(id, (this.choices.get(id) ?? 0) + 1)
    clearTimeout(this.selectionTimers.get(id))
    this.selectionTimers.delete(id)
    const gesture = this.intent.get(id)
    if (gesture) gesture.pending = undefined
  }

  private detachPreview(id: string): void {
    this.cancelPreviewChoice(id)
    const place = this.get(id)?.preview
    if (!place) return
    this.protect(id)
    this.closeLiveExecution(id)
    this.patch(id, { preview: undefined, previewFocused: false, liveExecution: undefined, failedStreamKey: undefined })
    this.syncStops()
  }

  private updateRun(id: string, state: SsisOperationsState, next: SsisExecutionPlace): void {
    if (state.preview?.key === next.key) {
      this.previews.get(id)?.set(next.executionId, next)
      this.patch(id, { preview: next, protected: true })
    } else this.patch(id, { trail: updatePlace(state.trail, () => next) })
  }

  private releaseRun(key: string): void {
    const read = this.options.places.run(key)
    if (read) this.savedGrids.set(key, read.grids)
    this.options.places.keepOnly(new Set(), [key])
  }

  openMonitor(connectionId: string): string {
    const id = this.ensure(connectionId)
    this.options.documents.activate(id)
    return id
  }

  /** The target of a command, including the preview only when the user has focused it. */
  actionPlace(id: string): SsisPlace | undefined {
    const state = this.get(id)
    return state && actionPlaceOf(state)
  }

  focusPreview(id: string, previewFocused: boolean, user = true): void {
    const state = this.get(id)
    if (!state?.preview || !!state.previewFocused === previewFocused || state.confirm) return
    // Working in the preview beside the list takes back an earlier choice of the list: a tab made narrow then keeps the preview, and the focus in it.
    this.patch(id, { previewFocused, ...user ? { protected: true } : {}, ...user && previewFocused ? { listShown: undefined } : {} })
    this.syncStops()
  }

  /** Whether a narrow tab shows its list while a run is previewed. */
  showList(id: string, shown: boolean): void {
    const state = this.get(id)
    if (state?.preview && !!state.listShown !== shown) this.patch(id, { listShown: shown || undefined })
  }

  /** The place the document shows. */
  place(id: string): SsisPlace | undefined { const state = this.get(id); return state ? currentPlace(state.trail) : undefined }
  canGoBack(id: string): boolean { const state = this.get(id); return !!state && canGoBack(state.trail) }
  canGoForward(id: string): boolean { const state = this.get(id); return !!state && canGoForward(state.trail) }
  /** Offline Operations can walk its local history. A fixed tab must open or activate a connected document. */
  canNavigate(id: string): boolean {
    const state = this.get(id)
    return !!state && (!state.fixedExecutionId || this.live(id))
  }

  /** The document a step of `source` led to takes over its focus, unless it is the same one. */
  private lead(source: string, id: string, from: SsisStepFrom): string {
    if (id !== source) this.patch(id, { arrival: { from, source } })
    return id
  }
  /** The document holds the focus a step from another brought, until its page has something to take it. */
  held(id: string): void {
    const arrival = this.get(id)?.arrival
    if (arrival?.source !== undefined) this.patch(id, { arrival: { from: arrival.from } })
  }
  /** The page has taken the focus a step from another document brought, or the user has gone elsewhere. */
  arrived(id: string): void {
    if (this.get(id)?.arrival) this.patch(id, { arrival: undefined })
  }

  /** Go to a place: a new step after the shown one (the steps ahead are dropped); the place shown already stays as it is.
   *  Returns the document that shows it: a run's own tab leads to others, and so does a run that has one. */
  go(id: string, target: SsisPlaceTarget, from: SsisStepFrom = 'rows'): string {
    const state = this.get(id)
    if (!state) return id
    if (state.fixedExecutionId) {
      if (!state.connectionId || !this.canNavigate(id)) return id
      if (target.kind === 'execution') return this.lead(id, this.openRunTab(state.connectionId, target.executionId), from)
      if (target.kind === 'package') return this.lead(id, this.openPackage(state.connectionId, target.folder, target.project, target.package), from)
      if (target.kind === 'compare') return this.openCompare(state.connectionId, target.leftExecutionId, target.rightExecutionId, id)
      const list = this.ensure(state.connectionId)
      this.go(list, target)
      this.options.documents.activate(list)
      return this.lead(id, list, from)
    }
    let preview: SsisExecutionPlace | undefined
    if (target.kind === 'execution' && state.connectionId && this.live(id)) {
      const owner = this.fixedOwner(state.connectionId, target.executionId)
      if (owner) { this.options.documents.activate(owner.id); return this.lead(id, owner.id, from) }
      // A new history entry can take ownership of the preview itself, including its in-flight read,
      // grid state, filters and live stream. Back and Forward keep their own places.
      if (state.preview?.executionId === target.executionId) {
        const read = this.options.places.run(state.preview.key)
        if (read?.connectionId === state.connectionId && read.generation === this.generations.get(id)
          && read.executionId === target.executionId && !read.error && !read.gone
          && (read.model ? read.model.overview.id === target.executionId : read.loading)) preview = state.preview
      }
    }
    const { trail } = pushPlace(state.trail, preview ?? target, preview?.key ?? this.newId())
    if (trail === state.trail) this.show(id)
    else this.moved(id, trail)
    return id
  }
  /** Back (-1) or Forward (1) one step. */
  step(id: string, delta: -1 | 1): void {
    const state = this.get(id)
    const trail = state && stepTrail(state.trail, delta)
    if (trail) this.moved(id, trail)
  }
  /** The run page's event chips or task changed: the shown step remembers them, filtering in memory when untruncated or rereading otherwise. */
  setRunFilters(id: string, change: { readonly types?: readonly number[] | null; readonly source?: string | null }): void {
    const state = this.get(id), place = this.detailPlace(id)
    if (!state || place?.kind !== 'execution' || this.shadowed(id)) return
    // undefined keeps what the place had; null clears it (All, or every task).
    const types = change.types === undefined ? place.types : change.types ?? undefined
    const source = change.source === undefined ? place.source : change.source ?? undefined
    const next: SsisPlace = { kind: 'execution', key: place.key, executionId: place.executionId, ...types ? { types } : {}, ...source ? { source } : {}, ...place.view ? { view: place.view } : {} }
    const execView = this.execViews.get(id)
    const execHandle = execView && !execView.settledTriggered ? this.executionHandle(id) : undefined
    if (execHandle && execView) {
      this.updateRun(id, state, next)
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
    this.updateRun(id, state, next)
    if (!local && this.live(id)) {
      this.options.places.refresh(place.key, next.types, next.source)
    }
  }
  /** The run page's Messages (undefined), Data Flows or Details, kept by its step; nothing is read again. */
  setRunView(id: string, view: 'details' | 'dataFlows' | undefined): void {
    const state = this.get(id), place = this.detailPlace(id)
    if (!state || place?.kind !== 'execution' || place.view === view) return
    const { view: _view, ...rest } = place
    this.updateRun(id, state, view ? { ...rest, view } : rest)
  }

  private moved(id: string, trail: SsisTrail): void {
    const state = this.get(id)
    if (!state) return
    this.clearPendingLastRun(id)
    this.protect(id)
    const openingPreview = state.preview && currentPlace(trail).key === state.preview.key
    if (state.preview) {
      this.cancelPreviewChoice(id)
      if (openingPreview) this.previews.get(id)?.delete(state.preview.executionId)
    }
    if (openingPreview) this.sizeAgain(id, state.preview!.key)
    else this.closeLiveExecution(id, currentPlace(trail).kind === 'execution')
    const before = state.trail.places.map(place => place.key)
    this.patch(id, {
      trail, confirm: undefined, preview: undefined, previewFocused: false, missingPreview: false,
      ...openingPreview ? {} : { liveExecution: undefined, failedStreamKey: undefined }
    })
    // A run open in its own tab is not read here.
    if (this.shadowed(id)) this.closeLiveExecution(id)
    this.syncStops()
    // Places far from the shown one, or no longer in the history, give up what they read.
    this.options.places.keepOnly(keptKeys(trail), before)
    const remaining = new Set(trail.places.map(item => item.key))
    for (const key of before) if (!remaining.has(key)) {
      this.savedGrids.delete(key)
      this.pausedPlaces.delete(key)
      this.execGridStates.delete(`${id}:${key}`)
    }
    // Compare synchronously seeds each finished side from the same generation before starting its reads.
    try { this.show(id) }
    finally { if (state.preview && !openingPreview) this.releaseRun(state.preview.key) }
  }
  /** The shown place reads what it needs: a package's runs or a run's page, unless its read is kept; the list is live. */
  private show(id: string): void {
    const state = this.get(id), place = this.detailPlace(id)
    if (!state?.connectionId || !place || !this.live(id) || this.shadowed(id)) return
    if (place.kind === 'execution') {
      // LiveService owns the user's pause and dormancy settings through documentOwner.visible.
      this.options.places.showRun(place.key, state.connectionId, place.executionId, place.types, place.source, this.generations.get(id), this.savedGrids.get(place.key))
      this.savedGrids.delete(place.key)
      this.syncLiveExecution(id)
    } else if (place.kind === 'package') {
      this.options.places.showPackage(place.key, state.connectionId, place.folder, place.project, place.package, { generation: this.generations.get(id) })
    } else if (place.kind === 'compare') {
      this.options.places.showCompare(place.key, state.connectionId, place.leftExecutionId, place.rightExecutionId, this.generations.get(id))
    }
  }
  /** Refresh (F5): the shown place reads again (the list's live view, or the page's read + live execution view). */
  refreshPlace(id: string): void {
    const place = this.actionPlace(id)
    if (!place || (place.kind !== 'list' && this.shadowed(id))) return
    if (place.kind === 'list') { this.refresh(id); return }
    if (!this.live(id)) return
    if (place.kind === 'execution') {
      if (this.get(id)?.failedStreamKey === place.key) this.patch(id, { failedStreamKey: undefined })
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
    const place = this.actionPlace(id)
    return !!place && (place.kind === 'list' ? this.refreshable(id) : !this.shadowed(id) && this.live(id))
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

  /** Tab labels depend on the package and the set of tabs with the same connection label and run ID. */
  private namePeers(state: SsisOperationsState): void {
    const peers = Object.values(this.getSnapshot().documents).filter(item =>
      item.label === state.label && item.fixedExecutionId === state.fixedExecutionId)
    const counts = new Map<string, number>(), seen = new Map<string, number>()
    for (const peer of peers) counts.set(peer.server, (counts.get(peer.server) ?? 0) + 1)
    for (const peer of peers) {
      const ordinal = (seen.get(peer.server) ?? 0) + 1
      seen.set(peer.server, ordinal)
      const packageName = this.runPackages.get(peer.id)
      const document = this.options.documents.get(peer.id)
      if (!packageName || !document) continue
      const server = peers.length === 1 ? peer.label : counts.get(peer.server) === 1 ? peer.server : `${peer.server} (${ordinal})`
      const name = `${displayText(packageName)} #${peer.fixedExecutionId} - ${displayText(server)}`
      if ((document.baseName ?? document.name) !== name) this.options.documents.update(peer.id, { name })
    }
  }

  private syncLiveExecution(id: string): void {
    const state = this.get(id), place = this.detailPlace(id)
    if (!state?.connectionId || !place || place.kind !== 'execution' || !this.live(id) || this.shadowed(id)) {
      this.closeLiveExecution(id)
      return
    }
    const page = this.options.places.run(place.key)
    const runRead = page?.generation === this.generations.get(id) ? page : undefined
    const runModel = runRead?.model
    const question = state.confirm
    if (question?.placeKey === place.key && (!runModel || runRead.connectionId !== question.connectionId || runModel.overview.id !== question.id
      || !samePath(question.expectedExecution, runModel.overview))) {
      this.patch(id, { confirm: undefined })
      this.stopSkipped(id, question.id)
    }
    if (runModel && runRead.connectionId === state.connectionId && runModel.overview.id === state.fixedExecutionId
      && this.runPackages.get(id) !== runModel.overview.package) {
      this.runPackages.set(id, runModel.overview.package)
      this.namePeers(state)
    }
    if (!runModel || runRead?.connectionId !== state.connectionId || runModel.overview.id !== place.executionId || !executionRunning(runModel.overview.status)) {
      // A run still being read leaves the one stepped from on the page.
      this.closeLiveExecution(id, !page?.model && !page?.error && !page?.gone)
      if (state.liveExecution || state.failedStreamKey) this.patch(id, { liveExecution: undefined, failedStreamKey: undefined })
      return
    }
    if (state.failedStreamKey === place.key) return
    const existing = this.execViews.get(id)
    if (existing && existing.placeKey === place.key && existing.executionId === place.executionId) {
      if (existing.settledTriggered && !runRead.loading && runRead.error) {
        this.closeLiveExecution(id)
        // Keep the final status even when the catalog refresh failed and still has its older Running row.
        this.patch(id, { failedStreamKey: place.key })
        return
      }
      // A failed stream stays failed until explicit Refresh. Another tab's read must not retry it.
      return
    }
    this.closeLiveExecution(id)
    if (runRead.loading || runRead.error) return
    const owner = documentOwner(state.id, this.options.documents, this.options.panes, this.options.groups)
    const handle = this.options.live.open({
      connectionId: state.connectionId,
      source: executionLiveSource,
      ...this.pausedPlaces.has(place.key) ? { paused: true } : {},
      args: executionLiveArgs(place.executionId, place.types, place.source),
      probes: [{ probe: executionLiveProbe, intervalMs: state.executionIntervalMs }]
    }, {
      ...owner,
      key: `ssis-execution:${state.id}:${place.key}`,
      connectionId: () => this.live(state.id) ? this.options.documents.get(state.id)?.connectionId : undefined,
      visible: () => owner.visible() && this.detailPlace(state.id)?.key === place.key,
      subscribe: listener => { const stopOwner = owner.subscribe(listener), stopSelf = this.subscribe(listener); return () => { stopOwner(); stopSelf() } }
    })
    if (handle.getSnapshot().status === 'ended') {
      handle.dispose()
      this.patch(id, { failedStreamKey: place.key })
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
              this.patch(id, { failedStreamKey: place.key })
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
      // The last status must survive a failed final refresh even if it outruns the last task table.
      if (settled && (tasksChanged || flowsChanged || countsChanged)) this.patch(id, { liveExecution: overlay })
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
        const activePlace = this.detailPlace(id)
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

  /** A run's messages measure their columns again where it is opened with other room than it had (a preview's page, its own
   *  tab, the preview again after the window changed); those the user sized stay. */
  private sizeAgain(id: string, placeKey: string): void {
    const live = this.execGridStates.get(`${id}:${placeKey}`), read = (this.options.places.run(placeKey)?.grids ?? this.savedGrids.get(placeKey))?.messages
    if (live) live.sized = false
    if (read) read.sized = false
  }

  /** Ends the document's live run view. `stepping`: to a run still to be read, so the view stays until it is (`leftHandle`). */
  private closeLiveExecution(id: string, stepping = false): void {
    const view = this.execViews.get(id), left = this.leftViews.get(id)
    this.execViews.delete(id)
    if (left && (view || !stepping)) {
      this.leftViews.delete(id)
      left.stop()
    }
    if (view && stepping) this.leftViews.set(id, view)
    else view?.stop()
    if (!view) return
    this.publishContext()
  }

  private connectionGeneration(connectionId: string | undefined): number | undefined {
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost
      && (!connection.lifecycle || connection.lifecycle.state === 'connected'))?.generation
  }

  private following(): void {
    const toShow = new Set<string>()
    for (const state of Object.values(this.getSnapshot().documents)) {
      const { id } = state
      // DocumentService publishes the removal before provider.closed. Preserve the old identity until release.
      const document = this.options.documents.get(id)
      if (!document) continue
      const connectionId = document.connectionId
      const generation = this.targetBindings.matchesConnection(id, connectionId) ? this.connectionGeneration(connectionId) : undefined
      if (state.connectionId !== connectionId || this.generations.get(id) !== generation) {
        this.clearPendingLastRun(id)
        this.closeLiveExecution(id)
        const keys = state.trail.places.map(place => place.key)
        for (const preview of this.previews.get(id)?.values() ?? []) keys.push(preview.key)
        for (const key of keys) this.savedGrids.delete(key)
        // Never expose a retained model to a reentrant Stop under a different connection generation.
        this.generations.delete(id)
        if (generation !== undefined) {
          this.options.places.keepOnly(new Set(), keys)
          this.generations.set(id, generation)
        }
        if (!state.fixedExecutionId) this.fetchedFilters.set(id, state.filters)
        this.patch(id, { connectionId, selected: undefined, confirm: undefined, stopping: [], liveExecution: undefined, failedStreamKey: undefined })
        if (generation === undefined) this.options.places.stopReads(keys)
        else toShow.add(id)
      }
    }
    for (const { id } of Object.values(this.getSnapshot().documents)) {
      if (!this.options.documents.get(id)) continue
      if (this.shadowed(id)) {
        this.closeLiveExecution(id)
        const key = this.detailPlace(id)!.key
        this.options.places.stopReads([key])
        const current = this.get(id)
        if (current && (current.liveExecution || current.failedStreamKey || current.confirm?.placeKey === key)) {
          this.patch(id, { liveExecution: undefined, failedStreamKey: undefined })
        }
      } else if (toShow.has(id)) {
        this.show(id)
      }
    }
    this.syncStops()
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
  /** Refresh applies to a running view, which one the user paused is not, and to one that failed for a reason other than a missing catalog. */
  refreshable(id: string): boolean {
    if (!this.live(id)) return false
    const snapshot = this.handles.get(id)?.getSnapshot()
    if (!snapshot) return false
    if (snapshot.status !== 'ended') return snapshot.pausedBy !== 'user'
    const end = this.ended(id)
    return !!end && !end.missing
  }
  /** Whether the paused list shows rows its filters do not answer. Rows it holds are narrowed at once, but a paused view reads none. */
  filtersWait(id: string): boolean {
    const snapshot = this.handles.get(id)?.getSnapshot()
    return !!snapshot?.probes[operationsProbe]?.argsWait && snapshot.pausedBy === 'user' && this.live(id)
  }
  /** Pause applies while the active view (list or live execution run page) runs: an ended or settling one reads nothing to pause. */
  pausable(id: string, preview = false): boolean {
    const place = preview ? this.detailPlace(id) : this.actionPlace(id)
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
    this.protect(id)
    if (preset && preset !== 'executions') this.closePreview(id)
    this.patch(id, { filters, ...preset ? { preset } : {} })
    const handle = this.handles.get(id)
    if (!handle || !this.live(id)) {
      this.fetchedFilters.set(id, filters)
      // A Reconnect resumes the view with the args it has, so they follow the filters shown.
      handle?.setArgs(operationsArgs(filters))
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
    this.refiltered.set(id, handle.argsState?.(operationsProbe).seq ?? 0)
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
    const guard = this.intent.get(id)
    if (guard) this.intent.set(id, { key: guard.key })
    this.grids.get(id)?.stop()
    this.grids.delete(id)
    if (!grid) return
    const entry = { grid, stop: grid.subscribe(() => this.selectionChanged(id)), read: 0 }
    this.grids.set(id, entry)
    this.selectionChanged(id)
  }
  grid(id: string): LiveGrid | undefined { return this.grids.get(id)?.grid }

  private selectionChanged(id: string): void {
    this.followSelection(id)
    // A chosen row not read yet is in no document's state, and Stop Operation is offered on it.
    this.publishContext()
  }
  private followSelection(id: string): void {
    const entry = this.grids.get(id)
    if (!entry) return
    const snapshot = entry.grid.getSnapshot()
    const key = snapshot.activeKey, row = snapshot.selection?.active.row, table = snapshot.table
    const state = this.get(id)
    const current = state?.selected
    const read = ++entry.read, last = entry.shown
    entry.shown = { table, key, row, cleared: !!this.gridState(id).cleared }
    if (table && state?.preview) {
      const expected = String(state.preview.executionId)
      const at = table.tracked?.keys?.indexOf(expected) ?? -1
      const index = at < 0 ? undefined : table.tracked?.rows[at]
      const missing = index === -1 || (index !== undefined && table.departed?.includes(index))
      if (missing && !state.missingPreview) this.patch(id, { missingPreview: true })
      else if (!missing && state.missingPreview && (key === expected || index !== undefined)) this.patch(id, { missingPreview: false })
    }
    // The grid moves a vanished row's highlight to its neighbour. A highlight alone is not permission to act.
    if (table?.mode === 'snapshot') {
      const refiltered = this.filtersAnswered(id, table)
      // Its rows place the chosen one, or there are none to choose from.
      if (refiltered && (row === undefined || this.placed(table, key))) {
        this.refiltered.delete(id)
        if (!table.descriptor.rowsAvailable) entry.grid.clearSelection()
      }
      // Only a swap moves the highlight by itself, so another row of the same revision is the user's choice, however it was
      // made (Left or Right, Select All, a column's header). The first cell of a fresh list comes from no row, and is not.
      if (row !== undefined && last?.table === table && last.row !== row && (last.row !== undefined || last.cleared) && this.intent.get(id)?.table !== table) {
        this.protect(id)
        this.cancelPreviewChoice(id)
        this.intent.set(id, { table, ...last.cleared && state?.preset === 'executions' ? { pending: { table, row, delay: 350 } } : {} })
      }
      let guard = this.intent.get(id)
      // A gesture on the row already active changes no selection: it chose what its revision last showed.
      if (guard?.table && guard.table !== table && guard.table === last?.table) guard.key ??= last.key
      if (guard?.table === table && !key && row !== undefined) this.nameChoice(id, guard, table, row)
      const departed = row !== undefined && !!table.departed?.includes(row)
      if (!departed && row !== undefined && guard?.table && guard.table !== table && (guard.key === undefined ? guard.naming?.done === false : !key)) {
        // The rows changed before the chosen one, or the one now in its place, has a name: nothing to act on until both have.
        if (current) this.patch(id, { selected: undefined })
        return
      }
      if ((guard && guard.key !== key && guard.table !== table) || departed) {
        if (guard) guard.table = undefined
        this.cancelPreviewChoice(id)
        if (current) this.patch(id, { selected: undefined })
        // The user's own filters took the chosen row away: its neighbour would look chosen, so nothing is.
        if (refiltered) { this.refiltered.delete(id); entry.grid.clearSelection() }
        return
      }
      if (key && guard?.table !== table) this.intent.set(id, guard = { key, ...guard?.pending ? { pending: guard.pending } : {} })
      if (guard && key) {
        guard.key = key
        const pending = guard.pending
        if (pending && (pending.table !== table || pending.row === row)) {
          guard.pending = undefined
          this.schedulePreview(id, key, pending.delay, pending.again)
        }
      }
    }
    if (key === undefined || row === undefined || !table || !/^\d+$/.test(key) || !isExecutionId(Number(key))) {
      if (current) this.patch(id, { selected: undefined })
      return
    }
    const operation = Number(key)
    // Until its cells are read the operation is known by id only: Stop Operation stays offered (a menu opened by the click
    // that chose the row must not find it greyed) and waits for the read before it decides.
    if (current?.id !== operation) this.patch(id, { selected: { id: operation, name: `operation ${operation}`, pending: true } })
    const connectionId = this.get(id)?.connectionId
    const generation = this.options.connections.getSnapshot().find(item => item.id === connectionId)?.generation
    const currentRead = () => this.grids.get(id) === entry && entry.read === read
      && this.get(id)?.connectionId === connectionId && this.live(id)
      && this.options.connections.getSnapshot().find(item => item.id === connectionId)?.generation === generation
    entry.reading = table.handle.getWindow(row, 1, { colStart: 0, colEnd: 7, display: false }).then(window => {
      if (!currentRead()) return
      if (window.count < 1 || window.text[0] !== key) { this.patch(id, { selected: undefined }); return }
      const [, label, status, folder, project, name, object] = window.text
      const type = operationTypeByLabel.get(label)
      const selected: SelectedOperation = {
        id: operation, type, status: operationStatusByLabel.get(status), name: name || object || `operation ${operation}`,
        ...type === executionOperationType && folder && project && name ? { expectedExecution: { folder, project, package: name } } : {}
      }
      const before = this.get(id)?.selected
      if (before?.pending || before?.status !== selected.status || !sameOperation(before, selected))
        this.patch(id, { selected })
    }, error => {
      if (!currentRead()) return
      this.patch(id, { selected: undefined })
      if (!isTransientResultError(error)) onUnexpectedError(error)
    })
  }

  /** Whether `table` says where the row of `key` is in it: until then the grid holds the highlight where the row was. */
  private placed(table: LiveTable, key: string | undefined): boolean {
    const at = key === undefined ? -1 : table.tracked?.keys?.indexOf(key) ?? -1
    return at >= 0 && table.tracked!.rows[at] >= 0
  }
  /** Whether `table` answers the user's latest change of filters, whose effect on the chosen row is still to be seen. */
  private filtersAnswered(id: string, table: LiveTable): boolean {
    const seq = this.refiltered.get(id), handle = this.handles.get(id)
    return seq !== undefined && handle?.table(operationsProbe, 0) === table && (handle.argsState?.(operationsProbe).appliedSeq ?? seq) >= seq
  }
  /** What a menu opened on a row of the list does first (MenuService's `opens`): its commands act on the row that is highlighted. */
  readonly menuOpens = (target: MenuTarget): void => { if (target.kind === 'ssisOperations') this.chooseHighlighted(target.tabId) }
  /** The target of a menu opened on a row whose operation is still being read, once it is: every item is offered until then, and
   *  the open menu then greys those that do not fit it. Undefined where nothing is left to read. */
  readMenuTarget(target: MenuTarget): Promise<MenuTarget> | undefined {
    if (target.kind !== 'ssisOperations' || !this.grids.has(target.tabId)) return undefined
    const id = target.tabId, reading = () => !!this.get(id)?.selected?.pending || this.choiceUnread(id)
    return reading() ? this.choiceRead(id, reading).then(() => target) : undefined
  }
  /** Why Stop Operation does not apply to the operation chosen in the list, once it is read; undefined where that is not why. */
  stopRefused(id: string): string | undefined {
    const state = this.get(id), selected = state?.selected
    return selected && !selected.pending && this.live(id) && this.actionPlace(id)?.kind === 'list' && !operationStoppable(selected.type, selected.status) ? operationsText.notStoppable(selected.id) : undefined
  }
  /** Enter, or a menu opened on the highlighted row, chooses it: a refresh may have moved the highlight there by itself. */
  chooseHighlighted(id: string): void {
    const { table, activeKey } = this.grids.get(id)?.grid.getSnapshot() ?? {}
    // A choice whose row a refresh has unread still stands: the row now in its place is not what the user chose.
    if (!table || this.get(id)?.selected || (activeKey === undefined && this.choiceUnread(id))) return
    this.protect(id)
    this.choices.set(id, (this.choices.get(id) ?? 0) + 1)
    this.intent.set(id, { table })
    this.selectionChanged(id)
  }

  /** Reads which operation a gesture chose from the revision it was made on, for a refresh that comes before the grid knows. */
  private nameChoice(id: string, guard: Intent, table: LiveTable, row: number): void {
    if (guard.naming?.row === row) return
    const naming: NonNullable<Intent['naming']> = { row, done: false }
    guard.naming = naming
    guard.key = undefined
    const named = (key?: string) => {
      naming.done = true
      if (this.intent.get(id) !== guard || guard.naming !== naming) return
      guard.key ??= key
      // The grid names the row itself while its revision still shows.
      if (this.grids.get(id)?.grid.getSnapshot().table !== table) this.selectionChanged(id)
    }
    table.handle.getWindow(row, 1, { colStart: 0, colEnd: 1, display: false }).then(window => named(window.count < 1 ? undefined : window.text[0]), () => named())
  }

  // --- Verbs -------------------------------------------------------------------------------------------------------------

  /** Whether Stop Operation can act on the document's selected operation (list) or shown execution (run page) now. */
  stoppable(id: string, preview = false): boolean {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id) || state.confirm) return false
    // A preview toolbar may render while the list still has focus. Never borrow its selection.
    if (preview) return !!state.preview && !!this.stopTarget(id, false, state.preview)
    if (this.actionPlace(id)?.kind === 'list' && (state.selected?.pending || this.choiceUnread(id))) return !state.selected || !state.stopping.includes(state.selected.id)
    return !!this.stopTarget(id)
  }

  private stopTarget(id: string, reserved = false, place = this.actionPlace(id)): StopTarget | undefined {
    const state = this.get(id)
    if (!state?.connectionId || !this.live(id) || !place || this.options.documents.get(id)?.connectionId !== state.connectionId) return
    const connectionId = state.connectionId
    const generation = this.options.connections.getSnapshot().find(item => item.id === connectionId)?.generation
    if (generation === undefined) return
    let target: SelectedOperation | undefined
    if (place.kind === 'execution') {
      const page = this.options.places.run(place.key), overview = page?.model?.overview
      if (this.shadowed(id) || !page || page.gone || page.connectionId !== connectionId || page.generation !== generation
        || !overview || overview.id !== place.executionId || !overview.folder || !overview.project || !overview.package) return
      const status = state.liveExecution?.executionId === place.executionId ? state.liveExecution.status : overview.status
      target = {
        id: place.executionId, type: executionOperationType, status, name: overview.package,
        expectedExecution: { folder: overview.folder, project: overview.project, package: overview.package }
      }
    } else if (place.kind === 'list') target = state.selected
    if (!target || target.pending || !operationStoppable(target.type, target.status)
      || (target.type === executionOperationType && !target.expectedExecution) || (!reserved && state.stopping.includes(target.id))) return
    return { ...target, generation, connectionId, placeKey: place.key }
  }
  paused(id: string): boolean {
    const place = this.actionPlace(id)
    const handle = place?.kind === 'execution' ? this.executionHandle(id) : this.handles.get(id)
    return handle?.getSnapshot().pausedBy === 'user'
  }

  /**
   * Whether the row the user chose is one whose operation is not known for a moment: a refresh replaced the rows under it, or
   * retired them, before it was read. Not one that left the list, nor one another row has taken the place of.
   */
  private choiceUnread(id: string): boolean {
    const guard = this.intent.get(id), snapshot = this.grids.get(id)?.grid.getSnapshot()
    const table = snapshot?.table, row = snapshot?.selection?.active.row, key = snapshot?.activeKey
    if (!guard || this.get(id)?.selected || table?.mode !== 'snapshot' || row === undefined || table.departed?.includes(row)) return false
    return key === undefined ? !!guard.table : key === guard.key
  }
  /** Waits for that row's operation, or for what `reading` says is still read of it: whether the same choice, and no later one, has it. */
  private choiceRead(id: string, reading = () => this.choiceUnread(id)): Promise<boolean> {
    const entry = this.grids.get(id)!, serial = this.choices.get(id)
    return new Promise(resolve => {
      const check = () => {
        const same = this.grids.get(id) === entry && this.choices.get(id) === serial
        if (same && reading()) return
        finish(same && !!this.get(id)?.selected)
      }
      const finish = (read: boolean) => { clearTimeout(timer); stopState(); stopGrid(); resolve(read) }
      const timer = setTimeout(() => finish(false), choiceReadMs)
      const stopState = this.subscribe(check), stopGrid = entry.grid.subscribe(check)
    })
  }

  /** Whether Open can act on the selected operation: an execution (or a row whose cells are still being read), on a live view. */
  executionSelected(id: string): boolean {
    const state = this.get(id), selected = state?.selected
    return !!state?.connectionId && (selected ? selected.pending || selected.type === executionOperationType : this.choiceUnread(id)) && this.live(id) && this.actionPlace(id)?.kind === 'list'
  }
  /** The selected execution once its cells are read, with the connection to read it on; an operation of another type says why
   *  in a toast instead, unless `quiet` (the preview that follows the selection, which nobody asked for). A verb asked for
   *  while a refresh has the row unread waits for it, so a double-click never falls between two samples; another row chosen
   *  meanwhile is another question, and this one then has no answer. */
  async selectedExecution(id: string, quiet = false): Promise<{ readonly connectionId: string; readonly executionId: number; readonly folder?: string; readonly project?: string; readonly package?: string } | undefined> {
    const grid = this.grids.get(id)
    let before = this.get(id)?.selected
    const place = this.actionPlace(id), connectionId = this.get(id)?.connectionId
    if (!connectionId || place?.kind !== 'list' || !this.live(id)) return
    const generation = this.generations.get(id)
    for (;;) {
      if (!quiet && this.choiceUnread(id) && !await this.choiceRead(id)) return
      const chosen = this.get(id)?.selected
      if (!chosen || (before && chosen.id !== before.id)) return
      before = chosen
      // The duration changes every tick. Wait for the newest cells, then compare the operation, not the table revision.
      let reading
      do { reading = grid?.reading; await reading } while (grid?.reading !== reading && this.get(id)?.selected?.id === chosen.id)
      if (quiet || !this.choiceUnread(id)) break
    }
    const state = this.get(id), selected = state?.selected
    if (!selected || selected.pending || !state.connectionId || !this.live(id)
      || this.grids.get(id) !== grid || this.actionPlace(id)?.key !== place.key
      || selected.id !== before.id || this.options.documents.getSnapshot().activeId !== id
      || (!before.pending && !sameOperation(selected, before))
      || this.generations.get(id) !== generation || state.connectionId !== connectionId) return
    if (selected.type !== executionOperationType) { if (!quiet) this.tell(id, 'info', executionText.notExecution(selected.id)); return }
    return { connectionId: state.connectionId, executionId: selected.id, ...selected.expectedExecution }
  }

  /** A grid read can finish after the user has selected a different row. Never retarget an existing click. */
  async requestStop(id: string): Promise<void> {
    const place = this.actionPlace(id)
    if (!place || this.get(id)?.confirm) return
    if (place.kind === 'list') {
      // The row a menu opened on is chosen before the grid has read which operation it is.
      if (this.choiceUnread(id) && !await this.choiceRead(id)) return
      const entry = this.grids.get(id), before = this.get(id)
      const selected = before?.selected, generation = this.generations.get(id)
      if (!entry || !selected || !before?.connectionId) return
      let reading
      do { reading = entry.reading; await reading } while (entry.reading !== reading && this.get(id)?.selected?.id === selected.id)
      const current = this.get(id)?.selected
      if (this.grids.get(id) !== entry || this.get(id)?.connectionId !== before.connectionId || this.actionPlace(id)?.key !== place.key
        || this.generations.get(id) !== generation || !this.live(id) || current?.id !== selected.id
        || (!selected.pending && !sameOperation(current, selected))) {
        this.stopSkipped(id, selected.id)
        return
      }
    }
    const state = this.get(id)
    if (!state || !this.live(id) || state.confirm) return
    const target = this.stopTarget(id)
    if (!target) {
      const operation = place.kind === 'execution' ? place.executionId : state.selected?.id
      if (operation !== undefined && !state.stopping.includes(operation))
        this.options.notify?.({ severity: 'info', message: `${state.label} · ${operationsText.notStoppable(operation)}` })
      return
    }
    if (this.values['integrationServices.confirmStop']) this.patch(id, { confirm: target })
    else void this.stop(id, target)
  }

  /** The question, going, gives the focus it had back to the page. */
  answerStop(id: string, stop: boolean, question = this.get(id)?.confirm): void {
    if (!question || question !== this.get(id)?.confirm) return
    this.patch(id, { confirm: undefined })
    if (stop) void this.stop(id, question)
  }

  /** An outcome in a toast named for the document's server: the page keeps its layout, whatever happens on it. */
  private tell(id: string, severity: 'info' | 'error', text: string): void {
    if (this.disposed) return
    const label = this.get(id)?.label
    this.options.notify?.({ severity, message: (label ? `${label} · ` : '') + text })
  }

  private stopSkipped(id: string, operationId: number): void {
    this.tell(id, 'info', operationsText.stopSkipped(operationId))
  }

  private sameStopTarget(id: string, target: StopTarget, reserved = false): boolean {
    const now = this.stopTarget(id, reserved)
    return !!now && now.placeKey === target.placeKey && now.connectionId === target.connectionId && now.generation === target.generation
      && sameOperation(now, target)
  }

  private stopsFor(id: string) {
    const state = this.get(id), place = this.actionPlace(id)
    if (!state?.connectionId || !this.live(id)) return []
    const targetId = this.options.targetIdOf?.(state.connectionId)
    const generation = this.options.connections.getSnapshot().find(item => item.id === state.connectionId)?.generation
    return [...this.stopRequests].filter(([, request]) =>
      (place?.kind === 'list' || place?.kind === 'execution' && place.executionId === request.operationId)
      && (request.targetId !== undefined ? targetId === request.targetId
        : state.connectionId === request.connectionId && generation === request.generation))
  }

  private syncStops(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const stopping = this.stopsFor(state.id).map(([, request]) => request.operationId)
      const withdraw = state.confirm && stopping.includes(state.confirm.id)
      if (withdraw || stopping.length !== state.stopping.length || stopping.some((value, index) => value !== state.stopping[index]))
        this.patch(state.id, { stopping, ...withdraw ? { confirm: undefined } : {} })
    }
  }

  /** Operations and the Watching chooser share one request per execution on the same authenticated target. */
  stopPending(connectionId: string, generation: number | undefined, operationId: number): boolean {
    const targetId = this.options.targetIdOf?.(connectionId)
    for (const request of this.stopRequests.values()) {
      if (request.operationId === operationId && (request.targetId !== undefined ? request.targetId === targetId
        : request.connectionId === connectionId && request.generation === generation)) return true
    }
    return false
  }

  reserveStop(connectionId: string, generation: number | undefined, operationId: number, requestId: string): (() => boolean) | undefined {
    if (this.disposed || generation === undefined || this.connectionGeneration(connectionId) !== generation
      || this.stopRequests.has(requestId) || this.stopPending(connectionId, generation, operationId)) return
    const targetId = this.options.targetIdOf?.(connectionId)
    this.stopRequests.set(requestId, { connectionId, generation, targetId, operationId })
    this.syncStops()
    return () => {
      if (!this.stopRequests.delete(requestId) || this.disposed) return false
      this.syncStops()
      return true
    }
  }

  private stopRequest(id: string, operationId: number): string | undefined {
    const current = this.get(id)
    return this.stopsFor(id).find(([, request]) => request.operationId === operationId && request.connectionId === current?.connectionId
      && this.options.connections.getSnapshot().some(item => item.id === request.connectionId && item.generation === request.generation))?.[0]
  }

  canCancelStop(id: string | undefined, operationId: number): boolean {
    return !this.disposed && id !== undefined && !!this.stopRequest(id, operationId)
  }

  cancelStop(id: string, operationId: number): void {
    if (this.disposed) return
    const requestId = this.stopRequest(id, operationId)
    if (requestId) this.cancel([requestId])
  }

  private async stop(id: string, operation: StopTarget): Promise<void> {
    const state = this.get(id)
    if (!state || !this.sameStopTarget(id, operation)) {
      this.stopSkipped(id, operation.id)
      return
    }
    const { connectionId, generation, expectedExecution } = operation
    const targetId = this.options.targetIdOf?.(connectionId)
    const requestId = this.newId()
    const release = this.reserveStop(connectionId, generation, operation.id, requestId)
    if (!release) { this.stopSkipped(id, operation.id); return }
    if (this.disposed || !this.sameStopTarget(id, operation, true) || targetId !== this.options.targetIdOf?.(connectionId)) {
      release()
      this.stopSkipped(id, operation.id)
      return
    }
    let result: ApiResult<SsisExecuteResult>
    try {
      result = await this.options.api.executeSsis({
        connectionId, requestId,
        action: { verb: 'stopOperation', operationId: operation.id, ...expectedExecution ? { expectedExecution } : {} }
      })
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : String(failure), code: 'BACKEND_ERROR' }
    }
    if (!release()) return
    const notice = stopNotice(operation, result)
    const now = this.get(id)
    if (!now || now.connectionId !== connectionId || this.actionPlace(id)?.key !== operation.placeKey || !this.live(id)
      || this.options.targetIdOf?.(connectionId) !== targetId
      || this.options.connections.getSnapshot().find(connection => connection.id === connectionId)?.generation !== generation) {
      this.options.notify?.({ severity: notice.tone, message: `${state.label} · #${operation.id} · ${notice.text}` })
      return
    }
    this.options.notify?.({ severity: notice.tone, message: `${state.label} · #${operation.id} · ${notice.text}` })
    // Acknowledgment means the request was sent. Only the next catalog sample can report a terminal status.
    if (result.ok && !result.value.error) {
      this.handles.get(id)?.refresh()
      this.execViews.get(id)?.handle.refresh()
    }
  }

  refresh(id: string): void { if (this.refreshable(id)) this.handles.get(id)?.refresh() }
  togglePause(id: string): void {
    this.protect(id)
    const place = this.actionPlace(id)
    const handle = place?.kind === 'execution' ? this.executionHandle(id) : this.handles.get(id)
    if (handle && this.pausable(id)) {
      const pause = !this.paused(id)
      if (place?.kind === 'execution') {
        if (pause) this.pausedPlaces.add(place.key)
        else this.pausedPlaces.delete(place.key)
      }
      handle.setUserPaused(pause)
    }
  }
  listFocused(id: string): boolean { return this.actionPlace(id)?.kind === 'list' }
  /** Copy (with headers): the rows selected in the grid, as the results grid copies them; with none selected there is nothing to copy. */
  copyable(id: string): boolean { return this.listFocused(id) && !!this.grids.get(id)?.grid.getSnapshot().selection }
  async copy(id: string, headers: boolean): Promise<void> {
    if (!this.copyable(id)) return
    const result = await this.grids.get(id)?.grid.copy(headers)
    if (result && !result.ok && result.code !== 'CANCELLED') this.tell(id, 'error', operationsText.copyFailed(result.error))
  }

  /** Whether the document's server is connected, so its pages can read. */
  connected(id: string): boolean { return this.live(id) }
  private live(id: string): boolean {
    const connectionId = this.get(id)?.connectionId
    return !!connectionId && this.options.documents.get(id)?.connectionId === connectionId
      && this.targetBindings.matchesConnection(id, connectionId) && this.generations.has(id)
      && this.generations.get(id) === this.connectionGeneration(connectionId)
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  /** Nothing to save: the document shows the catalog as it is. */
  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string, options?: FocusOptions): void { this.options.focus?.(id, options) }
  /** Legacy server-name reassociation is refused; reconnect callers must supply durable identity. */
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean {
    const moved = this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId)
    if (moved && !this.disposed) {
      this.publish({ documents: { ...this.getSnapshot().documents } })
      this.publishContext()
    }
    return moved
  }
  /** Pending stops are connection work. Keep them until the reply even if every tab closes. */
  closed(id: string): void {
    const closed = this.get(id)
    this.clearPendingLastRun(id)
    const keys = this.get(id)?.trail.places.map(place => place.key) ?? []
    for (const place of this.previews.get(id)?.values() ?? []) keys.push(place.key)
    for (const key of keys) this.savedGrids.delete(key)
    this.previews.delete(id)
    this.choices.delete(id)
    this.intent.delete(id)
    clearTimeout(this.selectionTimers.get(id))
    this.selectionTimers.delete(id)
    this.options.places.keepOnly(new Set(), keys)
    this.generations.delete(id)
    for (const key of keys) this.pausedPlaces.delete(key)
    this.targetBindings.forget(id)
    this.closeLiveExecution(id)
    for (const key of [...this.execGridStates.keys()]) if (key.startsWith(`${id}:`)) this.execGridStates.delete(key)
    this.attachGrid(id, undefined)
    this.watches.get(id)?.()
    this.watches.delete(id)
    this.handles.get(id)?.dispose()
    this.handles.delete(id)
    this.fetchedFilters.delete(id)
    this.refiltered.delete(id)
    this.gridStates.delete(id)
    this.indexOwner(closed)
    this.runPackages.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
    if (!this.disposed && closed?.fixedExecutionId) this.namePeers(closed)
    this.publishContext()
    if (!this.disposed && closed?.connectionId && closed.fixedExecutionId) {
      for (const other of Object.values(this.getSnapshot().documents)) {
        const place = this.detailPlace(other.id)!
        if (other.connectionId === closed.connectionId && place.kind === 'execution' && place.executionId === closed.fixedExecutionId) this.show(other.id)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    // The app is closing: stops still on their way are withdrawn rather than left behind with nothing to say how they ended.
    const requests = [...this.stopRequests.keys()]
    this.stopRequests.clear()
    if (requests.length) this.cancel(requests)
    this.disposed = true
    for (const id of Object.keys(this.getSnapshot().documents)) this.closed(id)
    for (const stop of [...this.pendingLastRuns.values()]) stop()
    this.pendingLastRuns.clear()
    this.targetBindings.clear()
    this.registration.dispose()
    this.runRegistration.dispose()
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
    // The confirmation does not hold the page. A row or place can change while the question is visible.
    const question = state.confirm
    const next = { ...state, ...patch }
    const fields: Record<string, unknown> = next
    for (const key of Object.keys(patch)) if (fields[key] === undefined) delete fields[key]
    if (next.preview?.key !== state.preview?.key) delete next.listShown
    const place = question && actionPlaceOf(next)
    const changed = question && ('connectionId' in patch || place?.key !== question.placeKey
      || (place.kind === 'execution' && this.shadowed(id))
      || (place.kind === 'list' && !sameOperation(next.selected, question)))
    if (changed) delete next.confirm
    this.put(next)
    if (changed) this.stopSkipped(id, question.id)
  }
  private put(state: SsisOperationsState): void {
    const previous = this.get(state.id)
    this.indexOwner(previous, state)
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
    if (!previous && state.fixedExecutionId) this.namePeers(state)
    this.publishContext()
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
  private publishContext(): void {
    const byDocument: Record<string, SsisOperationsKeys> = {}
    const current = this.contextStore.getSnapshot().byDocument
    for (const id of Object.keys(this.getSnapshot().documents)) {
      const place = this.actionPlace(id)?.kind ?? 'list'
      const livePlace = place === 'list' || place === 'execution'
      const keys: SsisOperationsKeys = {
        stoppable: livePlace && this.stoppable(id), paused: this.paused(id), refreshable: this.placeRefreshable(id), pausable: livePlace && this.pausable(id),
        place, canGoBack: this.canGoBack(id), canGoForward: this.canGoForward(id)
      }
      byDocument[id] = current[id] && (Object.keys(keys) as (keyof SsisOperationsKeys)[]).every(key => current[id][key] === keys[key]) ? current[id] : keys
    }
    const same = Object.keys(byDocument).length === Object.keys(current).length && Object.keys(byDocument).every(id => current[id] === byDocument[id])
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
