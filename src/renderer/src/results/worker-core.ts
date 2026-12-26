// The results worker's logic, free of `self` so it runs in Node tests (tests/results-worker.test.ts). It reads pages
// from main through the results port, validates and caches them (decodePage), and answers the UI's windows and cells
// with display text decoded only for the cells asked for. It also relays live subscriptions between the page and main
// without decoding anything, and grants each live event's bytes back only once the page says it applied the event.
import type { BackendStatus, ResultsCloseResult, ResultsCombineResult, ResultsDiffResult, ResultsDiffSeekResult, ResultsFindRowsResult, ResultsIdentifyResult, ResultsPivotResult, ResultsProfileResult, ResultsRowBytesResult, ResultsRowIdsResult, ResultsSearchResult, ResultsSelectionStatsResult, ResultsViewCloseResult, ResultsViewResult, WireKind } from '../../../shared/contracts'
import type { OperationPhase, PortEndResult, PortMessage, PortRequest } from '../../../shared/ipc/port-messages'
import { decodePage, pageMemoryBytes, PAGE_FORMAT_VERSION, PageFormatError, type PageView } from '../../../shared/ipc/wire/pages'
import { CELL_ERROR, CELL_NULL, CELL_TRUNCATED, cellFlags, cellSlice, cellText, displayText, runSlice, textRun, type TextRun } from '../../../shared/ipc/wire/cells'
import { limits as wire, type ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { LiveEnd, LiveEvent, LiveUpdateResult } from '../../../shared/live/schema'
import { gridLimits as g } from '../grid/constants'
import { displayColumns } from '../grid/measure'
import { formatJson, formatXml, type Formatted } from './doc-format'
import { buildSelectionPlan, classifySelectionNumeric, isSelectionTextColumn, SelectionStatsAccumulator } from './selection-stats-math'
import { FLAG_CAPPED, FLAG_OVER_BUDGET, type DistinctAnswer, type MeasureRequest, type ResultKey, type ValueFormat, type WindowRequest, type WorkerRequest, type WorkerResponse } from './worker-protocol'

/** The parts of a MessagePort the core uses. */
export interface PortLike { postMessage(message: unknown): void }
export interface WorkerLimits {
  cacheBytes: number
  cachePages: number
  windowRows: number
  windowCells: number
  windowCharacters: number
  documentCharacters: number
  readCredit: number
  readRows: number
}
export const workerLimits: WorkerLimits = {
  cacheBytes: wire.worker.cacheBytes, cachePages: wire.worker.cachePages, windowRows: wire.worker.windowRows, windowCells: wire.worker.windowCells,
  windowCharacters: wire.worker.windowCharacters, documentCharacters: wire.cell.document, readCredit: wire.credit.workerDefault, readRows: 65_536
}
export const resultUnavailable = 'These results are no longer available because the SQL backend restarted.'
export const liveLost = 'This live view ended because the SQL backend restarted.'
const liveEnded = 'This live view has ended.'
const notRunning = 'The SQL backend is not running. Use Restart SQL Backend from the command palette.'
const portClosed = 'The results connection is not open. Reload the workbench.'
const released = 'These results were closed. Execute the query again to see them.'

interface CachedPage { readonly id: string; readonly result: string; readonly firstRow: number; readonly rowCount: number; readonly view: PageView; readonly bytes: number }
interface Read { readonly rid: number; readonly key: ResultKey; readonly result: string; readonly wires: readonly WireKind[]; nextRow: number; readonly end: number; readonly waiters: Set<Waiter>; cancelled: boolean }
/** Prefetches can share a read with windows, cells and measurements without pinning pages. */
interface Waiter {
  readonly id: number
  readonly key: ResultKey
  readonly result: string
  readonly wires: readonly WireKind[]
  readonly first: number
  readonly count: number
  readonly reads: Set<Read>
  readonly settle: () => void
}
/** A live subscription main runs for the page: `id` is the page's, `rid` the port's. `unacked` is what main's events
 *  took that the page has not acknowledged yet; nothing more is ever granted back. */
interface Live { readonly id: number; readonly rid: number; readonly generation: number; unacked: number; cancelled: boolean }

/** A view's pages are cached apart from its result's (they hold the same rows in another order). */
const resultOf = (key: ResultKey): string => key.view === undefined ? `${key.generation}:${key.resultId}` : `${key.generation}:${key.resultId}#${key.view}`
/** The result a cache key belongs to, without its view. */
const baseOf = (result: string): string => { const at = result.indexOf('#'); return at < 0 ? result : result.slice(0, at) }

/** A page's firstRow and rowCount from its header (array(7) of uints: version, resultId, firstRow, rowCount, …), or
 *  undefined when the header is not in that canonical form; decodePage validates everything properly. */
function pageRows(body: ArrayBuffer, resultId: number): { firstRow: number; rowCount: number } | undefined {
  const bytes = new Uint8Array(body, 0, Math.min(body.byteLength, 32))
  let at = 1
  const uint = (): number | undefined => {
    const tag = bytes[at]
    if (tag === undefined) return undefined
    if (tag < 0x80) { at += 1; return tag }
    const size = tag === 0xcc ? 1 : tag === 0xcd ? 2 : tag === 0xce ? 4 : tag === 0xcf ? 8 : 0
    if (size === 0 || at + 1 + size > bytes.length) return undefined
    let value = 0
    for (let index = 1; index <= size; index++) value = value * 256 + bytes[at + index]
    at += 1 + size
    return value
  }
  if (bytes[0] !== 0x97 || uint() !== PAGE_FORMAT_VERSION || uint() !== resultId) return undefined
  const firstRow = uint(), rowCount = uint()
  return firstRow === undefined || !rowCount ? undefined : { firstRow, rowCount }
}

/**
 * Pages are cached per (generation, resultId, firstRow) in an LRU bounded at 64 MiB and 512 pages, each charged its bytes
 * plus its column views (pageMemoryBytes); pages that a pending
 * window still needs are never evicted, so once those alone pass 64 MiB, windows that already have rows answer with
 * them (a shorter window, as when rows are not sealed yet). Missing rows are fetched with one read per contiguous gap
 * (4 MiB of credit); rows a read in flight will bring are not read again, and a read nobody waits for any more is
 * cancelled. Credit is granted only after a page is decoded and cached, so a slow UI slows the stream, never the query.
 * A page that fails validation ends its read with PAGE_INVALID and is not cached; the worker keeps going. A new backend
 * generation fails everything pending with RESULT_UNAVAILABLE and drops the older generations' pages.
 */
export class ResultsWorkerCore {
  private readonly post: (message: WorkerResponse, transfer?: Transferable[]) => void
  private readonly limits: WorkerLimits
  private readonly cache = new Map<string, CachedPage>()
  private readonly indexes = new Map<string, CachedPage[]>()
  private readonly reads = new Map<number, Read>()
  private readonly waiters = new Map<number, Waiter>()
  private readonly prefetches = new Map<number, Waiter>()
  private readonly closes = new Map<number, number>()
  /** A backend restart can retire a detail request before it answers. The renderer still counts its slot. */
  private readonly details = new Map<number, { readonly id: number; readonly generation: number; readonly type: 'rowBytes' | 'profile' | 'selectionStats' }>()
  /** results.view requests in flight: the page's id, the result and the view it replaces, by rid. */
  private readonly sorts = new Map<number, { readonly id: number; readonly key: ResultKey; readonly replaces?: number; cancelled?: boolean }>()
  /** results.search requests in flight: the page's id by rid. */
  private readonly searches = new Map<number, number>()
  /** Distinct snapshot requests in flight (results.distinct and its windows, ticks and close): the page's id by rid. */
  private readonly distincts = new Map<number, number>()
  /** results.viewClose requests in flight: the page's id by rid. */
  private readonly viewCloses = new Map<number, number>()
  /** Row-identity requests in flight: the page's id by rid. */
  private readonly identities = new Map<number, number>()
  /** The diffs and pivots among them, by rid: their generation, and whether the page gave them up. One answered after its
   *  cancel is a stored result nobody holds, so it is closed. */
  private readonly diffs = new Map<number, { readonly generation: number; cancelled: boolean; readonly cancelledText: string }>()
  /** results.combine requests in flight, by rid. */
  private readonly combines = new Map<number, { readonly id: number; readonly generation: number; cancelled: boolean }>()
  /** The worker's own viewCloses (a view built after its sort was given up), whose rids stay taken until main answers. */
  private readonly orphanCloses = new Set<number>()
  private readonly lives = new Map<number, Live>()
  private readonly liveIds = new Map<number, Live>()
  /** Live updates in flight: the page's id and the generation they were sent to, by rid. */
  private readonly updates = new Map<number, { readonly id: number; readonly generation: number }>()
  /** Live requests that came while no generation was ready to take them (before main's first message on a port, or while
   *  a backend starts or restarts): sent once one is, or failed when none runs. */
  private deferred: (Extract<WorkerRequest, { type: 'live' | 'liveUpdate' }>)[] = []
  private port: PortLike | undefined
  /** The backend's status as main last announced it on this port; undefined until its first message. */
  private status: BackendStatus | undefined
  private generation = 0
  private cacheBytes = 0
  private nextRid = 1

  constructor(o: { post: (message: WorkerResponse, transfer?: Transferable[]) => void; limits?: Partial<WorkerLimits> }) {
    this.post = o.post
    this.limits = { ...workerLimits, ...o.limits }
  }

  get cachedPages(): number { return this.cache.size }
  get cachedBytes(): number { return this.cacheBytes }
  get pendingReads(): number { return this.reads.size }
  get liveStreams(): number { return this.lives.size }

  /** The port main sent; a new one replaces the old (after a worker restart, the page reopens it). Main cancelled the old
   *  port's live streams when it closed it, so they end here. */
  attach(port: PortLike): void {
    if (this.port && this.port !== port) {
      this.endLives(() => true, 'PORT_CLOSED', portClosed)
      for (const waiter of [...this.waiters.values(), ...this.prefetches.values()]) {
        this.finishWaiter(waiter)
        this.error(waiter.id, 'PORT_CLOSED', portClosed)
      }
      for (const read of this.reads.values()) read.cancelled = true
      this.reads.clear()
      // Main drops answers meant for the old port, so requests asked on it would never settle.
      for (const { id } of this.details.values()) this.error(id, 'PORT_CLOSED', portClosed)
      this.details.clear()
      for (const requests of [this.closes, this.viewCloses, this.distincts, this.searches, this.identities]) for (const [rid, id] of [...requests]) {
        requests.delete(rid)
        this.error(id, 'PORT_CLOSED', portClosed)
      }
      for (const [rid, sort] of [...this.sorts]) {
        this.sorts.delete(rid)
        this.error(sort.id, 'PORT_CLOSED', portClosed)
      }
      for (const [rid, combine] of [...this.combines]) {
        this.combines.delete(rid)
        this.error(combine.id, 'PORT_CLOSED', portClosed)
      }
      this.orphanCloses.clear()
      this.diffs.clear()
      this.status = undefined
    }
    this.port = port
  }

  handle(request: WorkerRequest): void {
    switch (request.type) {
      case 'attach': return
      case 'window': return this.window(request)
      case 'cell': return this.cell(request.id, request.key, request.wires, request.row, request.col, request.format)
      case 'prefetch': return this.prefetch(request.id, request.key, request.wires, request.first, request.count)
      case 'cancel': return this.cancel(request.id)
      case 'close': return this.close(request.id, request.generation, request.resultIds)
      case 'rowBytes': return this.rowBytes(request)
      case 'view': return this.view(request)
      case 'viewClose': return this.viewClose(request)
      case 'identity': return this.identity(request)
      case 'search': return this.search(request)
      case 'profile': return this.profile(request)
      case 'selectionStats': return this.selectionStats(request)
      case 'distinct': return this.distinct(request)
      case 'measure': return this.measure(request)
      case 'stats': this.post({ type: 'stats', id: request.id, bytes: this.cacheBytes, pages: this.cache.size, ...this.cacheShape() }); return
      case 'live': return this.live(request)
      case 'liveUpdate': return this.liveUpdate(request)
      case 'liveAck': return this.liveAck(request.id, request.bytes)
      case 'forget': return this.forgetResults(request.generation, request.resultIds)
      case 'revise': return this.revise(request.key)
      case 'combine': return this.combine(request)
    }
  }

  /** A message from main on the results port. */
  receive(message: PortMessage): void {
    switch (message.t) {
      case 'backend': return this.backend(message.generation, message.status)
      case 'page': return this.page(message.rid, message.body)
      case 'end': return message.ok ? this.ended(message.rid, message.result) : this.failed(message.rid, message.code, message.message)
      case 'query': this.post({ type: 'query', queryId: message.queryId, event: message.event }); return
      case 'memory': {
        const { t, ...report } = message
        this.post({ type: t, ...report })
        return
      }
      case 'live': return this.liveEvent(message.rid, message.bytes, message.event)
      case 'progress': return this.progress(message.rid, message.phase, message.percent)
    }
  }

  /** A long request's progress goes to the page request it serves, while that request still waits for its answer. */
  private progress(rid: number, phase: OperationPhase, percent: number | undefined): void {
    const sort = this.sorts.get(rid)
    const detail = this.details.get(rid)
    // A sort, pivot or diff the page gave up reports nothing more.
    if (sort?.cancelled || this.diffs.get(rid)?.cancelled) return
    const id = sort?.id ?? (detail?.type === 'profile' ? detail.id : undefined) ?? this.distincts.get(rid) ?? this.identities.get(rid)
    if (id !== undefined) this.post({ type: 'progress', id, phase, ...percent === undefined ? {} : { percent } })
  }

  private send(request: PortRequest): void { this.port?.postMessage(request) }

  /** The next port rid, skipping those still in use (a live stream may outlive 2^31 reads). */
  private allocate(): number {
    let rid = this.nextRid
    while (this.reads.has(rid) || this.closes.has(rid) || this.details.has(rid) || this.distincts.has(rid) || this.searches.has(rid) || this.sorts.has(rid) || this.viewCloses.has(rid) || this.identities.has(rid) || this.combines.has(rid) || this.orphanCloses.has(rid) || this.lives.has(rid) || this.updates.has(rid)) rid = rid >= 2 ** 31 - 1 ? 1 : rid + 1
    this.nextRid = rid >= 2 ** 31 - 1 ? 1 : rid + 1
    return rid
  }

  private error(id: number, code: ErrorCode, message: string): void {
    this.post({ type: 'error', id, code, message })
  }

  /** Requests for another generation than the current one can never be served. Before the first backend message the
   *  generation is unknown, and main checks it. */
  private stale(key: ResultKey): boolean { return this.generation !== 0 && key.generation !== this.generation }

  private window(request: WindowRequest): void {
    const columns = request.wires.length
    const colStart = Math.max(0, Math.min(columns, request.colStart))
    const colEnd = Math.max(colStart, Math.min(columns, request.colEnd))
    const width = Math.max(1, colEnd - colStart)
    const count = Math.max(0, Math.min(request.count, this.limits.windowRows, Math.floor(this.limits.windowCells / width)))
    const bounded: WindowRequest = { ...request, colStart, colEnd, count, first: Math.max(0, request.first),
      textBudget: Math.max(0, Math.min(request.textBudget, this.limits.windowCharacters)), maxCellChars: Math.max(0, Math.min(request.maxCellChars, this.limits.documentCharacters)) }
    this.wait(request.id, request.key, request.wires, bounded.first, count, () => {
      const rows = this.covered(resultOf(request.key), bounded.first, count)
      const { text, flags } = this.build(bounded, rows)
      this.post({ type: 'window', id: request.id, first: bounded.first, count: rows, colStart, colEnd, text, flags }, [flags.buffer])
    }, { viewer: request.viewer })
  }

  /** The widest display text per column over the rows asked for (those cached once the reads end), in monospace
   *  columns up to 512; NULL counts as its 4 letters. The grid sizes columns from it. */
  private measure(request: MeasureRequest): void {
    const columns = request.wires.length
    const colStart = Math.max(0, Math.min(columns, request.colStart)), colEnd = Math.max(colStart, Math.min(columns, request.colEnd))
    const width = Math.max(1, colEnd - colStart)
    const first = Math.max(0, request.first), count = Math.max(0, Math.min(request.count, this.limits.windowRows, Math.floor(this.limits.windowCells / width)))
    this.wait(request.id, request.key, request.wires, first, count, () => {
      const result = resultOf(request.key), rows = this.covered(result, first, count), cap = g.measureCap
      const widths = new Uint16Array(colEnd - colStart)
      const bounds: WindowRequest = { type: 'window', id: request.id, key: request.key, wires: request.wires, first, count: rows, colStart, colEnd, maxCellChars: cap, textBudget: Number.POSITIVE_INFINITY }
      let page: CachedPage | undefined
      let runs: (TextRun | undefined)[] = []
      for (let r = 0; r < rows; r++) {
        const row = first + r
        if (!page || row >= page.firstRow + page.rowCount) {
          page = this.pageAt(result, row)!
          this.touch(page)
          runs = this.runs(page.view, row - page.firstRow, Math.min(page.rowCount, row - page.firstRow + rows - r), bounds, Number.POSITIVE_INFINITY)
        }
        const local = row - page.firstRow
        for (let column = colStart; column < colEnd; column++) {
          const at = column - colStart
          if (widths[at] >= cap) continue
          if ((cellFlags(page.view, column, local) & CELL_NULL) !== 0) { if (widths[at] < 4) widths[at] = 4; continue }
          const run = runs[at]
          const text = (run ? runSlice(run, page.view, column, local, cap) : cellSlice(page.view, column, local, cap)).text
          const columnsWide = displayColumns(displayText(text), cap)
          if (columnsWide > widths[at]) widths[at] = columnsWide
        }
      }
      this.post({ type: 'measure', id: request.id, rows, widths }, [widths.buffer])
    })
  }

  /** A whole stored value. Formatting runs here, off the UI thread; a value stored as a prefix is never formatted. */
  private cell(id: number, key: ResultKey, wires: readonly WireKind[], row: number, col: number, format?: ValueFormat, again = true): void {
    this.wait(id, key, wires, row, 1, () => {
      const page = this.pageAt(resultOf(key), row)
      // Its read ended without the row: a new revision dropped the pages (resultSet.residence), or a windowed read answered
      // short. The same rows read once more, before saying the row is not available.
      if (!page && again && col >= 0 && col < wires.length) return this.cell(id, key, wires, row, col, format, false)
      if (!page || col < 0 || col >= wires.length) return this.error(id, 'RESULT_UNAVAILABLE', 'That row is not available.')
      this.touch(page)
      const flags = cellFlags(page.view, col, row - page.firstRow)
      const isNull = (flags & CELL_NULL) !== 0, error = (flags & CELL_ERROR) !== 0
      const value = isNull || error ? { text: '', truncated: false } : cellText(page.view, col, row - page.firstRow)
      const shown: Formatted = format && value.text && !value.truncated ? (format === 'json' ? formatJson : formatXml)(value.text) : { text: value.text, formatted: false }
      this.post({ type: 'cell', id, text: shown.text, isNull, truncated: value.truncated, error, formatted: shown.formatted, ...shown.refused ? { refused: shown.refused } : {} })
    })
  }

  private prefetch(id: number, key: ResultKey, wires: readonly WireKind[], first: number, count: number): void {
    this.wait(id, key, wires, Math.max(0, first), Math.max(0, Math.min(count, this.limits.readRows)),
      () => this.post({ type: 'prefetched', id }), { prefetch: true })
  }

  private wait(id: number, key: ResultKey, wires: readonly WireKind[], first: number, count: number, answer: () => void, { viewer, prefetch }: { viewer?: number; prefetch?: boolean } = {}): void {
    if (this.stale(key)) return this.error(id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const result = resultOf(key)
    const waiter: Waiter = { id, key, result, wires, first, count, reads: new Set(), settle: () => this.finishWaiter(waiter, answer) }
    const gaps = this.missing(result, first, first + count)
    if (gaps.length === 0) return waiter.settle()
    if (!this.port) return this.error(id, 'PORT_CLOSED', portClosed)
    if (prefetch) this.prefetches.set(id, waiter)
    else this.waiters.set(id, waiter)
    // Share only rows still to come. Cancelling a wider window can evict the prefix of a read another window needs.
    const flying = [...this.reads.values()].filter(item => !item.cancelled && item.result === result && item.nextRow < item.end).sort((a, b) => a.nextRow - b.nextRow)
    for (const [start, end] of gaps) {
      let from = start
      while (from < end) {
        const covering = flying.find(item => item.nextRow <= from && item.end > from)
        if (covering) {
          covering.waiters.add(waiter)
          waiter.reads.add(covering)
          from = covering.end
          continue
        }
        const next = flying.find(item => item.nextRow > from)
        const to = Math.min(end, from + this.limits.readRows, next ? next.nextRow : end)
        const read = this.read(key, wires, from, to, viewer)
        read.waiters.add(waiter)
        waiter.reads.add(read)
        from = to
      }
    }
  }

  private finishWaiter(waiter: Waiter, answer?: () => void): void {
    const pinned = this.waiters.get(waiter.id) === waiter
    if (pinned) this.waiters.delete(waiter.id)
    this.prefetches.delete(waiter.id)
    for (const read of waiter.reads) read.waiters.delete(waiter)
    waiter.reads.clear()
    // A cell retry can reuse this id, so unlink first. A pending window can pin more pages than fit (even beyond
    // a gap where it cannot answer early). Let it read those pages before trimming, including on a short read.
    try { answer?.() } finally { if (pinned) this.evict() }
  }

  private read(key: ResultKey, wires: readonly WireKind[], firstRow: number, end: number, viewer?: number): Read {
    const rid = this.allocate()
    const read: Read = { rid, key, result: resultOf(key), wires, nextRow: firstRow, end, waiters: new Set(), cancelled: false }
    this.reads.set(rid, read)
    this.send({ t: 'read', rid, generation: key.generation, resultId: key.resultId, firstRow, maxRows: end - firstRow, credit: this.limits.readCredit, ...(key.view === undefined ? {} : { viewId: key.view }), ...(viewer === undefined ? {} : { viewer }) })
    return read
  }

  /** The UI no longer needs a request; reads nobody else waits for are cancelled. */
  private cancel(id: number): void {
    for (const [rid, search] of this.searches) {
      // Main answers the cancelled search (CANCELLED), which settles the page's request.
      if (search === id) return this.send({ t: 'cancel', rid })
    }
    // A profile or summary receives a terminal reply to cancellation. Row sizes finish normally.
    for (const [rid, detail] of this.details) {
      if (detail.id === id && detail.type !== 'rowBytes') return this.send({ t: 'cancel', rid })
    }
    for (const [rid, distinct] of this.distincts) {
      // Main answers the cancelled request (CANCELLED), which settles the page's request.
      if (distinct === id) return this.send({ t: 'cancel', rid })
    }
    for (const [rid, identity] of this.identities) {
      // Main stops an identify and answers CANCELLED; it lets a range or a search finish, whose answer then settles nothing.
      if (identity !== id) continue
      const diff = this.diffs.get(rid)
      if (diff) diff.cancelled = true
      return this.send({ t: 'cancel', rid })
    }
    for (const [rid, sort] of this.sorts) {
      // Main answers the cancelled sort (CANCELLED), which settles the page's request.
      if (sort.id !== id) continue
      sort.cancelled = true
      return this.send({ t: 'cancel', rid })
    }
    for (const [rid, combine] of this.combines) {
      if (combine.id !== id) continue
      combine.cancelled = true
      return this.send({ t: 'cancel', rid })
    }
    const live = this.liveIds.get(id)
    if (live) {
      // The stream ends with main's answer (cancelled), which also says what became of its results.
      if (!live.cancelled) this.send({ t: 'cancel', rid: live.rid })
      live.cancelled = true
      return
    }
    const waiting = this.deferred.findIndex(request => request.type === 'live' && request.id === id)
    if (waiting >= 0) {
      // Never sent: it ends as cancelled at once, having run nothing.
      this.deferred.splice(waiting, 1)
      this.post({ type: 'liveEnd', id, result: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } })
      return
    }
    const waiter = this.waiters.get(id) ?? this.prefetches.get(id)
    if (!waiter) return
    const reads = [...waiter.reads]
    this.finishWaiter(waiter)
    for (const read of reads) this.abandon(read)
  }

  private abandon(read: Read): void {
    if (read.waiters.size > 0 || read.cancelled) return
    read.cancelled = true
    this.send({ t: 'cancel', rid: read.rid })
  }

  private close(id: number, generation: number, resultIds: readonly number[]): void {
    this.forgetResults(generation, resultIds)
    if (!this.port) return this.error(id, 'PORT_CLOSED', portClosed)
    const rid = this.allocate()
    this.closes.set(rid, id)
    this.send({ t: 'close', rid, generation, resultIds: [...resultIds] })
  }

  private rowBytes(request: Extract<WorkerRequest, { type: 'rowBytes' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.details.set(rid, { id: request.id, generation: request.key.generation, type: request.type })
    this.send({ t: 'rowBytes', rid, generation: request.key.generation, resultId: request.key.resultId, firstRow: request.firstRow, count: request.count, ...(request.key.view === undefined ? {} : { viewId: request.key.view }) })
  }

  private view(request: Extract<WorkerRequest, { type: 'view' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    const key: ResultKey = { generation: request.key.generation, resultId: request.key.resultId }
    this.sorts.set(rid, request.replaces === undefined ? { id: request.id, key } : { id: request.id, key, replaces: request.replaces })
    this.send({ t: 'view', rid, generation: key.generation, resultId: key.resultId, sort: request.sort.map(item => ({ column: item.column, descending: item.descending, mode: item.mode })), ...(request.filters ? { filters: [...request.filters] } : {}), ...(request.replaces === undefined ? {} : { replaces: request.replaces }) })
  }

  private search(request: Extract<WorkerRequest, { type: 'search' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    const { key } = request
    this.searches.set(rid, request.id)
    this.send({ t: 'search', rid, generation: key.generation, resultId: key.resultId, text: request.text, fromRow: request.fromRow, maxMatches: request.maxMatches,
      ...(request.backward ? { backward: true } : {}), ...(key.view === undefined ? {} : { viewId: key.view }) })
  }

  private profile(request: Extract<WorkerRequest, { type: 'profile' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.details.set(rid, { id: request.id, generation: request.key.generation, type: request.type })
    const { generation, resultId, view } = request.key
    this.send({ t: 'profile', rid, generation, resultId, columns: [...request.columns], ...(view === undefined ? {} : { viewId: view }) })
  }

  private selectionStats(request: Extract<WorkerRequest, { type: 'selectionStats' }>): void {
    const plan = buildSelectionPlan(request.parts, request.rowsAvailable, request.columns, !!request.rotated)
    if (plan.totalCells === 0) {
      this.post({ type: 'selectionStats', id: request.id, result: { cells: 0, scannedCells: 0, nonNull: 0, distinct: 0, distinctExact: true, numericCount: 0, partial: false } })
      return
    }
    const resultKey = resultOf(request.key)
    if (plan.totalCells <= wire.selectionStats.fastMaxCells && plan.slabs.every(slab => this.missing(resultKey, slab.first, slab.last + 1).length === 0)) {
      const fast = this.computeFastSelectionStats(resultKey, request.columns, plan)
      if (fast) {
        this.post({ type: 'selectionStats', id: request.id, result: fast })
        return
      }
    }
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.details.set(rid, { id: request.id, generation: request.key.generation, type: request.type })
    const { generation, resultId, view } = request.key
    this.send({
      t: 'selectionStats', rid, generation, resultId,
      parts: request.parts.map(part => ({
        rows: part.rows.map(([first, last]) => [first, last] as [number, number]),
        columns: part.columns.map(([first, last]) => [first, last] as [number, number])
      })),
      ...(view === undefined ? {} : { viewId: view }),
      ...(request.rotated ? { rotated: true } : {}),
      ...(request.maxScanCells === undefined ? {} : { maxScanCells: request.maxScanCells })
    })
  }

  private computeFastSelectionStats(
    resultKey: string,
    columns: Extract<WorkerRequest, { type: 'selectionStats' }>['columns'],
    plan: ReturnType<typeof buildSelectionPlan>
  ): ResultsSelectionStatsResult | undefined {
    const acc = new SelectionStatsAccumulator(plan.totalCells)
    const numKinds = columns.map(classifySelectionNumeric)
    // SQL Server float/real pages carry rounded display text. Only the backend has the exact values.
    if (plan.slabs.some(slab => slab.columns.some(col => numKinds[col] === 'float' && columns[col].dataType.toLowerCase() !== 'float64'))) return undefined
    const textCols = columns.map(isSelectionTextColumn)
    let page: CachedPage | undefined
    for (const slab of plan.slabs) {
      for (let row = slab.first; row <= slab.last; row++) {
        if (!page || row < page.firstRow || row >= page.firstRow + page.rowCount) {
          page = this.pageAt(resultKey, row)
          if (!page) return undefined
          this.touch(page)
        }
        const local = row - page.firstRow
        for (let ci = 0; ci < slab.columns.length; ci++) {
          const col = slab.columns[ci]
          const flag = cellFlags(page.view, col, local)
          if ((flag & (CELL_NULL | CELL_ERROR)) !== 0) {
            acc.addNull()
            continue
          }
          const chunk = page.view.columns[col]
          const bytes = chunk.data.subarray(chunk.offsets[local], chunk.offsets[local + 1])
          acc.addRawCellBytes(chunk.wire, bytes, numKinds[col], textCols[col], (flag & CELL_TRUNCATED) !== 0)
        }
      }
    }
    return acc.result()
  }

  private distinct(request: Extract<WorkerRequest, { type: 'distinct' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.distincts.set(rid, request.id)
    const { generation, resultId, view } = request.key
    const asked = request.request
    switch (asked.kind) {
      case 'open': return this.send({ t: 'distinct', rid, generation, resultId, column: asked.column, ...(view === undefined ? {} : { viewId: view }), ...(asked.keptViewId === undefined ? {} : { keptViewId: asked.keptViewId }) })
      case 'read': return this.send({ t: 'distinctRead', rid, generation, resultId, snapshotId: asked.snapshotId, order: asked.order, offset: asked.offset, count: asked.count, ...(asked.search === undefined ? {} : { search: asked.search }) })
      case 'tick': return this.send({
        t: 'distinctTick', rid, generation, resultId, snapshotId: asked.snapshotId, checked: asked.checked, ...(asked.groups ? { groups: [...asked.groups] } : {}), ...(asked.all ? { all: true as const } : {}),
        ...(asked.search === undefined ? {} : { search: asked.search }), ...(asked.nulls === undefined ? {} : { nulls: asked.nulls }),
        ...(asked.order === undefined ? {} : { order: asked.order }), ...(asked.ranges ? { ranges: asked.ranges.map(([offset, count]) => [offset, count] as [number, number]) } : {}),
        ...(asked.toggle ? { toggle: true as const } : {}), ...(asked.invert ? { invert: true as const } : {})
      })
      case 'close': return this.send({ t: 'distinctClose', rid, generation, resultId, snapshotIds: [...asked.snapshotIds] })
    }
  }

  private identity(request: Extract<WorkerRequest, { type: 'identity' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate(), { generation, resultId, view } = request.key, body = request.request
    this.identities.set(rid, request.id)
    const viewId = view === undefined ? {} : { viewId: view }
    if (body.method === 'identify') this.send({ t: 'identify', rid, generation, resultId, by: body.by, ...(body.column === undefined ? {} : { column: body.column }) })
    else if (body.method === 'rowIds') this.send({ t: 'rowIds', rid, generation, resultId, firstRow: body.firstRow, count: body.count, ...viewId })
    else if (body.method === 'findRows') this.send({ t: 'findRows', rid, generation, resultId, ids: [...body.ids], ...viewId })
    else if (body.method === 'diffSeek') this.send('partnerOf' in body ? { t: 'diffSeek', rid, generation, resultId, partnerOf: body.partnerOf, ...viewId } : { t: 'diffSeek', rid, generation, resultId, from: body.from, direction: body.direction, ...viewId })
    else if (body.method === 'pivot') {
      this.diffs.set(rid, { generation, cancelled: false, cancelledText: 'The pivot was canceled.' })
      this.send({
        t: 'pivot', rid, generation, resultId, rows: [...body.rows], ...(body.column === undefined ? {} : { column: body.column }),
        values: body.values.map(value => value.column === undefined ? { aggregate: 'count' as const } : { aggregate: value.aggregate, column: value.column }), ...viewId
      })
    } else {
      this.diffs.set(rid, { generation, cancelled: false, cancelledText: 'The comparison was canceled.' })
      this.send({
        t: 'diff', rid, generation, resultId, right: body.right, exact: body.exact, context: body.context, ...body.match ? { match: body.match } : {},
        ...body.layout ? { layout: body.layout } : {}, ...body.replaces === undefined ? {} : { replaces: body.replaces },
        ...body.owner === undefined ? {} : { owner: body.owner }
      })
    }
  }

  /** The views' pages go at once; the backend frees their order when it answers. */
  private viewClose(request: Extract<WorkerRequest, { type: 'viewClose' }>): void {
    const { generation, resultId } = request.key
    for (const view of request.viewIds) this.forgetView(resultOf({ generation, resultId, view }))
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.stale(request.key)) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.viewCloses.set(rid, request.id)
    this.send({ t: 'viewClose', rid, generation, resultId, viewIds: [...request.viewIds] })
  }

  private combine(request: Extract<WorkerRequest, { type: 'combine' }>): void {
    if (!this.port) return this.error(request.id, 'PORT_CLOSED', portClosed)
    if (this.generation !== 0 && request.generation !== this.generation) return this.error(request.id, 'RESULT_UNAVAILABLE', resultUnavailable)
    const rid = this.allocate()
    this.combines.set(rid, { id: request.id, generation: request.generation, cancelled: false })
    this.send({
      t: 'combine', rid, generation: request.generation, resultIds: [...request.resultIds],
      ...(request.statementName === undefined ? {} : { statementName: request.statementName })
    })
  }

  private backend(generation: number, status: BackendStatus): void {
    if (generation !== this.generation) {
      this.generation = generation
      for (const [rid, detail] of this.details) {
        if (detail.generation === generation) continue
        this.details.delete(rid)
        this.error(detail.id, 'RESULT_UNAVAILABLE', resultUnavailable)
      }
      for (const waiter of [...this.waiters.values(), ...this.prefetches.values()]) {
        if (waiter.key.generation === generation) continue
        this.finishWaiter(waiter)
        this.error(waiter.id, 'RESULT_UNAVAILABLE', resultUnavailable)
      }
      for (const read of this.reads.values()) if (read.key.generation !== generation) read.cancelled = true
      for (const result of [...this.indexes.keys()]) if (!result.startsWith(generation + ':')) this.drop(result)
    }
    this.post({ type: 'backend', generation, status })
    // Main ends these with BACKEND_LOST; this covers an end that never comes (the port's answer raced the loss). The page
    // hears of the new generation first, so the streams' results are already lost there.
    this.endLives(live => live.generation !== generation, 'RESULT_UNAVAILABLE', liveLost)
    this.status = status
    if (!this.holding() && this.deferred.length > 0) {
      const deferred = this.deferred
      this.deferred = []
      for (const request of deferred) this.handle(request)
    }
  }

  /** Main takes a stream only for a generation that is ready (an unresponsive one still is), so until one is, live requests
   *  wait rather than fail as if a backend had been lost; with none running they fail. */
  private holding(): boolean { return this.status === undefined || this.status === 'starting' || this.status === 'restarting' }

  private live(request: Extract<WorkerRequest, { type: 'live' }>): void {
    const { id, params } = request
    if (!this.port) return this.error(id, 'PORT_CLOSED', portClosed)
    if (this.holding()) { this.deferred.push(request); return }
    if (this.generation === 0) return this.error(id, 'BACKEND_UNAVAILABLE', notRunning)
    if (this.liveIds.has(id)) return this.error(id, 'DUPLICATE_REQUEST', 'This live view is already open.')
    const live: Live = { id, rid: this.allocate(), generation: this.generation, unacked: 0, cancelled: false }
    this.lives.set(live.rid, live)
    this.liveIds.set(id, live)
    this.send({ t: 'live', rid: live.rid, generation: live.generation, params })
  }

  private liveUpdate(request: Extract<WorkerRequest, { type: 'liveUpdate' }>): void {
    const { id, params } = request
    if (!this.port) return this.error(id, 'PORT_CLOSED', portClosed)
    if (this.holding() && this.deferred.some(item => item.type === 'live' && item.id === request.live)) { this.deferred.push(request); return }
    const live = this.liveIds.get(request.live)
    if (!live || live.cancelled) return this.error(id, 'NOT_FOUND', liveEnded)
    const rid = this.allocate()
    this.updates.set(rid, { id, generation: live.generation })
    this.send({ t: 'liveUpdate', rid, generation: live.generation, params })
  }

  /** Main sends nothing more for a subscription until its last event is acknowledged, so only bytes its events took
   *  are granted back: a page that acknowledges more, twice, or for a stream that ended changes nothing. */
  private liveAck(id: number, bytes: number): void {
    const live = this.liveIds.get(id)
    if (!live || !Number.isInteger(bytes) || bytes < 1 || bytes > live.unacked) return
    live.unacked -= bytes
    this.send({ t: 'credit', rid: live.rid, bytes })
  }

  /** Relayed as main validated it; descriptors and numbers only, so nothing is decoded here. */
  private liveEvent(rid: number, bytes: number, event: LiveEvent): void {
    const live = this.lives.get(rid)
    if (!live) return
    live.unacked += bytes
    this.post({ type: 'live', id: live.id, bytes, event })
  }

  /** Ends the live streams and updates `which` selects with an error; their late answers from main are then dropped. */
  private endLives(which: (live: { generation: number }) => boolean, code: ErrorCode, message: string): void {
    for (const live of [...this.lives.values()]) {
      if (!which(live)) continue
      this.lives.delete(live.rid)
      this.liveIds.delete(live.id)
      this.error(live.id, code, message)
    }
    for (const [rid, update] of [...this.updates]) {
      if (!which(update)) continue
      this.updates.delete(rid)
      this.error(update.id, code, message)
    }
  }

  /** A new revision of a result (resultSet.residence): its pages go, and its reads in flight end without an error, so their
   *  windows answer with the rows still cached (none) and the grid reads them again from the new revision. */
  private revise(key: ResultKey): void {
    const result = resultOf(key)
    const settled = new Set<Waiter>()
    for (const read of [...this.reads.values()]) {
      if (read.cancelled || baseOf(read.result) !== result) continue
      this.reads.delete(read.rid)
      read.cancelled = true
      this.send({ t: 'cancel', rid: read.rid })
      for (const waiter of read.waiters) { waiter.reads.delete(read); if (waiter.reads.size === 0) settled.add(waiter) }
    }
    this.dropAll(result)
    for (const waiter of settled) waiter.settle()
  }

  /** Closing or already released: end reads too, so late pages cannot fill the cache again. */
  private forgetResults(generation: number, resultIds: readonly number[]): void {
    const results = new Set(resultIds.map(resultId => resultOf({ generation, resultId })))
    for (const read of [...this.reads.values()]) if (!read.cancelled && results.has(baseOf(read.result))) this.abandonRead(read, 'RESULT_RELEASED', released)
    for (const result of results) this.dropAll(result)
  }

  private forgetView(result: string): void {
    for (const read of [...this.reads.values()]) if (!read.cancelled && read.result === result) this.abandonRead(read, 'VIEW_NOT_FOUND', 'This sorted view was closed. Sort the results again.')
    this.drop(result)
  }

  private page(rid: number, body: ArrayBuffer): void {
    const read = this.reads.get(rid)
    if (!read || read.cancelled) return
    // A page another read already brought is credited but not decoded again: the same rows from the same row. A windowed
    // result's block fetched again may break its pages elsewhere (a longer page from the same row): that one is kept.
    const rows = pageRows(body, read.key.resultId)
    const cached = rows && this.cache.get(`${read.result}:${rows.firstRow}`)
    if (rows && cached && cached.rowCount >= rows.rowCount) {
      this.creditPage(read, rows, body.byteLength)
      return
    }
    let view: PageView
    try {
      view = decodePage(body, read.wires.map(kind => ({ wire: kind })))
      if (view.resultId !== read.key.resultId) throw new PageFormatError('HEADER')
    } catch (error) {
      // The page is not cached and its read ends here; nothing else is affected.
      const detail = error instanceof PageFormatError ? error.message : 'Invalid result page.'
      this.abandonRead(read, 'PAGE_INVALID', detail)
      return
    }
    this.store(read, view, pageMemoryBytes(view))
    this.creditPage(read, view, body.byteLength)
    if (this.cacheBytes > this.limits.cacheBytes) this.shorten()
  }

  private creditPage(read: Read, page: { firstRow: number; rowCount: number }, bytes: number): void {
    // Pages continue the rows of one stream in order, sometimes starting before the requested row. Advance by
    // the page sent, even when a longer page from a different read was already cached.
    if (page.firstRow <= read.nextRow) read.nextRow = Math.max(read.nextRow, page.firstRow + page.rowCount)
    this.send({ t: 'credit', rid: read.rid, bytes })
  }

  /** The cache is over its bound with pages that pending windows pin: windows that have rows answer with those now
   *  (shorter windows), their other reads are cancelled, and their pages may then be evicted. */
  private shorten(): void {
    for (const waiter of [...this.waiters.values()]) {
      if (this.cacheBytes <= this.limits.cacheBytes) return
      if (this.covered(waiter.result, waiter.first, waiter.count) === 0) continue
      const reads = [...waiter.reads]
      waiter.settle()
      for (const read of reads) this.abandon(read)
    }
  }

  private abandonRead(read: Read, code: ErrorCode, message: string): void {
    this.reads.delete(read.rid)
    read.cancelled = true
    this.send({ t: 'cancel', rid: read.rid })
    for (const waiter of [...read.waiters]) {
      const others = [...waiter.reads].filter(item => item !== read)
      this.finishWaiter(waiter)
      this.error(waiter.id, code, message)
      for (const other of others) this.abandon(other)
    }
  }

  private ended(rid: number, result: PortEndResult): void {
    if (this.orphanCloses.delete(rid)) return
    const live = this.lives.get(rid)
    if (live) {
      this.lives.delete(rid)
      this.liveIds.delete(live.id)
      this.post({ type: 'liveEnd', id: live.id, result: result as LiveEnd })
      return
    }
    const update = this.updates.get(rid)
    if (update) {
      this.updates.delete(rid)
      this.post({ type: 'liveUpdated', id: update.id, result: result as LiveUpdateResult })
      return
    }
    const sort = this.sorts.get(rid)
    if (sort) {
      this.sorts.delete(rid)
      const view = result as ResultsViewResult
      if (sort.replaces !== undefined) this.forgetView(resultOf({ ...sort.key, view: sort.replaces }))
      // A successful replacement also retired the previous view. Deliver that success
      // to ResultClient's late handler so it releases the old handle and closes the new one.
      // For an ordinary cancelled sort we can close the orphan immediately.
      if (sort.cancelled && sort.replaces === undefined) {
        const close = this.allocate()
        this.orphanCloses.add(close)
        this.send({ t: 'viewClose', rid: close, generation: sort.key.generation, resultId: sort.key.resultId, viewIds: [view.viewId] })
        return this.error(sort.id, 'CANCELLED', 'The sort was canceled.')
      }
      this.post({ type: 'view', id: sort.id, viewId: view.viewId, rows: view.rows, baseRows: view.baseRows, complete: view.complete, approximate: view.approximate, ...(view.filters ? { filters: view.filters } : {}) })
      return
    }
    const search = this.searches.get(rid)
    if (search !== undefined) {
      this.searches.delete(rid)
      this.post({ type: 'search', id: search, result: result as ResultsSearchResult })
      return
    }
    const detail = this.details.get(rid)
    if (detail) {
      this.details.delete(rid)
      const { id, type } = detail
      if (type === 'profile') this.post({ type, id, result: result as ResultsProfileResult })
      else if (type === 'selectionStats') this.post({ type, id, result: result as ResultsSelectionStatsResult })
      else {
        const rows = result as ResultsRowBytesResult
        this.post({ type, id, firstRow: rows.firstRow, bytes: rows.bytes, rowsAvailable: rows.rowsAvailable, estimated: rows.estimated })
      }
      return
    }
    const distinct = this.distincts.get(rid)
    if (distinct !== undefined) {
      this.distincts.delete(rid)
      this.post({ type: 'distinct', id: distinct, result: result as DistinctAnswer })
      return
    }
    const viewClose = this.viewCloses.get(rid)
    if (viewClose !== undefined) {
      this.viewCloses.delete(rid)
      this.post({ type: 'viewClosed', id: viewClose, closed: (result as ResultsViewCloseResult).closed })
      return
    }
    const identity = this.identities.get(rid)
    if (identity !== undefined) {
      this.identities.delete(rid)
      const diff = this.diffs.get(rid)
      this.diffs.delete(rid)
      // Built before the cancel reached it: nobody holds the diff, so it goes (the answer is not awaited), and the page,
      // which waits for its request to end, hears it was cancelled.
      if (diff?.cancelled) {
        const close = this.allocate()
        this.orphanCloses.add(close)
        this.send({ t: 'close', rid: close, generation: diff.generation, resultIds: [(result as ResultsDiffResult | ResultsPivotResult).descriptor.resultId] })
        return this.error(identity, 'CANCELLED', diff.cancelledText)
      }
      this.post({ type: 'identity', id: identity, result: result as ResultsIdentifyResult | ResultsRowIdsResult | ResultsFindRowsResult | ResultsDiffResult | ResultsPivotResult | ResultsDiffSeekResult })
      return
    }
    const combine = this.combines.get(rid)
    if (combine) {
      this.combines.delete(rid)
      const combined = result as ResultsCombineResult
      if (combine.cancelled) {
        const close = this.allocate()
        this.orphanCloses.add(close)
        this.send({ t: 'close', rid: close, generation: combine.generation, resultIds: [combined.descriptor.resultId] })
        return this.error(combine.id, 'CANCELLED', 'The combine was canceled.')
      }
      this.post({ type: 'combined', id: combine.id, result: combined })
      return
    }
    const close = this.closes.get(rid)
    if (close !== undefined) {
      this.closes.delete(rid)
      const closed = result as ResultsCloseResult
      this.post({ type: 'closed', id: close, closed: closed.closed, usedBytes: closed.usedBytes })
      return
    }
    const read = this.reads.get(rid)
    if (!read) return
    this.reads.delete(rid)
    for (const waiter of [...read.waiters]) {
      waiter.reads.delete(read)
      if (waiter.reads.size === 0) waiter.settle()
    }
  }

  private failed(rid: number, code: ErrorCode, message: string): void {
    if (this.orphanCloses.delete(rid)) return
    const live = this.lives.get(rid)
    if (live) {
      this.lives.delete(rid)
      this.liveIds.delete(live.id)
      return this.error(live.id, code, message)
    }
    const update = this.updates.get(rid)
    if (update) {
      this.updates.delete(rid)
      return this.error(update.id, code, message)
    }
    const sort = this.sorts.get(rid)
    if (sort) {
      this.sorts.delete(rid)
      return this.error(sort.id, code, message)
    }
    const search = this.searches.get(rid)
    if (search !== undefined) {
      this.searches.delete(rid)
      return this.error(search, code, message)
    }
    const detail = this.details.get(rid)
    if (detail) {
      this.details.delete(rid)
      return this.error(detail.id, code, message)
    }
    const distinct = this.distincts.get(rid)
    if (distinct !== undefined) {
      this.distincts.delete(rid)
      return this.error(distinct, code, message)
    }
    const viewClose = this.viewCloses.get(rid)
    if (viewClose !== undefined) {
      this.viewCloses.delete(rid)
      return this.error(viewClose, code, message)
    }
    const identity = this.identities.get(rid)
    if (identity !== undefined) {
      this.identities.delete(rid)
      this.diffs.delete(rid)
      return this.error(identity, code, message)
    }
    const combine = this.combines.get(rid)
    if (combine) {
      this.combines.delete(rid)
      return this.error(combine.id, code, message)
    }
    const close = this.closes.get(rid)
    if (close !== undefined) {
      this.closes.delete(rid)
      return this.error(close, code, message)
    }
    const read = this.reads.get(rid)
    if (!read) return
    this.reads.delete(rid)
    if (read.cancelled) return
    for (const waiter of [...read.waiters]) {
      const others = [...waiter.reads].filter(item => item !== read)
      this.finishWaiter(waiter)
      this.error(waiter.id, code, message)
      for (const other of others) this.abandon(other)
    }
  }

  private store(read: Read, view: PageView, bytes: number): void {
    if (read.key.generation !== this.generation && this.generation !== 0) return
    const id = `${read.result}:${view.firstRow}`
    // A windowed result's block fetched again may break its pages elsewhere, so pages of a result can overlap (lookups allow
    // it): a page whose rows a cached one already holds is not kept, and cached pages it holds whole go.
    const end = view.firstRow + view.rowCount
    const index = this.indexes.get(read.result) ?? []
    if (index.some(other => other.firstRow <= view.firstRow && other.firstRow + other.rowCount >= end)) return
    for (const other of [...index]) if (other.firstRow >= view.firstRow && other.firstRow + other.rowCount <= end) this.remove(other)
    const page: CachedPage = { id, result: read.result, firstRow: view.firstRow, rowCount: view.rowCount, view, bytes }
    this.cache.set(id, page)
    this.cacheBytes += bytes
    const pages = this.indexes.get(read.result) ?? []
    let at = pages.length
    while (at > 0 && pages[at - 1].firstRow > page.firstRow) at--
    pages.splice(at, 0, page)
    this.indexes.set(read.result, pages)
    this.evict()
  }

  /** Test mode's stats: the cached pages' wire bytes and columns, so a benchmark can tell what the column-view charge adds. */
  private cacheShape(): { wireBytes: number; columns: number } {
    let wireBytes = 0, columns = 0
    for (const page of this.cache.values()) { wireBytes += page.view.byteLength; columns += page.view.columns.length }
    return { wireBytes, columns }
  }

  /** Least recently used pages go first; pages a pending window covers stay. */
  private evict(): void {
    if (this.cacheBytes <= this.limits.cacheBytes && this.cache.size <= this.limits.cachePages) return
    const pending = [...this.waiters.values()]
    for (const page of [...this.cache.values()]) {
      if (this.cacheBytes <= this.limits.cacheBytes && this.cache.size <= this.limits.cachePages) return
      if (pending.some(waiter => waiter.result === page.result && waiter.first < page.firstRow + page.rowCount && waiter.first + waiter.count > page.firstRow)) continue
      this.remove(page)
    }
  }

  private remove(page: CachedPage): void {
    this.cache.delete(page.id)
    this.cacheBytes -= page.bytes
    const index = this.indexes.get(page.result)
    if (!index) return
    const at = index.indexOf(page)
    if (at >= 0) index.splice(at, 1)
    if (index.length === 0) this.indexes.delete(page.result)
  }

  private drop(result: string): void {
    for (const page of [...this.indexes.get(result) ?? []]) this.remove(page)
  }

  /** A result's pages and its views'. */
  private dropAll(result: string): void {
    this.drop(result)
    for (const other of [...this.indexes.keys()]) if (other.startsWith(result + '#')) this.drop(other)
  }

  private touch(page: CachedPage): void {
    this.cache.delete(page.id)
    this.cache.set(page.id, page)
  }

  /** Index of the last cached page starting at or before `row`, or -1 when all start after it. */
  private lastStartingAtOrBefore(index: readonly CachedPage[], row: number): number {
    let low = 0, high = index.length - 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      if (index[middle].firstRow <= row) low = middle + 1
      else high = middle - 1
    }
    return high
  }

  /** The cached page holding `row` that reaches furthest (a windowed result's pages may overlap). Because `store` never
   *  keeps a page contained inside another, both `firstRow` and `firstRow + rowCount` strictly increase across `index`, so
   *  the last page starting at or before `row` is also the one reaching furthest. */
  private pageAt(result: string, row: number): CachedPage | undefined {
    const index = this.indexes.get(result)
    if (!index || index.length === 0) return undefined
    const at = this.lastStartingAtOrBefore(index, row)
    if (at < 0) return undefined
    const page = index[at]
    return page.firstRow + page.rowCount > row ? page : undefined
  }

  /** Row ranges in [first, end) that no cached page holds. */
  private missing(result: string, first: number, end: number): [number, number][] {
    const gaps: [number, number][] = []
    if (first >= end) return gaps
    const index = this.indexes.get(result)
    if (!index || index.length === 0) {
      gaps.push([first, end])
      return gaps
    }
    let row = first
    const at = this.lastStartingAtOrBefore(index, row)
    if (at >= 0) {
      const pageEnd = index[at].firstRow + index[at].rowCount
      if (pageEnd > row) row = pageEnd
    }
    let next = at + 1
    while (row < end) {
      while (next < index.length && index[next].firstRow <= row) {
        const pageEnd = index[next].firstRow + index[next].rowCount
        if (pageEnd > row) row = pageEnd
        next++
      }
      if (row >= end) break
      const gapEnd = next < index.length ? Math.min(end, index[next].firstRow) : end
      gaps.push([row, gapEnd])
      row = gapEnd
    }
    return gaps
  }

  /** How many rows from `first` are cached without a gap (fewer than asked when the backend had no more rows yet). */
  private covered(result: string, first: number, count: number): number {
    const index = this.indexes.get(result)
    if (!index || index.length === 0 || count <= 0) return 0
    const end = first + count
    let row = first
    const at = this.lastStartingAtOrBefore(index, row)
    if (at < 0 || index[at].firstRow + index[at].rowCount <= row) return 0
    row = index[at].firstRow + index[at].rowCount
    let next = at + 1
    while (row < end && next < index.length && index[next].firstRow <= row) {
      const pageEnd = index[next].firstRow + index[next].rowCount
      if (pageEnd > row) row = pageEnd
      next++
    }
    return Math.min(count, row - first)
  }

  private build(request: WindowRequest, count: number): { text: string[]; flags: Uint8Array } {
    const result = resultOf(request.key)
    const width = request.colEnd - request.colStart
    const text = new Array<string>(count * width)
    const flags = new Uint8Array(count * width)
    let budget = request.textBudget
    let page: CachedPage | undefined
    let runs: (TextRun | undefined)[] = []
    for (let r = 0; r < count; r++) {
      const row = request.first + r
      if (!page || row >= page.firstRow + page.rowCount) {
        page = this.pageAt(result, row)!
        this.touch(page)
        runs = this.runs(page.view, row - page.firstRow, Math.min(page.rowCount, row - page.firstRow + count - r), request, budget)
      }
      const local = row - page.firstRow
      for (let column = request.colStart; column < request.colEnd; column++) {
        const index = r * width + column - request.colStart
        let flag = cellFlags(page.view, column, local)
        if ((flag & CELL_NULL) !== 0) { text[index] = ''; flags[index] = flag; continue }
        if (budget <= 0) { text[index] = ''; flags[index] = flag | FLAG_OVER_BUDGET; continue }
        const cap = Math.min(request.maxCellChars, budget)
        const run = runs[column - request.colStart]
        const cell = run ? runSlice(run, page.view, column, local, cap) : cellSlice(page.view, column, local, cap)
        if (cell.cut) flag |= cap < request.maxCellChars ? FLAG_OVER_BUDGET : FLAG_CAPPED
        text[index] = request.display ? displayText(cell.text) : cell.text
        flags[index] = flag
        budget -= cell.text.length
      }
    }
    return { text, flags }
  }

  /** Text runs for the window's rows [from, to) of one page, per requested column. A run is decoded only when that
   *  costs no more than decoding its cells one by one could (within the cell cap and the remaining text budget). */
  private runs(view: PageView, from: number, to: number, request: WindowRequest, budget: number): (TextRun | undefined)[] {
    const runs: (TextRun | undefined)[] = []
    for (let column = request.colStart; column < request.colEnd; column++) {
      const offsets = view.columns[column].offsets
      const bytes = offsets[to] - offsets[from]
      runs.push(bytes > 0 && bytes <= Math.min((to - from) * request.maxCellChars, budget) ? textRun(view, column, from, to) : undefined)
    }
    return runs
  }
}
