import { gridLimits as g } from '../grid/constants'

export interface ReadOptions {
  /** Identity of the result or view. Its queued requests end with it. */
  readonly source: object
  /** The same grid can be preparing a replacement view while reading its current one. */
  readonly grid?: object
  readonly signal?: AbortSignal
  readonly speculative?: boolean
}

interface Waiting {
  readonly options: ReadOptions
  speculative: boolean
  start(): void
  reject(error: Error): void
  abort(): void
}

const aborted = () => new DOMException('The request was aborted.', 'AbortError')

/**
 * One turn per waiting grid, shared across windows. Ungrouped reads take turns by source. Let an idle grid read
 * immediately, but under contention give the next slot to a waiter before the last reader can ask for another.
 * Worker prefetch and off-screen tiles go last, with a separate ceiling inside the shared limit.
 */
export class ReadQueue {
  private readonly waiting = new Map<object, Waiting[]>()
  private readonly running = new Map<object, number>()
  private draining = false
  private active = 0
  private speculative = 0

  constructor(private readonly limit: number, private readonly speculationLimit = limit) {}

  run<T>(options: ReadOptions, read: () => Promise<T>): Promise<T> {
    const { signal, grid, source } = options
    if (signal?.aborted) return Promise.reject(aborted())
    const owner = grid ?? source
    return new Promise<T>((resolve, reject) => {
      const task: Waiting = {
        options, speculative: !!options.speculative, reject,
        start: async () => {
          try { resolve(await read()) }
          catch (error) { reject(error) }
          finally {
            this.active--
            if (task.speculative) this.speculative--
            if (grid) {
              const remaining = this.running.get(grid)! - 1
              if (remaining) this.running.set(grid, remaining)
              else this.running.delete(grid)
            }
            this.drain()
          }
        },
        abort: () => {
          const tasks = this.waiting.get(owner)
          const index = tasks?.indexOf(task) ?? -1
          if (!tasks || index < 0) return
          tasks.splice(index, 1)
          if (!tasks.length) this.waiting.delete(owner)
          reject(aborted())
        }
      }
      const tasks = this.waiting.get(owner)
      if (tasks) tasks.push(task)
      else this.waiting.set(owner, [task])
      signal?.addEventListener('abort', task.abort, { once: true })
      this.drain()
    })
  }

  queued(grid: object, signal: AbortSignal): boolean {
    return this.waiting.get(grid)?.some(task => task.options.signal === signal) ?? false
  }

  /** A tile the grid queued for later has scrolled into view. An already dispatched request keeps its slot. */
  promote(grid: object, signal: AbortSignal): void {
    const task = this.waiting.get(grid)?.find(item => item.options.signal === signal)
    if (!task?.speculative) return
    task.speculative = false
    this.drain()
  }

  /** Reject queued work immediately. Issued requests remain accounted for until the client settles them. */
  reject(error: Error, source?: object): void {
    for (const [owner, tasks] of this.waiting) {
      for (let index = tasks.length - 1; index >= 0; index--) {
        const task = tasks[index]
        if (source && task.options.source !== source) continue
        tasks.splice(index, 1)
        task.options.signal?.removeEventListener('abort', task.abort)
        task.reject(error)
      }
      if (!tasks.length) this.waiting.delete(owner)
    }
  }

  private drain(): void {
    // A dispatched callback can fail synchronously or enqueue more work. Keep one dispatch loop on the stack.
    if (this.draining) return
    this.draining = true
    try {
      while (this.active < this.limit) {
        const next = this.take(false) ?? (this.speculative < this.speculationLimit ? this.take(true) : undefined)
        if (!next) break
        const { grid, signal } = next.options
        signal?.removeEventListener('abort', next.abort)
        this.active++
        if (next.speculative) this.speculative++
        if (grid) this.running.set(grid, (this.running.get(grid) ?? 0) + 1)
        next.start()
      }
    } finally { this.draining = false }
  }

  private take(speculative: boolean): Waiting | undefined {
    for (const [owner, tasks] of this.waiting) {
      if ((this.running.get(owner) ?? 0) >= g.fetchesPerGrid) continue
      const index = tasks.findIndex(task => task.speculative === speculative)
      if (index < 0) continue
      const [task] = tasks.splice(index, 1)
      this.waiting.delete(owner)
      if (tasks.length) this.waiting.set(owner, tasks)
      return task
    }
    return undefined
  }
}
