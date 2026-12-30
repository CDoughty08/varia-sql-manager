import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { ErrorDetails, VariaApi } from '../../../shared/contracts'
import { displayText, refKey, type ObjectRef } from '../../../shared/explorer/refs.ts'
import type { ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { ActionStep } from '../../../shared/actions/schema.ts'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { catalogDatabase, isSsisDocumentKind, ssisDocumentName, ssisDocumentSpecs, ssisLimits, type SsisDocumentKind, type SsisEnvironmentVariableDataType } from '../../../shared/ssis/catalog.ts'
import { buildSsisCatalogActionScript } from '../../../shared/ssis/environment-script.ts'
import type { SsisAction, SsisEnvironmentModel, SsisExecuteResult, SsisFolderModel, SsisPackageModel, SsisProjectModel } from '../../../shared/ssis/schema.ts'
import { alreadyReferenced, referenceName, referenceTree, sameChoice, type ReferenceChoice } from './references'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { initialFrameState, type FrameState } from '../kit/document-frame'
import type { GridViewState } from '../results/ResultsService'
import { deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import type { ExplorerMenuNode } from '../menus/targets'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

export type SsisPropertiesModel = SsisFolderModel | SsisProjectModel | SsisPackageModel | SsisEnvironmentModel
/** A read that failed: the backend's SSIS error value, or main's failure (BACKEND_LOST, CANCELLED, …), as a value. */
export interface SsisPropertiesError { readonly code: string; readonly message: string; readonly retryable: boolean; readonly details?: ErrorDetails }

/**
 * One properties document. `loading` is a read in flight (the first, or a Refresh over the last good model, which stays
 * shown); `error` is the last read's failure; `gone` means the object or the catalog no longer exists, so only Close
 * helps; `disconnected` means its server is not connected, so it cannot read again until it reconnects.
 */
export interface SsisPropertiesState {
  readonly id: string
  readonly kind: SsisDocumentKind
  readonly target: ObjectRef
  readonly connectionId: string
  /** The server the document was opened on (a reconnect moves it only to that server), and the name it shows. */
  readonly server: string
  readonly serverLabel: string
  readonly loading: boolean
  readonly model?: SsisPropertiesModel
  readonly error?: SsisPropertiesError
  readonly gone: boolean
  readonly disconnected: boolean
  /** When the shown model was read (epoch ms). */
  readonly loadedAt?: number
  readonly frame: FrameState
  /** Each list's grid view (scroll, widths, selection, sort), by list: the document's own, kept across tab switches and
   *  Refresh, and gone with its tab. Mutated by the grids, never part of a snapshot comparison. */
  readonly lists: Map<string, GridViewState>
  /** Project Properties' References editor; idle for the other documents. */
  readonly references: ReferencesEditor
  /** Inline CRUD, Clone Environment, and Parameter Bindings write state + live Script drawer preview. */
  readonly catalogEditor?: CatalogWriteEditor
}
export type CatalogEditorPanelIntent = 'newFolder' | 'newEnvironment' | 'cloneEnv' | 'editBinding'
export type ExplorerRefreshVerb = 'createFolder' | 'createEnvironment' | 'deleteEnvironment' | 'cloneEnvironment'

export type SsisEnvPanel =
  | { readonly kind: 'none' }
  | { readonly kind: 'addVar' }
  | { readonly kind: 'editValue' | 'editProperty' | 'deleteVar'; readonly variableName: string; readonly type: string; readonly sensitive: boolean }
  | { readonly kind: 'cloneEnv' }
  | { readonly kind: 'deleteEnv' }

/** Non-secret draft of one variable row in Clone Environment (sensitive values stay in local component state only). */
export interface SsisCloneVarDraft {
  readonly name: string
  readonly dataType: SsisEnvironmentVariableDataType
  readonly sensitive: boolean
  readonly description?: string
  readonly include: boolean
  readonly skipSensitive: boolean
  /** Non-sensitive value only; always empty for sensitive variables so secrets never persist in service state. */
  readonly value: string
}

/** Non-secret Environment Properties editor drafts kept across tab switches (secrets stay local to the mounted view). */
export interface SsisEnvironmentDraft {
  readonly selectedName?: string
  readonly panel: SsisEnvPanel
  readonly opened: number
  readonly newName: string
  readonly newType: SsisEnvironmentVariableDataType
  readonly newValue: string
  readonly newSensitive: boolean
  readonly newDescription: string
  readonly editValue: string
  readonly editPropName: 'Description' | 'Sensitive'
  readonly editPropValue: string
  readonly cloneFolder: string
  readonly cloneName: string
  readonly cloneDescription: string
  readonly cloneVars: readonly SsisCloneVarDraft[]
}

export const idleEnvironmentDraft: SsisEnvironmentDraft = {
  panel: { kind: 'none' },
  opened: 0,
  newName: '',
  newType: 'String',
  newValue: '',
  newSensitive: false,
  newDescription: '',
  editValue: '',
  editPropName: 'Description',
  editPropValue: '',
  cloneFolder: '',
  cloneName: '',
  cloneDescription: '',
  cloneVars: []
}

export interface CatalogWriteNotice {
  readonly tone: 'success' | 'error'
  readonly text: string
  readonly code?: string
  readonly steps?: readonly ActionStep[]
  /** Set when a multi-step cloneEnvironment created its target environment before failing or being stopped. */
  readonly partialCloneTarget?: { readonly folder: string; readonly environment: string }
}
export interface CatalogWriteEditor {
  readonly writing?: { readonly requestId: string; readonly verb: SsisAction['verb']; readonly text: string; readonly stopping?: boolean }
  readonly notice?: CatalogWriteNotice
  readonly pendingPanel?: CatalogEditorPanelIntent
  readonly scriptAction?: SsisAction
  readonly skippedSensitiveNames?: readonly string[]
  readonly scriptNotice?: string
  readonly envDraft?: SsisEnvironmentDraft
}
export const idleCatalogEditor: CatalogWriteEditor = {}
export interface SsisPropertiesSnapshot { readonly documents: Readonly<Record<string, SsisPropertiesState>> }

/**
 * Project Properties' References editor (inline, no modal): the Add reference panel and its choice, the Remove question for a
 * reference, the reference the list's active row shows, the write on its way, and what the last write said. Each change is one
 * write (ssis.execute addReference or removeReference), applied at once as SSMS's Configure applies it, then the project is
 * read again.
 */
export interface ReferencesEditor {
  readonly adding: boolean
  /** Counts the openings of the panel and the question, so choosing the open one's command again focuses it again. */
  readonly opened: number
  readonly filter: string
  readonly choice?: ReferenceChoice
  /** The reference Remove asks about. */
  readonly removing?: number
  /** The list's active row, as its reference's id. */
  readonly selected?: number
  /** Bumps after adding a reference so the grid selects and reveals the new row once the project is read back. */
  readonly selectAdded?: { readonly id: number; readonly seq: number }
  readonly writing?: { readonly requestId: string; readonly text: string }
}
export const idleReferences: ReferencesEditor = { adding: false, opened: 0, filter: '' }
/** Why the References section cannot change anything on this connection, or undefined when it can: SSISDB on a box server
 *  refuses a SQL Server login (error 27123); Azure SQL Database (5) and Managed Instance (8) host an Azure-SSIS catalog instead. */
export const referencesReadOnlyReason = 'Changing references needs Windows authentication on this server (SSISDB refuses SQL Server logins, error 27123).'
export const catalogWriteReadOnlyReason = 'Changing SSISDB folders, environments, variables, or parameter bindings needs Windows authentication on this server (SSISDB refuses SQL Server logins, error 27123).'

export interface SsisPropertiesServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'describeSsis' | 'cancelSsis' | 'executeSsis'> & Partial<Pick<VariaApi, 'writeClipboardText'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe' | 'update'> & Partial<DeliverScriptDeps['documents']>
  readonly files?: DeliverScriptDeps['files']
  readonly connections: ExternalStore<readonly LiveConnection[]>
  /** Focuses a document's first control (the app's DOM); tests leave it out. */
  readonly focus?: (id: string) => void
  readonly notify?: (toast: ToastInput) => void
  /** Refreshes Object Explorer after folder/environment catalog writes. */
  readonly refreshExplorer?: (connectionId: string, verb: ExplorerRefreshVerb) => void
  readonly newId?: () => string
  readonly now?: () => number
}

const goneCodes: ReadonlySet<string> = new Set(['NOT_FOUND', 'CATALOG_MISSING'])
/**
 * Main's failures that a second read can get past: the backend or its connection came back, a wait ran out, a queue was
 * full. Anything else (a request main's schemas refuse, an answer they refuse, a cancel) fails the same way again.
 */
const retryableCodes: ReadonlySet<ErrorCode> = new Set(['BACKEND_LOST', 'BACKEND_UNAVAILABLE', 'BACKEND_CRASH', 'CONNECTION_LOST', 'SESSION_LOST', 'TIMEOUT', 'BUSY', 'TOO_MANY_REQUESTS', 'DUPLICATE_REQUEST'])
const objectKey = (target: ObjectRef) => refKey('', { type: 'object', object: target })
const writeRequestKey = (id: string) => `write:${id}`
const explorerRefreshVerbs: ReadonlySet<SsisAction['verb']> = new Set(['createFolder', 'createEnvironment', 'deleteEnvironment', 'cloneEnvironment'])

/**
 * The SSIS Catalog's properties documents (D-ssis 6, S1c): Folder, Project, Package and Environment Properties as
 * read-only document tabs, each read with ssis.describe on the SSIS read pool. Opening an object that already has a tab
 * shows that tab and reads it again; Refresh (F5) reads again and keeps the last good model on screen while it does,
 * and after a failure. It is the DocumentService's provider for the four kinds: nothing to save, never dirty, and closing
 * cancels a read in flight. Failures are values in the snapshot; nothing throws into React.
 */
export class SsisPropertiesService extends SnapshotStore<SsisPropertiesSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly now: () => number
  private readonly registrations: Disposable[]
  private readonly unsubscribe: (() => void)[]
  /** Each document's read in flight, so Close, a disconnect and dispose can cancel it. */
  private readonly requests = new Map<string, string>()
  /** A newly added reference waiting for the post-write describe so its row can be selected. */
  private readonly addedReferences = new Map<string, ReferenceChoice>()
  private addedReferenceSeq = 0
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: SsisPropertiesServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.now = options.now ?? Date.now
    // One provider per kind: DocumentService routes Save, Close and focus by the tab's kind.
    this.registrations = (Object.keys(ssisDocumentSpecs) as SsisDocumentKind[]).map(kind => options.documents.registerProvider(this.provider(kind)))
    const guard = (action: () => void) => () => { try { action() } catch (failure) { onUnexpectedError(failure) } }
    this.unsubscribe = [options.connections.subscribe(guard(() => this.connectionsChanged())), options.documents.subscribe(guard(() => this.documentsChanged()))]
  }

  get(id: string | undefined): SsisPropertiesState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }

  /** Properties on a tree node: its tab opens at once, reading; one already open for the object is shown and read again. */
  open(node: ExplorerMenuNode): string {
    if (this.disposed) throw new Error('SSIS properties are not available.')
    const kind = node.kind, target = node.ref.type === 'object' ? node.ref.object : undefined
    if (!isSsisDocumentKind(kind) || !target || target.kind !== kind || !target.name) throw new Error('Select an SSIS Catalog folder, project, package or environment in Object Explorer.')
    const connection = this.live(node.connectionId)
    if (!connection) throw new Error('Connect to the server first.')
    const key = objectKey(target)
    const existing = Object.values(this.getSnapshot().documents).find(state => state.connectionId === node.connectionId && state.kind === kind && objectKey(state.target) === key)
    if (existing) {
      this.options.documents.activate(existing.id)
      this.refresh(existing.id)
      return existing.id
    }
    const document = this.options.documents.openCustom(kind, ssisDocumentName(kind, displayText(target.name)), connection.id, catalogDatabase)
    this.targetBindings.bind(document.id, connection.id)
    this.put({
      id: document.id, kind, target, connectionId: connection.id, server: connection.server, serverLabel: connection.displayName || connection.server, loading: false, gone: false,
      disconnected: false, frame: initialFrameState(ssisDocumentSpecs[kind].sections), lists: new Map(), references: idleReferences
    })
    void this.describe(document.id)
    return document.id
  }

  /** Whether Refresh can read now: the document is open, connected, and not reading already. */
  canRefresh(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && !state.loading && !this.disposed && this.targetBindings.matchesConnection(state.id, state.connectionId) && this.options.documents.get(state.id)?.connectionId === state.connectionId && !!this.live(state.connectionId)
  }
  /** Refresh (F5), Retry, and opening the object again: reads it once more; the shown model stays until the answer. */
  refresh(id: string): void { if (this.canRefresh(id)) void this.describe(id) }
  /** The current section and the collapsed ones follow the document across tab switches (its view remounts). */
  setFrame(id: string, frame: FrameState): void { if (this.get(id)?.frame !== frame) this.patch(id, { frame }) }

  private async describe(id: string): Promise<void> {
    const state = this.get(id)
    if (!state) return
    const requestId = this.newId(), view = ssisDocumentSpecs[state.kind].view
    this.requests.set(id, requestId)
    this.patch(id, { loading: true })
    let result: Awaited<ReturnType<VariaApi['describeSsis']>>
    try { result = await this.options.api.describeSsis({ connectionId: state.connectionId, requestId, view, target: state.target }) }
    catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    // Closed, disconnected or superseded meanwhile: the answer no longer belongs to this document.
    if (this.disposed || this.requests.get(id) !== requestId) return
    this.requests.delete(id)
    const current = this.get(id)
    if (!current || this.options.documents.get(id)?.connectionId !== state.connectionId || !this.targetBindings.matchesConnection(id, state.connectionId) || !this.live(state.connectionId)) return
    const model = result.ok ? result.value.model : undefined
    if (model && model.view === view) {
      let referencesPatch: Partial<SsisPropertiesState> = {}
      const addedChoice = model.view === 'project' ? this.addedReferences.get(id) : undefined
      if (addedChoice && model.view === 'project') {
        this.addedReferences.delete(id)
        const envLower = addedChoice.environment.toLowerCase(), folderLower = addedChoice.folder.toLowerCase()
        const match = model.references.find(ref =>
          ref.type === addedChoice.type
          && ref.environment.toLowerCase() === envLower
          && (addedChoice.type === 'R' || (ref.folder ?? '').toLowerCase() === folderLower))
        if (match) {
          referencesPatch = { references: { ...current.references, selected: match.id, selectAdded: { id: match.id, seq: ++this.addedReferenceSeq } } }
        } else if (current.references.selectAdded !== undefined) {
          referencesPatch = { references: { ...current.references, selectAdded: undefined } }
        }
      } else if (current.references.selectAdded !== undefined) {
        referencesPatch = { references: { ...current.references, selectAdded: undefined } }
      }
      this.patch(id, { loading: false, model: model as SsisPropertiesModel, error: undefined, gone: false, loadedAt: this.now(), ...referencesPatch })
      return
    }
    const error: SsisPropertiesError = result.ok
      ? result.value.error ?? { code: 'BACKEND_ERROR', message: 'The SSIS Catalog sent no properties.', retryable: true }
      : { code: result.code ?? 'BACKEND_ERROR', message: result.error, retryable: result.code !== undefined && retryableCodes.has(result.code), ...result.details ? { details: result.details } : {} }
    this.patch(id, { loading: false, error, gone: goneCodes.has(error.code) })
  }

  // --- References (Project Properties) -----------------------------------------------------------------------------------

  /** Why this document's References cannot change the catalog now (undefined when they can): SQL Server authentication on a box server. */
  referencesReadOnly(id: string | undefined): string | undefined {
    const state = this.get(id), connection = state && this.live(state.connectionId)
    if (!connection) return undefined
    const principal = connection.authentication?.principal
    return principal?.provider === 'sqlserver' && principal.authentication === 'sql' && connection.engineEdition !== 5 && connection.engineEdition !== 8 ? referencesReadOnlyReason : undefined
  }
  /** Whether a reference write can start: a connected project document with a model, no read or write on its way, and a login SSISDB lets write. */
  canEditReferences(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && state.model?.view === 'project' && !state.loading && !state.references.writing && !state.gone && !state.disconnected && this.canRefresh(id) && !this.referencesReadOnly(id)
  }
  private editReferences(id: string, change: (editor: ReferencesEditor) => ReferencesEditor): void {
    const state = this.get(id)
    if (state) this.patch(id, { references: change(state.references) })
  }
  /** Add reference: opens the panel (and closes the Remove question). One already open keeps its filter and choice, and takes focus again. */
  openAddReference(id: string): void {
    if (this.canEditReferences(id)) this.editReferences(id, editor => ({ ...editor, adding: true, opened: editor.opened + 1, removing: undefined, ...editor.adding ? {} : { filter: '', choice: undefined } }))
  }
  /** Cancel, Escape: closes the Add panel and the Remove question. */
  closeReferencePanels(id: string): void { this.editReferences(id, editor => ({ ...editor, adding: false, removing: undefined, choice: undefined, filter: '' })) }
  /** A filter that hides the chosen environment drops the choice, so Add never adds what the list no longer shows. */
  setReferenceFilter(id: string, filter: string): void {
    const model = this.get(id)?.model
    this.editReferences(id, editor => {
      const shown = model?.view === 'project' && editor.choice && referenceTree(model, filter).some(group => group.items.some(item => sameChoice(item.choice, editor.choice)))
      return { ...editor, filter, choice: shown ? editor.choice : undefined }
    })
  }
  chooseReference(id: string, choice: ReferenceChoice | undefined): void { this.editReferences(id, editor => ({ ...editor, choice })) }
  selectReference(id: string, referenceId: number | undefined): void { if (this.get(id)?.references.selected !== referenceId) this.editReferences(id, editor => ({ ...editor, selected: referenceId })) }
  /** Clears the one-shot added-reference selection intent after the grid consumes it so later remounts never jump back. */
  consumeAddedReference(id: string, seq: number): void {
    if (this.get(id)?.references.selectAdded?.seq === seq) this.editReferences(id, editor => ({ ...editor, selectAdded: undefined }))
  }
  /** Remove: asks first, in the section, about the selected reference (or the one named). */
  askRemoveReference(id: string, referenceId?: number): void {
    const state = this.get(id), model = state?.model
    const target = referenceId ?? state?.references.selected
    if (!this.canEditReferences(id) || model?.view !== 'project' || !model.references.some(reference => reference.id === target)) return
    this.editReferences(id, editor => ({ ...editor, adding: false, opened: editor.opened + 1, choice: undefined, removing: target, selected: target }))
  }
  /** Whether Remove applies: a reference is selected and a write can start. */
  canRemoveReference(id: string | undefined): boolean {
    const state = this.get(id), model = state?.model
    return this.canEditReferences(id) && model?.view === 'project' && model.references.some(reference => reference.id === state!.references.selected)
  }
  /** Add reference's confirm: one write, then the project is read again. */
  async confirmAddReference(id: string): Promise<void> {
    const state = this.get(id), model = state?.model, choice = state?.references.choice
    if (!state || model?.view !== 'project' || !choice || !this.canEditReferences(id) || alreadyReferenced(model, choice)) return
    await this.writeReference(id, { verb: 'addReference', folder: model.folder, project: model.name, type: choice.type, environmentFolder: choice.folder, environment: choice.environment },
      `Add the reference to ${referenceName(choice)}`, choice)
  }
  /** Remove's confirm. */
  async confirmRemoveReference(id: string): Promise<void> {
    const state = this.get(id), model = state?.model
    const reference = model?.view === 'project' ? model.references.find(item => item.id === state!.references.removing) : undefined
    if (!state || model?.view !== 'project' || !reference || !this.canEditReferences(id)) return
    await this.writeReference(id, { verb: 'removeReference', folder: model.folder, project: model.name, referenceId: reference.id }, `Remove the reference to ${referenceName(reference)}`)
  }
  private async writeReference(id: string, action: SsisAction, text: string, addedChoice?: ReferenceChoice): Promise<void> {
    const state = this.get(id)!
    const requestId = this.newId()
    this.editReferences(id, editor => ({ ...editor, adding: false, removing: undefined, choice: undefined, filter: '', selectAdded: undefined, writing: { requestId, text } }))
    let result: Awaited<ReturnType<VariaApi['executeSsis']>>
    try { result = await this.options.api.executeSsis({ connectionId: state.connectionId, requestId, action }) }
    catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    // A closed document drops the answer; the write itself was the server's to finish.
    if (this.disposed || this.get(id)?.references.writing?.requestId !== requestId) return
    const failed = result.ok ? result.value.error : { code: result.code ?? 'BACKEND_ERROR', message: result.error }
    const done: SsisExecuteResult | undefined = result.ok && !result.value.error ? result.value : undefined
    if (done && addedChoice) this.addedReferences.set(id, addedChoice)
    else this.addedReferences.delete(id)
    this.editReferences(id, editor => ({ ...editor, writing: undefined }))
    const toastMessage = done ? `${text}: done.` : failed?.message ?? 'The SSIS Catalog sent no answer.'
    this.options.notify?.({
      severity: done ? 'success' : failed?.code === 'CANCELLED' ? 'warning' : 'error',
      key: 'ssis.catalog.action',
      message: toastMessage
    })
    // Done or not, the list shows what the catalog holds now: a read that started during the write may have missed it, so it gives
    // way to a new one.
    const now = this.get(id)
    if (!now || now.gone || !this.live(now.connectionId)) return
    const prior = now.loading ? this.requests.get(id) : undefined
    if (prior) this.cancel([prior])
    void this.describe(id)
  }

  // --- Folders, Environments, Variables, Clone, and Parameter Bindings ----------------------------------------------------

  /** Why SSISDB catalog writes are read-only on this connection (SQL login on box server; Azure-SSIS IR editions 5 and 8 are allowed). */
  catalogReadOnly(id: string | undefined): string | undefined {
    const state = this.get(id), connection = state && this.live(state.connectionId)
    if (!connection) return undefined
    const principal = connection.authentication?.principal
    return principal?.provider === 'sqlserver' && principal.authentication === 'sql' && connection.engineEdition !== 5 && connection.engineEdition !== 8 ? catalogWriteReadOnlyReason : undefined
  }
  canWriteCatalog(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && !!state.model && !state.loading && !state.catalogEditor?.writing && !state.gone && !state.disconnected && this.canRefresh(id) && !this.catalogReadOnly(id)
  }
  private editCatalog(id: string, change: (editor: CatalogWriteEditor) => CatalogWriteEditor): void {
    const state = this.get(id)
    if (state) this.patch(id, { catalogEditor: change(state.catalogEditor ?? idleCatalogEditor) })
  }
  private scrubScriptPreviewAction(action: SsisAction | undefined): SsisAction | undefined {
    if (!action) return undefined
    if ((action.verb === 'createEnvironmentVariable' || action.verb === 'setEnvironmentVariableValue') && action.sensitive) {
      return action.value === '' ? action : { ...action, value: '' }
    }
    if (action.verb === 'setObjectParameterValue' && action.sensitive && action.valueType === 'V') {
      return action.value === '' ? action : { ...action, value: '' }
    }
    if (action.verb === 'cloneEnvironment' && action.variables.some(item => item.sensitive && item.value !== '')) {
      return {
        ...action,
        variables: action.variables.map(item => item.sensitive && item.value !== '' ? { ...item, value: '' } : item)
      }
    }
    return action
  }
  setScriptPreview(id: string, action: SsisAction | undefined, skippedSensitiveNames?: readonly string[]): void {
    const scrubbed = this.scrubScriptPreviewAction(action)
    const prev = this.get(id)?.catalogEditor ?? idleCatalogEditor
    const nextSkipped = skippedSensitiveNames?.length ? skippedSensitiveNames : undefined
    const sameAction = (prev.scriptAction === undefined && scrubbed === undefined)
      || (prev.scriptAction !== undefined && scrubbed !== undefined && JSON.stringify(prev.scriptAction) === JSON.stringify(scrubbed))
    const sameSkipped = (prev.skippedSensitiveNames === undefined && nextSkipped === undefined)
      || (prev.skippedSensitiveNames !== undefined && nextSkipped !== undefined
        && prev.skippedSensitiveNames.length === nextSkipped.length
        && prev.skippedSensitiveNames.every((item, idx) => item === nextSkipped[idx]))
    if (sameAction && sameSkipped) return
    this.editCatalog(id, editor => ({
      ...editor,
      ...scrubbed ? { scriptAction: scrubbed } : { scriptAction: undefined },
      ...nextSkipped ? { skippedSensitiveNames: nextSkipped } : { skippedSensitiveNames: undefined },
      scriptNotice: undefined
    }))
  }
  /** Updates non-secret Environment Variable / Clone Environment form drafts so they persist across tab switches. */
  updateEnvironmentDraft(id: string, change: (draft: SsisEnvironmentDraft) => SsisEnvironmentDraft): void {
    const current = this.get(id)?.catalogEditor?.envDraft ?? idleEnvironmentDraft
    const next = change(current)
    if (next === current) return
    const sanitized: SsisEnvironmentDraft = {
      ...next,
      newValue: next.newSensitive ? '' : next.newValue,
      editValue: next.panel.kind === 'editValue' && next.panel.sensitive ? '' : next.editValue,
      cloneVars: next.cloneVars.some(item => item.sensitive && item.value !== '')
        ? next.cloneVars.map(item => item.sensitive && item.value !== '' ? { ...item, value: '' } : item)
        : next.cloneVars
    }
    this.editCatalog(id, editor => ({ ...editor, envDraft: sanitized }))
  }
  dismissCatalogNotice(id: string): void {
    this.editCatalog(id, editor => ({ ...editor, notice: undefined }))
  }
  /** Opens a properties tab for `node` and queues an inline editor panel (e.g. New Folder, New Environment, Clone, Edit Binding). */
  openWithPanel(node: ExplorerMenuNode, panel: CatalogEditorPanelIntent): string {
    const id = this.open(node)
    this.requestPanel(id, panel)
    return id
  }
  /** Switches to the panel's section and marks the inline editor panel to open once the model is ready. */
  requestPanel(id: string, panel: CatalogEditorPanelIntent): void {
    const state = this.get(id)
    if (!state) return
    const section = panel === 'editBinding' ? 'parameters' : 'general'
    const hasSection = ssisDocumentSpecs[state.kind].sections.some(item => item.id === section)
    if (hasSection && state.frame.section !== section) {
      this.patch(id, { frame: { ...state.frame, section } })
    }
    this.editCatalog(id, editor => ({ ...editor, pendingPanel: panel }))
  }
  consumePendingPanel(id: string): void {
    if (this.get(id)?.catalogEditor?.pendingPanel !== undefined) {
      this.editCatalog(id, editor => ({ ...editor, pendingPanel: undefined }))
    }
  }
  canStopCatalogAction(id: string | undefined): boolean {
    const writing = this.get(id)?.catalogEditor?.writing
    return !!writing && !writing.stopping && !this.disposed && id !== undefined && this.requests.has(writeRequestKey(id))
  }
  /** Cancels an in-flight SSISDB catalog write (especially multi-step Clone Environment) via ssis.cancel. */
  stopCatalogAction(id: string): void {
    if (!this.canStopCatalogAction(id)) return
    const requestId = this.requests.get(writeRequestKey(id))
    if (!requestId) return
    this.editCatalog(id, editor => editor.writing?.requestId === requestId ? { ...editor, writing: { ...editor.writing, stopping: true } } : editor)
    this.cancel([requestId])
  }
  scriptText(id: string): string {
    const editor = this.get(id)?.catalogEditor
    if (!editor?.scriptAction) return ''
    return buildSsisCatalogActionScript(editor.scriptAction, editor.skippedSensitiveNames)
  }
  async deliverScript(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id)
    const text = this.scriptText(id)
    if (!state || !text || !this.options.files || !this.options.api.writeClipboardText || !this.options.documents.newQuery) return
    const safeName = (state.model?.name ?? state.target.name ?? 'SSISDB').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'SSISDB'
    const notice = await deliverScript(
      { destination, text, database: catalogDatabase, connectionId: state.connectionId, fileName: `SSIS-${safeName}.sql` },
      { documents: this.options.documents as DeliverScriptDeps['documents'], files: this.options.files, api: { writeClipboardText: this.options.api.writeClipboardText } }
    )
    if (this.get(id)) this.editCatalog(id, editor => ({ ...editor, scriptNotice: notice }))
  }
  /** Runs one SSISDB write action (folder, environment, variable, clone, parameter binding) through ssis.execute and reports per-step results. */
  async runCatalogAction(id: string, action: SsisAction, text: string): Promise<SsisExecuteResult | undefined> {
    const state = this.get(id)
    if (!state || !this.canWriteCatalog(id)) return undefined
    const requestId = this.newId()
    const writeKey = writeRequestKey(id)
    this.requests.set(writeKey, requestId)
    this.editCatalog(id, editor => ({ ...editor, writing: { requestId, verb: action.verb, text }, notice: undefined }))
    let result: Awaited<ReturnType<VariaApi['executeSsis']>>
    try { result = await this.options.api.executeSsis({ connectionId: state.connectionId, requestId, action }) }
    catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    if (this.requests.get(writeKey) === requestId) this.requests.delete(writeKey)
    if (this.disposed || this.get(id)?.catalogEditor?.writing?.requestId !== requestId) return undefined
    const executeResult: SsisExecuteResult | undefined = result.ok ? result.value : undefined
    const failed = result.ok ? result.value.error : { code: result.code ?? 'BACKEND_ERROR', message: result.error }
    const steps = executeResult?.steps
    const deletedSelf = !failed && action.verb === 'deleteEnvironment'
      && state.kind === 'ssisEnvironment'
      && state.target.ssisFolder === action.folder
      && state.target.name === action.environment
    const partialCloneTarget = failed && action.verb === 'cloneEnvironment' && steps?.[0]?.status === 'done'
      ? { folder: action.targetFolder, environment: action.targetEnvironment }
      : undefined
    const toastMessage = !failed
      ? (deletedSelf ? `Deleted environment ${action.folder}\\${action.environment}. Close this tab.` : `${text}: done.`)
      : failed.message
    const keepChipNotice = (steps?.length ?? 0) > 1 || !!partialCloneTarget
    const chipNotice: CatalogWriteNotice | undefined = keepChipNotice
      ? {
          tone: !failed ? 'success' : 'error',
          text: toastMessage,
          ...failed?.code ? { code: failed.code } : {},
          ...steps?.length ? { steps } : {},
          ...partialCloneTarget ? { partialCloneTarget } : {}
        }
      : undefined
    this.editCatalog(id, editor => ({
      ...editor,
      writing: undefined,
      notice: chipNotice
    }))
    this.options.notify?.({
      severity: !failed ? 'success' : failed.code === 'CANCELLED' ? 'warning' : 'error',
      key: 'ssis.catalog.action',
      message: toastMessage
    })
    if (explorerRefreshVerbs.has(action.verb) && (!failed || partialCloneTarget)) {
      try { this.options.refreshExplorer?.(state.connectionId, action.verb as ExplorerRefreshVerb) } catch (failure) { onUnexpectedError(failure) }
    }
    if (deletedSelf) {
      // Do not re-describe the environment we just deleted (that would surface a red NOT_FOUND error).
      this.patch(id, { gone: true, error: undefined })
      return executeResult
    }
    const now = this.get(id)
    if (!now || now.gone || !this.live(now.connectionId)) return executeResult
    const prior = now.loading ? this.requests.get(id) : undefined
    if (prior) this.cancel([prior])
    void this.describe(id)
    return executeResult
  }

  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }

  private provider(kind: SsisDocumentKind): CustomDocumentProvider & { canFollowTarget(id: string, targetId: string): boolean } {
    return {
      kind,
      // Read-only: there is never anything to save, so File › Save All passes it by.
      inSaveAll: false,
      save: async () => true,
      canClose: () => undefined,
      revision: () => 0,
      focus: id => this.options.focus?.(id),
      closed: id => this.closed(id),
      follows: () => false,
      canFollowTarget: (id, targetId) => this.canFollowTarget(id, targetId),
      coalesceTarget: (id, fromTargetId, toTargetId) => this.coalesceTarget(id, fromTargetId, toTargetId)
    }
  }
  private closed(id: string): void {
    const toCancel: string[] = []
    const readId = this.requests.get(id)
    if (readId) { this.requests.delete(id); toCancel.push(readId) }
    const writeId = this.requests.get(writeRequestKey(id))
    if (writeId) { this.requests.delete(writeRequestKey(id)); toCancel.push(writeId) }
    if (toCancel.length > 0) this.cancel(toCancel)
    this.addedReferences.delete(id)
    this.targetBindings.forget(id)
    const { [id]: _closed, ...rest } = this.getSnapshot().documents
    this.publish({ documents: rest })
  }

  /** Disconnect cancels reads and writes and keeps the last model. Only an exact-target document update can reattach it. */
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const disconnected = !this.live(state.connectionId) || !this.targetBindings.matchesConnection(state.id, state.connectionId) || this.options.documents.get(state.id)?.connectionId !== state.connectionId
      if (disconnected) {
        const toCancel: string[] = []
        const readId = this.requests.get(state.id)
        if (readId) { this.requests.delete(state.id); toCancel.push(readId) }
        const writeKey = writeRequestKey(state.id)
        const writeId = this.requests.get(writeKey)
        if (writeId) { this.requests.delete(writeKey); toCancel.push(writeId) }
        if (toCancel.length > 0) this.cancel(toCancel)
        if (readId || writeId) {
          this.patch(state.id, {
            ...readId ? { loading: false } : {},
            ...writeId && state.catalogEditor ? { catalogEditor: { ...state.catalogEditor, writing: undefined } } : {}
          })
        }
      }
      if (state.disconnected !== disconnected) this.patch(state.id, { disconnected })
    }
  }
  /** Reconnect moves the tab to the new connection (TargetService.retarget), and a disconnect clears it: read again on the new one. */
  private documentsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      const cancelDocRequests = (): { readonly read: boolean; readonly write: boolean } => {
        const toCancel: string[] = []
        const readId = this.requests.get(state.id)
        if (readId) { this.requests.delete(state.id); toCancel.push(readId) }
        const writeKey = writeRequestKey(state.id)
        const writeId = this.requests.get(writeKey)
        if (writeId) { this.requests.delete(writeKey); toCancel.push(writeId) }
        if (toCancel.length > 0) this.cancel(toCancel)
        return { read: !!readId, write: !!writeId }
      }
      if (connectionId === undefined || !this.targetBindings.matchesConnection(state.id, connectionId) || connectionId === state.connectionId) {
        if ((connectionId === undefined || !this.targetBindings.matchesConnection(state.id, connectionId)) && !state.disconnected) {
          const cancelled = cancelDocRequests()
          this.patch(state.id, {
            disconnected: true,
            loading: false,
            ...cancelled.write && state.catalogEditor ? { catalogEditor: { ...state.catalogEditor, writing: undefined } } : {}
          })
        }
        if (connectionId === state.connectionId && this.targetBindings.matchesConnection(state.id, connectionId) && this.live(connectionId) && state.disconnected) this.patch(state.id, { disconnected: false })
        continue
      }
      const cancelled = cancelDocRequests()
      const connection = this.live(connectionId)
      // The header names the connection it now reads on.
      this.patch(state.id, {
        connectionId,
        loading: false,
        disconnected: !connection,
        ...cancelled.write && state.catalogEditor ? { catalogEditor: { ...state.catalogEditor, writing: undefined } } : {},
        ...connection ? { serverLabel: connection.displayName || connection.server } : {}
      })
      this.refresh(state.id)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    this.cancel([...this.requests.values()])
    this.requests.clear()
    this.registrations.forEach(registration => registration.dispose())
    this.unsubscribe.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
  }

  private live(connectionId: string): LiveConnection | undefined {
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private patch(id: string, patch: Partial<SsisPropertiesState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SsisPropertiesState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
  }
  private put(state: SsisPropertiesState): void { this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } }) }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
