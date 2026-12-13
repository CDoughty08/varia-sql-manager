import { browserTimers, type Timers } from '../core/timers'
import type { ResultHandle, RowWindow } from '../results/ResultClient'
import { gridLimits as g } from './constants'
import type { VisibleRange } from './layout'
import { isFastScroll, isFrontier, planTiles, prefetchTiles, tableTiles, tileColumnOf, tileKey, tileRowOf, type TileShape } from './tiles'

/** Tile reads of one grid: counters for test mode's `__variaGrid.stats()`. */
export interface TileCounters { hits: number; misses: number }
type TileSource = Pick<ResultHandle, 'getWindow' | 'peekWindow' | 'prefetch' | 'promoteWindow' | 'windowQueued'> & Partial<Pick<ResultHandle, 'getSnapshot'>>
interface Inflight { readonly controller: AbortController; missed: number; speculative: boolean }
const errorMessage = (error: unknown): string => error instanceof Error && error.message ? error.message : 'The rows could not be read.'
const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'
const workerStopped = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'RESULT_DECODER_FAILED'
/** Main refused the read because its results port had too many reads open: a moment later it has room. */
export const portBusy = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'TOO_MANY_REQUESTS'

/** A tile whose rows did not come after its reads were tried again (a windowed result's block rate limited or refused). */
export const stalledText = 'These rows did not arrive. Retry to read them again.'
const cachePressure = 'The visible grids need more cache space. Shrink this view or hide another grid, then retry.'

/**
 * What a grid has read of its result: tiles of 128 rows × 32 columns in the client's shared window cache, read centre
 * first, at most 4 at a time per grid and 16 per client. A tile the frame no longer wants for 2 frames is aborted. A
 * single jump reads at once, but while scrolling goes on faster than 3 views a frame nothing is read; reading starts 50 ms
 * after it settles. A tile read while its
 * rows were still arriving is read again (at most 10 a second) while it is in view. After 2 idle frames the tiles a view
 * above and below are read, and the worker prefetches pages 2 views either way. A failed read marks its tile until Retry.
 * A read refused while main's results port is full is tried again shortly, not marked. The active cell's tile is read
 * even when the cell is scrolled out of view, so its label has its text. A live table's row tone (a hidden last column,
 * `tone`) is read with the rows it colours: each row tile of the frame also reads the tile column that holds it. A
 * comparison's whole hidden suffix (its marker, row numbers and tone, which the row header draws) is read the same way: the
 * tile columns from the suffix's first column to the tone, which can be two. A comparison of one row per entry also reads
 * the previous values of the columns in view (`previous`: pair c's at `previous + c`), which, p + c not aligning to the
 * tiles' columns, can be two tile columns for one tile of visible columns.
 * A tile is read again only from where its rows end: when its rows' pages do not fit the worker's cache together (large
 * XML or JSON values), the worker answers with the rows it holds, and the tile's next part starts after them at once.
 */
// Viewer ids name grids across the page; 1 up to 2^31 - 1, then round again (a few hundred grids live at once).
let viewers = 0
const nextViewer = (): number => (viewers = viewers % 0x7ffffffe + 1)

export class GridData {
  readonly counters: TileCounters = { hits: 0, misses: 0 }
  /** This grid as a reader of a windowed BigQuery result (results.read `viewer`): its read-ahead follows this grid alone. */
  readonly viewer = nextViewer()
  private readonly handle: TileSource
  private revision: number | undefined
  private readonly columns: number
  /** The tiles' size (tiles.ts); 128 rows × 32 columns unless the grid asks for another. */
  private readonly shape: TileShape
  /** The hidden tone column (the result's last), or -1; tiles end at it rather than at `columns`. */
  private readonly tone: number
  /** The first column of the hidden suffix read with every row tile (a comparison's marker), or the tone column. */
  private readonly suffix: number
  /** One row per entry: the first previous-value column (pair c's old value is at `previous + c`), else -1. */
  private readonly previous: number
  /** A column whose tile is read with every row tile of the frame, wherever the view's columns are (as the tone column's
   *  is): a transposed grid's header column. */
  also: number | undefined
  private readonly grid: object
  private readonly changed: () => void
  private readonly timers: Timers
  private readonly now: () => number
  private readonly inflight = new Map<number, Inflight>()
  private readonly errors = new Map<number, string>()
  // Numeric positions only. A round of visible reads can evict the previous round before it is painted.
  private readonly delivered = new Map<number, { end: number; refills: number }>()
  /** Tiles that failed because the results worker stopped: read once more after it is recreated. */
  private readonly retried = new Set<number>()
  /** Where each tile read in parts has a part (its first row, the tile's own first); a tile read whole has none. */
  private readonly parts = new Map<number, number[]>()
  /** The windows a multi-part tile's `peek` last joined, and the join: only for tiles the last frame wanted. */
  private readonly joined = new Map<number, { readonly windows: readonly RowWindow[]; readonly window: RowWindow }>()
  /** Tiles whose last read brought rows but stopped short of rows already available: read on at once, not throttled. */
  private readonly shortened = new Set<number>()
  private rows = 0
  private refetches: number[] = []
  /** Tiles whose reads brought no rows they did not have (a windowed result's block rate limited, refused room, or shorter
   *  than BigQuery said): each is read again after a doubling wait (its own wake: a complete result sends no more
   *  events), at once when the frames stop wanting it (scrolled away) or more rows arrive, and after g.stallRetries it is
   *  marked failed so the grid offers Retry. */
  private readonly stalls = new Map<number, { count: number; due: number; rows: number }>()
  private settleUntil = 0
  /** Frames in a row that moved more than 3 views. */
  private fastFrames = 0
  private timer: unknown
  /** When the pending timer fires: an earlier wake replaces it (a stalled tile's long wait must not hold back others). */
  private timerDue = 0
  private idleFrames = 0
  private prefetched?: { first: number; end: number; controller: AbortController }
  private suspended = false
  private disposed = false

  constructor(o: { handle: TileSource; columns: number; tone?: number; suffix?: number; previous?: number; shape?: TileShape; also?: number; grid?: object; changed: () => void; timers?: Timers; now?: () => number }) {
    this.handle = o.handle
    this.revision = o.handle.getSnapshot?.().revision
    this.columns = o.columns
    this.tone = o.tone ?? -1
    this.suffix = Math.min(o.suffix ?? this.tone, this.tone)
    this.previous = this.tone >= 0 && o.previous !== undefined && o.previous >= 0 ? o.previous : -1
    this.shape = o.shape ?? tableTiles
    this.also = o.also
    this.grid = o.grid ?? {}
    this.changed = o.changed
    this.timers = o.timers ?? browserTimers
    this.now = o.now ?? (() => performance.now())
  }

  /** The tile's window, if the cache has it (and now as its most recently used): from the tile's first row, its parts
   *  joined up to the first one missing. */
  peek(key: number): RowWindow | undefined {
    const first = tileRowOf(key) * this.shape.rows, colStart = tileColumnOf(key) * this.shape.columns
    const shape = { colStart, colEnd: this.colEnd(colStart), maxCellChars: g.maxCellChars, display: false }
    const head = this.handle.peekWindow(first, this.shape.rows, shape)
    const starts = this.parts.get(key)
    if (!starts) return head
    const windows: RowWindow[] = []
    let end = first
    for (const start of starts) {
      if (start > end) break
      const window = start === first ? head : this.handle.peekWindow(start, first + this.shape.rows - start, shape)
      if (!window || window.first + window.count <= end) continue
      windows.push(window)
      end = window.first + window.count
    }
    if (windows.length === 0) {
      // Every part left the cache: the tile is read from its start again.
      this.parts.delete(key)
      this.joined.delete(key)
      return undefined
    }
    if (windows.length === 1) {
      // The other parts left the cache. The previous join must not keep their text alive.
      this.joined.delete(key)
      return windows[0]
    }
    const last = this.joined.get(key)
    if (last && last.windows.length === windows.length && last.windows.every((window, index) => window === windows[index])) return last.window
    const window = join(first, windows)
    if (!this.suspended) this.joined.set(key, { windows, window })
    return window
  }
  /** The tile holding a row's tone, or undefined when the result has no tone column. */
  toneTile(row: number): number | undefined { return this.tone < 0 ? undefined : tileKey(Math.floor(row / this.shape.rows), Math.floor(this.tone / this.shape.columns)) }
  /** The first failed read's message, while any tile has failed. */
  get error(): string | undefined { return this.errors.values().next().value }
  /** Whether a read failed because BigQuery no longer keeps the windowed result (REMOTE_EXPIRED): Retry cannot help. */
  get expired(): boolean { return this.expiredRead && this.errors.size > 0 }
  private expiredRead = false
  get reading(): number { return this.inflight.size }
  failed(key: number): boolean { return this.errors.has(key) }
  /** Retry: failed tiles are read again. */
  retry(): void {
    this.delivered.clear()
    this.errors.clear()
    this.expiredRead = false
    this.retried.clear()
    this.stalls.clear()
    this.changed()
  }

  /**
   * Called once per frame with the rows and columns the frame renders, the rows available, how many rows the view
   * moved since the last frame, how many rows it shows, and the active cell. Returns whether the frame should be
   * followed by another one (to retire obsolete reads or count idle frames before prefetching).
   */
  ensure(range: VisibleRange, rows: number, rowDelta: number, visibleRows: number, active?: { readonly row: number; readonly column: number }, tileColumns?: readonly number[]): boolean {
    if (this.disposed) return false
    // A BigQuery residence change can happen entirely while hidden. Tile errors and part offsets belonged
    // to the previous revision, just like the windows ResultClient dropped.
    const revision = this.handle.getSnapshot?.().revision
    if (revision !== this.revision) {
      this.suspend()
      this.revision = revision
      this.parts.clear()
      this.shortened.clear()
      this.errors.clear()
      this.expiredRead = false
      this.retried.clear()
      this.refetches = []
    }
    this.suspended = false
    this.rows = rows
    if (this.prefetched && (range.lastRow < this.prefetched.first || range.firstRow >= this.prefetched.end)) {
      this.prefetched.controller.abort()
      this.prefetched = undefined
    }
    const plan = this.plan(range, rows, tileColumns)
    if (active && active.row >= 0 && active.row < rows && active.column >= 0 && active.column < this.columns) {
      // The active row's suffix too: a pinned active row out of view draws its tone and names its gutter.
      const tileRow = Math.floor(active.row / this.shape.rows)
      const activeTile = tileKey(tileRow, Math.floor(active.column / this.shape.columns))
      for (const key of [activeTile, ...this.suffixTiles(tileRow), ...this.previousTiles(activeTile)]) if (!plan.includes(key)) plan.push(key)
    }
    const ring = tileColumns ? this.prefetchForTileColumns(range, rows, tileColumns) : prefetchTiles(range, rows, this.columns, this.shape)
    const visible = new Set(plan)
    const wanted = new Set([...plan, ...ring])
    for (const [key, delivery] of this.delivered) {
      if (visible.has(key)) continue
      if (this.errors.get(key) === cachePressure) this.errors.delete(key)
      if (!wanted.has(key)) this.delivered.delete(key)
      else { delivery.end = 0; delivery.refills = 0 }
    }
    // A join holds its parts' rows apart from the client's window cache, which evicts only its own copies: keep only the
    // joins of tiles this frame wants, so browsing on cannot hold more rows than the cache allows (a tile wanted again is
    // joined again from the parts the cache still has).
    for (const key of this.joined.keys()) if (!wanted.has(key)) this.joined.delete(key)
    for (const key of this.stalls.keys()) if (!wanted.has(key)) this.stalls.delete(key)
    let retiring = false
    for (const [key, tile] of this.inflight) {
      // A queued foreground read that scrolled off screen must not take a visible turn, even if it
      // remains in the ring. Leave issued reads alone until their second miss.
      if (!tile.speculative && !visible.has(key) && this.handle.windowQueued?.(this.grid, tile.controller.signal)) {
        tile.controller.abort()
        this.inflight.delete(key)
      } else if (wanted.has(key)) tile.missed = 0
      else if (++tile.missed >= g.abortAfterFrames) { tile.controller.abort(); this.inflight.delete(key) }
      else retiring = true
    }
    // One jump (a key, a click in the scroll bar's track) reads its tiles at once; a thumb dragged fast moves that far
    // frame after frame, and reads only once it settles.
    this.fastFrames = isFastScroll(rowDelta, visibleRows) ? this.fastFrames + 1 : 0
    if (plan.length === 0) return false
    const now = this.now()
    if (this.fastFrames >= 2) {
      this.settleUntil = now + g.settleMs
      this.wake(g.settleMs)
      return false
    }
    // A timer can fire before a settle that a later fast frame extended: wake again when it ends.
    if (now < this.settleUntil) { this.wake(this.settleUntil - now); return false }
    let blocked = false, frontier = false
    for (const key of plan) {
      if (this.errors.has(key)) continue
      const window = this.peek(key)
      const pending = this.inflight.get(key)
      if (pending) {
        if (pending.speculative) {
          pending.speculative = false
          this.handle.promoteWindow?.(this.grid, pending.controller.signal)
        }
        continue
      }
      if (window) {
        this.counters.hits++
        if (isFrontier(window, rows, this.shape)) {
          frontier = true
          // More rows than when it stalled: read it again at once.
          const stall = this.stalls.get(key)
          if (stall && rows > stall.rows) this.stalls.delete(key)
          else if (stall && now < stall.due) { this.wake(stall.due - now); continue }
          // Rows that arrived since are read at most 10 times a second; rows the worker could not hold with the rest at once.
          const shortened = this.shortened.has(key)
          if (!shortened && !this.refetchAllowed(now)) { this.wake(1000 / g.frontierPerSecond); continue }
          if (this.inflight.size >= g.fetchesPerGrid) { blocked = true; continue }
          if (!shortened) this.refetches.push(now)
          this.read(key, window.first + window.count)
        }
        continue
      }
      this.counters.misses++
      if (this.inflight.size >= g.fetchesPerGrid) { blocked = true; continue }
      this.read(key)
    }
    if (this.inflight.size > 0) {
      this.idleFrames = 0
      // A single jump may leave all local slots occupied by obsolete reads. Give them their second miss
      // without waiting for an answer. Otherwise the client starts queued reads as slots become free.
      return blocked && retiring
    }
    if (this.errors.size && [...this.errors.values()].includes(cachePressure)) return false
    if (++this.idleFrames < g.prefetchIdleFrames) return true
    // Two idle frames distinguish a settled view from grids evicting one another on alternating frames.
    if (!frontier) for (const entry of this.delivered.values()) entry.refills = 0
    this.prefetch(range, rows, ring)
    return false
  }

  /** The tiles a range shows, centre first, with the tiles that hold each row tile's hidden suffix (its tone, a comparison's
   *  marker and row numbers too). When `tileColumns` is supplied (pinned/reordered columns), only those tile columns are read. */
  plan(range: VisibleRange, rows: number, tileColumns?: readonly number[]): number[] {
    let plan: number[]
    if (tileColumns) {
      plan = []
      if (rows > 0 && range.lastRow >= range.firstRow && tileColumns.length > 0) {
        const firstTileRow = Math.max(0, Math.floor(range.firstRow / this.shape.rows))
        const lastTileRow = Math.min(Math.floor((rows - 1) / this.shape.rows), Math.floor(range.lastRow / this.shape.rows))
        for (let r = firstTileRow; r <= lastTileRow; r++) {
          for (let i = 0; i < tileColumns.length; i++) plan.push(tileKey(r, tileColumns[i]))
        }
      }
    } else {
      plan = planTiles(range, rows, this.columns, this.shape)
    }
    const visible = [...plan]
    for (const key of visible) for (const tile of this.suffixTiles(tileRowOf(key))) if (!plan.includes(tile)) plan.push(tile)
    for (const key of visible) for (const tile of this.previousTiles(key)) if (!plan.includes(tile)) plan.push(tile)
    if (this.also !== undefined && this.also >= 0 && this.also < this.columns) {
      const columnTile = Math.floor(this.also / this.shape.columns)
      for (const key of [...plan]) { const also = tileKey(tileRowOf(key), columnTile); if (!plan.includes(also)) plan.push(also) }
    }
    return plan
  }
  private prefetchForTileColumns(range: VisibleRange, rows: number, tileColumns: readonly number[]): number[] {
    if (rows <= 0 || range.lastRow < range.firstRow || tileColumns.length === 0) return []
    const height = range.lastRow - range.firstRow + 1
    const firstTileRow = Math.max(0, Math.floor((range.firstRow - height) / this.shape.rows))
    const lastTileRow = Math.min(Math.floor((rows - 1) / this.shape.rows), Math.floor((range.lastRow + height) / this.shape.rows))
    const visFirst = Math.floor(range.firstRow / this.shape.rows), visLast = Math.floor(range.lastRow / this.shape.rows)
    const ring: number[] = []
    for (let r = firstTileRow; r <= lastTileRow; r++) {
      if (r >= visFirst && r <= visLast) continue
      for (let i = 0; i < tileColumns.length; i++) ring.push(tileKey(r, tileColumns[i]))
    }
    return ring
  }
  /** The tiles of one tile row that hold its hidden suffix, none without a tone. */
  private suffixTiles(tileRow: number): number[] {
    if (this.tone < 0) return []
    const tiles: number[] = []
    for (let column = Math.floor(this.suffix / this.shape.columns); column <= Math.floor(this.tone / this.shape.columns); column++) tiles.push(tileKey(tileRow, column))
    return tiles
  }
  /** One row per entry: the tiles holding the previous values of a tile of visible columns (the old values of its pairs, at
   *  `previous + c`), none in two rows or for a tile of the suffix itself. */
  private previousTiles(key: number): number[] {
    const first = tileColumnOf(key) * this.shape.columns
    if (this.previous < 0 || first >= this.columns) return []
    const last = Math.min(first + this.shape.columns, this.columns) - 1, tiles: number[] = []
    for (let column = Math.floor((this.previous + first) / this.shape.columns); column <= Math.floor((this.previous + last) / this.shape.columns); column++) tiles.push(tileKey(tileRowOf(key), column))
    return tiles
  }
  /** A swap warms a new view through the current grid's share of the window reads. */
  fetch(key: number, signal?: AbortSignal): Promise<RowWindow> {
    const colStart = tileColumnOf(key) * this.shape.columns
    return this.handle.getWindow(tileRowOf(key) * this.shape.rows, this.shape.rows, { colStart, colEnd: this.colEnd(colStart), maxCellChars: g.maxCellChars, textBudget: g.textBudget, display: false, grid: this.grid, signal })
  }

  /** A hidden grid needs no reads, joined rows or scheduled work. Keep the part offsets so the next visible
   *  frame can assemble a tile from whatever remains in the shared cache. */
  suspend(): void {
    this.suspended = true
    for (const tile of this.inflight.values()) tile.controller.abort()
    this.inflight.clear()
    this.prefetched?.controller.abort()
    this.prefetched = undefined
    this.joined.clear()
    for (const key of this.delivered.keys()) if (this.errors.get(key) === cachePressure) this.errors.delete(key)
    this.delivered.clear()
    this.stalls.clear()
    this.idleFrames = this.fastFrames = this.settleUntil = 0
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  dispose(): void {
    this.disposed = true
    this.suspend()
    this.parts.clear()
  }

  /** A tile's end: its columns, the shown ones, and the tone column when it is in the tile. */
  private colEnd(colStart: number): number { return Math.min(colStart + this.shape.columns, this.tone >= 0 ? this.tone + 1 : this.columns) }

  private refetchAllowed(now: number): boolean {
    this.refetches = this.refetches.filter(at => now - at < 1000)
    return this.refetches.length < g.frontierPerSecond
  }

  /** Another frame after `ms`: reading resumes once scrolling settles or a refetch is allowed again. */
  private wake(ms: number): void {
    const due = this.now() + ms
    if (this.timer !== undefined) {
      if (this.timerDue <= due) return
      this.timers.clearTimeout(this.timer)
    }
    this.timerDue = due
    const timer = this.timers.setTimeout(() => {
      if (this.timer !== timer) return
      this.timer = undefined
      this.changed()
    }, ms)
    this.timer = timer
  }

  /** Reads a tile from `from` (its first row, or where its rows end) to its end. */
  private read(key: number, from = tileRowOf(key) * this.shape.rows, speculative = false): void {
    const delivered = this.delivered.get(key)
    if (delivered && from < delivered.end && delivered.refills >= g.refillRetries) {
      this.errors.set(key, cachePressure)
      return
    }
    const controller = new AbortController(), tile: Inflight = { controller, missed: 0, speculative }
    const first = tileRowOf(key) * this.shape.rows, end = first + this.shape.rows, colStart = tileColumnOf(key) * this.shape.columns
    this.inflight.set(key, tile)
    this.shortened.delete(key)
    if (from > first) {
      const starts = this.parts.get(key) ?? [first]
      if (!starts.includes(from)) { starts.push(from); starts.sort((a, b) => a - b) }
      this.parts.set(key, starts)
    }
    this.handle.getWindow(from, end - from, {
      colStart, colEnd: this.colEnd(colStart), maxCellChars: g.maxCellChars, textBudget: g.textBudget, display: false, signal: controller.signal, viewer: this.viewer, grid: this.grid, speculative
    }).then(window => {
      if (this.inflight.get(key) !== tile) return
      this.inflight.delete(key)
      this.retried.delete(key)
      // Fewer rows than were there: the worker could not hold them all (a still arriving tile ends at the rows available).
      if (window.count > 0 && window.first + window.count < Math.min(end, this.rows)) this.shortened.add(key)
      // No rows past where it read from: wait longer before reading it again, then stop.
      if (window.first + window.count > from) {
        this.stalls.delete(key)
        const previous = this.delivered.get(key)
        const refills = previous ? previous.refills + (from < previous.end ? 1 : 0) : 0
        this.delivered.set(key, { end: window.first + window.count, refills })
      } else {
        const count = (this.stalls.get(key)?.count ?? 0) + 1
        // Past its retries the tile is marked failed, so the grid offers Retry rather than drawing it as loading for good.
        if (count > g.stallRetries) { this.stalls.delete(key); this.errors.set(key, stalledText) }
        else this.stalls.set(key, { count, due: this.now() + g.busyRetryMs * 2 ** (count - 1), rows: this.rows })
      }
      this.changed()
    }, error => {
      if (this.inflight.get(key) !== tile) return
      this.inflight.delete(key)
      if (isAbort(error)) return
      if (portBusy(error)) { this.wake(g.busyRetryMs); return }
      if (workerStopped(error) && !this.retried.has(key)) this.retried.add(key)
      else {
        this.errors.set(key, errorMessage(error))
        if ((error as { code?: unknown } | null)?.code === 'REMOTE_EXPIRED') this.expiredRead = true
      }
      this.changed()
    })
  }

  /** The tiles a view above and below (read into the cache), then the worker's pages two views either way. */
  private prefetch(range: VisibleRange, rows: number, ring: readonly number[]): void {
    for (const key of ring) {
      // A speculative refill could evict the same visible tile again on every idle frame.
      if (this.errors.has(key) || this.delivered.has(key) || this.inflight.has(key) || this.peek(key)) continue
      // Leave half the slots free for a jump while read-ahead waits behind other grids.
      if (this.inflight.size >= g.fetchesPerGrid / 2) return
      this.read(key, undefined, true)
    }
    const height = range.lastRow - range.firstRow + 1
    const first = Math.max(0, range.firstRow - g.prefetchViewports * height), last = Math.min(rows, range.lastRow + 1 + g.prefetchViewports * height)
    if (last <= first) return
    // Small scrolls should not keep cancelling a slow read for almost the same rows. Refill the two-view
    // band when it no longer covers one full view on either side, allowing for the ends of the result.
    if (this.prefetched && this.prefetched.first <= Math.max(0, range.firstRow - height)
      && this.prefetched.end >= Math.min(rows, range.lastRow + 1 + height)) return
    this.prefetched?.controller.abort()
    this.prefetched = { first, end: last, controller: new AbortController() }
    this.handle.prefetch(first, last - first, this.prefetched.controller.signal, this.grid)
  }
}

/** A tile's parts as one window from `first`: each part's rows from where the ones before it end. */
function join(first: number, windows: readonly RowWindow[]): RowWindow {
  const { colStart, colEnd } = windows[0], width = colEnd - colStart
  const last = windows.at(-1)!, count = last.first + last.count - first
  const text = new Array<string>(count * width), flags = new Uint8Array(count * width)
  let end = first
  for (const window of windows) {
    const skip = end - window.first, rows = window.count - skip
    for (let index = 0; index < rows * width; index++) text[(end - first) * width + index] = window.text[skip * width + index]
    flags.set(window.flags.subarray(skip * width, (skip + rows) * width), (end - first) * width)
    end += rows
  }
  return { first, count, colStart, colEnd, text, flags }
}
