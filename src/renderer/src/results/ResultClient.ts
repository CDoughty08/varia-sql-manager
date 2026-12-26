// The renderer's access to stored query results (the PR7 grid contract). Rows stay in the backend; the results worker
// reads and decodes pages, and the UI thread receives only windows of display text. Live subscriptions run through the
// same worker and port: their tables are ordinary stored results, opened with the same handles.
import type { ApiResult, BackendStatus, CopyPart, DiffLayout, DiffMatch, IdentityBy, PivotValueSpec, QueryEvent, QueryResult, ResolvedViewFilter, ResultColumn, ResultDescriptor, ResultResidence, ResultsCombineResult, ResultsDiffResult, ResultsDiffSeekResult, ResultsDistinctReadParams, ResultsDistinctReadResult, ResultsDistinctResult, ResultsDistinctTickParams, ResultsDistinctTickResult, ResultsFindRowsResult, ResultsIdentifyResult, ResultsPivotResult, ResultsProfileResult, ResultsRowIdsResult, ResultsSearchResult, ResultsSelectionStatsResult, TruncationReason, VariaApi, ViewFilter, ViewSortKey, WireKind } from '../../../shared/contracts'
import { refusedResultNameChars, resultNameChars } from '../../../shared/ipc/descriptors'
import type { MemoryFeature, MemoryReport, OperationPhase } from '../../../shared/ipc/port-messages'
import { limits as wire, type ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { LiveEnd, LiveEvent, LiveSubscribeParams, LiveUpdateParams, LiveUpdateResult } from '../../../shared/live/schema'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable } from '../core/types'
import { requestFrame } from '../core/windows'
import { gridLimits as g } from '../grid/constants'
import type { FormatRefusal } from './doc-format'
import { ReadQueue } from './read-queue'
import type { ResultKey, ValueFormat, WorkerRequest, WorkerResponse } from './worker-protocol'

/** A failed result request; `code` is a protocol error code (docs/ipc.md). */
export class ResultError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ResultError'
    this.code = code
  }
}

export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: { data: WorkerResponse }) => void): void
  addEventListener(type: 'error' | 'messageerror', listener: (event: unknown) => void): void
  terminate(): void
}
export interface PortMessageEvent { readonly source: unknown; readonly data: unknown; readonly ports: readonly MessagePort[] }
export interface WindowLike {
  addEventListener(type: 'message', listener: (event: PortMessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: PortMessageEvent) => void): void
}

export interface RowWindow {
  first: number
  count: number
  colStart: number
  colEnd: number
  /** Row-major display text, (colEnd − colStart) cells per row; '' for NULL and cells over the text budget. */
  text: string[]
  /** Per cell: 1 NULL, 2 truncated where stored, 4 read error, 8 over the window's text budget, 16 cut at maxCellChars. */
  flags: Uint8Array
}
/** One cell's whole value: `truncated` when the backend stored only a prefix (never formatted), `error` for a read error. */
export interface CellValue { text: string; isNull: boolean; truncated: boolean; error: boolean; formatted: boolean; refused?: FormatRefusal }
/** results.rowBytes: `bytes[k]` is row `first + k`'s size; `estimated` lists, in order, the rows whose size includes an estimate. */
export interface RowBytes { first: number; bytes: readonly number[]; rowsAvailable: number; estimated: readonly number[] }
export interface ResultSnapshot {
  rowsRead: number
  rowsStored: number
  rowsAvailable: number
  bytesStored: number
  truncatedCells: number
  state: 'open' | 'complete' | 'released' | 'lost'
  truncated?: TruncationReason
  incomplete: boolean
  /** A BigQuery result's residence, BigQuery's total and its revision (ResultDescriptor). */
  residence?: ResultResidence
  rowsTotal?: number
  revision?: number
  /** A windowed result's projected size in memory (ResultDescriptor); only while it is windowed. */
  projectedBytes?: number
  /** While a windowed result loads into memory, the rows it showed before: the grid keeps drawing them (as loading past
   *  the rows loaded so far) so it neither empties nor loses its scroll position. Gone once the load completes. */
  rowsExpected?: number
  /** Multi-server: true when this result came from a target whose transaction was rolled back. */
  rolledBackPreview?: boolean
}
/** What a window holds: columns [colStart, colEnd), cells cut at `maxCellChars`, and with `display` grid text. */
export interface WindowShape { colStart?: number; colEnd?: number; maxCellChars?: number; display?: boolean }
/** `viewer` names the grid reading (a windowed BigQuery result's read-ahead follows each grid's scrolling). */
export interface WindowOptions extends WindowShape {
  textBudget?: number; signal?: AbortSignal; viewer?: number
  /** Local scheduling only. Never pass the grid identity to the worker. */
  readonly grid?: object
  readonly speculative?: boolean
}
export interface ResultHandle extends Disposable {
  readonly key: ResultKey
  readonly columns: readonly ResultColumn[]
  getSnapshot(): ResultSnapshot
  /** Progress and closed events, coalesced per animation frame. */
  subscribe(listener: () => void): () => void
  /** Up to 4,096 rows of display text; `count` shrinks to the rows available. */
  getWindow(first: number, count: number, o?: WindowOptions): Promise<RowWindow>
  /** Whether this request still waits for admission. */
  windowQueued?(grid: object, signal: AbortSignal): boolean
  /** Move a waiting ring tile into the visible queue without requesting its rows again. */
  promoteWindow?(grid: object, signal: AbortSignal): void
  /** A window fetched recently with the same arguments, from the client's window cache, without asking the worker. */
  peekWindow(first: number, count: number, o?: WindowShape): RowWindow | undefined
  /** Warm worker pages without pinning them. Aborting withdraws only this caller's interest. */
  prefetch(first: number, count: number, signal?: AbortSignal, grid?: object): void
  /** The widest display text of each column in [colStart, colEnd) over the rows, in monospace columns (≤ 512). */
  measure(first: number, count: number, colStart: number, colEnd: number, signal?: AbortSignal): Promise<{ rows: number; widths: Uint16Array }>
  /** The full stored value of one cell; with `format`, the worker pretty-prints it (`formatted`) when it can. */
  getCell(row: number, col: number, o?: { format?: ValueFormat; signal?: AbortSignal }): Promise<CellValue>
  /** Each row's bytes (sum of DATALENGTH over its cells) for up to 16,384 rows from `first`, as far as rows are available. */
  rowBytes(first: number, count: number, signal?: AbortSignal): Promise<RowBytes>
  /** Aggregates for up to `limits.profile.maxColumns` distinct columns over the rows (a view's rows, through a view), computed
   *  in the backend (results.profile): never rows. No columns gives only the rows' byte sizes. */
  profile(columns: readonly number[], signal?: AbortSignal, onProgress?: OperationProgressListener): Promise<ResultsProfileResult>
  /** A column's distinct values with their counts over the rows (a view's rows, through a view), grouped in the backend as
   *  a filter compares them and kept there as a snapshot (results.distinct) to read by window, tick and filter by (a
   *  `groups` filter). Every value starts ticked, or with `kept`, a view of the same result, when a row of that view holds
   *  it; NULL likewise. The snapshot belongs to the result: close it when it is no longer wanted. */
  distinct(column: number, o?: { kept?: ResultHandle; signal?: AbortSignal; onProgress?: OperationProgressListener }): Promise<DistinctList>
  /** Releases the result in the backend (results.close); queued while the results port is down. A view's close closes
   *  only the view (results.viewClose). */
  close(): Promise<void>
  /** A view of the result's stored rows kept by `filters` and sorted by `keys` in the backend (results.view), read through
   *  the same calls by view position. On a view, views its result again. `replaces` is a view of the same result the new
   *  one supersedes: the backend frees it once the new view is built, and its handle then reports itself released. */
  sort(keys: readonly ViewSortKey[], o?: { filters?: readonly ViewFilter[]; replaces?: ResultView; signal?: AbortSignal; onProgress?: OperationProgressListener }): Promise<ResultView>
  /** Tells the result's rows apart in the backend (results.identify), replacing its earlier identities: by a unique key
   *  column it picks (else the whole row), a given column, or the whole row. On a view, identifies its result. The
   *  result must have finished loading. */
  identify(by: IdentityBy, o?: { column?: number; signal?: AbortSignal }): Promise<ResultsIdentifyResult>
  /** The identities of up to 16,384 rows from `first` (view positions on a view); -1 past those identified. */
  rowIds(first: number, count: number, signal?: AbortSignal): Promise<ResultsRowIdsResult>
  /** Every row (view position on a view) whose identity is one of `ids` (1 to 10,000). */
  findRows(ids: readonly number[], signal?: AbortSignal): Promise<ResultsFindRowsResult>
  /** On a comparison (kind `diff`): the next or previous change unit from `from` (a view position on a view; -1 before the
   *  first), wrapping round, or the position of a look-alike row's partner (`partnerOf`), from the backend's change index
   *  (results.diffSeek). */
  diffSeek(seek: { from: number; direction: 'next' | 'previous' } | { partnerOf: number }, signal?: AbortSignal): Promise<ResultsDiffSeekResult>
  /** Compares this result (the earlier) with `right` (the later), both complete results of the same query, in the backend
   *  (results.diff), and stores their unified diff as a new result, whose descriptor the answer carries: open it with
   *  `ResultClient.open`. On a view, compares its result. `context`: unchanged rows around each change (default 1, -1 for
   *  all); `exact`: text compared character for character instead of by collation; `layout`: two rows a change (`unified`,
   *  the default) or one row an entry (`entry`); `replaces`: a comparison of the same two results (either order) this one
   *  replaces, whose memory raises the query's limit while both are held (released by the caller once the new one is shown). */
  diff(right: ResultHandle, o?: { exact?: boolean; context?: number; match?: DiffMatch; layout?: DiffLayout; replaces?: ResultHandle; owner?: ResultHandle; signal?: AbortSignal; onProgress?: OperationProgressListener }): Promise<ResultsDiffResult>
  /** Pivots the rows (a view's rows, in its order and with its filters, through a view) in the backend (results.pivot): grouped
   *  by up to `limits.pivot.maxRowFields` distinct `rows` columns and an optional `column` column by their collation, with
   *  1 to `limits.pivot.maxValues` values each, stored as a new result whose descriptor the answer carries: open it with
   *  `ResultClient.open`. The result must have finished loading. */
  pivot(spec: PivotSpec, o?: { signal?: AbortSignal; onProgress?: OperationProgressListener }): Promise<ResultsPivotResult>
  /** The cells whose grid text contains `text`, searched in the backend over the stored rows (results.search; a view's
   *  positions on a view): every match counted, and a run of up to `maxMatches` in whole rows from `fromRow`, or with
   *  `backward` the last before it. Aborting the signal stops the search. */
  search(text: string, fromRow: number, o?: SearchOptions): Promise<ResultsSearchResult>
  /** Live Excel-style selection summary over 1..64 cell parts: uses worker fast path on cached pages (<= 2,000 cells)
   *  and falls back to backend `results.selectionStats` for large or uncached selections. */
  selectionStats(parts: readonly CopyPart[], o?: { rotated?: boolean; maxScanCells?: number; signal?: AbortSignal }): Promise<ResultsSelectionStatsResult>
}
/** A pivot's layout: row-group columns, an optional column-group column and its values. */
export interface PivotSpec { readonly rows: readonly number[]; readonly column?: number; readonly values: readonly PivotValueSpec[] }
export interface SearchOptions { readonly maxMatches?: number; readonly backward?: boolean; readonly signal?: AbortSignal }
/** A column's distinct snapshot (results.distinct): what it found when built, windows of its values, ticks, and close (once;
 *  later calls, and a close after its result went, do nothing). */
export interface DistinctList {
  /** The result it belongs to: a view's snapshot belongs to the view's result. */
  readonly generation: number
  readonly resultId: number
  readonly snapshotId: number
  readonly column: number
  /** A BigQuery value list (results.remoteQuery, kind distinct): `resultId` is the list's own small result, of `source`'s
   *  column; its rows name values to a remote filter (`values`, the list result, holds them in its first column), and closing
   *  it releases the list too. */
  readonly source?: { readonly resultId: number; readonly values: ResultHandle }
  readonly summary: ResultsDistinctResult
  read(o: Omit<ResultsDistinctReadParams, 'resultId' | 'snapshotId'> & { signal?: AbortSignal }): Promise<ResultsDistinctReadResult>
  tick(o: Omit<ResultsDistinctTickParams, 'resultId' | 'snapshotId'>): Promise<ResultsDistinctTickResult>
  close(): Promise<void>
}
/** A sorted view: the rows that were sealed when it was built (`complete` when that was all of them), in key order;
 *  `approximate` when a key compared a stored prefix or an estimated length. It never grows. */
export interface ResultView extends ResultHandle {
  readonly viewId: number
  readonly base: ResultHandle
  readonly keys: readonly ViewSortKey[]
  /** The view's filters as it applied them (selected cells resolved to base rows), which build it again. */
  readonly filters: readonly ResolvedViewFilter[]
  readonly rows: number
  /** The base rows it was built from: fewer than the result's while it streamed. */
  readonly baseRows: number
  readonly complete: boolean
  readonly approximate: boolean
}
/** What an update of a live stream may change: everything but which subscription and source it is. */
export type LivePatch = Omit<LiveUpdateParams, 'subscriptionId' | 'source'>
/** A live subscription (docs/ipc.md, Live subscriptions) as `ResultClient.live` runs it. */
export interface LiveStream {
  readonly subscriptionId: string
  /** Settles once, with the subscription's end or why it could not run; it never rejects. */
  readonly done: Promise<ApiResult<LiveEnd>>
  /** Changes the running subscription's settings (live.update); a failure is a value. */
  update(patch: LivePatch): Promise<ApiResult<LiveUpdateResult>>
  /** Ends the subscription; `done` then settles with `cancelled` (at once when it was never sent). */
  cancel(): void
  /** The page applied an event of `bytes` (as `onEvent` received it), so main may send the next one. Until then the
   *  backend samples nothing for this subscription: an event never acknowledged stops it after that one. */
  ack(bytes: number): void
}
/** Test mode's counters (the grid's `__variaGrid.stats()`). */
export interface ClientStats { workerBytes: number; workerPages: number; workerWireBytes: number; workerColumns: number; uiWindows: number; uiUnits: number; inflight: number }

const decoderFailed = 'Results cannot be displayed; reload the workbench.'
const workerStopped = 'The results worker stopped. Try again.'
const unavailable = 'These results are no longer available because the SQL backend restarted.'
const released = 'These results were closed. Execute the query again to see them.'
const liveEnded = 'This live view has ended.'
const closedSentence = 'The workbench closed.'
/** Result ids waiting to be closed while the port is down; more are dropped (the backend frees them with their tab). */
const maxQueuedCloses = 100_000

interface ResultState {
  readonly key: ResultKey
  readonly id: string
  readonly columns: readonly ResultColumn[]
  readonly wires: readonly WireKind[]
  snapshot: ResultSnapshot
  readonly listeners: Set<() => void>
  handle: ResultHandle | undefined
  reads: number
  cancelReads?: Set<(error: Error) => void>
  scheduled: boolean
  /** Its summary was applied: progress ticks that arrive later (sent before it, or before a switch it carried) are stale. A
   *  newer revision (a load) starts counting again. */
  settled?: boolean
  /** For a view's state, its result's state id. */
  readonly base?: string
}
interface Pending { resolve(message: WorkerResponse): void; reject(error: Error): void; progress?: OperationProgressListener }
/** How far a long request (a sort or filter, a profile, distinct values, a pivot, a diff) has got, from the backend's
 *  op.progress: its phase, and a percentage that never goes back, absent while the phase has no total. */
export type OperationProgressListener = (phase: OperationPhase, percent: number | undefined) => void
/** `results` are the results this stream's events delivered that no later event retired: what its end releases. */
interface LiveState {
  readonly onEvent: (event: LiveEvent, bytes: number) => void
  readonly results: Map<string, ResultKey>
  sent: boolean
  cancelled: boolean
  end(result: ApiResult<LiveEnd>): void
}

const keyOf = (key: ResultKey): string => `${key.generation}:${key.resultId}`
const abortError = (): Error => new DOMException('The request was aborted.', 'AbortError')
const failureOf = (error: unknown): { ok: false; error: string; code: ErrorCode } => error instanceof ResultError ? { ok: false, error: error.message, code: error.code } : { ok: false, error: workerStopped, code: 'RESULT_DECODER_FAILED' }

/**
 * The UI thread's windows of every result, least recently used first: at most 256 windows and 16,777,216 UTF-16 units of
 * text together. A window is keyed by everything that shapes it, so a peek never returns text of another shape.
 */
export class WindowCache {
  private readonly entries = new Map<string, { readonly window: RowWindow; readonly units: number; readonly result: string }>()
  /** Each result's keys, so dropping a result costs its own windows rather than a scan of the whole cache. */
  private readonly byResult = new Map<string, Set<string>>()
  private used = 0
  constructor(private readonly maxWindows: number = g.uiCacheWindows, private readonly maxUnits: number = g.uiCacheUnits) {}
  static key(result: string, first: number, count: number, colStart: number, colEnd: number, maxCellChars: number, display: boolean): string {
    return `${result}:${first}:${count}:${colStart}:${colEnd}:${maxCellChars}:${display ? 1 : 0}`
  }
  get size(): number { return this.entries.size }
  get units(): number { return this.used }
  /** The window, now the most recently used. */
  get(key: string): RowWindow | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.window
  }
  set(key: string, result: string, window: RowWindow): void {
    let units = 0
    for (const text of window.text) units += text.length
    this.delete(key)
    this.entries.set(key, { window, units, result })
    let keys = this.byResult.get(result)
    if (!keys) this.byResult.set(result, keys = new Set())
    keys.add(key)
    this.used += units
    while (this.entries.size > 1 && (this.entries.size > this.maxWindows || this.used > this.maxUnits)) this.delete(this.entries.keys().next().value!)
  }
  /** Every window of one result (`generation:resultId`). */
  dropResult(result: string): void {
    for (const key of [...this.byResult.get(result) ?? []]) this.delete(key)
  }
  clear(): void { this.entries.clear(); this.byResult.clear(); this.used = 0 }
  private delete(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.used -= entry.units
    const keys = this.byResult.get(entry.result)
    keys?.delete(key)
    if (keys?.size === 0) this.byResult.delete(entry.result)
  }
}

/**
 * Owns the results worker and hands it the results port: the page asks main for the port, accepts exactly one port
 * posted by its own window while it waits for one, and transfers it to the worker. A worker that fails is recreated and
 * given a new port, at most 3 times a minute; after that results cannot be displayed until the workbench reloads.
 */
export class ResultClient implements Disposable {
  private readonly api: Pick<VariaApi, 'openResultsPort'>
  private readonly createWorker: () => WorkerLike
  private readonly window: WindowLike
  private readonly now: () => number
  private readonly schedule: (callback: () => void) => void
  private readonly pending = new Map<number, Pending>()
  private readonly results = new Map<string, ResultState>()
  /** Views' states by their ids (`generation:resultId#viewId`); they go with their result. */
  private readonly views = new Map<string, ResultState>()
  private readonly queryListeners = new Map<string, Set<(event: QueryEvent) => void>>()
  private readonly memoryListeners: Record<MemoryFeature, Set<(memory: MemoryReport) => void>> = { results: new Set(), index: new Set() }
  private readonly generationListeners = new Set<(generation: number) => void>()
  private readonly releaseListeners = new Set<(keys: readonly ResultKey[]) => void>()
  private readonly lives = new Map<number, LiveState>()
  /** Result ids to close, by generation, until the port is attached (or main has room for the request again). */
  private readonly closeQueue = new Map<number, Set<number>>()
  private readonly timers: Timers
  private closeRetry: unknown
  readonly windows: WindowCache
  private worker: WorkerLike
  private attached!: Promise<void>
  private awaitingPort!: Set<(error?: Error) => void>
  private resolveAttached!: () => void
  private rejectAttached!: (error: Error) => void
  private expecting = false
  private portReady = false
  private restarts: number[] = []
  private failure: string | undefined
  private nextId = 1
  private generation = 0
  private status: BackendStatus = 'starting'
  private readonly windowReads = new ReadQueue(g.fetchesPerClient, g.speculativeReads)
  private readonly detailReads = new ReadQueue(g.detailReads)
  private windowRequests = 0
  private disposed = false

  /** `windowCache` bounds the windows every result shares (default 256 windows and 16 Mi UTF-16 units). */
  constructor(o: {
    api: Pick<VariaApi, 'openResultsPort'>; createWorker: () => WorkerLike; window: WindowLike; now?: () => number; schedule?: (callback: () => void) => void
    windowCache?: { windows?: number; units?: number }; timers?: Timers
  }) {
    this.api = o.api
    this.timers = o.timers ?? browserTimers
    this.windows = new WindowCache(o.windowCache?.windows, o.windowCache?.units)
    this.createWorker = o.createWorker
    this.window = o.window
    this.now = o.now ?? (() => Date.now())
    this.schedule = o.schedule ?? (callback => requestFrame(callback))
    this.window.addEventListener('message', this.onWindowMessage)
    this.worker = this.startWorker()
    this.openPort()
  }

  /** Resolves once the worker holds a results port. */
  ready(): Promise<void> { return this.attached }
  /** Why results cannot be displayed, once the worker failed too often. */
  get failed(): string | undefined { return this.failure }
  get backendGeneration(): number { return this.generation }
  /** Results this client still tracks: neither released nor from an earlier generation. */
  get trackedResults(): number { return this.results.size }
  get backendStatus(): BackendStatus { return this.status }
  /** Window requests waiting for the worker, across every result (grids share a limit of 16). */
  get windowsInFlight(): number { return this.windowRequests }
  /** Live streams that have not ended. */
  get liveStreams(): number { return this.lives.size }
  /** Result ids waiting for the port to close them. */
  get queuedCloses(): number { let count = 0; for (const ids of this.closeQueue.values()) count += ids.size; return count }

  /** The result's handle; opening the same result again returns the same handle until it is disposed. */
  open(descriptor: ResultDescriptor): ResultHandle {
    const state = this.state(descriptor)
    if (state.handle) return state.handle
    return this.handleFor(state, () => this.release([{ generation: state.key.generation, resultId: state.key.resultId }]))
  }

  /** Views open on this client (test mode and checks). */
  get trackedViews(): number { return this.views.size }

  private handleFor<T extends ResultHandle>(state: ResultState, close: () => Promise<void>, extra?: (handle: ResultHandle) => Omit<T, keyof ResultHandle>): T {
    const listeners = new Set<() => void>()
    const shape = (o: WindowShape) => {
      const colStart = Math.max(0, Math.min(state.columns.length, o.colStart ?? 0))
      const colEnd = Math.max(colStart, Math.min(state.columns.length, o.colEnd ?? state.columns.length))
      return { colStart, colEnd, maxCellChars: Math.min(o.maxCellChars ?? wire.worker.displayCharacters, wire.cell.document), display: !!o.display }
    }
    const handle: ResultHandle = {
      key: state.key,
      columns: state.columns,
      getSnapshot: () => state.snapshot,
      subscribe: listener => {
        listeners.add(listener)
        state.listeners.add(listener)
        return () => { listeners.delete(listener); state.listeners.delete(listener) }
      },
      getWindow: (first, count, o = {}) => this.fetchWindow(state, handle, first, count, shape(o), o),
      windowQueued: (grid, signal) => this.windowReads.queued(grid, signal),
      promoteWindow: (grid, signal) => this.windowReads.promote(grid, signal),
      peekWindow: (first, count, o = {}) => {
        const s = shape(o)
        return this.windows.get(WindowCache.key(state.id, Math.max(0, Math.floor(first)), Math.floor(count), s.colStart, s.colEnd, s.maxCellChars, s.display))
      },
      prefetch: (first, count, signal, grid) => {
        void this.read(state, handle, 'prefetch', id => ({
          type: 'prefetch', id, key: state.key, wires: state.wires, first, count: Math.min(count, state.snapshot.rowsAvailable - first)
        }), { signal, grid }).catch(() => { /* Speculation only. The grid asks for visible rows independently. */ })
      },
      measure: async (first, count, colStart, colEnd, signal) => {
        const response = await this.read(state, handle, 'detail', id => ({ type: 'measure', id, key: state.key, wires: state.wires, first, count: Math.min(count, state.snapshot.rowsAvailable - first), colStart, colEnd }), { signal })
        if (response.type !== 'measure') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return { rows: response.rows, widths: response.widths }
      },
      getCell: async (row, col, o) => {
        this.usable(state)
        const response = await this.request(id => ({ type: 'cell', id, key: state.key, wires: state.wires, row, col, ...o?.format ? { format: o.format } : {} }), o?.signal)
        if (response.type !== 'cell') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return { text: response.text, isNull: response.isNull, truncated: response.truncated, error: response.error, formatted: response.formatted, ...response.refused ? { refused: response.refused } : {} }
      },
      rowBytes: async (first, count, signal) => {
        this.usable(state)
        // Main counts a request its schema refuses toward closing the port, so a bad range never leaves the page.
        if (!Number.isSafeInteger(first) || first < 0 || !Number.isInteger(count)) throw new ResultError('INVALID_PARAMS', 'The row range is invalid.')
        if (count < 1) return { first, bytes: [], rowsAvailable: state.snapshot.rowsAvailable, estimated: [] }
        const response = await this.read(state, handle, 'detail', id => ({ type: 'rowBytes', id, key: state.key, firstRow: first, count: Math.min(count, wire.rowSizes.maxRows) }), { signal })
        if (response.type !== 'rowBytes') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return { first: response.firstRow, bytes: response.bytes, rowsAvailable: response.rowsAvailable, estimated: response.estimated }
      },
      profile: async (columns, signal, onProgress) => {
        this.usable(state)
        if (columns.length > wire.profile.maxColumns || new Set(columns).size !== columns.length || columns.some(column => !Number.isInteger(column) || column < 0 || column >= state.columns.length))
          throw new ResultError('INVALID_PARAMS', 'Each profiled column must be a distinct column of the result.')
        const requested = [...columns]
        const response = await this.read(state, handle, 'detail', id => ({ type: 'profile', id, key: state.key, columns: requested }), { signal }, onProgress)
        if (response.type !== 'profile') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result
      },
      distinct: async (column, o = {}) => {
        this.usable(state)
        if (!Number.isInteger(column) || column < 0 || column >= state.columns.length) throw new ResultError('INVALID_PARAMS', 'The column is not one of the result\'s.')
        const keptViewId = o.kept?.key.view
        if (o.kept && (keptViewId === undefined || o.kept.key.generation !== state.key.generation || o.kept.key.resultId !== state.key.resultId))
          throw new ResultError('INVALID_PARAMS', 'Kept values are read through a view of the same result.')
        // A snapshot built just before the abort reached the worker is one nobody holds: it is closed, or it would keep its
        // memory and one of the result's snapshots until the result goes.
        const owned = { generation: state.key.generation, resultId: state.key.resultId }
        const late = (message: WorkerResponse) => {
          if (message.type !== 'distinct' || !('snapshotId' in message.result)) return
          const { snapshotId } = message.result
          void this.request(id => ({ type: 'distinct', id, key: owned, request: { kind: 'close', snapshotIds: [snapshotId] } })).catch(() => {})
        }
        const response = await this.request(id => ({ type: 'distinct', id, key: state.key, request: { kind: 'open', column, ...(keptViewId === undefined ? {} : { keptViewId }) } }), o.signal, late, o.onProgress)
        if (response.type !== 'distinct' || !('snapshotId' in response.result)) throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        // The snapshot outlives the view it was read through: its requests go through its result.
        const owner = state.base === undefined ? state : this.results.get(state.base)
        if (!owner) throw new ResultError('RESULT_RELEASED', released)
        return this.distinctList(owner, column, response.result)
      },
      close,
      sort: (keys, o) => this.sort(state.base === undefined ? state : this.results.get(state.base), keys, o),
      identify: async (by, o = {}) => {
        this.usable(state)
        const column = o.column
        if ((by === 'column') !== (column !== undefined) || (column !== undefined && (!Number.isInteger(column) || column < 0 || column >= state.columns.length)))
          throw new ResultError('INVALID_PARAMS', 'The column is not one of the result\'s.')
        const key = { generation: state.key.generation, resultId: state.key.resultId }
        const response = await this.request(id => ({ type: 'identity', id, key, request: { method: 'identify', by, ...(column === undefined ? {} : { column }) } }), o.signal)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsIdentifyResult
      },
      rowIds: async (first, count, signal) => {
        this.usable(state)
        if (!Number.isSafeInteger(first) || first < 0 || !Number.isInteger(count)) throw new ResultError('INVALID_PARAMS', 'The row range is invalid.')
        if (count < 1) return { firstRow: first, ids: [], rows: state.snapshot.rowsAvailable }
        const response = await this.request(id => ({ type: 'identity', id, key: state.key, request: { method: 'rowIds', firstRow: first, count: Math.min(count, wire.identity.maxRows) } }), signal)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsRowIdsResult
      },
      findRows: async (ids, signal) => {
        this.usable(state)
        if (ids.length < 1 || ids.length > wire.identity.maxFind || ids.some(id => !Number.isSafeInteger(id) || id < 0)) throw new ResultError('INVALID_PARAMS', 'Between 1 and 10,000 row identities are required.')
        const response = await this.request(id => ({ type: 'identity', id, key: state.key, request: { method: 'findRows', ids: [...ids] } }), signal)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsFindRowsResult
      },
      diffSeek: async (seek, signal) => {
        this.usable(state)
        const request = 'partnerOf' in seek ? { method: 'diffSeek' as const, partnerOf: seek.partnerOf } : { method: 'diffSeek' as const, from: seek.from, direction: seek.direction }
        if ('partnerOf' in seek ? !Number.isSafeInteger(seek.partnerOf) || seek.partnerOf < 0 : !Number.isSafeInteger(seek.from) || seek.from < -1 || (seek.direction !== 'next' && seek.direction !== 'previous'))
          throw new ResultError('INVALID_PARAMS', 'A seek needs a position and a direction, or the position whose possible match it finds.')
        const response = await this.request(id => ({ type: 'identity', id, key: state.key, request }), signal)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsDiffSeekResult
      },
      diff: async (right, o = {}) => {
        this.usable(state)
        const context = o.context ?? 1
        if (right.key.generation !== state.key.generation || right.key.resultId === state.key.resultId || !Number.isInteger(context) || context < -1 || context > wire.diff.maxContext)
          throw new ResultError('INVALID_PARAMS', 'Two results of the same query and a context of -1 to 100 rows are required.')
        const match = o.match
        if (match?.mode === 'columns' && (match.columns.length < 1 || match.columns.length > wire.diff.maxKeyColumns || new Set(match.columns).size !== match.columns.length || match.columns.some(column => !Number.isInteger(column) || column < 0 || column >= wire.page.maxColumns)))
          throw new ResultError('INVALID_PARAMS', 'Choose 1 to 16 different paired columns to match rows by.')
        const { layout, replaces, owner } = o
        if ((layout !== undefined && layout !== 'unified' && layout !== 'entry') || (replaces && (replaces.key.generation !== state.key.generation || replaces.key.resultId === state.key.resultId || replaces.key.resultId === right.key.resultId))
          || (owner && (owner.key.generation !== state.key.generation || (owner.key.resultId !== state.key.resultId && owner.key.resultId !== right.key.resultId))))
          throw new ResultError('INVALID_PARAMS', 'A comparison is written in one or two rows a change, and replaces another comparison of the same query.')
        const key = { generation: state.key.generation, resultId: state.key.resultId }
        // A diff answered just before the abort reached the worker is a stored result nobody holds: it is released.
        const late = (message: WorkerResponse) => {
          if (message.type !== 'identity') return
          const { descriptor } = message.result as ResultsDiffResult
          void this.release([{ generation: descriptor.generation, resultId: descriptor.resultId }]).catch(() => {})
        }
        const response = await this.request(id => ({ type: 'identity', id, key, request: { method: 'diff', right: right.key.resultId, exact: o.exact ?? false, context, ...match ? { match: match.mode === 'columns' ? { mode: 'columns', columns: [...match.columns] } : { mode: match.mode } } : {}, ...layout ? { layout } : {}, ...replaces ? { replaces: replaces.key.resultId } : {}, ...owner ? { owner: owner.key.resultId } : {} } }), o.signal, late, o.onProgress)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsDiffResult
      },
      pivot: async (spec, o = {}) => {
        this.usable(state)
        const columns = state.columns.length, valid = (column: number | undefined) => column !== undefined && Number.isInteger(column) && column >= 0 && column < columns
        // Main counts a request its schema refuses toward closing the port, so a bad pivot never leaves the page.
        if (spec.rows.length > wire.pivot.maxRowFields || new Set(spec.rows).size !== spec.rows.length || !spec.rows.every(valid)
          || (spec.column !== undefined && (!valid(spec.column) || spec.rows.includes(spec.column)))
          || spec.values.length < 1 || spec.values.length > wire.pivot.maxValues || spec.values.some(value => value.column === undefined ? value.aggregate !== 'count' : !valid(value.column)))
          throw new ResultError('INVALID_PARAMS', 'A pivot takes up to 8 distinct row columns, a column group that is not one of them, and 1 to 16 values of the result\'s columns.')
        // A pivot answered just before the abort reached the worker is a stored result nobody holds: it is released.
        const late = (message: WorkerResponse) => {
          if (message.type !== 'identity') return
          const { descriptor } = message.result as ResultsPivotResult
          void this.release([{ generation: descriptor.generation, resultId: descriptor.resultId }]).catch(() => {})
        }
        const request = { method: 'pivot' as const, rows: [...spec.rows], ...(spec.column === undefined ? {} : { column: spec.column }), values: spec.values.map(value => ({ ...value })) }
        const response = await this.request(id => ({ type: 'identity', id, key: state.key, request }), o.signal, late, o.onProgress)
        if (response.type !== 'identity') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result as ResultsPivotResult
      },
      search: async (text, fromRow, o = {}) => {
        this.usable(state)
        // Main counts a request its schema refuses toward closing the port, so a bad search never leaves the page.
        if (text.length < 1 || text.length > wire.search.maxText || !Number.isSafeInteger(fromRow) || fromRow < 0) throw new ResultError('INVALID_PARAMS', 'The search is invalid.')
        const maxMatches = Math.max(1, Math.min(wire.search.maxMatches, Math.floor(o.maxMatches ?? wire.search.maxMatches)))
        const response = await this.request(id => ({ type: 'search', id, key: state.key, text, fromRow, maxMatches, backward: !!o.backward }), o.signal)
        if (response.type !== 'search') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result
      },
      selectionStats: async (parts, o = {}) => {
        this.usable(state)
        if (parts.length < 1 || parts.length > wire.selectionStats.maxParts)
          throw new ResultError('INVALID_PARAMS', 'Selection summary requires 1 to 64 selection parts.')
        if (o.maxScanCells !== undefined && (!Number.isSafeInteger(o.maxScanCells) || o.maxScanCells < 1 || o.maxScanCells > wire.selectionStats.maxScanCells))
          throw new ResultError('INVALID_PARAMS', 'Selection scan cap is out of range.')
        const validRanges = (ranges: readonly (readonly [number, number])[], max: number): boolean => {
          if (ranges.length < 1 || ranges.length > wire.selectionStats.maxParts) return false
          let prev = -1
          for (const [first, last] of ranges) {
            if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || first > last || last > max || first <= prev) return false
            prev = last
          }
          return true
        }
        const maxCol = Math.min(state.columns.length - 1, wire.page.maxColumns - 1)
        if (maxCol < 0) return { cells: 0, scannedCells: 0, nonNull: 0, distinct: 0, distinctExact: true, numericCount: 0, partial: false }
        for (const part of parts) {
          if (!validRanges(part.rows, Number.MAX_SAFE_INTEGER) || !validRanges(part.columns, maxCol))
            throw new ResultError('INVALID_PARAMS', 'Selection parts must hold valid ascending, disjoint ranges.')
        }
        const { signal, rotated, maxScanCells } = o
        const selection: CopyPart[] = parts.map(part => ({
          rows: part.rows.map(([first, last]) => [first, last]), columns: part.columns.map(([first, last]) => [first, last])
        }))
        const response = await this.read(state, handle, 'detail', id => ({
          type: 'selectionStats', id, key: state.key, rowsAvailable: state.snapshot.rowsAvailable, parts: selection,
          columns: state.columns.map(column => ({
            dataType: column.dataType,
            ...(column.collation === undefined ? {} : { collation: column.collation }),
            ...(column.sortKind === undefined ? {} : { sortKind: column.sortKind }),
            ...(column.role === undefined ? {} : { role: column.role })
          })),
          ...(rotated ? { rotated: true } : {}),
          ...(maxScanCells === undefined ? {} : { maxScanCells })
        }), { signal })
        if (response.type !== 'selectionStats') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result
      },
      dispose: () => {
        for (const listener of listeners) state.listeners.delete(listener)
        listeners.clear()
        if (state.handle !== handle) return
        state.handle = undefined
        if (state.reads) this.rejectReads(abortError(), state)
        if (this.tracked(state)) this.windows.dropResult(state.id)
      }
    }
    const full = (extra ? Object.assign(handle, extra(handle)) : handle) as T
    state.handle = full
    return full
  }

  /** A snapshot's handle on its result's state (a snapshot read through a view belongs to the view's result); its requests
   *  are checked before the port, since main counts a request its schema refuses toward closing it. */
  private distinctList(state: ResultState, column: number, summary: ResultsDistinctResult): DistinctList {
    const key: ResultKey = { generation: state.key.generation, resultId: state.key.resultId }
    const { snapshotId } = summary
    let closed = false
    const search = (text: string | undefined) => {
      if (text !== undefined && (text.length < 1 || text.length > wire.search.maxText)) throw new ResultError('INVALID_PARAMS', 'Search for 1 to 1,024 characters.')
    }
    return {
      generation: key.generation, resultId: key.resultId, snapshotId, column, summary,
      read: async o => {
        this.usable(state)
        search(o.search)
        if ((o.order !== 'count' && o.order !== 'value') || !Number.isInteger(o.offset) || o.offset < 0 || o.offset > 2 ** 31 - 1 || !Number.isInteger(o.count) || o.count < 1 || o.count > wire.distinct.maxWindow)
          throw new ResultError('INVALID_PARAMS', 'A window of values needs an order, an offset and 1 to 512 values.')
        const response = await this.request(id => ({ type: 'distinct', id, key, request: { kind: 'read', snapshotId, order: o.order, offset: o.offset, count: o.count, ...(o.search === undefined ? {} : { search: o.search }) } }), o.signal)
        if (response.type !== 'distinct' || !('values' in response.result)) throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result
      },
      tick: async o => {
        this.usable(state)
        search(o.search)
        const groups = o.groups, ranges = o.ranges
        const index = (value: number, min: number) => Number.isInteger(value) && value >= min && value <= 2 ** 31 - 1
        if ((groups && (groups.length < 1 || groups.length > wire.distinct.maxWindow || groups.some(group => !index(group, 0))))
          || (ranges && (ranges.length < 1 || ranges.length > wire.distinct.maxWindow || ranges.some(([offset, count], at) => !index(offset, 0) || !index(count, 1) || (at > 0 && offset < ranges[at - 1][0] + ranges[at - 1][1]))))
          || [o.all, groups, ranges, o.invert].filter(Boolean).length > 1 || (o.search !== undefined && !o.all && !ranges) || (o.order === undefined) !== (ranges === undefined)
          || (o.toggle && !ranges) || (!o.all && !groups && !ranges && !o.invert && o.nulls === undefined))
          throw new ResultError('INVALID_PARAMS', 'Tick 1 to 512 values, every value, 1 to 512 ranges of the list, every value flipped, or NULL.')
        const response = await this.request(id => ({
          type: 'distinct', id, key,
          request: {
            kind: 'tick', snapshotId, checked: o.checked, ...(groups ? { groups: [...groups] } : {}), ...(o.all ? { all: true as const } : {}), ...(o.search === undefined ? {} : { search: o.search }), ...(o.nulls === undefined ? {} : { nulls: o.nulls }),
            ...(o.order === undefined ? {} : { order: o.order }), ...(ranges ? { ranges: ranges.map(([offset, count]) => [offset, count] as [number, number]) } : {}), ...(o.toggle ? { toggle: true as const } : {}), ...(o.invert ? { invert: true as const } : {})
          }
        }))
        if (response.type !== 'distinct' || !('nullsChecked' in response.result) || 'values' in response.result || 'snapshotId' in response.result) throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
        return response.result
      },
      close: async () => {
        if (closed) return
        closed = true
        // A released or lost result took its snapshots with it.
        if (!this.tracked(state)) return
        try { await this.request(id => ({ type: 'distinct', id, key, request: { kind: 'close', snapshotIds: [snapshotId] } })) } catch { /* Gone with its result. */ }
      }
    }
  }

  /** Combines 2 to 32 complete rows results of the same multi-server query into one stored combined result. */
  async combine(results: readonly ResultHandle[], o: { statementName?: string; signal?: AbortSignal } = {}): Promise<ResultsCombineResult> {
    if (results.length < 2 || results.length > 32) throw new ResultError('INVALID_PARAMS', 'Combining results requires 2 to 32 results.')
    const generation = results[0].key.generation
    const seen = new Set<number>()
    for (const item of results) {
      if (item.key.generation !== generation) throw new ResultError('INVALID_PARAMS', 'All combined results must belong to the same backend generation.')
      const state = this.results.get(keyOf(item.key))
      if (state) this.usable(state)
      else if (item.getSnapshot().state === 'lost') throw new ResultError('RESULT_UNAVAILABLE', unavailable)
      else if (item.getSnapshot().state === 'released') throw new ResultError('RESULT_RELEASED', released)
      else throw new ResultError('RESULT_UNAVAILABLE', unavailable)
      if (seen.has(item.key.resultId)) throw new ResultError('INVALID_PARAMS', 'Combined results must be distinct.')
      seen.add(item.key.resultId)
    }
    if (o.statementName !== undefined && (o.statementName.length < 1 || o.statementName.length > resultNameChars || refusedResultNameChars.test(o.statementName) || o.statementName.trim() !== o.statementName)) {
      throw new ResultError('INVALID_PARAMS', 'The combined statement name is invalid.')
    }
    const late = (message: WorkerResponse) => {
      if (message.type !== 'combined') return
      const { descriptor } = message.result
      void this.release([{ generation: descriptor.generation, resultId: descriptor.resultId }]).catch(() => {})
    }
    const resultIds = [...seen]
    const response = await this.request(
      id => ({ type: 'combine', id, generation, resultIds, ...(o.statementName === undefined ? {} : { statementName: o.statementName }) }),
      o.signal,
      late
    )
    if (response.type !== 'combined') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
    return response.result
  }

  /** results.view through the worker. A view built after its sort was given up is closed by the worker. */
  private async sort(base: ResultState | undefined, keys: readonly ViewSortKey[], o: { filters?: readonly ViewFilter[]; replaces?: ResultView; signal?: AbortSignal; onProgress?: OperationProgressListener } = {}): Promise<ResultView> {
    if (!base) throw new ResultError('RESULT_RELEASED', released)
    this.usable(base)
    const columnOf = (column: number) => Number.isInteger(column) && column >= 0 && column < base.columns.length
    if (keys.length > wire.views.maxKeys || new Set(keys.map(item => item.column)).size !== keys.length || keys.some(item => !columnOf(item.column)))
      throw new ResultError('INVALID_PARAMS', 'Each sort key needs a distinct column of the result.')
    // A groups filter goes as it was asked, without what the view said of it.
    const filters = o.filters?.length ? o.filters.map((item): ViewFilter => item.op === 'groups' ? { op: 'groups', column: item.column, snapshotId: item.snapshotId } : { ...item }) : undefined
    if (keys.length + (filters?.length ?? 0) === 0 || (filters?.length ?? 0) > wire.views.maxFilters
      || filters?.some(item => item.op === 'duplicates' ? item.columns.length === 0 || new Set(item.columns).size !== item.columns.length || !item.columns.every(columnOf)
        : item.op === 'kind' ? item.kinds.length < 1 || item.kinds.length > wire.diff.maxKinds || new Set(item.kinds).size !== item.kinds.length
          : item.op !== 'keepRows' && !columnOf(item.column)))
      throw new ResultError('INVALID_PARAMS', 'A view needs a sort key or a filter, on columns of the result.')
    const replaces = o.replaces && o.replaces.base === base.handle && this.views.has(`${base.id}#${o.replaces.viewId}`) ? o.replaces.viewId : undefined
    const sort = keys.map(item => ({ column: item.column, descending: item.descending, mode: item.mode }))
    const revision = base.snapshot.revision
    // The worker may have posted a successful view just before the abort. No handle will own it.
    const late = (message: WorkerResponse) => {
      if (message.type !== 'view') return
      if (replaces !== undefined) this.endView(this.views.get(`${base.id}#${replaces}`), 'released')
      void this.request(id => ({ type: 'viewClose', id, key: base.key, viewIds: [message.viewId] })).catch(() => {})
    }
    const response = await this.request(id => ({ type: 'view', id, key: base.key, sort, ...(filters ? { filters } : {}), ...(replaces === undefined ? {} : { replaces }) }), o.signal, late, o.onProgress)
    if (response.type !== 'view') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
    if (replaces !== undefined) this.endView(this.views.get(`${base.id}#${replaces}`), 'released')
    const key: ResultKey = { ...base.key, view: response.viewId }
    const state: ResultState = {
      key, id: `${base.id}#${response.viewId}`, columns: base.columns, wires: base.wires, listeners: new Set(), handle: undefined, reads: 0, scheduled: false, base: base.id,
      snapshot: { ...base.snapshot, rowsRead: response.rows, rowsStored: response.rows, rowsAvailable: response.rows, state: 'complete' }
    }
    // Released or lost while it sorted: the backend dropped the view with its result.
    if (!this.tracked(base)) state.snapshot = { ...state.snapshot, state: base.snapshot.state }
    // Switched while it sorted (the backend drops a result's views when it changes where its rows live, and may say so
    // before it answers): the view is gone too, and asking the backend to close it is harmless if it is.
    else if (base.snapshot.revision !== revision) {
      this.views.set(state.id, state)
      void this.closeView(state)
    }
    else this.views.set(state.id, state)
    const baseHandle = base.handle ?? this.handleFor(base, () => this.release([{ generation: base.key.generation, resultId: base.key.resultId }]))
    return this.handleFor<ResultView>(state, () => this.closeView(state), () => ({ viewId: response.viewId, base: baseHandle, keys: sort, filters: response.filters ?? [], rows: response.rows, baseRows: response.baseRows, complete: response.complete, approximate: response.approximate }))
  }

  /** results.viewClose: the view's windows and pages go at once; a failure (its result already released) changes nothing. */
  private async closeView(state: ResultState): Promise<void> {
    if (!this.views.has(state.id)) return
    this.endView(state, 'released')
    try { await this.request(id => ({ type: 'viewClose', id, key: { generation: state.key.generation, resultId: state.key.resultId }, viewIds: [state.key.view!] })) }
    catch { /* The view went with its result, or with the backend. */ }
  }

  private endView(state: ResultState | undefined, as: 'released' | 'lost'): void {
    if (!state || this.views.get(state.id) !== state) return
    this.views.delete(state.id)
    this.windows.dropResult(state.id)
    if (state.snapshot.state !== 'lost') this.publish(state, { ...state.snapshot, state: as })
  }

  private tracked(state: ResultState): boolean { return this.results.get(state.id) === state || this.views.get(state.id) === state }

  /** Events of one running script (from main, through the worker). */
  onQueryEvent(queryId: string, listener: (event: QueryEvent) => void): Disposable {
    const listeners = this.queryListeners.get(queryId) ?? new Set()
    listeners.add(listener)
    this.queryListeners.set(queryId, listeners)
    return { dispose: () => { listeners.delete(listener); if (listeners.size === 0) this.queryListeners.delete(queryId) } }
  }

  onMemory(listener: (memory: MemoryReport) => void, feature: MemoryFeature = 'results'): Disposable {
    const listeners = this.memoryListeners[feature]
    listeners.add(listener)
    return { dispose: () => { listeners.delete(listener) } }
  }

  /** A new backend generation: every result of an earlier one is lost (their handles already say so). */
  onGeneration(listener: (generation: number) => void): Disposable {
    this.generationListeners.add(listener)
    return { dispose: () => { this.generationListeners.delete(listener) } }
  }
  onRelease(listener: (keys: readonly ResultKey[]) => void): Disposable {
    this.releaseListeners.add(listener)
    return { dispose: () => { this.releaseListeners.delete(listener) } }
  }

  /** The summary's descriptors are final; events for the script that arrive later change nothing. */
  applySummary(summary: Pick<QueryResult, 'resultSets' | 'planSets'>): void {
    // A summary may overtake its residence event (the event comes through the worker): a newer revision is revised here.
    for (const descriptor of summary.resultSets) {
      const state = this.state(descriptor)
      if ((descriptor.revision ?? 0) > (state.snapshot.revision ?? 0)) this.revise(state, descriptor, true)
      else this.update(state, descriptor, true)
    }
    for (const descriptor of summary.planSets ?? []) this.update(this.state(descriptor), descriptor, true)
  }

  /** Releases results in the backend (results.close); their pages leave the worker's cache and their windows this
   *  client's, and this client forgets them (handles still report them released). While the results port is down the
   *  ids wait, and are closed once a port is attached. */
  release(keys: readonly ResultKey[]): Promise<void> {
    for (const listener of this.releaseListeners) listener(keys)
    let queued = this.queuedCloses
    for (const key of keys) {
      const state = this.results.get(keyOf(key))
      if (state) {
        this.publish(state, { ...state.snapshot, state: state.snapshot.state === 'lost' ? 'lost' : 'released' })
        this.untrack(state)
      }
      if (this.generation !== 0 && key.generation !== this.generation) continue
      const ids = this.closeQueue.get(key.generation) ?? new Set<number>()
      if (queued >= maxQueuedCloses || ids.has(key.resultId)) continue
      ids.add(key.resultId)
      queued++
      this.closeQueue.set(key.generation, ids)
    }
    return this.flushCloses()
  }

  /**
   * Starts a live subscription. Each event reaches `onEvent` after the tables it carries are applied (`applyLive`) and
   * the results it retires forgotten; the caller applies the event synchronously and then calls `ack`. When the stream
   * ends, its results are forgotten too, except those a finished source kept, which stay readable until `release`. A
   * failure (the port, the worker, a refused request, a lost backend) settles `done` as a value.
   */
  live(params: LiveSubscribeParams, onEvent: (event: LiveEvent, bytes: number) => void): LiveStream {
    const id = this.nextId++
    let settle!: (result: ApiResult<LiveEnd>) => void
    const done = new Promise<ApiResult<LiveEnd>>(resolve => { settle = resolve })
    let ended = false
    const state: LiveState = {
      onEvent, results: new Map(), sent: false, cancelled: false,
      end: result => {
        if (ended) return
        ended = true
        if (this.lives.get(id) === state) this.lives.delete(id)
        settle(result)
      }
    }
    const stream: LiveStream = {
      subscriptionId: params.subscriptionId,
      done,
      update: async patch => {
        if (ended || state.cancelled) return { ok: false, error: liveEnded, code: 'NOT_FOUND' }
        try {
          const response = await this.request(request => ({ type: 'liveUpdate', id: request, live: id, params: { ...patch, subscriptionId: params.subscriptionId, source: params.source } }))
          return response.type === 'liveUpdated' ? { ok: true, value: response.result } : failureOf(undefined)
        } catch (error) { return failureOf(error) }
      },
      cancel: () => {
        if (ended || state.cancelled) return
        state.cancelled = true
        // Never sent (the port has not attached): nothing ran, so it ends now rather than when, or if, the port comes.
        if (!state.sent) return state.end({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } })
        this.worker.postMessage({ type: 'cancel', id })
      },
      ack: bytes => { if (!ended && state.sent) this.worker.postMessage({ type: 'liveAck', id, bytes }) }
    }
    if (this.failure) state.end({ ok: false, error: this.failure, code: 'RESULT_DECODER_FAILED' })
    else if (this.disposed) state.end({ ok: false, error: closedSentence, code: 'PORT_CLOSED' })
    else {
      this.lives.set(id, state)
      const worker = this.worker
      this.attached.then(() => {
        if (ended || this.worker !== worker) return
        state.sent = true
        worker.postMessage({ type: 'live', id, params })
      }, error => state.end(failureOf(error)))
    }
    return stream
  }

  /** A live table's descriptor: creates or updates its result as query events do, so a handle's listeners hear an append
   *  table grow. */
  applyLive(descriptor: ResultDescriptor): void {
    this.update(this.state(descriptor), descriptor, false)
  }

  /** Results the backend already released (a live tick retired them, or their subscription ended): handles report them
   *  released, their windows go, and the worker drops their pages, with no results.close. */
  forget(keys: readonly ResultKey[]): void { this.drop(keys, 'released') }

  /** Results gone from the backend: released by it, or lost with it. */
  private drop(keys: readonly ResultKey[], as: 'released' | 'lost'): void {
    const batches = new Map<number, number[]>()
    for (const key of keys) {
      const state = this.results.get(keyOf(key))
      if (state) {
        this.publish(state, { ...state.snapshot, state: state.snapshot.state === 'lost' ? 'lost' : as })
        this.untrack(state)
      }
      // An earlier generation's pages are already gone from the worker.
      if (this.generation !== 0 && key.generation !== this.generation) continue
      const ids = batches.get(key.generation) ?? []
      ids.push(key.resultId)
      batches.set(key.generation, ids)
    }
    if (this.failure || this.disposed) return
    for (const [generation, resultIds] of batches) this.worker.postMessage({ type: 'forget', generation, resultIds })
  }

  /** Test mode's cache counters; the worker's are 0 while it has no port. */
  async stats(): Promise<ClientStats> {
    let workerBytes = 0, workerPages = 0, workerWireBytes = 0, workerColumns = 0
    if (this.portReady && !this.failure) {
      const response = await this.request(id => ({ type: 'stats', id })).catch(() => undefined)
      if (response?.type === 'stats') { workerBytes = response.bytes; workerPages = response.pages; workerWireBytes = response.wireBytes; workerColumns = response.columns }
    }
    return { workerBytes, workerPages, workerWireBytes, workerColumns, uiWindows: this.windows.size, uiUnits: this.windows.units, inflight: this.pending.size }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.window.removeEventListener('message', this.onWindowMessage)
    if (this.closeRetry !== undefined) this.timers.clearTimeout(this.closeRetry)
    this.worker.terminate()
    this.rejectAttached(new ResultError('PORT_CLOSED', closedSentence))
    this.rejectAll(new ResultError('PORT_CLOSED', closedSentence))
    this.endLives({ ok: false, error: closedSentence, code: 'PORT_CLOSED' })
    this.queryListeners.clear()
    for (const listeners of Object.values(this.memoryListeners)) listeners.clear()
    this.generationListeners.clear()
    this.releaseListeners.clear()
    this.windows.clear()
  }

  private async flushCloses(): Promise<void> {
    if (!this.portReady || this.failure || this.disposed || this.closeQueue.size === 0) return
    const batches = [...this.closeQueue]
    this.closeQueue.clear()
    for (const [generation, set] of batches) {
      const ids = [...set]
      for (let at = 0; at < ids.length; at += 1024) {
        const resultIds = ids.slice(at, at + 1024)
        // The answer's usedBytes is not shown: the backend reports the fall as a results.memory event before it answers,
        // and an answer could arrive after a newer event or summary.
        try { await this.request(id => ({ type: 'close', id, generation, resultIds })) }
        catch (error) {
          // The port or the worker went away before main had them: they wait for the next port. Main refuses requests
          // past its limit (reads in flight count too): they are sent again shortly.
          const code = error instanceof ResultError ? error.code : undefined
          if (code === 'PORT_CLOSED' || code === 'RESULT_DECODER_FAILED' || code === 'TOO_MANY_REQUESTS') {
            const again = this.closeQueue.get(generation) ?? new Set<number>()
            for (const resultId of resultIds) again.add(resultId)
            this.closeQueue.set(generation, again)
          }
          if (code === 'TOO_MANY_REQUESTS' && this.closeRetry === undefined && !this.disposed) {
            this.closeRetry = this.timers.setTimeout(() => { this.closeRetry = undefined; void this.flushCloses() }, g.busyRetryMs)
          }
        }
      }
    }
  }

  private startWorker(): WorkerLike {
    const worker = this.createWorker()
    this.portReady = false
    this.attached = new Promise((resolve, reject) => { this.resolveAttached = resolve; this.rejectAttached = reject })
    // Use one subscription per worker. An abandoned request can detach even if the port never arrives.
    const waiting = new Set<(error?: Error) => void>()
    this.awaitingPort = waiting
    this.attached.then(() => { for (const finish of waiting) finish() }, error => { for (const finish of waiting) finish(error) })
    worker.addEventListener('message', event => { if (this.worker === worker) this.received(event.data) })
    worker.addEventListener('error', () => { if (this.worker === worker) this.workerFailed() })
    worker.addEventListener('messageerror', () => { if (this.worker === worker) this.workerFailed() })
    return worker
  }

  private openPort(): void {
    this.expecting = true
    this.api.openResultsPort().then(result => { if (!result.ok) this.portFailed(result.error) }, () => this.portFailed('The results connection could not be opened.'))
  }

  private portFailed(message: string): void {
    this.expecting = false
    this.portReady = false
    this.rejectAttached(new ResultError('PORT_CLOSED', message))
  }

  /** Only a port this page's own window posted, while one is expected, and exactly one. */
  private readonly onWindowMessage = (event: PortMessageEvent): void => {
    if (!this.expecting || event.source !== this.window) return
    const data = event.data as { type?: unknown } | null
    if (data === null || typeof data !== 'object' || data.type !== 'varia:results-port' || event.ports.length !== 1) return
    this.expecting = false
    const port = event.ports[0]
    this.worker.postMessage({ type: 'attach', port }, [port])
    this.portReady = true
    this.resolveAttached()
    void this.flushCloses()
  }

  private workerFailed(): void {
    this.portReady = false
    this.rejectAll(new ResultError('RESULT_DECODER_FAILED', workerStopped))
    // Main cancels the old port's streams when the new worker's port opens, and the backend releases their results.
    this.endLives({ ok: false, error: workerStopped, code: 'RESULT_DECODER_FAILED' })
    // Requests still waiting for the failed worker's port fail with it (a port it already had changes nothing).
    this.rejectAttached(new ResultError('RESULT_DECODER_FAILED', workerStopped))
    this.worker.terminate()
    const now = this.now()
    this.restarts = this.restarts.filter(at => now - at < 60_000)
    if (this.restarts.length >= 3 || this.disposed) {
      this.failure = decoderFailed
      this.rejectAttached(new ResultError('RESULT_DECODER_FAILED', decoderFailed))
      return
    }
    this.restarts.push(now)
    this.worker = this.startWorker()
    this.openPort()
  }

  private endLives(result: ApiResult<LiveEnd>): void {
    for (const state of [...this.lives.values()]) this.liveEnded(state, result)
  }

  private rejectReads(error: Error, state?: ResultState): void {
    this.windowReads.reject(error, state)
    this.detailReads.reject(error, state)
    if (state?.cancelReads) for (const cancel of state.cancelReads) cancel(error)
  }

  private rejectAll(error: Error): void {
    this.rejectReads(error)
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const request of pending) request.reject(error)
  }

  private waitForPort(signal?: AbortSignal, state?: ResultState): Promise<void> {
    const waiting = this.awaitingPort
    return new Promise((resolve, reject) => {
      const abort = () => finish(abortError())
      const finish = (error?: Error) => {
        waiting.delete(finish)
        state?.cancelReads?.delete(finish)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve()
      }
      waiting.add(finish)
      if (state) (state.cancelReads ??= new Set()).add(finish)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  /** Sends a worker request. Aborting it rejects at once; with `late`, an answer that still comes (sent before the cancel
   *  reached the worker) goes to `late`, and the worker's answer to the cancel ends the wait. */
  private async request(build: (id: number) => WorkerRequest, signal?: AbortSignal, late?: (message: WorkerResponse) => void, progress?: OperationProgressListener, read?: { state: ResultState; abandon(error: Error): void }): Promise<WorkerResponse> {
    if (this.disposed) throw new ResultError('PORT_CLOSED', closedSentence)
    if (this.failure) throw new ResultError('RESULT_DECODER_FAILED', this.failure)
    if (signal?.aborted) throw abortError()
    const worker = this.worker
    if (this.expecting && (signal || read)) await this.waitForPort(signal, read?.state)
    else await this.attached
    if (signal?.aborted) throw abortError()
    if (this.disposed) throw new ResultError('PORT_CLOSED', closedSentence)
    if (this.worker !== worker || this.failure) throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
    const id = this.nextId++
    const request = build(id)
    return new Promise<WorkerResponse>((resolve, reject) => {
      const detach = () => {
        signal?.removeEventListener('abort', onAbort)
        read?.state.cancelReads?.delete(cancel)
      }
      const cancel = (error: Error) => {
        if (!this.pending.has(id)) return
        detach()
        // A posted backend detail operation always returns a terminal reply, even after cancellation. Let
        // its caller go now but keep its slot until then. A row-size operation cannot be stopped in main.
        if (read && (request.type === 'rowBytes' || request.type === 'profile' || request.type === 'selectionStats')) {
          read.abandon(error)
          const retired = () => reject(error)
          this.pending.set(id, { resolve: retired, reject: retired })
        } else {
          if (late) this.pending.set(id, { resolve: late, reject: () => {} })
          else this.pending.delete(id)
          reject(error)
        }
        if (request.type !== 'rowBytes') {
          try { worker.postMessage({ type: 'cancel', id }) }
          catch { /* A reply or a worker failure still settles a posted detail. */ }
        }
      }
      const onAbort = () => cancel(abortError())
      signal?.addEventListener('abort', onAbort, { once: true })
      if (read) (read.state.cancelReads ??= new Set()).add(cancel)
      this.pending.set(id, {
        resolve: message => { detach(); resolve(message) },
        reject: error => { detach(); reject(error) },
        ...progress ? { progress } : {}
      })
      try { worker.postMessage(request) }
      catch (error) {
        this.pending.delete(id)
        detach()
        reject(error)
      }
    })
  }

  private received(message: WorkerResponse): void {
    switch (message.type) {
      case 'window': case 'prefetched': case 'cell': case 'closed': case 'rowBytes': case 'measure': case 'stats': case 'liveUpdated': case 'view': case 'viewClosed': case 'identity': case 'search': case 'profile': case 'selectionStats': case 'distinct': case 'combined': {
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        pending?.resolve(message)
        return
      }
      case 'error': {
        const live = this.lives.get(message.id)
        if (live) return this.liveEnded(live, { ok: false, error: message.message, code: message.code })
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        pending?.reject(new ResultError(message.code, message.message))
        return
      }
      case 'progress': return this.pending.get(message.id)?.progress?.(message.phase, message.percent)
      case 'live': return this.liveEvent(message.id, message.bytes, message.event)
      case 'liveEnd': {
        const live = this.lives.get(message.id)
        return live && this.liveEnded(live, { ok: true, value: message.result })
      }
      case 'query': return this.queryEvent(message.queryId, message.event)
      case 'memory': {
        const { type, feature, ...report } = message
        return this.memoryChanged(feature, report)
      }
      case 'backend': return this.backend(message.generation, message.status)
    }
  }

  /** Tables are applied, and only this stream's own retired results forgotten (never a query's), before the page sees
   *  the event; a cancelled stream's events still count its results, so its end releases them. */
  private liveEvent(id: number, bytes: number, event: LiveEvent): void {
    const state = this.lives.get(id)
    if (!state) return
    if (event.type === 'live.tick') {
      for (const sample of event.samples) {
        for (const entry of [...sample.tables ?? [], ...sample.append ?? []]) {
          const { generation, resultId } = entry.descriptor
          this.applyLive(entry.descriptor)
          state.results.set(keyOf({ generation, resultId }), { generation, resultId })
          const retired = (entry.retired ?? []).map(retiredId => ({ generation, resultId: retiredId })).filter(key => state.results.delete(keyOf(key)))
          if (retired.length > 0) this.forget(retired)
        }
      }
    }
    if (state.cancelled) return
    try { state.onEvent(event, bytes) } catch { /* The page's failure must not stop the stream's bookkeeping. */ }
  }

  /** The backend released every result of an ended stream but those a finished source kept; a stream that ended with
   *  its backend lost them. A source can finish while its cancel is on the way: nobody reads what it kept then, so those
   *  are closed at once rather than held against the budget until the backend restarts. */
  private liveEnded(state: LiveState, result: ApiResult<LiveEnd>): void {
    const kept = new Set(result.ok && result.value.ended === 'sourceEnded' ? result.value.kept ?? [] : [])
    const lost = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'RESULT_UNAVAILABLE')
    const results = [...state.results.values()]
    this.drop(results.filter(key => !kept.has(key.resultId)), lost ? 'lost' : 'released')
    if (state.cancelled && kept.size > 0) void this.release(results.filter(key => kept.has(key.resultId)))
    state.end(result)
  }

  private memoryChanged(feature: MemoryFeature, report: MemoryReport): void {
    for (const listener of [...this.memoryListeners[feature]]) listener(report)
  }

  private backend(generation: number, status: BackendStatus): void {
    const restarting = status === 'restarting' && this.status !== status
    this.status = status
    // Seq 0 clears a feature until the new backend reports its budget. A restarting backend's generation is retired.
    if (generation !== this.generation || restarting) {
      const reset = { usedBytes: 0, globalBytes: 0, generation: status === 'restarting' ? 0 : generation, seq: 0 }
      this.memoryChanged('results', reset)
      this.memoryChanged('index', reset)
    }
    if (generation === this.generation) return
    this.generation = generation
    // The backend that held them is gone, and with it their results.
    for (const queued of [...this.closeQueue.keys()]) if (queued !== generation) this.closeQueue.delete(queued)
    for (const state of [...this.results.values()]) {
      if (state.key.generation === generation) continue
      if (state.snapshot.state !== 'lost') this.publish(state, { ...state.snapshot, state: 'lost' })
      this.untrack(state)
    }
    for (const listener of [...this.generationListeners]) listener(generation)
  }

  /** A result leaves with its views, which report what became of it. */
  private untrack(state: ResultState): void {
    if (this.results.get(state.id) === state) this.results.delete(state.id)
    this.windows.dropResult(state.id)
    for (const view of [...this.views.values()]) if (view.base === state.id) this.endView(view, state.snapshot.state === 'lost' ? 'lost' : 'released')
  }

  private queryEvent(queryId: string, event: QueryEvent): void {
    if (event.type === 'resultSet.opened' || event.type === 'resultSet.closed') this.update(this.state(event.descriptor), event.descriptor, false)
    else if (event.type === 'resultSet.residence') {
      // A switch never opens a result: one released before its late residence event (the summary overtook it) stays released.
      const state = this.results.get(keyOf(event.descriptor))
      if (state) this.revise(state, event.descriptor)
    }
    else if (event.type === 'resultSet.meta') {
      const state = this.results.get(keyOf({ generation: event.generation, resultId: event.resultId }))
      if (state) this.update(state, { rolledBackPreview: event.rolledBackPreview }, false)
    }
    else if (event.type === 'progress') {
      for (const item of event.results) {
        const state = this.results.get(keyOf({ generation: this.generation, resultId: item.resultId }))
        if (state && !state.settled) this.update(state, item, false)
      }
    }
    for (const listener of [...this.queryListeners.get(queryId) ?? []]) listener(event)
  }

  private state(descriptor: ResultDescriptor): ResultState {
    const key = { generation: descriptor.generation, resultId: descriptor.resultId }
    const existing = this.results.get(keyOf(key))
    if (existing) return existing
    const state: ResultState = {
      key, id: keyOf(key), columns: descriptor.columns, wires: descriptor.columns.map(column => column.wire), listeners: new Set(), handle: undefined, reads: 0, scheduled: false,
      snapshot: { rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, truncatedCells: 0, state: 'open', incomplete: false }
    }
    this.update(state, descriptor, false)
    // A result of an earlier generation can never be read, so it is not tracked.
    if (this.generation !== 0 && key.generation !== this.generation) state.snapshot = { ...state.snapshot, state: 'lost' }
    else this.results.set(state.id, state)
    return state
  }

  /** A BigQuery result switched residence under a new revision: the rows read under the old one are stale, so the worker
   *  drops its pages and the window cache its windows, and its counters start again from the new descriptor. The grid
   *  keeps its scroll and reads the rows again. */
  private revise(state: ResultState, descriptor: ResultDescriptor, final = false): void {
    if ((descriptor.revision ?? 0) <= (state.snapshot.revision ?? 0) || !this.tracked(state)) return this.update(state, descriptor, final)
    this.windows.dropResult(state.id)
    // The backend dropped the result's views with its old pages: theirs go too, and each reports itself released.
    for (const view of [...this.views.values()]) if (view.key.generation === state.key.generation && view.key.resultId === state.key.resultId) this.endView(view, 'released')
    if (!this.failure && !this.disposed) void this.attached.then(() => this.worker.postMessage({ type: 'revise', key: state.key }), () => {})
    this.update(state, descriptor, final)
  }

  /** Counters only grow, and a final (summary) descriptor settles the state; released and lost stay. A newer revision
   *  (resultSet.residence) starts the counters again: a result switched to windowed stores no rows, and one loading into
   *  memory stores them again from the first. */
  private update(state: ResultState, values: Partial<ResultDescriptor>, final: boolean): void {
    const current = state.snapshot
    const revised = values.revision !== undefined && values.revision > (current.revision ?? 0)
    // An older revision's descriptor (a progress tick sent before the switch) changes nothing.
    if (values.revision !== undefined && values.revision < (current.revision ?? 0)) return
    if (final) state.settled = true
    else if (revised) state.settled = false
    const previous: ResultSnapshot = revised ? { ...current, rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, truncatedCells: 0, state: current.state === 'complete' ? 'open' : current.state } : current
    const max = (key: 'rowsRead' | 'rowsStored' | 'rowsAvailable' | 'bytesStored' | 'truncatedCells') => Math.max(previous[key], values[key] ?? 0)
    const sticky = previous.state === 'released' || previous.state === 'lost'
    const next: ResultSnapshot = {
      rowsRead: max('rowsRead'), rowsStored: max('rowsStored'), rowsAvailable: max('rowsAvailable'), bytesStored: max('bytesStored'), truncatedCells: max('truncatedCells'),
      state: sticky ? previous.state : values.state === 'released' ? 'released' : values.state === 'complete' || previous.state === 'complete' || final ? 'complete' : 'open',
      incomplete: values.incomplete ?? previous.incomplete
    }
    const truncated = values.truncated ?? (revised ? undefined : previous.truncated)
    if (truncated) next.truncated = truncated
    const residence = values.residence ?? previous.residence
    if (residence) next.residence = residence
    const rowsTotal = values.rowsTotal ?? previous.rowsTotal
    if (rowsTotal !== undefined) next.rowsTotal = rowsTotal
    const revision = values.revision ?? previous.revision
    if (revision !== undefined) next.revision = revision
    const projected = values.projectedBytes ?? (revised ? undefined : previous.projectedBytes)
    if (projected !== undefined && residence === 'remote') next.projectedBytes = projected
    // A windowed result loading into memory starts its counters again: the grid keeps the rows it showed until they load.
    const expected = revised ? (current.residence === 'remote' && residence === 'memory' ? Math.max(current.rowsAvailable, current.rowsExpected ?? 0) : 0) : previous.rowsExpected ?? 0
    if (next.state === 'open' && residence !== 'remote' && expected > next.rowsAvailable) next.rowsExpected = expected
    const rolledBackPreview = values.rolledBackPreview ?? previous.rolledBackPreview
    if (rolledBackPreview !== undefined) next.rolledBackPreview = rolledBackPreview
    this.publish(state, next)
    if (state.base === undefined && rolledBackPreview !== undefined && rolledBackPreview !== current.rolledBackPreview)
      for (const view of [...this.views.values()]) if (view.base === state.id) this.publish(view, { ...view.snapshot, rolledBackPreview })
  }

  private publish(state: ResultState, snapshot: ResultSnapshot): void {
    const previous = state.snapshot
    state.snapshot = snapshot
    if (state.reads) {
      if (previous.state !== snapshot.state && snapshot.state === 'lost') this.rejectReads(new ResultError('RESULT_UNAVAILABLE', unavailable), state)
      else if (previous.state !== snapshot.state && snapshot.state === 'released') this.rejectReads(new ResultError('RESULT_RELEASED', released), state)
      else if (previous.revision !== snapshot.revision) this.rejectReads(abortError(), state)
    }
    if (state.scheduled || state.listeners.size === 0) return
    state.scheduled = true
    this.schedule(() => {
      state.scheduled = false
      for (const listener of [...state.listeners]) {
        try { listener() } catch { /* One listener's failure must not stop the others. */ }
      }
    })
  }

  private usable(state: ResultState): void {
    if (state.snapshot.state === 'lost') throw new ResultError('RESULT_UNAVAILABLE', unavailable)
    if (state.snapshot.state === 'released') throw new ResultError('RESULT_RELEASED', released)
  }

  /** Recheck at dispatch as a read can wait for both a free slot and an attached worker. Keep the slot until
   *  settlement, including a prefetch whose caller doesn't need a reply. */
  private async read(state: ResultState, handle: ResultHandle, kind: 'window' | 'prefetch' | 'detail', build: (id: number) => WorkerRequest, { signal, grid, speculative }: WindowOptions, progress?: OperationProgressListener): Promise<WorkerResponse> {
    const revision = state.snapshot.revision
    const check = () => {
      if (this.disposed) throw new ResultError('PORT_CLOSED', closedSentence)
      this.usable(state)
      if (state.handle !== handle || state.snapshot.revision !== revision || signal?.aborted) throw abortError()
    }
    check()
    const queue = kind === 'detail' ? this.detailReads : this.windowReads
    state.reads++
    try {
      const response = await new Promise<WorkerResponse>((resolve, reject) => {
        queue.run({ source: state, grid, speculative: kind === 'prefetch' || speculative, signal }, async () => {
          if (kind === 'window') this.windowRequests++
          try {
            return await this.request(id => { check(); return build(id) }, signal, undefined, progress, { state, abandon: reject })
          } finally { if (kind === 'window') this.windowRequests-- }
        }).then(resolve, reject)
      })
      check()
      return response
    } finally { state.reads-- }
  }

  private async fetchWindow(state: ResultState, handle: ResultHandle, first: number, count: number, shape: { colStart: number; colEnd: number; maxCellChars: number; display: boolean }, o: WindowOptions): Promise<RowWindow> {
    this.usable(state)
    const { colStart, colEnd, maxCellChars, display } = shape
    const start = Math.max(0, Math.floor(first))
    const width = Math.max(1, colEnd - colStart)
    const rows = Math.max(0, Math.min(Math.floor(count), wire.worker.windowRows, Math.floor(wire.worker.windowCells / width), state.snapshot.rowsAvailable - start))
    const empty = (): RowWindow => ({ first: start, count: 0, colStart, colEnd, text: [], flags: new Uint8Array(0) })
    if (rows === 0) return empty()
    // A revision change drops both a waiting window and a reply already on its way from the worker.
    const revision = state.snapshot.revision
    const { signal, grid, speculative, viewer, textBudget } = o
    let response: WorkerResponse
    try {
      response = await this.read(state, handle, 'window', id => ({
        type: 'window', id, key: state.key, wires: state.wires, first: start, count: rows, colStart, colEnd, maxCellChars,
        textBudget: Math.min(textBudget ?? 1_000_000, wire.worker.windowCharacters), ...display ? { display: true } : {}, ...viewer === undefined ? {} : { viewer }
      }), { signal, grid, speculative })
    } catch (error) {
      if (!signal?.aborted && state.snapshot.revision !== revision && error instanceof Error && error.name === 'AbortError') return empty()
      throw error
    }
    if (this.disposed) throw new ResultError('PORT_CLOSED', closedSentence)
    if (signal?.aborted || state.handle !== handle) throw abortError()
    if (response.type !== 'window') throw new ResultError('RESULT_DECODER_FAILED', workerStopped)
    if (state.snapshot.revision !== revision) return empty()
    const window: RowWindow = { first: response.first, count: response.count, colStart: response.colStart, colEnd: response.colEnd, text: response.text, flags: response.flags }
    // A result released or lost meanwhile keeps nothing.
    if (this.tracked(state)) this.windows.set(WindowCache.key(state.id, start, Math.floor(count), colStart, colEnd, maxCellChars, display), state.id, window)
    return window
  }
}
