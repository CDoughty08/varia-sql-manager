import { SnapshotStore } from '../../core/store'

class MinimapVisibilityStore extends SnapshotStore<number> {
  private count = 0

  constructor() {
    super(0)
  }

  register(): () => void {
    let active = true
    this.count++
    this.publish(this.count)
    return () => {
      if (!active) return
      active = false
      this.count = Math.max(0, this.count - 1)
      this.publish(this.count)
    }
  }
}

/** Reactive ref-counted visibility store for active SSIS canvas minimaps (zero `documentElement.dataset` mutation). */
export const minimapVisibilityStore = new MinimapVisibilityStore()

export function registerVisibleMinimap(): () => void {
  return minimapVisibilityStore.register()
}
