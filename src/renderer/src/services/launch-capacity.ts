import { fleetLimits } from '../../../shared/agent/fleet'

export interface LaunchReview {
  readonly target: string
  readonly run: () => void
  readonly blocked?: 'pending' | 'offline'
}

interface Starts {
  readonly size: () => number
  readonly review: () => LaunchReview | undefined
}

interface Overflow {
  readonly size: () => number
  readonly keepNewest: (limit: number) => void
}

/** One window-wide ceiling. The owners release confirmed starts immediately and retain each warning with its receipt. */
export class LaunchCapacity {
  private readonly starts = new Set<Starts>()
  private readonly links = new Set<Overflow>()

  constructor(private readonly limit: number = fleetLimits.maxGridRows) {}

  register(starts: Starts): () => void {
    this.starts.add(starts)
    return () => { this.starts.delete(starts) }
  }

  overflow(owner: Overflow) {
    this.links.add(owner)
    return {
      available: () => this.available(owner),
      dispose: () => { this.links.delete(owner) }
    }
  }

  private available(owner?: Overflow): number {
    let room = this.limit
    for (const starts of this.starts) room -= starts.size()
    if (owner) for (const links of this.links) if (links !== owner) room -= links.size()
    return Math.max(0, room)
  }

  /** Insert all guards synchronously before trimming optional status links. Publishing the trim can reenter Start. */
  reserve(count: number, insert: () => void): boolean {
    if (count > this.available()) return false
    insert()
    for (const links of this.links) {
      const room = this.available(links)
      if (links.size() > room) links.keepNewest(room)
    }
    return true
  }

  review(): LaunchReview | undefined {
    let fallback: LaunchReview | undefined
    for (const starts of this.starts) {
      const review = starts.review()
      if (!review) continue
      if (!review.blocked) return review
      if (!fallback || fallback.blocked === 'offline') fallback = review
    }
    return fallback
  }
}
