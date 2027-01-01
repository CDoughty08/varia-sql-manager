import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import { actionLimits, dialogSpecs, dialogTitle } from '../../../shared/actions/catalog.ts'
import { noScriptNotice } from '../../../shared/actions/database.ts'
import type { ActionError, ActionExecuteResult, ActionRequest, ActionStep, DatabaseIdentity, DatabasePropertiesModel } from '../../../shared/actions/schema.ts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { FolderId } from '../../../shared/explorer/catalog.ts'
import type { ObjectRef } from '../../../shared/explorer/refs.ts'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { databaseChanged, draftErrors, settledDraft, type DatabaseDraft } from '../dialogs/database-properties'
import { databasePropertiesDefinition, type BuiltRequest } from '../dialogs/definitions'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { PropertiesContextState, PropertiesKeys } from '../core/contextkeys'
import type { Disposable, ExternalStore } from '../core/types'
import { initialFrameState, type FrameState } from '../kit/document-frame'
import type { ScriptContent } from '../kit/ScriptDrawer'
import type { ExplorerMenuNode } from '../menus/targets'
import { deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import { scriptFileName, scriptObjectLabel } from '../scripting/ScriptingService'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

/**
 * loading → ready, or loadFailed; Apply: ready → (confirming →) applying → loading (read again) → ready. A failure, Stop
 * or a lost server leaves it ready with the error; Refresh reads the database again.
 */
export type PropertiesPhase = 'loading' | 'ready' | 'loadFailed' | 'confirming' | 'applying'
export interface PropertiesState {
  /** The document's id. */
  readonly id: string
  readonly target: ObjectRef
  /** The database as Object Explorer shows it. */
  readonly label: string
  /** The server as connected to, and the login, for the header's location. */
  readonly server: string
  readonly login?: string
  /** The Databases folder it was opened from, which Apply reloads (its sublabels show Read-Only and Single User). */
  readonly listingFolder?: number
  /** Which server database folder it was listed under, so Apply resolves the live folder after a reconnect. */
  readonly listingFolderKind?: FolderId
  readonly phase: PropertiesPhase
  readonly model?: DatabasePropertiesModel
  readonly draft?: DatabaseDraft
  /** Moves with every draft change, a read included: which draft the Script preview shows. */
  readonly revision: number
  /**
   * Moves only with the person's edits (and Discard Changes): the revision the close prompt and a window close compare, so
   * a read that completes meanwhile is not taken for a change nobody has seen.
   */
  readonly edits: number
  /** The draft differs from what the database has. */
  readonly changed: boolean
  /** Whether the last Apply completed is unknown (the server or backend went, or Stop got no answer): Apply waits for a Refresh. */
  readonly stale: boolean
  /** Take Offline took the database offline while the document held changes, which it keeps: the banner and the status say so
   *  until the database is read again. Apply still runs, and its preflight refuses a database that is not online, so one brought
   *  online elsewhere (a query, another connection) never leaves the changes stuck. A document without changes reads the
   *  database again instead (its readOnlyReason says it). */
  readonly offline?: boolean
  /** Varia deleted or detached the database (D3 §8): the document is an orphan, read-only with no Refresh, until it is closed. */
  readonly gone?: boolean
  readonly error?: ActionError
  /** An info line: the changes applied, a script delivered. */
  readonly notice?: string
  readonly steps?: readonly ActionStep[]
  readonly frame: FrameState
  /** What the Script drawer shows, and the revision it was made for. */
  readonly script: ScriptContent
  readonly scriptRevision?: number
  /** The database a new query window opens the script in (the backend's answer: master for database actions). */
  readonly scriptDatabase?: string
  readonly scriptNotice?: string
}
export interface PropertiesSnapshot { readonly documents: Readonly<Record<string, PropertiesState>> }

export interface DatabasePropertiesServiceOptions extends CustomDocumentTargetOptions {
  readonly recheckSessions?: (connectionId: string, database: string) => void
  readonly api: Pick<VariaApi, 'describeObject' | 'scriptObjectAction' | 'executeObjectAction' | 'cancelObjectActions' | 'writeClipboardText' | 'confirmOpenConnections'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'update' | 'setDirty' | 'activate' | 'getSnapshot' | 'subscribe'> & DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files']
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly explorer: {
    listingFolderOf(nodeId: number): number | undefined
    reconcile(nodeId: number): void
    folderNode?(connectionId: string, owner: ObjectRef, folder: FolderId): number | undefined
    node?(nodeId: number): { readonly folder?: FolderId } | undefined
  }
  readonly focusEditor?: () => void
  /** Focuses a document's view (the app's DOM); tests leave it out. */
  readonly focus?: (id: string) => void
  readonly timers?: Timers
  readonly newId?: () => string
  /** Closes a document (FileService.close): the orphan banner's Close. */
  readonly close?: (id: string) => void
}

/** An orphaned document's banner: the server as connected to. */
export const goneMessage = (server: string): string => `This database no longer exists on ${server}.`
export const propertiesMessages = {
  applied: 'The changes were applied.',
  disconnected: 'The server was disconnected. Reconnect, or connect to it again and choose Properties on this database, to read it again.',
  // Whether an Apply ran is unknown: the fields lock and Refresh waits for a clean draft, so the way out is Discard Changes, then Refresh.
  /** Stop, when the backend could not confirm in time that SQL Server ended the statement. */
  stopped: 'The changes were stopped, but SQL Server did not confirm it in time, so whether they were applied is unknown. Discard Changes, then Refresh to read the database again.',
  stale: 'Whether the last changes were applied is unknown. Discard Changes, then Refresh to read the database again before applying more.',
  /** The server's connection went while the changes were being applied. */
  connectionLost: 'The server was disconnected while the changes were being applied, so whether they were applied is unknown. Reconnect, or connect to it again and choose Properties on this database, then Discard Changes and Refresh.',
  backendLost: 'The SQL backend stopped while the changes were being applied, so whether they were applied is unknown. Discard Changes, then Refresh to read the database again.',
  /** Apply ran, but reading the database again failed: said before the read's error, so the Apply is never taken for a failure. */
  appliedUnread: 'The changes were applied, but the database could not be read again:',
  applying: 'The changes are being applied. Stop them, or wait for them to finish.',
  readFailed: 'The database could not be read.',
  /** Take Offline took the database offline while the document held changes. */
  offline: 'The database was taken offline. Bring it online before you apply these changes, or discard them.'
} as const
/** How long the Script preview waits after the last edit before it asks the backend, so typing sends one request. */
export const previewDelayMs = 300
const sections = dialogSpecs.databaseProperties.pages
const error = (code: ActionError['code'], message: string): ActionError => ({ code, message, retryable: true })
const definition = databasePropertiesDefinition

/**
 * Database Properties as a document (U1 D2): one non-modal tab per database and connection, its pages as sections. The
 * draft and every request live here, so the tab can be switched away from and back; the view only renders it. Apply is
 * SSMS's OK that keeps the document open: it runs only what changed (after SSMS's Open Connections question when it
 * applies), then reads the database again. The Script drawer previews that script while it is open. It is the
 * DocumentService's provider for 'databaseProperties' documents: Save (Ctrl+S, the close prompt) applies. Failures are
 * values in the snapshot; nothing throws into React.
 */
export class DatabasePropertiesService extends SnapshotStore<PropertiesSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'databaseProperties' as const
  /** Save All leaves it out: Apply is DDL on the server, run only from its own document, where its Stop is. */
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly timers: Timers
  private readonly registration: Disposable
  private readonly unsubscribe: (() => void)[]
  private readonly contextStore = new (class extends SnapshotStore<PropertiesContextState> { set(value: PropertiesContextState) { this.publish(value) } clear() { this.clearListeners() } })({ byDocument: {} })
  /** Each document's request in flight (describe or apply), so Stop, a close and a disconnect can cancel it. */
  private readonly requests = new Map<string, { readonly id: string; readonly kind: 'describe' | 'apply'; readonly connectionId?: string; dropped: boolean }>()
  /** Each document's Script preview request, apart from the others: a preview never holds Apply back. */
  private readonly previews = new Map<string, string>()
  private readonly previewTimers = new Map<string, unknown>()
  /** Each preview in flight by its request id, so one that a newer preview replaces can resolve to the newer one's script. */
  private readonly previewRuns = new Map<string, Promise<string | undefined>>()
  private readonly applies = new Map<string, Promise<boolean>>()
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: DatabasePropertiesServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.timers = options.timers ?? browserTimers
    this.registration = options.documents.registerProvider(this)
    this.unsubscribe = [
      options.connections.subscribe(() => { try { this.connectionsChanged() } catch (failure) { onUnexpectedError(failure) } }),
      // A reconnect moves a document to the new connection (TargetService.retarget), which can make Apply and Refresh possible again.
      options.documents.subscribe(() => { try { this.publishContext() } catch (failure) { onUnexpectedError(failure) } })
    ]
  }

  get context(): ExternalStore<PropertiesContextState> { return this.contextStore }
  get(id: string): PropertiesState | undefined { return this.getSnapshot().documents[id] }

  /** Properties on a database node: its document comes forward if open, otherwise a tab opens at once, loading. */
  open(node: ExplorerMenuNode): string {
    if (this.disposed) throw new Error('Database Properties is not available.')
    const target = node.ref.type === 'object' && node.ref.object.kind === 'database' ? node.ref.object : undefined
    const connection = this.options.connections.getSnapshot().find(item => item.id === node.connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!target) throw new Error('Select a database in Object Explorer.')
    if (!connection) throw new Error('Connect to the server first.')
    const documents = Object.values(this.getSnapshot().documents).filter(state => state.target.name === target.name)
    const existing = documents.find(state => this.connectionOf(state.id) === node.connectionId)
    // An orphan whose name a new database has taken since reads that one.
    if (existing?.gone) this.revive(existing.id)
    if (existing) { this.options.documents.activate(existing.id); return existing.id }
    // Reopening Properties can reuse a disconnected draft only after the registry proves the exact original target.
    const orphan = documents.find(state => !this.live(state.id) && this.targetBindings.matchesConnection(state.id, connection.id))
    if (orphan) { this.rebind(orphan.id, connection); return orphan.id }
    const label = scriptObjectLabel(target)
    const document = this.options.documents.openCustom('databaseProperties', dialogTitle('databaseProperties', label), connection.id, target.name ?? 'master')
    this.targetBindings.bind(document.id, connection.id)
    const listingFolder = this.options.explorer.listingFolderOf(node.id)
    const listingFolderKind = listingFolder !== undefined ? this.options.explorer.node?.(listingFolder)?.folder : undefined
    this.put({
      id: document.id, target, label, server: connection.server, ...connection.login ? { login: connection.login } : {}, ...listingFolder === undefined ? {} : { listingFolder },
      ...listingFolderKind === undefined ? {} : { listingFolderKind },
      phase: 'loading', revision: 0, edits: 0, changed: false, stale: false, frame: initialFrameState(sections), script: { state: 'idle', message: noScriptNotice }
    })
    void this.describe(document.id)
    return document.id
  }

  // --- Editing -------------------------------------------------------------------------------------------------------

  /** Whether the fields take edits now: loaded, nothing running, not waiting for a Refresh, a database that can change. */
  canEdit(id: string): boolean {
    const state = this.get(id)
    return !!state?.model && !!state.draft && state.phase === 'ready' && !state.stale && !state.gone && !state.model.readOnlyReason
  }
  updateDraft(id: string, patch: Partial<DatabaseDraft>): void {
    const state = this.get(id)
    if (!state?.model || !state.draft || !this.canEdit(id)) return
    const draft = settledDraft(state.model, { ...state.draft, ...patch }, state.target), changed = databaseChanged(state.model, draft)
    this.patch(id, { draft, changed, revision: state.revision + 1, edits: state.edits + 1, notice: undefined, ...state.error?.code === 'NOT_SUPPORTED' ? { error: undefined } : {} })
    this.options.documents.setDirty(id, changed)
    this.schedulePreview(id)
  }
  canDiscard(id: string): boolean {
    const state = this.get(id)
    return !!state?.model && !!state.draft && state.changed && !state.gone && state.phase !== 'applying' && state.phase !== 'confirming'
  }
  /**
   * Discard Changes: the draft goes back to what was read. While the last outcome is unknown, or the database read is gone
   * from its name, its message stays, since Refresh is still to come.
   */
  discard(id: string): void {
    const state = this.get(id)
    if (!state?.model || !state.draft || state.phase === 'applying' || state.phase === 'confirming') return
    this.patch(id, { draft: definition.initialDraft(state.model, state.target), changed: false, revision: state.revision + 1, edits: state.edits + 1, ...state.stale || state.error?.code === 'NOT_FOUND' ? {} : { error: undefined }, notice: undefined, steps: undefined })
    this.options.documents.setDirty(id, false)
    this.schedulePreview(id)
  }
  setFrame(id: string, frame: FrameState): void {
    const state = this.get(id)
    if (!state || state.frame === frame) return
    const opened = frame.scriptOpen && !state.frame.scriptOpen
    this.patch(id, { frame })
    if (opened) this.schedulePreview(id, 0)
  }

  // --- Reading -------------------------------------------------------------------------------------------------------

  /** Refresh: reads the database again; refused while something runs or the draft has changes (Discard them first). */
  refresh(id: string): void {
    if (!this.canRefresh(id)) return
    this.patch(id, { phase: 'loading', error: undefined, notice: undefined, steps: undefined })
    void this.describe(id)
  }
  canRefresh(id: string): boolean {
    const state = this.get(id)
    return !!state && !state.gone && this.live(id) && (state.phase === 'ready' || state.phase === 'loadFailed') && !state.changed
  }
  private async describe(id: string, notice?: string): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId) return
    const requestId = this.begin(id, 'describe')
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'databaseProperties', target: state.target }))
    if (!this.end(id, requestId)) return
    const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error
    const model = result.ok ? definition.modelOf(result.value) : undefined
    if (failure || !model) {
      // A document that had loaded keeps what it showed, read-only until a Refresh succeeds. After an Apply (`notice`), the
      // message says first that the changes ran, so a read that fails is not taken for an Apply that failed.
      const shown = failure ?? error('NOT_FOUND', propertiesMessages.readFailed)
      this.patch(id, { phase: this.get(id)?.model ? 'ready' : 'loadFailed', error: notice ? { ...shown, message: `${propertiesMessages.appliedUnread} ${shown.message}` } : shown, ...this.get(id)?.model ? { stale: true } : {} })
      return
    }
    const current = this.get(id)!
    this.patch(id, {
      phase: 'ready', model, draft: definition.initialDraft(model, current.target), changed: false, stale: false, offline: undefined, revision: current.revision + 1, error: undefined,
      ...notice ? { notice } : {}, script: { state: 'idle', message: noScriptNotice }, scriptRevision: undefined
    })
    this.options.documents.setDirty(id, false)
    this.schedulePreview(id, 0)
  }

  // --- Apply, Stop ---------------------------------------------------------------------------------------------------

  /** Whether Apply can run now: loaded with changes, nothing running, not stale, its server connected. */
  canApply(id: string): boolean {
    const state = this.get(id)
    return !!state && state.phase === 'ready' && state.changed && !state.stale && !state.gone && this.live(id) && !state.model?.readOnlyReason
  }

  // --- A deleted or detached database ------------------------------------------------------------------------------------

  /**
   * Varia deleted or detached the database (Delete Object, D3 §8; Detach Database, D3b): each of its documents on that connection turns orphan. What it showed
   * stays, read-only, under "This database no longer exists on <server>." with Close and no Refresh, since a database that
   * takes the name later is another one; its requests are cancelled and its changes dropped, so closing it asks nothing.
   */
  databaseGone(connectionId: string, database: string): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      if (state.target.name !== database || this.connectionOf(state.id) !== connectionId || state.gone) continue
      const request = this.requests.get(state.id), preview = this.previews.get(state.id)
      // A read or Apply still in flight answers for a database that is gone: its answer is dropped.
      if (request) request.dropped = true
      this.cancel([request?.id, preview].filter((value): value is string => !!value))
      this.requests.delete(state.id)
      this.previews.delete(state.id)
      this.clearPreviewTimer(state.id)
      this.patch(state.id, {
        gone: true, offline: undefined, phase: state.model ? 'ready' : 'loadFailed', changed: false, error: error('NOT_FOUND', goneMessage(state.server)), notice: undefined, steps: undefined,
        script: { state: 'idle', message: goneMessage(state.server) }, scriptRevision: undefined, scriptNotice: undefined
      })
      this.options.documents.setDirty(state.id, false)
    }
  }
  /** The orphan banner's Close. */
  closeGone(id: string): void { if (this.get(id)?.gone) this.options.close?.(id) }
  /** Properties on a database that took an orphan's name: the document reads it. */
  private revive(id: string): void {
    this.patch(id, { gone: undefined, error: undefined })
    if (this.canRefresh(id)) this.refresh(id)
  }
  /**
   * A dialog took a database offline or brought it online on a connection (D3a): each of its documents on that server, through
   * any connection, reads it again when nothing would be lost (the describe of an offline database says so, read-only), and one
   * with changes keeps them, marked offline until the database is online again or read again.
   */
  databaseStateChanged(connectionId: string, database: string, offline: boolean): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      if (state.gone || state.target.name !== database || (this.connectionOf(state.id) !== connectionId && !this.targetBindings.matchesConnection(state.id, connectionId))) continue
      if (!state.changed && this.canRefresh(state.id)) { this.patch(state.id, { offline: undefined }); this.refresh(state.id) }
      else if (!!state.offline !== offline) this.patch(state.id, { offline: offline || undefined })
    }
  }
  /**
   * Object Explorer renamed a database (D3c): each of its documents on that server, through any connection, follows the new
   * name, as it is the same database: the tab retitles, Properties on the renamed node finds it, and Apply and Refresh act on the
   * new name. One without changes reads it again; one with changes keeps them, and takes the database's identity under the new
   * name (`identity`, the rename's reply: MODIFY NAME gives it a new create_date), so its Apply is not refused as another
   * database's. `connections` are the backend's to the same server (the describe's), which match whatever name each was opened with.
   */
  databaseRenamed(connectionId: string, database: string, newName: string, connections: readonly string[] = [], identity?: DatabaseIdentity): void {
    const named = new Set([connectionId, ...connections])
    for (const state of Object.values(this.getSnapshot().documents)) {
      const owner = this.connectionOf(state.id)
      if (state.target.name !== database || (!(owner !== undefined && named.has(owner)) && !this.targetBindings.matchesConnection(state.id, connectionId))) continue
      const target = { ...state.target, name: newName }, label = scriptObjectLabel(target)
      this.options.documents.update(state.id, { name: dialogTitle('databaseProperties', label), database: newName })
      const read = state.model, model = read && { ...read, general: { ...read.general, name: newName, ...identity && identity.id === read.general.id ? { created: identity.created } : {} } }
      this.patch(state.id, { target, label, ...model ? { model } : {} })
      if (!state.changed && this.canRefresh(state.id)) this.refresh(state.id)
    }
  }
  /** Apply (and File › Save, the close prompt's Save): one at a time per document; resolves true once the changes ran. */
  apply(id: string): Promise<boolean> {
    const running = this.applies.get(id)
    if (running) return running
    const promise = this.runApply(id).catch(failure => { onUnexpectedError(failure); return false }).finally(() => { this.applies.delete(id); this.publishContext() })
    this.applies.set(id, promise)
    return promise
  }
  private async runApply(id: string): Promise<boolean> {
    let state = this.get(id)
    if (!state?.model || !state.draft) return false
    if (!state.changed) return true
    if (state.stale) { this.patch(id, { error: error('CONNECTION_LOST', propertiesMessages.stale) }); this.show(id); return false }
    if (!this.live(id)) { this.patch(id, { error: error('CONNECTION_LOST', propertiesMessages.disconnected) }); this.show(id); return false }
    if (state.phase !== 'ready') return false
    let built: BuiltRequest | undefined | { readonly problem: string } = definition.request(state.target, state.model, state.draft)
    if (!built) return true
    if ('problem' in built) { this.patch(id, { error: error('NOT_SUPPORTED', built.problem) }); this.show(id); return false }
    const confirmation = definition.confirm?.(state.model, built, {})
    if (confirmation) {
      // Main's message box; a failure, a close or a lost server meanwhile counts as No, and No sends nothing.
      this.patch(id, { phase: 'confirming', error: undefined, notice: undefined })
      this.show(id)
      const answer = await this.call(() => this.options.api.confirmOpenConnections())
      if (this.disposed || this.get(id)?.phase !== 'confirming') return false
      if (!answer.ok || !answer.value || !this.live(id)) { this.patch(id, { phase: 'ready' }); return false }
      built = definition.withConfirmation?.(built, confirmation) ?? built
    }
    const connectionId = this.connectionOf(id)!
    const revision = this.get(id)!.revision
    const requestId = this.begin(id, 'apply'), request = this.requests.get(id)
    this.patch(id, { phase: 'applying', error: undefined, notice: undefined, steps: undefined })
    const result = await this.call(() => this.options.api.executeObjectAction({ ...built, connectionId, requestId } as ActionRequest))
    if (!this.disposed && 'closeConnections' in built && built.closeConnections && state.target.name !== undefined) {
      try { this.options.recheckSessions?.(connectionId, state.target.name) } catch (failure) { onUnexpectedError(failure) }
    }
    if (this.requests.get(id)?.id === requestId) this.requests.delete(id)
    this.publishContext()
    // A disconnect while it ran has already said that the outcome is unknown.
    if (this.disposed || !this.get(id) || request?.dropped) return false
    if (this.connectionOf(id) !== connectionId || !this.live(id)) {
      this.patch(id, { phase: 'ready', stale: true, error: error('CONNECTION_LOST', propertiesMessages.connectionLost) })
      return false
    }
    state = this.get(id)!
    const value: ActionExecuteResult | undefined = result.ok ? result.value : undefined
    if (value && !value.error) {
      this.refreshListing(state)
      // The draft is what the database now has; reading it again replaces the model.
      this.patch(id, { phase: 'loading', steps: value.steps, changed: false })
      this.options.documents.setDirty(id, false)
      await this.describe(id, propertiesMessages.applied)
      return true
    }
    // Steps that completed before a failure or Stop changed the database, so the listing shows what is there now.
    const partial = !!value?.steps.some(step => step.status === 'done')
    if (partial) this.refreshListing(state)
    if (value?.error?.code === 'CANCELLED') { this.patch(id, { phase: 'ready', error: value.error, steps: value.steps, ...partial ? { stale: true } : {} }); return false }
    if (!result.ok && result.code === 'CANCELLED') { this.patch(id, { phase: 'ready', stale: true, error: error('CANCELLED', propertiesMessages.stopped) }); return false }
    const lost = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST')
    const lostMessage = !result.ok && result.code === 'BACKEND_LOST' ? propertiesMessages.backendLost : propertiesMessages.connectionLost
    const failure = value?.error ?? (lost ? error('CONNECTION_LOST', lostMessage) : error('SQL_ERROR', result.ok ? 'The changes could not be applied.' : result.error))
    const model = definition.afterFailure?.(state.model!, failure) ?? state.model!
    this.patch(id, { phase: 'ready', error: failure, model, ...value ? { steps: value.steps } : {}, ...partial || lost ? { stale: true } : {} })
    this.show(id)
    // SSMS counts other connections when OK is pressed: when nothing ran and the fresh model needs the question this Apply
    // did not ask, it is asked at once rather than on the next Apply.
    if (!confirmation && model !== state.model && !partial && revision === this.get(id)?.revision) {
      const again = definition.request(state.target, model, state.draft!)
      if (again && !('problem' in again) && definition.confirm?.(model, again, {})) return this.runApply(id)
    }
    return false
  }
  /** Stop: cancels the running Apply in SQL Server; the document says what completed when the answer comes. */
  stop(id: string): void {
    const request = this.requests.get(id)
    if (request?.kind === 'apply') this.cancel([request.id])
  }

  // --- Script ----------------------------------------------------------------------------------------------------------

  scriptBlocked(id: string): string | undefined {
    const state = this.get(id)
    if (state?.gone) return goneMessage(state.server)
    if (!state?.model || !state.draft || !this.connectionOf(id)) return noScriptNotice
    const built = definition.request(state.target, state.model, state.draft)
    if (!built) return noScriptNotice
    if ('problem' in built) return built.problem
    if (!this.live(id)) return propertiesMessages.disconnected
    return undefined
  }

  /**
   * One of the drawer's ways out: the whole script of the current changes, made again if the preview is behind. Its own
   * script stands for the latest edit, so the preview that edit scheduled is not sent too; a preview a later edit starts
   * meanwhile replaces it, and the delivery takes that one's script. When none comes, the drawer says why.
   */
  async deliver(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || state.gone || !connectionId) return
    let text = this.currentScript(id)
    if (text === undefined) {
      this.clearPreviewTimer(id)
      text = await this.preview(id)
    }
    const current = this.get(id)
    if (!current || this.disposed) return
    if (text === undefined) {
      const script = current.script
      this.patch(id, { scriptNotice: script.state === 'failed' ? script.error.message : script.state === 'idle' ? script.message : 'No script was produced.' })
      return
    }
    try {
      const notice = await deliverScript({ destination, text, database: this.get(id)?.scriptDatabase ?? 'master', connectionId, fileName: scriptFileName(current.target) }, this.options)
      this.patch(id, { scriptNotice: notice })
    } catch (failure) { this.patch(id, { scriptNotice: failure instanceof Error ? failure.message : 'The script could not be delivered.' }) }
  }
  private schedulePreview(id: string, delay = previewDelayMs): void {
    const state = this.get(id)
    if (!state?.frame.scriptOpen || state.gone || state.scriptRevision === state.revision && state.script.state !== 'failed') return
    const pending = this.previewTimers.get(id)
    if (pending !== undefined) this.timers.clearTimeout(pending)
    this.previewTimers.set(id, this.timers.setTimeout(() => { this.previewTimers.delete(id); void this.preview(id) }, delay))
  }
  private clearPreviewTimer(id: string): void {
    const pending = this.previewTimers.get(id)
    if (pending !== undefined) this.timers.clearTimeout(pending)
    this.previewTimers.delete(id)
  }
  /** The drawer's script when it is the current draft's. */
  private currentScript(id: string): string | undefined {
    const state = this.get(id)
    return state?.script.state === 'ready' && state.scriptRevision === state.revision ? state.script.text : undefined
  }
  /**
   * Scripts the current draft into the drawer; resolves to its text, or undefined when there is none. A preview that a
   * newer one replaces resolves to the newer one's text, so a delivery waiting on it gets the latest script.
   */
  private preview(id: string): Promise<string | undefined> {
    const started: { requestId?: string } = {}
    const run = this.runPreview(id, started)
    const requestId = started.requestId
    if (requestId) {
      this.previewRuns.set(requestId, run)
      const forget = () => { this.previewRuns.delete(requestId) }
      void run.then(forget, forget)
    }
    return run
  }
  private async runPreview(id: string, started: { requestId?: string }): Promise<string | undefined> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state?.model || !state.draft || !connectionId) return undefined
    const revision = state.revision
    const built = definition.request(state.target, state.model, state.draft)
    if (!built) { this.patch(id, { script: { state: 'idle', message: noScriptNotice }, scriptRevision: revision }); return undefined }
    if ('problem' in built) { this.patch(id, { script: { state: 'idle', message: built.problem }, scriptRevision: revision }); return undefined }
    if (!this.live(id)) { this.patch(id, { script: { state: 'failed', error: { message: propertiesMessages.disconnected, code: 'CONNECTION_LOST' } }, scriptRevision: revision }); return undefined }
    const previous = this.previews.get(id)
    if (previous) this.cancel([previous])
    const requestId = started.requestId = this.newId()
    this.previews.set(id, requestId)
    this.patch(id, { script: { state: 'loading' } })
    const result = await this.call(() => this.options.api.scriptObjectAction({ ...built, connectionId, requestId } as ActionRequest))
    const newer = this.previews.get(id)
    // Replaced by a newer preview: its script, once it comes. None in flight: the drawer's script if a newer one has come
    // and is current, otherwise nothing (a close or a disconnect dropped it).
    if (newer !== requestId) return newer ? this.previewRuns.get(newer) ?? undefined : this.currentScript(id)
    this.previews.delete(id)
    if (this.disposed || !this.get(id) || this.connectionOf(id) !== connectionId || !this.live(id)) return undefined
    const failure = !result.ok ? { message: result.error, ...result.code ? { code: result.code } : {} } : result.value.error ? { message: result.value.error.message, code: result.value.error.code } : undefined
    const text = result.ok ? result.value.text : undefined
    if (failure || text === undefined) { this.patch(id, { script: { state: 'failed', error: failure ?? { message: 'No script was produced.' } }, scriptRevision: revision }); return undefined }
    this.patch(id, { script: { state: 'ready', text }, scriptRevision: revision, scriptDatabase: result.ok ? result.value.database : undefined })
    // Edits while it ran: the preview catches up.
    if (this.get(id)?.revision !== revision) this.schedulePreview(id)
    return text
  }

  // --- CustomDocumentProvider ----------------------------------------------------------------------------------------

  /** File › Save and the close prompt's Save: the document comes forward first, so its progress and Stop show while it applies. */
  save(id: string): Promise<boolean> { this.show(id); return this.apply(id) }
  canClose(id: string): string | undefined { const phase = this.get(id)?.phase; return phase === 'applying' || phase === 'confirming' ? propertiesMessages.applying : undefined }
  revision(id: string): number { return this.get(id)?.edits ?? 0 }
  focus(id: string): void { this.options.focus?.(id) }
  /** Legacy server-name reassociation is refused; reconnect callers must supply durable identity. */
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  closed(id: string): void {
    this.targetBindings.forget(id)
    const request = this.requests.get(id), preview = this.previews.get(id), timer = this.previewTimers.get(id)
    this.cancel([request?.id, preview].filter((value): value is string => !!value))
    this.requests.delete(id)
    this.previews.delete(id)
    if (timer !== undefined) this.timers.clearTimeout(timer)
    this.previewTimers.delete(id)
    this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
    this.publishContext()
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    this.cancel([...this.requests.values()].map(request => request.id).concat([...this.previews.values()]))
    for (const timer of this.previewTimers.values()) this.timers.clearTimeout(timer)
    this.requests.clear()
    this.previews.clear()
    this.previewTimers.clear()
    this.registration.dispose()
    this.unsubscribe.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
    this.contextStore.clear()
  }

  // --- Internals -----------------------------------------------------------------------------------------------------

  /** The fields' problems by option key ('owner' for the owner), which also mark their sections in the list. */
  errors(id: string): Map<string, string> {
    const state = this.get(id)
    return state?.model && state.draft ? draftErrors(state.model, state.draft, state.target) : new Map()
  }
  private refreshListing(state: PropertiesState): void {
    const connectionId = this.connectionOf(state.id)
    const folder = state.listingFolderKind ?? 'databases'
    const folderNodeId = (connectionId && this.options.explorer.folderNode
      ? this.options.explorer.folderNode(connectionId, { kind: 'server' }, folder)
        ?? (folder !== 'databases' ? this.options.explorer.folderNode(connectionId, { kind: 'server' }, 'databases') : undefined)
      : undefined) ?? state.listingFolder
    if (folderNodeId === undefined) return
    try { this.options.explorer.reconcile(folderNodeId) } catch (failure) { onUnexpectedError(failure) }
  }
  /** Only the active document renders: a close prompt's Save applies in the background, and one that needs the person comes forward. */
  private show(id: string): void { if (this.options.documents.getSnapshot().activeId !== id) this.options.documents.activate(id) }
  private patch(id: string, patch: Partial<PropertiesState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as PropertiesState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: PropertiesState): void {
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
    this.publishContext()
  }
  private publishContext(): void {
    const byDocument: Record<string, PropertiesKeys> = {}
    for (const state of Object.values(this.getSnapshot().documents)) {
      byDocument[state.id] = { changed: state.changed, applicable: this.canApply(state.id), applying: state.phase === 'applying', refreshable: this.canRefresh(state.id) }
    }
    // Only a change reaches the context keys: every document change (a dirty mark, a tab switch) comes through here.
    const current = this.contextStore.getSnapshot().byDocument
    const same = Object.keys(byDocument).length === Object.keys(current).length && Object.entries(byDocument).every(([id, keys]) => {
      const was = current[id]
      return !!was && was.changed === keys.changed && was.applicable === keys.applicable && was.applying === keys.applying && was.refreshable === keys.refreshable
    })
    if (!same) this.contextStore.set({ byDocument })
  }
  /**
   * Moves a document whose connection went to a new connection to its server, and brings it forward. A clean one reads
   * the database again, as Properties always shows what is there now; one with changes, or whose last Apply has an
   * unknown outcome, keeps them and its message until Discard Changes and Refresh.
   */
  private rebind(id: string, connection: LiveConnection): void {
    this.options.documents.update(id, { connectionId: connection.id })
    const state = this.get(id)
    if (!state) return
    // The registry preserved the expected account; refresh the displayed login and clear only the disconnected notice.
    this.patch(id, { login: connection.login, ...!state.stale && state.error?.code === 'CONNECTION_LOST' ? { error: undefined } : {} })
    // Only Properties brings a document here: on an orphan, it is asked for the database that has the name now.
    if (state.gone) this.patch(id, { gone: undefined, error: undefined })
    this.options.documents.activate(id)
    if (this.canRefresh(id)) this.refresh(id)
  }
  private connectionOf(id: string): string | undefined { return this.options.documents.get(id)?.connectionId }
  /** Whether the document's server is there: what is shown can be read again, and applied. */
  isConnected(id: string): boolean { return this.live(id) }
  private live(id: string): boolean {
    const connectionId = this.connectionOf(id)
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private begin(id: string, kind: 'describe' | 'apply'): string {
    const requestId = this.newId()
    this.requests.set(id, { id: requestId, kind, connectionId: this.connectionOf(id), dropped: false })
    return requestId
  }
  /** Whether an answer still matters: its document is open and the request was not dropped. */
  private end(id: string, requestId: string): boolean {
    const request = this.requests.get(id)
    if (request?.id === requestId) this.requests.delete(id)
    return !this.disposed && !!this.get(id) && request?.id === requestId && !request.dropped && request.connectionId === this.connectionOf(id) && this.live(id)
  }
  private async call<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    try { return await send() } catch (failure) { return { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
  }
  /** A server that disconnects: a running Apply's outcome is unknown, a read fails, and their requests are cancelled. */
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      if (this.live(state.id)) continue
      const request = this.requests.get(state.id), preview = this.previews.get(state.id)
      if (preview) { this.previews.delete(state.id); this.cancel([preview]); this.patch(state.id, { script: { state: 'failed', error: { message: propertiesMessages.disconnected, code: 'CONNECTION_LOST' } } }) }
      if (state.phase === 'confirming') this.patch(state.id, { phase: 'ready' })
      if (!request || request.dropped) continue
      request.dropped = true
      this.requests.delete(state.id)
      this.cancel([request.id])
      if (request.kind === 'apply') this.patch(state.id, { phase: 'ready', stale: true, error: error('CONNECTION_LOST', propertiesMessages.connectionLost) })
      else this.patch(state.id, { phase: state.model ? 'ready' : 'loadFailed', error: error('CONNECTION_LOST', propertiesMessages.disconnected), ...state.model ? { stale: true } : {} })
    }
    this.publishContext()
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += actionLimits.cancelIds) {
      try { void this.options.api.cancelObjectActions(ids.slice(start, start + actionLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
