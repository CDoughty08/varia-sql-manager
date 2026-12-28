import type { ApiResult, VariaApi } from '../../../shared/contracts'
import {
  assignConnectionToFolder, connectionFolderLimits, connectionFolderMemberKey, createConnectionFolder, deleteConnectionFolder, emptyConnectionFoldersState,
  folderIdOfConnection, folderOfConnection, pruneConnectionFolderAssignments, renameConnectionFolder, reorderConnectionFolder,
  removedConnectionFolder, reorderConnectionInFolder, restoreConnectionFolder, setConnectionFolderCollapsed, type ConnectionFolder,
  type ConnectionFolderMemberKeyOptions, type ConnectionFoldersState, type FolderMutationResult, type RemovedConnectionFolder
} from '../../../shared/connection-folders'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface ConnectionFoldersServiceOptions {
  readonly api?: Partial<Pick<VariaApi, 'loadConnectionFolders' | 'saveConnectionFolders' | 'loadConnectionLibrary'>>
  readonly onWarning?: (message: string) => void
}

/** The saved connections of a library view; one without BigQuery's part changes nothing of what is known of it. */
export interface SavedConnectionsView {
  readonly library: { readonly profiles: readonly SavedMember[] }
  readonly bigQuery?: { readonly profiles: readonly SavedMember[] }
  readonly bigQueryUnreadable?: true
}
interface SavedMember { readonly options: ConnectionFolderMemberKeyOptions }
const memberKeys = (profiles: readonly SavedMember[]): ReadonlySet<string> => new Set(profiles.map(profile => connectionFolderMemberKey({ options: profile.options })))
const sameKeys = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined) => a === b || !!a && !!b && a.size === b.size && [...a].every(key => b.has(key))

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
  /** The member keys of each engine's saved connections, once its library was read. */
  private savedSql?: ReadonlySet<string>
  private savedBigQuery?: ReadonlySet<string>
  /** Counts what `setSaved` was told, so a read that was overtaken is dropped. */
  private savedSeq = 0
  /** Assigned keys the library was already read for: one it does not have is not looked for again until it was open. */
  private readonly soughtKeys = new Set<string>()
  /** Keys that came up while the library was being read. */
  private readonly wantedKeys = new Set<string>()
  private seeking = false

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

  /** The folder's members that are saved connections, open or not. An assignment outlives a connection deleted while it was
   *  open, so it counts only while the library has its entry; until the library is read, every assignment does. */
  savedMembers(folderId: string): readonly string[] {
    const { assignments } = this.getSnapshot()
    return Object.keys(assignments).filter(key => assignments[key] === folderId && (!this.savedSql || !this.savedBigQuery || this.isSaved(key)))
  }

  private isSaved(key: string): boolean { return !!this.savedSql?.has(key) || !!this.savedBigQuery?.has(key) }

  /** What a library just read or written holds. */
  setSaved(view: SavedConnectionsView): void {
    if (this.disposed) return
    this.savedSeq++
    const sql = memberKeys(view.library.profiles), bigQuery = view.bigQuery && !view.bigQueryUnreadable ? memberKeys(view.bigQuery.profiles) : this.savedBigQuery
    const changed = !sameKeys(sql, this.savedSql) || !sameKeys(bigQuery, this.savedBigQuery)
    this.savedSql = sql
    this.savedBigQuery = bigQuery
    if (changed) this.publish(this.getSnapshot())
  }

  /** Reads the saved connections when one of these assigned keys, whose connections are not open, is not known to be among
   *  them; one read at a time. Connecting saves an entry, so an `open` one is looked for again once it is closed. */
  async seekSaved(closed: readonly string[], open: Iterable<string>): Promise<void> {
    const load = this.api?.loadConnectionLibrary
    if (this.disposed || !load) return
    for (const key of open) this.soughtKeys.delete(key)
    for (const key of closed) if (!this.soughtKeys.has(key) && !this.isSaved(key)) this.wantedKeys.add(key)
    if (this.seeking) return
    this.seeking = true
    try {
      while (this.wantedKeys.size && !this.disposed) {
        for (const key of this.wantedKeys) this.soughtKeys.add(key)
        this.wantedKeys.clear()
        const seq = this.savedSeq
        const loaded = await load().catch(() => undefined)
        if (this.disposed || !loaded?.ok) continue
        // Main says once that it set an unreadable file aside, so whoever reads first has to pass it on.
        const warning = [loaded.value.warning, loaded.value.passwordWarning].filter(Boolean).join(' ')
        if (warning) this.onWarning?.(warning)
        if (seq === this.savedSeq) this.setSaved(loaded.value)
        for (const key of this.wantedKeys) if (this.isSaved(key)) this.wantedKeys.delete(key)
      }
    } finally { this.seeking = false }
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
