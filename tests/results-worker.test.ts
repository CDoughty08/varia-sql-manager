import { describe, expect, it } from 'vitest'
import { ResultsWorkerCore, type WorkerLimits } from '../src/renderer/src/results/worker-core'
import type { WorkerResponse } from '../src/renderer/src/results/worker-protocol'
import type { WireKind } from '../src/shared/contracts'
import type { PortRequest } from '../src/shared/ipc/port-messages'
import { columnViewBytes, encodePage, type PageCell } from '../src/shared/ipc/wire/pages'

const wires: WireKind[] = ['text', 'text', 'binary']
const key = { generation: 1, resultId: 5 }
/** Row r: its number, a NULL every 4th row, and two bytes. */
const cells = (row: number): PageCell[] => [String(row), row % 4 === 3 ? null : 'name ' + row, new Uint8Array([row & 0xff, 0xab])]
const page = (firstRow: number, rows: number, resultId = 5): ArrayBuffer => {
  const bytes = encodePage({ resultId, firstRow, columns: wires.map(wire => ({ wire })), rows: Array.from({ length: rows }, (_, index) => cells(firstRow + index)) })
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function fixture(limits: Partial<WorkerLimits> = {}) {
  const posted: WorkerResponse[] = []
  const sent: PortRequest[] = []
  const core = new ResultsWorkerCore({ post: message => { posted.push(message) }, limits })
  core.attach({ postMessage: message => { sent.push(message as PortRequest) } })
  core.receive({ t: 'backend', generation: 1, status: 'ready' })
  let id = 1
  const window = (first: number, count: number, patch: Record<string, unknown> = {}) => {
    const request = { type: 'window' as const, id: id++, key, wires, first, count, colStart: 0, colEnd: 3, maxCellChars: 1024, textBudget: 1_000_000, ...patch }
    core.handle(request)
    return request.id
  }
  const reads = () => sent.filter((request): request is Extract<PortRequest, { t: 'read' }> => request.t === 'read')
  /** Answers a read with 64-row pages covering it, up to `available` rows, then ends it. */
  const serve = (rid: number, available = Number.POSITIVE_INFINITY) => {
    const read = reads().find(item => item.rid === rid)!
    let row = Math.floor(read.firstRow / 64) * 64, seq = 0
    const end = Math.min(read.firstRow + read.maxRows, available)
    for (; row < end; row += 64) core.receive({ t: 'page', rid, seq: ++seq, body: page(row, Math.min(64, available - row)) })
    core.receive({ t: 'end', rid, ok: true, result: { nextRow: Math.min(row, available), rowsAvailable: available, complete: row >= available, pages: seq, rows: Math.min(row, available) - read.firstRow } })
  }
  const answer = (requestId: number) => posted.find(message => 'id' in message && message.id === requestId)
  return { core, posted, sent, window, reads, serve, answer }
}

describe('results worker core', () => {
  it('preserves a detail request sent before the first matching backend announcement', () => {
    const posted: WorkerResponse[] = []
    const core = new ResultsWorkerCore({ post: response => { posted.push(response) } })
    core.attach({ postMessage: () => {} })
    core.handle({ type: 'rowBytes', id: 1, key, firstRow: 0, count: 1 })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    core.receive({ t: 'end', rid: 1, ok: true, result: { firstRow: 0, bytes: [5], rowsAvailable: 1, estimated: [] } })
    expect(posted.at(-1)).toMatchObject({ type: 'rowBytes', id: 1, bytes: [5] })
  })

  it('ends row size, profile and selection requests on generation turnover and ignores late replies', () => {
    const { core, posted, sent, answer } = fixture()
    core.handle({ type: 'rowBytes', id: 1, key, firstRow: 0, count: 1 })
    core.handle({ type: 'profile', id: 2, key, columns: [0] })
    core.handle({ type: 'selectionStats', id: 3, key, columns: [{ dataType: 'int' }], rowsAvailable: 1, parts: [{ rows: [[0, 0]], columns: [[0, 0]] }] })
    expect(sent.map(message => message.t)).toEqual(['rowBytes', 'profile', 'selectionStats'])
    core.receive({ t: 'backend', generation: 1, status: 'restarting' })
    expect(answer(1)).toBeUndefined()
    core.receive({ t: 'backend', generation: 2, status: 'starting' })
    for (const id of [1, 2, 3]) expect(answer(id)).toMatchObject({ type: 'error', code: 'RESULT_UNAVAILABLE' })
    const count = posted.length
    core.receive({ t: 'progress', rid: 2, phase: 'profile' })
    for (const rid of [1, 2, 3]) core.receive({ t: 'end', rid, ok: false, code: 'TIMEOUT', message: 'Too late' })
    expect(posted).toHaveLength(count)
    core.handle({ type: 'rowBytes', id: 4, key: { ...key, generation: 2 }, firstRow: 0, count: 1 })
    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    core.receive({ t: 'end', rid: 4, ok: true, result: { firstRow: 0, bytes: [4], rowsAvailable: 1, estimated: [] } })
    expect(answer(4)).toMatchObject({ type: 'rowBytes', bytes: [4] })
  })

  it('reads the missing rows once, grants credit after caching each page, and answers with display text and flags', () => {
    const { window, reads, serve, answer, sent, core } = fixture()
    const id = window(0, 100)
    expect(reads()).toEqual([{ t: 'read', rid: 1, generation: 1, resultId: 5, firstRow: 0, maxRows: 100, credit: 4 * 1024 * 1024 }])
    serve(1)
    expect(sent.filter(request => request.t === 'credit').map(request => request.t === 'credit' && request.rid)).toEqual([1, 1])
    const result = answer(id)
    if (result?.type !== 'window') throw new Error('No window: ' + JSON.stringify(result))
    expect([result.first, result.count, result.colStart, result.colEnd, result.text.length]).toEqual([0, 100, 0, 3, 300])
    expect(result.text.slice(0, 12)).toEqual(['0', 'name 0', '0x00AB', '1', 'name 1', '0x01AB', '2', 'name 2', '0x02AB', '3', '', '0x03AB'])
    expect([...result.flags.slice(9, 12)]).toEqual([0, 1, 0])
    expect(core.cachedPages).toBe(2)
    // Cached rows are answered without another read.
    const again = window(10, 20, { colStart: 1, colEnd: 2 })
    expect(reads()).toHaveLength(1)
    const narrow = answer(again)
    expect(narrow?.type === 'window' && narrow.text).toEqual(Array.from({ length: 20 }, (_, index) => (10 + index) % 4 === 3 ? '' : 'name ' + (10 + index)))
  })

  it('caps cells and the window text budget, and marks what they cut', () => {
    const { window, serve, answer } = fixture()
    const id = window(0, 2, { maxCellChars: 3, textBudget: 7 })
    serve(1)
    const result = answer(id)
    if (result?.type !== 'window') throw new Error('No window')
    // Row 0: '0', 'nam' (the cell cap), '0x' (no whole byte fits in 3 characters); row 1: '1', then the budget is spent.
    expect(result.text).toEqual(['0', 'nam', '0x', '1', '', ''])
    expect([...result.flags]).toEqual([0, 16, 16, 0, 8, 8])
  })

  it('gives the same text and flags whether cells are decoded in runs or one by one', () => {
    const mixed: WireKind[] = ['text', 'text', 'text', 'binary']
    const rows: PageCell[][] = [0, 1, 2].map(row => ['r' + row, 'é' + row, row === 1 ? 'x'.repeat(5000) : 'long ' + row, new Uint8Array([row, 0xab])])
    const posted: WorkerResponse[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    core.attach({ postMessage: () => {} })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    const window = (id: number, maxCellChars: number, textBudget: number) => {
      core.handle({ type: 'window', id, key, wires: mixed, first: 0, count: 3, colStart: 0, colEnd: 4, maxCellChars, textBudget })
      const answer = posted.find(message => 'id' in message && message.id === id)
      if (answer?.type !== 'window') throw new Error('No window: ' + JSON.stringify(answer))
      return { text: answer.text, flags: [...answer.flags] }
    }
    // The first window reads the page; the others are answered from the cache.
    core.handle({ type: 'window', id: 1, key, wires: mixed, first: 0, count: 3, colStart: 0, colEnd: 4, maxCellChars: 8, textBudget: 1_000_000 })
    const bytes = encodePage({ resultId: 5, firstRow: 0, columns: mixed.map(wire => ({ wire })), rows })
    core.receive({ t: 'page', rid: 1, seq: 1, body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer })
    core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 3, rowsAvailable: 3, complete: true, pages: 1, rows: 3 } })
    // A small cell cap: the short ASCII column is one run; the long column is decoded cell by cell, only up to the cap.
    expect(window(2, 8, 1_000_000)).toEqual({
      text: ['r0', 'é0', 'long 0', '0x00AB', 'r1', 'é1', 'xxxxxxxx', '0x01AB', 'r2', 'é2', 'long 2', '0x02AB'],
      flags: [0, 0, 0, 0, 0, 0, 16, 0, 0, 0, 0, 0]
    })
    // A cap the long cell fits: that column is a run too.
    expect(window(3, 10_000, 1_000_000).text[6]).toBe('x'.repeat(5000))
    // The window's text budget runs out in row order, as before.
    expect(window(4, 10_000, 12)).toEqual({
      text: ['r0', 'é0', 'long 0', '0x', '', '', '', '', '', '', '', ''],
      flags: [0, 0, 0, 8, 8, 8, 8, 8, 8, 8, 8, 8]
    })
  })

  it.each(['window', 'prefetch'])('cancels a shared speculative read only when its final %s consumer leaves', last => {
    const { core, window, reads, sent, serve, answer } = fixture()
    core.handle({ type: 'prefetch', id: 90, key, wires, first: 0, count: 128 })
    const id = window(64, 64)
    expect(reads()).toHaveLength(1)
    core.handle({ type: 'cancel', id: last === 'window' ? 90 : id })
    expect(sent.some(request => request.t === 'cancel')).toBe(false)
    core.handle({ type: 'cancel', id: last === 'window' ? id : 90 })
    expect(sent.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 1 }])
    serve(1)
    expect(core.cachedPages).toBe(0)
    expect(answer(90)).toBeUndefined()
    expect(answer(id)).toBeUndefined()
  })

  it('prefetch completion retires the request without pinning speculative pages', () => {
    const { core, answer, serve } = fixture({ cachePages: 1 })
    core.handle({ type: 'prefetch', id: 90, key, wires, first: 0, count: 192 })
    core.receive({ t: 'page', rid: 1, seq: 1, body: page(0, 64) })
    core.receive({ t: 'page', rid: 1, seq: 2, body: page(64, 64) })
    expect(core.cachedPages).toBe(1)
    expect(answer(90)).toBeUndefined()
    serve(1)
    expect(answer(90)).toEqual({ type: 'prefetched', id: 90 })
    expect(core.cachedPages).toBe(1)
  })

  it('shares reads between windows and cancels a read only when nobody waits for it', () => {
    const { window, reads, sent, core, serve, answer } = fixture()
    const first = window(0, 64)
    const second = window(0, 64)
    expect(reads()).toHaveLength(1)
    core.handle({ type: 'cancel', id: first })
    expect(sent.some(request => request.t === 'cancel')).toBe(false)
    core.handle({ type: 'cancel', id: second })
    expect(sent.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 1 }])
    // Pages of a cancelled read are neither cached nor credited.
    serve(1)
    expect(core.cachedPages).toBe(0)
    expect(sent.some(request => request.t === 'credit')).toBe(false)
    expect(answer(first)).toBeUndefined()
    expect(answer(second)).toBeUndefined()
  })

  it('shrinks a window to the rows the backend has sealed so far', () => {
    const { window, serve, answer } = fixture()
    const id = window(0, 200)
    serve(1, 70)
    const result = answer(id)
    expect(result?.type === 'window' && [result.count, result.text.length]).toEqual([70, 210])
  })

  it('bounds the cache but keeps the pages a pending window covers', () => {
    const { window, serve, core, reads, answer } = fixture({ cachePages: 2 })
    window(0, 64)
    serve(1)
    window(64, 64)
    serve(2)
    window(128, 64)
    serve(3)
    expect(core.cachedPages).toBe(2)
    // The oldest page went first: rows 0–63 must be read again.
    const id = window(0, 192)
    expect(reads().at(-1)).toMatchObject({ firstRow: 0, maxRows: 64 })
    serve(4)
    expect(answer(id)?.type === 'window' && (answer(id) as { count: number }).count).toBe(192)
    // Read all three pages before trimming. The two most recently used ones still answer immediately.
    expect(core.cachedPages).toBe(2)
    expect(answer(window(64, 128))).toMatchObject({ type: 'window', count: 128 })
    expect(reads()).toHaveLength(4)
  })

  it.each(['cancel', 'short', 'error', 'invalid', 'port', 'generation'])('trims pages beyond a gap when the window ends (%s)', end => {
    const cacheBytes = 2 * (page(192, 64).byteLength + wires.length * columnViewBytes)
    const { window, serve, core, reads, answer } = fixture({ cacheBytes })
    const first = window(0, 64)
    const all = window(0, 256)
    // The second window shares the first read. Its own pages arrive without the leading row, so it cannot answer early.
    expect(reads().map(read => [read.firstRow, read.maxRows])).toEqual([[0, 64], [64, 192]])
    serve(2)
    expect(answer(all)).toBeUndefined()
    expect(core.cachedBytes).toBeGreaterThan(cacheBytes)
    switch (end) {
      case 'cancel': core.handle({ type: 'cancel', id: all }); break
      case 'short': serve(1, 0); break
      case 'error': core.receive({ t: 'end', rid: 1, ok: false, code: 'TIMEOUT', message: 'Read timed out.' }); break
      case 'invalid': core.receive({ t: 'page', rid: 1, seq: 1, body: new ArrayBuffer(1) }); break
      case 'port': core.attach({ postMessage: () => {} }); break
      case 'generation': core.receive({ t: 'backend', generation: 2, status: 'starting' }); break
    }
    expect(core.cachedBytes).toBeLessThanOrEqual(cacheBytes)
    if (end === 'generation') expect(core.cachedPages).toBe(0)
    if (end === 'cancel') {
      serve(1)
      expect(answer(first)).toMatchObject({ type: 'window', count: 64 })
      expect(answer(all)).toBeUndefined()
    } else if (end === 'short') expect(answer(all)).toMatchObject({ type: 'window', count: 0 })
    else expect(answer(all)).toMatchObject({ type: 'error' })
  })

  it('keeps a shared window pinned through another waiter finishing and trims after the last answer', () => {
    const { window, core, serve, answer } = fixture({ cachePages: 1 })
    const first = window(0, 128)
    const second = window(0, 192)
    serve(1)
    expect(answer(first)).toMatchObject({ type: 'window', count: 128 })
    expect(core.cachedPages).toBe(2)
    expect(answer(window(0, 128))).toMatchObject({ type: 'window', count: 128 })
    serve(2)
    expect(answer(second)).toMatchObject({ type: 'window', count: 192 })
    expect(core.cachedPages).toBe(1)
  })

  it.each(['new', 'duplicate'])('rereads just the evicted prefix of a shared stream after cancellation (%s first page)', kind => {
    const { window, core, serve, reads, sent, answer } = fixture({ cachePages: 1 })
    // Two reads starting in the same page can both bring it, even though their requested rows are disjoint.
    if (kind === 'duplicate') window(0, 1)
    const wide = window(1, 191)
    const tail = window(128, 64)
    const rid = reads().at(-1)!.rid
    if (kind === 'duplicate') serve(1)
    core.receive({ t: 'page', rid, seq: 1, body: page(0, 64) })
    core.receive({ t: 'page', rid, seq: 2, body: page(64, 64) })
    expect(core.cachedPages).toBe(2)
    core.handle({ type: 'cancel', id: wide })
    expect(core.cachedPages).toBe(1)
    expect(sent.some(request => request.t === 'cancel')).toBe(false)

    // Rows 1–63 have already passed. Rows 64–127 remain cached and 128–191 are still on their way.
    const again = window(1, 191)
    expect(reads().slice(rid)).toMatchObject([{ firstRow: 1, maxRows: 63 }])
    serve(rid + 1)
    expect(answer(again)).toBeUndefined()
    core.receive({ t: 'page', rid, seq: 3, body: page(128, 64) })
    core.receive({ t: 'end', rid, ok: true, result: { nextRow: 192, rowsAvailable: 192, complete: true, pages: 3, rows: 191 } })
    expect(answer(wide)).toBeUndefined()
    expect(answer(tail)).toMatchObject({ type: 'window', count: 64 })
    expect(answer(again)).toMatchObject({ type: 'window', count: 191 })
    expect(sent.filter(request => request.t === 'credit' && request.rid === rid)).toHaveLength(3)
    expect(core.cachedPages).toBe(1)
  })

  it('rejects a page for a different result even when its rows match a cached page', () => {
    const { window, core, serve, sent, answer } = fixture()
    window(0, 1)
    const other = window(1, 1)
    serve(1)
    core.receive({ t: 'page', rid: 2, seq: 1, body: page(0, 64, 6) })
    expect(answer(other)).toMatchObject({ type: 'error', code: 'PAGE_INVALID' })
    expect(sent.filter(request => request.t === 'credit' && request.rid === 2)).toHaveLength(0)
    expect(core.cachedPages).toBe(1)
  })

  it('answers a window whose pages outgrow the cache with the rows it has, instead of holding them all', () => {
    const pageBytes = page(64, 64).byteLength + wires.length * columnViewBytes
    const { window, serve, core, reads, sent, answer } = fixture({ cacheBytes: Math.floor(pageBytes * 2.5) })
    const id = window(0, 640)
    serve(reads()[0].rid)
    const result = answer(id)
    expect(result?.type === 'window' && result.count).toBe(192)
    expect(sent).toContainEqual({ t: 'cancel', rid: 1 })
    expect(core.cachedBytes).toBeLessThanOrEqual(Math.floor(pageBytes * 2.5))
    // The rest is read by the next window, as for rows not sealed yet.
    const next = window(192, 448)
    expect(reads().at(-1)).toMatchObject({ firstRow: 192 })
    expect(answer(next)).toBeUndefined()
  })

  it('charges each cached page its column views as well as its bytes, so wide pages are evicted sooner', () => {
    // 1,024 columns of one-row pages: about 12 KiB on the wire each, but 320 KiB of column views.
    const wide: WireKind[] = Array.from({ length: 1024 }, () => 'text')
    const widePage = (firstRow: number): ArrayBuffer => {
      const bytes = encodePage({ resultId: 5, firstRow, columns: wide.map(wire => ({ wire })), rows: [wide.map((_, column) => String(firstRow + column))] })
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    }
    const wireBytes = widePage(0).byteLength
    const charged = wireBytes + wide.length * columnViewBytes
    expect(charged).toBeGreaterThan(wireBytes * 10)
    // Room for ten pages by their wire bytes alone, but only two by what they hold.
    const posted: WorkerResponse[] = []
    const sent: PortRequest[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) }, limits: { cacheBytes: Math.floor(charged * 2.5) } })
    core.attach({ postMessage: message => { sent.push(message as PortRequest) } })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    for (let row = 0; row < 3; row++) {
      core.handle({ type: 'window', id: row + 1, key, wires: wide, first: row, count: 1, colStart: 0, colEnd: 4, maxCellChars: 1024, textBudget: 1_000_000 })
      const read = sent.filter((request): request is Extract<PortRequest, { t: 'read' }> => request.t === 'read').at(-1)!
      expect(read.firstRow).toBe(row)
      core.receive({ t: 'page', rid: read.rid, seq: 1, body: widePage(row) })
      core.receive({ t: 'end', rid: read.rid, ok: true, result: { nextRow: row + 1, rowsAvailable: 3, complete: row === 2, pages: 1, rows: 1 } })
      expect(posted.find(message => 'id' in message && message.id === row + 1)?.type).toBe('window')
    }
    expect(core.cachedPages).toBe(2)
    expect(core.cachedBytes).toBe(charged * 2)
    core.handle({ type: 'stats', id: 99 })
    expect(posted.at(-1)).toEqual({ type: 'stats', id: 99, bytes: charged * 2, pages: 2, wireBytes: wireBytes * 2, columns: wide.length * 2 })
    // What grid.x1.cache.viewBytesPerColumn measures in the real app: the charge beyond wire bytes, per cached column.
    expect((charged * 2 - wireBytes * 2) / (wide.length * 2)).toBe(columnViewBytes)
  })

  it('waits for rows a read in flight brings instead of reading them again, and decodes a repeated page once', () => {
    const { window, reads, core, sent, answer } = fixture()
    const first = window(0, 128)
    const second = window(64, 128)
    expect(reads().map(read => [read.firstRow, read.maxRows])).toEqual([[0, 128], [128, 64]])
    const body = page(0, 64)
    core.receive({ t: 'page', rid: 1, seq: 1, body })
    core.receive({ t: 'page', rid: 1, seq: 2, body: page(64, 64) })
    core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 128, rowsAvailable: 192, complete: false, pages: 2, rows: 128 } })
    // A page that arrives again (a boundary page of an adjacent read) is credited but not cached twice.
    core.receive({ t: 'page', rid: 2, seq: 1, body: page(64, 64) })
    core.receive({ t: 'page', rid: 2, seq: 2, body: page(128, 64) })
    core.receive({ t: 'end', rid: 2, ok: true, result: { nextRow: 192, rowsAvailable: 192, complete: true, pages: 2, rows: 128 } })
    expect(core.cachedPages).toBe(3)
    expect(sent.filter(request => request.t === 'credit')).toHaveLength(4)
    expect([answer(first), answer(second)].map(result => result?.type === 'window' && result.count)).toEqual([128, 128])
  })

  it('keeps a longer page from a row it holds a page from (a windowed block fetched again), replacing pages it overlaps', () => {
    const { window, reads, core, answer } = fixture()
    // The first page of a windowed result: rows 0-49 alone.
    const first = window(0, 50)
    core.receive({ t: 'page', rid: 1, seq: 1, body: page(0, 50) })
    core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 50, rowsAvailable: 10_000, complete: false, pages: 1, rows: 50 } })
    expect(answer(first)?.type === 'window' && (answer(first) as { count: number }).count).toBe(50)
    // Rows 60-109, after the block was evicted and fetched again: its page now starts at row 0 and holds 200 rows.
    const later = window(60, 50)
    const read = reads().at(-1)!
    expect(read.firstRow).toBe(60)
    core.receive({ t: 'page', rid: read.rid, seq: 1, body: page(0, 200) })
    core.receive({ t: 'end', rid: read.rid, ok: true, result: { nextRow: 200, rowsAvailable: 10_000, complete: false, pages: 1, rows: 140 } })
    const result = answer(later)
    expect(result?.type === 'window' && [result.first, result.count, result.text[0]]).toEqual([60, 50, '60'])
    // The longer page replaced the shorter one it overlaps: one page, and rows on either side of row 50 read without a gap.
    expect(core.cachedPages).toBe(1)
    // ...and its bytes are all the cache counts: the shorter page left the result's index too, so none is kept uncounted
    // by an eviction that never sees it.
    const alone = fixture()
    alone.window(0, 200)
    alone.core.receive({ t: 'page', rid: 1, seq: 1, body: page(0, 200) })
    alone.core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 200, rowsAvailable: 10_000, complete: false, pages: 1, rows: 200 } })
    expect(alone.core.cachedPages).toBe(1)
    expect(core.cachedBytes).toBe(alone.core.cachedBytes)
    const across = window(40, 20)
    expect(reads()).toHaveLength(2)
    expect(answer(across)?.type === 'window' && (answer(across) as { count: number }).count).toBe(20)
  })

  it('keeps rows of overlapping pages of a windowed result: a partial overlap, a pending window, a page held by a longer one', () => {
    const count = (message: ReturnType<ReturnType<typeof fixture>['answer']>) => message?.type === 'window' ? (message as { count: number }).count : message?.type
    const end = (core: ResultsWorkerCore, rid: number, nextRow: number) => core.receive({ t: 'end', rid, ok: true, result: { nextRow, rowsAvailable: 10_000, complete: false, pages: 1, rows: 1 } })
    // A partial overlap: [0,30) cached, then a block fetched again answers [20,40). Rows 0-19 stay readable.
    {
      const { window, reads, core, answer } = fixture()
      window(0, 30)
      core.receive({ t: 'page', rid: 1, seq: 1, body: page(0, 30) })
      end(core, 1, 30)
      const wider = window(0, 40)
      const read = reads().at(-1)!
      core.receive({ t: 'page', rid: read.rid, seq: 1, body: page(20, 20) })
      end(core, read.rid, 40)
      expect(count(answer(wider))).toBe(40)
      const again = window(0, 40)
      expect(reads()).toHaveLength(2)
      expect(count(answer(again))).toBe(40)
    }
    // A pending window over a cached [20,40): its first read brings [0,30), and the rows 30-39 it relied on stay.
    {
      const { window, reads, core, answer } = fixture()
      window(20, 20)
      core.receive({ t: 'page', rid: 1, seq: 1, body: page(20, 20) })
      end(core, 1, 40)
      const pending = window(0, 60)
      const [low, high] = reads().slice(1)
      core.receive({ t: 'page', rid: low.rid, seq: 1, body: page(0, 30) })
      end(core, low.rid, 30)
      core.receive({ t: 'page', rid: high.rid, seq: 1, body: page(40, 20) })
      end(core, high.rid, 60)
      expect(count(answer(pending))).toBe(60)
    }
    // A page a cached longer one holds whole does not replace it.
    {
      const { window, reads, core, answer } = fixture()
      const a = window(0, 10)
      const b = window(100, 10)
      const [first, second] = reads()
      core.receive({ t: 'page', rid: first.rid, seq: 1, body: page(0, 200) })
      end(core, first.rid, 200)
      core.receive({ t: 'page', rid: second.rid, seq: 1, body: page(90, 50) })
      end(core, second.rid, 140)
      expect([count(answer(a)), count(answer(b))]).toEqual([10, 10])
      const across = window(0, 150)
      expect(reads()).toHaveLength(2)
      expect(count(answer(across))).toBe(150)
    }
  })

  it('reads a cell again when a new revision ends its read, rather than saying the row is not available', () => {
    const { core, reads, serve, posted, sent } = fixture()
    core.handle({ type: 'cell', id: 70, key, wires, row: 10, col: 1 })
    expect(reads()).toHaveLength(1)
    core.handle({ type: 'revise', key })
    expect(reads()).toHaveLength(2)
    // The read the new revision overtook is ended in the backend too, so its stream stops holding a results slot and credit.
    expect(sent).toContainEqual({ t: 'cancel', rid: reads()[0].rid })
    expect(posted.some(message => 'id' in message && message.id === 70)).toBe(false)
    serve(reads()[1].rid)
    expect(posted.find(message => 'id' in message && message.id === 70)).toEqual({ type: 'cell', id: 70, text: 'name 10', isNull: false, truncated: false, error: false, formatted: false })
    // Only once: a second read that ends without the row says it is not available rather than reading forever.
    core.handle({ type: 'revise', key })
    core.handle({ type: 'cell', id: 71, key, wires, row: 10, col: 1 })
    core.handle({ type: 'revise', key })
    const before = reads().length
    core.handle({ type: 'revise', key })
    expect(reads()).toHaveLength(before)
    expect(posted.find(message => 'id' in message && message.id === 71)).toMatchObject({ code: 'RESULT_UNAVAILABLE' })
  })

  it('fails pending work when the backend generation changes, and refuses the old generation afterwards', () => {
    const { window, core, posted, serve, answer } = fixture()
    window(0, 64)
    serve(1)
    const pending = window(64, 64)
    core.receive({ t: 'backend', generation: 2, status: 'starting' })
    expect(answer(pending)).toEqual({ type: 'error', id: pending, code: 'RESULT_UNAVAILABLE', message: 'These results are no longer available because the SQL backend restarted.' })
    expect(core.cachedPages).toBe(0)
    const later = window(0, 10)
    expect(answer(later)).toMatchObject({ type: 'error', code: 'RESULT_UNAVAILABLE' })
    expect(posted.filter(message => message.type === 'backend').map(message => message.type === 'backend' && message.generation)).toEqual([1, 2])
  })

  it('contains an invalid page: the read ends with PAGE_INVALID, nothing is cached, and the worker keeps serving', () => {
    const { window, core, sent, answer, serve } = fixture()
    const id = window(0, 64)
    const corrupt = new Uint8Array(page(0, 64))
    corrupt[corrupt.length - 1] ^= 0xff
    corrupt[20] = 0xff
    core.receive({ t: 'page', rid: 1, seq: 1, body: corrupt.buffer })
    expect(answer(id)).toMatchObject({ type: 'error', code: 'PAGE_INVALID' })
    expect(sent.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 1 }])
    expect(core.cachedPages).toBe(0)
    // A page of another result is just as invalid for this read.
    const other = window(0, 64)
    core.receive({ t: 'page', rid: 2, seq: 1, body: page(0, 64, 6) })
    expect(answer(other)).toMatchObject({ type: 'error', code: 'PAGE_INVALID' })
    const good = window(0, 64)
    serve(3)
    expect(answer(good)).toMatchObject({ type: 'window', count: 64 })
  })

  it('reads a full cell, closes results, forwards query events, and reports a missing port', () => {
    const { core, window, serve, sent, posted } = fixture()
    window(0, 64)
    serve(1)
    core.handle({ type: 'cell', id: 50, key, wires, row: 5, col: 1 })
    expect(posted.at(-1)).toEqual({ type: 'cell', id: 50, text: 'name 5', isNull: false, truncated: false, error: false, formatted: false })
    core.handle({ type: 'close', id: 51, generation: 1, resultIds: [5] })
    expect(sent.at(-1)).toEqual({ t: 'close', rid: 2, generation: 1, resultIds: [5] })
    expect(core.cachedPages).toBe(0)
    core.receive({ t: 'end', rid: 2, ok: true, result: { closed: 1, usedBytes: 0 } })
    expect(posted.at(-1)).toEqual({ type: 'closed', id: 51, closed: 1, usedBytes: 0 })
    core.receive({ t: 'query', queryId: 'q', event: { type: 'messages', messages: [{ text: 'hello', kind: 'info' }] } })
    core.receive({ t: 'memory', feature: 'index', usedBytes: 1, globalBytes: 2, generation: 1, seq: 3 })
    expect(posted.slice(-2)).toEqual([{ type: 'query', queryId: 'q', event: { type: 'messages', messages: [{ text: 'hello', kind: 'info' }] } }, { type: 'memory', feature: 'index', usedBytes: 1, globalBytes: 2, generation: 1, seq: 3 }])
    const detached = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    detached.handle({ type: 'window', id: 60, key, wires, first: 0, count: 1, colStart: 0, colEnd: 3, maxCellChars: 10, textBudget: 10 })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 60, code: 'PORT_CLOSED' })
  })

  it('relays row size requests to main and their answers or failures to the page, refusing an earlier generation\'s', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'rowBytes', id: 70, key, firstRow: 10, count: 3 })
    expect(sent.at(-1)).toEqual({ t: 'rowBytes', rid: 1, generation: 1, resultId: key.resultId, firstRow: 10, count: 3 })
    core.receive({ t: 'end', rid: 1, ok: true, result: { firstRow: 10, bytes: [4, 0, 12], rowsAvailable: 13, estimated: [11] } })
    expect(posted.at(-1)).toEqual({ type: 'rowBytes', id: 70, firstRow: 10, bytes: [4, 0, 12], rowsAvailable: 13, estimated: [11] })
    core.handle({ type: 'rowBytes', id: 71, key, firstRow: 0, count: 1 })
    core.receive({ t: 'end', rid: 2, ok: false, code: 'RESULT_RELEASED', message: 'These results were closed.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 71, code: 'RESULT_RELEASED' })
    const sentBefore = sent.length
    core.handle({ type: 'rowBytes', id: 72, key: { ...key, generation: 2 }, firstRow: 0, count: 1 })
    expect(sent.length).toBe(sentBefore)
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 72, code: 'RESULT_UNAVAILABLE' })
    // Main drops answers meant for a replaced port, so a request asked on it fails at once instead of never settling.
    core.handle({ type: 'rowBytes', id: 73, key, firstRow: 0, count: 1 })
    core.attach({ postMessage: () => {} })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 73, code: 'PORT_CLOSED' })
  })

  it('relays a comparison seek to main by view, in either form, and its answer to the page', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'identity', id: 107, key: { ...key, view: 3 }, request: { method: 'diffSeek', from: -1, direction: 'previous' } })
    expect(sent.at(-1)).toEqual({ t: 'diffSeek', rid: 1, generation: 1, resultId: 5, viewId: 3, from: -1, direction: 'previous' })
    core.receive({ t: 'end', rid: 1, ok: true, result: { row: 2, column: 1, index: 4, total: 4, rows: 6 } })
    expect(posted.at(-1)).toEqual({ type: 'identity', id: 107, result: { row: 2, column: 1, index: 4, total: 4, rows: 6 } })
    core.handle({ type: 'identity', id: 108, key, request: { method: 'diffSeek', partnerOf: 6 } })
    expect(sent.at(-1)).toEqual({ t: 'diffSeek', rid: 2, generation: 1, resultId: 5, partnerOf: 6 })
  })

  it('relays row identity requests to main by view, their answers and failures to the page, and cancels an identify', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'identity', id: 100, key: { ...key, view: 3 }, request: { method: 'identify', by: 'column', column: 2 } })
    expect(sent.at(-1)).toEqual({ t: 'identify', rid: 1, generation: 1, resultId: 5, by: 'column', column: 2 })
    core.receive({ t: 'end', rid: 1, ok: true, result: { column: 2, unique: true, approximate: false, rows: 9 } })
    expect(posted.at(-1)).toEqual({ type: 'identity', id: 100, result: { column: 2, unique: true, approximate: false, rows: 9 } })
    core.handle({ type: 'identity', id: 101, key: { ...key, view: 3 }, request: { method: 'rowIds', firstRow: 4, count: 2 } })
    expect(sent.at(-1)).toEqual({ t: 'rowIds', rid: 2, generation: 1, resultId: 5, firstRow: 4, count: 2, viewId: 3 })
    core.handle({ type: 'identity', id: 102, key, request: { method: 'findRows', ids: [7, 8] } })
    expect(sent.at(-1)).toEqual({ t: 'findRows', rid: 3, generation: 1, resultId: 5, ids: [7, 8] })
    core.receive({ t: 'end', rid: 3, ok: false, code: 'IDENTITY_NOT_FOUND', message: 'Tell the rows apart first.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 102, code: 'IDENTITY_NOT_FOUND' })
    core.handle({ type: 'identity', id: 105, key: { ...key, view: 3 }, request: { method: 'diff', right: 6, exact: false, context: 1 } })
    expect(sent.at(-1)).toEqual({ t: 'diff', rid: 4, generation: 1, resultId: 5, right: 6, exact: false, context: 1 })
    core.receive({ t: 'end', rid: 4, ok: true, result: { key: 'Id' } as never })
    expect(posted.at(-1)).toEqual({ type: 'identity', id: 105, result: { key: 'Id' } })
    core.handle({ type: 'identity', id: 103, key, request: { method: 'identify', by: 'auto' } })
    core.handle({ type: 'cancel', id: 103 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: 5 })
    core.handle({ type: 'identity', id: 104, key: { ...key, generation: 2 }, request: { method: 'identify', by: 'auto' } })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 104, code: 'RESULT_UNAVAILABLE' })
    // A diff the page gave up whose answer came anyway is a stored result nobody holds: the worker closes it.
    core.handle({ type: 'identity', id: 106, key, request: { method: 'diff', right: 6, exact: false, context: 1 } })
    const diffRid = (sent.at(-1) as { rid: number }).rid
    core.handle({ type: 'cancel', id: 106 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: diffRid })
    const postedBefore = posted.length
    core.receive({ t: 'end', rid: diffRid, ok: true, result: { descriptor: { resultId: 77 } } as never })
    expect(sent.at(-1)).toMatchObject({ t: 'close', generation: 1, resultIds: [77] })
    // The page, which still waits for the request to end (to release a late diff itself), hears it was cancelled.
    expect(posted.slice(postedBefore)).toEqual([expect.objectContaining({ type: 'error', id: 106, code: 'CANCELLED' })])
    core.receive({ t: 'end', rid: (sent.at(-1) as { rid: number }).rid, ok: true, result: { closed: 1, usedBytes: 0 } as never })
    expect(posted.length).toBe(postedBefore + 1)
    // A pivot goes to main by view; one given up whose answer came anyway is closed, as a diff is.
    core.handle({ type: 'identity', id: 107, key: { ...key, view: 3 }, request: { method: 'pivot', rows: [0], column: 1, values: [{ aggregate: 'count' }] } })
    const pivotRid = (sent.at(-1) as { rid: number }).rid
    expect(sent.at(-1)).toEqual({ t: 'pivot', rid: pivotRid, generation: 1, resultId: 5, rows: [0], column: 1, values: [{ aggregate: 'count' }], viewId: 3 })
    core.handle({ type: 'cancel', id: 107 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: pivotRid })
    core.receive({ t: 'end', rid: pivotRid, ok: true, result: { descriptor: { resultId: 78 } } as never })
    expect(sent.at(-1)).toMatchObject({ t: 'close', generation: 1, resultIds: [78] })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 107, code: 'CANCELLED' })
    core.receive({ t: 'end', rid: (sent.at(-1) as { rid: number }).rid, ok: true, result: { closed: 1, usedBytes: 0 } as never })
    // Main drops answers meant for a replaced port: a request asked on it fails at once.
    core.attach({ postMessage: () => {} })
    expect(posted.filter(message => message.type === 'error' && (message.id === 101 || message.id === 103)).map(message => (message as { code: string }).code)).toEqual(['PORT_CLOSED', 'PORT_CLOSED'])
  })

  it('sorts through main, caches a view\'s pages apart from its result\'s, and reads and sizes rows by view position', () => {
    const { core, sent, posted, window, reads, serve, answer } = fixture()
    const sort = [{ column: 0, descending: true, mode: 'value' as const }]
    core.handle({ type: 'view', id: 80, key, sort })
    expect(sent.at(-1)).toEqual({ t: 'view', rid: 1, generation: 1, resultId: 5, sort })
    core.receive({ t: 'end', rid: 1, ok: true, result: { viewId: 3, rows: 64, baseRows: 90, complete: true, approximate: false } })
    expect(posted.at(-1)).toEqual({ type: 'view', id: 80, viewId: 3, rows: 64, baseRows: 90, complete: true, approximate: false })
    // The result's own rows, then the view's: the same row numbers, read separately.
    window(0, 10)
    serve(reads()[0].rid)
    expect(core.cachedPages).toBe(1)
    const viewed = window(0, 10, { key: { ...key, view: 3 } })
    expect(reads().at(-1)).toMatchObject({ resultId: 5, firstRow: 0, viewId: 3 })
    serve(reads().at(-1)!.rid)
    expect(answer(viewed)?.type).toBe('window')
    expect(core.cachedPages).toBe(2)
    core.handle({ type: 'rowBytes', id: 81, key: { ...key, view: 3 }, firstRow: 0, count: 2 })
    expect(sent.at(-1)).toMatchObject({ t: 'rowBytes', resultId: 5, viewId: 3 })
    // A replacing view drops the replaced one's pages once it is built.
    core.handle({ type: 'view', id: 82, key, sort, replaces: 3 })
    const rid = (sent.at(-1) as { rid: number }).rid
    expect(sent.at(-1)).toMatchObject({ t: 'view', replaces: 3 })
    expect(core.cachedPages).toBe(2)
    core.receive({ t: 'end', rid, ok: true, result: { viewId: 4, rows: 64, baseRows: 64, complete: true, approximate: true } })
    expect(core.cachedPages).toBe(1)
    // Closing a result drops its views' pages too.
    window(0, 10, { key: { ...key, view: 4 } })
    serve(reads().at(-1)!.rid)
    expect(core.cachedPages).toBe(2)
    core.handle({ type: 'close', id: 83, generation: 1, resultIds: [5] })
    expect(core.cachedPages).toBe(0)
  })

  it.each(['close', 'viewClose', 'replace'])('keeps late pages of released results and views out of the cache (%s)', action => {
    const { core, sent, window, serve, answer } = fixture()
    core.handle({ type: 'prefetch', id: 70, key, wires, first: 0, count: 64 })
    const pending = window(0, 64, { key: { ...key, view: 3 } })
    if (action === 'close') core.handle({ type: 'close', id: 80, generation: 1, resultIds: [5] })
    else if (action === 'viewClose') core.handle({ type: 'viewClose', id: 80, key, viewIds: [3] })
    else {
      core.handle({ type: 'view', id: 80, key, sort: [{ column: 0, descending: true, mode: 'value' }], replaces: 3 })
      core.receive({ t: 'end', rid: 3, ok: true, result: { viewId: 4, rows: 64, baseRows: 64, complete: true, approximate: false } })
    }
    serve(1)
    serve(2)
    // A view's release leaves the base result's prefetch alone. Closing the result ends both.
    expect(core.cachedPages).toBe(action === 'close' ? 0 : 1)
    expect(sent.filter(request => request.t === 'cancel').map(request => request.rid)).toEqual(action === 'close' ? [1, 2] : [2])
    expect(answer(pending)).toMatchObject({ type: 'error', code: action === 'close' ? 'RESULT_RELEASED' : 'VIEW_NOT_FOUND' })
  })

  it('relays op.progress to the page request a sort, profile, pivot or diff answers, and none once it was given up', () => {
    const { core, sent, posted } = fixture()
    const progress = () => posted.filter(message => message.type === 'progress')
    core.handle({ type: 'view', id: 80, key, sort: [{ column: 0, descending: true, mode: 'value' }] })
    core.receive({ t: 'progress', rid: 1, phase: 'keys', percent: 20 })
    core.handle({ type: 'profile', id: 81, key, columns: [0] })
    core.receive({ t: 'progress', rid: 2, phase: 'profile' })
    core.handle({ type: 'identity', id: 82, key, request: { method: 'diff', right: 6, exact: false, context: 3 } } as never)
    core.receive({ t: 'progress', rid: 3, phase: 'identify' })
    expect(progress()).toEqual([{ type: 'progress', id: 80, phase: 'keys', percent: 20 }, { type: 'progress', id: 81, phase: 'profile' }, { type: 'progress', id: 82, phase: 'identify' }])
    core.handle({ type: 'cancel', id: 80 })
    core.handle({ type: 'cancel', id: 82 })
    expect(sent.filter(message => message.t === 'cancel').map(message => message.rid)).toEqual([1, 3])
    core.receive({ t: 'progress', rid: 1, phase: 'sort', percent: 60 })
    core.receive({ t: 'progress', rid: 3, phase: 'align', percent: 60 })
    // A rid nothing waits on (an unknown one, or one that ended) is dropped too.
    core.receive({ t: 'progress', rid: 99, phase: 'sort', percent: 60 })
    expect(progress()).toHaveLength(3)
  })

  it('closes views, relays sort failures, and closes a view built after the page gave up its sort', () => {
    const { core, sent, posted } = fixture()
    const sort = [{ column: 1, descending: false, mode: 'chars' as const }]
    core.handle({ type: 'viewClose', id: 90, key, viewIds: [3, 4] })
    expect(sent.at(-1)).toEqual({ t: 'viewClose', rid: 1, generation: 1, resultId: 5, viewIds: [3, 4] })
    core.receive({ t: 'end', rid: 1, ok: true, result: { closed: 2 } })
    expect(posted.at(-1)).toEqual({ type: 'viewClosed', id: 90, closed: 2 })
    core.handle({ type: 'view', id: 91, key, sort })
    core.receive({ t: 'end', rid: 2, ok: false, code: 'TOO_LARGE', message: 'There is not enough result memory.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 91, code: 'TOO_LARGE' })
    core.handle({ type: 'view', id: 92, key, sort })
    core.handle({ type: 'cancel', id: 92 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: 3 })
    const before = posted.length
    core.receive({ t: 'end', rid: 3, ok: true, result: { viewId: 7, rows: 1, baseRows: 1, complete: true, approximate: false } })
    expect(posted.slice(before)).toMatchObject([{ type: 'error', id: 92, code: 'CANCELLED' }])
    expect(sent.at(-1)).toMatchObject({ t: 'viewClose', resultId: 5, viewIds: [7] })
    // That close's rid stays taken until main answers it, and its answer goes to nobody.
    const orphan = (sent.at(-1) as { rid: number }).rid
    core.handle({ type: 'rowBytes', id: 95, key, firstRow: 0, count: 1 })
    expect((sent.at(-1) as { rid: number }).rid).not.toBe(orphan)
    core.receive({ t: 'end', rid: orphan, ok: true, result: { closed: 1 } })
    expect(posted.length).toBe(before + 1)
    core.handle({ type: 'view', id: 93, key: { ...key, generation: 2 }, sort })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 93, code: 'RESULT_UNAVAILABLE' })
    core.handle({ type: 'view', id: 94, key, sort })
    core.attach({ postMessage: () => {} })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 94, code: 'PORT_CLOSED' })
  })

  it('searches through main by view position, relays the answer and failures, and cancels a search the page gave up', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'search', id: 100, key: { ...key, view: 3 }, text: 'abc', fromRow: 0, maxMatches: 50, backward: false })
    expect(sent.at(-1)).toEqual({ t: 'search', rid: 1, generation: 1, resultId: 5, text: 'abc', fromRow: 0, maxMatches: 50, viewId: 3 })
    const result = { rows: 64, total: 2, first: 0, matchRows: [4, 9], matchColumns: [1, 0], complete: true, approximate: false }
    core.receive({ t: 'end', rid: 1, ok: true, result })
    expect(posted.at(-1)).toEqual({ type: 'search', id: 100, result })
    core.handle({ type: 'search', id: 101, key, text: 'abc', fromRow: 30, maxMatches: 50, backward: true })
    expect(sent.at(-1)).toEqual({ t: 'search', rid: 2, generation: 1, resultId: 5, text: 'abc', fromRow: 30, maxMatches: 50, backward: true })
    core.receive({ t: 'end', rid: 2, ok: false, code: 'VIEW_NOT_FOUND', message: 'This sorted view was closed.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 101, code: 'VIEW_NOT_FOUND' })
    core.handle({ type: 'search', id: 102, key, text: 'abc', fromRow: 0, maxMatches: 50, backward: false })
    core.handle({ type: 'cancel', id: 102 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: 3 })
    core.handle({ type: 'search', id: 103, key: { ...key, generation: 2 }, text: 'abc', fromRow: 0, maxMatches: 50, backward: false })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 103, code: 'RESULT_UNAVAILABLE' })
    // Main drops answers meant for a replaced port, so a search asked on it fails at once.
    core.handle({ type: 'search', id: 104, key, text: 'abc', fromRow: 0, maxMatches: 50, backward: false })
    core.attach({ postMessage: () => {} })
    expect(posted.filter(message => message.type === 'error').map(message => (message as { id: number }).id)).toEqual(expect.arrayContaining([102, 104]))
  })
  it('relays column profiles through main by result or view, cancels them, and fails those asked on a replaced port', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'profile', id: 100, key: { ...key, view: 3 }, columns: [1, 0] })
    expect(sent.at(-1)).toEqual({ t: 'profile', rid: 1, generation: 1, resultId: 5, columns: [1, 0], viewId: 3 })
    const result = { rows: 2, complete: true, rowBytes: { min: 4, max: 8, average: 6, exact: true }, columns: [{ column: 1, values: 2, nulls: 0, distinct: 2, distinctExact: true, approximate: false }, { column: 0, values: 1, nulls: 1, distinct: 1, distinctExact: true, approximate: false }] }
    core.receive({ t: 'end', rid: 1, ok: true, result })
    expect(posted.at(-1)).toEqual({ type: 'profile', id: 100, result })
    core.handle({ type: 'profile', id: 101, key, columns: [] })
    expect(sent.at(-1)).toEqual({ t: 'profile', rid: 2, generation: 1, resultId: 5, columns: [] })
    core.handle({ type: 'cancel', id: 101 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: 2 })
    core.receive({ t: 'end', rid: 2, ok: false, code: 'CANCELLED', message: 'The request was canceled.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 101, code: 'CANCELLED' })
    core.handle({ type: 'profile', id: 102, key: { ...key, generation: 2 }, columns: [0] })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 102, code: 'RESULT_UNAVAILABLE' })
    core.handle({ type: 'profile', id: 103, key, columns: [0] })
    core.attach({ postMessage: () => {} })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 103, code: 'PORT_CLOSED' })
  })

  it('relays distinct snapshot requests through main by result or view, cancels them, and fails those asked on a replaced port', () => {
    const { core, sent, posted } = fixture()
    core.handle({ type: 'distinct', id: 100, key: { ...key, view: 3 }, request: { kind: 'open', column: 1, keptViewId: 4 } })
    expect(sent.at(-1)).toEqual({ t: 'distinct', rid: 1, generation: 1, resultId: 5, column: 1, viewId: 3, keptViewId: 4 })
    const summary = { snapshotId: 9, rows: 3, complete: true, nulls: 1, distinct: 1, approximate: false, checked: 1, nullsChecked: true }
    core.receive({ t: 'end', rid: 1, ok: true, result: summary })
    expect(posted.at(-1)).toEqual({ type: 'distinct', id: 100, result: summary })
    core.handle({ type: 'distinct', id: 101, key, request: { kind: 'read', snapshotId: 9, order: 'value', offset: 128, count: 128, search: 'ab' } })
    expect(sent.at(-1)).toEqual({ t: 'distinctRead', rid: 2, generation: 1, resultId: 5, snapshotId: 9, order: 'value', offset: 128, count: 128, search: 'ab' })
    core.handle({ type: 'cancel', id: 101 })
    expect(sent.at(-1)).toEqual({ t: 'cancel', rid: 2 })
    core.receive({ t: 'end', rid: 2, ok: false, code: 'CANCELLED', message: 'The request was canceled.' })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 101, code: 'CANCELLED' })
    core.handle({ type: 'distinct', id: 102, key, request: { kind: 'tick', snapshotId: 9, checked: true, all: true, search: 'ab', nulls: true } })
    expect(sent.at(-1)).toEqual({ t: 'distinctTick', rid: 3, generation: 1, resultId: 5, snapshotId: 9, checked: true, all: true, search: 'ab', nulls: true })
    core.receive({ t: 'end', rid: 3, ok: true, result: { checked: 1, nullsChecked: true } })
    expect(posted.at(-1)).toEqual({ type: 'distinct', id: 102, result: { checked: 1, nullsChecked: true } })
    core.handle({ type: 'distinct', id: 103, key, request: { kind: 'close', snapshotIds: [9] } })
    expect(sent.at(-1)).toEqual({ t: 'distinctClose', rid: 4, generation: 1, resultId: 5, snapshotIds: [9] })
    core.handle({ type: 'distinct', id: 104, key: { ...key, generation: 2 }, request: { kind: 'open', column: 0 } })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 104, code: 'RESULT_UNAVAILABLE' })
    core.attach({ postMessage: () => {} })
    expect(posted.at(-1)).toMatchObject({ type: 'error', id: 103, code: 'PORT_CLOSED' })
  })

  it('formats a whole XML or JSON value in the worker, but never a stored prefix, a NULL, a read error, or malformed text', () => {
    const documentWires: WireKind[] = ['text']
    const values: PageCell[] = ['<a><b>1</b><b>x</b></a>', '{"a":[1,2.50,{"b":null}]}', { value: '<a><b>', truncated: true }, null, { error: true }, '<a><b></a>', 'x'.repeat(70_000), '['.repeat(513) + ']'.repeat(513)]
    const posted: WorkerResponse[] = [], sent: PortRequest[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    core.attach({ postMessage: message => { sent.push(message as PortRequest) } })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    const cell = (row: number, format?: 'xml' | 'json') => {
      core.handle({ type: 'cell', id: 100 + row, key, wires: documentWires, row, col: 0, ...format ? { format } : {} })
      const read = sent.findLast(request => request.t === 'read')
      if (read?.t === 'read' && !posted.some(message => 'id' in message && message.id === 100 + row)) {
        const bytes = encodePage({ resultId: 5, firstRow: 0, columns: [{ wire: 'text' }], rows: values.map(value => [value]) })
        core.receive({ t: 'page', rid: read.rid, seq: 1, body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer })
        core.receive({ t: 'end', rid: read.rid, ok: true, result: { nextRow: values.length, rowsAvailable: values.length, complete: true, pages: 1, rows: values.length } })
      }
      return posted.find(message => 'id' in message && message.id === 100 + row)
    }
    expect(cell(0, 'xml')).toEqual({ type: 'cell', id: 100, text: '<a>\n  <b>1</b>\n  <b>x</b>\n</a>', isNull: false, truncated: false, error: false, formatted: true })
    expect(cell(1, 'json')).toMatchObject({ text: '{\n  "a": [\n    1,\n    2.50,\n    {\n      "b": null\n    }\n  ]\n}', formatted: true })
    expect(cell(2, 'xml')).toMatchObject({ text: '<a><b>', truncated: true, formatted: false })
    expect(cell(3, 'xml')).toMatchObject({ text: '', isNull: true, error: false, formatted: false })
    expect(cell(4, 'xml')).toMatchObject({ text: '', isNull: true, error: true, formatted: false })
    expect(cell(5, 'xml')).toEqual({ type: 'cell', id: 105, text: '<a><b></a>', isNull: false, truncated: false, error: false, formatted: false })
    // A value over a bound says which, unlike malformed text.
    expect(cell(7, 'json')).toMatchObject({ formatted: false, refused: 'depth' })
    // Without a format the whole value comes back as stored, beyond any display cap.
    expect(cell(6)).toMatchObject({ formatted: false, truncated: false })
    expect((cell(6) as { text: string }).text).toHaveLength(70_000)
  })

  it('bounds windows to 4,096 rows and 262,144 cells', () => {
    const { window, reads } = fixture()
    window(0, 100_000)
    expect(reads()[0].maxRows).toBe(4096)
    const wide = Array.from({ length: 200 }, () => 'text' as const)
    const { core, reads: wideReads } = fixture()
    core.handle({ type: 'window', id: 1, key, wires: wide, first: 0, count: 4096, colStart: 0, colEnd: 200, maxCellChars: 10, textBudget: 10 })
    expect(wideReads()[0].maxRows).toBe(Math.floor(262_144 / 200))
  })
  it('gives grid text in display mode: one space for each line break or tab, U+FFFD for other control characters', () => {
    const posted: WorkerResponse[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    core.attach({ postMessage: () => {} })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    const texts = ['a\r\nb\rc\nd\te', 'bell\x07del\x7f', 'line para ', 'plain', 'x'.repeat(20)]
    const body = encodePage({ resultId: 5, firstRow: 0, columns: [{ wire: 'text' }], rows: texts.map(text => [text]) })
    for (const [id, display] of [[1, true], [2, false]] as const) {
      core.handle({ type: 'window', id, key, wires: ['text'], first: 0, count: 5, colStart: 0, colEnd: 1, maxCellChars: 10, textBudget: 1000, display })
      if (id === 1) {
        core.receive({ t: 'page', rid: 1, seq: 1, body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer })
        core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 5, rowsAvailable: 5, complete: true, pages: 1, rows: 5 } })
      }
    }
    const [shown, raw] = [1, 2].map(id => posted.find(message => 'id' in message && message.id === id)) as Extract<WorkerResponse, { type: 'window' }>[]
    expect(shown.text).toEqual(['a b c d e', 'bell�del�', 'line�para�', 'plain', 'x'.repeat(10)])
    // Cut at maxCellChars is its own flag (16); 2 means the backend stored a prefix.
    expect([...shown.flags]).toEqual([0, 0, 0, 0, 16])
    expect(raw.text[0]).toBe('a\r\nb\rc\nd\te')
  })

  it('measures the widest display text of each column, NULL as its 4 letters and wide characters as 2', () => {
    const posted: WorkerResponse[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    core.attach({ postMessage: () => {} })
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    const mixed: WireKind[] = ['text', 'text', 'binary']
    const rows: PageCell[][] = [['ab', '日本', null], [null, 'é', new Uint8Array([1, 2])], ['x'.repeat(600), null, null]]
    core.handle({ type: 'measure', id: 7, key, wires: mixed, first: 0, count: 3, colStart: 0, colEnd: 3 })
    const body = encodePage({ resultId: 5, firstRow: 0, columns: mixed.map(wire => ({ wire })), rows })
    core.receive({ t: 'page', rid: 1, seq: 1, body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer })
    core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 3, rowsAvailable: 3, complete: true, pages: 1, rows: 3 } })
    const answer = posted.find(message => message.type === 'measure')
    expect(answer).toEqual({ type: 'measure', id: 7, rows: 3, widths: Uint16Array.of(512, 4, 6) })
    core.handle({ type: 'stats', id: 8 })
    expect(posted.at(-1)).toMatchObject({ type: 'stats', id: 8, bytes: core.cachedBytes, pages: 1 })
  })
})

describe('results worker core: live relay', () => {
  const subscription = { subscriptionId: '0b6f6c1e-8f61-4d7a-9a51-1d2b3c4d5e6f', connectionId: '6a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b', source: 'debug.synthetic' as const, probes: [{ probe: 'debug.synthetic.table' as const, intervalMs: 1000 }] }
  const opened = { type: 'live.opened' as const, seq: 0 as const, source: 'debug.synthetic' as const, probes: [{ probe: 'debug.synthetic.table' as const, intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 3_600_000, state: 'ok' as const }] }
  const descriptor = (resultId: number, generation = 1) => ({
    generation, resultId, index: 0, batchNumber: 0, iteration: 0, kind: 'rows' as const, columns: ['id', 'label', 'value'].map(name => ({ name, dataType: 'int', wire: 'text' as const, nullable: false })),
    rowsRead: 3, rowsStored: 3, rowsAvailable: 3, bytesStored: 30, truncatedCells: 0, state: 'complete' as const, incomplete: false
  })
  const tick = (seq: number, resultId: number, retired?: number[]) => ({
    type: 'live.tick' as const, seq, sampledAt: 1000 + seq, samples: [{ probe: 'debug.synthetic.table' as const, costMs: 0, effectiveIntervalMs: 1000, tables: [{ table: 0, descriptor: descriptor(resultId), revision: seq, ...(retired ? { retired } : {}) }] }]
  })
  function live(o: { backend?: boolean } = {}) {
    const posted: WorkerResponse[] = []
    const sent: PortRequest[] = []
    const core = new ResultsWorkerCore({ post: message => { posted.push(message) } })
    core.attach({ postMessage: message => { sent.push(message as PortRequest) } })
    if (o.backend !== false) core.receive({ t: 'backend', generation: 1, status: 'ready' })
    const credits = () => sent.filter(request => request.t === 'credit')
    const of = (id: number) => posted.filter(message => 'id' in message && message.id === id)
    return { core, posted, sent, credits, of }
  }

  it('relays events without decoding them and grants their bytes back only once the page acknowledges them', () => {
    const { core, sent, credits, of } = live()
    core.handle({ type: 'live', id: 7, params: subscription })
    expect(sent).toEqual([{ t: 'live', rid: 1, generation: 1, params: subscription }])
    core.receive({ t: 'live', rid: 1, bytes: 120, event: opened })
    const [relayed] = of(7)
    expect(relayed).toEqual({ type: 'live', id: 7, bytes: 120, event: opened })
    // The very object main sent: nothing is parsed or rebuilt on the way.
    expect(relayed.type === 'live' && relayed.event).toBe(opened)
    expect(credits()).toEqual([])
    // More than the events took, a fraction, nothing, or another stream's id: dropped.
    for (const [id, bytes] of [[7, 121], [7, 0.5], [7, 0], [7, -5], [8, 120]]) core.handle({ type: 'liveAck', id, bytes })
    expect(credits()).toEqual([])
    core.handle({ type: 'liveAck', id: 7, bytes: 120 })
    expect(credits()).toEqual([{ t: 'credit', rid: 1, bytes: 120 }])
    // Acknowledging the same event twice grants nothing more.
    core.handle({ type: 'liveAck', id: 7, bytes: 120 })
    expect(credits()).toHaveLength(1)
    // An acknowledgement may come in parts, never past what is outstanding.
    core.receive({ t: 'live', rid: 1, bytes: 300, event: tick(1, 40) })
    core.handle({ type: 'liveAck', id: 7, bytes: 100 })
    core.handle({ type: 'liveAck', id: 7, bytes: 250 })
    core.handle({ type: 'liveAck', id: 7, bytes: 200 })
    expect(credits().slice(1)).toEqual([{ t: 'credit', rid: 1, bytes: 100 }, { t: 'credit', rid: 1, bytes: 200 }])
    expect(core.cachedPages).toBe(0)
  })

  it('sends updates to the stream\'s generation, answers them, and refuses updates of a stream that ended', () => {
    const { core, sent, of } = live()
    core.handle({ type: 'live', id: 7, params: subscription })
    const params = { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic' as const, paused: true }
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params })
    expect(sent.at(-1)).toEqual({ t: 'liveUpdate', rid: 2, generation: 1, params })
    const result = { applied: true as const, probes: [{ probe: 'debug.synthetic.table' as const, intervalMs: 1000, effectiveIntervalMs: 1000, paused: true }] }
    core.receive({ t: 'end', rid: 2, ok: true, result })
    expect(of(8)).toEqual([{ type: 'liveUpdated', id: 8, result }])
    core.handle({ type: 'liveUpdate', id: 9, live: 7, params })
    core.receive({ t: 'end', rid: 3, ok: false, code: 'NOT_FOUND', message: 'This live view has ended.' })
    expect(of(9)).toEqual([{ type: 'error', id: 9, code: 'NOT_FOUND', message: 'This live view has ended.' }])
    core.handle({ type: 'liveUpdate', id: 10, live: 99, params })
    expect(of(10)).toEqual([{ type: 'error', id: 10, code: 'NOT_FOUND', message: 'This live view has ended.' }])
    expect(sent).toHaveLength(3)
  })

  it('cancels a stream once, relays its end, and drops what main sends for it afterwards', () => {
    const { core, sent, posted, of } = live()
    core.handle({ type: 'live', id: 7, params: subscription })
    core.handle({ type: 'cancel', id: 7 })
    core.handle({ type: 'cancel', id: 7 })
    expect(sent.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 1 }])
    // An update of a stream being cancelled is refused here; main would refuse it once the end arrives.
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params: { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic', refresh: true } })
    expect(of(8)).toMatchObject([{ type: 'error', code: 'NOT_FOUND' }])
    const end = { ended: 'cancelled' as const, ticks: 0, elapsedMs: 5 }
    core.receive({ t: 'end', rid: 1, ok: true, result: end })
    expect(of(7)).toEqual([{ type: 'liveEnd', id: 7, result: end }])
    const count = posted.length
    core.receive({ t: 'live', rid: 1, bytes: 10, event: tick(1, 40) })
    core.handle({ type: 'liveAck', id: 7, bytes: 10 })
    expect(posted).toHaveLength(count)
    expect(sent.filter(request => request.t === 'credit')).toEqual([])
    expect(core.liveStreams).toBe(0)
  })

  it('holds live requests until main says which backend runs, and refuses them when none does', () => {
    const { core, sent, of } = live({ backend: false })
    core.handle({ type: 'live', id: 7, params: subscription })
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params: { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic', paused: true } })
    core.handle({ type: 'live', id: 9, params: { ...subscription, subscriptionId: '1b6f6c1e-8f61-4d7a-9a51-1d2b3c4d5e6f' } })
    core.handle({ type: 'cancel', id: 9 })
    expect(sent).toEqual([])
    // Cancelled before it was sent: it ends at once, having run nothing.
    expect(of(9)).toEqual([{ type: 'liveEnd', id: 9, result: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } }])
    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    expect(sent.map(request => [request.t, 'generation' in request && request.generation])).toEqual([['live', 2], ['liveUpdate', 2]])

    const idle = live({ backend: false })
    idle.core.handle({ type: 'live', id: 7, params: subscription })
    idle.core.receive({ t: 'backend', generation: 0, status: 'stopped' })
    expect(idle.of(7)).toEqual([{ type: 'error', id: 7, code: 'BACKEND_UNAVAILABLE', message: 'The SQL backend is not running. Use Restart SQL Backend from the command palette.' }])
    expect(idle.sent).toEqual([])
  })

  it('holds live requests while the backend starts or restarts and sends them to the generation that becomes ready', () => {
    const { core, sent, of } = live({ backend: false })
    // Main announces a generation as soon as it starts; it accepts streams only once that generation is ready.
    core.receive({ t: 'backend', generation: 1, status: 'starting' })
    core.handle({ type: 'live', id: 7, params: subscription })
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params: { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic', paused: true } })
    core.handle({ type: 'live', id: 9, params: { ...subscription, subscriptionId: '1b6f6c1e-8f61-4d7a-9a51-1d2b3c4d5e6f' } })
    core.handle({ type: 'cancel', id: 9 })
    expect(sent).toEqual([])
    expect(of(9)).toEqual([{ type: 'liveEnd', id: 9, result: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } }])
    core.receive({ t: 'backend', generation: 1, status: 'ready' })
    expect(sent.map(request => [request.t, request.rid, 'generation' in request && request.generation])).toEqual([['live', 1, 1], ['liveUpdate', 2, 1]])
    expect(of(7)).toEqual([])

    // A restart announces the generation that ended, then the next one starting: a resubscribe waits for that one's ready.
    core.receive({ t: 'backend', generation: 1, status: 'restarting' })
    core.handle({ type: 'live', id: 10, params: subscription })
    core.receive({ t: 'backend', generation: 2, status: 'starting' })
    core.handle({ type: 'live', id: 11, params: { ...subscription, subscriptionId: '2b6f6c1e-8f61-4d7a-9a51-1d2b3c4d5e6f' } })
    expect(sent).toHaveLength(2)
    expect([...of(10), ...of(11)]).toEqual([])
    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    expect(sent.slice(2).map(request => [request.t, 'generation' in request && request.generation])).toEqual([['live', 2], ['live', 2]])
    // An unresponsive backend still serves its generation, so requests go out at once.
    core.receive({ t: 'backend', generation: 2, status: 'unresponsive' })
    core.handle({ type: 'live', id: 12, params: { ...subscription, subscriptionId: '3b6f6c1e-8f61-4d7a-9a51-1d2b3c4d5e6f' } })
    expect(sent.at(-1)).toMatchObject({ t: 'live', generation: 2 })

    // A start that fails leaves no backend: what waited for it fails at once, and nothing is sent.
    const failing = live({ backend: false })
    failing.core.receive({ t: 'backend', generation: 1, status: 'starting' })
    failing.core.handle({ type: 'live', id: 7, params: subscription })
    failing.core.receive({ t: 'backend', generation: 0, status: 'failed' })
    expect(failing.of(7)).toEqual([{ type: 'error', id: 7, code: 'BACKEND_UNAVAILABLE', message: 'The SQL backend is not running. Use Restart SQL Backend from the command palette.' }])
    expect(failing.sent).toEqual([])
  })

  it('ends streams and updates of an earlier generation when a new backend runs, and when the port is replaced', () => {
    const { core, sent, of } = live()
    core.handle({ type: 'live', id: 7, params: subscription })
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params: { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic', refresh: true } })
    core.receive({ t: 'backend', generation: 2, status: 'starting' })
    const lost = { code: 'RESULT_UNAVAILABLE', message: 'This live view ended because the SQL backend restarted.' }
    expect(of(7)).toEqual([{ type: 'error', id: 7, ...lost }])
    expect(of(8)).toEqual([{ type: 'error', id: 8, ...lost }])
    // Main's own answer (BACKEND_LOST) arrives later and finds nothing.
    core.receive({ t: 'end', rid: 1, ok: false, code: 'BACKEND_LOST', message: 'The SQL backend stopped before answering. The request was not retried.' })
    expect(of(7)).toHaveLength(1)

    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    core.handle({ type: 'live', id: 9, params: subscription })
    expect(sent.at(-1)).toMatchObject({ t: 'live', generation: 2 })
    const next: PortRequest[] = []
    core.attach({ postMessage: message => { next.push(message as PortRequest) } })
    expect(of(9)).toEqual([{ type: 'error', id: 9, code: 'PORT_CLOSED', message: 'The results connection is not open. Reload the workbench.' }])
    // The new port's live requests wait for its first backend message.
    core.handle({ type: 'live', id: 10, params: subscription })
    expect(next).toEqual([])
    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    expect(next).toMatchObject([{ t: 'live', generation: 2 }])
  })

  it('never gives a read a rid still in use by a live stream, a live update, a close or another read', () => {
    const { core, sent } = live()
    core.handle({ type: 'live', id: 7, params: subscription })
    core.handle({ type: 'liveUpdate', id: 8, live: 7, params: { subscriptionId: subscription.subscriptionId, source: 'debug.synthetic', refresh: true } })
    core.handle({ type: 'close', id: 9, generation: 1, resultIds: [40] })
    core.handle({ type: 'window', id: 10, key, wires, first: 0, count: 4, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 1000 })
    expect(sent.map(request => [request.t, request.rid])).toEqual([['live', 1], ['liveUpdate', 2], ['close', 3], ['read', 4]])
    // The counter wraps after 2^31 - 1 rids: the next read would be rid 1 again, and every rid up to 4 is still in use.
    ;(core as unknown as { nextRid: number }).nextRid = 1
    core.handle({ type: 'window', id: 11, key: { generation: 1, resultId: 6 }, wires, first: 0, count: 4, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 1000 })
    expect(sent[4]).toMatchObject({ t: 'read', rid: 5 })
    // Rids free again once their requests end.
    core.receive({ t: 'end', rid: 2, ok: true, result: { applied: true, probes: [] } })
    ;(core as unknown as { nextRid: number }).nextRid = 1
    core.handle({ type: 'close', id: 12, generation: 1, resultIds: [41] })
    expect(sent[5]).toMatchObject({ t: 'close', rid: 2 })
  })

  it('forgets released results: their pages go and their reads end, and no close is sent', () => {
    const { core, sent, of } = live()
    const id = 3
    core.handle({ type: 'window', id, key, wires, first: 0, count: 64, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 100_000 })
    core.receive({ t: 'page', rid: 1, seq: 1, body: page(0, 64) })
    core.receive({ t: 'end', rid: 1, ok: true, result: { nextRow: 64, rowsAvailable: 64, complete: true, pages: 1, rows: 64 } })
    expect(core.cachedPages).toBe(1)
    // A window still waiting for rows of the result, and another result's page that stays.
    core.handle({ type: 'window', id: 4, key, wires, first: 64, count: 64, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 100_000 })
    core.handle({ type: 'window', id: 5, key: { generation: 1, resultId: 6 }, wires, first: 0, count: 64, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 100_000 })
    core.receive({ t: 'page', rid: 3, seq: 1, body: page(0, 64, 6) })
    core.receive({ t: 'end', rid: 3, ok: true, result: { nextRow: 64, rowsAvailable: 64, complete: true, pages: 1, rows: 64 } })
    expect(core.cachedPages).toBe(2)
    core.handle({ type: 'forget', generation: 1, resultIds: [5] })
    expect(core.cachedPages).toBe(1)
    expect(of(4)).toEqual([{ type: 'error', id: 4, code: 'RESULT_RELEASED', message: 'These results were closed. Execute the query again to see them.' }])
    expect(sent.filter(request => request.t === 'close')).toEqual([])
    expect(sent.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 2 }])
    // A page the ended read still brings is not cached.
    core.receive({ t: 'page', rid: 2, seq: 1, body: page(64, 64) })
    expect(core.cachedPages).toBe(1)
  })

  it('fails in-flight reads, waiters, prefetches and closes with PORT_CLOSED when the port is replaced', () => {
    const { core, sent, of } = live()
    core.handle({ type: 'window', id: 20, key, wires, first: 0, count: 64, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 100_000 })
    core.handle({ type: 'cell', id: 21, key, wires, row: 128, col: 0 })
    core.handle({ type: 'prefetch', id: 24, key, wires, first: 256, count: 64 })
    core.handle({ type: 'close', id: 22, generation: 1, resultIds: [99] })
    expect(core.pendingReads).toBe(3)
    const nextSent: PortRequest[] = []
    core.attach({ postMessage: message => { nextSent.push(message as PortRequest) } })
    expect(core.pendingReads).toBe(0)
    const closed = { code: 'PORT_CLOSED', message: 'The results connection is not open. Reload the workbench.' }
    expect(of(20)).toEqual([{ type: 'error', id: 20, ...closed }])
    expect(of(21)).toEqual([{ type: 'error', id: 21, ...closed }])
    expect(of(22)).toEqual([{ type: 'error', id: 22, ...closed }])
    expect(of(24)).toEqual([{ type: 'error', id: 24, ...closed }])
    // No cancels are sent to the new port for rids from the replaced port, and new requests on the new port work cleanly.
    expect(nextSent).toEqual([])
    expect(sent.filter(request => request.t === 'cancel')).toEqual([])
    core.handle({ type: 'window', id: 23, key, wires, first: 0, count: 16, colStart: 0, colEnd: 3, maxCellChars: 100, textBudget: 100_000 })
    expect(nextSent).toMatchObject([{ t: 'read', firstRow: 0, maxRows: 16 }])
    expect(core.pendingReads).toBe(1)
  })

  it('resolves overlapping cached pages and gaps accurately in O(log P)', () => {
    const { core, window, reads, answer } = fixture({ cachePages: 64 })
    // Request [0, 300): seed overlapping pages [0, 100), [50, 150), [120, 200) and a contained page [60, 90) that store() drops, plus [250, 300).
    const firstId = window(0, 300)
    const rid = reads()[0].rid
    core.receive({ t: 'page', rid, seq: 1, body: page(0, 100) })
    core.receive({ t: 'page', rid, seq: 2, body: page(50, 100) })
    core.receive({ t: 'page', rid, seq: 3, body: page(60, 30) }) // contained in [50, 150)
    core.receive({ t: 'page', rid, seq: 4, body: page(120, 80) })
    core.receive({ t: 'page', rid, seq: 5, body: page(250, 50) })
    core.receive({ t: 'end', rid, ok: true, result: { nextRow: 300, rowsAvailable: 300, complete: true, pages: 5, rows: 300 } })
    expect(core.cachedPages).toBe(4)
    // Window stops at the gap [200, 250): covered is 200 rows.
    const firstAnswer = answer(firstId)
    expect(firstAnswer?.type === 'window' && firstAnswer.count).toBe(200)
    // Missing ranges over [0, 350) find exact gaps [200, 250) and [300, 350).
    window(0, 350)
    expect(reads().slice(1).map(r => [r.firstRow, r.maxRows])).toEqual([[200, 50], [300, 50]])
    // Window inside the overlapping region [40, 190) serves directly from cache with no new read.
    const readsBefore = reads().length
    const hitId = window(40, 150, { colStart: 0, colEnd: 1 })
    expect(reads().length).toBe(readsBefore)
    const hit = answer(hitId)
    expect(hit?.type === 'window' && hit.count === 150 && hit.text[0] === '40' && hit.text[149] === '189').toBe(true)
  })
})
