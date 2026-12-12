import { describe, expect, it, vi } from 'vitest'
import { ResultsPortHost, supervisorResults, toExactArrayBuffer, type FrameLike, type LiveStreamHandle, type OperationProgressSink, type PortMainLike, type ReadStream, type ResultsBackend } from '../src/main/backend/results-port'
import { BackendError } from '../src/main/backend/errors'
import type { StreamSink } from '../src/main/backend/connection'
import type { QueryEvent, QueryMultiResult, ResultDescriptor, ResultsCombineParams, ResultsCombineResult, ResultsDiffParams, ResultsDiffResult, ResultsDiffSeekParams, ResultsDiffSeekResult, ResultsDistinctParams, ResultsDistinctReadParams, ResultsDistinctReadResult, ResultsDistinctResult, ResultsFindRowsParams, ResultsIdentifyParams, ResultsIdentifyResult, ResultsPivotParams, ResultsPivotResult, ResultsProfileParams, ResultsProfileResult, ResultsReadParams, ResultsRowBytesParams, ResultsRowIdsParams, ResultsSearchParams, ResultsSearchResult, ResultsSelectionStatsParams, ResultsSelectionStatsResult, ResultsViewCloseParams, ResultsViewParams, ResultsViewResult } from '../src/shared/contracts'
import { cancelReasons, limits, type CancelReason } from '../src/shared/ipc/wire/protocol'
import { buildPortRequestSchema, type PortMessage, type portRequestSchema } from '../src/shared/ipc/port-messages'
import { buildLiveSchemas } from '../src/shared/live/schema'
import type { LiveProbeSpec, LiveSourceSpec } from '../src/shared/live/catalog'
import type { LiveEnd, LiveEvent, LiveSubscribeParams, LiveUpdateParams, LiveUpdateResult } from '../src/shared/live/schema'
import { descriptor as fullDescriptor, summaryOf } from './fixtures/results'

const MiB = 1024 * 1024

/** MessagePortMain as main sees it: what main posted, and messages or a close from the renderer side. */
class FakePort implements PortMainLike {
  readonly posted: PortMessage[] = []
  private readonly listeners: { message: ((event: { data: unknown }) => void)[]; close: (() => void)[] } = { message: [], close: [] }
  started = false
  closed = false
  postMessage(message: unknown): void {
    if (this.closed) throw new Error('The port is closed.')
    this.posted.push(structuredClone(message) as PortMessage)
  }
  on(event: 'message' | 'close', listener: never): unknown { (this.listeners[event] as unknown[]).push(listener); return this }
  start(): void { this.started = true }
  close(): void { this.closed = true }
  send(data: unknown): void { for (const listener of this.listeners.message) listener({ data }) }
  hangUp(): void { for (const listener of this.listeners.close) listener() }
  ends(): Extract<PortMessage, { t: 'end' }>[] { return this.posted.filter((message): message is Extract<PortMessage, { t: 'end' }> => message.t === 'end') }
}

interface FakeRead { generation: number; params: ResultsReadParams; sink: StreamSink; credit: number; credits: number[]; cancels: number[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeLive { generation: number; params: LiveSubscribeParams; onLive: (event: LiveEvent, bytes: number) => void; credit: number; credits: number[]; cancels: number[]; resolve(value: LiveEnd): void; reject(error: unknown): void }
interface FakeView { generation: number; params: ResultsViewParams; cancels: CancelReason[]; onProgress?: OperationProgressSink; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeIdentify { generation: number; params: ResultsIdentifyParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeDiff { generation: number; params: ResultsDiffParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakePivot { generation: number; params: ResultsPivotParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeCombine { generation: number; params: ResultsCombineParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeSearch { generation: number; params: ResultsSearchParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeProfile { generation: number; params: ResultsProfileParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeSelectionStats { generation: number; params: ResultsSelectionStatsParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeDistinct { generation: number; params: ResultsDistinctParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeDistinctRead { generation: number; params: ResultsDistinctReadParams; cancels: CancelReason[]; resolve(value: unknown): void; reject(error: unknown): void }
interface FakeUpdate { generation: number; params: LiveUpdateParams; resolve(value: LiveUpdateResult): void; reject(error: unknown): void }

function fixture(o: { now?: () => number; testSources?: boolean; schema?: typeof portRequestSchema; onRefused?: (method: string, issues: readonly string[]) => void } = {}) {
  const reads: FakeRead[] = []
  const lives: FakeLive[] = []
  const updates: FakeUpdate[] = []
  const views: FakeView[] = []
  const identifies: FakeIdentify[] = []
  const diffs: FakeDiff[] = []
  const pivots: FakePivot[] = []
  const combines: FakeCombine[] = []
  const searches: FakeSearch[] = []
  const profiles: FakeProfile[] = []
  const selectionStatsList: FakeSelectionStats[] = []
  const distincts: FakeDistinct[] = []
  const distinctReads: FakeDistinctRead[] = []
  let ready: number | undefined = 1
  const backend: ResultsBackend = {
    readyGeneration: () => ready,
    read: (generation, params, sink, credit): ReadStream => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise((onResolve, onReject) => { resolve = onResolve; reject = onReject })
      const read: FakeRead = { generation, params, sink, credit, credits: [], cancels: [], resolve, reject }
      reads.push(read)
      return { done, credit: bytes => read.credits.push(bytes), cancel: reason => read.cancels.push(reason) }
    },
    close: vi.fn(async (_generation: number, resultIds: number[]) => ({ closed: resultIds.length, usedBytes: 0 })),
    rowBytes: vi.fn(async (_generation: number, params: ResultsRowBytesParams) => ({ firstRow: params.firstRow, bytes: [4, 8], rowsAvailable: 2, estimated: [1] })),
    identify: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsIdentifyResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const identify: FakeIdentify = { generation, params, cancels: [], resolve, reject }
      identifies.push(identify)
      return { done, cancel: reason => identify.cancels.push(reason) }
    },
    diff: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsDiffResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const diff: FakeDiff = { generation, params, cancels: [], resolve, reject }
      diffs.push(diff)
      return { done, cancel: reason => diff.cancels.push(reason) }
    },
    pivot: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsPivotResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const pivot: FakePivot = { generation, params, cancels: [], resolve, reject }
      pivots.push(pivot)
      return { done, cancel: reason => pivot.cancels.push(reason) }
    },
    combine: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsCombineResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const combine: FakeCombine = { generation, params, cancels: [], resolve, reject }
      combines.push(combine)
      return { done, cancel: reason => combine.cancels.push(reason) }
    },
    rowIds: vi.fn(async (_generation: number, params: ResultsRowIdsParams) => ({ firstRow: params.firstRow, ids: [7, 9], rows: 2 })),
    findRows: vi.fn(async (_generation: number, params: ResultsFindRowsParams) => ({ positions: [0, 5], marks: [0, params.ids.length - 1], truncated: false, rows: 6 })),
    diffSeek: vi.fn(async (_generation: number, params: ResultsDiffSeekParams): Promise<ResultsDiffSeekResult> => 'partnerOf' in params ? { hidden: true } : { row: 4, column: 2, index: 3, total: 7, rows: 9 }),
    view: (generation, params, onProgress) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsViewResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const view: FakeView = { generation, params, cancels: [], resolve, reject, ...onProgress ? { onProgress } : {} }
      views.push(view)
      return { done, cancel: reason => view.cancels.push(reason) }
    },
    viewClose: vi.fn(async (_generation: number, params: ResultsViewCloseParams) => ({ closed: params.viewIds.length })),
    search: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsSearchResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const search: FakeSearch = { generation, params, cancels: [], resolve, reject }
      searches.push(search)
      return { done, cancel: reason => search.cancels.push(reason) }
    },
    profile: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsProfileResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const profile: FakeProfile = { generation, params, cancels: [], resolve, reject }
      profiles.push(profile)
      return { done, cancel: reason => profile.cancels.push(reason) }
    },
    selectionStats: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsSelectionStatsResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const req: FakeSelectionStats = { generation, params, cancels: [], resolve, reject }
      selectionStatsList.push(req)
      return { done, cancel: reason => req.cancels.push(reason) }
    },
    distinct: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsDistinctResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const distinct: FakeDistinct = { generation, params, cancels: [], resolve, reject }
      distincts.push(distinct)
      return { done, cancel: reason => distinct.cancels.push(reason) }
    },
    distinctRead: (generation, params) => {
      let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
      const done = new Promise<ResultsDistinctReadResult>((onResolve, onReject) => { resolve = onResolve as (value: unknown) => void; reject = onReject })
      const read: FakeDistinctRead = { generation, params, cancels: [], resolve, reject }
      distinctReads.push(read)
      return { done, cancel: reason => read.cancels.push(reason) }
    },
    distinctTick: vi.fn(async () => ({ checked: 0, nullsChecked: true })),
    distinctClose: vi.fn(async () => ({ closed: 1 })),
    live: (generation, params, onLive, credit): LiveStreamHandle => {
      let resolve!: (value: LiveEnd) => void, reject!: (error: unknown) => void
      const done = new Promise<LiveEnd>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
      const live: FakeLive = { generation, params, onLive, credit, credits: [], cancels: [], resolve, reject }
      lives.push(live)
      return { done, credit: bytes => live.credits.push(bytes), cancel: reason => live.cancels.push(reason) }
    },
    liveUpdate: (generation, params) => new Promise<LiveUpdateResult>((resolve, reject) => { updates.push({ generation, params, resolve, reject }) })
  }
  const ports: FakePort[] = []
  const host = new ResultsPortHost({ backend, createChannel: () => { const port1 = new FakePort(); ports.push(port1); return { port1, port2: { renderer: true } } }, now: o.now, testSources: o.testSources ?? true, schema: o.schema, onRefused: o.onRefused })
  const frame: FrameLike & { sent: unknown[][] } = { sent: [], postMessage(...args: unknown[]) { this.sent.push(args) } }
  host.backendState({ status: 'ready', generation: 1, pid: 10, runtime: 'test', platform: 'test' })
  host.open(frame)
  const port = () => ports.at(-1)!
  const read = (rid: number, resultId = 7, patch: Record<string, unknown> = {}) => port().send({ t: 'read', rid, generation: 1, resultId, firstRow: 0, maxRows: 100, credit: 4 * MiB, ...patch })
  const live = (rid: number, patch: Partial<LiveSubscribeParams> = {}, generation = 1) => {
    const params = { subscriptionId: crypto.randomUUID(), connectionId: crypto.randomUUID(), source: 'debug.synthetic', probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000 }], ...patch }
    port().send({ t: 'live', rid, generation, params })
    return params
  }
  return { host, backend, reads, lives, updates, views, identifies, diffs, pivots, combines, searches, profiles, selectionStatsList, distincts, distinctReads, ports, port, frame, read, live, setReady: (generation: number | undefined) => { ready = generation } }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const descriptor = (resultId: number, generation = 1): Pick<ResultDescriptor, 'generation' | 'resultId'> => ({ generation, resultId })

describe('ResultsPortHost', () => {
  it('hands the frame one port, starts it, and tells the worker the backend state', () => {
    const { frame, port } = fixture()
    expect(frame.sent).toEqual([['varia:results-port', { generation: 1 }, [{ renderer: true }]]])
    expect(port().started).toBe(true)
    expect(port().posted).toEqual([{ t: 'backend', generation: 1, status: 'ready' }])
  })

  it('rejects malformed requests, answering those with a readable rid, and closes the port at the 100th', () => {
    const { port, reads } = fixture()
    const invalid = [
      { t: 'read', rid: 1, generation: 1, resultId: 7, firstRow: 0, maxRows: 100, credit: 4 * MiB, extra: true },
      { t: 'read', rid: 2, generation: 1, resultId: 7, firstRow: 0, maxRows: 65_537, credit: 4 * MiB },
      { t: 'read', rid: 3, generation: 1, resultId: 7, firstRow: -1, maxRows: 1, credit: 4 * MiB },
      { t: 'read', rid: 4, generation: 1, resultId: 7, firstRow: 0, maxRows: 1, credit: 1024 },
      { t: 'credit', rid: 5, bytes: 16 * MiB + 1 },
      { t: 'close', rid: 6, generation: 1, resultIds: [] },
      { t: 'close', rid: 7, generation: 1, resultIds: [0] },
      { t: 'shell', rid: 8 }
    ]
    for (const message of invalid) port().send(message)
    port().send('not an object')
    port().send({ t: 'read', rid: 2 ** 31 })
    expect(port().ends().map(end => [end.rid, !end.ok && end.code])).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(rid => [rid, 'INVALID_REQUEST']))
    expect(reads).toHaveLength(0)
    for (let index = invalid.length + 2; index < 99; index++) port().send({ t: 'nope' })
    expect(port().closed).toBe(false)
    port().send({ t: 'nope' })
    expect(port().closed).toBe(true)
  })

  it('reads only results the current generation owns, while that generation is ready', async () => {
    const { host, read, reads, port, setReady } = fixture()
    read(1)
    host.own([descriptor(7, 2)])
    read(2)
    host.own([descriptor(7)])
    read(3, 7, { generation: 2 })
    setReady(undefined)
    read(4)
    setReady(1)
    read(5)
    expect(port().ends().map(end => [end.rid, !end.ok && end.code])).toEqual([[1, 'RESULT_UNAVAILABLE'], [2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'RESULT_UNAVAILABLE']])
    expect(reads.map(item => [item.generation, item.params])).toEqual([[1, { resultId: 7, firstRow: 0, maxRows: 100 }]])
    // A new generation drops every result of the old one.
    host.backendState({ status: 'restarting', generation: 1, retryInMs: 0 })
    expect(host.ownedCount).toBe(1)
    host.backendState({ status: 'starting', generation: 2 })
    expect(host.ownedCount).toBe(0)
    expect(port().posted.filter(message => message.t === 'backend').map(message => message.t === 'backend' && [message.generation, message.status])).toEqual([[1, 'ready'], [1, 'restarting'], [2, 'starting']])
  })

  it('keeps a result a residence event names readable with its viewer, only in its generation, and never opens one by it', () => {
    const { host, read, reads, port } = fixture()
    // A result switched by resultSet.residence (Load into memory, a misestimate) stays readable; one main does not own (closed
    // while the event was on its way) is not owned by it.
    const switched = fullDescriptor(9, { residence: 'remote', rowsTotal: 5_000_000, revision: 1, rowsStored: 0, rowsAvailable: 5_000_000 })
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.residence', descriptor: switched })
    expect(host.owns(1, 9)).toBe(false)
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.opened', descriptor: { ...switched, residence: 'memory', revision: 0 } })
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.residence', descriptor: switched })
    expect(host.owns(1, 9)).toBe(true)
    expect(host.owns(2, 9)).toBe(false)
    expect(host.owns(1, 10)).toBe(false)
    read(1, 9, { viewer: 3, firstRow: 1_000_000 })
    read(2, 10, { viewer: 3 })
    expect(reads.map(item => item.params)).toEqual([{ resultId: 9, firstRow: 1_000_000, maxRows: 100, viewer: 3 }])
    expect(port().ends().map(end => [end.rid, !end.ok && end.code])).toEqual([[2, 'RESULT_UNAVAILABLE']])
    expect(port().posted.filter(message => message.t === 'query').map(message => message.t === 'query' && message.event.type)).toEqual(['resultSet.residence', 'resultSet.opened', 'resultSet.residence'])
    // A viewer id is a positive 31-bit number.
    read(3, 9, { viewer: 0 })
    read(4, 9, { viewer: 2 ** 31 })
    expect(port().ends().slice(1).map(end => [end.rid, !end.ok && end.code])).toEqual([[3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST']])
  })

  it('forwards pages as exact-size ArrayBuffers in sequence, then the end', async () => {
    const { host, read, reads, port } = fixture()
    host.own([descriptor(7)])
    read(1)
    const backing = new Uint8Array(64)
    backing.set([1, 2, 3, 4, 5], 8)
    reads[0].sink.data(1, backing.slice(8, 13).buffer)
    reads[0].sink.data(2, new Uint8Array([9]).buffer)
    reads[0].resolve({ nextRow: 100, rowsAvailable: 100, complete: true, pages: 2, rows: 100 })
    await settle()
    const pages = port().posted.filter(message => message.t === 'page')
    expect(pages.map(page => page.t === 'page' && [page.rid, page.seq, [...new Uint8Array(page.body)], page.body.byteLength])).toEqual([[1, 1, [1, 2, 3, 4, 5], 5], [1, 2, [9], 1]])
    expect(port().posted.at(-1)).toEqual({ t: 'end', rid: 1, ok: true, result: { nextRow: 100, rowsAvailable: 100, complete: true, pages: 2, rows: 100 } })
    // A view into a larger buffer is copied; a whole buffer is passed as it is.
    const view = backing.subarray(8, 13)
    expect(toExactArrayBuffer(view).byteLength).toBe(5)
    expect(toExactArrayBuffer(view)).not.toBe(backing.buffer)
    expect(toExactArrayBuffer(backing)).toBe(backing.buffer)
  })

  it('ends a failed read with the backend error code', async () => {
    const { host, read, reads, port } = fixture()
    host.own([descriptor(7)])
    read(1)
    reads[0].reject(new BackendError('BACKEND_LOST', 'The SQL backend stopped before answering. The request was not retried.'))
    await settle()
    expect(port().posted.at(-1)).toEqual({ t: 'end', rid: 1, ok: false, code: 'BACKEND_LOST', message: 'The SQL backend stopped before answering. The request was not retried.' })
  })

  it('clamps credit to 16 MiB outstanding per stream and 64 MiB per port', () => {
    const { host, read, reads, port } = fixture()
    host.own([descriptor(7)])
    for (let rid = 1; rid <= 4; rid++) read(rid, 7, { credit: 16 * MiB })
    expect(reads.map(item => item.credit)).toEqual([16 * MiB, 16 * MiB, 16 * MiB, 16 * MiB])
    // The port is full: a new stream still gets the minimum, so it can make progress.
    read(5, 7, { credit: 16 * MiB })
    expect(reads[4].credit).toBe(64 * 1024)
    port().send({ t: 'credit', rid: 1, bytes: MiB })
    expect(reads[0].credits).toEqual([])
    // The page frees room on the port: the credit held back goes out first, then as much of the next as fits.
    reads[0].sink.data(1, new ArrayBuffer(2 * MiB))
    expect(reads[0].credits).toEqual([MiB])
    port().send({ t: 'credit', rid: 1, bytes: 16 * MiB })
    expect(reads[0].credits).toEqual([MiB, MiB - 64 * 1024])
    port().send({ t: 'credit', rid: 99, bytes: MiB })
  })

  it('passes on credit the port held back once other streams end, so no stream stalls', async () => {
    const { host, read, reads, port } = fixture()
    host.own([descriptor(7)])
    for (let rid = 1; rid <= 16; rid++) read(rid, 7, { credit: 4 * MiB })
    read(17, 7, { credit: 4 * MiB })
    expect(reads[16].credit).toBe(64 * 1024)
    // The backend sends while credit is positive, so one 256 KiB page overdraws the stream; the worker credits it back.
    reads[16].sink.data(1, new ArrayBuffer(256 * 1024))
    port().send({ t: 'credit', rid: 17, bytes: 256 * 1024 })
    expect(reads[16].credits).toEqual([])
    for (const stream of reads.slice(0, 16)) stream.resolve({ nextRow: 0, rowsAvailable: 0, complete: true, pages: 0, rows: 0 })
    await settle()
    expect(reads[16].credits).toEqual([256 * 1024])
  })

  it('allows at most 64 outstanding requests', () => {
    const { host, read, reads, port } = fixture()
    host.own([descriptor(7)])
    for (let rid = 1; rid <= 65; rid++) read(rid, 7, { credit: 64 * 1024 })
    expect(reads).toHaveLength(64)
    expect(port().ends()).toEqual([{ t: 'end', rid: 65, ok: false, code: 'TOO_MANY_REQUESTS', message: 'Too many pending backend requests.' }])
  })

  it('cancels streams on request, when the port closes, and when a new port replaces it', () => {
    const { host, read, reads, port, frame } = fixture()
    host.own([descriptor(7)])
    read(1)
    read(2)
    port().send({ t: 'cancel', rid: 1 })
    expect(reads[0].cancels).toEqual([1])
    const first = port()
    host.open(frame)
    expect(first.closed).toBe(true)
    expect(reads.map(item => item.cancels)).toEqual([[1, 3], [3]])
    // Pages and answers for the old port's streams go nowhere.
    reads[1].sink.data(1, new ArrayBuffer(4))
    expect(port().posted.some(message => message.t === 'page')).toBe(false)
    read(3)
    port().hangUp()
    expect(reads[2].cancels).toEqual([3])
    expect(host.isOpen).toBe(false)
  })

  it('limits opens to 10 a minute within one page load', () => {
    let now = 0
    const { host, frame } = fixture({ now: () => now })
    for (let open = 1; open < 10; open++) host.open(frame)
    expect(() => host.open(frame)).toThrow('reopened too often')
    now = 60_001
    expect(() => host.open(frame)).not.toThrow()
    for (let open = 1; open < 10; open++) host.open(frame)
    expect(() => host.open(frame)).toThrow('reopened too often')
    // A reload starts a new page, whose first open must not fail because of the previous page's.
    host.reset()
    expect(host.isOpen).toBe(false)
    expect(() => host.open(frame)).not.toThrow()
  })

  it('routes query events by query id, owning the results they open, and forwards memory', () => {
    const { host, read, reads, port } = fixture()
    const opened: QueryEvent = { type: 'resultSet.opened', descriptor: { generation: 1, resultId: 9, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: [{ name: 'a', dataType: 'int', wire: 'text', nullable: true }], rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, truncatedCells: 0, state: 'open', incomplete: false } }
    host.queryEvent('query-1', opened)
    host.memory('results', { usedBytes: 10, globalBytes: 100, seq: 7, generation: 1 })
    expect(port().posted.slice(-2)).toEqual([{ t: 'query', queryId: 'query-1', event: opened }, { t: 'memory', feature: 'results', usedBytes: 10, globalBytes: 100, generation: 1, seq: 7 }])
    read(1, 9)
    expect(reads).toHaveLength(1)
  })

  it('replays each feature’s newest sample when the port opens, and drops samples from a retired backend', () => {
    const { host, frame, port } = fixture()
    host.close()
    host.memory('results', { usedBytes: 0, globalBytes: 200, generation: 1, seq: 1 })
    host.memory('index', { usedBytes: 70, globalBytes: 100, generation: 1, seq: 1 })
    host.querySummary(summaryOf([], { budget: { usedBytes: 80, globalBytes: 200, queryBytes: 100, generation: 1, seq: 3 } }))
    host.memory('results', { usedBytes: 20, globalBytes: 200, generation: 1, seq: 2 })
    host.open(frame)
    expect(port().posted).toEqual([
      { t: 'backend', generation: 1, status: 'ready' },
      { t: 'memory', feature: 'results', usedBytes: 80, globalBytes: 200, generation: 1, seq: 3 },
      { t: 'memory', feature: 'index', usedBytes: 70, globalBytes: 100, generation: 1, seq: 1 }
    ])
    host.backendState({ status: 'restarting', generation: 1, retryInMs: 10 })
    host.memory('index', { usedBytes: 90, globalBytes: 100, generation: 1, seq: 2 })
    host.backendState({ status: 'starting', generation: 2 })
    host.memory('results', { usedBytes: 60, globalBytes: 200, generation: 1, seq: 4 })
    host.open(frame)
    expect(port().posted).toEqual([{ t: 'backend', generation: 2, status: 'starting' }])
  })

  it('carries the saved index’s figures with the index’s sample, to an open port and to one opened later', () => {
    const { host, frame, port } = fixture()
    const store = { mode: 'encrypted', files: 12, bytes: 3 * 1048576, limitBytes: 2048 * 1048576 } as const
    host.memory('index', { usedBytes: 70, globalBytes: 100, generation: 1, seq: 1, store })
    expect(port().posted.at(-1)).toEqual({ t: 'memory', feature: 'index', usedBytes: 70, globalBytes: 100, generation: 1, seq: 1, store })
    // A sample from before main configured the store has none, and the earlier one is not carried over to it.
    host.memory('index', { usedBytes: 80, globalBytes: 100, generation: 1, seq: 2 })
    expect(port().posted.at(-1)).toEqual({ t: 'memory', feature: 'index', usedBytes: 80, globalBytes: 100, generation: 1, seq: 2 })
    host.memory('index', { usedBytes: 80, globalBytes: 100, generation: 1, seq: 3, store: { ...store, mode: 'noKeyStore', files: 0, bytes: 0 } })
    host.close()
    host.open(frame)
    expect(port().posted.at(-1)).toEqual({ t: 'memory', feature: 'index', usedBytes: 80, globalBytes: 100, generation: 1, seq: 3, store: { ...store, mode: 'noKeyStore', files: 0, bytes: 0 } })
  })

  it('does not own a closed result again when a load summary names it released', async () => {
    const { host, backend, port, reads } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'close', rid: 1, generation: 1, resultIds: [7] })
    await settle()
    expect(backend.close).toHaveBeenCalledWith(1, [7])
    expect(host.owns(1, 7)).toBe(false)
    // The load stopped by the close answers a summary whose set is released (RemoteQueryAsync's finally/return).
    host.querySummary(summaryOf([fullDescriptor(7, { state: 'released', residence: 'remote', revision: 2 })]))
    const afterSummary = host.owns(1, 7)
    port().send({ t: 'read', rid: 2, generation: 1, resultId: 7, firstRow: 0, maxRows: 100, credit: 4 * MiB })
    expect({ afterSummary, forwarded: reads.length }).toEqual({ afterSummary: false, forwarded: 0 })
  })

  it('does not own a closed result again when a residence event names it released', async () => {
    const { host, backend, port, reads } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'close', rid: 1, generation: 1, resultIds: [7] })
    await settle()
    expect(backend.close).toHaveBeenCalledWith(1, [7])
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.residence', descriptor: fullDescriptor(7, { state: 'released', residence: 'remote', revision: 2 }) })
    const afterEvent = host.owns(1, 7)
    port().send({ t: 'read', rid: 2, generation: 1, resultId: 7, firstRow: 0, maxRows: 100, credit: 4 * MiB })
    expect({ afterEvent, forwarded: reads.length }).toEqual({ afterEvent: false, forwarded: 0 })
    // One still owned that the backend released (Close Results from elsewhere) is disowned by the event.
    host.own([descriptor(8)])
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.residence', descriptor: fullDescriptor(8, { state: 'released', residence: 'remote', revision: 2 }) })
    expect(host.owns(1, 8)).toBe(false)
  })

  it('does not own a closed result again when a residence event sent before the close arrives', async () => {
    const { host, backend, port, reads } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'close', rid: 1, generation: 1, resultIds: [7] })
    await settle()
    expect(backend.close).toHaveBeenCalledWith(1, [7])
    host.queryEvent(crypto.randomUUID(), { type: 'resultSet.residence', descriptor: fullDescriptor(7, { state: 'open', residence: 'remote', revision: 2 }) })
    const afterEvent = host.owns(1, 7)
    port().send({ t: 'read', rid: 2, generation: 1, resultId: 7, firstRow: 0, maxRows: 100, credit: 4 * MiB })
    expect({ afterEvent, forwarded: reads.length }).toEqual({ afterEvent: false, forwarded: 0 })
  })

  it('closes only owned results of the current generation', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7), descriptor(8)])
    port().send({ t: 'close', rid: 1, generation: 1, resultIds: [7, 99] })
    port().send({ t: 'close', rid: 2, generation: 2, resultIds: [8] })
    await settle()
    expect(backend.close).toHaveBeenCalledTimes(1)
    expect(backend.close).toHaveBeenCalledWith(1, [7])
    expect(port().ends()).toEqual([{ t: 'end', rid: 2, ok: true, result: { closed: 0, usedBytes: 0 } }, { t: 'end', rid: 1, ok: true, result: { closed: 1, usedBytes: 0 } }])
    expect(host.ownedCount).toBe(1)
  })
  it('reads row sizes only of owned results of the current generation, within the schema bounds', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'rowBytes', rid: 1, generation: 1, resultId: 7, firstRow: 0, count: 2 })
    port().send({ t: 'rowBytes', rid: 2, generation: 1, resultId: 8, firstRow: 0, count: 2 })
    port().send({ t: 'rowBytes', rid: 3, generation: 2, resultId: 7, firstRow: 0, count: 2 })
    port().send({ t: 'rowBytes', rid: 4, generation: 1, resultId: 7, firstRow: 0, count: 16_385 })
    port().send({ t: 'rowBytes', rid: 5, generation: 1, resultId: 7, firstRow: -1, count: 1 })
    port().send({ t: 'rowBytes', rid: 6, generation: 1, resultId: 7, firstRow: 0, count: 1, extra: true })
    await settle()
    expect(backend.rowBytes).toHaveBeenCalledTimes(1)
    expect(backend.rowBytes).toHaveBeenCalledWith(1, { resultId: 7, firstRow: 0, count: 2 })
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [1, 'ok']])
    expect(port().ends().at(-1)).toEqual({ t: 'end', rid: 1, ok: true, result: { firstRow: 0, bytes: [4, 8], rowsAvailable: 2, estimated: [1] } })
  })
  it('sorts only owned results of the current generation, within the schema bounds, and relays a well formed view', async () => {
    const { host, backend, port, views, read, reads } = fixture()
    host.own([descriptor(7)])
    const key = { column: 0, descending: true, mode: 'value' }
    port().send({ t: 'view', rid: 1, generation: 1, resultId: 7, sort: [key], replaces: 3 })
    port().send({ t: 'view', rid: 2, generation: 1, resultId: 8, sort: [key] })
    port().send({ t: 'view', rid: 3, generation: 2, resultId: 7, sort: [key] })
    port().send({ t: 'view', rid: 4, generation: 1, resultId: 7, sort: [] })
    port().send({ t: 'view', rid: 5, generation: 1, resultId: 7, sort: Array.from({ length: 17 }, (_, column) => ({ ...key, column })) })
    port().send({ t: 'view', rid: 6, generation: 1, resultId: 7, sort: [{ ...key, mode: 'length' }] })
    port().send({ t: 'view', rid: 7, generation: 1, resultId: 7, sort: [{ ...key, column: 4096 }] })
    port().send({ t: 'view', rid: 8, generation: 1, resultId: 7, sort: [{ ...key, extra: true }] })
    port().send({ t: 'view', rid: 9, generation: 1, resultId: 7, sort: [key] })
    expect(views.map(view => view.params)).toEqual([{ resultId: 7, sort: [key], replaces: 3 }, { resultId: 7, sort: [key] }])
    views[0].resolve({ viewId: 4, rows: 10, baseRows: 40, complete: true, approximate: false })
    // A view that does not say how many rows it was built from is refused like a negative count.
    views[1].resolve({ viewId: 5, rows: 1, complete: true, approximate: false } as never)
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [1, 'ok'], [9, 'BACKEND_ERROR']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { viewId: 4, rows: 10, baseRows: 40, complete: true, approximate: false } })
    // Reads and row sizes through a view carry its id to the backend.
    read(10, 7, { viewId: 4 })
    expect(reads.at(-1)!.params).toEqual({ resultId: 7, firstRow: 0, maxRows: 100, viewId: 4 })
    port().send({ t: 'rowBytes', rid: 11, generation: 1, resultId: 7, firstRow: 0, count: 2, viewId: 4 })
    await settle()
    expect(backend.rowBytes).toHaveBeenLastCalledWith(1, { resultId: 7, firstRow: 0, count: 2, viewId: 4 })
  })
  it('relays the op.progress of a request to the worker on its rid only while it is in flight on the same port', async () => {
    const { host, port, views } = fixture()
    host.own([descriptor(7)])
    const key = { column: 0, descending: true, mode: 'value' }
    port().send({ t: 'view', rid: 1, generation: 1, resultId: 7, sort: [key] })
    views[0].onProgress!({ type: 'op.progress', phase: 'keys', percent: 30 })
    views[0].onProgress!({ type: 'op.progress', phase: 'identify' })
    expect(port().posted.filter(message => message.t === 'progress')).toEqual([{ t: 'progress', rid: 1, phase: 'keys', percent: 30 }, { t: 'progress', rid: 1, phase: 'identify' }])
    views[0].resolve({ viewId: 4, rows: 10, baseRows: 40, complete: true, approximate: false })
    await settle()
    views[0].onProgress!({ type: 'op.progress', phase: 'sort', percent: 90 })
    expect(port().posted.filter(message => message.t === 'progress')).toHaveLength(2)
  })
  it('takes a keepRows filter as cells or as 1 to 4,095 rows, with no column, and relays it only resolved to rows', async () => {
    const { host, port, views } = fixture()
    host.own([descriptor(7)])
    const cells = { op: 'keepRows', cells: { ranges: [[0, 2], [5, 1]], viewId: 4 } }
    const rows = { op: 'keepRows', rows: Array.from({ length: 4095 }, (_, row) => row) }
    const view = (rid: number, filter: unknown) => port().send({ t: 'view', rid, generation: 1, resultId: 7, sort: [], filters: [filter] })
    view(1, cells)
    view(2, rows)
    view(3, { op: 'keepRows', rows: [] })
    view(4, { op: 'keepRows', rows: Array.from({ length: 4096 }, (_, row) => row) })
    view(5, { op: 'keepRows', column: 0, rows: [1] })
    view(6, { op: 'keepRows', rows: [1], nulls: false })
    view(7, { op: 'keepRows', cells: { ranges: Array.from({ length: 257 }, (_, row) => [row, 1]) } })
    view(8, { op: 'keepRows' })
    view(9, { op: 'keepRows', rows: [1], cells: { ranges: [[0, 1]] } })
    view(10, { op: 'keepRows', rows: [-1] })
    view(11, cells)
    view(12, cells)
    expect(views.map(item => item.params)).toEqual([cells, rows, cells, cells].map(filter => ({ resultId: 7, sort: [], filters: [filter] })))
    const resolved = { viewId: 6, rows: 3, baseRows: 9, complete: true, approximate: false, filters: [{ op: 'keepRows', rows: [0, 1, 5] }] }
    views[0].resolve(resolved)
    views[1].resolve({ ...resolved, viewId: 7, filters: [rows] })
    // An answer still naming cells, or keeping no rows, is not relayed.
    views[2].resolve({ ...resolved, viewId: 8, filters: [cells] })
    views[3].resolve({ ...resolved, viewId: 9, filters: [{ op: 'keepRows', rows: [] }] })
    await settle()
    expect(codes(port())).toEqual([...[3, 4, 5, 6, 7, 8, 9, 10].map(rid => [rid, 'INVALID_REQUEST']), [1, 'ok'], [2, 'ok'], [11, 'BACKEND_ERROR'], [12, 'BACKEND_ERROR']])
  })
  it('filters within the schema bounds, copies only the filters\' members, and relays a view only with each filter resolved', async () => {
    const { host, port, views } = fixture()
    host.own([descriptor(7)])
    const cells = { op: 'in', column: 1, cells: { ranges: [[0, 2], [5, 1]], viewId: 4 } }
    const rows = { op: 'notIn', column: 0, rows: [3], nulls: true }
    const dups = { op: 'duplicates', columns: [0, 1] }
    port().send({ t: 'view', rid: 1, generation: 1, resultId: 7, sort: [], filters: [cells, rows, dups] })
    port().send({ t: 'view', rid: 2, generation: 1, resultId: 7, sort: [], filters: [] })
    port().send({ t: 'view', rid: 3, generation: 1, resultId: 7, sort: [], filters: Array.from({ length: 17 }, () => rows) })
    port().send({ t: 'view', rid: 4, generation: 1, resultId: 7, sort: [], filters: [{ op: 'in', column: 1, rows: Array.from({ length: 4097 }, (_, row) => row) }] })
    port().send({ t: 'view', rid: 5, generation: 1, resultId: 7, sort: [], filters: [{ op: 'in', column: 1, cells: { ranges: Array.from({ length: 257 }, (_, row) => [row, 1]) } }] })
    port().send({ t: 'view', rid: 6, generation: 1, resultId: 7, sort: [], filters: [{ op: 'in', column: 1, cells: { ranges: [[0, 0]] } }] })
    port().send({ t: 'view', rid: 7, generation: 1, resultId: 7, sort: [], filters: [{ op: 'in', column: 1, rows: [1], cells: { ranges: [[0, 1]] } }] })
    port().send({ t: 'view', rid: 8, generation: 1, resultId: 7, sort: [], filters: [{ op: 'duplicates', columns: [1, 1] }] })
    port().send({ t: 'view', rid: 9, generation: 1, resultId: 7, sort: [], filters: [{ op: 'like', column: 1, rows: [1] }] })
    port().send({ t: 'view', rid: 10, generation: 1, resultId: 7, sort: [], filters: [{ op: 'in', column: 1, rows: [-1] }] })
    port().send({ t: 'view', rid: 11, generation: 1, resultId: 7, sort: [], filters: [{ ...rows, extra: true }] })
    port().send({ t: 'view', rid: 12, generation: 1, resultId: 7, sort: [], filters: [rows] })
    port().send({ t: 'view', rid: 13, generation: 1, resultId: 7, sort: [], filters: [rows] })
    expect(views.map(view => view.params)).toEqual([{ resultId: 7, sort: [], filters: [cells, rows, dups] }, { resultId: 7, sort: [], filters: [rows] }, { resultId: 7, sort: [], filters: [rows] }])
    const resolved = [{ op: 'in', column: 1, rows: [0, 5], nulls: false }, { op: 'notIn', column: 0, rows: [3], nulls: true }, dups]
    views[0].resolve({ viewId: 6, rows: 3, baseRows: 3, complete: true, approximate: false, filters: resolved })
    // A view that answers fewer filters than asked, or a filter still naming cells, is not relayed.
    views[1].resolve({ viewId: 7, rows: 3, baseRows: 3, complete: true, approximate: false })
    views[2].resolve({ viewId: 8, rows: 3, baseRows: 3, complete: true, approximate: false, filters: [{ op: 'in', column: 1, cells: { ranges: [[0, 1]] } }] })
    await settle()
    expect(codes(port())).toEqual([...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(rid => [rid, 'INVALID_REQUEST']), [1, 'ok'], [12, 'BACKEND_ERROR'], [13, 'BACKEND_ERROR']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { viewId: 6, rows: 3, baseRows: 3, complete: true, approximate: false, filters: resolved } })
  })
  it('cancels a sort on the worker\'s cancel and when the port closes, and closes views of owned results', async () => {
    const { host, backend, port, views } = fixture()
    host.own([descriptor(7)])
    const key = { column: 1, descending: false, mode: 'chars' }
    port().send({ t: 'view', rid: 1, generation: 1, resultId: 7, sort: [key] })
    port().send({ t: 'cancel', rid: 1 })
    expect(views[0].cancels).toEqual([cancelReasons.user])
    views[0].reject(new BackendError('CANCELLED', 'The request was cancelled.'))
    port().send({ t: 'viewClose', rid: 2, generation: 1, resultId: 7, viewIds: [4, 5] })
    port().send({ t: 'viewClose', rid: 3, generation: 1, resultId: 8, viewIds: [4] })
    port().send({ t: 'viewClose', rid: 4, generation: 1, resultId: 7, viewIds: [] })
    port().send({ t: 'viewClose', rid: 5, generation: 1, resultId: 7, viewIds: Array.from({ length: 65 }, (_, index) => index + 1) })
    await settle()
    expect(backend.viewClose).toHaveBeenCalledTimes(1)
    expect(backend.viewClose).toHaveBeenCalledWith(1, { resultId: 7, viewIds: [4, 5] })
    expect(port().ends().find(end => end.rid === 2)).toEqual({ t: 'end', rid: 2, ok: true, result: { closed: 2 } })
    expect(codes(port()).filter(([rid]) => rid !== 1)).toEqual([[3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [2, 'ok']])
    port().send({ t: 'view', rid: 6, generation: 1, resultId: 7, sort: [key] })
    port().hangUp()
    expect(views[1].cancels).toHaveLength(1)
    // Built before the cancel reached the backend: with no port left to own it, main closes the view itself.
    views[1].resolve({ viewId: 9, rows: 1, baseRows: 1, complete: true, approximate: false })
    await settle()
    expect(backend.viewClose).toHaveBeenLastCalledWith(1, { resultId: 7, viewIds: [9] })
  })
  it('identifies, reads and finds row identities only for owned results of the current generation, within bounds', async () => {
    const { host, backend, port, identifies } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'identify', rid: 1, generation: 1, resultId: 7, by: 'auto' })
    port().send({ t: 'identify', rid: 2, generation: 1, resultId: 8, by: 'auto' })
    port().send({ t: 'identify', rid: 3, generation: 1, resultId: 7, by: 'column' })
    port().send({ t: 'identify', rid: 4, generation: 1, resultId: 7, by: 'row', column: 1 })
    port().send({ t: 'identify', rid: 5, generation: 1, resultId: 7, by: 'key' })
    port().send({ t: 'identify', rid: 6, generation: 1, resultId: 7, by: 'column', column: 2 })
    expect(identifies.map(item => item.params)).toEqual([{ resultId: 7, by: 'auto' }, { resultId: 7, by: 'column', column: 2 }])
    identifies[0].resolve({ column: -1, unique: false, approximate: false, rows: 4 })
    // An answer for another column than the one asked is the backend's mistake.
    identifies[1].resolve({ column: 3, unique: true, approximate: false, rows: 4 })
    port().send({ t: 'rowIds', rid: 7, generation: 1, resultId: 7, firstRow: 0, count: 2, viewId: 4 })
    port().send({ t: 'rowIds', rid: 8, generation: 1, resultId: 7, firstRow: 0, count: 16_385 })
    port().send({ t: 'findRows', rid: 9, generation: 1, resultId: 7, ids: [1, 2 ** 53 - 1] })
    port().send({ t: 'findRows', rid: 10, generation: 1, resultId: 7, ids: [] })
    port().send({ t: 'findRows', rid: 11, generation: 1, resultId: 7, ids: [-1] })
    port().send({ t: 'findRows', rid: 12, generation: 1, resultId: 7, ids: Array.from({ length: 10_001 }, (_, id) => id) })
    port().send({ t: 'findRows', rid: 13, generation: 2, resultId: 7, ids: [1] })
    await settle()
    expect(backend.rowIds).toHaveBeenCalledWith(1, { resultId: 7, firstRow: 0, count: 2, viewId: 4 })
    expect(backend.findRows).toHaveBeenCalledWith(1, { resultId: 7, ids: [1, 2 ** 53 - 1] })
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [10, 'INVALID_REQUEST'], [11, 'INVALID_REQUEST'], [12, 'INVALID_REQUEST'], [13, 'RESULT_UNAVAILABLE'], [1, 'ok'], [6, 'BACKEND_ERROR'], [7, 'ok'], [9, 'ok']])
    expect(port().ends().find(end => end.rid === 9)).toEqual({ t: 'end', rid: 9, ok: true, result: { positions: [0, 5], marks: [0, 1], truncated: false, rows: 6 } })
    // Answers that name a mark not asked, positions out of order or past the rows, or more ids than asked are refused.
    vi.mocked(backend.findRows)
      .mockResolvedValueOnce({ positions: [0], marks: [2], truncated: false, rows: 6 })
      .mockResolvedValueOnce({ positions: [3, 1], marks: [0, 0], truncated: false, rows: 6 })
      .mockResolvedValueOnce({ positions: [6], marks: [0], truncated: false, rows: 6 })
    vi.mocked(backend.rowIds).mockResolvedValueOnce({ firstRow: 0, ids: [1, 2, 3], rows: 9 })
    for (const rid of [14, 15, 16]) port().send({ t: 'findRows', rid, generation: 1, resultId: 7, ids: [1, 2] })
    port().send({ t: 'rowIds', rid: 17, generation: 1, resultId: 7, firstRow: 0, count: 2 })
    await settle()
    expect(codes(port()).slice(-4)).toEqual([[14, 'BACKEND_ERROR'], [15, 'BACKEND_ERROR'], [16, 'BACKEND_ERROR'], [17, 'BACKEND_ERROR']])
    // The worker's cancel stops an identify, as it does a sort.
    port().send({ t: 'identify', rid: 18, generation: 1, resultId: 7, by: 'row' })
    port().send({ t: 'cancel', rid: 18 })
    expect(identifies[2].cancels).toEqual([cancelReasons.user])
  })
  it('relays a comparison seek member by member, answers hidden only to a partner request, and refuses a malformed one', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'diffSeek', rid: 1, generation: 1, resultId: 7, viewId: 3, from: -1, direction: 'next' })
    port().send({ t: 'diffSeek', rid: 2, generation: 1, resultId: 7, partnerOf: 4 })
    port().send({ t: 'diffSeek', rid: 3, generation: 1, resultId: 7, from: 0 })
    port().send({ t: 'diffSeek', rid: 4, generation: 1, resultId: 7, from: 0, direction: 'next', partnerOf: 1 })
    port().send({ t: 'diffSeek', rid: 5, generation: 1, resultId: 7, from: -2, direction: 'previous' })
    port().send({ t: 'diffSeek', rid: 6, generation: 1, resultId: 7 })
    port().send({ t: 'diffSeek', rid: 7, generation: 1, resultId: 8, from: 0, direction: 'next' })
    await settle()
    expect(vi.mocked(backend.diffSeek).mock.calls).toEqual([[1, { resultId: 7, viewId: 3, from: -1, direction: 'next' }], [1, { resultId: 7, partnerOf: 4 }]])
    expect(Object.fromEntries(codes(port()))).toEqual({ 1: 'ok', 2: 'ok', 3: 'INVALID_REQUEST', 4: 'INVALID_REQUEST', 5: 'INVALID_REQUEST', 6: 'INVALID_REQUEST', 7: 'RESULT_UNAVAILABLE' })
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { row: 4, column: 2, index: 3, total: 7, rows: 9 } })
    expect(port().ends().find(end => end.rid === 2)).toEqual({ t: 'end', rid: 2, ok: true, result: { hidden: true } })
    // Hidden answers only a partner request; a unit past the total, or members it does not have, are the backend's mistakes.
    vi.mocked(backend.diffSeek)
      .mockResolvedValueOnce({ hidden: true })
      .mockResolvedValueOnce({ row: 1, column: 0, index: 3, total: 2, rows: 5 })
      .mockResolvedValueOnce({ none: true, row: 1 } as never)
      .mockResolvedValueOnce({ none: true })
    for (const rid of [8, 9, 10, 11]) port().send({ t: 'diffSeek', rid, generation: 1, resultId: 7, from: 0, direction: 'previous' })
    await settle()
    expect(codes(port()).slice(-4)).toEqual([[8, 'BACKEND_ERROR'], [9, 'BACKEND_ERROR'], [10, 'BACKEND_ERROR'], [11, 'ok']])
    // A row past the rows shown, or a partner landing anywhere but the first column, is the backend's mistake too.
    vi.mocked(backend.diffSeek)
      .mockResolvedValueOnce({ row: 5, column: 0, index: 1, total: 2, rows: 5 })
      .mockResolvedValueOnce({ row: 1, column: 3, index: 1, total: 2, rows: 5 })
      .mockResolvedValueOnce({ row: 1, column: 0, index: 1, total: 2, rows: 5 })
    port().send({ t: 'diffSeek', rid: 12, generation: 1, resultId: 7, from: 0, direction: 'next' })
    port().send({ t: 'diffSeek', rid: 13, generation: 1, resultId: 7, partnerOf: 2 })
    port().send({ t: 'diffSeek', rid: 14, generation: 1, resultId: 7, partnerOf: 2 })
    await settle()
    expect(codes(port()).slice(-3)).toEqual([[12, 'BACKEND_ERROR'], [13, 'BACKEND_ERROR'], [14, 'ok']])
  })
  it('copies a kind filter member by member', async () => {
    const { host, port, views } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'view', rid: 1, generation: 1, resultId: 7, sort: [], filters: [{ op: 'kind', kinds: ['changed', 'added'] }] })
    port().send({ t: 'view', rid: 2, generation: 1, resultId: 7, sort: [], filters: [{ op: 'kind', kinds: ['added', 'added'] }] })
    port().send({ t: 'view', rid: 3, generation: 1, resultId: 7, sort: [], filters: [{ op: 'kind', kinds: [] }] })
    port().send({ t: 'view', rid: 4, generation: 1, resultId: 7, sort: [], filters: [{ op: 'kind', kinds: ['moved'] }] })
    port().send({ t: 'view', rid: 5, generation: 1, resultId: 7, sort: [], filters: [{ op: 'kind', kinds: ['added'], column: 0 }] })
    await settle()
    expect(views.map(view => view.params.filters)).toEqual([[{ op: 'kind', kinds: ['changed', 'added'] }]])
    expect(codes(port()).filter(([, code]) => code !== 'ok').map(([rid]) => rid)).toEqual([2, 3, 4, 5])
  })
  it('compares only two owned results of the current generation, owns the diff it answers, and closes one answered after its port went', async () => {
    const { host, backend, port, diffs } = fixture()
    host.own([descriptor(7), descriptor(8)])
    const diffDescriptor = (resultId: number) => ({
      resultId, index: 1, batchNumber: 1, iteration: 1, kind: 'diff', columns: [{ name: '', dataType: 'nvarchar(1)', wire: 'text', nullable: true }],
      rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 10, truncatedCells: 0, state: 'complete', incomplete: false
    })
    const answer = (resultId: number) => ({ descriptor: diffDescriptor(resultId), match: { mode: 'auto', columns: ['Id'] }, same: 1, changed: 0, added: 1, removed: 0, soft: 0, approximate: false, leftOnly: [], rightOnly: ['Extra'], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'unified' })
    port().send({ t: 'diff', rid: 1, generation: 1, resultId: 7, right: 8, exact: false, context: 1 })
    port().send({ t: 'diff', rid: 2, generation: 1, resultId: 7, right: 9, exact: false, context: 1 })
    port().send({ t: 'diff', rid: 3, generation: 1, resultId: 7, right: 7, exact: false, context: 1 })
    port().send({ t: 'diff', rid: 4, generation: 1, resultId: 7, right: 8, exact: false, context: 101 })
    port().send({ t: 'diff', rid: 5, generation: 2, resultId: 7, right: 8, exact: true, context: -1 })
    expect(diffs.map(item => item.params)).toEqual([{ left: 7, right: 8, exact: false, context: 1 }])
    diffs[0].resolve(answer(20))
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'RESULT_UNAVAILABLE'], [1, 'ok']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { ...answer(20), descriptor: { ...diffDescriptor(20), generation: 1 } } })
    expect(host.owns(1, 20)).toBe(true)
    // A diff whose descriptor is not a diff's is refused; the worker's cancel stops one.
    port().send({ t: 'diff', rid: 6, generation: 1, resultId: 7, right: 8, exact: true, context: 0 })
    diffs[1].resolve({ ...answer(21), descriptor: { ...diffDescriptor(21), kind: 'rows' } })
    port().send({ t: 'diff', rid: 7, generation: 1, resultId: 8, right: 7, exact: false, context: 1 })
    port().send({ t: 'cancel', rid: 7 })
    await settle()
    expect(codes(port()).slice(-1)).toEqual([[6, 'BACKEND_ERROR']])
    expect(diffs[2].cancels).toEqual([cancelReasons.user])
    expect(host.owns(1, 21)).toBe(false)
    // The refused answer still stored a result: main closes it by the id it names.
    expect(backend.close).toHaveBeenCalledWith(1, [21])
    // Answered after the page reloaded: no port owns the diff, so main closes it.
    port().send({ t: 'diff', rid: 8, generation: 1, resultId: 7, right: 8, exact: false, context: 1 })
    host.open({ postMessage() {} })
    diffs[3].resolve(answer(22))
    await settle()
    expect(backend.close).toHaveBeenLastCalledWith(1, [22])
  })
  it('passes a diff\'s match member by member, and refuses a malformed one before the backend is asked', async () => {
    const { host, port, diffs } = fixture()
    host.own([descriptor(7), descriptor(8)])
    port().send({ t: 'diff', rid: 1, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'columns', columns: [2, 0] } })
    port().send({ t: 'diff', rid: 2, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'position' } })
    port().send({ t: 'diff', rid: 3, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'columns', columns: Array.from({ length: 17 }, (_, at) => at) } })
    port().send({ t: 'diff', rid: 4, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'columns', columns: [1, 1] } })
    port().send({ t: 'diff', rid: 5, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'columns', columns: [] } })
    port().send({ t: 'diff', rid: 6, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'rows', columns: [0] } })
    port().send({ t: 'diff', rid: 7, generation: 1, resultId: 7, right: 8, exact: false, context: -1, match: { mode: 'key' } })
    await settle()
    expect(diffs.map(item => item.params)).toEqual([
      { left: 7, right: 8, exact: false, context: -1, match: { mode: 'columns', columns: [2, 0] } },
      { left: 7, right: 8, exact: false, context: -1, match: { mode: 'position' } }
    ])
    expect(codes(port())).toEqual([[3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST']])
  })
  it('copies a diff\'s layout, and forwards replaces only for an owned comparison of the same two inputs', async () => {
    const { host, port, diffs } = fixture()
    host.own([descriptor(7), descriptor(8), descriptor(9)])
    const diffDescriptor = (resultId: number) => ({
      resultId, index: 1, batchNumber: 1, iteration: 1, kind: 'diff', columns: [{ name: '', dataType: 'nvarchar(1)', wire: 'text', nullable: true }],
      rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 10, truncatedCells: 0, state: 'complete', incomplete: false
    })
    const answer = (resultId: number, layout: 'unified' | 'entry' = 'unified') => ({ descriptor: diffDescriptor(resultId), match: { mode: 'auto', columns: ['Id'] }, same: 1, changed: 0, added: 1, removed: 0, soft: 0, approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout })
    port().send({ t: 'diff', rid: 1, generation: 1, resultId: 7, right: 8, exact: false, context: -1, layout: 'entry' })
    diffs[0].resolve(answer(20, 'entry'))
    port().send({ t: 'diff', rid: 2, generation: 1, resultId: 7, right: 9, exact: false, context: -1 })
    diffs[1].resolve(answer(21))
    await settle()
    // Replacing 20 (of 7 and 8): the same inputs and the swapped ones are forwarded; other inputs, a result that is not a
    // comparison this port made, an unknown one and a malformed layout are refused before the backend is asked.
    port().send({ t: 'diff', rid: 3, generation: 1, resultId: 7, right: 8, exact: false, context: 0, layout: 'unified', replaces: 20 })
    port().send({ t: 'diff', rid: 4, generation: 1, resultId: 8, right: 7, exact: false, context: -1, replaces: 20 })
    port().send({ t: 'diff', rid: 5, generation: 1, resultId: 7, right: 9, exact: false, context: -1, replaces: 20 })
    port().send({ t: 'diff', rid: 6, generation: 1, resultId: 7, right: 8, exact: false, context: -1, replaces: 9 })
    port().send({ t: 'diff', rid: 7, generation: 1, resultId: 7, right: 8, exact: false, context: -1, replaces: 99 })
    port().send({ t: 'diff', rid: 8, generation: 1, resultId: 7, right: 8, exact: false, context: -1, layout: 'rows' })
    port().send({ t: 'diff', rid: 9, generation: 1, resultId: 7, right: 8, exact: false, context: -1, replaces: 0 })
    await settle()
    expect(diffs.map(item => item.params)).toEqual([
      { left: 7, right: 8, exact: false, context: -1, layout: 'entry' },
      { left: 7, right: 9, exact: false, context: -1 },
      { left: 7, right: 8, exact: false, context: 0, layout: 'unified', replaces: 20 },
      { left: 8, right: 7, exact: false, context: -1, replaces: 20 }
    ])
    expect(codes(port())).toEqual([[1, 'ok'], [2, 'ok'], [5, 'INVALID_REQUEST'], [6, 'RESULT_UNAVAILABLE'], [7, 'RESULT_UNAVAILABLE'], [8, 'INVALID_REQUEST'], [9, 'INVALID_REQUEST']])
    expect(port().ends().find(end => end.rid === 1)).toMatchObject({ ok: true, result: { layout: 'entry' } })
    // A comparison closed by the renderer can no longer be replaced.
    port().send({ t: 'close', rid: 11, generation: 1, resultIds: [20] })
    await settle()
    port().send({ t: 'diff', rid: 10, generation: 1, resultId: 7, right: 8, exact: false, context: -1, replaces: 20 })
    await settle()
    expect(diffs).toHaveLength(4)
    expect(codes(port()).filter(([rid]) => rid === 10)).toEqual([[10, 'RESULT_UNAVAILABLE']])
  })
  it('forwards replaces from a port opened again in the same page, and refuses them from the port of the next page', async () => {
    const { host, port, diffs, frame } = fixture()
    host.own([descriptor(7), descriptor(8)])
    const answer = { descriptor: { resultId: 20, index: 1, batchNumber: 1, iteration: 1, kind: 'diff', columns: [{ name: '', dataType: 'nvarchar(1)', wire: 'text', nullable: true }], rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 10, truncatedCells: 0, state: 'complete', incomplete: false },
      match: { mode: 'auto', columns: ['Id'] }, same: 1, changed: 0, added: 1, removed: 0, soft: 0, approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'entry' }
    port().send({ t: 'diff', rid: 1, generation: 1, resultId: 7, right: 8, exact: false, context: -1, layout: 'entry' })
    diffs[0].resolve(answer)
    await settle()
    expect(codes(port())).toEqual([[1, 'ok']])
    // The page's port opened again (a popped-out pane's grid uses the window's port too) still replaces it.
    const first = port()
    host.open(frame)
    expect(port()).not.toBe(first)
    port().send({ t: 'diff', rid: 2, generation: 1, resultId: 7, right: 8, exact: true, context: -1, replaces: 20 })
    await settle()
    expect(diffs.map(item => item.params.replaces)).toEqual([undefined, 20])
    // The next page's port does not: it did not make that comparison.
    host.reset()
    host.open(frame)
    port().send({ t: 'diff', rid: 3, generation: 1, resultId: 7, right: 8, exact: true, context: -1, replaces: 20 })
    await settle()
    expect(diffs).toHaveLength(2)
    expect(codes(port())).toEqual([[3, 'RESULT_UNAVAILABLE']])
  })
  it('accepts a whole-row diff, whose match names no column, and says which members a refused answer failed', async () => {
    const refusals: [string, readonly string[]][] = []
    const { host, port, diffs } = fixture({ onRefused: (method, issues) => refusals.push([method, issues]) })
    host.own([descriptor(7), descriptor(8)])
    const diffDescriptor = (resultId: number) => ({
      resultId, index: 1, batchNumber: 1, iteration: 1, kind: 'diff', columns: [{ name: '', dataType: 'nvarchar(1)', wire: 'text', nullable: true }],
      rowsRead: 110, rowsStored: 110, rowsAvailable: 110, bytesStored: 10, truncatedCells: 0, state: 'complete', incomplete: false
    })
    // As the backend sends a diff of results with no unique column (repeated rows, NULLs): matched by whole rows, no column named.
    const wholeRows = { descriptor: diffDescriptor(30), match: { mode: 'rows', columns: [] }, same: 45, changed: 0, added: 55, removed: 55, soft: 0, approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'unified' }
    port().send({ t: 'diff', rid: 1, generation: 1, resultId: 7, right: 8, exact: false, context: 1 })
    diffs[0].resolve(wholeRows)
    await settle()
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { ...wholeRows, descriptor: { ...diffDescriptor(30), generation: 1 } } })
    expect(refusals).toEqual([])
    // A refused answer still reaches the worker as the generic sentence; the hook names the failing members, not values.
    port().send({ t: 'diff', rid: 2, generation: 1, resultId: 7, right: 8, exact: false, context: 1 })
    diffs[1].resolve({ ...wholeRows, descriptor: diffDescriptor(31), match: null })
    await settle()
    expect(port().ends().find(end => end.rid === 2)).toMatchObject({ ok: false, code: 'BACKEND_ERROR', message: 'The results could not be compared.' })
    expect(refusals).toEqual([['results.diff', ['match: invalid_type']]])
  })
  it('pivots only owned results of the current generation within the schema bounds, owns the pivot it answers, and closes one refused or answered after its port went', async () => {
    const { host, backend, port, pivots } = fixture()
    host.own([descriptor(7)])
    const pivotDescriptor = (resultId: number, columns = 2) => ({
      resultId, index: 1, batchNumber: 1, iteration: 1, kind: 'pivot', columns: Array.from({ length: columns }, () => ({ name: 'c', dataType: 'bigint', wire: 'text', nullable: true })),
      rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 10, truncatedCells: 0, state: 'complete', incomplete: false
    })
    const answer = (resultId: number) => ({ descriptor: pivotDescriptor(resultId), rows: 5, rowGroups: 2, columnGroups: 0, approximate: false })
    const ask = { generation: 1, resultId: 7, rows: [0], values: [{ aggregate: 'count' }] }
    port().send({ t: 'pivot', rid: 1, ...ask, column: 1, viewId: 3, values: [{ aggregate: 'sum', column: 2 }] })
    port().send({ t: 'pivot', rid: 2, ...ask, resultId: 8 })
    port().send({ t: 'pivot', rid: 3, ...ask, generation: 2 })
    port().send({ t: 'pivot', rid: 4, ...ask, rows: [0, 0] })
    port().send({ t: 'pivot', rid: 5, ...ask, column: 0 })
    port().send({ t: 'pivot', rid: 6, ...ask, values: [] })
    port().send({ t: 'pivot', rid: 7, ...ask, values: [{ aggregate: 'sum' }] })
    port().send({ t: 'pivot', rid: 8, ...ask, rows: [0, 1, 2, 3, 4, 5, 6, 7, 8] })
    port().send({ t: 'pivot', rid: 9, ...ask, values: Array.from({ length: 17 }, () => ({ aggregate: 'count' })) })
    port().send({ t: 'pivot', rid: 10, ...ask, values: [{ aggregate: 'median', column: 1 }] })
    expect(pivots.map(item => item.params)).toEqual([{ resultId: 7, rows: [0], column: 1, viewId: 3, values: [{ aggregate: 'sum', column: 2 }] }])
    pivots[0].resolve(answer(30))
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [9, 'INVALID_REQUEST'], [10, 'INVALID_REQUEST'], [1, 'ok']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { ...answer(30), descriptor: { ...pivotDescriptor(30), generation: 1 } } })
    expect(host.owns(1, 30)).toBe(true)
    // A pivot answered with too few columns, the wrong kind or more shown groups than groups is refused, and the result it stored closed.
    port().send({ t: 'pivot', rid: 11, ...ask, values: [{ aggregate: 'count' }, { aggregate: 'max', column: 1 }] })
    pivots[1].resolve(answer(31))
    port().send({ t: 'pivot', rid: 12, ...ask })
    pivots[2].resolve({ ...answer(32), descriptor: { ...pivotDescriptor(32), kind: 'rows' } })
    port().send({ t: 'pivot', rid: 13, ...ask })
    pivots[3].resolve({ ...answer(33), rowGroups: 3 })
    await settle()
    expect(codes(port()).slice(-3)).toEqual([[11, 'BACKEND_ERROR'], [12, 'BACKEND_ERROR'], [13, 'BACKEND_ERROR']])
    for (const resultId of [31, 32, 33]) {
      expect(host.owns(1, resultId)).toBe(false)
      expect(backend.close).toHaveBeenCalledWith(1, [resultId])
    }
    // The worker's cancel stops one; answered after the page reloaded, no port owns the pivot, so main closes it.
    port().send({ t: 'pivot', rid: 14, ...ask })
    port().send({ t: 'cancel', rid: 14 })
    expect(pivots[4].cancels).toEqual([cancelReasons.user])
    port().send({ t: 'pivot', rid: 15, ...ask })
    host.open({ postMessage() {} })
    pivots[5].resolve(answer(34))
    await settle()
    expect(backend.close).toHaveBeenLastCalledWith(1, [34])
  })
  it('refuses a transpose request: a transposed grid is drawn from its result, and no stored one can be asked for', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'transpose', rid: 1, generation: 1, resultId: 7 })
    await settle()
    expect(codes(port())).toEqual([[1, 'INVALID_REQUEST']])
    expect(backend).not.toHaveProperty('transpose')
  })
  it("searches only owned results of the current generation, within the schema bounds, and cancels on the worker's cancel", async () => {
    const { host, port, searches } = fixture()
    host.own([descriptor(7)])
    const ask = { generation: 1, resultId: 7, text: 'abc', fromRow: 0, maxMatches: 100 }
    port().send({ t: 'search', rid: 1, ...ask, viewId: 4 })
    port().send({ t: 'search', rid: 2, ...ask, resultId: 8 })
    port().send({ t: 'search', rid: 3, ...ask, generation: 2 })
    port().send({ t: 'search', rid: 4, ...ask, text: '' })
    port().send({ t: 'search', rid: 5, ...ask, text: 'x'.repeat(1025) })
    port().send({ t: 'search', rid: 6, ...ask, maxMatches: 10_001 })
    port().send({ t: 'search', rid: 7, ...ask, fromRow: -1 })
    port().send({ t: 'search', rid: 8, ...ask, viewId: 0 })
    port().send({ t: 'search', rid: 9, ...ask, extra: true })
    port().send({ t: 'search', rid: 10, ...ask, backward: true, fromRow: 50 })
    expect(searches.map(search => search.params)).toEqual([{ resultId: 7, text: 'abc', fromRow: 0, maxMatches: 100, viewId: 4 }, { resultId: 7, text: 'abc', fromRow: 50, maxMatches: 100, backward: true }])
    searches[0].resolve({ rows: 10, total: 3, first: 0, matchRows: [1, 1, 4], matchColumns: [0, 2, 1], complete: true, approximate: false })
    searches[1].resolve({ rows: 60, total: 2, first: 0, matchRows: [3, 49], matchColumns: [0, 0], complete: false, approximate: true })
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [9, 'INVALID_REQUEST'], [1, 'ok'], [10, 'ok']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: { rows: 10, total: 3, first: 0, matchRows: [1, 1, 4], matchColumns: [0, 2, 1], complete: true, approximate: false } })
    port().send({ t: 'search', rid: 11, ...ask })
    port().send({ t: 'cancel', rid: 11 })
    expect(searches[2].cancels).toEqual([cancelReasons.user])
    searches[2].reject(new BackendError('CANCELLED', 'The request was cancelled.'))
    await settle()
    expect(codes(port()).at(-1)).toEqual([11, 'CANCELLED'])
  })
  it("stops a page's searches when its port closes, so the next page's searches are neither refused nor answered by them", async () => {
    const { host, port, frame, searches } = fixture()
    host.own([descriptor(7)])
    const ask = { generation: 1, resultId: 7, text: 'abc', fromRow: 0, maxMatches: 100 }
    port().send({ t: 'search', rid: 1, ...ask })
    const old = port()
    host.reset()
    expect(searches[0].cancels).toEqual([cancelReasons.consumerGone])
    host.open(frame)
    expect(port()).not.toBe(old)
    port().send({ t: 'search', rid: 1, ...ask })
    expect(searches).toHaveLength(2)
    searches[0].resolve({ rows: 10, total: 1, first: 0, matchRows: [1], matchColumns: [0], complete: true, approximate: false })
    searches[1].resolve({ rows: 10, total: 2, first: 0, matchRows: [2, 3], matchColumns: [0, 0], complete: true, approximate: false })
    await settle()
    expect(port().ends()).toEqual([{ t: 'end', rid: 1, ok: true, result: { rows: 10, total: 2, first: 0, matchRows: [2, 3], matchColumns: [0, 0], complete: true, approximate: false } }])
  })
  it('forwards a search answer only when its matches are in order, inside the rows searched and on the side of the row asked', async () => {
    const { host, port, searches } = fixture()
    host.own([descriptor(7)])
    const answer = { rows: 10, total: 3, first: 0, matchRows: [2, 2, 5], matchColumns: [0, 3, 1], complete: true, approximate: false, matchedColumns: [0, 1, 3] }
    const bad = [
      { ...answer, matchColumns: [0, 3] }, { ...answer, matchRows: [2, 5, 2] }, { ...answer, matchColumns: [3, 0, 1] }, { ...answer, matchRows: [2, 2, 10] },
      { ...answer, matchRows: [1, 2, 5] }, { ...answer, first: 1 }, { ...answer, extra: 1 }, { ...answer, total: -1 }, { ...answer, matchColumns: [0, 3, 4096] },
      { ...answer, matchedColumns: [3, 1, 0] }, { ...answer, matchedColumns: [0, 1, 1] }, { ...answer, matchedColumns: [0, 1] }, { ...answer, matchedColumns: [0, 1, 3, 4096] },
      { ...answer, total: 2, matchRows: [2, 2], matchColumns: [0, 3], matchedColumns: [0, 1, 3] },
      { ...answer, total: 2, matchRows: [2, 5], matchColumns: [0, 0], matchedColumns: [0, 1] },
      { ...answer, total: 0, matchRows: [], matchColumns: [], matchedColumns: [0] }
    ]
    for (const [index] of [...bad, answer].entries()) port().send({ t: 'search', rid: index + 1, generation: 1, resultId: 7, text: 'a', fromRow: 2, maxMatches: 10 })
    port().send({ t: 'search', rid: 20, generation: 1, resultId: 7, text: 'a', fromRow: 5, maxMatches: 10, backward: true })
    ;[...bad, answer].forEach((value, index) => searches[index].resolve(value))
    searches.at(-1)!.resolve(answer)
    await settle()
    expect(codes(port())).toEqual([...bad.map((_, index) => [index + 1, 'BACKEND_ERROR']), [bad.length + 1, 'ok'], [20, 'BACKEND_ERROR']])
  })
  it("refuses a search answer naming a column past the result's, from its descriptor, also after a failed close", async () => {
    const { host, port, searches, backend } = fixture()
    host.own([{ generation: 1, resultId: 7, columns: [{}, {}, {}, {}] }])
    host.own([descriptor(7)])
    const ask = { t: 'search', generation: 1, resultId: 7, text: 'a', fromRow: 0, maxMatches: 10 } as const
    const answer = { rows: 10, total: 2, first: 0, matchRows: [2, 5], matchColumns: [3, 1], complete: true, approximate: false }
    port().send({ ...ask, rid: 1 })
    port().send({ ...ask, rid: 2 })
    searches[0].resolve({ ...answer, matchColumns: [4000, 1] })
    searches[1].resolve(answer)
    await settle()
    expect(codes(port())).toEqual([[1, 'BACKEND_ERROR'], [2, 'ok']])
    vi.mocked(backend.close).mockRejectedValueOnce(new BackendError('TOO_MANY_REQUESTS', 'Busy.'))
    port().send({ t: 'close', rid: 3, generation: 1, resultIds: [7] })
    await settle()
    port().send({ ...ask, rid: 4 })
    searches[2].resolve({ ...answer, matchColumns: [4, 1] })
    port().send({ ...ask, rid: 5 })
    searches[3].resolve({ ...answer, matchedColumns: [1, 3, 4] })
    await settle()
    expect(codes(port()).slice(-2)).toEqual([[4, 'BACKEND_ERROR'], [5, 'BACKEND_ERROR']])
  })
  it('profiles only owned results of the current generation, within the schema bounds, and relays an answer that matches the columns asked', async () => {
    const { host, port, profiles } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'profile', rid: 1, generation: 1, resultId: 7, columns: [2, 0], viewId: 4 })
    port().send({ t: 'profile', rid: 2, generation: 1, resultId: 8, columns: [0] })
    port().send({ t: 'profile', rid: 3, generation: 2, resultId: 7, columns: [0] })
    port().send({ t: 'profile', rid: 4, generation: 1, resultId: 7, columns: Array.from({ length: 33 }, (_, column) => column) })
    port().send({ t: 'profile', rid: 5, generation: 1, resultId: 7, columns: [1, 1] })
    port().send({ t: 'profile', rid: 6, generation: 1, resultId: 7, columns: [4096] })
    port().send({ t: 'profile', rid: 7, generation: 1, resultId: 7, columns: [0], extra: true })
    port().send({ t: 'profile', rid: 8, generation: 1, resultId: 7, columns: [] })
    port().send({ t: 'profile', rid: 9, generation: 1, resultId: 7, columns: [0] })
    port().send({ t: 'profile', rid: 10, generation: 1, resultId: 7, columns: [0] })
    expect(profiles.map(profile => profile.params)).toEqual([{ resultId: 7, columns: [2, 0], viewId: 4 }, { resultId: 7, columns: [] }, { resultId: 7, columns: [0] }, { resultId: 7, columns: [0] }])
    const column = (index: number) => ({ column: index, values: 3, nulls: 1, distinct: 2, distinctExact: true, min: 'a', max: 'b', approximate: false, chars: { min: 1, max: 1, average: 1, exact: true },
      histogram: { basis: 'chars', low: 1, high: 1, counts: Array.from({ length: 20 }, (_, bin) => bin === 0 ? 3 : 0) } })
    const good = { rows: 4, complete: true, rowBytes: { min: 4, max: 12, average: 8, exact: true }, columns: [column(2), column(0)] }
    profiles[0].resolve(good)
    profiles[1].resolve({ rows: 4, complete: true, columns: [] })
    // Answers the wrong columns, then a histogram of the wrong size: neither reaches the renderer.
    profiles[2].resolve({ rows: 4, complete: true, columns: [column(1)] })
    profiles[3].resolve({ rows: 4, complete: true, columns: [{ ...column(0), histogram: { basis: 'chars', low: 1, high: 1, counts: [3] } }] })
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'RESULT_UNAVAILABLE'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST'], [1, 'ok'], [8, 'ok'], [9, 'BACKEND_ERROR'], [10, 'BACKEND_ERROR']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: good })
  })
  it('cancels a profile on the worker\'s cancel and when the port closes', async () => {
    const { host, port, profiles } = fixture()
    host.own([descriptor(7)])
    port().send({ t: 'profile', rid: 1, generation: 1, resultId: 7, columns: [0] })
    port().send({ t: 'cancel', rid: 1 })
    expect(profiles[0].cancels).toEqual([cancelReasons.user])
    profiles[0].reject(new BackendError('CANCELLED', 'The request was cancelled.'))
    await settle()
    expect(codes(port())).toEqual([[1, 'CANCELLED']])
    port().send({ t: 'profile', rid: 2, generation: 1, resultId: 7, columns: [0] })
    port().hangUp()
    expect(profiles[1].cancels).toHaveLength(1)
  })
  it('builds a distinct snapshot only for owned results and their columns, within the schema bounds, and relays a well-formed answer', async () => {
    const { host, port, distincts } = fixture()
    host.own([{ ...descriptor(7), columns: [{}, {}] }])
    const ask = { t: 'distinct', generation: 1, resultId: 7, column: 1 }
    port().send({ ...ask, rid: 1, viewId: 4, keptViewId: 5 })
    port().send({ ...ask, rid: 2, resultId: 8 })
    port().send({ ...ask, rid: 3, column: 2 })
    port().send({ ...ask, rid: 4, keptViewId: 0 })
    port().send({ ...ask, rid: 5, order: 'count' })
    for (const rid of [6, 7, 8]) port().send({ ...ask, rid })
    expect(distincts.map(distinct => distinct.params)).toEqual([{ resultId: 7, column: 1, viewId: 4, keptViewId: 5 }, { resultId: 7, column: 1 }, { resultId: 7, column: 1 }, { resultId: 7, column: 1 }])
    const good = { snapshotId: 3, rows: 5, complete: true, nulls: 1, distinct: 3, approximate: false, checked: 2, nullsChecked: false }
    distincts[0].resolve(good)
    // More ticked than values, more values than rows, and no snapshot id: none reaches the renderer.
    distincts[1].resolve({ ...good, checked: 4 })
    distincts[2].resolve({ ...good, distinct: 5 })
    distincts[3].resolve({ ...good, snapshotId: 0 })
    await settle()
    expect(codes(port())).toEqual([[2, 'RESULT_UNAVAILABLE'], [3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [1, 'ok'], [6, 'BACKEND_ERROR'], [7, 'BACKEND_ERROR'], [8, 'BACKEND_ERROR']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: good })
  })

  it('reads windows of a snapshot within the window asked for, and cancels a read or a build on the worker\'s cancel and when the port closes', async () => {
    const { host, port, distincts, distinctReads, backend } = fixture()
    host.own([descriptor(7)])
    const ask = { t: 'distinctRead', generation: 1, resultId: 7, snapshotId: 3, order: 'value', offset: 4, count: 2 }
    port().send({ ...ask, rid: 1, search: 'ab' })
    port().send({ ...ask, rid: 2, count: 513 })
    port().send({ ...ask, rid: 3, offset: -1 })
    port().send({ ...ask, rid: 4, search: '' })
    for (const rid of [5, 6, 7, 8]) port().send({ ...ask, rid })
    expect(distinctReads.map(read => read.params)).toEqual([{ resultId: 7, snapshotId: 3, order: 'value', offset: 4, count: 2, search: 'ab' }, ...Array.from({ length: 4 }, () => ({ resultId: 7, snapshotId: 3, order: 'value', offset: 4, count: 2 }))])
    const value = (group: number) => ({ group, row: group * 10, text: 'v' + group, count: 1, checked: true })
    const good = { total: 6, offset: 4, checked: 6, nullsChecked: true, values: [value(4), value(5)] }
    distinctReads[0].resolve(good)
    // A window from elsewhere, one value short of the window, one past it, and a value without a row: none is relayed.
    distinctReads[1].resolve({ ...good, offset: 0 })
    distinctReads[2].resolve({ ...good, values: [value(4)] })
    distinctReads[3].resolve({ ...good, total: 5, values: [value(4), value(5)] })
    distinctReads[4].resolve({ ...good, values: [value(4), { ...value(5), row: -1 }] })
    await settle()
    expect(codes(port())).toEqual([[2, 'INVALID_REQUEST'], [3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [1, 'ok'], [5, 'BACKEND_ERROR'], [6, 'BACKEND_ERROR'], [7, 'BACKEND_ERROR'], [8, 'BACKEND_ERROR']])
    expect(port().ends().find(end => end.rid === 1)).toEqual({ t: 'end', rid: 1, ok: true, result: good })
    port().send({ ...ask, rid: 9 })
    port().send({ t: 'cancel', rid: 9 })
    expect(distinctReads[5].cancels).toEqual([cancelReasons.user])
    distinctReads[5].reject(new BackendError('CANCELLED', 'The request was cancelled.'))
    port().send({ t: 'distinct', rid: 10, generation: 1, resultId: 7, column: 0 })
    port().send({ t: 'cancel', rid: 10 })
    expect(distincts[0].cancels).toEqual([cancelReasons.user])
    await settle()
    expect(codes(port()).slice(-1)).toEqual([[9, 'CANCELLED']])
    port().send({ ...ask, rid: 11 })
    port().send({ t: 'distinct', rid: 12, generation: 1, resultId: 7, column: 0 })
    port().hangUp()
    expect(distinctReads[6].cancels).toHaveLength(1)
    expect(distincts[1].cancels).toHaveLength(1)
    // A snapshot built after its port went is closed, since nobody else can.
    distincts[1].resolve({ snapshotId: 8, rows: 1, complete: true, nulls: 0, distinct: 1, approximate: false, checked: 1, nullsChecked: true })
    await settle()
    expect(backend.distinctClose).toHaveBeenCalledWith(1, { resultId: 7, snapshotIds: [8] })
  })

  it('ticks and closes snapshots of owned results only, within the schema bounds', async () => {
    const { host, port, backend } = fixture()
    host.own([descriptor(7)])
    const tick = { t: 'distinctTick', generation: 1, resultId: 7, snapshotId: 3, checked: false }
    port().send({ ...tick, rid: 1, groups: [1, 2], nulls: true })
    port().send({ ...tick, rid: 2, all: true, search: 'ab' })
    port().send({ ...tick, rid: 3 })
    port().send({ ...tick, rid: 4, all: true, groups: [1] })
    port().send({ ...tick, rid: 5, groups: [1], search: 'ab' })
    port().send({ ...tick, rid: 6, groups: Array.from({ length: 513 }, (_, at) => at) })
    port().send({ t: 'distinctClose', rid: 7, generation: 1, resultId: 7, snapshotIds: [3] })
    port().send({ t: 'distinctClose', rid: 8, generation: 1, resultId: 7, snapshotIds: [] })
    await settle()
    expect(vi.mocked(backend.distinctTick).mock.calls.map(call => call[1])).toEqual([{ resultId: 7, snapshotId: 3, checked: false, groups: [1, 2], nulls: true }, { resultId: 7, snapshotId: 3, checked: false, all: true, search: 'ab' }])
    expect(vi.mocked(backend.distinctClose).mock.calls.map(call => call[1])).toEqual([{ resultId: 7, snapshotIds: [3] }])
    expect(codes(port())).toEqual([[3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [1, 'ok'], [2, 'ok'], [7, 'ok']])
    vi.mocked(backend.distinctTick).mockResolvedValueOnce({ checked: -1, nullsChecked: true })
    vi.mocked(backend.distinctClose).mockResolvedValueOnce({ closed: 2 })
    port().send({ ...tick, rid: 9, nulls: true })
    port().send({ t: 'distinctClose', rid: 10, generation: 1, resultId: 7, snapshotIds: [3] })
    port().send({ ...tick, rid: 11, resultId: 8, nulls: true })
    await settle()
    expect(codes(port()).slice(-3)).toEqual([[11, 'RESULT_UNAVAILABLE'], [9, 'BACKEND_ERROR'], [10, 'BACKEND_ERROR']])
  })
  it('forwards range, toggle and invert ticks, and refuses ones that mix modes or lack an order', async () => {
    const { host, port, backend } = fixture()
    host.own([descriptor(7)])
    const tick = { t: 'distinctTick', generation: 1, resultId: 7, snapshotId: 3, checked: true }
    port().send({ ...tick, rid: 1, order: 'count', ranges: [[0, 3], [9, 1]], search: 'ab', toggle: true, nulls: true })
    port().send({ ...tick, rid: 2, invert: true, nulls: false })
    port().send({ ...tick, rid: 3, ranges: [[0, 1]] })
    port().send({ ...tick, rid: 4, order: 'value', toggle: true })
    port().send({ ...tick, rid: 5, order: 'value', ranges: [[0, 0]] })
    port().send({ ...tick, rid: 6, invert: true, all: true })
    port().send({ ...tick, rid: 7, order: 'value', ranges: Array.from({ length: 513 }, (_, at) => [at * 2, 1]) })
    port().send({ ...tick, rid: 8, order: 'value', ranges: [[0, 5], [3, 1]] })
    port().send({ ...tick, rid: 9, order: 'value', ranges: [[4, 1], [0, 1]] })
    await settle()
    expect(vi.mocked(backend.distinctTick).mock.calls.map(call => call[1])).toEqual([
      { resultId: 7, snapshotId: 3, checked: true, order: 'count', ranges: [[0, 3], [9, 1]], search: 'ab', toggle: true, nulls: true },
      { resultId: 7, snapshotId: 3, checked: true, invert: true, nulls: false }
    ])
    expect(codes(port())).toEqual([[3, 'INVALID_REQUEST'], [4, 'INVALID_REQUEST'], [5, 'INVALID_REQUEST'], [6, 'INVALID_REQUEST'], [7, 'INVALID_REQUEST'], [8, 'INVALID_REQUEST'], [9, 'INVALID_REQUEST'], [1, 'ok'], [2, 'ok']])
  })
  it('forwards a row sizes answer only when it is well formed and answers the range asked', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7)])
    vi.mocked(backend.rowBytes)
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1, 2, 3], rowsAvailable: 3, estimated: [] })
      .mockResolvedValueOnce({ firstRow: 5, bytes: [1], rowsAvailable: 9, estimated: [] })
      .mockResolvedValueOnce({ firstRow: 0, bytes: [-1], rowsAvailable: 1, estimated: [] })
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1], rowsAvailable: 1, estimated: [], extra: true } as never)
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1, 2], rowsAvailable: 1, estimated: [] })
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1, 2], rowsAvailable: 2, estimated: [2] })
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1, 2], rowsAvailable: 2, estimated: [1, 0] })
      .mockResolvedValueOnce({ firstRow: 0, bytes: [1, 2], rowsAvailable: 2 } as never)
    for (let rid = 1; rid <= 8; rid++) port().send({ t: 'rowBytes', rid, generation: 1, resultId: 7, firstRow: 0, count: 2 })
    await settle()
    expect(codes(port())).toEqual([[1, 'BACKEND_ERROR'], [2, 'BACKEND_ERROR'], [3, 'BACKEND_ERROR'], [4, 'BACKEND_ERROR'], [5, 'BACKEND_ERROR'], [6, 'BACKEND_ERROR'], [7, 'BACKEND_ERROR'], [8, 'BACKEND_ERROR']])
    port().send({ t: 'rowBytes', rid: 9, generation: 1, resultId: 7, firstRow: 0, count: 2 })
    await settle()
    expect(port().ends().at(-1)).toEqual({ t: 'end', rid: 9, ok: true, result: { firstRow: 0, bytes: [4, 8], rowsAvailable: 2, estimated: [1] } })
  })
  it('keeps results it could not close owned, so a retry from the renderer releases them', async () => {
    const { host, backend, port } = fixture()
    host.own([descriptor(7)])
    vi.mocked(backend.close).mockRejectedValueOnce(new BackendError('TOO_MANY_REQUESTS', 'Too many pending backend requests.'))
    port().send({ t: 'close', rid: 1, generation: 1, resultIds: [7] })
    await settle()
    expect(codes(port())).toEqual([[1, 'TOO_MANY_REQUESTS']])
    expect(host.owns(1, 7)).toBe(true)
    port().send({ t: 'close', rid: 2, generation: 1, resultIds: [7] })
    await settle()
    expect(backend.close).toHaveBeenCalledTimes(2)
    expect(vi.mocked(backend.close).mock.calls[1]).toEqual([1, [7]])
    expect(port().ends().at(-1)).toEqual({ t: 'end', rid: 2, ok: true, result: { closed: 1, usedBytes: 0 } })
    expect(host.ownedCount).toBe(0)
  })
})

const table = (resultId: number, revision: number, retired?: number[]) => ({
  table: 0, revision, ...(retired ? { retired } : {}),
  descriptor: { generation: 1, resultId, index: 0, batchNumber: 1, iteration: 1, kind: 'rows' as const, columns: ['id', 'label', 'value'].map(name => ({ name, dataType: 'int', wire: 'text' as const, nullable: false })), rowsRead: 3, rowsStored: 3, rowsAvailable: 3, bytesStored: 30, truncatedCells: 0, state: 'complete' as const, incomplete: false }
})
const tick = (seq: number, ...tables: ReturnType<typeof table>[]): LiveEvent => ({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'debug.synthetic.table', costMs: 0, effectiveIntervalMs: 1000, tables }] })
const ended = (patch: Partial<LiveEnd> = {}): LiveEnd => ({ ended: 'cancelled', ticks: 1, elapsedMs: 1, ...patch })
const codes = (port: FakePort) => port.ends().map(end => [end.rid, end.ok ? 'ok' : end.code])

describe('ResultsPortHost live subscriptions', () => {
  it('accepts test-only sources only with the test schemas', () => {
    const production = fixture({ testSources: false })
    production.live(1)
    expect(codes(production.port())).toEqual([[1, 'INVALID_REQUEST']])
    expect(production.lives).toHaveLength(0)
    const test = fixture()
    const params = test.live(1)
    expect(test.lives.map(item => [item.generation, item.params, item.credit])).toEqual([[1, params, 64 * 1024]])
  })

  it('counts up to its live streams apart from the 64 outstanding requests, and refuses a duplicate subscription', () => {
    const { host, read, reads, live, lives, port } = fixture()
    const streams = limits.live.portStreams
    host.own([descriptor(7)])
    for (let rid = 1; rid <= 64; rid++) read(rid, 7, { credit: 64 * 1024 })
    for (let rid = 1001; rid <= 1001 + streams; rid++) live(rid)
    expect(reads).toHaveLength(64)
    expect(lives).toHaveLength(streams)
    expect(host.liveCount).toBe(streams)
    expect(codes(port())).toEqual([[1001 + streams, 'TOO_MANY_REQUESTS']])
    const repeat = lives[0].params.subscriptionId
    lives[1].resolve(ended())
    return settle().then(() => {
      live(118, { subscriptionId: repeat })
      expect(codes(port()).at(-1)).toEqual([118, 'DUPLICATE_REQUEST'])
      // The same rid as a running read or stream is refused too.
      live(1001)
      expect(codes(port()).at(-1)).toEqual([1001, 'INVALID_REQUEST'])
    })
  })

  it('refuses a stream for another generation, or while none is ready', () => {
    const { live, lives, port, setReady } = fixture()
    live(1, {}, 2)
    setReady(undefined)
    live(2)
    expect(codes(port())).toEqual([[1, 'RESULT_UNAVAILABLE'], [2, 'RESULT_UNAVAILABLE']])
    expect(lives).toHaveLength(0)
  })

  it('owns the tables ticks carry, retires only the stream\'s own results, and forwards each event with its length', async () => {
    const { host, live, lives, port, read, reads } = fixture()
    host.own([descriptor(50)])
    live(1)
    const opened: LiveEvent = { type: 'live.opened', seq: 0, source: 'debug.synthetic', probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 1000, state: 'ok' }] }
    lives[0].onLive(opened, 120)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    lives[0].onLive(tick(2, table(11, 2)), 400)
    // A tick that names a query's result (50) as retired cannot take it from the renderer.
    lives[0].onLive(tick(3, table(12, 3, [10, 50])), 400)
    expect(port().posted.filter(message => message.t === 'live').map(message => message.t === 'live' && [message.rid, message.bytes, message.event.seq])).toEqual([[1, 120, 0], [1, 400, 1], [1, 400, 2], [1, 400, 3]])
    read(2, 11)
    read(3, 10)
    read(4, 50)
    expect(reads.map(item => item.params.resultId)).toEqual([11, 50])
    expect(codes(port())).toEqual([[3, 'RESULT_UNAVAILABLE']])
    // The end takes back the stream's results; a source that ended keeps the ones it names until they are closed.
    lives[0].resolve(ended({ ended: 'sourceEnded', kept: [12], ticks: 3 }))
    await settle()
    expect(port().posted.at(-1)).toEqual({ t: 'end', rid: 1, ok: true, result: ended({ ended: 'sourceEnded', kept: [12], ticks: 3 }) })
    expect(host.owns(1, 12) && host.owns(1, 50) && !host.owns(1, 11)).toBe(true)
    expect(host.liveCount).toBe(0)
  })

  it('names a live snapshot table\'s newest revision for a save of an earlier one, and nothing once the stream ended', async () => {
    const { host, live, lives } = fixture()
    host.own([descriptor(50)])
    live(1)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    const newest = host.liveNewest(1, 10)!
    expect(newest()).toBe(10)
    // Two samples on, 10 is retired; the save that started with it saves 12.
    lives[0].onLive(tick(2, table(11, 2)), 400)
    lives[0].onLive(tick(3, table(12, 3, [10])), 400)
    expect(host.owns(1, 10)).toBe(false)
    expect(newest()).toBe(12)
    // Another probe's table is another table.
    lives[0].onLive({ type: 'live.tick', seq: 4, sampledAt: 4, samples: [{ probe: 'debug.synthetic.grid', costMs: 0, effectiveIntervalMs: 1000, tables: [table(13, 1)] }] }, 400)
    expect(newest()).toBe(12)
    expect(host.liveNewest(1, 13)!()).toBe(13)
    // Only a live snapshot revision the renderer owns has a newest: not a query's result, a retired one, or another generation's.
    expect(host.liveNewest(1, 50)).toBeUndefined()
    expect(host.liveNewest(1, 10)).toBeUndefined()
    expect(host.liveNewest(2, 12)).toBeUndefined()
    lives[0].resolve(ended())
    await settle()
    expect(newest()).toBeUndefined()
  })

  it('still names the newest revision of a source that ended and kept its tables while the dialog was open', async () => {
    const { host, live, lives } = fixture()
    live(1)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    const newest = host.liveNewest(1, 10)!
    lives[0].onLive(tick(2, table(11, 2)), 400)
    lives[0].onLive(tick(3, table(12, 3, [10])), 400)
    // The source finished (an SSIS execution) and kept what it shows: 12 is still the table's, owned, and the one saved.
    lives[0].resolve(ended({ ended: 'sourceEnded', kept: [11, 12], ticks: 3 }))
    await settle()
    expect(host.liveCount).toBe(0)
    expect([host.owns(1, 10), host.owns(1, 12)]).toEqual([false, true])
    expect(newest()).toBe(12)
  })

  it('forgets each snapshot revision a tick retires, so a long subscription names only the ones not yet retired', () => {
    const { host, live, lives } = fixture()
    live(1)
    // An hour of 2 s samples of one table: each revision is retired two samples on.
    for (let seq = 1; seq <= 1800; seq++) lives[0].onLive(tick(seq, table(100 + seq, seq, seq > 2 ? [100 + seq - 2] : undefined)), 400)
    expect(host.liveSnapshotCount).toBe(2)
    expect(host.liveNewest(1, 1900)!()).toBe(1900)
  })

  it('takes back every result of a stream that fails, and none of a later generation\'s', async () => {
    const { host, live, lives, port } = fixture()
    live(1)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    live(2)
    lives[1].onLive(tick(1, table(20, 1)), 400)
    lives[0].reject(new BackendError('STREAM_PROTOCOL', 'The SQL backend sent an invalid response. The request was cancelled.'))
    await settle()
    expect(codes(port())).toEqual([[1, 'STREAM_PROTOCOL']])
    expect(host.owns(1, 10)).toBe(false)
    host.backendState({ status: 'ready', generation: 2, pid: 11, runtime: 'test', platform: 'test' })
    host.own([descriptor(20, 2)])
    lives[1].reject(new BackendError('BACKEND_LOST', 'The SQL backend stopped before answering. The request was not retried.'))
    await settle()
    expect(host.owns(2, 20)).toBe(true)
  })

  it('relays acknowledgements as credit, never more than the events took', () => {
    const { live, lives, port } = fixture()
    live(1)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    port().send({ t: 'credit', rid: 1, bytes: MiB })
    port().send({ t: 'credit', rid: 1, bytes: 400 })
    lives[0].onLive(tick(2, table(11, 2)), 300)
    port().send({ t: 'credit', rid: 1, bytes: 100 })
    port().send({ t: 'credit', rid: 1, bytes: 200 })
    expect(lives[0].credits).toEqual([400, 100, 200])
  })

  it('sends updates for the port\'s own subscriptions only, counting them in the 64 outstanding', async () => {
    const { host, live, lives, updates, port, read } = fixture()
    const params = live(1)
    port().send({ t: 'liveUpdate', rid: 2, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'debug.synthetic', paused: true } })
    port().send({ t: 'liveUpdate', rid: 3, generation: 1, params: { subscriptionId: crypto.randomUUID(), source: 'debug.synthetic', paused: true } })
    port().send({ t: 'liveUpdate', rid: 4, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'debug.synthetic' } })
    expect(updates.map(update => update.params)).toEqual([{ subscriptionId: params.subscriptionId, source: 'debug.synthetic', paused: true }])
    expect(codes(port())).toEqual([[3, 'NOT_FOUND'], [4, 'INVALID_REQUEST']])
    updates[0].resolve({ applied: true, probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000, effectiveIntervalMs: 1000, paused: true }] })
    await settle()
    expect(port().posted.at(-1)).toEqual({ t: 'end', rid: 2, ok: true, result: { applied: true, probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000, effectiveIntervalMs: 1000, paused: true }] } })
    host.own([descriptor(7)])
    for (let rid = 10; rid < 73; rid++) read(rid, 7, { credit: 64 * 1024 })
    port().send({ t: 'liveUpdate', rid: 80, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'debug.synthetic', refresh: true } })
    port().send({ t: 'liveUpdate', rid: 81, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'debug.synthetic', refresh: true } })
    expect(codes(port()).slice(-1)).toEqual([[81, 'TOO_MANY_REQUESTS']])
    expect(lives).toHaveLength(1)
  })

  it('refuses a read or an update that reuses the rid of a running live stream, without reaching the backend', () => {
    const { host, live, lives, reads, updates, port, read } = fixture()
    const params = live(1)
    lives[0].onLive(tick(1, table(10, 1)), 400)
    host.own([descriptor(7)])
    read(1, 7)
    port().send({ t: 'liveUpdate', rid: 1, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'debug.synthetic', paused: true } })
    expect(codes(port())).toEqual([[1, 'INVALID_REQUEST'], [1, 'INVALID_REQUEST']])
    expect(reads).toHaveLength(0)
    expect(updates).toHaveLength(0)
    // Credit for the rid still reaches the live stream alone.
    port().send({ t: 'credit', rid: 1, bytes: 400 })
    expect(lives[0].credits).toEqual([400])
  })

  it('refuses an update naming another source than the subscription has, which the schema alone cannot tell', () => {
    const column = (id: string) => ({ id, name: id, dataType: 'int' })
    const probes: Record<string, LiveProbeSpec> = {
      'one.rows': { id: 'one.rows', source: 'one', label: 'Rows', description: 'Rows', intervalMs: { default: 1000, min: 1000, max: 60_000 }, tables: [{ id: 't', mode: 'snapshot', key: ['k'], columns: [column('k')] }] },
      'two.rows': { id: 'two.rows', source: 'two', label: 'Rows', description: 'Rows', intervalMs: { default: 1000, min: 1000, max: 60_000 }, tables: [{ id: 't', mode: 'snapshot', key: ['k'], columns: [column('k')] }] }
    }
    const sources: Record<string, LiveSourceSpec> = {
      one: { id: 'one', label: 'One', description: 'One', scope: 'server', testOnly: false, probes: ['one.rows'] },
      two: { id: 'two', label: 'Two', description: 'Two', scope: 'server', testOnly: false, probes: ['two.rows'] }
    }
    const schema = buildPortRequestSchema(buildLiveSchemas({ sources, probes, args: {} }, { test: false })) as unknown as typeof portRequestSchema
    const { live, lives, updates, port } = fixture({ schema })
    const params = live(1, { source: 'one' as never, probes: [{ probe: 'one.rows' as never, intervalMs: 1000 }] })
    expect(lives).toHaveLength(1)
    port().send({ t: 'liveUpdate', rid: 2, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'two', probes: [{ probe: 'two.rows', paused: true }] } })
    port().send({ t: 'liveUpdate', rid: 3, generation: 1, params: { subscriptionId: params.subscriptionId, source: 'one', probes: [{ probe: 'one.rows', paused: true }] } })
    expect(codes(port())).toEqual([[2, 'INVALID_REQUEST']])
    expect(updates.map(update => update.params.source)).toEqual(['one'])
  })

  it('closes what a source kept when it ends after the port closed, since nothing else can', async () => {
    const { host, backend, live, lives, frame } = fixture()
    live(1)
    live(2)
    lives[0].onLive(tick(1, table(12, 1)), 400)
    lives[1].onLive(tick(1, table(13, 1)), 400)
    host.close()
    expect(host.owns(1, 12)).toBe(false)
    // Both RESPONSEs were already on the wire: one source ended, keeping its table; the other was cancelled.
    lives[0].resolve(ended({ ended: 'sourceEnded', kept: [12], ticks: 1 }))
    lives[1].resolve(ended({ ended: 'cancelled' }))
    await settle()
    expect(backend.close).toHaveBeenCalledTimes(1)
    expect(backend.close).toHaveBeenCalledWith(1, [12])
    expect(host.owns(1, 12)).toBe(false)
    // After a backend loss there is nothing to close: the kept results went with that generation.
    host.open(frame)
    live(3)
    lives[2].onLive(tick(1, table(14, 1)), 400)
    host.close()
    host.backendState({ status: 'ready', generation: 2, pid: 11, runtime: 'test', platform: 'test' })
    lives[2].resolve(ended({ ended: 'sourceEnded', kept: [14], ticks: 1 }))
    await settle()
    expect(backend.close).toHaveBeenCalledTimes(1)
  })

  it('cancels a stream on request, and with reason 3 when the port closes, taking back its results', () => {
    const { host, live, lives, port, frame } = fixture()
    live(1)
    live(2)
    lives[1].onLive(tick(1, table(10, 1)), 400)
    port().send({ t: 'cancel', rid: 1 })
    expect(lives[0].cancels).toEqual([1])
    host.open(frame)
    expect(lives.map(item => item.cancels)).toEqual([[1, 3], [3]])
    expect(host.owns(1, 10)).toBe(false)
    expect(host.liveCount).toBe(0)
    // Events of the old port's streams go nowhere.
    lives[1].onLive(tick(2, table(11, 2)), 400)
    expect(port().posted.some(message => message.t === 'live')).toBe(false)
    expect(host.owns(1, 11)).toBe(false)
  })

  it('combines 2..32 owned results, validates answers, forwards multi-query events, and cleans up orphans', async () => {
    const refused: { method: string; issues: readonly string[] }[] = []
    const { host, backend, combines, port, frame } = fixture({ onRefused: (method, issues) => refused.push({ method, issues }) })
    host.own([descriptor(10), descriptor(11), descriptor(12)])
    // Valid combine with 2 distinct owned ids and statementName.
    port().send({ t: 'combine', rid: 1, generation: 1, resultIds: [10, 11], statementName: 'Combined Orders' })
    expect(combines).toHaveLength(1)
    expect(combines[0].params).toEqual({ resultIds: [10, 11], statementName: 'Combined Orders' })
    const { generation: _gen, ...combinedBackend } = fullDescriptor(99, { kind: 'combined', statementSlot: 0 })
    combines[0].resolve({ descriptor: combinedBackend })
    await settle()
    expect(host.owns(1, 99)).toBe(true)
    expect(port().ends()).toContainEqual({ t: 'end', rid: 1, ok: true, result: { descriptor: { ...combinedBackend, generation: 1 } } })
    // Rejects unowned / wrong generation with RESULT_UNAVAILABLE.
    port().send({ t: 'combine', rid: 2, generation: 1, resultIds: [10, 999] })
    port().send({ t: 'combine', rid: 3, generation: 2, resultIds: [10, 11] })
    // Rejects <2, >32, duplicate ids, and invalid statementName with INVALID_REQUEST.
    port().send({ t: 'combine', rid: 4, generation: 1, resultIds: [10] })
    port().send({ t: 'combine', rid: 5, generation: 1, resultIds: Array.from({ length: 33 }, (_, i) => i + 1) })
    port().send({ t: 'combine', rid: 6, generation: 1, resultIds: [10, 10] })
    port().send({ t: 'combine', rid: 7, generation: 1, resultIds: [10, 11], statementName: ' bad\nname ' })
    expect(port().ends().filter(end => !end.ok).map(end => [end.rid, !end.ok && end.code])).toEqual([
      [2, 'RESULT_UNAVAILABLE'],
      [3, 'RESULT_UNAVAILABLE'],
      [4, 'INVALID_REQUEST'],
      [5, 'INVALID_REQUEST'],
      [6, 'INVALID_REQUEST'],
      [7, 'INVALID_REQUEST']
    ])
    // Invalid backend descriptor triggers onRefused('results.combine', ...), closes orphan result, and ends with BACKEND_ERROR.
    port().send({ t: 'combine', rid: 8, generation: 1, resultIds: [10, 12] })
    const { generation: _g2, ...wrongKind } = fullDescriptor(100, { kind: 'rows' })
    combines[1].resolve({ descriptor: wrongKind })
    await settle()
    expect(refused).toHaveLength(1)
    expect(refused[0].method).toBe('results.combine')
    expect(backend.close).toHaveBeenCalledWith(1, [100])
    expect(port().ends()).toContainEqual({ t: 'end', rid: 8, ok: false, code: 'BACKEND_ERROR', message: 'The results could not be combined.' })
    // Cancel forwards to backend; hang-up orphan closes stored result.
    port().send({ t: 'combine', rid: 9, generation: 1, resultIds: [10, 11] })
    port().send({ t: 'cancel', rid: 9 })
    expect(combines[2].cancels).toEqual([cancelReasons.user])
    port().hangUp()
    const { generation: _g3, ...orphanCombined } = fullDescriptor(101, { kind: 'combined' })
    combines[2].resolve({ descriptor: orphanCombined })
    await settle()
    expect(backend.close).toHaveBeenCalledWith(1, [101])
    // Reopen port and verify queryEvent (resultSet.meta + multiQuery.targetState) and querySummary(QueryMultiResult).
    host.open(frame)
    const metaEvent: QueryEvent = { type: 'resultSet.meta', resultId: 10, rolledBackPreview: true, generation: 1 }
    const targetEvent: QueryEvent = { type: 'multiQuery.targetState', targetKey: 't1', phase: 'committed', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 2, resultSetCount: 1, elapsedMs: 5 }
    host.queryEvent('q-multi', metaEvent)
    host.queryEvent('q-multi', targetEvent)
    expect(port().posted).toContainEqual({ t: 'query', queryId: 'q-multi', event: metaEvent })
    expect(port().posted).toContainEqual({ t: 'query', queryId: 'q-multi', event: targetEvent })
    const multiSummary: QueryMultiResult = {
      status: 'completed', mode: 'transaction',
      targets: [{ targetKey: 't1', provider: 'sqlserver', label: 'Primary', status: 'committed', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 2, elapsedMs: 5, resultSetIds: [201] }],
      resultSets: [fullDescriptor(201, { targetKey: 't1', statementSlot: 0 })],
      discardedResultSets: 0, messages: [], messagesTruncated: false, elapsedMs: 5,
      budget: { usedBytes: 128, globalBytes: 256 * MiB, queryBytes: 128 * MiB, generation: 1, seq: 2 },
      completedAt: '2026-10-08T21:48:01.1234567+00:00'
    }
    host.querySummary(multiSummary)
    expect(host.owns(1, 201)).toBe(true)
  })

  it('summarizes owned result selections, validates parts/bounds, rejects unowned or stale results, cancels, and forwards via supervisorResults', async () => {
    const { host, selectionStatsList, port } = fixture()
    host.own([fullDescriptor(10)]) // 3 columns (0..2)

    // Valid selectionStats request with viewId, transposed, and maxScanCells forwards accurately.
    port().send({
      t: 'selectionStats', rid: 1, generation: 1, resultId: 10, viewId: 4, transposed: true, maxScanCells: 50_000,
      parts: [{ rows: [[0, 999]], columns: [[0, 1]] }]
    })
    expect(selectionStatsList).toHaveLength(1)
    expect(selectionStatsList[0].generation).toBe(1)
    expect(selectionStatsList[0].params).toEqual({
      resultId: 10, viewId: 4, transposed: true, maxScanCells: 50_000,
      parts: [{ rows: [[0, 999]], columns: [[0, 1]] }]
    })
    const expectedResult: ResultsSelectionStatsResult = {
      cells: 2_000, scannedCells: 2_000, nonNull: 1_900, distinct: 120, distinctExact: true,
      numericCount: 1_900, sum: '19000', avg: '10', min: '1', max: '20', partial: false
    }
    selectionStatsList[0].resolve(expectedResult)
    await settle()
    expect(port().ends()).toContainEqual({ t: 'end', rid: 1, ok: true, result: expectedResult })

    // Invalid bounds & ranges fail with INVALID_REQUEST without reaching backend.
    const validPart = { rows: [[0, 0]], columns: [[0, 0]] }
    port().send({ t: 'selectionStats', rid: 2, generation: 1, resultId: 10, parts: [] }) // empty parts
    port().send({ t: 'selectionStats', rid: 3, generation: 1, resultId: 10, parts: [{ rows: [[5, 2]], columns: [[0, 0]] }] }) // start > end
    port().send({ t: 'selectionStats', rid: 4, generation: 1, resultId: 10, parts: [{ rows: [[0, 2], [2, 4]], columns: [[0, 0]] }] }) // overlapping rows
    port().send({ t: 'selectionStats', rid: 5, generation: 1, resultId: 10, parts: [{ rows: [[0, 0]], columns: [[0, 3]] }] }) // column >= owned columns (3)
    port().send({ t: 'selectionStats', rid: 6, generation: 1, resultId: 10, maxScanCells: 0, parts: [validPart] }) // maxScanCells < 1
    port().send({ t: 'selectionStats', rid: 7, generation: 1, resultId: 10, maxScanCells: 1_000_001, parts: [validPart] }) // maxScanCells > cap

    // Unowned resultId or stale generation fails with RESULT_UNAVAILABLE.
    port().send({ t: 'selectionStats', rid: 8, generation: 1, resultId: 999, parts: [validPart] })
    port().send({ t: 'selectionStats', rid: 9, generation: 2, resultId: 10, parts: [validPart] })

    expect(port().ends().filter(end => !end.ok).map(end => [end.rid, !end.ok && end.code])).toEqual([
      [2, 'INVALID_REQUEST'],
      [3, 'INVALID_REQUEST'],
      [4, 'INVALID_REQUEST'],
      [5, 'INVALID_REQUEST'],
      [6, 'INVALID_REQUEST'],
      [7, 'INVALID_REQUEST'],
      [8, 'RESULT_UNAVAILABLE'],
      [9, 'RESULT_UNAVAILABLE']
    ])
    expect(selectionStatsList).toHaveLength(1)

    // Cancel forwards cancelReasons.user to in-flight backend call.
    port().send({ t: 'selectionStats', rid: 10, generation: 1, resultId: 10, parts: [validPart] })
    expect(selectionStatsList).toHaveLength(2)
    port().send({ t: 'cancel', rid: 10 })
    expect(selectionStatsList[1].cancels).toEqual([cancelReasons.user])

    // supervisorResults forwards results.selectionStats and cancels by assigned request id.
    const supCalls: { method: string; params: unknown; generation?: number }[] = []
    const supCancels: { generation: number; id: number; reason: number }[] = []
    const fakeSupervisor = {
      request: (method: string, params: unknown, options: { generation?: number; onSent?: (id: number) => void } = {}) => {
        supCalls.push({ method, params, generation: options.generation })
        options.onSent?.(42)
        return Promise.resolve(expectedResult)
      },
      cancel: (generation: number, id: number, reason: CancelReason) => supCancels.push({ generation, id, reason })
    } as unknown as Parameters<typeof supervisorResults>[0]
    const sup = supervisorResults(fakeSupervisor)
    const supHandle = sup.selectionStats(1, { resultId: 10, parts: [{ rows: [[0, 1]], columns: [[0, 1]] }] })
    expect(supCalls).toEqual([{ method: 'results.selectionStats', params: { resultId: 10, parts: [{ rows: [[0, 1]], columns: [[0, 1]] }] }, generation: 1 }])
    supHandle.cancel(cancelReasons.user)
    expect(supCancels).toEqual([{ generation: 1, id: 42, reason: cancelReasons.user }])
    await expect(supHandle.done).resolves.toEqual(expectedResult)
  })
})
