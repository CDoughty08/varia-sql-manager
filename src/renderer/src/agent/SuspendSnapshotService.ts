// Renderer store for Maintenance "Suspend & Restore" Snapshots (QOL-19, docs/sql-server-agent.md).
// Reads and persists non-secret snapshots through main's `SuspendSnapshotStore` (`userData/agent-suspend-snapshots.json`).
import type { VariaApi } from '../../../shared/contracts'
import {
  snapshotMatchesServer, upsertSnapshot,
  type ServerSnapshotMatch, type SuspendSnapshot
} from '../../../shared/agent/suspend-snapshot'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface SuspendSnapshotState {
  readonly snapshots: readonly SuspendSnapshot[]
  readonly loaded: boolean
  /** Set when the last disk read failed (store unreadable); future loads/saves retry reading from main. */
  readonly unreadable?: string
  readonly warning?: string
}

export type SuspendSnapshotApi = Partial<Pick<VariaApi, 'loadAgentSuspendSnapshots' | 'saveAgentSuspendSnapshot' | 'removeAgentSuspendSnapshot'>>

export interface SuspendSnapshotServiceOptions {
  /** Called when loading snapshots from disk produces a warning (e.g. corrupt file quarantined or unreadable store). */
  readonly onWarning?: (warning: string) => void
}

export class SuspendSnapshotService extends SnapshotStore<SuspendSnapshotState> implements Disposable {
  private loading?: Promise<boolean>
  private disposed = false

  constructor(private readonly api: SuspendSnapshotApi, private readonly options: SuspendSnapshotServiceOptions = {}) {
    super({ snapshots: [], loaded: false })
  }

  /**
   * Loads snapshots from disk; shares an in-flight load, and retries on subsequent calls if a prior read failed
   * (for example if AV or OneDrive temporarily held the file). Returns true when loaded cleanly.
   */
  ensureLoaded(): Promise<boolean> {
    const state = this.getSnapshot()
    if (state.loaded && !state.unreadable) return Promise.resolve(true)
    if (this.loading) return this.loading
    let task!: Promise<boolean>
    task = (async (): Promise<boolean> => {
      if (!this.api.loadAgentSuspendSnapshots) {
        if (!this.disposed) this.publish({ snapshots: this.getSnapshot().snapshots, loaded: true })
        return true
      }
      try {
        const result = await this.api.loadAgentSuspendSnapshots()
        if (this.disposed) return false
        if (result.ok) {
          this.publish({
            snapshots: result.value.snapshots,
            loaded: true,
            ...(result.value.warning ? { warning: result.value.warning } : {})
          })
          if (result.value.warning) this.options.onWarning?.(result.value.warning)
          return true
        }
        this.publish({ snapshots: this.getSnapshot().snapshots, loaded: false, unreadable: result.error, warning: result.error })
        this.options.onWarning?.(result.error)
        return false
      } catch (error) {
        if (!this.disposed) {
          const warning = error instanceof Error ? error.message : 'Agent suspend snapshots could not be loaded.'
          this.publish({ snapshots: this.getSnapshot().snapshots, loaded: false, unreadable: warning, warning })
          this.options.onWarning?.(warning)
        }
        return false
      } finally {
        if (this.loading === task) this.loading = undefined
      }
    })()
    this.loading = task
    return task
  }

  /** Active snapshots for one server (matching durable normalized server identity or legacy `targetId`), newest first. */
  forServer(identity: string | ServerSnapshotMatch | undefined): readonly SuspendSnapshot[] {
    if (!identity) return []
    return this.getSnapshot().snapshots.filter(item => snapshotMatchesServer(item, identity))
  }

  /** Total originally-enabled jobs currently recorded as suspended on one server (deduplicated across snapshots). */
  suspendedJobCount(identity: string | ServerSnapshotMatch | undefined): number {
    const list = this.forServer(identity)
    if (list.length === 0) return 0
    const ids = new Set<string>()
    for (const snap of list) for (const id of snap.originallyEnabledJobIds) ids.add(id.toLowerCase())
    return ids.size
  }

  /** Total originally-enabled jobs currently recorded as suspended across ALL servers. */
  totalSuspendedJobCount(): number {
    let total = 0
    const seen = new Set<string>()
    for (const snap of this.getSnapshot().snapshots) {
      for (const id of snap.originallyEnabledJobIds) {
        const key = `${snap.serverTargetId}:${id.toLowerCase()}`
        if (!seen.has(key)) { seen.add(key); total++ }
      }
    }
    return total
  }

  async save(snapshot: SuspendSnapshot): Promise<{ readonly ok: true; readonly pruned: number } | { readonly ok: false; readonly error: string }> {
    const loadedOk = await this.ensureLoaded()
    if (this.disposed) return { ok: false, error: 'Service disposed.' }
    if (!loadedOk) {
      return { ok: false, error: this.getSnapshot().unreadable ?? 'Agent suspend snapshots could not be read, so changes are not saved.' }
    }
    if (!this.api.saveAgentSuspendSnapshot) {
      const upserted = upsertSnapshot(this.getSnapshot().snapshots, snapshot)
      if (!upserted.ok) return { ok: false, error: upserted.error }
      if (!this.disposed) this.publish({ snapshots: upserted.snapshots, loaded: true })
      return { ok: true, pruned: 0 }
    }
    try {
      const result = await this.api.saveAgentSuspendSnapshot(snapshot)
      if (this.disposed) return { ok: false, error: 'Service disposed.' }
      if (!result.ok) return { ok: false, error: result.error }
      this.publish({ snapshots: result.value.snapshots, loaded: true })
      return { ok: true, pruned: result.value.pruned }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Agent suspend snapshots could not be saved.' }
    }
  }

  async remove(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
    const loadedOk = await this.ensureLoaded()
    if (this.disposed) return { ok: false, error: 'Service disposed.' }
    if (!loadedOk) {
      return { ok: false, error: this.getSnapshot().unreadable ?? 'Agent suspend snapshots could not be read, so changes are not saved.' }
    }
    if (!this.api.removeAgentSuspendSnapshot) {
      const next = this.getSnapshot().snapshots.filter(item => item.id !== id)
      if (!this.disposed) this.publish({ snapshots: next, loaded: true })
      return { ok: true }
    }
    try {
      const result = await this.api.removeAgentSuspendSnapshot(id)
      if (this.disposed) return { ok: false, error: 'Service disposed.' }
      if (!result.ok) return { ok: false, error: result.error }
      this.publish({ snapshots: result.value, loaded: true })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Agent suspend snapshots could not be updated.' }
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearListeners()
  }
}
