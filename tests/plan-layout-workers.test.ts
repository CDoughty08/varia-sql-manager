import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editorGroupLimits } from '../src/shared/editor-groups'
import { PlanLayoutWorkers } from '../src/renderer/src/plans/layout-workers'
import { layoutPlans, type LayoutStatement } from '../src/renderer/src/plans/layout'

let pool: PlanLayoutWorkers
const workers: TestWorker[] = []
const posted: { id: number; worker: TestWorker; deliver(): void }[] = []
const owner = Symbol('graph')
const statements = [{ id: 's', nodes: [{ id: 'n', parentId: null }] }]
const flush = async () => { await Promise.resolve() }

class TestWorker {
  onmessage?: (event: { data: unknown }) => void
  onerror?: () => void
  onmessageerror?: () => void
  terminate = vi.fn()
  constructor() { workers.push(this) }
  postMessage({ id, statements }: { id: number; statements: LayoutStatement[] }) {
    const respond = this.onmessage!
    posted.push({ id, worker: this, deliver: () => respond({ data: { id, ok: true, layout: layoutPlans(statements) } }) })
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.stubGlobal('Worker', TestWorker)
  workers.length = posted.length = 0
  pool = new PlanLayoutWorkers()
})
afterEach(() => {
  pool.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('shares warm workers in FIFO order and discards stale callbacks after reuse or cancellation', async () => {
  const done = Array.from({ length: 5 }, () => vi.fn())
  const stop = done.map((complete, i) => pool.request(i < 2 ? owner : Symbol(), statements, complete))
  await flush()
  expect(posted).toHaveLength(2)
  stop[2]()
  const staleError = workers[0].onerror!
  posted[0].deliver()
  const staleIdle = workers[0].onmessageerror!
  await flush()
  expect(posted[2].worker).toBe(workers[0])
  stop[0]()
  pool.release(owner)
  staleError()
  staleIdle()
  posted[0].deliver()
  workers[0].onmessage!({ data: { id: posted[0].id, ok: true, layout: layoutPlans([]) } })
  expect(workers[0].terminate).not.toHaveBeenCalled()
  stop[1]()
  expect(workers[1].terminate).toHaveBeenCalledOnce()
  await flush()
  expect(workers).toHaveLength(3)
  posted[1].deliver()
  posted[2].deliver()
  expect(done.map(callback => callback.mock.calls.length)).toEqual([1, 0, 0, 1, 0])
  posted[3].deliver()
  expect(done[4]).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(15_000)
  expect(workers.map(worker => worker.terminate.mock.calls.length)).toEqual([1, 1, 1])
  expect(vi.getTimerCount()).toBe(0)
})

it('drops a whole hidden batch without posting the waiting work and shuts down active jobs on disposal', async () => {
  const done = vi.fn()
  const cancel = Array.from({ length: 5 }, () => pool.request(owner, statements, done))
  await flush()
  cancel.forEach(stop => stop())
  await flush()
  expect(posted).toHaveLength(2)
  for (let i = 0; i < 4; i++) pool.request(owner, statements, done)
  await flush()
  pool.dispose()
  for (const item of posted) item.deliver()
  await flush()
  expect(posted).toHaveLength(4)
  expect(done).not.toHaveBeenCalled()
  expect(workers.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds the queue including both sides of Compare and frees a cancelled slot immediately', async () => {
  const done = vi.fn(), full = vi.fn(), capacity = editorGroupLimits.maxTotalGroups * 2
  const stop = Array.from({ length: capacity }, () => pool.request(owner, statements, done))
  await flush()
  pool.request(owner, statements, full)
  expect(full).toHaveBeenCalledExactlyOnceWith({ ok: false, error: expect.stringContaining('Retry') })
  expect(vi.getTimerCount()).toBe(capacity)
  stop[2]()
  pool.request(owner, statements, done)
  await flush()
  expect(vi.getTimerCount()).toBe(capacity)
  expect(done).not.toHaveBeenCalled()
  expect(posted).toHaveLength(2)
})

it('keeps the 20 second deadline while queued and recovers on an explicit retry', async () => {
  const done = vi.fn()
  for (let i = 0; i < 3; i++) pool.request(owner, statements, done)
  await flush()
  // Chromium runs microtasks between timers with identical deadlines.
  await vi.advanceTimersByTimeAsync(20_000)
  await flush()
  expect(done).toHaveBeenCalledTimes(3)
  expect(done).toHaveBeenNthCalledWith(1, { ok: false, error: expect.stringContaining('laid out within 20 seconds') })
  expect(done).toHaveBeenCalledWith({ ok: false, error: expect.stringContaining('waiting for a layout worker') })
  expect(workers).toHaveLength(2)
  pool.request(owner, statements, done)
  await flush()
  posted[2].deliver()
  expect(done).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, layout: layoutPlans(statements) }))
  pool.release(owner)
  expect(workers[2].terminate).toHaveBeenCalledOnce()
})

it('reuses a healthy worker after a handled layout rejection, including a late duplicate reply', async () => {
  const done = vi.fn(), retry = vi.fn()
  pool.request(owner, statements, done)
  await flush()
  const rejected = { id: posted[0].id, ok: false, error: 'Duplicate operator' }
  workers[0].onmessage!({ data: rejected })
  expect(done).toHaveBeenCalledExactlyOnceWith(rejected)
  pool.request(owner, statements, retry)
  await flush()
  expect(posted[1].worker).toBe(workers[0])
  expect(workers[0].terminate).not.toHaveBeenCalled()
  posted[0].deliver()
  expect(retry).not.toHaveBeenCalled()
  posted[1].deliver()
  expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true }))
})

it('releases a busy slot immediately when a topology replaces unfinished work', async () => {
  const original = vi.fn(), next = vi.fn()
  const cancel = pool.request(owner, statements, original)
  pool.request(Symbol(), statements, vi.fn())
  await flush()
  cancel()
  pool.request(owner, statements, next)
  await flush()
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  expect(posted[2].worker).not.toBe(workers[0])
  posted[0].deliver()
  posted[2].deliver()
  expect(original).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
})

it('rejects a reply after the deadline even if timer dispatch is delayed', async () => {
  const done = vi.fn()
  pool.request(owner, statements, done)
  await flush()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(21_000)
  try { posted[0].deliver() } finally { clock.mockRestore() }
  expect(done).toHaveBeenCalledExactlyOnceWith({ ok: false, error: expect.stringContaining('20 seconds') })
  expect(workers[0].terminate).toHaveBeenCalledOnce()
})

it.each(['start', 'post', 'error', 'messageerror'] as const)('continues after a worker %s failure', async failure => {
  let first = true
  vi.stubGlobal('Worker', class extends TestWorker {
    constructor() {
      if (first && failure === 'start') { first = false; throw new Error('unavailable') }
      super()
    }
    override postMessage(data: { id: number; statements: LayoutStatement[] }) {
      if (first && failure === 'post') { first = false; throw new Error('unavailable') }
      super.postMessage(data)
    }
  })
  const failed = vi.fn(), done = vi.fn()
  pool.request(owner, statements, failed)
  pool.request(owner, statements, done)
  pool.request(owner, statements, done)
  await flush()
  if (failure === 'error') workers[0].onerror!()
  if (failure === 'messageerror') workers[0].onmessageerror!()
  await flush()
  for (const item of posted) item.deliver()
  expect(failed).toHaveBeenCalledExactlyOnceWith({ ok: false, error: expect.stringContaining('operator outline') })
  expect(done).toHaveBeenCalledTimes(2)
  if (failure !== 'start') expect(workers[0].terminate).toHaveBeenCalledOnce()
})
