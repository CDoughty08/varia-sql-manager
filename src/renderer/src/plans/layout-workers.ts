import { editorGroupLimits } from '../../../shared/editor-groups'
import type { Disposable } from '../core/types'
import type { PlanLayout } from './geometry'
import type { LayoutStatement } from './layout'

// Each group can show both sides of a comparison. Queue projections before copying them to the worker.
const maxJobs = editorGroupLimits.maxTotalGroups * 2
const maxWorkers = 2
const timeoutMs = 20_000
const idleMs = 15_000
const fallback = 'Use the operator outline or open the XML source if available.'
type Reply = { ok: true; layout: PlanLayout } | { ok: false; error: string }
const queueTimeout: Reply = { ok: false, error: 'This graph spent 20 seconds waiting for a layout worker. Choose Retry plan viewer to try again.' }
const timeout: Reply = { ok: false, error: 'The plan could not be laid out within 20 seconds. ' + fallback }
interface Job {
  owner: symbol
  deadline: number
  statements: LayoutStatement[]
  complete(reply: Reply): void
  timer: ReturnType<typeof setTimeout>
  worker?: Worker
}
interface Idle { owner: symbol; timer: ReturnType<typeof setTimeout> }

/** Shared by all graphs in a workbench. Only one projection is ever posted to a worker at a time. */
export class PlanLayoutWorkers implements Disposable {
  private readonly jobs = new Map<number, Job>()
  private readonly idle = new Map<Worker, Idle>()
  private serial = 0
  private active = 0
  private scheduled = false
  private disposed = false

  request(owner: symbol, statements: LayoutStatement[], complete: Job['complete']): () => void {
    if (this.disposed || this.jobs.size >= maxJobs) {
      complete({ ok: false, error: 'No plan layout slots are available. Retry after another plan finishes. ' + fallback })
      return () => {}
    }
    const id = ++this.serial
    const deadline = performance.now() + timeoutMs
    const timer = setTimeout(() => this.finish(id, timeout), timeoutMs)
    this.jobs.set(id, { owner, statements, complete, timer, deadline })
    this.schedule()
    return () => this.finish(id)
  }

  // Wait for sibling cleanups before admitting more work when several viewers hide together.
  private schedule(): void {
    if (this.disposed || this.scheduled || this.active >= maxWorkers || this.jobs.size === this.active) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      for (const [id, job] of this.jobs) {
        if (this.active >= maxWorkers) break
        if (!job.worker) this.start(id, job)
      }
    })
  }

  private start(id: number, job: Job): void {
    // Timer callbacks yield between jobs. A queued graph can expire before its own timer runs.
    if (performance.now() >= job.deadline) return this.finish(id, timeout)
    let worker = this.idle.keys().next().value
    if (worker) {
      clearTimeout(this.idle.get(worker)!.timer)
      this.idle.delete(worker)
    } else {
      try { worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' }) }
      catch {
        this.finish(id, { ok: false, error: 'The plan layout worker could not be started. ' + fallback })
        return
      }
    }
    this.active++
    job.worker = worker
    const failed = () => this.finish(id, { ok: false, error: 'The plan layout worker failed. ' + fallback })
    worker.onerror = worker.onmessageerror = failed
    worker.onmessage = ({ data }: MessageEvent<Reply & { id: number }>) => {
      if (data.id === id) this.finish(id, data, true)
    }
    if (performance.now() >= job.deadline) return this.finish(id, timeout)
    try { worker.postMessage({ id, statements: job.statements }) }
    catch { failed() }
  }

  private finish(id: number, reply?: Reply, responded = false): void {
    const job = this.jobs.get(id)
    if (!job) return
    if (responded && performance.now() >= job.deadline) reply = timeout
    if (reply === timeout && !job.worker) reply = queueTimeout
    this.jobs.delete(id)
    clearTimeout(job.timer)
    const worker = job.worker
    if (worker) {
      this.active--
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      // A handled rejection leaves the worker usable. Cancel busy work immediately so it cannot
      // occupy one of the two slots until its deadline after a graph hides or changes topology.
      if (responded && reply !== timeout) this.keepWarm(worker, job.owner)
      else worker.terminate()
    }
    this.schedule()
    if (reply) job.complete(reply)
  }

  private keepWarm(worker: Worker, owner: symbol): void {
    const retire = () => { if (this.idle.get(worker) === entry) this.retire(worker, entry) }
    const entry = { owner, timer: setTimeout(retire, idleMs) }
    this.idle.set(worker, entry)
    worker.onerror = worker.onmessageerror = retire
  }

  private retire(worker: Worker, entry: Idle): void {
    clearTimeout(entry.timer)
    this.idle.delete(worker)
    worker.onerror = worker.onmessageerror = null
    worker.terminate()
  }

  release(owner: symbol): void {
    for (const [worker, entry] of this.idle) if (entry.owner === owner) this.retire(worker, entry)
  }

  dispose(): void {
    this.disposed = true
    for (const id of this.jobs.keys()) this.finish(id)
    for (const [worker, entry] of this.idle) this.retire(worker, entry)
  }
}
