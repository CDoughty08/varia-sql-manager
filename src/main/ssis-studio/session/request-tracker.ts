import { randomUUID } from 'node:crypto'
import type {
  SsisStudioBackendMethod,
  SsisStudioMainMethods
} from '../../../shared/ssis-studio/contracts.ts'
import type { SsisBackendClient } from './types'

const MAX_CANCELLED_REQUEST_IDS = 1024

/**
 * Tracks in-flight backend RPCs and auxiliary cancel hooks by `requestId` and gates requests
 * behind any active post-restart secret rehydration pass.
 */
export class SsisBackendRequestTracker {
  private readonly inflight = new Map<string, Set<{ generation: number; id: number }>>()
  private readonly pendingCounts = new Map<string, number>()
  private readonly cancelHooks = new Map<string, Set<() => void>>()
  private readonly cancelledIds = new Set<string>()
  private rehydratePromise: Promise<void> | undefined

  constructor(private readonly backend: SsisBackendClient) {}

  scheduleRehydrate(run: () => Promise<void>): void {
    const previous = this.rehydratePromise
    const current: Promise<void> = (previous ?? Promise.resolve())
      .then(run)
      .catch(() => {})
      .finally(() => {
        if (this.rehydratePromise === current) {
          this.rehydratePromise = undefined
        }
      })
    this.rehydratePromise = current
  }

  async request<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    requestId?: string,
    internalOptions?: { readonly bypassRehydrateWait?: boolean }
  ): Promise<SsisStudioMainMethods[M]['result']> {
    while (!internalOptions?.bypassRehydrateWait && this.rehydratePromise) {
      await this.rehydratePromise
    }
    const key = requestId ?? randomUUID()
    let tracked: { generation: number; id: number } | undefined
    if (requestId) {
      this.pendingCounts.set(requestId, (this.pendingCounts.get(requestId) ?? 0) + 1)
    }
    try {
      return await this.backend.request(method, params, {
        onSent: (id, generation) => {
          tracked = { generation, id }
          if (this.cancelledIds.has(key)) {
            this.backend.cancel?.(generation, id)
            return
          }
          let set = this.inflight.get(key)
          if (!set) {
            set = new Set()
            this.inflight.set(key, set)
          }
          set.add(tracked)
        }
      })
    } finally {
      if (tracked) {
        const set = this.inflight.get(key)
        if (set) {
          set.delete(tracked)
          if (set.size === 0) this.inflight.delete(key)
        }
      }
      if (requestId) {
        const remaining = (this.pendingCounts.get(requestId) ?? 1) - 1
        if (remaining <= 0) {
          this.pendingCounts.delete(requestId)
          this.cancelledIds.delete(requestId)
        } else {
          this.pendingCounts.set(requestId, remaining)
        }
      }
    }
  }

  registerCancelHook(requestId: string, hook: () => void): () => void {
    if (this.cancelledIds.has(requestId)) {
      try { hook() } catch { /* ignore */ }
      return () => {}
    }
    let hooks = this.cancelHooks.get(requestId)
    if (!hooks) {
      hooks = new Set()
      this.cancelHooks.set(requestId, hooks)
    }
    hooks.add(hook)
    return () => {
      const set = this.cancelHooks.get(requestId)
      if (!set) return
      set.delete(hook)
      if (set.size === 0) this.cancelHooks.delete(requestId)
    }
  }

  isRequestCancelled(requestId: string | undefined): boolean {
    return Boolean(requestId && this.cancelledIds.has(requestId))
  }

  cancel(requestIds: readonly string[]): { readonly cancelled: number } {
    let cancelled = 0
    for (const requestId of requestIds) {
      const entries = this.inflight.get(requestId)
      if (entries && entries.size > 0) {
        for (const entry of entries) {
          this.backend.cancel?.(entry.generation, entry.id)
          cancelled++
        }
        this.inflight.delete(requestId)
      }
      const hooks = this.cancelHooks.get(requestId)
      if (hooks && hooks.size > 0) {
        this.cancelHooks.delete(requestId)
        for (const hook of hooks) {
          try { hook() } catch { /* ignore */ }
          cancelled++
        }
      }
      this.markCancelledId(requestId)
    }
    return { cancelled }
  }

  resetAll(): void {
    for (const entries of this.inflight.values()) {
      for (const entry of entries) {
        this.backend.cancel?.(entry.generation, entry.id)
      }
    }
    this.inflight.clear()
    for (const hooks of this.cancelHooks.values()) {
      for (const hook of hooks) {
        try { hook() } catch { /* ignore */ }
      }
    }
    this.cancelHooks.clear()
    this.cancelledIds.clear()
  }

  private markCancelledId(requestId: string): void {
    this.cancelledIds.add(requestId)
    if (this.cancelledIds.size > MAX_CANCELLED_REQUEST_IDS) {
      const oldest = this.cancelledIds.keys().next().value
      if (oldest !== undefined) this.cancelledIds.delete(oldest)
    }
  }
}
