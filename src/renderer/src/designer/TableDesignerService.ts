import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import { actionLimits, unknownOutcomeMessage } from '../../../shared/actions/catalog.ts'
import type { ActionError, ActionExecuteResult } from '../../../shared/actions/schema.ts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { defaultNewType, defaultTableName, designerCaption, designerStrings, designerTableLabel, typeSpec } from '../../../shared/designer/catalog.ts'
import { decodeKeptDesignerState, encodeKeptDesignerState, keptDesignerText, type KeptDesignerRow } from '../../../shared/designer/kept.ts'
import { designProblems, tableNameProblem, type DesignProblem, type TableDesign, type TableDesignerModel } from '../../../shared/designer/schema.ts'
import { formatTypeText, identityAllowed, parseTypeText, type DesignType } from '../../../shared/designer/type-text.ts'
import type { Platform } from '../../../shared/commands/keybindings.ts'
import type { FolderId } from '../../../shared/explorer/catalog.ts'
import type { ExplorerNodeRef, ObjectRef } from '../../../shared/explorer/refs.ts'
import { ident } from '../../../shared/explorer/schema.ts'
import type { DesignerContextState, DesignerKeys } from '../core/contextkeys'
import { onUnexpectedError } from '../core/errors'
import type { NotificationService, ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { pressButton } from '../grid/selection'
import { gesturesFor } from '../core/gestures'
import type { ExplorerMenuNode } from '../menus/targets'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService, KeptCustomDocument } from '../services/documents'
import { liveConnectionOn, liveTargetConnection } from '../agent/kept-documents'
import type { QueryDocument } from '../documents'

/** A grid row: the column's name, the Data Type cell's text and the type it names (undefined while the text names none,
 *  with `typeError` saying why), Allow Nulls, and the identity's seed and increment as typed (blank means 1). `key` is
 *  stable while rows move, so the selection and the primary key follow their rows. */
export interface DesignerRow {
  readonly key: number
  readonly name: string
  readonly typeText: string
  readonly type?: DesignType
  readonly typeError?: string
  readonly allowNulls: boolean
  readonly identity?: { readonly seed: string; readonly increment: string }
}
export type DesignerColumn = 'name' | 'type' | 'nulls'
/** loading → ready (or loadFailed); Save: ready → saving → saved, or back to ready with an error. */
export type DesignerPhase = 'loading' | 'loadFailed' | 'ready' | 'saving' | 'saved'
export type DesignerPrompt =
  | { readonly kind: 'chooseName'; readonly value: string; readonly error?: string }
  | { readonly kind: 'script'; readonly text: string; readonly warnings: readonly string[] }
export interface DesignerState {
  readonly id: string
  readonly server: string
  readonly database: string
  /** The Tables folder it was opened from, which a successful save reloads. */
  readonly folderNodeId?: number
  readonly phase: DesignerPhase
  readonly model?: TableDesignerModel
  readonly name: string
  readonly schema: string
  /** The schema row whose Tables folder it was opened from (Group by Schema): the table starts there when the login may use it. */
  readonly folderSchema?: string
  /** Choose Name was answered: later saves keep the name (Properties changes it). */
  readonly nameChosen: boolean
  readonly rows: readonly DesignerRow[]
  /** Row keys in key order. */
  readonly primaryKey: readonly number[]
  /** Row keys of the selected rows. */
  readonly selected: readonly number[]
  readonly anchor?: number
  /** The current cell: a row index (rows.length is the empty last row) and a column. */
  readonly current: { readonly row: number; readonly column: DesignerColumn }
  readonly revision: number
  readonly dirty: boolean
  /** Why the last thing asked for did not happen: a notification, or the page itself when the database could not be read. */
  readonly error?: string
  /** A standing condition the toolbar's chip explains: the table exists already, or the design waits for its server. */
  readonly notice?: string
  readonly propertiesVisible: boolean
  readonly identityExpanded: boolean
  readonly order: 'categorized' | 'alphabetical'
  /** Column grid share of the designer vertical split (persisted across tab switches). */
  readonly split: number
  readonly prompt?: DesignerPrompt
  readonly scripting: boolean
  /** Reopened from hot exit or AutoRecover; follows its target on reconnect and refreshes database metadata in place. */
  readonly restored?: boolean
  /** Set when refreshing database metadata for a restored designer failed; cleared on Retry or disconnect. */
  readonly restoreFailed?: boolean
}
export interface DesignerSnapshot { readonly designers: Readonly<Record<string, DesignerState>> }

export interface TableDesignerServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'describeObject' | 'scriptObjectAction' | 'executeObjectAction' | 'cancelObjectActions'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'update' | 'setDirty' | 'activate' | 'getSnapshot' | 'subscribe'> & Partial<Pick<DocumentService, 'openKeptCustom'>>
  readonly files: { saveCopy(name: string, content: string): Promise<unknown> }
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly notices: Pick<NotificationService, 'notify' | 'dismissByKey'>
  readonly explorer: {
    reconcile(nodeId: number, options?: { readonly select?: ExplorerNodeRef }): void
    folderNode?(connectionId: string, owner: ObjectRef, folder: FolderId): number | undefined
  }
  /** Focuses a designer's grid (the app's DOM); tests leave it out. */
  readonly focus?: (id: string) => void
  /** False when the React shell is unavailable (e.g. after a render fault), so Choose Name never hangs a close. */
  readonly canPrompt?: () => boolean
  readonly newId?: () => string
}

/** One notification per designer: a new outcome takes the place of the last one. */
export const designerNoticeKey = (id: string) => `tableDesigner:${id}`
const error = (result: ApiResult<unknown>) => result.ok ? undefined : result.error
/** What Copy details says of a request that failed, beside its sentence. */
const failureReport = (result: ApiResult<{ readonly error?: ActionError }>, context: string): ToastInput['report'] =>
  result.ok ? { ...result.value.error ? { code: result.value.error.code } : {}, context } : { ...result.code ? { code: result.code } : {}, ...result.details ? { details: result.details } : {}, context }

/**
 * SSMS's Table Designer for a new table (New › Table…), one per document tab. The design lives here, in the renderer, so a
 * backend restart keeps it; the backend only describes the database, scripts the design and creates the table. It is the
 * DocumentService's provider for 'tableDesigner' documents: Save, the close prompt's revision and Stop come through it.
 * Failures are values in the snapshot; nothing throws into React.
 */
export class TableDesignerService extends SnapshotStore<DesignerSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'tableDesigner' as const
  readonly inSaveAll = true
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly unsubscribe: () => void
  private readonly contextStore = new (class extends SnapshotStore<DesignerContextState> { set(value: DesignerContextState) { this.publish(value) } clear() { this.clearListeners() } })({ byDocument: {}, saving: false })
  private readonly saving = new Map<string, Promise<boolean>>()
  /** The request each designer has in flight (describe, script or save), so Stop and a disconnect can cancel it. */
  private readonly requests = new Map<string, { readonly id: string; readonly kind: 'describe' | 'script' | 'save'; readonly connectionId?: string; dropped: boolean }>()
  private readonly prompts = new Map<string, (value: string | undefined) => void>()
  /** Each mounted grid's cell editor: commits what is typed in it, which Save and Generate Change Script read first. */
  private readonly editors = new Map<string, () => void>()
  /** Tracks which live connection id and attempt token are refreshing a restored designer's database metadata. */
  private readonly rereadOn = new Map<string, { readonly connectionId: string; readonly token: symbol }>()
  private tables = 0
  private rowKeys = 0
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: TableDesignerServiceOptions) {
    super({ designers: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.registration = options.documents.registerProvider(this)
    const follow = () => { try { this.connectionsChanged() } catch (failure) { onUnexpectedError(failure) } }
    const stopConnections = options.connections.subscribe(follow), stopDocuments = options.documents.subscribe(follow)
    this.unsubscribe = () => { stopConnections(); stopDocuments() }
  }

  /** The designers' context keys (activeDocumentIsDesigner, designerEditable, …). */
  get context(): ExternalStore<DesignerContextState> { return this.contextStore }
  get(id: string): DesignerState | undefined { return this.getSnapshot().designers[id] }

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /**
   * New › Table… on a Tables folder: the tab opens at once, loading, and the database is described. Below a schema row (Group
   * by Schema) the new table starts in that schema.
   */
  open(node: ExplorerMenuNode): string {
    if (this.disposed) throw new Error('The table designer is not available.')
    const owner = node.ref.type === 'folder' && node.ref.folder === 'tables' ? node.ref.owner : undefined
    const connection = this.options.connections.getSnapshot().find(item => item.id === node.connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    const database = owner?.kind === 'database' ? owner.name : owner?.kind === 'schema' ? owner.database : undefined
    if (!owner || !database || !owner.name) throw new Error('Select the Tables folder of a database in Object Explorer.')
    if (!connection) throw new Error('Connect to the server first.')
    const name = defaultTableName(++this.tables), schema = owner.kind === 'schema' ? owner.name : 'dbo'
    const document = this.options.documents.openCustom('tableDesigner', designerCaption(connection.server, database, schema, name), connection.id, database)
    this.targetBindings.bind(document.id, connection.id)
    const state: DesignerState = {
      id: document.id, server: connection.server, database, folderNodeId: node.id, phase: 'loading', name, schema, ...owner.kind === 'schema' ? { folderSchema: owner.name } : {}, nameChosen: false, rows: [], primaryKey: [], selected: [],
      current: { row: 0, column: 'name' }, revision: 0, dirty: false, propertiesVisible: false, identityExpanded: true, order: 'categorized', split: 0.55, scripting: false
    }
    this.put(state)
    void this.describe(document.id)
    return document.id
  }

  /** Follow a successful F2 rename without rebuilding the draft or its undo history. */
  databaseRenamed(connections: ReadonlySet<string>, database: string, newName: string): void {
    for (const state of Object.values(this.getSnapshot().designers)) {
      const { id } = state, connectionId = this.connectionOf(id)
      if (!connectionId || !connections.has(connectionId) || state.database !== database) continue
      this.dropScript(id)
      this.patch(id, { database: newName, folderNodeId: undefined, model: state.model && { ...state.model, database: newName } })
      this.options.documents.update(id, { database: newName, name: designerCaption(state.server, newName, state.schema, state.name) })
      const request = this.requests.get(id)
      if (request?.kind === 'describe' && this.live(id)) {
        this.requests.delete(id)
        this.cancel([request.id])
        if (state.restored) this.retryRestoredRefresh(id)
        else if (state.phase === 'loading') void this.describe(id)
      }
    }
  }

  private async describe(id: string): Promise<void> {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId) return
    const requestId = this.begin(id, 'describe')
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'tableDesigner', target: { kind: 'database', name: state.database } }))
    if (!this.end(id, requestId)) return
    const model = result.ok ? result.value.tableDesigner : undefined
    if (!model) {
      this.patch(id, { phase: 'loadFailed', error: (result.ok ? result.value.error?.message : error(result)) ?? designerStrings.loadFailed })
      return
    }
    const folderSchema = state.folderSchema !== undefined && model.schemas.includes(state.folderSchema) ? state.folderSchema : undefined
    this.patch(id, { phase: 'ready', model, schema: folderSchema ?? model.defaultSchema })
    this.caption(id)
  }

  // --- Editing -----------------------------------------------------------------------------------------------------------

  /** Whether the designer takes edits now: loaded, and not saving or saved. */
  canEdit(id: string): boolean { return this.get(id)?.phase === 'ready' }
  /** Whether Save and Generate Change Script can run: editable, and its server connected. */
  canSubmit(id: string): boolean { return this.canEdit(id) && this.live(id) }

  /** Types into a cell. The empty last row's name adds a column (nchar(10), Allow Nulls checked). `raw` keeps the Data Type
   *  text as typed (Column Properties' field, which changes with every key), rather than rewriting it in SSMS's form. */
  setCell(id: string, rowIndex: number, column: 'name' | 'type', value: string, raw = false): void {
    const state = this.get(id)
    if (!state || !this.canEdit(id)) return
    if (rowIndex >= state.rows.length) {
      if (column !== 'name' || value === '') return
      this.edit(id, { rows: [...state.rows, this.newRow(value)] })
      return
    }
    const row = state.rows[rowIndex]
    if (column === 'name' ? value === row.name : value === row.typeText) return
    if (column === 'name') {
      const typed = row.typeText === '' && value !== '' ? this.typed(formatTypeText(defaultNewType)) : {}
      this.replaceRow(id, rowIndex, { ...row, ...typed, name: value })
    } else {
      const typed = this.typed(value, state.model?.band)
      this.replaceRow(id, rowIndex, { ...row, ...typed, ...raw ? { typeText: value } : {} })
    }
  }
  toggleNulls(id: string, rowIndex: number): void {
    const state = this.get(id), row = state?.rows[rowIndex]
    if (!state || !row || !this.canEdit(id) || this.nullsLocked(state, row)) return
    this.replaceRow(id, rowIndex, { ...row, allowNulls: !row.allowNulls })
  }
  /** A primary key or identity column never allows nulls, so its Allow Nulls is greyed. */
  nullsLocked(state: DesignerState, row: DesignerRow): boolean { return state.primaryKey.includes(row.key) || !!row.identity }
  /** Moves the current cell and ends any earlier row selection, also when the cell is already current. keepSelection
   *  leaves the selected rows alone, for a press that opens the menu on one of them. */
  setCurrent(id: string, row: number, column: DesignerColumn, keepSelection = false): void {
    const state = this.get(id)
    if (!state) return
    const index = Math.max(0, Math.min(row, state.rows.length))
    const clear = !keepSelection && (state.selected.length > 0 || state.anchor !== undefined)
    if (state.current.row === index && state.current.column === column && !clear) return
    this.patch(id, { current: { row: index, column }, ...clear ? { selected: [], anchor: undefined } : {} })
  }
  /** A click on a row selector: one row, Ctrl/⌘ toggles it, Shift extends from the last one chosen. */
  select(id: string, rowIndex: number, mode: 'single' | 'toggle' | 'range' = 'single'): void {
    const state = this.get(id)
    if (!state) return
    const row = state.rows[rowIndex]
    if (!row) { this.patch(id, { selected: [], anchor: undefined, current: { row: state.rows.length, column: state.current.column } }); return }
    const anchorIndex = state.rows.findIndex(item => item.key === state.anchor)
    let selected: number[]
    if (mode === 'toggle') selected = state.selected.includes(row.key) ? state.selected.filter(key => key !== row.key) : [...state.selected, row.key]
    else if (mode === 'range' && anchorIndex >= 0) {
      const [from, to] = anchorIndex < rowIndex ? [anchorIndex, rowIndex] : [rowIndex, anchorIndex]
      selected = state.rows.slice(from, to + 1).map(item => item.key)
    } else selected = [row.key]
    this.patch(id, { selected, anchor: mode === 'range' && anchorIndex >= 0 ? state.anchor : row.key, current: { row: rowIndex, column: state.current.column } })
  }
  /** The rows selected, else the current row: what the key and column commands act on. */
  private targets(state: DesignerState): DesignerRow[] {
    const chosen = state.rows.filter(row => state.selected.includes(row.key))
    return chosen.length ? chosen : state.rows[state.current.row] ? [state.rows[state.current.row]] : []
  }
  /** SSMS's Set Primary Key: the selected columns become the key, in row order, and stop allowing nulls. */
  setPrimaryKey(id: string): void {
    this.commitEditor(id)
    const state = this.get(id)
    if (!state || !this.canEdit(id)) return
    const chosen = this.targets(state).filter(row => row.name !== '' || row.typeText !== '')
    if (!chosen.length) return
    const keys = new Set(chosen.map(row => row.key))
    this.edit(id, { primaryKey: state.rows.filter(row => keys.has(row.key)).map(row => row.key), rows: state.rows.map(row => keys.has(row.key) ? { ...row, allowNulls: false } : row) })
  }
  /** Remove Primary Key: the table has no key; Allow Nulls stays as it was and can change again. */
  removePrimaryKey(id: string): void {
    this.commitEditor(id)
    if (this.get(id)?.primaryKey.length && this.canEdit(id)) this.edit(id, { primaryKey: [] })
  }
  /** Insert Column: an empty row above the current one; it becomes a column once it has a name. */
  insertColumn(id: string): void {
    this.commitEditor(id)
    const state = this.get(id)
    if (!state || !this.canEdit(id)) return
    const at = Math.min(state.current.row, state.rows.length)
    const row: DesignerRow = { key: ++this.rowKeys, name: '', typeText: '', allowNulls: true }
    this.edit(id, { rows: [...state.rows.slice(0, at), row, ...state.rows.slice(at)], selected: [row.key], anchor: row.key, current: { row: at, column: 'name' } })
  }
  /** Delete Column: the selected rows, and their place in the key. */
  deleteColumns(id: string): void {
    this.commitEditor(id)
    const state = this.get(id)
    if (!state || !this.canEdit(id)) return
    const gone = new Set(this.targets(state).map(row => row.key))
    if (!gone.size) return
    const rows = state.rows.filter(row => !gone.has(row.key))
    this.edit(id, { rows, primaryKey: state.primaryKey.filter(key => !gone.has(key)), selected: [], anchor: undefined, current: { row: Math.min(state.current.row, rows.length), column: state.current.column } })
  }
  /** Column Properties: (Name), Allow Nulls, Data Type, Length, Precision, Scale, (Is Identity), Identity Increment and Seed. */
  setColumnProperty(id: string, rowIndex: number, property: 'name' | 'allowNulls' | 'dataType' | 'length' | 'precision' | 'scale' | 'isIdentity' | 'identityIncrement' | 'identitySeed', value: string): void {
    const state = this.get(id), row = state?.rows[rowIndex]
    if (!state || !row || !this.canEdit(id)) return
    switch (property) {
      case 'name': return this.setCell(id, rowIndex, 'name', value)
      case 'dataType': return this.setCell(id, rowIndex, 'type', value, true)
      case 'allowNulls':
        if (!this.nullsLocked(state, row) && (value === 'Yes') !== row.allowNulls) this.replaceRow(id, rowIndex, { ...row, allowNulls: value === 'Yes' })
        return
      case 'length': case 'precision': case 'scale': {
        const system = row.type?.system ?? /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(row.typeText)?.[1]?.toLowerCase()
        const spec = system ? typeSpec(system) : undefined
        if (!spec) return
        if (property === 'length' && spec.params !== 'length' && spec.params !== 'nlength') return
        if (property === 'precision' && spec.params !== 'precisionScale') return
        if (property === 'scale' && spec.params !== 'precisionScale' && spec.params !== 'scale') return
        let text: string
        if (spec.params === 'precisionScale') {
          const inside = /\(([^)]*)\)?\s*$/.exec(row.typeText)?.[1]?.split(',') ?? []
          const precision = property === 'precision' ? value : row.type ? String(row.type.precision ?? spec.precision ?? '') : (inside[0] ?? '').trim()
          const scale = property === 'scale' ? value : row.type ? String(row.type.scale ?? spec.scale ?? 0) : inside.length > 1 ? inside[1].trim() : String(spec.scale ?? 0)
          text = `${spec.name}(${precision}, ${scale})`
        } else {
          text = `${spec.name}(${value})`
        }
        this.replaceRow(id, rowIndex, { ...row, ...this.typed(text, state.model?.band) })
        return
      }
      case 'isIdentity': {
        const on = value === 'Yes'
        if (on === !!row.identity) return
        // As SSMS does, an identity column stops allowing nulls; only one column of a table is the identity.
        const rows = state.rows.map((item, index) => index === rowIndex ? on ? { ...item, identity: { seed: '1', increment: '1' }, allowNulls: false } : { ...item, identity: undefined }
          : on && item.identity ? { ...item, identity: undefined } : item)
        this.edit(id, { rows })
        return
      }
      case 'identityIncrement': case 'identitySeed':
        if (row.identity) this.replaceRow(id, rowIndex, { ...row, identity: { ...row.identity, [property === 'identitySeed' ? 'seed' : 'increment']: value.trim() } })
        return
    }
  }
  /** The Properties window's Name and Schema. */
  setTableProperty(id: string, property: 'tableName' | 'schema', value: string): void {
    const state = this.get(id)
    if (!state || !this.canEdit(id)) return
    if (property === 'tableName' && value !== state.name) this.edit(id, { name: value })
    if (property === 'schema' && value !== state.schema) this.edit(id, { schema: value })
    this.caption(id)
  }
  toggleProperties(id: string): void { const state = this.get(id); if (state) this.patch(id, { propertiesVisible: !state.propertiesVisible }) }
  toggleIdentity(id: string): void { const state = this.get(id); if (state) this.patch(id, { identityExpanded: !state.identityExpanded }) }
  setOrder(id: string, order: DesignerState['order']): void { if (this.get(id)) this.patch(id, { order }) }
  setSplit(id: string, ratio: number): void {
    const state = this.get(id)
    if (!state || !Number.isFinite(ratio)) return
    const split = Math.min(0.85, Math.max(0.15, ratio))
    if (state.split !== split) this.patch(id, { split })
  }
  /** Retries refreshing database metadata for a restored designer after a transient failure. */
  retryRestoredRefresh(id: string): void {
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state?.restored || state.phase !== 'ready' || !connectionId || !this.live(id) || this.requests.has(id)) return
    const token = Symbol('reread')
    this.rereadOn.set(id, { connectionId, token })
    this.patch(id, { restoreFailed: undefined, error: undefined })
    void this.refreshRestoredModel(id, connectionId, token)
  }
  dismissError(id: string): void { if (this.get(id)?.error) this.patch(id, { error: undefined }) }

  // --- The design --------------------------------------------------------------------------------------------------------

  /** The rows that are columns: an empty inserted row (no name, no type) is not one. */
  static columnRows(state: Pick<DesignerState, 'rows'>): readonly DesignerRow[] { return state.rows.filter(row => row.name !== '' || row.typeText !== '') }
  /** The design Save sends, and each problem with the row index it is about. */
  static design(state: Pick<DesignerState, 'rows' | 'schema' | 'name' | 'primaryKey' | 'model'>): { readonly design: TableDesign; readonly problems: readonly (DesignProblem & { readonly row?: number })[] } {
    const rows = TableDesignerService.columnRows(state)
    const design: TableDesign = {
      schema: state.schema, name: state.name, primaryKey: state.primaryKey.map(key => rows.findIndex(row => row.key === key)).filter(index => index >= 0),
      columns: rows.map(row => ({
        name: row.name, type: row.type ?? { system: row.typeText }, allowNulls: row.allowNulls,
        // A blank seed or increment means 1, as in SSMS.
        ...row.identity ? { identity: { seed: row.identity.seed || '1', increment: row.identity.increment || '1' } } : {}
      }))
    }
    const rowOf = (column: number | undefined) => column === undefined ? undefined : state.rows.indexOf(rows[column])
    const typeProblems = rows.flatMap((row, column) => row.typeError ? [{ column, property: 'dataType' as const, message: row.typeError }] : [])
    const problems = [...typeProblems, ...designProblems(design, state.model?.band).filter(problem => !(problem.property === 'dataType' && rows[problem.column ?? -1]?.typeError))]
      .sort((a, b) => (a.column ?? -1) - (b.column ?? -1))
      .map(problem => ({ ...problem, row: rowOf(problem.column) }))
    return { design, problems }
  }

  // --- Save, script and Stop ---------------------------------------------------------------------------------------------

  /** File › Save: one at a time per designer (a second Save waits for the first); never re-sent. */
  save(id: string): Promise<boolean> {
    const running = this.saving.get(id)
    if (running) return running
    const promise = this.runSave(id).catch(failure => { onUnexpectedError(failure); return false }).finally(() => { this.saving.delete(id); this.publishContext() })
    this.saving.set(id, promise)
    return promise
  }
  private async runSave(id: string): Promise<boolean> {
    this.commitEditor(id)
    let state = this.get(id)
    if (!state) return false
    if (state.phase === 'saved') return true
    if (state.phase !== 'ready') return false
    // Save takes ownership of the prompt and request slot from any in-flight Generate Change Script or open script dialog.
    this.dropScript(id)
    if (!this.live(id)) { this.patch(id, { error: designerStrings.disconnected }); return false }
    if (!this.refuse(id)) return false
    if (!state.nameChosen) {
      const chosen = await this.ask(id, state.name)
      state = this.get(id)
      if (chosen === undefined || !state || state.phase !== 'ready') return false
      this.patch(id, { name: chosen, nameChosen: true })
      this.caption(id)
      if (!this.refuse(id)) return false
      state = this.get(id)!
    }
    const connectionId = this.connectionOf(id)
    if (!connectionId || !this.live(id)) { this.patch(id, { error: designerStrings.disconnected }); return false }
    const { design } = TableDesignerService.design(state)
    const requestId = this.begin(id, 'save'), request = this.requests.get(id)
    this.patch(id, { phase: 'saving', error: undefined, notice: undefined })
    const result = await this.call(() => this.options.api.executeObjectAction({ action: 'createTable', connectionId, requestId, target: { kind: 'database', name: state.database }, design }))
    if (this.requests.get(id)?.id === requestId) this.requests.delete(id)
    // A disconnect while it ran has already said the outcome is unknown.
    if (this.disposed || !this.get(id) || request?.dropped) return false
    if (this.connectionOf(id) !== connectionId || !this.live(id)) {
      this.patch(id, { phase: 'ready', error: unknownOutcomeMessage }, failureReport(result, designerStrings.savingContext))
      return false
    }
    const value: ActionExecuteResult | undefined = result.ok ? result.value : undefined
    if (value && !value.error) {
      const label = `${design.schema}.${design.name}`
      this.patch(id, { phase: 'saved', dirty: false, error: undefined, notice: designerStrings.savedDetail(label), selected: [], anchor: undefined })
      this.options.notices.notify({ severity: 'success', key: designerNoticeKey(id), message: designerStrings.saved(label) })
      this.options.documents.setDirty(id, false)
      const current = this.get(id)
      if (!current) return true
      const folderNodeId = this.resolveFolderNodeId(connectionId, current, design.schema)
      if (folderNodeId !== undefined) {
        try { this.options.explorer.reconcile(folderNodeId, { select: { type: 'object', object: { kind: 'table', database: current.database, schema: design.schema, name: design.name } } }) }
        catch (failure) { onUnexpectedError(failure) }
      }
      return true
    }
    const message = value?.error?.code === 'CANCELLED' ? designerStrings.stopped
      : !result.ok && result.code === 'CANCELLED' ? designerStrings.stoppedUnknown
        : !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST') ? unknownOutcomeMessage
          : value?.error?.message ?? error(result) ?? 'The table could not be saved.'
    // The preflight's refusal of a column (a name the catalog collation finds used twice) makes its name cell current.
    const row = value?.error?.column === undefined ? -1 : state.rows.indexOf(TableDesignerService.columnRows(state)[value.error.column])
    this.show(id)
    this.patch(id, { phase: 'ready', error: message, ...row >= 0 ? { current: { row, column: 'name' as const }, selected: [], anchor: undefined } : {} }, failureReport(result, designerStrings.savingContext))
    if (row >= 0) this.options.focus?.(id)
    return false
  }
  /** The first problem refuses Save or Generate Change Script: it shows, and its cell becomes current. */
  private refuse(id: string): boolean {
    const state = this.get(id)
    if (!state) return false
    if (!TableDesignerService.columnRows(state).length) { this.show(id); this.patch(id, { error: designerStrings.noColumns }); return false }
    const first = TableDesignerService.design(state).problems[0]
    if (!first) return true
    const column: DesignerColumn = first.property === 'dataType' || first.property === 'identity' ? 'type' : first.property === 'allowNulls' ? 'nulls' : 'name'
    this.show(id)
    this.patch(id, { error: first.message, ...first.row !== undefined ? { current: { row: first.row, column }, selected: [], anchor: undefined } : {}, ...first.property === 'tableName' || first.property === 'schema' ? { propertiesVisible: true } : {} })
    this.options.focus?.(id)
    return false
  }
  /** Generate Change Script…: the script Save would run, in SSMS's Save Change Script dialog. */
  async generateScript(id: string): Promise<void> {
    if (this.canEdit(id) && !this.get(id)?.scripting && !this.saving.has(id)) this.commitEditor(id)
    const state = this.get(id), connectionId = this.connectionOf(id)
    if (!state || !connectionId || !this.canEdit(id) || state.scripting || this.saving.has(id) || state.prompt) return
    if (!this.live(id)) { this.patch(id, { error: designerStrings.disconnected }); return }
    if (!this.refuse(id)) return
    const { design } = TableDesignerService.design(state)
    const requestId = this.begin(id, 'script')
    this.patch(id, { scripting: true, error: undefined })
    const result = await this.call(() => this.options.api.scriptObjectAction({ action: 'createTable', connectionId, requestId, target: { kind: 'database', name: state.database }, design }))
    if (!this.end(id, requestId) || this.saving.has(id) || this.prompts.has(id)) {
      if (this.requests.get(id)?.kind !== 'script') this.patch(id, { scripting: false })
      return
    }
    const text = result.ok ? result.value.text : undefined
    if (text === undefined) { this.patch(id, { scripting: false, error: (result.ok ? result.value.error?.message : error(result)) ?? 'No script was produced.' }, failureReport(result, designerStrings.scriptingContext)); return }
    this.patch(id, { scripting: false, prompt: { kind: 'script', text, warnings: result.ok ? result.value.warnings : [] } })
  }
  private dropScript(id: string): void {
    const request = this.requests.get(id)
    const clearingRequest = request?.kind === 'script' && !request.dropped
    if (clearingRequest) {
      request.dropped = true
      this.requests.delete(id)
      this.cancel([request.id])
    }
    const clearingPrompt = this.get(id)?.prompt?.kind === 'script'
    if (clearingRequest || clearingPrompt) {
      this.patch(id, { ...clearingRequest ? { scripting: false } : {}, ...clearingPrompt ? { prompt: undefined } : {} })
    }
  }
  /** Save Change Script's Yes (save it to a file the user picks) or No. */
  async answerScript(id: string, save: boolean): Promise<void> {
    const state = this.get(id), prompt = state?.prompt
    if (!state || prompt?.kind !== 'script') return
    this.patch(id, { prompt: undefined })
    this.options.focus?.(id)
    if (!save) return
    try {
      await this.options.files.saveCopy(`${state.name}.sql`, prompt.text)
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'The change script could not be saved.'
      this.patch(id, { error: message }, { context: designerStrings.scriptingContext })
    }
  }
  /** Choose Name's OK (with the name) or Cancel (undefined). A name that is not a sysname keeps the dialog open. */
  answerName(id: string, value: string | undefined): void {
    const state = this.get(id), resolve = this.prompts.get(id)
    if (!state || state.prompt?.kind !== 'chooseName' || !resolve) return
    if (value !== undefined) {
      const parsed = ident.safeParse(value)
      const problem = value === '' ? 'Enter a name for the table.' : !parsed.success ? parsed.error.issues[0]?.message ?? 'The name is not valid.' : tableNameProblem(value)
      if (problem) { this.patch(id, { prompt: { kind: 'chooseName', value, error: problem } }); return }
    }
    this.prompts.delete(id)
    this.patch(id, { prompt: undefined })
    this.options.focus?.(id)
    resolve(value)
  }
  /** Resolves every pending React-UI prompt as Cancel so a close after a shell render fault never hangs on Choose Name. */
  cancelPrompts(): void {
    const pending = [...this.prompts]
    this.prompts.clear()
    for (const [id, resolve] of pending) {
      if (this.get(id)?.prompt) this.patch(id, { prompt: undefined })
      resolve(undefined)
    }
  }
  private ask(id: string, value: string): Promise<string | undefined> {
    if (this.options.canPrompt && !this.options.canPrompt()) return Promise.resolve(undefined)
    return new Promise(resolve => {
      this.prompts.get(id)?.(undefined)
      this.prompts.set(id, resolve)
      this.patch(id, { prompt: { kind: 'chooseName', value } })
      this.show(id)
    })
  }
  /** Stop: cancels the designer's save in SQL Server (the active one, else every one saving). */
  stop(id?: string): void {
    const ids = id && this.requests.get(id)?.kind === 'save' ? [id] : [...this.requests].filter(([, request]) => request.kind === 'save').map(([key]) => key)
    this.cancel(ids.flatMap(key => { const request = this.requests.get(key); return request ? [request.id] : [] }))
  }
  get anySaving(): boolean { return [...this.requests.values()].some(request => request.kind === 'save') }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  canClose(id: string): string | undefined { return this.get(id)?.phase === 'saving' ? designerStrings.saving : undefined }
  revision(id: string): number { return this.get(id)?.revision ?? 0 }
  focus(id: string): void { this.options.focus?.(id) }
  /** Legacy server-name reassociation is refused; reconnect callers must supply durable identity. */
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }
  rebindKeptTarget(id: string, connectionId: string, targetId: string): boolean {
    const state = this.get(id)
    if (this.disposed || !state?.restored || this.live(id)) return false
    const connection = liveTargetConnection(this.options.connections, this.options.targetIdOf, connectionId, targetId)
    if (!connection) return false
    this.targetBindings.bindTarget(id, targetId)
    this.rereadOn.delete(id)
    if (state.server !== connection.server) {
      this.patch(id, { server: connection.server, notice: keptDesignerText.restored(connection.server), restoreFailed: undefined })
      this.caption(id)
    } else if (state.restoreFailed) {
      this.patch(id, { restoreFailed: undefined })
    }
    return true
  }
  /** Hot exit and AutoRecover: keeps a dirty editable table design as bounded JSON (no secrets). */
  keep(id: string): string | undefined {
    const state = this.get(id)
    if (!state || !state.dirty || state.phase !== 'ready') return undefined
    const rows: KeptDesignerRow[] = state.rows.map(row => ({
      name: row.name,
      typeText: row.typeText,
      allowNulls: row.allowNulls,
      ...row.identity ? { identity: { seed: row.identity.seed, increment: row.identity.increment } } : {}
    }))
    const primaryKey = state.primaryKey.map(key => state.rows.findIndex(row => row.key === key)).filter(index => index >= 0)
    return encodeKeptDesignerState({
      version: 1,
      kind: 'tableDesigner',
      server: state.server,
      database: state.database,
      schema: state.schema,
      ...state.folderSchema ? { folderSchema: state.folderSchema } : {},
      name: state.name,
      nameChosen: state.nameChosen,
      rows,
      primaryKey,
      propertiesVisible: state.propertiesVisible,
      identityExpanded: state.identityExpanded,
      order: state.order,
      ...state.model ? { model: state.model } : {}
    })
  }
  /** Reopens a kept table designer draft disconnected on its target, ready to edit and save once connected. */
  reopenKept(kept: KeptCustomDocument): QueryDocument {
    if (this.disposed || !this.options.documents.openKeptCustom) throw new Error(keptDesignerText.unreadable(kept.name))
    const decoded = decodeKeptDesignerState(kept.state)
    if (!decoded) throw new Error(keptDesignerText.unreadable(kept.name))
    const rows: DesignerRow[] = decoded.rows.map(row => {
      const key = ++this.rowKeys
      if (row.name === '' && row.typeText === '') return { key, name: '', typeText: '', allowNulls: row.allowNulls }
      return {
        key,
        name: row.name,
        allowNulls: row.allowNulls,
        ...this.typed(row.typeText, decoded.model?.band),
        ...row.identity ? { identity: { seed: row.identity.seed, increment: row.identity.increment } } : {}
      }
    })
    const primaryKey = decoded.primaryKey.map(index => rows[index]?.key).filter((key): key is number => key !== undefined)
    const live = liveConnectionOn(this.options.connections, this.options.targetIdOf, kept.targetId)
    const server = live ? live.server : decoded.server
    const document = this.options.documents.openKeptCustom('tableDesigner', designerCaption(server, decoded.database, decoded.schema, decoded.name), decoded.database, kept.targetId, kept.replaceId)
    if (kept.targetId) this.targetBindings.bindTarget(document.id, kept.targetId)
    const state: DesignerState = {
      id: document.id,
      server,
      database: decoded.database,
      phase: 'ready',
      ...decoded.model ? { model: decoded.model } : {},
      name: decoded.name,
      schema: decoded.schema,
      ...decoded.folderSchema ? { folderSchema: decoded.folderSchema } : {},
      nameChosen: decoded.nameChosen,
      rows,
      primaryKey,
      selected: [],
      current: { row: 0, column: 'name' },
      revision: 1,
      dirty: true,
      notice: keptDesignerText.restored(server),
      propertiesVisible: decoded.propertiesVisible ?? false,
      identityExpanded: decoded.identityExpanded ?? true,
      order: decoded.order ?? 'categorized',
      split: 0.55,
      scripting: false,
      restored: true
    }
    this.put(state)
    this.options.documents.setDirty(document.id, true)
    if (live) this.options.documents.update(document.id, { connectionId: live.id })
    return document
  }
  attachesOnReconnect(id: string): boolean { return !!this.get(id)?.restored }
  /** The grid's cell editor registers here while it is mounted. */
  registerEditor(id: string, commit: () => void): Disposable {
    this.editors.set(id, commit)
    return { dispose: () => { if (this.editors.get(id) === commit) this.editors.delete(id) } }
  }
  private commitEditor(id: string): void {
    try { this.editors.get(id)?.() } catch (failure) { onUnexpectedError(failure) }
  }
  closed(id: string): void {
    this.targetBindings.forget(id)
    this.rereadOn.delete(id)
    const request = this.requests.get(id)
    if (request) { this.requests.delete(id); this.cancel([request.id]) }
    this.prompts.get(id)?.(undefined)
    this.prompts.delete(id)
    this.editors.delete(id)
    if (this.get(id)?.error !== undefined) this.options.notices.dismissByKey(designerNoticeKey(id), { silent: true })
    this.publish({ designers: Object.fromEntries(Object.entries(this.getSnapshot().designers).filter(([key]) => key !== id)) })
    this.publishContext()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.targetBindings.clear()
    this.rereadOn.clear()
    for (const resolve of this.prompts.values()) resolve(undefined)
    this.prompts.clear()
    this.cancel([...this.requests.values()].map(request => request.id))
    this.requests.clear()
    this.registration.dispose()
    this.unsubscribe()
    this.clearListeners()
    this.contextStore.clear()
  }

  // --- Internals ---------------------------------------------------------------------------------------------------------

  private newRow(name: string): DesignerRow { return { key: ++this.rowKeys, name, allowNulls: true, ...this.typed(formatTypeText(defaultNewType)) } }
  private typed(text: string, band?: number): Pick<DesignerRow, 'typeText' | 'type' | 'typeError'> {
    if (text.trim() === '') return { typeText: '', type: undefined, typeError: 'Choose a data type.' }
    const parsed = parseTypeText(text, band)
    return 'type' in parsed ? { typeText: formatTypeText(parsed.type), type: parsed.type, typeError: undefined } : { typeText: text, type: undefined, typeError: parsed.problem }
  }
  private replaceRow(id: string, index: number, row: DesignerRow): void {
    const state = this.get(id)
    if (!state) return
    // A type that cannot be an identity drops it, as SSMS greys (Is Identity) for it.
    const next = row.identity && row.type && !identityAllowed(row.type) ? { ...row, identity: undefined } : row
    this.edit(id, { rows: state.rows.map((item, at) => at === index ? next : item) })
  }
  /** An edit: the revision moves and the designer is dirty (the empty last row alone never is). */
  private edit(id: string, patch: Partial<DesignerState>): void {
    const state = this.get(id)
    if (!state) return
    this.patch(id, { ...patch, revision: state.revision + 1, dirty: true, error: undefined })
    this.options.documents.setDirty(id, true)
  }
  /** `report` is what Copy details adds to a failed request's error. */
  private patch(id: string, patch: Partial<DesignerState>, report?: ToastInput['report'], actions?: ToastInput['actions']): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as DesignerState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next)
    if ('error' in patch) this.noticeError(state, next, report, actions)
  }
  /** An error shows as a notification, over the grid rather than above it, for as long as it stands. It always names its table:
   *  it stays when the person moves to another tab, and several can wait. */
  private noticeError(before: DesignerState, now: DesignerState, report?: ToastInput['report'], actions?: ToastInput['actions']): void {
    const key = designerNoticeKey(now.id)
    // The page says itself why it has no design to show.
    if (now.error === undefined || now.phase === 'loadFailed') {
      if (before.error !== undefined) this.options.notices.dismissByKey(key, { silent: true })
      return
    }
    // A Stop is the person's own, not a failure; only one whose outcome is known may leave by itself.
    const stopped = now.error === designerStrings.stopped
    this.options.notices.notify({
      severity: stopped || now.error === designerStrings.stoppedUnknown ? 'warning' : 'error', key, autoHide: stopped,
      message: `${designerTableLabel(now.schema, now.name, 'Unnamed table')}: ${now.error}`, ...report ? { report } : {}, ...actions ? { actions } : {}, onDismiss: () => this.dismissError(now.id)
    })
  }
  private put(state: DesignerState): void {
    this.publish({ designers: { ...this.getSnapshot().designers, [state.id]: state } })
    this.publishContext()
  }
  /** Only the active designer renders: Save All and the close prompts save designers in the background, and one that
   *  needs the user (Choose Name, a problem, a failure) comes forward rather than waiting unseen while they hold the task. */
  private show(id: string): void { if (this.options.documents.getSnapshot().activeId !== id) this.options.documents.activate(id) }
  private caption(id: string): void {
    const state = this.get(id)
    if (state) this.options.documents.update(id, { name: designerCaption(state.server, state.database, state.schema, state.name) })
  }
  private publishContext(): void {
    if (this.disposed) return
    const byDocument: Record<string, DesignerKeys> = {}
    for (const state of Object.values(this.getSnapshot().designers)) {
      const targets = this.targets(state)
      byDocument[state.id] = {
        editable: state.phase === 'ready', rowSelected: targets.length > 0,
        keyRemovable: targets.length > 0 && targets.every(row => state.primaryKey.includes(row.key))
      }
    }
    const saving = this.anySaving
    const current = this.contextStore.getSnapshot()
    const same = current.saving === saving
      && Object.keys(byDocument).length === Object.keys(current.byDocument).length
      && Object.entries(byDocument).every(([id, keys]) => {
        const was = current.byDocument[id]
        return !!was && was.editable === keys.editable && was.rowSelected === keys.rowSelected && was.keyRemovable === keys.keyRemovable
      })
    if (!same) this.contextStore.set({ byDocument, saving })
  }
  private resolveFolderNodeId(connectionId: string, state: DesignerState, schema: string): number | undefined {
    const explorer = this.options.explorer
    if (!explorer.folderNode) return state.folderNodeId
    if (state.folderSchema) {
      const bySchema = explorer.folderNode(connectionId, { kind: 'schema', database: state.database, name: schema }, 'tables')
        ?? (schema !== state.folderSchema ? explorer.folderNode(connectionId, { kind: 'schema', database: state.database, name: state.folderSchema }, 'tables') : undefined)
      if (bySchema !== undefined) return bySchema
    }
    return explorer.folderNode(connectionId, { kind: 'database', name: state.database }, 'tables')
      ?? (state.folderSchema ? undefined : explorer.folderNode(connectionId, { kind: 'schema', database: state.database, name: schema }, 'tables'))
      ?? state.folderNodeId
  }
  private connectionOf(id: string): string | undefined { return this.options.documents.get(id)?.connectionId }
  live(id: string): boolean {
    const connectionId = this.connectionOf(id)
    return this.targetBindings.matchesConnection(id, connectionId) && this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private begin(id: string, kind: 'describe' | 'script' | 'save'): string {
    const requestId = this.newId()
    this.requests.set(id, { id: requestId, kind, connectionId: this.connectionOf(id), dropped: false })
    this.publishContext()
    return requestId
  }
  /** Whether an answer still matters: its designer is open and the request was not dropped. */
  private end(id: string, requestId: string): boolean {
    const request = this.requests.get(id)
    if (request?.id === requestId) this.requests.delete(id)
    this.publishContext()
    return !this.disposed && !!this.get(id) && request?.id === requestId && !request.dropped && request.connectionId === this.connectionOf(id) && this.live(id)
  }
  private async call<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    try { return await send() } catch (failure) { return { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
  }
  /** Refreshes cached database metadata once a restored designer's target connects, keeping every unsaved edit intact. */
  private async refreshRestoredModel(id: string, connectionId: string, token: symbol): Promise<void> {
    const state = this.get(id)
    if (!state || state.phase !== 'ready' || !this.live(id)) {
      if (this.rereadOn.get(id)?.token === token) this.rereadOn.delete(id)
      return
    }
    const requestId = this.begin(id, 'describe')
    const result = await this.call(() => this.options.api.describeObject({ connectionId, requestId, dialog: 'tableDesigner', target: { kind: 'database', name: state.database } }))
    if (!this.end(id, requestId)) {
      if (this.rereadOn.get(id)?.token === token) this.rereadOn.delete(id)
      return
    }
    const current = this.get(id)
    if (!current || current.phase !== 'ready') {
      if (this.rereadOn.get(id)?.token === token) this.rereadOn.delete(id)
      return
    }
    const model = result.ok ? result.value.tableDesigner : undefined
    if (!model) {
      if (this.rereadOn.get(id)?.token === token) this.rereadOn.delete(id)
      this.patch(
        id,
        { restoreFailed: true, error: (result.ok ? result.value.error?.message : error(result)) ?? designerStrings.loadFailed },
        failureReport(result, designerStrings.readingContext),
        [{ label: 'Retry', run: () => this.retryRestoredRefresh(id) }]
      )
      return
    }
    const bandChanged = current.model?.band !== model.band
    const rows = bandChanged
      ? current.rows.map(row => row.name === '' && row.typeText === '' ? row : { ...row, ...this.typed(row.typeText, model.band) })
      : current.rows
    this.patch(id, { model, rows, restored: undefined, restoreFailed: undefined, error: undefined, notice: undefined })
    this.options.notices.notify({ severity: 'info', key: designerNoticeKey(id), message: keptDesignerText.reconnected(designerTableLabel(current.schema, current.name)) })
    if (this.rereadOn.get(id)?.token === token) this.rereadOn.delete(id)
  }
  /** A server that disconnects: a running save's outcome is unknown, and its request is cancelled in the backend. */
  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().designers)) {
      if (this.live(state.id)) {
        const connectionId = this.connectionOf(state.id)
        if (state.restored && !state.restoreFailed && state.phase === 'ready' && connectionId && !this.requests.has(state.id) && this.rereadOn.get(state.id)?.connectionId !== connectionId) {
          const token = Symbol('reread')
          this.rereadOn.set(state.id, { connectionId, token })
          void this.refreshRestoredModel(state.id, connectionId, token)
        }
        continue
      }
      this.rereadOn.delete(state.id)
      if (state.restoreFailed) this.patch(state.id, { restoreFailed: undefined })
      const request = this.requests.get(state.id)
      if (request && !request.dropped) {
        request.dropped = true
        this.requests.delete(state.id)
        this.cancel([request.id])
        if (request.kind === 'save') this.patch(state.id, { phase: 'ready', error: unknownOutcomeMessage })
        else if (request.kind === 'describe' && !state.restored) this.patch(state.id, { phase: 'loadFailed', error: designerStrings.disconnected })
        else if (request.kind === 'script') this.patch(state.id, { scripting: false })
      }
    }
    this.publishContext()
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += actionLimits.cancelIds) {
      try { void this.options.api.cancelObjectActions(ids.slice(start, start + actionLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}

/** What a press on a row selector does, as the results grid decides (grid/selection.ts' pressButton): on macOS
 *  Control+click opens the menu (a secondary press, which keeps a selected row's selection) and ⌘ adds; elsewhere Ctrl adds. */
export function selectorPress(event: { readonly button: number; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean }, platform: Platform, selected: boolean): 'single' | 'toggle' | 'range' | undefined {
  const press = pressButton(event, platform)
  if (!press || (press === 'secondary' && selected)) return undefined
  if (press === 'secondary') return 'single'
  const gestures = gesturesFor(platform)
  return gestures.matches('grid.extendSelection', event) ? 'range' : gestures.matches('grid.addToSelection', event) ? 'toggle' : 'single'
}

/** What a press on a grid cell does: a primary press moves to the cell (ending any row selection); a secondary press
 *  on a selected row also moves there but keeps the selection: in the designer menu Delete Column and Set Primary Key act
 *  on the selected rows, and Insert Column on the current one. */
export function cellPress(event: { readonly button: number; readonly ctrlKey: boolean }, platform: Platform, selected: boolean): 'move' | 'moveKeepingSelection' | undefined {
  const press = pressButton(event, platform)
  if (!press) return undefined
  return press === 'secondary' && selected ? 'moveKeepingSelection' : 'move'
}

/** Whether a type takes each parameter, for Column Properties' Length, Precision and Scale rows. */
export function parameterRows(type: DesignType | undefined): { readonly length: boolean; readonly precision: boolean; readonly scale: boolean } {
  const params = type ? typeSpec(type.system)?.params : undefined
  return { length: params === 'length' || params === 'nlength', precision: params === 'precisionScale', scale: params === 'precisionScale' || params === 'scale' }
}
