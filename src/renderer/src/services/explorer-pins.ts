import type { ApiResult, VariaApi } from '../../../shared/contracts'
import {
  clearServerPins, emptyExplorerPinsState, isObjectPinned, isPinnedFolderCollapsed, pinObject, pinsForServer,
  pruneDeletedObjectPins, pruneServerPins, renamePinnedObjects, reorderPinnedObject, setPinnedFolderCollapsed,
  setPinnedFoldersCollapsed, unpinObject,
  type ExplorerPinsState, type PinLimitReason, type PinnedExplorerObject, type PinObjectInput
} from '../../../shared/explorer/pins'
import type { ObjectRef } from '../../../shared/explorer/refs'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface ExplorerPinsServiceOptions {
  readonly api?: Partial<Pick<VariaApi, 'loadExplorerPins' | 'saveExplorerPins'>>
  readonly now?: () => Date
  readonly onWarning?: (message: string) => void
}

/**
 * Renderer store for per-server pinned objects in Object Explorer.
 * Optimistically updates UI immediately, queues pre-load mutations to replay onto loaded state (zero startup data loss),
 * and serializes persistence through `window.varia.saveExplorerPins`.
 */
export class ExplorerPinsService extends SnapshotStore<ExplorerPinsState> implements Disposable {
  private readonly api: ExplorerPinsServiceOptions['api']
  private readonly now: () => Date
  private readonly onWarning?: (message: string) => void
  private saveQueue: Promise<void> = Promise.resolve()
  private pendingMutations: Array<(state: ExplorerPinsState) => ExplorerPinsState> = []
  private mutationSeq = 0
  private loaded: boolean
  private disposed = false

  constructor(options: ExplorerPinsServiceOptions = {}) {
    super(emptyExplorerPinsState())
    this.api = options.api
    this.now = options.now ?? (() => new Date())
    this.onWarning = options.onWarning
    this.loaded = !options.api?.loadExplorerPins
  }

  get isLoaded(): boolean { return this.loaded }

  async load(): Promise<void> {
    if (this.disposed || !this.api?.loadExplorerPins) { this.loaded = true; return }
    let result: ApiResult<{ readonly state: ExplorerPinsState; readonly warning?: string }> | undefined
    try { result = await this.api.loadExplorerPins() } catch { result = undefined }
    if (this.disposed) return
    this.loaded = true
    if (!result) { this.pendingMutations = []; return }
    if (!result.ok) { this.pendingMutations = []; this.onWarning?.(result.error); return }
    if (result.value.warning) this.onWarning?.(result.value.warning)
    const pending = this.pendingMutations
    this.pendingMutations = []
    let merged = result.value.state
    for (const replay of pending) merged = replay(merged)
    this.publish(merged)
    if (pending.length > 0 && merged !== result.value.state) {
      this.enqueueSave()
    }
  }

  pinsFor(serverKey: string | undefined): readonly PinnedExplorerObject[] {
    return pinsForServer(this.getSnapshot(), serverKey)
  }

  isPinned(serverKey: string | undefined, refOrKey: ObjectRef | string): boolean {
    return isObjectPinned(this.getSnapshot(), serverKey, refOrKey)
  }

  isCollapsed(serverKey: string | undefined): boolean {
    return isPinnedFolderCollapsed(this.getSnapshot(), serverKey)
  }

  pin(serverKey: string, input: PinObjectInput): { readonly added: boolean; readonly limitReached?: boolean; readonly limitReason?: PinLimitReason } {
    const stamped = this.now()
    const fixedNow = () => stamped
    const result = pinObject(this.getSnapshot(), serverKey, input, fixedNow)
    if (result.added) this.commit(result.state, base => pinObject(base, serverKey, input, fixedNow).state)
    return {
      added: result.added,
      ...(result.limitReached ? { limitReached: true } : {}),
      ...(result.limitReason ? { limitReason: result.limitReason } : {})
    }
  }

  unpin(serverKey: string, pinKey: string): boolean {
    const result = unpinObject(this.getSnapshot(), serverKey, pinKey)
    if (result.removed) this.commit(result.state, base => unpinObject(base, serverKey, pinKey).state)
    return result.removed
  }

  reorder(serverKey: string, pinKey: string, toIndex: number): boolean {
    const result = reorderPinnedObject(this.getSnapshot(), serverKey, pinKey, toIndex)
    if (result.moved) this.commit(result.state, base => reorderPinnedObject(base, serverKey, pinKey, toIndex).state)
    return result.moved
  }

  clearServer(serverKey: string): number {
    const result = clearServerPins(this.getSnapshot(), serverKey)
    if (result.cleared > 0) this.commit(result.state, base => clearServerPins(base, serverKey).state)
    return result.cleared
  }

  setCollapsed(serverKey: string, collapsed: boolean): void {
    const next = setPinnedFolderCollapsed(this.getSnapshot(), serverKey, collapsed)
    if (next !== this.getSnapshot()) this.commit(next, base => setPinnedFolderCollapsed(base, serverKey, collapsed))
  }

  setCollapsedMany(serverKeys: readonly string[], collapsed: boolean): void {
    if (!serverKeys.length) return
    const next = setPinnedFoldersCollapsed(this.getSnapshot(), serverKeys, collapsed)
    if (next !== this.getSnapshot()) this.commit(next, base => setPinnedFoldersCollapsed(base, serverKeys, collapsed))
  }

  prune(serverKey: string, keep: (pin: PinnedExplorerObject) => boolean): number {
    const result = pruneServerPins(this.getSnapshot(), serverKey, keep)
    if (result.removed > 0) this.commit(result.state, base => pruneServerPins(base, serverKey, keep).state)
    return result.removed
  }

  pruneDeletedObject(serverKey: string, target: ObjectRef): number {
    const result = pruneDeletedObjectPins(this.getSnapshot(), serverKey, target)
    if (result.removed > 0) this.commit(result.state, base => pruneDeletedObjectPins(base, serverKey, target).state)
    return result.removed
  }

  renameObject(serverKey: string, oldRef: ObjectRef, newName: string): number {
    const result = renamePinnedObjects(this.getSnapshot(), serverKey, oldRef, newName)
    if (result.updated > 0) this.commit(result.state, base => renamePinnedObjects(base, serverKey, oldRef, newName).state)
    return result.updated
  }

  private commit(next: ExplorerPinsState, replay: (state: ExplorerPinsState) => ExplorerPinsState): void {
    if (this.disposed) return
    this.publish(next)
    if (!this.loaded) {
      this.pendingMutations.push(replay)
      return
    }
    this.enqueueSave()
  }

  private enqueueSave(): void {
    if (this.disposed || !this.api?.saveExplorerPins) return
    const seq = ++this.mutationSeq
    const save = this.api.saveExplorerPins
    const run = this.saveQueue.then(async () => {
      if (this.disposed || seq !== this.mutationSeq) return
      try {
        const saved = await save(this.getSnapshot())
        if (!this.disposed && !saved.ok) this.onWarning?.(saved.error)
      } catch {
        if (!this.disposed) this.onWarning?.('Object Explorer pinned objects could not be saved.')
      }
    })
    this.saveQueue = run.then(() => {}, () => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingMutations = []
    this.clearListeners()
  }
}
