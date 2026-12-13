import { describe, expect, it, vi } from 'vitest'
import { GridData, stalledText } from '../src/renderer/src/grid/data'
import { gridLimits } from '../src/renderer/src/grid/constants'
import { planTiles, tileColumnOf, tileKey, tileRowOf, type TileShape } from '../src/renderer/src/grid/tiles'
import type { RowWindow, WindowOptions, WindowShape } from '../src/renderer/src/results/ResultClient'
import { ResultError } from '../src/renderer/src/results/ResultClient'
import { ReadQueue } from '../src/renderer/src/results/read-queue'
import { deferred } from './fixtures/documents'
import { manualTimers } from './fixtures/workbench'

interface Read { first: number; count: number; o: WindowOptions; resolve(rows?: number): void; reject(error: unknown): void; aborted: () => boolean }

/** A handle whose reads the test answers: a window lands in `cache` (as ResultClient's window cache) when answered. */
function fixture(columns = 40, extra: { shape?: TileShape; also?: number; tone?: number; suffix?: number; previous?: number } = {}) {
  const cache = new Map<string, RowWindow>(), reads: Read[] = []
  const keyOf = (first: number, count: number, o: WindowShape) => `${first}:${count}:${o.colStart}:${o.colEnd}:${o.maxCellChars}:${o.display}`
  const snapshot = { revision: 0, rowsRead: 128, rowsStored: 128, rowsAvailable: 128, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
  const queue = new ReadQueue(gridLimits.fetchesPerClient, gridLimits.speculativeReads)
  const occupy = (slots: number, speculative = false) => {
    const hold = deferred<void>()
    for (let i = 0; i < slots; i++) void queue.run({ source: {}, speculative }, () => hold.promise)
    return hold.resolve
  }
  const handle = {
    getSnapshot: () => snapshot,
    windowQueued: (grid: object, signal: AbortSignal) => queue.queued(grid, signal),
    promoteWindow: vi.fn((grid: object, signal: AbortSignal) => queue.promote(grid, signal)),
    getWindow: (first: number, count: number, o: WindowOptions = {}) => queue.run({ source: snapshot, grid: o.grid, signal: o.signal, speculative: o.speculative }, () => new Promise<RowWindow>((resolve, reject) => {
      const read: Read = {
        first, count, o, aborted: () => !!o.signal?.aborted, reject,
        resolve: (rows = count) => {
          const width = (o.colEnd ?? columns) - (o.colStart ?? 0)
          const window = { first, count: rows, colStart: o.colStart ?? 0, colEnd: o.colEnd ?? columns, text: Array.from({ length: rows * width }, (_, index) => String(first + Math.floor(index / width))), flags: new Uint8Array(rows * width).fill(1) }
          cache.set(keyOf(first, count, o), window)
          resolve(window)
        }
      }
      o.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      reads.push(read)
    })),
    peekWindow: (first: number, count: number, o: WindowShape = {}) => cache.get(keyOf(first, count, o)),
    prefetch: vi.fn()
  }
  const timers = manualTimers()
  let now = 0
  const changed = vi.fn()
  const data = new GridData({ handle, columns, ...extra, changed, timers: timers.timers, now: () => now })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return { data, reads, cache, changed, timers, settle, occupy, advance: (ms: number) => { now += ms; timers.advance(ms) }, handle }
}
const range = (firstRow: number, lastRow: number, firstColumn = 0, lastColumn = 9) => ({ firstRow, lastRow, firstColumn, lastColumn })

describe('grid data', () => {
  it('reads the tiles a frame shows, centre first, at most 4 per grid, as windows of 128 rows', async () => {
    const { data, reads, settle, changed } = fixture()
    // Rows 100–400 over columns 0–39: row tiles 0–3, column tiles 0–1; the centre is row tile 1 or 2, column tile 0 or 1.
    expect(data.ensure(range(100, 400, 0, 39), 10_000, 0, 30)).toBe(false)
    expect(reads).toHaveLength(4)
    expect(reads.map(read => [read.first, read.o.colStart])).toEqual(planTiles(range(100, 400, 0, 39), 10_000, 40).slice(0, 4).map(key => [tileRowOf(key) * 128, tileColumnOf(key) * 32]))
    expect(reads[0].first).toBe(128)
    expect(reads[0]).toMatchObject({ count: 128, o: { colEnd: 32, maxCellChars: 512, textBudget: 2_100_000, display: false } })
    expect(reads[1].o.colEnd).toBe(40)
    reads[0].resolve()
    await settle()
    expect(changed).toHaveBeenCalled()
    data.ensure(range(100, 400, 0, 39), 10_000, 0, 30)
    expect(reads).toHaveLength(5)
    expect(data.counters.hits).toBeGreaterThan(0)
    expect(data.counters.misses).toBeGreaterThan(0)
  })
  it('shares 16 reads between a client\'s grids without filling more than four local slots', async () => {
    const { data, reads, settle, occupy } = fixture()
    const release = occupy(14)
    data.ensure(range(0, 1000), 10_000, 0, 30)
    expect(reads).toHaveLength(2)
    expect(data.reading).toBe(4)
    release()
    await settle()
    expect(reads).toHaveLength(4)
  })
  it('aborts a tile the frames have not wanted for 2 frames', async () => {
    const { data, reads, settle } = fixture()
    data.ensure(range(0, 10), 10_000, 0, 30)
    expect(reads).toHaveLength(1)
    data.ensure(range(5000, 5010), 10_000, 0, 30)
    expect(reads[0].aborted()).toBe(false)
    data.ensure(range(5000, 5010), 10_000, 0, 30)
    expect(reads[0].aborted()).toBe(true)
    await settle()
    expect(data.error).toBeUndefined()
  })
  it('reads a single jump at once, nothing while scrolling goes on faster than 3 views a frame, and resumes 50 ms after it settles', () => {
    const { data, reads, changed, advance } = fixture()
    // Ctrl+End, a click in the scroll bar's track: one frame moves far, and its tiles are read in that frame.
    data.ensure(range(50_000, 50_040), 1_000_000, 50_000, 30)
    expect(reads.map(read => read.first)).toEqual([49_920])
    // A thumb dragged fast moves that far frame after frame: nothing more is read until it settles.
    advance(16)
    data.ensure(range(60_000, 60_040), 1_000_000, 10_000, 30)
    advance(16)
    data.ensure(range(70_000, 70_040), 1_000_000, 10_000, 30)
    expect(reads).toHaveLength(1)
    advance(50)
    expect(changed).toHaveBeenCalled()
    data.ensure(range(70_000, 70_040), 1_000_000, 0, 30)
    expect(reads.slice(1).map(read => read.first)).toEqual([70_016, 69_888])
  })
  it('waits for a settle that a later fast frame extended, however early its timer fires', () => {
    const { data, reads, changed, advance } = fixture()
    data.ensure(range(10_000, 10_040), 1_000_000, 10_000, 30)
    data.ensure(range(50_000, 50_040), 1_000_000, 40_000, 30)
    advance(40)
    data.ensure(range(90_000, 90_040), 1_000_000, 40_000, 30)
    advance(10)
    expect(changed).toHaveBeenCalledOnce()
    // The first timer's frame comes 40 ms early: nothing is read, and another frame is due when the settle ends.
    const before = reads.length
    data.ensure(range(90_000, 90_040), 1_000_000, 0, 30)
    expect(reads).toHaveLength(before)
    advance(40)
    expect(changed).toHaveBeenCalledTimes(2)
    data.ensure(range(90_000, 90_040), 1_000_000, 0, 30)
    expect(reads.length).toBeGreaterThan(before)
  })
  it('drops queued tiles that have moved into the ring before they can take visible slots', async () => {
    const { data, reads, occupy, settle } = fixture(128)
    const openOne = occupy(1)
    const release = occupy(15)
    data.ensure(range(0, 127, 0, 127), 10_000, 0, 128)
    expect(data.reading).toBe(4)
    data.ensure(range(128, 255, 0, 127), 10_000, 128, 128)
    openOne()
    await settle()
    expect(reads.map(read => read.first)).toEqual([128])
    release()
    await settle()
    expect(reads.map(read => read.first)).toEqual([128, 128, 128, 128])
    data.dispose()
  })
  it('starts the queued tile when a slot opens without polling or another frame', async () => {
    const { data, reads, changed, timers, settle, occupy } = fixture()
    const release = occupy(16)
    data.ensure(range(0, 30), 10_000, 0, 30)
    expect(reads).toHaveLength(0)
    expect(timers.pending.size).toBe(0)
    release()
    await settle()
    expect(changed).not.toHaveBeenCalled()
    expect(reads).toHaveLength(1)
  })
  it('queues one retry of a short windowed tile and resumes without a new result event', async () => {
    const { data, reads, settle, timers, advance, occupy } = fixture(8)
    const frame = () => data.ensure(range(0, 40, 0, 7), 10_000, 0, 30)
    frame()
    reads[0].resolve(0)
    await settle()
    const release = occupy(16)
    advance(1000)
    for (let i = 0; i < 5; i++) frame()
    expect(reads).toHaveLength(1)
    expect(data.reading).toBe(1)
    expect(timers.pending.size).toBe(0)
    release()
    await settle()
    expect(reads).toHaveLength(2)
    reads[1].resolve()
    await settle()
    expect(data.peek(0)?.count).toBe(128)
  })
  it('schedules the second miss after a single jump when all four local reads are obsolete', async () => {
    const { data, reads, settle } = fixture()
    data.ensure(range(0, 1000), 10_000, 0, 30)
    expect(reads).toHaveLength(4)
    const jump = range(5000, 5010)
    expect(data.ensure(jump, 10_000, 5000, 30)).toBe(true)
    expect(data.ensure(jump, 10_000, 0, 30)).toBe(false)
    await settle()
    expect(reads.slice(0, 4).every(read => read.aborted())).toBe(true)
    expect(reads[4].first).toBe(4992)
  })
  it('promotes a queued ring tile exactly once when it scrolls into view', async () => {
    const { data, reads, settle, handle, occupy } = fixture(8)
    const release = occupy(gridLimits.speculativeReads, true)
    const frame = () => data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    frame()
    reads[0].resolve()
    await settle()
    frame()
    frame()
    expect(reads).toHaveLength(1)
    expect(data.reading).toBe(2)
    for (let i = 0; i < 3; i++) data.ensure(range(1152, 1250, 0, 7), 10_000, 0, 30)
    expect(handle.promoteWindow).toHaveBeenCalledOnce()
    expect(handle.promoteWindow).toHaveBeenCalledWith(reads[0].o.grid, reads[1].o.signal)
    expect(reads[1].first).toBe(1152)
    release()
    await settle()
    expect(reads.filter(r => r.first === 1152)).toHaveLength(1)
  })
  it('reserves local room for a jump even while a wide ring waits behind other grids', async () => {
    const { data, reads, settle, occupy } = fixture(40)
    const release = occupy(gridLimits.speculativeReads, true)
    const frame = () => data.ensure(range(1024, 1151, 0, 39), 10_000, 0, 30)
    frame()
    for (const read of reads) read.resolve()
    await settle()
    frame()
    frame()
    expect(reads).toHaveLength(2)
    expect(data.reading).toBe(2)
    data.ensure(range(5000, 5010, 0, 39), 10_000, 3976, 30)
    expect(reads.slice(2).map(read => read.first)).toEqual([4992, 4992])
    data.suspend()
    release()
    await settle()
    expect(reads).toHaveLength(4)
  })
  it('tries a read again shortly when main\'s results port is full, without marking the tile', async () => {
    const { data, reads, settle, advance, changed } = fixture()
    data.ensure(range(0, 30), 10_000, 0, 30)
    reads[0].reject(new ResultError('TOO_MANY_REQUESTS', 'Too many pending backend requests.'))
    await settle()
    expect([data.error, data.failed(0), data.reading]).toEqual([undefined, false, 0])
    expect(changed).not.toHaveBeenCalled()
    advance(250)
    expect(changed).toHaveBeenCalledOnce()
    data.ensure(range(0, 30), 10_000, 0, 30)
    expect(reads).toHaveLength(2)
  })
  it('reads and looks up tiles of the shape it is given', async () => {
    const { data, reads, settle } = fixture(4096, { shape: { rows: 32, columns: 128 } })
    // Rows 40–70 over columns 200–260: row tiles 1–2 of 32 rows, column tiles 1–2 of 128 columns.
    data.ensure(range(40, 70, 200, 260), 5000, 0, 30)
    expect(reads.map(read => [read.first, read.count, read.o.colStart, read.o.colEnd]).sort()).toEqual([[32, 32, 128, 256], [32, 32, 256, 384], [64, 32, 128, 256], [64, 32, 256, 384]])
    expect(data.peek(tileKey(1, 1))).toBeUndefined()
    reads.find(read => read.first === 32 && read.o.colStart === 128)!.resolve()
    await settle()
    expect(data.peek(tileKey(1, 1))).toMatchObject({ first: 32, count: 32, colStart: 128, colEnd: 256 })
    // The active cell's tile and the prepared reads follow the shape too.
    const active = fixture(4096, { shape: { rows: 32, columns: 128 } })
    active.data.ensure(range(0, 10, 0, 9), 5000, 0, 30, { row: 100, column: 300 })
    expect(active.reads.map(read => [read.first, read.count, read.o.colStart, read.o.colEnd])).toEqual([[0, 32, 0, 128], [96, 32, 256, 384]])
    void active.data.fetch(tileKey(4, 3))
    expect(active.reads.at(-1)).toMatchObject({ first: 128, count: 32, o: { colStart: 384, colEnd: 512 } })
  })
  it('reads one more column with every row tile of the frame, wherever the view\'s columns are', () => {
    // Column 5 is in column tile 0; the view is over column tile 2, in row tiles 0 and 1.
    const { data, reads } = fixture(100, { also: 5 })
    data.ensure(range(100, 200, 70, 80), 10_000, 0, 30)
    expect(reads.map(read => [read.first, read.o.colStart])).toEqual([[128, 64], [0, 64], [128, 0], [0, 0]])
    expect(data.plan(range(100, 200, 70, 80), 10_000)).toEqual([tileKey(1, 2), tileKey(0, 2), tileKey(1, 0), tileKey(0, 0)])
    // A column already in the view's tiles adds nothing, nor does one the result does not have; it can change later.
    const inView = fixture(100, { also: 70 })
    expect(inView.data.plan(range(100, 200, 70, 80), 10_000)).toEqual([tileKey(1, 2), tileKey(0, 2)])
    const past = fixture(100, { also: 100 })
    expect(past.data.plan(range(0, 30, 70, 80), 10_000)).toEqual([tileKey(0, 2)])
    past.data.also = 40
    expect(past.data.plan(range(0, 30, 70, 80), 10_000)).toEqual([tileKey(0, 2), tileKey(0, 1)])
    past.data.also = undefined
    expect(past.data.plan(range(0, 30, 70, 80), 10_000)).toEqual([tileKey(0, 2)])
  })
  it('reads a one-row comparison\'s previous values with the columns in view, and none in two rows', async () => {
    // 40 pairs: data 0-39, previous values 40-79, then the marker, row numbers and tone (80-83), in tiles of 32 columns.
    const { data } = fixture(40, { tone: 83, suffix: 80, previous: 40 })
    // Columns 0-9 are in tile 0, whose pairs' previous values (40-71) are in tiles 1 and 2; the suffix is in tile 2.
    expect(data.plan(range(0, 30, 0, 9), 10_000)).toEqual([tileKey(0, 0), tileKey(0, 2), tileKey(0, 1)])
    // Columns 32-39 (tile 1): previous values 72-79, in tile 2 with the suffix.
    expect(data.plan(range(0, 30, 33, 39), 10_000)).toEqual([tileKey(0, 1), tileKey(0, 2)])
    // The active cell out of view brings its previous values too.
    const reads = fixture(40, { tone: 83, suffix: 80, previous: 40 })
    reads.data.ensure(range(0, 30, 0, 9), 10_000, 0, 30, { row: 5000, column: 35 })
    // Four reads a frame: the active row's previous values come in the next.
    expect(reads.reads.map(read => [read.first, read.o.colStart])).toEqual([[0, 0], [0, 64], [0, 32], [4992, 32]])
    for (const read of reads.reads) read.resolve()
    await reads.settle()
    reads.data.ensure(range(0, 30, 0, 9), 10_000, 0, 30, { row: 5000, column: 35 })
    expect(reads.reads.slice(4).map(read => [read.first, read.o.colStart])).toEqual([[4992, 64]])
    // Two rows a change (no previous values): only the suffix.
    const unified = fixture(40, { tone: 43, suffix: 40 })
    expect(unified.data.plan(range(0, 30, 0, 9), 10_000)).toEqual([tileKey(0, 0), tileKey(0, 1)])
  })
  it('reads the active cell\'s tile when the cell is out of view, after the view\'s own', () => {
    const { data, reads } = fixture()
    data.ensure(range(0, 30), 10_000, 0, 30, { row: 5000, column: 35 })
    expect(reads.map(read => [read.first, read.o.colStart])).toEqual([[0, 0], [4992, 32]])
    // An active cell in view adds nothing.
    const second = fixture()
    second.data.ensure(range(0, 30), 10_000, 0, 30, { row: 3, column: 2 })
    expect(second.reads).toHaveLength(1)
  })
  it('reads a tile on from where its rows end while its rows were still arriving, at most 10 times a second', async () => {
    const { data, reads, settle, advance, changed } = fixture(8)
    data.ensure(range(0, 40, 0, 7), 50, 0, 30)
    reads[0].resolve(50)
    await settle()
    // Complete: no frontier.
    data.ensure(range(0, 40, 0, 7), 50, 0, 30)
    expect(reads).toHaveLength(1)
    // More rows arrived: the rest of the tile is read, keeping the rows it has until the new ones land.
    for (let index = 0; index < 12; index++) {
      const before = reads.length, rows = 60 + index
      data.ensure(range(0, 40, 0, 7), rows, 0, 30)
      expect(data.peek(tileKey(0, 0))?.count).toBe(before === 1 ? 50 : Math.min(69, rows - 1))
      if (reads.length > before) reads.at(-1)!.resolve(rows - reads.at(-1)!.first)
      await settle()
    }
    expect(reads.map(read => [read.first, read.count])).toEqual([[0, 128], [50, 78], ...Array.from({ length: 9 }, (_, index) => [60 + index, 68 - index])])
    changed.mockClear()
    advance(100)
    expect(changed).toHaveBeenCalled()
    advance(1000)
    data.ensure(range(0, 40, 0, 7), 80, 0, 30)
    expect(reads.map(read => read.first)).toHaveLength(12)
    expect(reads[11].first).toBe(69)
  })
  it('reads on at once from where a tile\'s rows end when the worker could not hold them all, never from its start again', async () => {
    // Large XML or JSON values: the worker's 64 MiB cache holds only a few rows' pages at a time and answers with those.
    const { data, reads, cache, settle } = fixture(8)
    const key = tileKey(0, 0)
    for (let part = 0; part < 26; part++) {
      data.ensure(range(0, 127, 0, 7), 128, 0, 30)
      expect(reads).toHaveLength(part + 1)
      reads[part].resolve(Math.min(5, 128 - reads[part].first))
      await settle()
    }
    data.ensure(range(0, 127, 0, 7), 128, 0, 30)
    expect(reads.map(read => read.first)).toEqual(Array.from({ length: 26 }, (_, index) => index * 5))
    const joined = data.peek(key)!
    expect([joined.first, joined.count, joined.text.length, joined.flags.length]).toEqual([0, 128, 128 * 8, 128 * 8])
    expect([joined.text[0], joined.text[5 * 8], joined.text[127 * 8 + 7]]).toEqual(['0', '5', '127'])
    expect(joined.flags.every(flag => flag === 1)).toBe(true)
    expect(data.peek(key)).toBe(joined)
    // A part that left the cache ends the tile's rows there; with the tile's first part gone, it is read from its start.
    cache.delete('60:68:0:8:512:false')
    expect(data.peek(key)!.count).toBe(60)
    cache.delete('5:123:0:8:512:false')
    expect(data.peek(key)!.count).toBe(5)
    expect(data['joined'].size).toBe(0)
    cache.delete('0:128:0:8:512:false')
    expect(data.peek(key)).toBeUndefined()
    data.ensure(range(0, 127, 0, 7), 128, 0, 30)
    expect(reads.at(-1)).toMatchObject({ first: 0, count: 128 })
    reads.at(-1)!.resolve()
    await settle()
    expect(data.peek(key)).toBe(cache.get('0:128:0:8:512:false'))
  })
  it('keeps the joins of multi-part tiles only while frames want them, so evicted parts are not held outside the cache', async () => {
    const { data, reads, cache, settle, advance } = fixture(8)
    const joined = (data as unknown as { joined: Map<number, { readonly windows: readonly RowWindow[]; readonly window: RowWindow }> }).joined
    const tiles = 6
    for (let tile = 0; tile < tiles; tile++) {
      const first = tile * 128, view = range(first, first + 40, 0, 7)
      if (tile % 2 === 0) {
        // The worker could not hold the tile's pages together: it answers with 60 rows, and the rest is read at once.
        data.ensure(view, 100_000, 0, 30)
        reads.at(-1)!.resolve(60)
        await settle()
      } else {
        // The tile's rows were still arriving: 60 at first, the rest read on once they are there.
        data.ensure(view, first + 60, 0, 30)
        reads.at(-1)!.resolve(60)
        await settle()
        advance(1000)
      }
      data.ensure(view, 100_000, 0, 30)
      expect(reads.at(-1)).toMatchObject({ first: first + 60, count: 68 })
      reads.at(-1)!.resolve()
      await settle()
      data.ensure(view, 100_000, 0, 30)
      const window = data.peek(tileKey(tile, 0))!
      expect([window.first, window.count, window.text[0], window.text[127 * 8]]).toEqual([first, 128, String(first), String(first + 127)])
      expect(joined.has(tileKey(tile, 0))).toBe(true)
      // Only the joins of the tiles this frame wants (its own, a view above and below) are held.
      expect([...joined.keys()].every(key => tileRowOf(key) >= tile - 1 && tileRowOf(key) <= tile + 1)).toBe(true)
    }
    // Browsing on, far from them, holds none; the cache evicting their parts then leaves nothing of theirs held.
    data.ensure(range(50_000, 50_040, 0, 7), 100_000, 0, 30)
    expect(joined.size).toBe(0)
    // A tile wanted again whose parts the cache still has is joined again.
    data.ensure(range(0, 40, 0, 7), 100_000, 0, 30)
    const again = data.peek(tileKey(0, 0))!
    expect([again.count, again.text[127 * 8]]).toEqual([128, '127'])
    expect(joined.size).toBe(1)
    data.ensure(range(50_000, 50_040, 0, 7), 100_000, 0, 30)
    expect(joined.size).toBe(0)
    // A tile whose parts the cache evicted is read from its start again.
    for (const key of [...cache.keys()]) if (key.startsWith('0:') || key.startsWith('60:')) cache.delete(key)
    const before = reads.length
    data.ensure(range(0, 40, 0, 7), 100_000, 0, 30)
    expect(data.peek(tileKey(0, 0))).toBeUndefined()
    expect(reads.slice(before).map(read => [read.first, read.count])).toContainEqual([0, 128])
  })
  it('marks a tile whose read failed until Retry, and reads a tile once more after the worker restarts', async () => {
    const { data, reads, settle } = fixture(8)
    data.ensure(range(0, 40, 0, 7), 100, 0, 30)
    reads[0].reject(new ResultError('RESULT_DECODER_FAILED', 'The results worker stopped. Try again.'))
    await settle()
    expect(data.error).toBeUndefined()
    data.ensure(range(0, 40, 0, 7), 100, 0, 30)
    expect(reads).toHaveLength(2)
    reads[1].reject(new ResultError('RESULT_DECODER_FAILED', 'The results worker stopped. Try again.'))
    await settle()
    expect(data.error).toBe('The results worker stopped. Try again.')
    expect(data.failed(tileKey(0, 0))).toBe(true)
    data.ensure(range(0, 40, 0, 7), 100, 0, 30)
    expect(reads).toHaveLength(2)
    data.retry()
    expect(data.error).toBeUndefined()
    data.ensure(range(0, 40, 0, 7), 100, 0, 30)
    expect(reads).toHaveLength(3)
  })
  it('after 2 idle frames reads the tiles a view above and below, and prefetches pages 2 views either way once', async () => {
    const { data, reads, settle, handle } = fixture(8)
    data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    for (const read of reads) read.resolve()
    await settle()
    const visible = reads.length
    expect(data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)).toBe(true)
    expect(data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)).toBe(false)
    expect(reads.slice(visible).map(read => read.first)).toEqual([896, 1152])
    for (const read of reads) read.resolve()
    await settle()
    data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    expect(handle.prefetch).toHaveBeenCalledWith(798, 580, expect.any(AbortSignal), reads[0].o.grid)
    data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    expect(handle.prefetch).toHaveBeenCalledOnce()
  })
  it('reads a tile that keeps answering no rows again after doubling waits, then marks it failed so the grid offers Retry', async () => {
    const { data, reads, settle, advance, changed } = fixture(8)
    // A windowed result's tile answers empty every time (rate limited, or its table shorter than BigQuery said), cached as such.
    // The grid draws only when told to (a complete result sends no more events), so each retry rides on the data's own wake.
    const frame = () => data.ensure(range(0, 40, 0, 7), 10_000, 0, 30)
    const own = () => reads.filter(read => read.first < 128).length
    // Each answer draws again, as the grid does when told the data changed.
    const answer = async () => {
      for (const read of reads) if (!read.aborted()) read.resolve(0)
      await settle()
      frame()
    }
    frame()
    await answer()
    expect(own()).toBe(1)
    // Scrolled away and back: the frames stopped wanting it, so it is read again at once.
    data.ensure(range(5_000, 5_040, 0, 7), 10_000, 0, 30)
    await answer()
    expect(own()).toBe(2)
    await answer()
    let steps = 0
    for (; steps < 80 && !data.error; steps++) {
      changed.mockClear()
      advance(250)
      if (changed.mock.calls.length > 0) { frame(); await answer() }
    }
    expect(own()).toBe(gridLimits.stallRetries + 2)
    // Each wait doubles from 250 ms: 250 + 500 + ... is about 8 s before it is marked failed, not 5 waits of 250 ms.
    const waits = Array.from({ length: gridLimits.stallRetries }, (_, index) => gridLimits.busyRetryMs * 2 ** index).reduce((sum, ms) => sum + ms, 0)
    expect(steps * 250).toBeGreaterThanOrEqual(waits - gridLimits.busyRetryMs * 2)
    expect(data.error).toBe(stalledText)
    // Retry reads it again at once.
    data.retry()
    frame()
    expect(own()).toBe(gridLimits.stallRetries + 3)
  })

  it('reads a stalled tile again at once when more rows arrive, and never lets its long wait hold back another tile', async () => {
    const { data, reads, settle, advance, changed } = fixture(8)
    data.ensure(range(0, 40, 0, 7), 50, 0, 30)
    reads[0].resolve(50)
    await settle()
    // Rows arrive past it, and its read on brings none: stalled, waiting 250 ms.
    data.ensure(range(0, 40, 0, 7), 60, 0, 30)
    reads[1].resolve(0)
    await settle()
    data.ensure(range(0, 40, 0, 7), 60, 0, 30)
    expect(reads).toHaveLength(2)
    // More rows: read on at once.
    data.ensure(range(0, 40, 0, 7), 70, 0, 30)
    expect(reads).toHaveLength(3)
    // Stalled for long (a wait of seconds), then a fast drag elsewhere: the reads there start 50 ms after it settles.
    for (let tries = 0; tries < 4; tries++) {
      reads.at(-1)!.resolve(0)
      await settle()
      advance(10_000)
      data.ensure(range(0, 40, 0, 7), 70, 0, 30)
    }
    reads.at(-1)!.resolve(0)
    await settle()
    data.ensure(range(0, 40, 0, 7), 70, 0, 30)
    const before = reads.length
    for (const first of [20_000, 40_000, 60_000]) data.ensure(range(first, first + 40, 0, 7), 1_000_000, 20_000, 30)
    changed.mockClear()
    advance(100)
    expect(changed).toHaveBeenCalled()
    data.ensure(range(60_000, 60_040, 0, 7), 1_000_000, 0, 30)
    expect(reads.length).toBeGreaterThan(before)
  })

  it('reads as its own viewer, so two grids on one windowed result each get their own read-ahead', () => {
    const a = fixture(8), b = fixture(8)
    a.data.ensure(range(0, 40, 0, 7), 10_000, 0, 30)
    b.data.ensure(range(0, 40, 0, 7), 10_000, 0, 30)
    const viewer = (read: { o: { viewer?: number } }) => read.o.viewer
    expect(viewer(a.reads[0])).toBe(a.data.viewer)
    expect(viewer(b.reads[0])).toBe(b.data.viewer)
    expect(a.data.viewer).not.toBe(b.data.viewer)
    for (const id of [a.data.viewer, b.data.viewer]) expect(id >= 1 && id <= 0x7ffffffe).toBe(true)
  })

  it('suspends multipart tiles, outstanding reads and retry wakes, then resumes from the shared cache', async () => {
    const { data, reads, settle, changed, timers, advance } = fixture(8)
    const frame = () => data.ensure(range(0, 200, 0, 7), 256, 0, 30)
    frame()
    reads[0].resolve(60)
    reads[1].reject(new ResultError('TOO_MANY_REQUESTS', 'busy'))
    await settle()
    frame()
    reads[2].resolve()
    await settle()
    expect(data.peek(tileKey(0, 0))?.count).toBe(128)
    expect([data['joined'].size, data.reading, timers.pending.size]).toEqual([1, 1, 1])
    changed.mockClear()
    data.suspend()
    expect([data['joined'].size, data.reading, timers.pending.size]).toEqual([0, 0, 0])
    expect(reads[3].aborted()).toBe(true)
    advance(5000)
    await settle()
    expect(changed).not.toHaveBeenCalled()
    frame()
    expect(data.peek(tileKey(0, 0))?.count).toBe(128)
    expect(reads.slice(4).map(item => item.first)).toEqual([128])
  })

  it('ignores success and failure callbacks from a previous frame after suspend and immediate resume', async () => {
    const { data, reads, settle, changed } = fixture(8)
    const frame = () => data.ensure(range(0, 200, 0, 7), 256, 0, 30)
    frame()
    reads[0].resolve(0)
    reads[1].reject(new ResultError('REMOTE_EXPIRED', 'Expired'))
    data.suspend()
    frame()
    await settle()
    expect(changed).not.toHaveBeenCalled()
    expect(data.error).toBeUndefined()
    expect(data.reading).toBe(2)
    expect(data['stalls'].size).toBe(0)
  })

  it('resumes after a residence change without carrying over a failed tile from the old revision', async () => {
    const { data, reads, settle, handle } = fixture(8)
    const frame = () => data.ensure(range(0, 60, 0, 7), 128, 0, 30)
    frame()
    reads[0].reject(new ResultError('REMOTE_EXPIRED', 'Expired'))
    await settle()
    data.suspend()
    frame()
    expect(data.expired).toBe(true)
    expect(reads).toHaveLength(1)
    data.suspend()
    handle.getSnapshot().revision++
    frame()
    expect(data.expired).toBe(false)
    expect(reads).toHaveLength(2)
  })

  it('starts a fresh refill allowance after a complete frame and skips evicted read-ahead', async () => {
    const { data, reads, settle, cache } = fixture(8)
    const frame = () => data.ensure(range(0, 127, 0, 7), 256, 0, 128)
    for (let i = 0; i < 5; i++) {
      cache.clear()
      frame()
      expect(data.error).toBeUndefined()
      expect(reads).toHaveLength(i + 1)
      reads[i].resolve()
      await settle()
      data.ensure(range(0, 127, 0, 7), 128, 0, 128)
      data.ensure(range(0, 127, 0, 7), 128, 0, 128)
    }
    frame()
    expect(reads).toHaveLength(6)
    expect(reads[5].first).toBe(128)
    reads[5].resolve()
    await settle()
    cache.delete('128:128:0:8:512:false')
    frame()
    frame()
    expect(reads).toHaveLength(6)
  })

  it('does not reset pressure on a single frame between alternating evictions', async () => {
    const { data, reads, settle, cache } = fixture(8)
    const frame = () => data.ensure(range(0, 127, 0, 7), 128, 0, 128)
    for (let i = 0; i < 3; i++) {
      frame()
      reads[i].resolve()
      await settle()
      expect(frame()).toBe(true)
      cache.clear()
    }
    frame()
    expect(reads).toHaveLength(3)
    expect(data.error).toContain('cache')
  })

  it('drops refill errors on scroll, suspension and source changes', async () => {
    const { data, reads, settle, cache, handle } = fixture(8)
    const pressure = async () => {
      for (let i = 0; i < 3; i++) {
        cache.clear()
        data.ensure(range(0, 127, 0, 7), 256, 0, 128)
        reads.at(-1)!.resolve()
        await settle()
      }
      cache.clear()
      data.ensure(range(0, 127, 0, 7), 256, 0, 128)
      expect(data.error).toContain('cache')
    }
    await pressure()
    data.ensure(range(128, 255, 0, 7), 256, 128, 128)
    expect(data.error).toBeUndefined()
    data.suspend()
    await pressure()
    data.suspend()
    expect(data.error).toBeUndefined()
    await pressure()
    handle.getSnapshot().revision++
    data.ensure(range(0, 127, 0, 7), 256, 0, 128)
    expect(data.error).toBeUndefined()
  })

  it('keeps a pending read-ahead during small scrolls until the viewport reaches the next band', async () => {
    const { data, reads, settle, handle } = fixture(8)
    const frame = (offset: number) => data.ensure(range(1030 + offset, 1145 + offset, 0, 7), 10_000, 1, 30)
    frame(0)
    reads[0].resolve()
    await settle()
    frame(0)
    frame(0)
    for (const read of reads.slice(1)) read.resolve()
    await settle()
    const signal = handle.prefetch.mock.calls[0][2]
    for (let offset = 1; offset <= 5; offset++) { frame(offset); frame(offset) }
    expect(handle.prefetch).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(false)
    frame(117)
    for (const read of reads) read.resolve()
    await settle()
    frame(117)
    frame(117)
    expect(handle.prefetch).toHaveBeenCalledTimes(2)
    expect(signal.aborted).toBe(true)
  })

  it('withdraws obsolete speculation on a jump even when the next frame is still missing rows', async () => {
    const { data, reads, settle, handle } = fixture(8)
    const frame = () => data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    frame()
    reads[0].resolve()
    await settle()
    frame()
    frame()
    const signal = handle.prefetch.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    data.ensure(range(5000, 5010), 10_000, 3970, 30)
    expect(signal.aborted).toBe(true)
  })

  it('retires speculative reads on hide and dispose, rearming after two idle frames at the same position', async () => {
    const { data, reads, settle, handle } = fixture(8)
    const frame = () => data.ensure(range(1030, 1145, 0, 7), 10_000, 0, 30)
    frame()
    reads[0].resolve()
    await settle()
    frame()
    frame()
    expect(reads).toHaveLength(3)
    const first = handle.prefetch.mock.calls[0][2]
    data.suspend()
    expect(first.aborted).toBe(true)
    expect(reads.slice(1).map(read => read.aborted())).toEqual([true, true])
    frame()
    expect(handle.prefetch).toHaveBeenCalledOnce()
    frame()
    const second = handle.prefetch.mock.calls[1][2]
    expect(second.aborted).toBe(false)
    data.dispose()
    expect(second.aborted).toBe(true)
  })

  it('aborts its reads and timers when disposed', () => {
    const { data, reads, timers } = fixture()
    data.ensure(range(0, 10), 10_000, 0, 30)
    data.ensure(range(50_000, 50_040), 1_000_000, 50_000, 30)
    data.dispose()
    expect(reads[0].aborted()).toBe(true)
    expect(timers.pending.size).toBe(0)
    expect(data.ensure(range(0, 10), 10_000, 0, 30)).toBe(false)
  })
})

describe('grid data stalls', () => {
  it('starts a tile\'s stall backoff again after a read that brought rows, rather than carrying the old count on', async () => {
    const cache = new Map<string, RowWindow>(), reads: { first: number; count: number; resolve: (rows: number) => void }[] = []
    const keyOf = (first: number, count: number, o: WindowShape) => `${first}:${count}:${o.colStart}:${o.colEnd}:${o.maxCellChars}:${o.display}`
    const handle = {
      getWindow: (first: number, count: number, o: WindowOptions = {}) => new Promise<RowWindow>(resolve => {
        reads.push({ first, count, resolve: rows => {
          const width = (o.colEnd ?? 8) - (o.colStart ?? 0)
          const window = { first, count: rows, colStart: o.colStart ?? 0, colEnd: o.colEnd ?? 8, text: Array.from({ length: rows * width }, () => 'x'), flags: new Uint8Array(rows * width) }
          cache.set(keyOf(first, count, o), window); resolve(window)
        } })
      }),
      peekWindow: (first: number, count: number, o: WindowShape = {}) => cache.get(keyOf(first, count, o)),
      prefetch: vi.fn()
    }
    const timers = manualTimers()
    let now = 0
    const data = new GridData({ handle, columns: 8, changed: () => {}, timers: timers.timers, now: () => now })
    const settle = () => new Promise(resolve => setImmediate(resolve))
    const advance = (ms: number) => { now += ms; timers.advance(ms) }
    const frame = () => data.ensure({ firstRow: 0, lastRow: 40, firstColumn: 0, lastColumn: 7 }, 60, 0, 30)
    data.ensure({ firstRow: 0, lastRow: 40, firstColumn: 0, lastColumn: 7 }, 50, 0, 30)
    reads[0].resolve(50); await settle()
    // Rows 50-59 arrive; the read on from 50 brings none: stalled once (250 ms).
    frame(); expect(reads).toHaveLength(2)
    reads[1].resolve(0); await settle()
    advance(1_000); frame(); expect(reads).toHaveLength(3)
    // The read after the wait brings rows (50-54): the tile is no longer stalled.
    reads[2].resolve(5); await settle()
    advance(1_000); frame(); expect(reads).toHaveLength(4)
    // It stalls once more: a first stall again, read after the base wait (250 ms), not a second one's 500 ms.
    reads[3].resolve(0); await settle()
    advance(300); frame()
    expect(reads).toHaveLength(5)
  })
})
