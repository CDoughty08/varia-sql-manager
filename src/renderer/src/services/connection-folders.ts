import type { ApiResult, VariaApi } from '../../../shared/contracts'
import {
  assignConnectionToFolder, connectionFolderLimits, createConnectionFolder, deleteConnectionFolder, emptyConnectionFoldersState,
  folderIdOfConnection, folderOfConnection, pruneConnectionFolderAssignments, renameConnectionFolder, reorderConnectionFolder,
  removedConnectionFolder, reorderConnectionInFolder, restoreConnectionFolder, setConnectionFolderCollapsed, type ConnectionFolder,
  type ConnectionFoldersState, type FolderMutationResult, type RemovedConnectionFolder
} from '../../../shared/connection-folders'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface ConnectionFoldersServiceOptions {
  readonly api?: Partial<Pick<VariaApi, 'loadConnectionFolders' | 'saveConnectionFolders'>>
  readonly onWarning?: (message: string) => void
}

/**
 * Renderer store for user-named Connection Folders shared by Connect Dialog and Object Explorer.
 * Updates optimistically, queues pre-load mutations to replay onto loaded state (zero startup data loss),
 * and serializes persistence through `window.varia.saveConnectionFolders`.
 */
export class ConnectionFoldersService extends SnapshotStore<ConnectionFoldersState> implements Disposable {
  private readonly api: ConnectionFoldersServiceOptions['api']
  private readonly onWarning?: (message: string) => void
  private saveQueue: Promise<void> = Promise.resolve()
  private pendingMutations: Array<(state: ConnectionFoldersState) => ConnectionFoldersState> = []
  private mutationSeq = 0
  private loaded: boolean
  private disposed = false

  constructor(options: ConnectionFoldersServiceOptions = {}) {
    super(emptyConnectionFoldersState())
    this.api = options.api
    this.onWarning = options.onWarning
    this.loaded = !options.api?.loadConnectionFolders
  }

  get isLoaded(): boolean { return this.loaded }

  async load(): Promise<void> {
    if (this.disposed || !this.api?.loadConnectionFolders) { this.loaded = true; return }
    let result: ApiResult<{ readonly state: ConnectionFoldersState; readonly warning?: string }> | undefined
    try { result = await this.api.loadConnectionFolders() } catch { result = undefined }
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

  folderIdOf(memberKey: string | undefined): string | undefined {
    return folderIdOfConnection(this.getSnapshot(), memberKey)
  }

  folderOf(memberKey: string | undefined): ConnectionFolder | undefined {
    return folderOfConnection(this.getSnapshot(), memberKey)
  }

  createFolder(name: string, id?: string): FolderMutationResult<{ readonly folder: ConnectionFolder }> {
    const result = createConnectionFolder(this.getSnapshot(), name, id)
    if (result.ok) {
      const createdId = result.folder.id
      this.commit(result.state, base => {
        const replayed = createConnectionFolder(base, name, createdId)
        return replayed.ok ? replayed.state : base
      })
    }
    return result
  }

  renameFolder(folderId: string, name: string): FolderMutationResult<{ readonly folder: ConnectionFolder }> {
    const result = renameConnectionFolder(this.getSnapshot(), folderId, name)
    if (result.ok) {
      this.commit(result.state, base => {
        const replayed = renameConnectionFolder(base, folderId, name)
        return replayed.ok ? replayed.state : base
      })
    }
    return result
  }

  /** What was deleted, for `restoreFolder`; undefined when there was no such folder. */
  deleteFolder(folderId: string): RemovedConnectionFolder | undefined {
    const removed = removedConnectionFolder(this.getSnapshot(), folderId)
    if (removed) this.commit(deleteConnectionFolder(this.getSnapshot(), folderId).state, base => deleteConnectionFolder(base, folderId).state)
    return removed
  }

  restoreFolder(removed: RemovedConnectionFolder): FolderMutationResult {
    const result = restoreConnectionFolder(this.getSnapshot(), removed)
    if (result.ok) {
      this.commit(result.state, base => {
        const replayed = restoreConnectionFolder(base, removed)
        return replayed.ok ? replayed.state : base
      })
    }
    return result
  }

  setCollapsed(folderId: string, collapsed: boolean): void {
    const next = setConnectionFolderCollapsed(this.getSnapshot(), folderId, collapsed)
    if (next !== this.getSnapshot()) this.commit(next, base => setConnectionFolderCollapsed(base, folderId, collapsed))
  }

  reorderFolder(folderId: string, toIndex: number): boolean {
    const result = reorderConnectionFolder(this.getSnapshot(), folderId, toIndex)
    if (result.moved) this.commit(result.state, base => reorderConnectionFolder(base, folderId, toIndex).state)
    return result.moved
  }

  assignConnectionOutcome(
    memberKey: string,
    folderId: string | undefined,
    atIndex?: number,
    options?: { readonly silent?: boolean; readonly visibleKeys?: readonly string[] }
  ): { readonly changed: boolean; readonly warning?: string } {
    const result = assignConnectionToFolder(this.getSnapshot(), memberKey, folderId, atIndex, options?.visibleKeys)
    if (result.changed) {
      this.commit(result.state, base => assignConnectionToFolder(base, memberKey, folderId, atIndex, options?.visibleKeys).state)
      return { changed: true }
    }
    const warning = result.limitReached === 'maxItemsPerFolder'
      ? `At most ${connectionFolderLimits.maxItemsPerFolder} connections can be placed in a single folder.`
      : result.limitReached === 'maxAssignments'
        ? `At most ${connectionFolderLimits.maxAssignments} connection folder assignments are supported.`
        : undefined
    if (warning && !options?.silent) this.onWarning?.(warning)
    return warning ? { changed: false, warning } : { changed: false }
  }

  assignConnection(memberKey: string, folderId: string | undefined, atIndex?: number, visibleKeys?: readonly string[]): boolean {
    return this.assignConnectionOutcome(memberKey, folderId, atIndex, visibleKeys ? { visibleKeys } : undefined).changed
  }

  reorderConnection(folderId: string, memberKey: string, toIndex: number, currentKeys?: readonly string[]): boolean {
    const result = reorderConnectionInFolder(this.getSnapshot(), folderId, memberKey, toIndex, currentKeys)
    if (result.moved) this.commit(result.state, base => reorderConnectionInFolder(base, folderId, memberKey, toIndex, currentKeys).state)
    return result.moved
  }

  pruneAssignments(validKeys: ReadonlySet<string>): number {
    const result = pruneConnectionFolderAssignments(this.getSnapshot(), validKeys)
    if (result.removed > 0) this.commit(result.state, base => pruneConnectionFolderAssignments(base, validKeys).state)
    return result.removed
  }

  private commit(next: ConnectionFoldersState, replay: (state: ConnectionFoldersState) => ConnectionFoldersState): void {
    if (this.disposed) return
    this.publish(next)
    if (!this.loaded) {
      this.pendingMutations.push(replay)
      return
    }
    this.enqueueSave()
  }

  private enqueueSave(): void {
    if (this.disposed || !this.api?.saveConnectionFolders) return
    const seq = ++this.mutationSeq
    const save = this.api.saveConnectionFolders
    const run = this.saveQueue.then(async () => {
      if (this.disposed || seq !== this.mutationSeq) return
      try {
        const saved = await save(this.getSnapshot())
        if (!this.disposed && !saved.ok) this.onWarning?.(saved.error)
      } catch {
        if (!this.disposed) this.onWarning?.('Connection folders could not be saved.')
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
