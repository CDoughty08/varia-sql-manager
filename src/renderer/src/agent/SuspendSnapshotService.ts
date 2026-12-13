// Renderer store for Maintenance "Suspend & Restore" Snapshots (QOL-19, docs/sql-server-agent.md).
// Reads and persists non-secret snapshots through main's `SuspendSnapshotStore` (`userData/agent-suspend-snapshots.json`).
import type { VariaApi } from '../../../shared/contracts'
import { upsertSnapshot, type SuspendSnapshot } from '../../../shared/agent/suspend-snapshot'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface SuspendSnapshotState {
  readonly snapshots: readonly SuspendSnapshot[]
  readonly loaded: boolean
  readonly warning?: string
}

export type SuspendSnapshotApi = Partial<Pick<VariaApi, 'loadAgentSuspendSnapshots' | 'saveAgentSuspendSnapshot' | 'removeAgentSuspendSnapshot'>>

export interface SuspendSnapshotServiceOptions {
  /** Called once when loading snapshots from disk produces a warning (e.g. corrupt file quarantined). */
  readonly onWarning?: (warning: string) => void
}

export class SuspendSnapshotService extends SnapshotStore<SuspendSnapshotState> implements Disposable {
  private loading?: Promise<void>
  private disposed = false

  constructor(private readonly api: SuspendSnapshotApi, private readonly options: SuspendSnapshotServiceOptions = {}) {
    super({ snapshots: [], loaded: false })
  }

  /** Loads snapshots from disk once; subsequent calls share that load. */
  ensureLoaded(): Promise<void> {
    if (this.getSnapshot().loaded) return Promise.resolve()
    this.loading ??= (async () => {
      if (!this.api.loadAgentSuspendSnapshots) {
        if (!this.disposed) this.publish({ snapshots: this.getSnapshot().snapshots, loaded: true })
        return
      }
      try {
        const result = await this.api.loadAgentSuspendSnapshots()
        if (this.disposed) return
        if (result.ok) {
          this.publish({
            snapshots: result.value.snapshots,
            loaded: true,
            ...(result.value.warning ? { warning: result.value.warning } : {})
          })
          if (result.value.warning) this.options.onWarning?.(result.value.warning)
        } else {
          this.publish({ snapshots: this.getSnapshot().snapshots, loaded: true, warning: result.error })
          this.options.onWarning?.(result.error)
        }
      } catch (error) {
        if (!this.disposed) {
          const warning = error instanceof Error ? error.message : 'Agent suspend snapshots could not be loaded.'
          this.publish({
            snapshots: this.getSnapshot().snapshots,
            loaded: true,
            warning
          })
          this.options.onWarning?.(warning)
        }
      }
    })()
    return this.loading
  }

  /** Active snapshots for one durable server target identity, newest first. */
  forServer(serverTargetId: string | undefined): readonly SuspendSnapshot[] {
    if (!serverTargetId) return []
    return this.getSnapshot().snapshots.filter(item => item.serverTargetId === serverTargetId)
  }

  /** Total originally-enabled jobs currently recorded as suspended on one server (deduplicated across snapshots). */
  suspendedJobCount(serverTargetId: string | undefined): number {
    const list = this.forServer(serverTargetId)
    if (list.length === 0) return 0
    const ids = new Set<string>()
    for (const snap of list) for (const id of snap.originallyEnabledJobIds) ids.add(id.toLowerCase())
    return ids.size
  }

  async save(snapshot: SuspendSnapshot): Promise<{ readonly ok: true; readonly pruned: number } | { readonly ok: false; readonly error: string }> {
    await this.ensureLoaded()
    if (!this.api.saveAgentSuspendSnapshot) {
      const { snapshots, pruned } = upsertSnapshot(this.getSnapshot().snapshots, snapshot)
      if (!this.disposed) this.publish({ snapshots, loaded: true })
      return { ok: true, pruned }
    }
    const result = await this.api.saveAgentSuspendSnapshot(snapshot)
    if (this.disposed) return { ok: false, error: 'Service disposed.' }
    if (!result.ok) return { ok: false, error: result.error }
    this.publish({ snapshots: result.value.snapshots, loaded: true })
    return { ok: true, pruned: result.value.pruned }
  }

  async remove(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
    await this.ensureLoaded()
    if (!this.api.removeAgentSuspendSnapshot) {
      const next = this.getSnapshot().snapshots.filter(item => item.id !== id)
      if (!this.disposed) this.publish({ snapshots: next, loaded: true })
      return { ok: true }
    }
    const result = await this.api.removeAgentSuspendSnapshot(id)
    if (this.disposed) return { ok: false, error: 'Service disposed.' }
    if (!result.ok) return { ok: false, error: result.error }
    this.publish({ snapshots: result.value, loaded: true })
    return { ok: true }
  }

  dispose(): void {
    this.disposed = true
    this.clearListeners()
  }
}
