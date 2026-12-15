import { hintAnalysisLimits } from '../../../shared/query-hints/ipc'

/** One LRU per workbench. Owners keep their own typed results and issue an invalidation on eviction. */
export class HintCacheBudget {
  private readonly order = new Map<object, { bytes: number; evict: () => void }>()
  private bytes = 0

  constructor(private readonly limit: number = hintAnalysisLimits.cacheBytes) {}

  retain(owner: object, result: object, evict: () => void): boolean {
    const bytes = new TextEncoder().encode(JSON.stringify(result)).length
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

  touch(owner: object): void {
    const item = this.order.get(owner)
    if (!item) return
    this.order.delete(owner)
    this.order.set(owner, item)
  }

  /** Return the space of discarded facets without promoting an idle editor. */
  shrink(owner: object, result: object): void {
    const item = this.order.get(owner)
    if (!item) return
    const bytes = new TextEncoder().encode(JSON.stringify(result)).length
    if (bytes >= item.bytes) return
    this.bytes -= item.bytes - bytes
    item.bytes = bytes
  }

  release(owner: object): void {
    const item = this.order.get(owner)
    if (item) {
      this.order.delete(owner)
      this.bytes -= item.bytes
    }
  }
}
