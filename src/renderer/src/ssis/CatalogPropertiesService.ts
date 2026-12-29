import type { ActionStep } from '../../../shared/actions/schema.ts'
import type { ErrorDetails, VariaApi } from '../../../shared/contracts'
import { displayText, type ObjectRef } from '../../../shared/explorer/refs.ts'
import type { ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { catalogDatabase, catalogPropertySections, ssisLimits } from '../../../shared/ssis/catalog.ts'
import {
  catalogChangeSummary, catalogDraftProblems, catalogPropertiesScript, catalogPropertiesTabName, catalogPropertiesText, catalogPropertyChanges, catalogReadOnlyReason, chooseLoggingLevel,
  initialCatalogDraft, rebaseCatalogDraft, type CatalogDraft, type CatalogPropertyChange
} from '../../../shared/ssis/catalog-properties.ts'
import type { SsisCatalogModel } from '../../../shared/ssis/schema.ts'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { initialFrameState, type FrameState } from '../kit/document-frame'
import type { ExplorerMenuNode } from '../menus/targets'
import { deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

/** A read's or Apply's failure, as a value: the backend's SSIS error, or main's (BACKEND_LOST, CANCELLED, …). */
export interface CatalogPropertiesError { readonly code: string; readonly message: string; readonly retryable: boolean; readonly details?: ErrorDetails }
export type CatalogPropertiesPhase = 'loading' | 'loadFailed' | 'ready' | 'applying'

/**
 * One Catalog Properties document. `model` and `revision` are the last good read (kept while Refresh reads, and after a failure);
 * `draft` is what the fields show; `steps` are the last Apply's, shown with `notice` or `error`. `stale`: the catalog may no longer be
 * what `model` says (a CONFLICT, or an Apply whose outcome the document could not read back), so Apply waits for a Refresh, which
 * runs over changes and lays them on the fresh read (an edit the catalog already took is then no change).
 */
export interface CatalogPropertiesState {
  readonly id: string
  readonly target: ObjectRef
  readonly connectionId: string
  readonly server: string
  readonly serverLabel: string
  readonly phase: CatalogPropertiesPhase
  readonly model?: SsisCatalogModel
  readonly revision?: string
  readonly draft?: CatalogDraft
  readonly error?: CatalogPropertiesError
  readonly notice?: string
  readonly steps?: readonly ActionStep[]
  readonly disconnected: boolean
  readonly stale?: boolean
  /** Moves with each edit, so the close prompt can tell a document changed since it last asked. */
  readonly edits: number
  readonly frame: FrameState
  readonly scriptNotice?: string
  readonly creatingFolder?: boolean
  readonly creatingFolderBusy?: boolean
}
export interface CatalogPropertiesSnapshot { readonly documents: Readonly<Record<string, CatalogPropertiesState>> }

export interface CatalogPropertiesServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'describeSsis' | 'executeSsis' | 'cancelSsis'> & DeliverScriptDeps['api']
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'setDirty' | 'activate' | 'getSnapshot' | 'subscribe' | 'update'> & DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files']
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly focus?: (id: string) => void
  readonly focusEditor?: () => void
  readonly notify?: (toast: ToastInput) => void
  readonly refreshExplorer?: (connectionId: string) => void
  readonly newId?: () => string
}

const retryableCodes: ReadonlySet<ErrorCode> = new Set(['BACKEND_LOST', 'BACKEND_UNAVAILABLE', 'BACKEND_CRASH', 'CONNECTION_LOST', 'SESSION_LOST', 'TIMEOUT', 'BUSY', 'TOO_MANY_REQUESTS', 'DUPLICATE_REQUEST'])
export const catalogPropertiesMessages = {
  applying: 'The changes are being applied. Stop them, or wait for them to finish.',
  fixFirst: 'Fix the values marked in red before applying.',
  disconnected: 'The server is not connected. Connect to it again to apply the changes.',
  connectionLost: 'The connection was lost while the changes were applied, so what the catalog holds is unknown. Connect again and Refresh; your changes are kept.',
  readLost: 'The connection was lost while the catalog was read.',
  noProperties: 'The SSIS Catalog sent no properties.'
} as const

/**
 * Catalog Properties (SSISDB › Properties): one document per connection, read with ssis.describe's catalog view, edited in a draft,
 * and applied with ssis.execute's configureCatalog (one catalog.configure_catalog per changed property) carrying the describe's
 * revision, so properties another session changed since are not overwritten (CONFLICT). After Apply it reads the catalog again.
 * File › Save (Ctrl+S) applies too. Failures are values in the snapshot; nothing throws into React.
 */
export class CatalogPropertiesService extends SnapshotStore<CatalogPropertiesSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'ssisCatalogProperties' as const
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly unsubscribe: (() => void)[]
  private readonly requests = new Map<string, string>()
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: CatalogPropertiesServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    const guard = (action: () => void) => () => { try { action() } catch (failure) { onUnexpectedError(failure) } }
    this.unsubscribe = [options.connections.subscribe(guard(() => this.connectionsChanged())), options.documents.subscribe(guard(() => this.documentsChanged()))]
  }

  get(id: string | undefined): CatalogPropertiesState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }

  /** Properties on the SSISDB node: its tab opens at once, reading; one already open on the connection is shown (and read again
   *  when it has no changes). */
  open(node: ExplorerMenuNode): string {
    if (this.disposed) throw new Error('Catalog Properties is not available.')
    const target = node.ref.type === 'object' ? node.ref.object : undefined
    if (node.kind !== 'ssisCatalog' || target?.kind !== 'ssisCatalog' || !target.name) throw new Error('Select SSISDB under Integration Services Catalogs in Object Explorer.')
    const connection = this.live(node.connectionId)
    if (!connection) throw new Error('Connect to the server first.')
    const existing = Object.values(this.getSnapshot().documents).find(state => state.connectionId === node.connectionId)
    if (existing) {
      this.options.documents.activate(existing.id)
      if (!this.changed(existing.id)) this.refresh(existing.id)
      return existing.id
    }
    const serverLabel = connection.displayName || connection.server
    const document = this.options.documents.openCustom(this.kind, catalogPropertiesTabName(displayText(serverLabel)), connection.id, catalogDatabase)
    this.targetBindings.bind(document.id, connection.id)
    this.put({
      id: document.id, target, connectionId: connection.id, server: connection.server, serverLabel, phase: 'loading',
      disconnected: false, edits: 0, frame: initialFrameState(catalogPropertySections)
    })
    void this.describe(document.id)
    return document.id
  }

  /** Opens Catalog Properties on the SSISDB node with its New Folder panel active (supports creating the first folder in an empty catalog). */
  openNewFolder(node: ExplorerMenuNode): string {
    const id = this.open(node)
    this.setCreatingFolder(id, true)
    return id
  }

  setCreatingFolder(id: string, open: boolean): void {
    const state = this.get(id)
    if (!state) return
    const frame = open && state.frame.section !== 'general' ? { ...state.frame, section: 'general' } : state.frame
    this.patch(id, { creatingFolder: open || undefined, frame })
  }

  async createFolder(id: string, folderName: string): Promise<boolean> {
    const state = this.get(id)
    const trimmed = folderName.trim()
    if (!state || !trimmed || state.creatingFolderBusy || state.disconnected || !this.live(state.connectionId) || this.readOnly(id)) return false
    const requestId = this.newId()
    const key = `folder:${id}`
    this.requests.set(key, requestId)
    this.patch(id, { creatingFolderBusy: true })
    let result: Awaited<ReturnType<VariaApi['executeSsis']>>
    try {
      result = await this.options.api.executeSsis({ connectionId: state.connectionId, requestId, action: { verb: 'createFolder', folder: trimmed } })
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' }
    }
    if (this.disposed || this.requests.get(key) !== requestId) return false
    this.requests.delete(key)
    if (!this.get(id)) return false
    const failed = result.ok ? result.value.error : { code: result.code ?? 'BACKEND_ERROR', message: result.error }
    if (failed) {
      this.patch(id, { creatingFolderBusy: undefined })
      this.options.notify?.({ severity: 'error', key: 'ssis.catalog.action', message: failed.message })
      return false
    }
    this.patch(id, { creatingFolderBusy: undefined, creatingFolder: undefined })
    this.options.notify?.({ severity: 'success', key: 'ssis.catalog.action', message: `Create folder ${trimmed}: done.` })
    try { this.options.refreshExplorer?.(state.connectionId) } catch (failure) { onUnexpectedError(failure) }
    if (this.canRefresh(id)) this.refresh(id)
    return true
  }

  /** Why the document cannot change the properties (shown in its banner), if it cannot. */
  readOnly(id: string): string | undefined {
    const state = this.get(id)
    return state?.model ? catalogReadOnlyReason(state.model, state.serverLabel) : undefined
  }
  changes(id: string): readonly CatalogPropertyChange[] {
    const state = this.get(id)
    return state?.model && state.draft ? catalogPropertyChanges(state.model, state.draft) : []
  }
  problems(id: string): Readonly<Record<string, string>> {
    const state = this.get(id)
    return state?.model && state.draft ? catalogDraftProblems(state.draft, initialCatalogDraft(state.model)) : {}
  }
  changed(id: string): boolean { return this.changes(id).length > 0 || Object.keys(this.problems(id)).length > 0 }
  /** Whether the fields take edits: read, not applying, connected, and the login may change the properties. */
  canEdit(id: string): boolean {
    const state = this.get(id)
    return !!state?.model && state.phase === 'ready' && !state.disconnected && !this.readOnly(id)
  }
  canApply(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && this.canEdit(state.id) && !!state.revision && !state.stale && this.changes(state.id).length > 0 && Object.keys(this.problems(state.id)).length === 0
  }
  // Not while a read runs: a read over a stale draft lays the edits back on what it reads.
  canDiscard(id: string | undefined): boolean { const state = this.get(id); return !!state && state.phase === 'ready' && this.changed(state.id) }
  canRefresh(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && state.phase !== 'loading' && state.phase !== 'applying' && (!this.changed(state.id) || !!state.stale) && !this.disposed && !!this.live(state.connectionId)
      && this.targetBindings.matchesConnection(state.id, state.connectionId) && this.options.documents.get(state.id)?.connectionId === state.connectionId
  }

  /** One field's new value (an integer as typed; Apply sends its canonical spelling). */
  setValue(id: string, name: string, value: string): void { this.edit(id, draft => ({ ...draft, [name]: value })) }
  /** The logging level list: a level, or a customized level (`custom:<name>`). */
  setLoggingLevel(id: string, choice: string): void { this.edit(id, draft => chooseLoggingLevel(draft, choice)) }
  private edit(id: string, change: (draft: CatalogDraft) => CatalogDraft): void {
    const state = this.get(id)
    if (!state?.draft || !this.canEdit(id)) return
    // An Apply's error and steps stay while the user edits, as Database Properties' do: they say what the catalog holds.
    this.patch(id, { draft: change(state.draft), edits: state.edits + 1, notice: undefined })
    this.options.documents.setDirty(id, this.changed(id))
  }
  discard(id: string): void {
    const state = this.get(id)
    if (!state?.model || !this.canDiscard(id)) return
    this.patch(id, { draft: initialCatalogDraft(state.model), edits: state.edits + 1, notice: undefined, steps: undefined, error: undefined })
    this.options.documents.setDirty(id, false)
  }
  /** Reads the catalog again; over a stale read it keeps the edits not known to be applied. */
  refresh(id: string): void {
    const state = this.get(id)
    if (!state || !this.canRefresh(id)) return
    void this.describe(id, state.stale ? { rebase: this.changes(id) } : {})
  }
  /** Stop: cancels the running Apply in SQL Server; the steps that completed stay applied, and the answer says which. */
  stop(id: string): void {
    const requestId = this.requests.get(id)
    if (requestId && this.get(id)?.phase === 'applying') this.cancel([requestId])
  }
  canStop(id: string | undefined): boolean { return this.get(id)?.phase === 'applying' }
  setFrame(id: string, frame: FrameState): void { if (this.get(id)?.frame !== frame) this.patch(id, { frame }) }

  /** Apply: the changed properties in one ssis.execute, then a fresh read. A refusal keeps the draft; a fresh read keeps the edits
   *  that did not go through. When the outcome cannot be read back, the document is stale until a Refresh. */
  async apply(id: string): Promise<boolean> {
    const state = this.get(id)
    if (!state?.model || state.phase !== 'ready') return false
    // As Database Properties: nothing to apply is saved; otherwise the reason it cannot apply is shown (Save and Ctrl+S reach here).
    if (!this.changed(id)) return true
    const refuse = (error: CatalogPropertiesError) => { this.patch(id, { error, notice: undefined }); this.options.documents.activate(id); return false }
    if (state.disconnected || !this.live(state.connectionId)) return refuse({ code: 'CONNECTION_LOST', message: catalogPropertiesMessages.disconnected, retryable: false })
    if (state.stale) return refuse({ code: 'CONFLICT', message: catalogPropertiesText.stale, retryable: false })
    if (Object.keys(this.problems(id)).length) return refuse({ code: 'INVALID_PARAMS', message: catalogPropertiesMessages.fixFirst, retryable: false })
    if (!this.canApply(id)) return false
    const changes = this.changes(id), requestId = this.newId()
    this.requests.set(id, requestId)
    this.patch(id, { phase: 'applying', error: undefined, notice: undefined, steps: undefined })
    let result: Awaited<ReturnType<VariaApi['executeSsis']>>
    try { result = await this.options.api.executeSsis({ connectionId: state.connectionId, requestId, action: { verb: 'configureCatalog', properties: changes }, revision: state.revision }) }
    catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    if (this.disposed || this.requests.get(id) !== requestId) return false
    this.requests.delete(id)
    // The backend's steps follow the request's order: each says which property and value it set.
    const steps = (result.ok ? result.value.steps : []).map((step, index) => changes[index] ? { ...step, title: catalogChangeSummary(changes[index]) } : step)
    const error = result.ok ? result.value.error : this.mainError(result)
    const done = steps.filter(step => step.status === 'done').length
    // Main's failure (the backend went, the request was lost) leaves the outcome unknown, and CONFLICT says the read is old: either way
    // the draft stays, and Refresh lays it on what the catalog holds now.
    if (!result.ok || error?.code === 'CONFLICT') {
      this.patch(id, { phase: 'ready', steps, error, stale: true })
      return false
    }
    this.patch(id, { phase: 'ready', steps, ...error ? { error } : {} })
    if (done === 0) return !error
    // The edits that did not go through stay edits over the fresh read.
    await this.describe(id, { rebase: changes.filter((_, index) => steps[index]?.status !== 'done'), afterApply: true })
    return !error
  }

  async deliver(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id)
    if (!state) return
    const text = catalogPropertiesScript(this.changes(id))
    if (!text) return
    try {
      const notice = await deliverScript({ destination, text, database: catalogDatabase, connectionId: state.connectionId, fileName: 'Catalog Properties.sql' }, { ...this.options, focusEditor: this.options.focusEditor })
      this.patch(id, { scriptNotice: notice })
    } catch (failure) { this.patch(id, { scriptNotice: failure instanceof Error ? failure.message : 'The script could not be delivered.' }) }
  }

  /** Reads the catalog. `rebase`: edits to keep over the fresh read. `afterApply`: the read after an Apply, which keeps its error and
   *  steps, says it applied when it has no error, and, when it fails, leaves the document stale. */
  private async describe(id: string, { rebase, afterApply = false }: { readonly rebase?: readonly CatalogPropertyChange[]; readonly afterApply?: boolean } = {}): Promise<void> {
    const state = this.get(id)
    if (!state) return
    const requestId = this.newId()
    this.requests.set(id, requestId)
    this.patch(id, { phase: 'loading', ...afterApply ? {} : { error: undefined, notice: undefined, steps: undefined } })
    let result: Awaited<ReturnType<VariaApi['describeSsis']>>
    try { result = await this.options.api.describeSsis({ connectionId: state.connectionId, requestId, view: 'catalog', target: state.target }) }
    catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    if (this.disposed || this.requests.get(id) !== requestId) return
    this.requests.delete(id)
    const current = this.get(id)
    if (!current) return
    const model = result.ok ? result.value.model : undefined
    if (model?.view === 'catalog') {
      const draft = rebase?.length ? rebaseCatalogDraft(model, rebase) : initialCatalogDraft(model)
      this.patch(id, {
        phase: 'ready', model, revision: result.ok ? result.value.revision : undefined, draft, stale: undefined,
        ...afterApply ? current.error ? {} : { notice: catalogPropertiesText.applied } : { error: undefined }
      })
      this.options.documents.setDirty(id, this.changed(id))
      return
    }
    const error: CatalogPropertiesError = result.ok ? result.value.error ?? { code: 'BACKEND_ERROR', message: catalogPropertiesMessages.noProperties, retryable: true } : this.mainError(result)
    // After an Apply the catalog has changed but could not be read: what the fields show is not the catalog until a Refresh.
    this.patch(id, { phase: current.model ? 'ready' : 'loadFailed', ...afterApply ? { stale: true, ...current.error ? {} : { error } } : { error } })
  }
  private mainError(result: { readonly error: string; readonly code?: ErrorCode; readonly details?: ErrorDetails }): CatalogPropertiesError {
    return { code: result.code ?? 'BACKEND_ERROR', message: result.error, retryable: result.code !== undefined && retryableCodes.has(result.code), ...result.details ? { details: result.details } : {} }
  }

  // --- CustomDocumentProvider -------------------------------------------------------------------------------------------
  /** File › Save and the close prompt's Save: the document comes forward first, so its progress and Stop show while it applies. */
  save(id: string): Promise<boolean> {
    if (this.canApply(id)) this.options.documents.activate(id)
    return this.apply(id)
  }
  canClose(id: string): string | undefined { return this.get(id)?.phase === 'applying' ? catalogPropertiesMessages.applying : undefined }
  revision(id: string): number { return this.get(id)?.edits ?? 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  closed(id: string): void {
    const toCancel: string[] = []
    const requestId = this.requests.get(id)
    if (requestId) { this.requests.delete(id); toCancel.push(requestId) }
    const folderId = this.requests.get(`folder:${id}`)
    if (folderId) { this.requests.delete(`folder:${id}`); toCancel.push(folderId) }
    if (toCancel.length) this.cancel(toCancel)
    this.targetBindings.forget(id)
    const { [id]: _closed, ...rest } = this.getSnapshot().documents
    this.publish({ documents: rest })
  }

  private syncLabel(state: CatalogPropertiesState, connection: LiveConnection | undefined): void {
    if (!connection) return
    const nextLabel = connection.displayName || connection.server
    if (nextLabel === state.serverLabel) return
    this.patch(state.id, { server: connection.server, serverLabel: nextLabel })
    this.options.documents.update(state.id, { name: catalogPropertiesTabName(displayText(nextLabel)) })
  }

  /** A disconnect keeps the model and draft; once its own connection is back, a document without changes reads again. */
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connection = this.live(state.connectionId)
      const disconnected = !connection || !this.targetBindings.matchesConnection(state.id, state.connectionId) || this.options.documents.get(state.id)?.connectionId !== state.connectionId
      if (!disconnected) this.syncLabel(state, connection)
      if (state.disconnected === disconnected) continue
      this.patch(state.id, { disconnected })
      // As Database Properties: a request in flight is cancelled; a lost Apply's outcome is unknown, and a lost read leaves the last one.
      if (disconnected) this.cancelInFlightOnDisconnect(state)
      if (!disconnected && !this.changed(state.id)) this.refresh(state.id)
    }
  }

  /** Reconnect moves the tab to the new connection (TargetService.retarget): rebind state to the new connection and refresh clean drafts. */
  private documentsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      if (connectionId === undefined || !this.targetBindings.matchesConnection(state.id, connectionId)) {
        if (!state.disconnected) {
          this.patch(state.id, { disconnected: true })
          this.cancelInFlightOnDisconnect(state)
        }
        continue
      }
      if (connectionId === state.connectionId) {
        const connection = this.live(connectionId)
        const live = !!connection
        if (live) this.syncLabel(state, connection)
        if (state.disconnected && live) {
          this.patch(state.id, { disconnected: false })
          if (!this.changed(state.id)) this.refresh(state.id)
        } else if (!state.disconnected && !live) {
          this.patch(state.id, { disconnected: true })
          this.cancelInFlightOnDisconnect(state)
        }
        continue
      }
      // Document was retargeted to a replacement live connection on the same target.
      const toCancel: string[] = []
      const requestId = this.requests.get(state.id)
      if (requestId) { this.requests.delete(state.id); toCancel.push(requestId) }
      const folderKey = `folder:${state.id}`
      const folderId = this.requests.get(folderKey)
      if (folderId) { this.requests.delete(folderKey); toCancel.push(folderId) }
      if (toCancel.length) this.cancel(toCancel)
      const connection = this.live(connectionId)
      const phaseReset = state.phase === 'applying'
        ? { phase: 'ready' as const, stale: true }
        : state.phase === 'loading'
          ? { phase: (state.model ? 'ready' : 'loadFailed') as CatalogPropertiesPhase }
          : {}
      const nextLabel = connection ? (connection.displayName || connection.server) : undefined
      this.patch(state.id, {
        connectionId,
        disconnected: !connection,
        ...(connection ? { server: connection.server, serverLabel: nextLabel! } : {}),
        ...(folderId ? { creatingFolderBusy: undefined } : {}),
        ...phaseReset
      })
      if (nextLabel && nextLabel !== state.serverLabel) {
        this.options.documents.update(state.id, { name: catalogPropertiesTabName(displayText(nextLabel)) })
      }
      if (connection && !this.changed(state.id)) this.refresh(state.id)
    }
  }

  private cancelInFlightOnDisconnect(state: CatalogPropertiesState): void {
    const toCancel: string[] = []
    const requestId = this.requests.get(state.id)
    if (requestId) { this.requests.delete(state.id); toCancel.push(requestId) }
    const folderKey = `folder:${state.id}`
    const folderId = this.requests.get(folderKey)
    if (folderId) { this.requests.delete(folderKey); toCancel.push(folderId) }
    if (toCancel.length === 0) return
    this.cancel(toCancel)
    const folderPatch = folderId ? { creatingFolderBusy: undefined } : {}
    if (requestId && state.phase === 'applying') this.patch(state.id, { phase: 'ready', stale: true, error: { code: 'CONNECTION_LOST', message: catalogPropertiesMessages.connectionLost, retryable: false }, ...folderPatch })
    else if (requestId && state.phase === 'loading') this.patch(state.id, { phase: state.model ? 'ready' : 'loadFailed', ...state.model ? { stale: true } : {}, error: { code: 'CONNECTION_LOST', message: catalogPropertiesMessages.readLost, retryable: true }, ...folderPatch })
    else if (folderId) this.patch(state.id, folderPatch)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    this.cancel([...this.requests.values()])
    this.requests.clear()
    this.registration.dispose()
    this.unsubscribe.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
  }

  private live(connectionId: string): LiveConnection | undefined {
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private patch(id: string, patch: Partial<CatalogPropertiesState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as CatalogPropertiesState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: CatalogPropertiesState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
