import { describe, expect, it, vi } from 'vitest'
import { ResultClient, WindowCache, type PortMessageEvent, type RowWindow, type WindowLike, type WorkerLike } from '../src/renderer/src/results/ResultClient'
import { ResultsWorkerCore } from '../src/renderer/src/results/worker-core'
import { drawnRowCount } from '../src/renderer/src/grid/GridView'
import type { WorkerRequest, WorkerResponse } from '../src/renderer/src/results/worker-protocol'
import type { ApiResult, QueryResult, ResultDescriptor, ResultsDistinctResult, ResultsProfileResult } from '../src/shared/contracts'
import type { PortMessage, PortRequest } from '../src/shared/ipc/port-messages'
import type { LiveEvent, LiveSubscribeParams } from '../src/shared/live/schema'
import { columnViewBytes, encodePage } from '../src/shared/ipc/wire/pages'
import { manualTimers } from './fixtures/workbench'

const descriptor = (patch: Partial<ResultDescriptor> = {}): ResultDescriptor => ({
  generation: 1, resultId: 3, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: [{ name: 'n', dataType: 'int', wire: 'text', nullable: true }],
  rowsRead: 10, rowsStored: 10, rowsAvailable: 10, bytesStored: 100, truncatedCells: 0, state: 'complete', incomplete: false, ...patch
})

/** A worker running the real core; main's end of the port is `fromWorker` / `toWorker`. */
class FakeWorker implements WorkerLike {
  readonly listeners: { message: ((event: { data: WorkerResponse }) => void)[]; error: ((event: unknown) => void)[]; messageerror: ((event: unknown) => void)[] } = { message: [], error: [], messageerror: [] }
  readonly fromWorker: PortRequest[] = []
  readonly received: WorkerRequest[] = []
  readonly core = new ResultsWorkerCore({ post: message => queueMicrotask(() => { for (const listener of this.listeners.message) listener({ data: message }) }) })
  terminated = false
  postMessage(message: WorkerRequest): void {
    this.received.push(message)
    if (message.type === 'attach') this.core.attach({ postMessage: request => { this.fromWorker.push(request as PortRequest) } })
    else this.core.handle(message)
  }
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: never): void { (this.listeners[type] as unknown[]).push(listener) }
  terminate(): void { this.terminated = true }
  toWorker(message: PortMessage): void { this.core.receive(message) }
  crash(): void { for (const listener of this.listeners.error) listener(new Error('worker failed')) }
}

class FakeWindow implements WindowLike {
  readonly listeners = new Set<(event: PortMessageEvent) => void>()
  addEventListener(_type: 'message', listener: (event: PortMessageEvent) => void): void { this.listeners.add(listener) }
  removeEventListener(_type: 'message', listener: (event: PortMessageEvent) => void): void { this.listeners.delete(listener) }
  dispatch(event: PortMessageEvent): void { for (const listener of [...this.listeners]) listener(event) }
}

function fixture() {
  const workers: FakeWorker[] = []
  const window = new FakeWindow()
  let now = 0
  const api = { openResultsPort: vi.fn(async (): Promise<ApiResult<void>> => ({ ok: true, value: undefined })) }
  const scheduled: (() => void)[] = []
  const client = new ResultClient({ api, window, createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker }, now: () => now, schedule: callback => { scheduled.push(callback) } })
  const port = () => new MessageChannel().port1
  /** Main hands over the port as the preload does: a message from the page's own window carrying one port. */
  const handOver = () => window.dispatch({ source: window, data: { type: 'varia:results-port' }, ports: [port()] })
  const worker = () => workers.at(-1)!
  /** Main answers the worker's reads with 4-row pages of the numbers firstRow.. (or their `textOf`) and an end. */
  const serve = (rows = 10, textOf: (row: number) => string = String) => {
    for (const request of worker().fromWorker.splice(0)) {
      if (request.t !== 'read') continue
      let seq = 0
      for (let first = request.firstRow - request.firstRow % 4; first < Math.min(rows, request.firstRow + request.maxRows); first += 4) {
        const count = Math.min(4, rows - first)
        const body = encodePage({ resultId: request.resultId, firstRow: first, columns: [{ wire: 'text' }], rows: Array.from({ length: count }, (_, index) => [textOf(first + index)]) })
        worker().toWorker({ t: 'page', rid: request.rid, seq: ++seq, body: body.buffer as ArrayBuffer })
      }
      worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: { nextRow: rows, rowsAvailable: rows, complete: true, pages: seq, rows } })
    }
  }
  return { client, api, window, workers, worker, handOver, serve, scheduled, advance: (ms: number) => { now += ms }, flush: () => { for (const callback of scheduled.splice(0)) callback() } }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

describe('ResultClient', () => {
  it('accepts exactly one port from its own window while it waits for one', async () => {
    const { client, api, window, worker, handOver } = fixture()
    expect(api.openResultsPort).toHaveBeenCalledTimes(1)
    const ports = [new MessageChannel().port1]
    window.dispatch({ source: {}, data: { type: 'varia:results-port' }, ports })
    window.dispatch({ source: window, data: { type: 'other' }, ports })
    window.dispatch({ source: window, data: null, ports })
    window.dispatch({ source: window, data: { type: 'varia:results-port' }, ports: [...ports, new MessageChannel().port1] })
    expect(worker().received).toEqual([])
    handOver()
    await client.ready()
    expect(worker().received.map(message => message.type)).toEqual(['attach'])
    handOver()
    expect(worker().received).toHaveLength(1)
    client.dispose()
    expect(window.listeners.size).toBe(0)
    expect(worker().terminated).toBe(true)
  })

  it('reads windows through the worker and remembers recent ones', async () => {
    const { client, handOver, serve, worker } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const pending = handle.getWindow(2, 100)
    await settle()
    serve()
    const window = await pending
    expect([window.first, window.count, window.text]).toEqual([2, 8, ['2', '3', '4', '5', '6', '7', '8', '9']])
    expect(handle.peekWindow(2, 100)).toBe(window)
    expect(handle.peekWindow(0, 100)).toBeUndefined()
    expect(await handle.getWindow(20, 5)).toMatchObject({ count: 0, text: [] })
    expect(await handle.getCell(4, 0)).toEqual({ text: '4', isNull: false, truncated: false, error: false, formatted: false })
    // A value to open asks the worker to format it; '4' is a JSON number, so it formats as itself.
    expect(await handle.getCell(4, 0, { format: 'json' })).toEqual({ text: '4', isNull: false, truncated: false, error: false, formatted: true })
    expect(worker().received.filter(message => message.type === 'cell').map(message => message.type === 'cell' && message.format)).toEqual([undefined, 'json'])
  })

  it('hands on why the worker did not format a value', async () => {
    for (const [text, refused] of [['['.repeat(600) + ']'.repeat(600), 'depth'], [JSON.stringify(Array(900_000).fill(1)), 'size']] as const) {
      const { client, handOver, serve } = fixture()
      handOver()
      const cell = client.open(descriptor()).getCell(4, 0, { format: 'json' })
      await settle()
      serve(10, () => text)
      const answer = await cell
      expect({ ...answer, text: answer.text === text }).toEqual({ text: true, isNull: false, truncated: false, error: false, formatted: false, refused })
      client.dispose()
    }
  })

  it('fails pending requests when the worker fails, recreates it at most 3 times a minute, then gives up', async () => {
    const { client, api, workers, worker, handOver, advance } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const pending = handle.getWindow(0, 10)
    await settle()
    worker().crash()
    await expect(pending).rejects.toMatchObject({ code: 'RESULT_DECODER_FAILED' })
    expect(workers).toHaveLength(2)
    expect(workers[0].terminated).toBe(true)
    expect(api.openResultsPort).toHaveBeenCalledTimes(2)
    handOver()
    await client.ready()
    expect(worker().received.map(message => message.type)).toEqual(['attach'])
    worker().crash()
    advance(1000)
    worker().crash()
    expect(workers).toHaveLength(4)
    worker().crash()
    expect(workers).toHaveLength(4)
    expect(client.failed).toBe('Results cannot be displayed; reload the workbench.')
    await expect(handle.getWindow(0, 10)).rejects.toMatchObject({ code: 'RESULT_DECODER_FAILED', message: 'Results cannot be displayed; reload the workbench.' })
  })

  it('fails a request waiting for the port when the worker fails before receiving one', async () => {
    const { client, worker, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    const waiting = handle.getWindow(0, 4)
    worker().crash()
    await expect(waiting).rejects.toMatchObject({ code: 'RESULT_DECODER_FAILED' })
    handOver()
    const window = handle.getWindow(0, 4)
    await settle()
    serve()
    expect((await window).text).toEqual(['0', '1', '2', '3'])
  })

  it('marks results of an earlier generation lost and refuses to read them', async () => {
    const { client, worker, handOver, flush } = fixture()
    handOver()
    await client.ready()
    const handle = client.open(descriptor())
    const changes = vi.fn()
    handle.subscribe(changes)
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    worker().toWorker({ t: 'backend', generation: 2, status: 'starting' })
    await settle()
    flush()
    expect(handle.getSnapshot().state).toBe('lost')
    expect(changes).toHaveBeenCalledTimes(1)
    await expect(handle.getWindow(0, 5)).rejects.toMatchObject({ code: 'RESULT_UNAVAILABLE', message: 'These results are no longer available because the SQL backend restarted.' })
    expect(client.open(descriptor({ resultId: 4 })).getSnapshot().state).toBe('lost')
  })

  it('routes query events, coalesces snapshot notifications, and settles with the summary', async () => {
    const { client, worker, handOver, flush } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const events = vi.fn()
    const subscription = client.onQueryEvent('query-1', events)
    const opened = descriptor({ rowsRead: 0, rowsStored: 0, rowsAvailable: 0, state: 'open' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: opened } })
    await settle()
    const handle = client.open(opened)
    const changes = vi.fn()
    handle.subscribe(changes)
    for (const rows of [10, 20, 30]) worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 3, rowsRead: rows, rowsStored: rows, rowsAvailable: rows - 5, bytesStored: rows * 10 }] } })
    worker().toWorker({ t: 'query', queryId: 'other', event: { type: 'messages', messages: [{ text: 'elsewhere', kind: 'info' }] } })
    await settle()
    expect(events).toHaveBeenCalledTimes(4)
    expect(handle.getSnapshot()).toMatchObject({ rowsRead: 30, rowsAvailable: 25, state: 'open' })
    flush()
    expect(changes).toHaveBeenCalledTimes(1)
    // A set that stopped storing rows says why while the statement still reads, and the reason stays through later progress.
    const progress = (patch: object) => worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 3, rowsRead: 35, rowsStored: 30, rowsAvailable: 30, bytesStored: 300, ...patch }] } })
    progress({ truncated: 'queryBudget' })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ rowsRead: 35, rowsStored: 30, state: 'open', truncated: 'queryBudget' })
    progress({ rowsRead: 38 })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ rowsRead: 38, rowsStored: 30, state: 'open', truncated: 'queryBudget' })
    const summary = { resultSets: [descriptor({ rowsRead: 40, rowsStored: 40, rowsAvailable: 40, truncated: 'rowLimit' })] } as QueryResult
    client.applySummary(summary)
    expect(handle.getSnapshot()).toMatchObject({ rowsRead: 40, rowsAvailable: 40, state: 'complete', truncated: 'rowLimit' })
    subscription.dispose()
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'messages', messages: [{ text: 'late', kind: 'error' }] } })
    await settle()
    expect(events).toHaveBeenCalledTimes(6)
    const memory = vi.fn()
    const indexMemory = vi.fn()
    client.onMemory(memory)
    client.onMemory(indexMemory, 'index')
    worker().toWorker({ t: 'memory', feature: 'results', usedBytes: 5, globalBytes: 50, generation: 1, seq: 4 })
    worker().toWorker({ t: 'memory', feature: 'index', usedBytes: 10, globalBytes: 100, generation: 1, seq: 1 })
    await settle()
    expect(memory).toHaveBeenCalledWith({ usedBytes: 5, globalBytes: 50, generation: 1, seq: 4 })
    expect(memory).toHaveBeenCalledTimes(1)
    expect(indexMemory).toHaveBeenCalledExactlyOnceWith({ usedBytes: 10, globalBytes: 100, generation: 1, seq: 1 })
    worker().toWorker({ t: 'backend', generation: 1, status: 'restarting' })
    await settle()
    expect(indexMemory).toHaveBeenLastCalledWith({ usedBytes: 0, globalBytes: 0, generation: 0, seq: 0 })
    expect(memory).toHaveBeenLastCalledWith({ usedBytes: 0, globalBytes: 0, generation: 0, seq: 0 })
  })

  it('starts a result again under a new revision: its pages and windows go, and the grid reads its rows again', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const opened = descriptor({ residence: 'memory', revision: 0, rowsTotal: 10, truncated: 'queryBudget' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: opened } })
    await settle()
    const handle = client.open(opened)
    const first = handle.getWindow(0, 4)
    await settle()
    serve()
    expect((await first).count).toBe(4)
    // A sort view of the result, which the switch below ends with the old pages.
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    const viewRequest = worker().fromWorker.findLast(item => item.t === 'view')!
    worker().toWorker({ t: 'end', rid: viewRequest.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    expect(view.getSnapshot().state).toBe('complete')
    worker().fromWorker.splice(0)
    // The read is cached: asking again reads nothing.
    await handle.getWindow(0, 4)
    expect(worker().fromWorker.filter(request => request.t === 'read')).toHaveLength(0)
    // Switched to windowed (a misestimate): the counters start from the new descriptor, and the old pages go.
    const windowed = descriptor({ residence: 'remote', revision: 1, rowsTotal: 10, rowsStored: 0, bytesStored: 0, state: 'complete' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: windowed } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'remote', revision: 1, rowsTotal: 10, rowsStored: 0, rowsAvailable: 10, state: 'complete' })
    expect(handle.getSnapshot().truncated).toBeUndefined()
    expect(view.getSnapshot().state).toBe('released')
    expect(client.trackedViews).toBe(0)
    expect(worker().received.filter(message => message.type === 'revise')).toEqual([{ type: 'revise', key: { generation: 1, resultId: 3 } }])
    const again = handle.getWindow(0, 4, { viewer: 5 })
    await settle()
    const reads = worker().fromWorker.filter(request => request.t === 'read')
    expect(reads).toEqual([expect.objectContaining({ resultId: 3, firstRow: 0, viewer: 5 })])
    serve()
    expect((await again).count).toBe(4)
    // A window the worker answers from the old revision's rows while the switch is on its way is neither kept nor shown.
    const revisions = descriptor({ residence: 'remote', revision: 1, rowsTotal: 10, rowsStored: 0, bytesStored: 0, state: 'complete' })
    const late = handle.getWindow(0, 3)
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: { ...revisions, revision: 2, residence: 'memory', rowsStored: 0 } } })
    const stale = await late
    await settle()
    expect(handle.getSnapshot().revision).toBe(2)
    expect(stale.count).toBe(0)
    expect(handle.peekWindow(0, 3)).toBeUndefined()
    // A descriptor of an older revision changes nothing.
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.closed', descriptor: { ...opened, revision: 0, rowsStored: 10 } } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'memory', revision: 2, rowsStored: 0 })
  })

  it('revises a result whose summary arrives before its residence event', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const opened = descriptor({ residence: 'memory', revision: 0, rowsTotal: 10 })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: opened } })
    await settle()
    const handle = client.open(opened)
    const first = handle.getWindow(0, 4)
    await settle()
    serve()
    expect((await first).count).toBe(4)
    worker().fromWorker.splice(0)
    const windowed = descriptor({ residence: 'remote', revision: 1, rowsTotal: 10, rowsStored: 0, bytesStored: 0, state: 'complete' })
    client.applySummary({ resultSets: [windowed] } as QueryResult)
    await settle()
    expect(worker().received.filter(message => message.type === 'revise')).toEqual([{ type: 'revise', key: { generation: 1, resultId: 3 } }])
    expect(handle.peekWindow(0, 4)).toBeUndefined()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'remote', revision: 1, state: 'complete' })
    // The event that follows changes nothing more, and nor does a progress tick sent before the switch.
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: windowed } })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 3, rowsRead: 8, rowsStored: 8, rowsAvailable: 8, bytesStored: 900, truncated: 'queryBudget' }] } })
    await settle()
    expect(worker().received.filter(message => message.type === 'revise')).toHaveLength(1)
    expect(handle.getSnapshot()).toMatchObject({ residence: 'remote', revision: 1, rowsStored: 0, bytesStored: 0 })
    expect(handle.getSnapshot().truncated).toBeUndefined()
    // A load (a newer revision) counts its progress again.
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'resultSet.residence', descriptor: { ...windowed, revision: 2, residence: 'memory', state: 'open' } } })
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 3, rowsRead: 5, rowsStored: 5, rowsAvailable: 5, bytesStored: 500 }] } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'memory', revision: 2, rowsStored: 5, state: 'open' })
  })

  it('keeps the projected size of a windowed result only while it is windowed', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const windowed = descriptor({ residence: 'remote', revision: 1, rowsTotal: 5000, rowsRead: 5000, rowsStored: 0, rowsAvailable: 5000, bytesStored: 0, state: 'complete', projectedBytes: 4_000_000 })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: windowed } })
    await settle()
    const handle = client.open(windowed)
    expect(handle.getSnapshot().projectedBytes).toBe(4_000_000)
    // Loading into memory drops it: the result is no longer windowed.
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'resultSet.residence', descriptor: { ...windowed, revision: 2, residence: 'memory', rowsRead: 0, rowsAvailable: 0, state: 'open' } } })
    await settle()
    expect(handle.getSnapshot().projectedBytes).toBeUndefined()
  })
  it('keeps the rows a windowed result showed while it loads into memory, until the load completes', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const windowed = descriptor({ residence: 'remote', revision: 1, rowsTotal: 5000, rowsRead: 5000, rowsStored: 0, rowsAvailable: 5000, bytesStored: 0, state: 'complete' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: windowed } })
    await settle()
    const handle = client.open(windowed)
    expect(drawnRowCount(handle.getSnapshot())).toBe(5000)
    // The load's residence event starts the counters again: the grid still draws the 5,000 rows (loading past those read).
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'resultSet.residence', descriptor: { ...windowed, revision: 2, residence: 'memory', rowsRead: 0, rowsAvailable: 0, state: 'open' } } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'memory', revision: 2, rowsAvailable: 0, rowsExpected: 5000, state: 'open' })
    expect(drawnRowCount(handle.getSnapshot())).toBe(5000)
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: 3, rowsRead: 1200, rowsStored: 1200, rowsAvailable: 1200, bytesStored: 500 }] } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ rowsAvailable: 1200, rowsExpected: 5000 })
    expect(drawnRowCount(handle.getSnapshot())).toBe(5000)
    // A load stopped short (Maximum rows, the budget) draws only what it loaded once it completes.
    worker().toWorker({ t: 'query', queryId: 'query-2', event: { type: 'resultSet.closed', descriptor: { ...windowed, revision: 2, residence: 'memory', rowsRead: 3000, rowsStored: 3000, rowsAvailable: 3000, state: 'complete' } } })
    await settle()
    expect(handle.getSnapshot().rowsExpected).toBeUndefined()
    expect(drawnRowCount(handle.getSnapshot())).toBe(3000)
    // A load refused part way switches back to windowed: nothing is expected of it any more.
    worker().toWorker({ t: 'query', queryId: 'query-3', event: { type: 'resultSet.residence', descriptor: { ...windowed, revision: 3, residence: 'memory', rowsRead: 0, rowsAvailable: 0, state: 'open' } } })
    worker().toWorker({ t: 'query', queryId: 'query-3', event: { type: 'resultSet.residence', descriptor: { ...windowed, revision: 4 } } })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ residence: 'remote', revision: 4, rowsAvailable: 5000 })
    expect(handle.getSnapshot().rowsExpected).toBeUndefined()
  })

  it('keeps no expected rows when a result switches from memory to windowed', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const opened = descriptor({ residence: 'memory', revision: 0, rowsTotal: 10, rowsAvailable: 8, state: 'open' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: opened } })
    await settle()
    const handle = client.open(opened)
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: { ...opened, revision: 1, residence: 'remote', rowsAvailable: 0, rowsStored: 0 } } })
    await settle()
    expect(handle.getSnapshot().rowsExpected).toBeUndefined()
  })

  it('closes a view exactly once if aborted between the worker posting it and the client receiving it', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const abort = new AbortController()
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }], { signal: abort.signal })
    await settle()
    const request = worker().fromWorker.find(item => item.t === 'view')!
    worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: { viewId: 7, rows: 10, baseRows: 10, complete: true, approximate: false } })
    // FakeWorker delivers the reply in a microtask. Its core has already forgotten the request.
    abort.abort()
    await expect(sorting).rejects.toMatchObject({ name: 'AbortError' })
    await settle()
    const closes = worker().fromWorker.filter(item => item.t === 'viewClose')
    expect(closes).toMatchObject([{ generation: 1, resultId: 3, viewIds: [7] }])
    worker().toWorker({ t: 'end', rid: closes[0].rid, ok: true, result: { closed: 1 } })
    expect(client.trackedViews).toBe(0)
    expect(handle.getSnapshot().state).toBe('complete')
    client.dispose()
  })

  it.each([true, false])('retires the previous view only when a cancelled replacement succeeded (%s)', async success => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const keys = [{ column: 0, descending: true, mode: 'value' as const }]
    const first = handle.sort(keys)
    await settle()
    const original = worker().fromWorker.findLast(item => item.t === 'view')!
    const result = { viewId: 4, rows: 10, baseRows: 10, complete: true, approximate: false }
    worker().toWorker({ t: 'end', rid: original.rid, ok: true, result })
    const previous = await first
    const abort = new AbortController()
    const replacement = handle.sort(keys, { replaces: previous, signal: abort.signal })
    await settle()
    const request = worker().fromWorker.findLast(item => item.t === 'view')!
    abort.abort()
    await expect(replacement).rejects.toMatchObject({ name: 'AbortError' })
    await settle()
    expect(worker().fromWorker.at(-1)).toMatchObject({ t: 'cancel', rid: request.rid })
    if (success) worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: { ...result, viewId: 7 } })
    else worker().toWorker({ t: 'end', rid: request.rid, ok: false, code: 'CANCELLED', message: 'Canceled' })
    await settle()
    const closes = worker().fromWorker.filter(item => item.t === 'viewClose')
    expect(closes).toMatchObject(success ? [{ viewIds: [7] }] : [])
    expect(previous.getSnapshot().state).toBe(success ? 'released' : 'complete')
    expect(client.trackedViews).toBe(success ? 0 : 1)
    client.dispose()
  })

  it('does not keep a view whose sort was answered after its result switched residence', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const opened = descriptor({ residence: 'memory', revision: 0, rowsTotal: 10, state: 'open' })
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.opened', descriptor: opened } })
    await settle()
    const handle = client.open(opened)
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    const viewRequest = worker().fromWorker.findLast(item => item.t === 'view')!
    // The backend's switch drops the result's views, and its event can be written before the sort's answer.
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: descriptor({ residence: 'remote', revision: 1, rowsTotal: 10, rowsStored: 0, bytesStored: 0, state: 'open' }) } })
    await settle()
    worker().toWorker({ t: 'end', rid: viewRequest.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    expect(view.getSnapshot().state).toBe('released')
    expect(client.trackedViews).toBe(0)
    // The backend is asked to close it (harmless if the switch dropped it), and nothing reads its rows.
    await settle()
    expect(worker().received.filter(message => message.type === 'viewClose').map(message => message.type === 'viewClose' && message.viewIds)).toEqual([[2]])
    await expect(view.getWindow(0, 4)).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
    expect(worker().fromWorker.filter(request => request.t === 'read')).toEqual([])
  })

  it('leaves memory to the backend\'s events after a close, and reports none once a new backend replaces the old one', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    await settle()
    const memory = vi.fn()
    client.onMemory(memory)
    // The backend sends its fall as an event before the answer; an answer arriving after it must not undo it.
    const closing = client.open(descriptor()).close()
    await settle()
    expect(worker().fromWorker.find(request => request.t === 'close')).toMatchObject({ rid: 1, resultIds: [3] })
    worker().toWorker({ t: 'memory', feature: 'results', usedBytes: 1000, globalBytes: 5000, generation: 1, seq: 2 })
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { closed: 1, usedBytes: 1234 } })
    await closing
    expect(memory).toHaveBeenLastCalledWith({ usedBytes: 1000, globalBytes: 5000, generation: 1, seq: 2 })
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    expect(memory).toHaveBeenLastCalledWith({ usedBytes: 0, globalBytes: 0, generation: 2, seq: 0 })
    expect(memory).toHaveBeenCalledTimes(2)
  })

  it('closes results in the backend and refuses to read them afterwards', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const closing = handle.close()
    await settle()
    const close = worker().fromWorker.find(request => request.t === 'close')
    expect(close).toEqual({ t: 'close', rid: 1, generation: 1, resultIds: [3] })
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { closed: 1, usedBytes: 0 } })
    await closing
    expect(handle.getSnapshot().state).toBe('released')
    await expect(handle.getWindow(0, 5)).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
  })

  it('forgets released results and their windows, and every result of an earlier generation', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handles = [3, 4, 5].map(resultId => client.open(descriptor({ resultId })))
    const pending = handles[0].getWindow(0, 10)
    await settle()
    serve()
    await pending
    expect(handles[0].peekWindow(0, 10)).toBeDefined()
    expect(client.trackedResults).toBe(3)
    const released = vi.fn(), releaseSubscription = client.onRelease(released)
    const closing = client.release([handles[0].key, handles[1].key])
    expect(released).toHaveBeenCalledWith([handles[0].key, handles[1].key])
    releaseSubscription.dispose()
    await settle()
    worker().toWorker({ t: 'end', rid: worker().fromWorker.find(request => request.t === 'close')!.rid, ok: true, result: { closed: 2, usedBytes: 0 } })
    await closing
    expect(client.trackedResults).toBe(1)
    expect(handles[0].getSnapshot().state).toBe('released')
    expect(handles[0].peekWindow(0, 10)).toBeUndefined()
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    expect(client.trackedResults).toBe(0)
    expect(handles[2].getSnapshot().state).toBe('lost')
    client.open(descriptor({ resultId: 6 }))
    expect(client.trackedResults).toBe(0)
  })

  it('leaves a released result released when its residence event arrives late', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor({ resultId: 3 }))
    const closing = client.release([handle.key])
    await settle()
    worker().toWorker({ t: 'end', rid: worker().fromWorker.find(request => request.t === 'close')!.rid, ok: true, result: { closed: 1, usedBytes: 0 } })
    await closing
    expect(client.trackedResults).toBe(0)
    worker().toWorker({ t: 'query', queryId: 'query-1', event: { type: 'resultSet.residence', descriptor: { ...descriptor({ resultId: 3 }), revision: 1, residence: 'remote', rowsStored: 0 } } })
    await settle()
    expect(client.trackedResults).toBe(0)
    expect(handle.getSnapshot().state).toBe('released')
  })

  it('identifies the rows of a result, reads and finds identities by view position, and refuses bad arguments in the page', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const answer = async (t: string, result: unknown) => {
      await settle()
      const request = worker().fromWorker.findLast(item => item.t === t)!
      worker().toWorker({ t: 'end', rid: request.rid, ok: true, result } as never)
      return request
    }
    const identifying = handle.identify('auto')
    expect(await answer('identify', { column: 1, unique: true, approximate: false, rows: 10 })).toMatchObject({ t: 'identify', generation: 1, resultId: 3, by: 'auto' })
    expect(await identifying).toEqual({ column: 1, unique: true, approximate: false, rows: 10 })
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await answer('view', { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false })
    const view = await sorting
    const reading = view.rowIds(4, 2)
    expect(await answer('rowIds', { firstRow: 4, ids: [11, 12], rows: 10 })).toMatchObject({ resultId: 3, firstRow: 4, count: 2, viewId: 2 })
    expect((await reading).ids).toEqual([11, 12])
    const finding = view.findRows([12])
    expect(await answer('findRows', { positions: [5], marks: [0], truncated: false, rows: 10 })).toMatchObject({ resultId: 3, ids: [12], viewId: 2 })
    expect((await finding).positions).toEqual([5])
    // A comparison seek goes by the view's positions, in either form, and answers what main sent.
    const seeking = view.diffSeek({ from: -1, direction: 'previous' })
    expect(await answer('diffSeek', { row: 9, column: 1, index: 4, total: 4, rows: 10 })).toMatchObject({ t: 'diffSeek', resultId: 3, viewId: 2, from: -1, direction: 'previous' })
    expect(await seeking).toEqual({ row: 9, column: 1, index: 4, total: 4, rows: 10 })
    const partnering = handle.diffSeek({ partnerOf: 3 })
    const partnerRequest = await answer('diffSeek', { hidden: true })
    expect(partnerRequest).toMatchObject({ t: 'diffSeek', resultId: 3, partnerOf: 3 })
    expect(partnerRequest).not.toHaveProperty('viewId')
    expect(partnerRequest).not.toHaveProperty('from')
    expect(await partnering).toEqual({ hidden: true })
    // A view identifies its result: identities belong to the result, whatever order shows it.
    const again = view.identify('row')
    const sent = await answer('identify', { column: -1, unique: true, approximate: false, rows: 10 })
    expect(sent).not.toHaveProperty('viewId')
    await again
    const before = worker().fromWorker.length
    await expect(handle.identify('column')).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.identify('column', { column: 99 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.findRows([])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.findRows([-1])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.rowIds(-1, 1)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(await handle.rowIds(0, 0)).toMatchObject({ ids: [] })
    // A comparison seek: a position from -1 and a direction, or a partner's position; nothing else reaches the port.
    await expect(handle.diffSeek({ from: -2, direction: 'next' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diffSeek({ from: 0.5, direction: 'next' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diffSeek({ from: 0, direction: 'up' as never })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diffSeek({ partnerOf: -1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(worker().fromWorker.length).toBe(before)
    // A diff compares this result with another of the same generation, by result even through a view.
    const other = client.open(descriptor({ resultId: 4 }))
    await expect(handle.diff(handle)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diff(other, { context: 101 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diff(client.open(descriptor({ generation: 2, resultId: 4 })))).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    // A layout is unified or entry; a replaced comparison is another result of the same generation than either input.
    await expect(handle.diff(other, { layout: 'rows' as never })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diff(other, { replaces: handle })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diff(other, { replaces: other })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.diff(other, { replaces: client.open(descriptor({ generation: 2, resultId: 8, kind: 'diff' })) })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(worker().fromWorker.length).toBe(before)
    const comparing = view.diff(other, { exact: true, context: -1 })
    const diffAnswer = { descriptor: descriptor({ resultId: 9, kind: 'diff' }), match: { mode: 'rows', columns: [] }, same: 0, changed: 0, added: 10, removed: 10, soft: 0, approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'unified' }
    expect(await answer('diff', diffAnswer)).toMatchObject({ t: 'diff', generation: 1, resultId: 3, right: 4, exact: true, context: -1 })
    expect(await comparing).toEqual(diffAnswer)
    // The layout and the replaced comparison reach the port by result id.
    const replacing = handle.diff(other, { layout: 'entry', replaces: client.open(descriptor({ resultId: 8, kind: 'diff' })) })
    expect(await answer('diff', { ...diffAnswer, layout: 'entry' })).toMatchObject({ t: 'diff', resultId: 3, right: 4, layout: 'entry', replaces: 8 })
    expect(await replacing).toMatchObject({ layout: 'entry' })
    // A diff given up whose answer comes anyway is closed, and the page stops waiting for it once the worker says so.
    const abort = new AbortController()
    const dropped = handle.diff(other, { signal: abort.signal })
    await settle()
    const asked = worker().fromWorker.findLast(item => item.t === 'diff')!
    abort.abort()
    await expect(dropped).rejects.toMatchObject({ name: 'AbortError' })
    worker().toWorker({ t: 'end', rid: asked.rid, ok: true, result: { ...diffAnswer, descriptor: descriptor({ resultId: 10, kind: 'diff' }) } } as never)
    await settle()
    expect(worker().fromWorker.findLast(item => item.t === 'close')).toMatchObject({ generation: 1, resultIds: [10] })
    expect((client as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0)
    // A pivot names distinct row columns of the result, a column group apart from them and 1 to 16 values; it reads through a view.
    const pivotBefore = worker().fromWorker.length
    for (const spec of [
      { rows: [0, 0], values: [{ aggregate: 'count' as const }] },
      { rows: [99], values: [{ aggregate: 'count' as const }] },
      { rows: [0], column: 0, values: [{ aggregate: 'count' as const }] },
      { rows: [0], values: [] },
      { rows: [0], values: [{ aggregate: 'sum' as const }] },
      { rows: [0], values: [{ aggregate: 'max' as const, column: -1 }] },
      { rows: [0, 1, 2, 3, 4, 5, 6, 7, 8], values: [{ aggregate: 'count' as const }] },
      { rows: [], values: Array.from({ length: 17 }, () => ({ aggregate: 'count' as const })) }
    ]) await expect(handle.pivot(spec)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    // A transposed grid is drawn from its result: neither a result nor a view can be asked for a stored one.
    expect(handle).not.toHaveProperty('transpose')
    expect(view).not.toHaveProperty('transpose')
    expect(worker().fromWorker.length).toBe(pivotBefore)
    const pivoting = view.pivot({ rows: [], column: 0, values: [{ aggregate: 'max', column: 0 }] })
    const pivotAnswer = { descriptor: descriptor({ resultId: 11, kind: 'pivot' }), rows: 10, rowGroups: 2, columnGroups: 3, approximate: false }
    expect(await answer('pivot', pivotAnswer)).toMatchObject({ t: 'pivot', generation: 1, resultId: 3, rows: [], column: 0, values: [{ aggregate: 'max', column: 0 }], viewId: 2 })
    expect(await pivoting).toEqual(pivotAnswer)
    // A pivot given up whose answer comes anyway is closed.
    const giveUp = new AbortController()
    const abandoned = handle.pivot({ rows: [0], values: [{ aggregate: 'count' }] }, { signal: giveUp.signal })
    await settle()
    const pivotAsked = worker().fromWorker.findLast(item => item.t === 'pivot')!
    giveUp.abort()
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    worker().toWorker({ t: 'end', rid: pivotAsked.rid, ok: true, result: { ...pivotAnswer, descriptor: descriptor({ resultId: 12, kind: 'pivot' }) } } as never)
    await settle()
    expect(worker().fromWorker.findLast(item => item.t === 'close')).toMatchObject({ generation: 1, resultIds: [12] })
  })

  it('sorts a result into a view read by position, replaces and closes views, and drops them with their result', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const answerView = async (viewId: number, approximate = false) => {
      await settle()
      const request = worker().fromWorker.findLast(item => item.t === 'view')!
      worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: { viewId, rows: 10, baseRows: 60, complete: true, approximate } })
      return request
    }
    // The backend's op.progress reaches the caller's listener while the sort runs, through main and the worker.
    const reported: unknown[] = []
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }], { onProgress: (phase, percent) => { reported.push([phase, percent]) } })
    await settle()
    const building = worker().fromWorker.findLast(item => item.t === 'view')!
    worker().toWorker({ t: 'progress', rid: building.rid, phase: 'keys', percent: 40 })
    worker().toWorker({ t: 'progress', rid: building.rid, phase: 'identify' })
    await settle()
    expect(reported).toEqual([['keys', 40], ['identify', undefined]])
    expect(await answerView(2)).toMatchObject({ t: 'view', generation: 1, resultId: 3, sort: [{ column: 0, descending: true, mode: 'value' }] })
    const view = await sorting
    expect([view.viewId, view.rows, view.baseRows, view.complete, view.approximate, view.base === handle]).toEqual([2, 10, 60, true, false, true])
    expect(view.getSnapshot()).toMatchObject({ rowsAvailable: 10, state: 'complete' })
    expect(client.trackedViews).toBe(1)
    const pending = view.getWindow(0, 4)
    await settle()
    expect(worker().fromWorker.at(-1)).toMatchObject({ t: 'read', resultId: 3, viewId: 2 })
    serve()
    expect((await pending).count).toBe(4)
    expect(view.peekWindow(0, 4)).toBeDefined()
    expect(handle.peekWindow(0, 4)).toBeUndefined()
    // A view's sort sorts its result again, replacing the view, which then reports itself released.
    const resorting = view.sort([{ column: 0, descending: false, mode: 'chars' }], { replaces: view })
    expect(await answerView(5, true)).toMatchObject({ replaces: 2 })
    const next = await resorting
    expect([next.viewId, next.approximate, next.base === handle]).toEqual([5, true, true])
    expect(view.getSnapshot().state).toBe('released')
    expect(view.peekWindow(0, 4)).toBeUndefined()
    await expect(view.getWindow(0, 4)).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
    expect(client.trackedViews).toBe(1)
    const closing = next.close()
    await settle()
    const close = worker().fromWorker.findLast(item => item.t === 'viewClose')!
    expect(close).toMatchObject({ generation: 1, resultId: 3, viewIds: [5] })
    worker().toWorker({ t: 'end', rid: close.rid, ok: true, result: { closed: 1 } })
    await closing
    expect([client.trackedViews, next.getSnapshot().state]).toEqual([0, 'released'])
    // Refused before the port: no key, a repeated column, a column the result lacks.
    await expect(handle.sort([])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.sort([{ column: 0, descending: false, mode: 'value' }, { column: 0, descending: true, mode: 'value' }])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.sort([{ column: 1, descending: false, mode: 'value' }])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.sort([], { filters: [{ op: 'in', column: 1, rows: [0] }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.sort([], { filters: [{ op: 'duplicates', columns: [0, 0] }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    // A kind filter: 1 to 4 distinct kinds, refused before the port otherwise.
    await expect(handle.sort([], { filters: [{ op: 'kind', kinds: ['added', 'added'] }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.sort([], { filters: [{ op: 'kind', kinds: [] }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    // A filtered view with no keys: the filters reach the worker, and the view holds them resolved.
    const filtering = handle.sort([], { filters: [{ op: 'between', column: 0, cells: { ranges: [[0, 3]] } }] })
    await settle()
    const asked = worker().fromWorker.findLast(item => item.t === 'view')!
    expect(asked).toMatchObject({ sort: [], filters: [{ op: 'between', column: 0, cells: { ranges: [[0, 3]] } }] })
    worker().toWorker({ t: 'end', rid: asked.rid, ok: true, result: { viewId: 7, rows: 2, baseRows: 2, complete: true, approximate: false, filters: [{ op: 'between', column: 0, rows: [0, 2], nulls: false }] } })
    const filteredView = await filtering
    expect([filteredView.rows, filteredView.filters]).toEqual([2, [{ op: 'between', column: 0, rows: [0, 2], nulls: false }]])
    expect(view.filters).toEqual([])
    void filteredView.close()
    // Keep Selected Rows names no column for the result to have: it goes as asked and comes back as rows.
    const keeping = handle.sort([], { filters: [{ op: 'keepRows', cells: { ranges: [[0, 2]] } }] })
    await settle()
    const kept = worker().fromWorker.findLast(item => item.t === 'view')!
    expect(kept).toMatchObject({ sort: [], filters: [{ op: 'keepRows', cells: { ranges: [[0, 2]] } }] })
    worker().toWorker({ t: 'end', rid: kept.rid, ok: true, result: { viewId: 9, rows: 2, baseRows: 2, complete: true, approximate: false, filters: [{ op: 'keepRows', rows: [0, 1] }] } })
    const keptView = await keeping
    expect([keptView.rows, keptView.filters]).toEqual([2, [{ op: 'keepRows', rows: [0, 1] }]])
    void keptView.close()
    // Views go with their result: released with it, or lost with its backend.
    const third = handle.sort([{ column: 0, descending: false, mode: 'bytes' }])
    await answerView(6)
    const last = await third
    void client.release([handle.key])
    expect([client.trackedViews, last.getSnapshot().state]).toEqual([0, 'released'])
    const other = client.open(descriptor({ resultId: 4 }))
    const fourth = other.sort([{ column: 0, descending: false, mode: 'value' }])
    await answerView(1)
    const lostView = await fourth
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    expect([client.trackedViews, lostView.getSnapshot().state]).toEqual([0, 'lost'])
  })

  it('searches a result or its view in the backend, bounding the request before the port, and stops on abort', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const result = { rows: 10, total: 1, first: 0, matchRows: [3], matchColumns: [0], complete: true, approximate: false }
    const searching = handle.search('4', 0, { maxMatches: 50_000 })
    await settle()
    const request = worker().fromWorker.findLast(item => item.t === 'search')!
    expect(request).toMatchObject({ t: 'search', generation: 1, resultId: 3, text: '4', fromRow: 0, maxMatches: 10_000 })
    worker().toWorker({ t: 'end', rid: request.rid, ok: true, result })
    expect(await searching).toEqual(result)
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    worker().toWorker({ t: 'end', rid: worker().fromWorker.findLast(item => item.t === 'view')!.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    const backward = view.search('4', 7, { backward: true, maxMatches: 5 })
    await settle()
    const viewed = worker().fromWorker.findLast(item => item.t === 'search')!
    expect(viewed).toMatchObject({ resultId: 3, viewId: 2, fromRow: 7, backward: true, maxMatches: 5 })
    worker().toWorker({ t: 'end', rid: viewed.rid, ok: true, result })
    await backward
    // Refused before the port: no text, too long a text, a bad row.
    await expect(handle.search('', 0)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.search('x'.repeat(1025), 0)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.search('x', -1)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    const abort = new AbortController()
    const stopped = handle.search('4', 0, { signal: abort.signal })
    await settle()
    const running = worker().fromWorker.findLast(item => item.t === 'search')!
    abort.abort()
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker().fromWorker.at(-1)).toEqual({ t: 'cancel', rid: running.rid })
  })
  it('profiles a result or its view in the backend and refuses columns the result lacks before the port', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const answer = async (result: unknown) => {
      await settle()
      const request = worker().fromWorker.findLast(item => item.t === 'profile')!
      worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: result as ResultsProfileResult })
      return request
    }
    const result = { rows: 10, complete: true, rowBytes: { min: 1, max: 9, average: 5, exact: false }, columns: [{ column: 0, values: 9, nulls: 1, distinct: 9, distinctExact: true, min: '1', max: '9', approximate: false }] }
    const profiling = handle.profile([0])
    expect(await answer(result)).toMatchObject({ t: 'profile', generation: 1, resultId: 3, columns: [0] })
    expect(await profiling).toEqual(result)
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    const sort = worker().fromWorker.findLast(item => item.t === 'view')!
    worker().toWorker({ t: 'end', rid: sort.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    const viewed = view.profile([])
    expect(await answer({ rows: 10, complete: true, columns: [] })).toMatchObject({ t: 'profile', resultId: 3, columns: [], viewId: 2 })
    expect((await viewed).columns).toEqual([])
    await expect(handle.profile([1])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.profile([0, 0])).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  })

  it('keeps a column\'s distinct snapshot, reads, ticks and closes it through its result, and refuses bad requests before the port', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    const handle = client.open(descriptor())
    const answer = async (t: string, result: unknown) => {
      await settle()
      const request = worker().fromWorker.findLast(item => item.t === t)!
      worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: result as ResultsDistinctResult })
      return request
    }
    const summary = { snapshotId: 9, rows: 10, complete: true, nulls: 2, distinct: 2, approximate: false, checked: 2, nullsChecked: true }
    const opening = handle.distinct(0)
    expect(await answer('distinct', summary)).toEqual({ t: 'distinct', rid: expect.any(Number), generation: 1, resultId: 3, column: 0 })
    const list = await opening
    expect(list).toMatchObject({ generation: 1, resultId: 3, snapshotId: 9, column: 0, summary })
    const window = { total: 2, offset: 0, checked: 2, nullsChecked: true, values: [{ group: 0, row: 0, text: 'a', count: 5, checked: true }, { group: 1, row: 4, text: 'b', count: 3, checked: true }] }
    const reading = list.read({ order: 'value', offset: 0, count: 128, search: 'b' })
    expect(await answer('distinctRead', window)).toEqual({ t: 'distinctRead', rid: expect.any(Number), generation: 1, resultId: 3, snapshotId: 9, order: 'value', offset: 0, count: 128, search: 'b' })
    expect(await reading).toEqual(window)
    const ticking = list.tick({ checked: false, all: true, search: 'b', nulls: false })
    expect(await answer('distinctTick', { checked: 1, nullsChecked: false })).toEqual({ t: 'distinctTick', rid: expect.any(Number), generation: 1, resultId: 3, snapshotId: 9, checked: false, all: true, search: 'b', nulls: false })
    expect(await ticking).toEqual({ checked: 1, nullsChecked: false })
    // A snapshot read through a view belongs to the result: it outlives the view, and its requests name no view.
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    const sort = worker().fromWorker.findLast(item => item.t === 'view')!
    worker().toWorker({ t: 'end', rid: sort.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    const viewed = view.distinct(0, { kept: view })
    expect(await answer('distinct', { ...summary, snapshotId: 10 })).toMatchObject({ t: 'distinct', resultId: 3, column: 0, viewId: 2, keptViewId: 2 })
    const fromView = await viewed
    const closingView = view.close()
    await answer('viewClose', { closed: 1 })
    await closingView
    const after = fromView.read({ order: 'count', offset: 128, count: 1 })
    expect(await answer('distinctRead', { ...window, offset: 128, total: 2, values: [] })).not.toHaveProperty('viewId')
    expect((await after).values).toEqual([])
    const closing = list.close()
    expect(await answer('distinctClose', { closed: 1 })).toEqual({ t: 'distinctClose', rid: expect.any(Number), generation: 1, resultId: 3, snapshotIds: [9] })
    await closing
    const closes = worker().fromWorker.filter(item => item.t === 'distinctClose').length
    await list.close()
    expect(worker().fromWorker.filter(item => item.t === 'distinctClose').length).toBe(closes)
    // A snapshot answered after its open was given up (the cancel crossed the answer) is closed, not left in the backend.
    const abort = new AbortController()
    const given = handle.distinct(0, { signal: abort.signal })
    await settle()
    const asked = worker().fromWorker.findLast(item => item.t === 'distinct')!
    abort.abort()
    await expect(given).rejects.toMatchObject({ name: 'AbortError' })
    await settle()
    expect(worker().fromWorker.at(-1)).toEqual({ t: 'cancel', rid: asked.rid })
    worker().toWorker({ t: 'end', rid: asked.rid, ok: true, result: { ...summary, snapshotId: 11 } })
    await settle()
    expect(worker().fromWorker.at(-1)).toEqual({ t: 'distinctClose', rid: expect.any(Number), generation: 1, resultId: 3, snapshotIds: [11] })
    // Refused before the port: a column the result lacks, a kept handle that is no view, and windows or ticks out of bounds.
    await expect(handle.distinct(0, { kept: handle })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(handle.distinct(1)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.read({ order: 'count', offset: 0, count: 513 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.read({ order: 'count', offset: -1, count: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.read({ order: 'random' as 'count', offset: 0, count: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.read({ order: 'count', offset: 0, count: 1, search: '' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.tick({ checked: true })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.tick({ checked: true, all: true, groups: [1] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.tick({ checked: true, groups: [1], search: 'x' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(fromView.tick({ checked: true, groups: Array.from({ length: 513 }, (_, at) => at) })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    // A groups filter goes to the backend as it was asked, without what a view said of it.
    const filtering = handle.sort([], { filters: [{ op: 'groups', column: 0, snapshotId: 10, keep: true, values: 1, nulls: false, row: 4, digest: 'd'.repeat(32) } as never] })
    await settle()
    expect(worker().fromWorker.findLast(item => item.t === 'view')).toMatchObject({ filters: [{ op: 'groups', column: 0, snapshotId: 10 }] })
    expect(worker().fromWorker.findLast(item => item.t === 'view')!.filters?.[0]).not.toHaveProperty('keep')
    void filtering.catch(() => undefined)
  })

  it('bounds the text of the windows a result remembers', async () => {
    const workers: FakeWorker[] = []
    const window = new FakeWindow()
    const client = new ResultClient({ api: { openResultsPort: async () => ({ ok: true, value: undefined }) }, window, createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker }, windowCache: { units: 12 } })
    window.dispatch({ source: window, data: { type: 'varia:results-port' }, ports: [new MessageChannel().port1] })
    await client.ready()
    const handle = client.open(descriptor())
    for (const first of [0, 4, 8]) {
      const pending = handle.getWindow(first, 4)
      await settle()
      for (const request of workers[0].fromWorker.splice(0)) {
        if (request.t !== 'read') continue
        const body = encodePage({ resultId: 3, firstRow: request.firstRow, columns: [{ wire: 'text' }], rows: Array.from({ length: request.maxRows }, (_, index) => ['row ' + (request.firstRow + index)]) })
        workers[0].toWorker({ t: 'page', rid: request.rid, seq: 1, body: body.buffer as ArrayBuffer })
        workers[0].toWorker({ t: 'end', rid: request.rid, ok: true, result: { nextRow: request.firstRow + request.maxRows, rowsAvailable: 10, complete: true, pages: 1, rows: request.maxRows } })
      }
      await pending
    }
    // Each 4-row window holds 20 characters: only the latest stays.
    expect([0, 4, 8].map(first => handle.peekWindow(first, 4) !== undefined)).toEqual([false, false, true])
  })

  it('bounds admission before attachment and withdraws queued windows on hide without using a slot', async () => {
    const { client, worker, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    const first = new AbortController(), hidden = new AbortController()
    const occupied = Array.from({ length: 16 }, (_, i) => handle.getWindow(0, 1, { viewer: i + 1, signal: i === 0 ? first.signal : undefined }))
    const pending = Promise.allSettled(occupied)
    const obsolete = handle.getWindow(1, 1, { viewer: 17, signal: hidden.signal })
    const next = handle.getWindow(2, 1, { viewer: 18 })
    expect(client.windowsInFlight).toBe(16)
    hidden.abort()
    await expect(obsolete).rejects.toMatchObject({ name: 'AbortError' })
    first.abort()
    await settle()
    expect(client.windowsInFlight).toBe(16)
    handOver()
    await settle()
    const posted = worker().received.filter(r => r.type === 'window')
    expect(posted.map(r => r.viewer)).toEqual(Array.from({ length: 16 }, (_, i) => i === 15 ? 18 : i + 2))
    serve()
    expect((await pending).filter(item => item.status === 'rejected')).toHaveLength(1)
    expect((await next).first).toBe(2)
    expect(client.windowsInFlight).toBe(0)
    client.dispose()
  })

  it('holds prefetch slots through the worker response, shares them with ring tiles and promotes visible work', async () => {
    const { client, worker, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    handOver()
    const reads = Array.from({ length: 5 }, () => new AbortController())
    for (const controller of reads) handle.prefetch(0, 4, controller.signal)
    const grid = {}, tile = new AbortController()
    const ring = handle.getWindow(0, 4, { grid, viewer: 9, speculative: true, signal: tile.signal })
    const visible = handle.getWindow(0, 4, { grid, viewer: 8 })
    await settle()
    const posts = () => worker().received.filter(r => r.type === 'window' || r.type === 'prefetch')
    expect(posts().map(r => r.type)).toEqual(['prefetch', 'prefetch', 'prefetch', 'prefetch', 'window'])
    expect(client.windowsInFlight).toBe(1)
    handle.promoteWindow!(grid, tile.signal)
    await settle()
    expect(posts().at(-1)).toMatchObject({ type: 'window', viewer: 9 })
    expect(posts().at(-1)).not.toHaveProperty('grid')
    expect(posts().at(-1)).not.toHaveProperty('speculative')
    expect(client.windowsInFlight).toBe(2)
    expect(worker().fromWorker.filter(r => r.t === 'read')).toHaveLength(1)
    reads[0].abort()
    await settle()
    expect(posts().filter(r => r.type === 'prefetch')).toHaveLength(5)
    expect(worker().fromWorker.filter(r => r.t === 'cancel')).toHaveLength(0)
    serve()
    await Promise.all([ring, visible])
    await settle()
    expect((await client.stats()).inflight).toBe(0)
    client.dispose()
  })

  it('limits automatic details separately and captures profile and selection inputs before waiting', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const blockers = new AbortController()
    const parts: { rows: [number, number][]; columns: [number, number][] }[] = [{ rows: [[0, 5]], columns: [[0, 0]] }]
    const options = { rotated: true, maxScanCells: 60 }
    const columns = [0]
    const pending = Promise.allSettled([
      handle.rowBytes(0, 10, blockers.signal), handle.measure(0, 10, 0, 1, blockers.signal),
      handle.profile([], blockers.signal), handle.profile([0], blockers.signal),
      handle.profile(columns), handle.selectionStats(parts, options)
    ])
    columns[0] = 10
    parts[0].rows[0][1] = 99
    options.rotated = false
    options.maxScanCells = 1
    const visible = handle.getWindow(0, 1)
    await settle()
    expect(worker().received.map(r => r.type)).toEqual(['attach', 'rowBytes', 'measure', 'profile', 'profile', 'window'])
    blockers.abort()
    await settle()
    // Measure frees its slot immediately. A posted row size and both profiles still occupy three slots.
    expect(worker().received.filter(r => r.type === 'selectionStats')).toHaveLength(0)
    const first = worker().fromWorker.find(r => r.t === 'rowBytes')!
    worker().toWorker({ t: 'end', rid: first.rid, ok: true, result: { firstRow: 0, bytes: [], estimated: [], rowsAvailable: 10 } })
    await settle()
    expect(worker().received.slice(-2)).toMatchObject([
      { type: 'profile', columns: [0] },
      { type: 'selectionStats', parts: [{ rows: [[0, 5]], columns: [[0, 0]] }], rotated: true, maxScanCells: 60 }
    ])
    serve()
    expect((await visible).count).toBe(1)
    client.dispose()
    await pending
  })

  it.each(['close', 'dispose', 'revision', 'failure', 'shutdown'])('rejects obsolete queued and unattached reads on %s', async reason => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor({ revision: 0 }))
    const results = Promise.allSettled([
      ...Array.from({ length: 17 }, () => handle.getWindow(0, 1)),
      ...Array.from({ length: 5 }, () => handle.rowBytes(0, 1))
    ])
    handle.prefetch(0, 10)
    if (reason === 'close') await handle.close()
    else if (reason === 'dispose') handle.dispose()
    else if (reason === 'revision') client.applySummary({ resultSets: [descriptor({ revision: 1, residence: 'remote' })] })
    else if (reason === 'failure') worker().crash()
    else client.dispose()
    await settle()
    expect(client.windowsInFlight).toBe(0)
    if (reason !== 'shutdown') handOver()
    const outcomes = await results
    if (reason === 'revision') {
      expect(outcomes.slice(0, 17).every(item => item.status === 'fulfilled' && 'count' in item.value && item.value.count === 0)).toBe(true)
      expect(outcomes.slice(17).every(item => item.status === 'rejected' && item.reason.name === 'AbortError')).toBe(true)
    } else {
      const code = reason === 'close' ? 'RESULT_RELEASED' : reason === 'failure' ? 'RESULT_DECODER_FAILED' : 'PORT_CLOSED'
      expect(outcomes.every(item => item.status === 'rejected' && (reason === 'dispose' ? item.reason.name === 'AbortError' : item.reason.code === code))).toBe(true)
    }
    expect(worker().received.some(r => r.type === 'window' || r.type === 'prefetch' || r.type === 'rowBytes')).toBe(false)
    client.dispose()
  })

  it('admits new-generation detail reads immediately even when the old backend never answers', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    await settle()
    const old = client.open(descriptor())
    const reads = Promise.allSettled([old.profile([]), old.rowBytes(0, 1), old.profile([0]), old.rowBytes(1, 1), old.profile([])])
    await settle()
    expect(worker().received.filter(r => r.type === 'profile' || r.type === 'rowBytes')).toHaveLength(4)
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    const current = client.open(descriptor({ generation: 2 }))
    const pending = Promise.allSettled([current.profile([])])
    await settle()
    expect(worker().received.at(-1)).toMatchObject({ type: 'profile', key: { generation: 2 } })
    expect((await reads).every(item => item.status === 'rejected' && item.reason.code === 'RESULT_UNAVAILABLE')).toBe(true)
    expect((await client.stats()).inflight).toBe(1)
    client.dispose()
    await pending
  })

  it('drops a queued view on close without cancelling its base or other grids', async () => {
    const { client, worker, handOver, serve } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const sorting = handle.sort([{ column: 0, descending: true, mode: 'value' }])
    await settle()
    const request = worker().fromWorker.find(item => item.t === 'view')!
    worker().toWorker({ t: 'end', rid: request.rid, ok: true, result: { viewId: 2, rows: 10, baseRows: 10, complete: true, approximate: false } })
    const view = await sorting
    const grid = {}
    const base = Array.from({ length: 4 }, () => handle.getWindow(0, 4, { grid }))
    const stale = view.getWindow(0, 4, { grid })
    const closing = view.close()
    await expect(stale).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
    await settle()
    expect(client.windowsInFlight).toBe(4)
    expect(worker().received.filter(r => r.type === 'window' && r.key.view)).toEqual([])
    const close = worker().fromWorker.find(item => item.t === 'viewClose')!
    worker().toWorker({ t: 'end', rid: close.rid, ok: true, result: { closed: 1 } })
    serve()
    await closing
    expect((await Promise.all(base)).every(window => window.count === 4)).toBe(true)
    client.dispose()
  })

  it('keeps aborting callers responsive without overcommitting posted details awaiting an answer', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const controller = new AbortController(), signal = controller.signal
    const stale = Promise.allSettled([
      handle.profile([], signal), handle.profile([0], signal), handle.rowBytes(0, 10, signal),
      handle.selectionStats([{ rows: [[0, 4]], columns: [[0, 0]] }], { signal })
    ])
    await settle()
    controller.abort()
    expect((await stale).every(r => r.status === 'rejected' && r.reason.name === 'AbortError')).toBe(true)
    const pending = Promise.allSettled([handle.measure(0, 10, 0, 1), handle.profile([0])])
    await settle()
    expect(worker().received.filter(r => r.type === 'measure')).toHaveLength(0)
    expect(worker().fromWorker.filter(r => r.t === 'cancel')).toHaveLength(3)
    const profile = worker().fromWorker.find(r => r.t === 'profile')!
    worker().toWorker({ t: 'end', rid: profile.rid, ok: false, code: 'CANCELLED', message: 'Canceled' })
    await settle()
    expect(worker().received.at(-1)).toMatchObject({ type: 'measure' })
    expect(worker().received.filter(r => r.type === 'profile')).toHaveLength(2)
    const selection = worker().fromWorker.find(r => r.t === 'selectionStats')!
    worker().toWorker({ t: 'end', rid: selection.rid, ok: false, code: 'CANCELLED', message: 'Canceled' })
    await settle()
    expect(worker().received.filter(r => r.type === 'profile')).toHaveLength(3)
    client.dispose()
    await pending
  })

  it('counts page prefetch with its own grid even before the worker attaches', async () => {
    const { client, worker, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    const grid = {}, signal = new AbortController()
    handle.prefetch(0, 4, signal.signal, grid)
    const reads = Array.from({ length: 4 }, () => handle.getWindow(0, 4, { grid }))
    expect(client.windowsInFlight).toBe(3)
    const focused = handle.getWindow(0, 4, { grid: {} })
    expect(client.windowsInFlight).toBe(4)
    handOver()
    await settle()
    expect(worker().received.filter(r => r.type === 'window')).toHaveLength(4)
    signal.abort()
    await settle()
    expect(client.windowsInFlight).toBe(5)
    serve()
    await Promise.all([...reads, focused])
    client.dispose()
  })

  it('does not publish a delivered window after the client closes', async () => {
    const { client, handOver, serve } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const pending = handle.getWindow(0, 1)
    await settle()
    serve()
    queueMicrotask(() => client.dispose())
    await expect(pending).rejects.toMatchObject({ code: 'PORT_CLOSED' })
    expect(handle.peekWindow(0, 1)).toBeUndefined()
  })

  it('returns all 16 aborted window slots before attachment and never posts the abandoned requests', async () => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor())
    const signals = Array.from({ length: 16 }, () => new AbortController())
    const pending = Promise.allSettled(signals.map(({ signal }) => handle.getWindow(0, 10, { signal })))
    handle.prefetch(0, 10, signals[0].signal)
    expect(client.windowsInFlight).toBe(16)
    for (const controller of signals) controller.abort()
    await settle()
    expect.soft(client.windowsInFlight).toBe(0)
    handOver()
    await settle()
    expect((await pending).every(item => item.status === 'rejected' && item.reason.name === 'AbortError')).toBe(true)
    expect(worker().received.map(message => message.type)).toEqual(['attach'])
  })

  it('releases waiting consumers on disposal before the port arrives', async () => {
    const { client } = fixture()
    const handle = client.open(descriptor())
    const pending = Promise.allSettled([handle.getWindow(0, 1), handle.getWindow(1, 1, { signal: new AbortController().signal })])
    client.dispose()
    await settle()
    expect(client.windowsInFlight).toBe(0)
    expect((await pending).every(item => item.status === 'rejected' && item.reason.code === 'PORT_CLOSED')).toBe(true)
  })

  it('never delivers a window awaiting the old attachment to the replacement worker', async () => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor())
    const waiting = handle.getWindow(0, 1, { signal: new AbortController().signal })
    handOver()
    worker().crash()
    await expect(waiting).rejects.toMatchObject({ code: 'RESULT_DECODER_FAILED' })
    handOver()
    expect(worker().received.map(message => message.type)).toEqual(['attach'])
    expect(client.windowsInFlight).toBe(0)
  })

  it('abandoning a delivered window before the renderer consumes it leaves nothing in the shared cache', async () => {
    const { client, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    const controller = new AbortController()
    handOver()
    const pending = handle.getWindow(0, 10, { signal: controller.signal })
    await settle()
    serve()
    queueMicrotask(() => controller.abort())
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(handle.peekWindow(0, 10)).toBeUndefined()
    expect(client.windowsInFlight).toBe(0)
  })

  it('cancels the last prefetch consumer and retires finished requests', async () => {
    const { client, worker, handOver, serve } = fixture()
    const handle = client.open(descriptor())
    handOver()
    const first = new AbortController(), second = new AbortController()
    handle.prefetch(0, 10, first.signal)
    handle.prefetch(0, 10, second.signal)
    await settle()
    first.abort()
    expect(worker().fromWorker.map(request => request.t)).toEqual(['read'])
    second.abort()
    expect(worker().fromWorker.map(request => request.t)).toEqual(['read', 'cancel'])
    serve()
    const complete = new AbortController()
    handle.prefetch(0, 10, complete.signal)
    await settle()
    serve()
    await settle()
    const before = worker().received.length
    complete.abort()
    expect(worker().received.length).toBe(before)
    expect((await client.stats()).inflight).toBe(0)
  })

  it('retires a prefetch and ignores late pages when the generation changes', async () => {
    const { client, handOver, worker, serve } = fixture()
    handOver()
    worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    await settle()
    const handle = client.open(descriptor())
    const controller = new AbortController()
    handle.prefetch(0, 10, controller.signal)
    await settle()
    expect((await client.stats()).inflight).toBe(1)
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    serve()
    controller.abort()
    expect(worker().received.some(message => message.type === 'cancel')).toBe(false)
    expect(await client.stats()).toMatchObject({ inflight: 0, workerPages: 0 })
  })

  it('does not send a stale window or prefetch after release while waiting for a port', async () => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor())
    const controller = new AbortController()
    const status = Promise.allSettled([handle.getWindow(0, 10, { signal: controller.signal })])
    handle.prefetch(0, 10)
    await client.release([handle.key])
    handOver()
    await settle()
    expect(worker().received.map(message => message.type)).toEqual(['attach', 'close'])
    expect(await status).toMatchObject([{ status: 'rejected', reason: { code: 'RESULT_RELEASED' } }])
    expect(client.windowsInFlight).toBe(0)
  })

  it('removes pending requests and abort listeners if posting a read to the worker fails', async () => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor())
    const controller = new AbortController()
    handOver()
    vi.spyOn(worker(), 'postMessage').mockImplementationOnce(() => { throw new Error('Worker unavailable') })
    handle.prefetch(0, 10, controller.signal)
    await settle()
    expect((await client.stats()).inflight).toBe(0)
    controller.abort()
    expect(worker().received.map(message => message.type)).toEqual(['attach', 'stats'])
  })

  it('cancels a window when its signal aborts', async () => {
    const { client, worker, handOver } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const controller = new AbortController()
    const pending = handle.getWindow(0, 10, { signal: controller.signal })
    await settle()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker().received.map(message => message.type)).toEqual(['attach', 'window', 'cancel'])
    expect(worker().fromWorker.map(request => request.t)).toEqual(['read', 'cancel'])
  })

  it('reports a port main refused', async () => {
    const window = new FakeWindow()
    const client = new ResultClient({ api: { openResultsPort: async () => ({ ok: false, error: 'The results connection was reopened too often. Reload the workbench.' }) }, window, createWorker: () => new FakeWorker() })
    await expect(client.ready()).rejects.toMatchObject({ code: 'PORT_CLOSED', message: 'The results connection was reopened too often. Reload the workbench.' })
    await expect(client.open(descriptor()).getWindow(0, 1)).rejects.toMatchObject({ code: 'PORT_CLOSED' })
  })
  it('shares one window cache, keyed by everything that shapes a window and bounded by windows and units', () => {
    const window = (characters: number): RowWindow => ({ first: 0, count: 1, colStart: 0, colEnd: 1, text: ['x'.repeat(characters)], flags: new Uint8Array(1) })
    const cache = new WindowCache(3, 100)
    const key = (result: string, first: number, display = true) => WindowCache.key(result, first, 128, 0, 32, 512, display)
    expect(key('1:3', 0)).not.toBe(key('1:3', 0, false))
    expect(key('1:3', 0)).not.toBe(WindowCache.key('1:3', 0, 128, 0, 32, 1024, true))
    cache.set(key('1:3', 0), '1:3', window(10))
    cache.set(key('1:3', 128), '1:3', window(10))
    cache.set(key('1:4', 0), '1:4', window(10))
    // A peek makes a window the most recently used, so the oldest other one goes first.
    expect(cache.get(key('1:3', 0))).toBeDefined()
    cache.set(key('1:4', 128), '1:4', window(10))
    expect([cache.get(key('1:3', 128)), cache.size, cache.units]).toEqual([undefined, 3, 30])
    cache.set(key('1:5', 0), '1:5', window(90))
    expect([cache.size, cache.units]).toEqual([2, 100])
    cache.set(key('1:5', 0), '1:5', window(200))
    expect([cache.size, cache.units]).toEqual([1, 200])
    cache.set(key('1:4', 0), '1:4', window(5))
    cache.dropResult('1:5')
    expect([cache.size, cache.units]).toEqual([1, 5])
    cache.clear()
    expect([cache.size, cache.units]).toEqual([0, 0])
  })

  it('opens one handle per result until it is disposed, which forgets its windows', async () => {
    const { client, handOver, serve } = fixture()
    handOver()
    const handle = client.open(descriptor())
    expect(client.open(descriptor())).toBe(handle)
    const pending = handle.getWindow(0, 4, { display: true })
    await settle()
    serve()
    await pending
    expect(handle.peekWindow(0, 4, { display: true })).toBeDefined()
    expect(handle.peekWindow(0, 4)).toBeUndefined()
    expect(client.windows.size).toBe(1)
    handle.dispose()
    expect(handle.peekWindow(0, 4, { display: true })).toBeUndefined()
    expect(client.windows.size).toBe(0)
    expect(client.open(descriptor())).not.toBe(handle)
  })

  it('queues closes while the results port is down and sends them once one is attached', async () => {
    const { client, worker, handOver } = fixture()
    const handle = client.open(descriptor())
    await client.release([handle.key, { generation: 1, resultId: 9 }, handle.key])
    expect(handle.getSnapshot().state).toBe('released')
    expect(client.queuedCloses).toBe(2)
    expect(worker().received).toEqual([])
    handOver()
    await settle()
    expect(client.queuedCloses).toBe(0)
    expect(worker().fromWorker).toEqual([{ t: 'close', rid: 1, generation: 1, resultIds: [3, 9] }])
    // A close the worker never answered, because it stopped, waits for the next port.
    worker().crash()
    await settle()
    expect(client.queuedCloses).toBe(2)
    // Results of an earlier backend generation are gone with it.
    handOver()
    await client.ready()
    worker().toWorker({ t: 'backend', generation: 2, status: 'ready' })
    await settle()
    expect(client.queuedCloses).toBe(0)
  })

  it('closes many results in requests of 1,024, and sends a close main refused as busy again shortly', async () => {
    const workers: FakeWorker[] = [], window = new FakeWindow(), { timers, advance } = manualTimers()
    const client = new ResultClient({ api: { openResultsPort: async () => ({ ok: true, value: undefined }) }, window, createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker }, timers })
    window.dispatch({ source: window, data: { type: 'varia:results-port' }, ports: [new MessageChannel().port1] })
    await client.ready()
    const worker = workers[0]
    const closing = client.release(Array.from({ length: 1500 }, (_, index) => ({ generation: 1, resultId: index + 1 })))
    await settle()
    const first = worker.fromWorker.splice(0)
    expect(first.map(request => request.t === 'close' && request.resultIds.length)).toEqual([1024])
    // Main's results port already has 64 requests outstanding.
    worker.toWorker({ t: 'end', rid: first[0].rid, ok: false, code: 'TOO_MANY_REQUESTS', message: 'Too many pending backend requests.' })
    await settle()
    const second = worker.fromWorker.splice(0)
    expect(second.map(request => request.t === 'close' && request.resultIds.length)).toEqual([476])
    worker.toWorker({ t: 'end', rid: second[0].rid, ok: true, result: { closed: 476, usedBytes: 0 } })
    await closing
    expect(client.queuedCloses).toBe(1024)
    advance(250)
    await settle()
    const retried = worker.fromWorker.splice(0)
    expect(retried.map(request => request.t === 'close' && request.resultIds.length)).toEqual([1024])
    worker.toWorker({ t: 'end', rid: retried[0].rid, ok: true, result: { closed: 1024, usedBytes: 0 } })
    await settle()
    expect(client.queuedCloses).toBe(0)
    client.dispose()
  })

  it('drops one result\'s windows without touching the others', () => {
    const cache = new WindowCache(10, 1000)
    const window = (text: string): RowWindow => ({ first: 0, count: 1, colStart: 0, colEnd: 1, text: [text], flags: new Uint8Array(1) })
    cache.set(WindowCache.key('1:1', 0, 1, 0, 1, 512, true), '1:1', window('a'))
    cache.set(WindowCache.key('1:2', 0, 1, 0, 1, 512, true), '1:2', window('bb'))
    cache.set(WindowCache.key('1:1', 1, 1, 0, 1, 512, true), '1:1', window('ccc'))
    cache.dropResult('1:1')
    expect([cache.size, cache.units]).toEqual([1, 2])
    expect(cache.get(WindowCache.key('1:2', 0, 1, 0, 1, 512, true))?.text).toEqual(['bb'])
    cache.dropResult('1:3')
    cache.dropResult('1:2')
    expect([cache.size, cache.units]).toEqual([0, 0])
  })

  it('measures display columns in the worker, and reports its counters', async () => {
    const { client, handOver, serve, worker } = fixture()
    handOver()
    const handle = client.open(descriptor())
    const measuring = handle.measure(0, 10, 0, 1)
    await settle()
    serve()
    expect(await measuring).toEqual({ rows: 10, widths: Uint16Array.of(1) })
    expect(worker().received.at(-1)).toMatchObject({ type: 'measure', first: 0, count: 10, colStart: 0, colEnd: 1 })
    const window = handle.getWindow(0, 4)
    await settle()
    serve()
    await window
    const stats = client.stats()
    await settle()
    expect(await stats).toEqual({ workerBytes: worker().core.cachedBytes, workerPages: 3, workerWireBytes: worker().core.cachedBytes - 3 * columnViewBytes, workerColumns: 3, uiWindows: 1, uiUnits: 4, inflight: 0 })
  })

  it('answers an empty row range itself and refuses a malformed one before it reaches the port', async () => {
    const { client, handOver, worker } = fixture()
    handOver()
    const handle = client.open(descriptor({ rowsAvailable: 10 }))
    await settle()
    const before = worker().fromWorker.length
    expect(await handle.rowBytes(10, 0)).toEqual({ first: 10, bytes: [], rowsAvailable: 10, estimated: [] })
    for (const [first, count] of [[-1, 1], [0.5, 1], [0, 1.5], [Number.NaN, 1], [2 ** 53, 1]]) {
      await expect(handle.rowBytes(first, count)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }
    await settle()
    expect(worker().fromWorker.length).toBe(before)
  })
})

describe('ResultClient live streams', () => {
  const subscription = (): LiveSubscribeParams => ({ subscriptionId: crypto.randomUUID(), connectionId: crypto.randomUUID(), source: 'debug.synthetic', probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000 }] })
  const opened: LiveEvent = { type: 'live.opened', seq: 0, source: 'debug.synthetic', probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 3_600_000, state: 'ok' }] }
  // One column, as the fixture serves pages; the client never checks a table against the catalogue (main does).
  const table = (resultId: number, patch: Partial<ResultDescriptor> = {}) => descriptor({ resultId, rowsAvailable: 4, rowsRead: 4, rowsStored: 4, ...patch })
  const tick = (seq: number, resultId: number, retired?: number[], patch: Partial<ResultDescriptor> = {}): LiveEvent => ({
    type: 'live.tick', seq, sampledAt: 1000 + seq, samples: [{ probe: 'debug.synthetic.table', costMs: 0, effectiveIntervalMs: 1000, tables: [{ table: 0, descriptor: table(resultId, patch), revision: seq, ...(retired ? { retired } : {}) }] }]
  })
  async function started() {
    const f = fixture()
    f.handOver()
    await f.client.ready()
    f.worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    await settle()
    const events: [LiveEvent, number][] = []
    const params = subscription()
    const stream = f.client.live(params, (event, bytes) => events.push([event, bytes]))
    await settle()
    const sent = f.worker().fromWorker.splice(0)
    expect(sent).toEqual([{ t: 'live', rid: 1, generation: 1, params }])
    /** Main's side of the port: an event, with its body's length, as main forwards it. */
    const event = async (value: LiveEvent, bytes = 100) => { f.worker().toWorker({ t: 'live', rid: 1, bytes, event: value }); await settle() }
    const credits = () => f.worker().fromWorker.filter(request => request.t === 'credit')
    return { ...f, stream, events, params, event, credits }
  }

  it('hands each event to the page with its bytes, and acknowledges it to main only when the page says so', async () => {
    const { stream, events, event, credits, client } = await started()
    await event(opened, 120)
    expect(events).toEqual([[opened, 120]])
    expect(credits()).toEqual([])
    stream.ack(120)
    await settle()
    expect(credits()).toEqual([{ t: 'credit', rid: 1, bytes: 120 }])
    // A second acknowledgement of the same event reaches the worker, which grants nothing more.
    stream.ack(120)
    await settle()
    expect(credits()).toHaveLength(1)
    expect(client.liveStreams).toBe(1)
  })

  it('applies the tables an event carries before the page sees it, and forgets what the stream retires', async () => {
    const { client, stream, events, event, worker, flush, serve } = await started()
    await event(tick(1, 10))
    const first = client.open(table(10))
    expect(first.getSnapshot()).toMatchObject({ rowsAvailable: 4, state: 'complete' })
    const window = first.getWindow(0, 4)
    await settle()
    serve(4)
    expect((await window).text).toEqual(['0', '1', '2', '3'])
    expect(first.peekWindow(0, 4)).toBeDefined()
    // A query's result the stream never delivered: a retired list naming it changes nothing.
    const query = client.open(descriptor({ resultId: 30 }))
    await event(tick(2, 11))
    await event(tick(3, 12, [10, 30]))
    expect(events.map(([value]) => value.seq)).toEqual([1, 2, 3])
    flush()
    expect(first.getSnapshot().state).toBe('released')
    expect(first.peekWindow(0, 4)).toBeUndefined()
    await expect(first.getWindow(0, 4)).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
    expect(query.getSnapshot().state).toBe('complete')
    // The worker drops the retired result's pages; nothing asks main to close it, since the backend already has.
    expect(worker().received.filter(message => message.type === 'forget')).toEqual([{ type: 'forget', generation: 1, resultIds: [10] }])
    expect(worker().fromWorker.filter(request => request.t === 'close')).toEqual([])
    expect(await client.stats()).toMatchObject({ workerPages: 0 })
    stream.cancel()
  })

  it('grows an append table\'s handle as later descriptors arrive', async () => {
    const { client, flush } = await started()
    const handle = client.open(table(20, { rowsAvailable: 4, state: 'open' }))
    const changes = vi.fn()
    handle.subscribe(changes)
    client.applyLive(table(20, { rowsRead: 9, rowsStored: 9, rowsAvailable: 8, state: 'open' }))
    client.applyLive(table(20, { rowsRead: 12, rowsStored: 12, rowsAvailable: 12, state: 'open' }))
    flush()
    expect(changes).toHaveBeenCalledTimes(1)
    expect(handle.getSnapshot()).toMatchObject({ rowsRead: 12, rowsAvailable: 12, state: 'open' })
    client.applyLive(table(20, { rowsAvailable: 12, state: 'complete' }))
    expect(handle.getSnapshot().state).toBe('complete')
  })

  it('releases a stream\'s results when it ends, except those a finished source kept', async () => {
    const { client, stream, event, worker, flush } = await started()
    await event(tick(1, 10))
    await event(tick(2, 11))
    const [older, newer] = [client.open(table(10)), client.open(table(11))]
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { ended: 'sourceEnded', kept: [11], ticks: 2, elapsedMs: 40 } })
    expect(await stream.done).toEqual({ ok: true, value: { ended: 'sourceEnded', kept: [11], ticks: 2, elapsedMs: 40 } })
    flush()
    expect(older.getSnapshot().state).toBe('released')
    expect(newer.getSnapshot().state).toBe('complete')
    expect(worker().received.filter(message => message.type === 'forget')).toEqual([{ type: 'forget', generation: 1, resultIds: [10] }])
    expect(client.liveStreams).toBe(0)

    // Any other end, or a failure, releases them all.
    const second = await started()
    await second.event(tick(1, 10))
    const failed = second.client.open(table(10))
    second.worker().toWorker({ t: 'end', rid: 1, ok: false, code: 'STREAM_PROTOCOL', message: 'The SQL backend sent an invalid response. The request was canceled.' })
    expect(await second.stream.done).toEqual({ ok: false, code: 'STREAM_PROTOCOL', error: 'The SQL backend sent an invalid response. The request was canceled.' })
    expect(failed.getSnapshot().state).toBe('released')
  })

  it('closes what a finished source kept when the stream was cancelled before its end arrived', async () => {
    const { client, stream, event, worker, flush } = await started()
    await event(tick(1, 10))
    await event(tick(2, 11))
    const newer = client.open(table(11))
    // The view closed while the source was finishing: the cancel crossed the end.
    stream.cancel()
    await settle()
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { ended: 'sourceEnded', kept: [11], ticks: 2, elapsedMs: 40 } })
    expect(await stream.done).toMatchObject({ ok: true, value: { ended: 'sourceEnded' } })
    await settle()
    flush()
    expect(newer.getSnapshot().state).toBe('released')
    expect(worker().fromWorker.filter(request => request.t === 'close')).toEqual([{ t: 'close', rid: expect.any(Number), generation: 1, resultIds: [11] }])
    expect(client.liveStreams).toBe(0)
  })

  it('updates a running stream, and answers updates of an ended one as values', async () => {
    const { stream, worker, params } = await started()
    const pending = stream.update({ paused: true })
    await settle()
    const [update] = worker().fromWorker.splice(0)
    expect(update).toEqual({ t: 'liveUpdate', rid: 2, generation: 1, params: { paused: true, subscriptionId: params.subscriptionId, source: 'debug.synthetic' } })
    const result = { applied: true as const, probes: [{ probe: 'debug.synthetic.table' as const, intervalMs: 1000, effectiveIntervalMs: 1000, paused: true }] }
    worker().toWorker({ t: 'end', rid: 2, ok: true, result })
    expect(await pending).toEqual({ ok: true, value: result })
    const refused = stream.update({ refresh: true })
    await settle()
    worker().toWorker({ t: 'end', rid: 3, ok: false, code: 'TOO_MANY_REQUESTS', message: 'Too many pending backend requests.' })
    expect(await refused).toEqual({ ok: false, code: 'TOO_MANY_REQUESTS', error: 'Too many pending backend requests.' })
    stream.cancel()
    await settle()
    expect(worker().fromWorker.filter(request => request.t === 'cancel')).toEqual([{ t: 'cancel', rid: 1 }])
    expect(await stream.update({ refresh: true })).toEqual({ ok: false, code: 'NOT_FOUND', error: 'This live view has ended.' })
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { ended: 'cancelled', ticks: 0, elapsedMs: 9 } })
    expect(await stream.done).toMatchObject({ ok: true, value: { ended: 'cancelled' } })
  })

  it('ends a stream cancelled before the port arrived without sending it, and fails streams with the worker, the backend or the client', async () => {
    const early = fixture()
    const stream = early.client.live(subscription(), () => {})
    stream.cancel()
    early.handOver()
    expect(await stream.done).toEqual({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } })
    expect(early.worker().received.map(message => message.type)).toEqual(['attach'])
    // A port that is slow to come, or never does: the cancellation still settles at once, as cancelled.
    const waiting = fixture()
    const pending = waiting.client.live(subscription(), () => {})
    pending.cancel()
    expect(await Promise.race([pending.done, settle().then(() => 'still waiting')])).toEqual({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } })
    expect(waiting.client.liveStreams).toBe(0)
    waiting.handOver()
    await waiting.client.ready()
    await settle()
    expect(waiting.worker().received.map(message => message.type)).toEqual(['attach'])

    const crashed = await started()
    await crashed.event(tick(1, 10))
    const orphan = crashed.client.open(table(10))
    crashed.worker().crash()
    expect(await crashed.stream.done).toEqual({ ok: false, code: 'RESULT_DECODER_FAILED', error: 'The results worker stopped. Try again.' })
    expect(orphan.getSnapshot().state).toBe('released')

    // A new backend: the worker ends the stream if main's own end never came, and its tables are lost, not released.
    const restarted = await started()
    await restarted.event(tick(1, 10))
    const gone = restarted.client.open(table(10))
    restarted.worker().toWorker({ t: 'backend', generation: 2, status: 'starting' })
    expect(await restarted.stream.done).toEqual({ ok: false, code: 'RESULT_UNAVAILABLE', error: 'This live view ended because the SQL backend restarted.' })
    expect(gone.getSnapshot().state).toBe('lost')
    const lost = await started()
    await lost.event(tick(1, 10))
    const orphaned = lost.client.open(table(10))
    lost.worker().toWorker({ t: 'end', rid: 1, ok: false, code: 'BACKEND_LOST', message: 'The SQL backend stopped before answering. The request was not retried.' })
    expect(await lost.stream.done).toMatchObject({ ok: false, code: 'BACKEND_LOST' })
    expect(orphaned.getSnapshot().state).toBe('lost')
    await expect(orphaned.getWindow(0, 4)).rejects.toMatchObject({ code: 'RESULT_UNAVAILABLE' })

    const closed = await started()
    closed.client.dispose()
    expect(await closed.stream.done).toEqual({ ok: false, code: 'PORT_CLOSED', error: 'The workbench closed.' })
    expect(await closed.client.live(subscription(), () => {}).done).toMatchObject({ ok: false, code: 'PORT_CLOSED' })
  })

  it('keeps a stream\'s bookkeeping when the page fails on an event, which then stays unacknowledged', async () => {
    const f = fixture()
    f.handOver()
    await f.client.ready()
    f.worker().toWorker({ t: 'backend', generation: 1, status: 'ready' })
    await settle()
    const seen: number[] = []
    const stream = f.client.live(subscription(), event => {
      seen.push(event.seq)
      throw new Error('the page failed to apply it')
    })
    await settle()
    const sent = f.worker().received.find(message => message.type === 'live')
    const id = sent?.type === 'live' ? sent.id : -1
    // The worker's message as the client receives it, synchronously, so an exception would surface here.
    const deliver = (event: LiveEvent) => { for (const listener of f.worker().listeners.message) listener({ data: { type: 'live', id, bytes: 100, event } }) }
    expect(() => deliver(tick(1, 10))).not.toThrow()
    const older = f.client.open(table(10))
    expect(() => deliver(tick(2, 11, [10]))).not.toThrow()
    expect(seen).toEqual([1, 2])
    const newer = f.client.open(table(11))
    expect([older.getSnapshot().state, newer.getSnapshot().state]).toEqual(['released', 'complete'])
    await settle()
    expect(f.worker().fromWorker.filter(request => request.t === 'credit')).toEqual([])
    f.worker().toWorker({ t: 'end', rid: 1, ok: true, result: { ended: 'cancelled', ticks: 2, elapsedMs: 9 } })
    expect(await stream.done).toMatchObject({ ok: true, value: { ended: 'cancelled' } })
    expect(newer.getSnapshot().state).toBe('released')
  })

  it('keeps counting a cancelled stream\'s results without handing its events to the page', async () => {
    const { client, stream, events, event, worker } = await started()
    stream.cancel()
    await event(tick(1, 10))
    expect(events).toEqual([])
    const handle = client.open(table(10))
    expect(handle.getSnapshot().state).toBe('complete')
    worker().toWorker({ t: 'end', rid: 1, ok: true, result: { ended: 'cancelled', ticks: 1, elapsedMs: 9 } })
    await stream.done
    expect(handle.getSnapshot().state).toBe('released')
  })
})
