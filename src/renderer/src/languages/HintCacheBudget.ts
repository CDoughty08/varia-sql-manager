import { hintAnalysisLimits } from '../../../shared/query-hints/ipc'

const sizeOf = (result: object) => new TextEncoder().encode(JSON.stringify(result)).length

/** One LRU per workbench. Owners keep their own typed results and issue an invalidation on eviction. */
export class HintCacheBudget {
  private readonly order = new Map<object, { bytes: number; evict: () => void }>()
  private bytes = 0

  constructor(private readonly limit: number = hintAnalysisLimits.cacheBytes) {}

  /** A derived view must never evict the graph, run or supplements it is publishing.
   * Reserve only free space, even during a synchronous eviction. Future evidence can
   * displace this view in the same LRU as any other owner. */
  reserveLayout(owner: object, bytes: number, evict: () => void): boolean {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || this.order.has(owner) || bytes > this.limit - this.bytes) return false
    this.order.set(owner, { bytes, evict })
    this.bytes += bytes
    return true
  }

  retain(owner: object, result: object, evict: () => void): boolean {
    const bytes = sizeOf(result)
    if (bytes > this.limit) return false
    this.release(owner)
    const item = { bytes, evict }
    this.order.set(owner, item)
    this.bytes += bytes
    while (this.bytes > this.limit) {
      const [oldest, expired] = this.order.entries().next().value!
      this.release(oldest)
      expired.evict()
    }
    return this.order.get(owner) === item
  }

  /** Reclaim a discarded facet without changing the age of the retained observation. */
  shrink(owner: object, result: object): void {
    const item = this.order.get(owner)
    if (!item) return
    const bytes = sizeOf(result)
    if (bytes >= item.bytes) return
    this.bytes -= item.bytes - bytes
    item.bytes = bytes
  }

  touch(owner: object): void {
    // An eviction can synchronously repaint an editor and read another graph. While making
    // room, keep the original recency order so those reads cannot evict the incoming entry.
    if (this.bytes > this.limit) return
    const item = this.order.get(owner)
    if (!item) return
    this.order.delete(owner)
    this.order.set(owner, item)
  }

  release(owner: object): void {
    const item = this.order.get(owner)
    if (item) {
      this.order.delete(owner)
      this.bytes -= item.bytes
    }
  }
}
