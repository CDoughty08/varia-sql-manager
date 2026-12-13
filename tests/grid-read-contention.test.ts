import { describe, expect, it } from 'vitest'
import { tileKey } from '../src/renderer/src/grid/tiles'
import { GridData } from '../src/renderer/src/grid/data'
import { gridLimits as g } from '../src/renderer/src/grid/constants'
import { ResultClient, type PortMessageEvent, type WindowLike, type WorkerLike } from '../src/renderer/src/results/ResultClient'
import type { WorkerRequest, WorkerResponse } from '../src/renderer/src/results/worker-protocol'

type Read = Extract<WorkerRequest, { type: 'window' }>
const settle = () => new Promise(resolve => setImmediate(resolve))

/** Drive the real grid and client. A completion wakes its own grid immediately, before a polling neighbor could run. */
async function stacks(count: number, tinyCache = false) {
  const reads: Read[] = []
  const active = new Map<number, Read>()
  let attach!: (event: PortMessageEvent) => void, answer!: (event: { data: WorkerResponse }) => void
  const window: WindowLike = { addEventListener: (_, callback) => { attach = callback }, removeEventListener: () => {} }
  const worker: WorkerLike = {
    addEventListener(type, listener) { if (type === 'message') answer = listener },
    postMessage: request => {
      if (request.type === 'window') {
        reads.push(request)
        active.set(request.id, request)
      } else if (request.type === 'cancel') active.delete(request.id)
    },
    terminate: () => {}
  }
  const client = new ResultClient({ ...tinyCache ? { windowCache: { windows: 2 } } : {}, api: { openResultsPort: async () => ({ ok: true, value: undefined }) }, createWorker: () => worker, window, schedule: queueMicrotask })
  const { port1, port2 } = new MessageChannel()
  attach({ source: window, data: { type: 'varia:results-port' }, ports: [port1] })
  await client.ready()
  const rows = tinyCache ? 256 : 1_000_000
  const grids = Array.from({ length: count }, (_, i) => {
    const handle = client.open({
      generation: 1, resultId: i + 1, index: i, batchNumber: 1, iteration: 1, kind: 'rows',
      columns: [{ name: 'n', dataType: 'int', wire: 'text', nullable: true }],
      rowsRead: rows, rowsStored: rows, rowsAvailable: rows, bytesStored: 100, truncatedCells: 0, state: 'complete', incomplete: false,
      ...i === count - 1 ? { residence: 'remote', rowsTotal: rows, revision: 1 } : {}
    })
    if (tinyCache && i === 0) {
      for (let n = 0; n < g.fetchesPerClient; n++) void handle.getWindow(n, 1).catch(() => {})
    }
    // Enough tiles that the first four grids could reclaim every available slot throughout the test.
    const draw = () => grid.ensure({ firstRow: 0, lastRow: tinyCache ? 255 : i === count - 1 ? 30 : g.tileRows * 80, firstColumn: 0, lastColumn: 0 }, rows, 0, 30)
    const grid: GridData = new GridData({ handle, columns: 1, changed: draw })
    draw()
    return grid
  })
  await settle()
  const finish = async (count?: number) => {
    const read = active.values().next().value!
    active.delete(read.id)
    const size = count ?? read.count
    answer({ data: { type: 'window', id: read.id, first: read.first, count: size, colStart: 0, colEnd: 1, text: Array(size).fill('x'), flags: new Uint8Array(size) } })
    await settle()
    expect(client.windowsInFlight).toBeLessThanOrEqual(g.fetchesPerClient)
    expect(active.size).toBeLessThanOrEqual(g.fetchesPerClient)
  }
  return { reads, active, finish, grids, dispose: async () => {
    for (const grid of grids) grid.dispose()
    await settle()
    client.dispose()
    port1.close()
    port2.close()
  } }
}

describe('shared grid window capacity', () => {
  it('gives the next completion to a newly opened windowed grid despite constant demand', async () => {
    const f = await stacks(5)
    try {
      expect(f.reads).toHaveLength(16)
      expect(f.reads.some(read => read.key.resultId === 5)).toBe(false)
      await f.finish()
      expect(f.reads[16].key.resultId).toBe(5)
      expect(f.reads[16].viewer).toBe(f.grids[4].viewer)
      expect(f.reads[16]).not.toHaveProperty('grid')
      expect(f.reads[16]).not.toHaveProperty('speculative')
    } finally { await f.dispose() }
  })

  it('serves two full stacks and a late remote grid, including the rest of a short BigQuery block', async () => {
    const f = await stacks(25)
    try {
      for (let i = 0; i < 21; i++) await f.finish()
      expect(new Set(f.reads.map(r => r.key.resultId)).size).toBe(25)
      const first = f.reads.find(r => r.key.resultId === 25)!
      while (f.active.values().next().value?.id !== first.id && f.reads.length < 60) await f.finish()
      expect(f.active.values().next().value?.id).toBe(first.id)
      await f.finish(4)
      for (let i = 0; i < 30; i++) await f.finish()
      expect(f.reads.some(r => r.key.resultId === 25 && r.first === first.first + 4)).toBe(true)
    } finally { await f.dispose() }
  })

  it('stops cycling evicted tiles and recovers on Retry once other grids leave', async () => {
    const f = await stacks(3, true)
    try {
      // After the initial saturation, each grid asks for two windows. Round-robin completions evict
      // the first one before the second arrives. A continuously visible tile cannot refill forever.
      for (let i = 0; i < 64 && f.active.size; i++) await f.finish()
      expect(f.active.size).toBe(0)
      expect(f.reads.length).toBeLessThanOrEqual(16 + 3 * 2 * 3)
      expect(f.grids[0].error).toMatch(/visible grids/i)
      f.grids[1].suspend()
      f.grids[2].suspend()
      f.grids[0].retry()
      await settle()
      for (let i = 0; i < 2 && f.active.size; i++) await f.finish()
      expect(f.active.size).toBe(0)
      expect(f.grids[0].error).toBeUndefined()
      expect(f.grids[0].peek(0)?.count).toBe(128)
      expect(f.grids[0].peek(tileKey(1, 0))?.count).toBe(128)
    } finally { await f.dispose() }
  })

  it('skips hidden waiters in a second stack without waiting for a retry timer', async () => {
    const f = await stacks(24)
    try {
      for (const grid of f.grids.slice(4, 23)) grid.suspend()
      await f.finish()
      expect(f.reads[16].key.resultId).toBe(24)
    } finally { await f.dispose() }
  })
})
