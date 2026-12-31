import type {
  SsisPackageVariablesSnapshot,
  SsisPackageVariableView,
  SsisScopeKind,
  SsisVariableName,
  SsisVariableSaveItem
} from '../../../../shared/ssis-studio/expressions'
import type { Disposable } from '../../core/types'
import type { SsisDirtyDocument } from '../../services/files'
import { formatRefusal, isSystemVariable, normalizeSsisBoolOption, refusalAfterEdit, refusedIssue, refusedRow, ssisVariableKey, ssisVariableLabel, validateVariableRows, type RowValidationIssue, type SsisRowRefusal } from '../../../../shared/ssis-studio/variable-validation'
import { rowsAfterSave, sentRows } from '../saved-rows'
import { saveFailureText } from '../services/changed-files'

export interface EditableVariableRow {
  readonly localKey: string
  readonly dtsId?: string
  /** What the file calls the variable; absent for one that is not in it. */
  readonly stored?: SsisVariableName
  readonly savedPropagation?: 'True' | 'False' | null
  readonly scopeId: string
  readonly scopeName: string
  readonly scopeKind: SsisScopeKind
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly ssisType: string
  readonly value: string | null
  readonly hasValue: boolean
  readonly sensitive: boolean
  readonly clearSecret: boolean
  readonly readOnly: boolean
  readonly raiseChangedEvent: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
  readonly evaluatedPreview: string | null
  readonly evaluationError: string | null
  readonly refusal?: SsisRowRefusal
  /** What the preview was calculated from: absent for the one the package came with, null when it has to be calculated. */
  readonly previewBasis?: string | null
}

/** Whether the variable gets its value from an expression. */
export const isExpressionRow = (row: Pick<EditableVariableRow, 'evaluateAsExpression' | 'expression'>): boolean => row.evaluateAsExpression && row.expression.trim().length > 0

export const canSetPropagation = (v: SsisPackageVariableView | EditableVariableRow) =>
  isSystemVariable(v) && v.scopeKind === 'eventHandler' && v.name === 'Propagate' && v.dataType === 11
  && !v.sensitive && !v.readOnly && !v.evaluateAsExpression && !v.expression

export function toEditableVariableRow(v: SsisPackageVariableView, index: number, all: readonly SsisPackageVariableView[]): EditableVariableRow {
  return {
    // Two variables of a file can share an id; an edit of one must not reach the other.
    localKey: v.id && all.findIndex(other => other.id === v.id) === index ? v.id : `var-${index}-${v.scopeId}-${v.name}`,
    dtsId: v.dtsId || undefined,
    stored: { scopeId: v.scopeId, namespace: v.namespace, name: v.name },
    ...(canSetPropagation(v) ? { savedPropagation: normalizeSsisBoolOption(v.value) } : {}),
    scopeId: v.scopeId,
    scopeName: v.scopeName,
    scopeKind: v.scopeKind,
    namespace: v.namespace,
    name: v.name,
    dataType: v.dataType,
    ssisType: v.ssisType,
    value: v.sensitive ? null : (v.value ?? ''),
    hasValue: v.hasValue,
    sensitive: v.sensitive,
    clearSecret: false,
    readOnly: v.readOnly,
    raiseChangedEvent: v.raiseChangedEvent,
    evaluateAsExpression: v.evaluateAsExpression,
    expression: v.expression,
    evaluatedPreview: v.evaluatedPreview,
    evaluationError: v.evaluationError
  }
}

/**
 * The previews of the answer are of what was saved. Where the user went on meanwhile (`newer`), a value or expression that was
 * changed keeps the preview made for it. What that was calculated from counts only for the version before, so it is made again.
 */
const settledVariable = (newer: boolean) => ({ previewBasis: _, ...row }: EditableVariableRow, { saved, sent, now }: Record<'saved' | 'sent' | 'now', EditableVariableRow>): EditableVariableRow => {
  const { evaluatedPreview, evaluationError } = newer ? now : saved
  if (!newer) return { ...row, evaluatedPreview, evaluationError }
  const changed = now.value !== sent.value || now.expression !== sent.expression || evaluatedPreview !== sent.evaluatedPreview || evaluationError !== sent.evaluationError
  return changed ? { ...row, evaluatedPreview, evaluationError, previewBasis: null } : row
}

/** Whether `now` is still the row that was sent. A preview calculated meanwhile is no edit. */
const unedited = (sent: EditableVariableRow, now: EditableVariableRow): boolean =>
  sent.localKey === now.localKey && Object.entries({ ...now, evaluatedPreview: sent.evaluatedPreview, evaluationError: sent.evaluationError, previewBasis: sent.previewBasis })
    .every(([field, value]) => value === sent[field as keyof EditableVariableRow])

export interface VariablesTarget {
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
}

export interface VariablesStoreHost {
  loadVariables(projectId: string | undefined, packageId: string): Promise<SsisPackageVariablesSnapshot>
  saveVariables(input: {
    readonly projectId?: string
    readonly packageId: string
    readonly variables: readonly SsisVariableSaveItem[]
    readonly baseSha256?: string
  }): Promise<SsisPackageVariablesSnapshot>
  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>): Disposable
  markDocumentClean(id: string): void
  confirmDirtyDocument?(docId: string): Promise<boolean>
  /** Whether the package is locked by a link of a shared script, which the user is then told. */
  refuseEdit?(packageId: string): boolean
  /** The same without telling the user, also while the rest of the link's editor is still applied. */
  isLinking?(packageId: string): boolean
  /** Waits for the end of such a link. Another one may have begun by then. */
  whenUnlocked?(packageId: string): Promise<boolean>
  /** Whether the package still has a tab. */
  isPackageOpen?(packageId: string): boolean
}

export interface VariablesPackageSession {
  projectId?: string
  readonly packageId: string
  packageName: string
  snapshot: SsisPackageVariablesSnapshot | null
  rows: readonly EditableVariableRow[]
  scopeFilter: string
  showSystem: boolean
  filter: string
  /** The variable to bring into view once the rows are there; a new object for each request, so the same one can be asked for again. */
  reveal?: { readonly qualifiedName: string }
  loaded: boolean
  loading: boolean
  saving: boolean
  /** The save that runs: the next one waits for its answer. */
  saveRun: Promise<boolean> | null
  dirty: boolean
  dirtyRevision: number
  error: string
  /** The field the last refused save asks for, until the pane has given it the focus; a new object for each refusal. */
  showRefusal?: RowValidationIssue
  counter: number
  loadSeq: number
  /** The read that gave the rows their keys; a save keeps them, the next read gives others. */
  keysOf: number
  dirtyDisposer: Disposable | null
  disposed: boolean
}

/**
 * Durable SSIS Package Variables session store owned by `SsisDocumentService`.
 * Tracks the outer `Variables` pane's bound `packageId` (following active `.dtsx` tabs when clean,
 * guarding rebinding/close via `confirmDirtyDocument` when dirty) and preserves unsaved variable drafts
 * and `registerDirtyDocument` save callbacks per `packageId` across pane hide/popout until explicitly
 * saved, discarded, or pruned on package/project/solution close.
 */
export class VariablesSessionStore implements Disposable {
  private readonly sessions = new Map<string, VariablesPackageSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly targetListeners = new Set<() => void>()
  private bound: VariablesTarget | null = null
  /** The package the pane moves to once the unsaved edits that hold it back are saved or discarded. */
  private held: VariablesTarget | null = null
  private bindSeq = 0
  private reads = 0
  private disposed = false

  constructor(private readonly host: VariablesStoreHost) {}

  get boundTarget(): VariablesTarget | null {
    return this.bound
  }

  subscribeTarget(listener: () => void): () => void {
    this.targetListeners.add(listener)
    return () => { this.targetListeners.delete(listener) }
  }

  private notifyTarget(): void {
    for (const listener of [...this.targetListeners]) listener()
  }

  get(packageId: string): VariablesPackageSession | undefined {
    return this.sessions.get(packageId)
  }

  has(packageId: string): boolean {
    return this.sessions.has(packageId)
  }

  listPackageIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  isDirty(packageId: string): boolean {
    const session = this.sessions.get(packageId)
    return Boolean(session && !session.disposed && session.dirty)
  }

  ensure(projectId: string | undefined, packageId: string, packageName: string): VariablesPackageSession {
    const existing = this.sessions.get(packageId)
    if (existing && !existing.disposed) {
      if (projectId !== undefined) existing.projectId = projectId
      if (packageName) existing.packageName = packageName
      return existing
    }
    const created: VariablesPackageSession = {
      ...(projectId !== undefined ? { projectId } : {}),
      packageId,
      packageName,
      snapshot: null,
      rows: [],
      scopeFilter: 'all',
      showSystem: false,
      filter: '',
      loaded: false,
      loading: true,
      saving: false,
      saveRun: null,
      dirty: false,
      dirtyRevision: 0,
      error: '',
      counter: 1,
      loadSeq: 0,
      keysOf: 0,
      dirtyDisposer: null,
      disposed: false
    }
    this.sessions.set(packageId, created)
    return created
  }

  subscribe(packageId: string, listener: () => void): () => void {
    let set = this.listeners.get(packageId)
    if (!set) {
      set = new Set()
      this.listeners.set(packageId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(packageId)
    }
  }

  private notify(packageId: string): void {
    const set = this.listeners.get(packageId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  private syncDirty(session: VariablesPackageSession): void {
    const docId = `ssis-vars:${session.packageId}`
    session.dirtyDisposer?.dispose()
    session.dirtyDisposer = null
    if (session.dirty && !session.disposed) {
      session.dirtyDisposer = this.host.registerDirtyDocument({
        id: docId,
        name: `${session.packageName} — Variables`,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        revision: session.dirtyRevision
      }, () => this.save(session.packageId))
    } else {
      this.host.markDocumentClean(docId)
    }
  }

  /** Says why, whoever asked for the save: its button, a key or the question on closing. `issue` is left out once its row has changed. */
  private refuseSave(session: VariablesPackageSession, message: string, issue?: RowValidationIssue): void {
    session.error = message
    session.showRefusal = issue
    // A filter would hide the field that is asked for, or its row as soon as the field is right.
    if (issue) {
      session.filter = ''
      session.scopeFilter = 'all'
    }
    this.notify(session.packageId)
  }

  /** The pane has given the focus to what the last save refused. */
  refusalShown(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (session) session.showRefusal = undefined
  }

  private markDirty(session: VariablesPackageSession): void {
    session.dirty = true
    // What the last save or read said may no longer hold.
    session.error = ''
    session.showRefusal = undefined
    session.dirtyRevision += 1
    this.syncDirty(session)
    this.notify(session.packageId)
  }

  /**
   * Explicitly binds the outer `Variables` pane to `target`. When switching away from a dirty package,
   * confirms via `confirmDirtyDocument` first; if user confirms Discard, discards the old package's draft.
   */
  async bindTarget(target: VariablesTarget | null, options?: { readonly skipConfirm?: boolean }): Promise<boolean> {
    const seq = ++this.bindSeq
    const prev = this.bound
    if (prev?.packageId === target?.packageId && prev?.packageName === target?.packageName && prev?.projectId === target?.projectId) {
      return true
    }
    if (!options?.skipConfirm && prev && prev.packageId !== target?.packageId && this.isDirty(prev.packageId)) {
      if (this.host.confirmDirtyDocument) {
        // Saving lets the held package in, which must not replace the one asked for. A tab switch during the question still does.
        const held = this.held
        this.held = null
        const ok = await this.host.confirmDirtyDocument(`ssis-vars:${prev.packageId}`)
        if (this.disposed || seq !== this.bindSeq) return false
        if (!ok) {
          this.held ??= held
          this.followHeld(prev.packageId)
          return false
        }
        // If user chose Discard (rather than Save), drop the unsaved draft rows cleanly.
        if (this.isDirty(prev.packageId)) {
          this.discardPackage(prev.packageId)
        }
      }
    }
    if (this.disposed || seq !== this.bindSeq) return false
    this.held = null
    this.leaveBound(target)
    this.bound = target
    this.notifyTarget()
    return true
  }

  /**
   * Automatically follows the newly active `.dtsx` tab ONLY when the currently bound package has no unsaved edits,
   * so background tab switches never trigger surprise prompts or drop unsaved variable drafts.
   */
  followActivePackage(target: VariablesTarget | null): boolean {
    if (!target) return false
    if (this.bound && this.bound.packageId !== target.packageId && this.isDirty(this.bound.packageId)) {
      this.held = target
      return false
    }
    this.held = null
    if (this.bound?.packageId === target.packageId && this.bound.packageName === target.packageName && this.bound.projectId === target.projectId) {
      return true
    }
    this.bindSeq += 1
    this.leaveBound(target)
    this.bound = target
    this.notifyTarget()
    return true
  }

  private followHeld(packageId: string): void {
    // Its tab may have been closed, or its project unloaded, while the edits held the pane back.
    if (this.held && this.host.isPackageOpen?.(this.held.packageId) === false) this.held = null
    if (this.held && this.bound?.packageId === packageId && !this.isDirty(packageId)) this.followActivePackage(this.held)
  }

  /** The package the pane moves away from is read again on return: another editor may save it meanwhile. Its filters stay. */
  private leaveBound(target: VariablesTarget | null): void {
    const session = this.bound && this.bound.packageId !== target?.packageId ? this.sessions.get(this.bound.packageId) : undefined
    if (session) this.release(session)
  }

  private release(session: VariablesPackageSession): void {
    if (session.disposed || session.dirty || session.saving) return
    session.loadSeq += 1
    session.loaded = false
    session.loading = true
    session.error = ''
    session.snapshot = null
    session.rows = []
  }

  /** An edit through an editor that outlived the pane's stay can leave a package loaded that the pane does not show. */
  private releaseUnshown(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (session && this.bound && this.bound.packageId !== packageId) this.release(session)
  }

  /** Guards closing the outer `Variables` pane via `confirmDirtyDocument`; discards draft if user chooses Discard. */
  async confirmCloseBound(): Promise<boolean> {
    const target = this.bound
    if (!target || !this.isDirty(target.packageId)) return true
    if (!this.host.confirmDirtyDocument) return true
    const ok = await this.host.confirmDirtyDocument(`ssis-vars:${target.packageId}`)
    if (!ok || this.disposed) return false
    if (this.isDirty(target.packageId)) {
      this.discardPackage(target.packageId)
    }
    return true
  }

  async load(
    projectId: string | undefined,
    packageId: string,
    packageName: string,
    options?: {
      readonly force?: boolean
      readonly loadVariables?: VariablesStoreHost['loadVariables']
    }
  ): Promise<void> {
    const session = this.ensure(projectId, packageId, packageName)
    if (session.loaded && !options?.force) return
    const seq = ++session.loadSeq
    session.loading = true
    session.error = ''
    this.notify(packageId)
    try {
      const loader = options?.loadVariables ?? this.host.loadVariables
      const loaded = await loader(projectId, packageId)
      if (this.disposed || session.disposed || seq !== session.loadSeq) return
      session.snapshot = loaded
      session.rows = loaded.variables.map(toEditableVariableRow)
      session.keysOf = ++this.reads
      session.loaded = true
      session.dirty = false
      session.dirtyRevision = 0
      session.showRefusal = undefined
      this.syncDirty(session)
    } catch (err) {
      if (this.disposed || session.disposed || seq !== session.loadSeq) return
      session.error = err instanceof Error ? err.message : 'Could not load package variables.'
    } finally {
      if (!this.disposed && !session.disposed && seq === session.loadSeq) {
        session.loading = false
        this.notify(packageId)
        this.followHeld(packageId)
      }
    }
  }

  async save(
    packageId: string,
    options?: { readonly saveVariables?: VariablesStoreHost['saveVariables'] }
  ): Promise<boolean> {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return true
    if (session.saveRun) {
      // What was typed since it began goes into a save of its own, which needs the ids and the file version that one gives.
      if (!await session.saveRun) return false
      return session.dirty ? this.save(packageId, options) : true
    }
    const run = this.write(session, options)
    session.saveRun = run
    try {
      return await run
    } finally {
      session.saveRun = null
    }
  }

  private async write(
    session: VariablesPackageSession,
    options?: { readonly saveVariables?: VariablesStoreHost['saveVariables'] }
  ): Promise<boolean> {
    const { packageId } = session
    const { issues, refused } = validateVariableRows(session.rows)
    if (refused) {
      this.refuseSave(session, formatRefusal('package variables', refused, issues.length), refused)
      return false
    }
    const sent = sentRows(session), { keysOf } = session
    const submitted = sent.rows.filter(row => !isSystemVariable(row)
      || (canSetPropagation(row) && normalizeSsisBoolOption(row.value) !== row.savedPropagation))
    session.saving = true
    session.error = ''
    this.notify(packageId)
    try {
      const items: SsisVariableSaveItem[] = submitted.map(r => ({
        ...(r.dtsId ? { dtsId: r.dtsId } : {}),
        ...(r.stored && ssisVariableKey(r.stored) !== ssisVariableKey(r) ? { previous: r.stored } : {}),
        scopeId: r.scopeId,
        namespace: r.namespace.trim() || 'User',
        name: r.name.trim(),
        dataType: r.dataType,
        ...(r.sensitive ? {} : { value: r.value ?? '' }),
        sensitive: r.sensitive,
        clearSecret: r.clearSecret,
        readOnly: r.readOnly,
        raiseChangedEvent: r.raiseChangedEvent,
        evaluateAsExpression: r.evaluateAsExpression && r.expression.trim().length > 0,
        expression: r.expression
      }))
      const saver = options?.saveVariables ?? this.host.saveVariables
      const saved = await saver({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        packageId,
        variables: items,
        ...(session.snapshot?.fileSha256 ? { baseSha256: session.snapshot.fileSha256 } : {})
      })
      if (this.disposed || session.disposed) return true
      session.snapshot = saved
      const newer = sent.newer()
      session.rows = rowsAfterSave(saved.variables.map(toEditableVariableRow), sent.rows, sent.now(), ssisVariableKey, settledVariable(newer))
      session.keysOf = keysOf
      session.loaded = true
      session.dirty = newer
      if (!newer) session.dirtyRevision = 0
      this.syncDirty(session)
      this.notify(packageId)
      return true
    } catch (err) {
      if (!this.disposed && !session.disposed) {
        const refused = refusedRow(submitted, 'variable', err)
        if (refused) {
          // A row edited while the save ran is no longer the one refused.
          const now = session.rows.find(row => unedited(refused.row, row)), issue = refusedIssue(refused, ssisVariableLabel(refused.row))
          session.rows = session.rows.map(row => row === now ? { ...row, refusal: refused.refusal } : row.refusal ? { ...row, refusal: undefined } : row)
          this.refuseSave(session, formatRefusal('package variables', issue), now ? issue : undefined)
        } else {
          session.error = saveFailureText(err, 'Could not save package variables.')
          this.notify(packageId)
        }
      }
      return false
    } finally {
      if (!this.disposed && !session.disposed) {
        session.saving = false
        this.notify(packageId)
        this.followHeld(packageId)
        this.releaseUnshown(packageId)
      }
    }
  }

  updateRow(packageId: string, localKey: string, patch: Partial<EditableVariableRow>): void {
    if (!this.host.refuseEdit?.(packageId)) this.edit(packageId, localKey, patch)
  }

  private edit(packageId: string, localKey: string, patch: Partial<EditableVariableRow>): void {
    const session = this.sessions.get(packageId)
    const target = session?.rows.find(row => row.localKey === localKey)
    if (!session || session.disposed || !target) return
    if (isSystemVariable(target)) {
      if (!canSetPropagation(target) || (patch.value !== 'True' && patch.value !== 'False')) return
      patch = { value: patch.value, evaluatedPreview: patch.value, evaluationError: null }
    }
    session.rows = session.rows.map(row => row.localKey === localKey ? { ...row, refusal: refusalAfterEdit(row.refusal, patch), ...patch } : row)
    this.markDirty(session)
  }

  /**
   * Keeps hold of the variable of one row while an editor is open for it: through a new name, and through a read, which gives the rows
   * other keys. A variable that only took over its name is another one, and so is one that only shares its id.
   */
  followRow(packageId: string, localKey: string): { readonly current: () => EditableVariableRow | undefined; readonly dispose: () => void } {
    let last: { readonly row: EditableVariableRow; readonly keysOf: number; readonly sharedId: boolean } | undefined
    const sameStored = (item: EditableVariableRow, known: EditableVariableRow) => Boolean(item.stored && known.stored && ssisVariableKey(item.stored) === ssisVariableKey(known.stored))
    const find = (rows: readonly EditableVariableRow[], keysOf: number) => {
      // Until the next read the key is certain. After it, another variable can have the key.
      if (!last || last.keysOf === keysOf) return rows.find(item => item.localKey === (last?.row.localKey ?? localKey))
      const { row: known, sharedId } = last
      const sameId = known.dtsId ? rows.filter(item => item.dtsId === known.dtsId) : []
      return (sharedId || sameId.length > 1 ? sameId.find(item => sameStored(item, known)) : sameId[0])
        // A file need not give its variables ids; then it is what the file calls it.
        ?? rows.find(item => !(item.dtsId && known.dtsId) && sameStored(item, known))
    }
    const current = () => {
      const session = this.sessions.get(packageId)
      const row = session && find(session.rows, session.keysOf)
      // The file tells whether the id is shared: the other variable may already be deleted from the grid.
      if (row) last = { row, keysOf: session.keysOf, sharedId: Boolean(row.dtsId) && (session.snapshot?.variables.filter(item => item.dtsId === row.dtsId).length ?? 0) > 1 }
      return row
    }
    current()
    return { current, dispose: this.subscribe(packageId, current) }
  }

  /**
   * Edits the row an editor was opened for. The pane may have moved to another package or been closed since, which let go of the rows:
   * then they are read again, and the pane goes back to the package as if the edit had kept it there, unless it has unsaved edits of
   * another one. `failure` is why they could not be read; without one, the variable is gone.
   */
  async editFollowed(
    target: VariablesTarget,
    followed: { readonly current: () => EditableVariableRow | undefined },
    edit: (row: EditableVariableRow) => Partial<EditableVariableRow>,
    loadVariables?: VariablesStoreHost['loadVariables']
  ): Promise<{ readonly applied: boolean; readonly failure?: string }> {
    const { projectId, packageId, packageName } = target
    const known = this.sessions.has(packageId)
    let session = this.ensure(projectId, packageId, packageName)
    // A read that ends later would replace the edit. This one can itself give way to another, or to the pane moving on.
    for (;;) {
      if (session.loaded && !session.loading) {
        while (this.host.isLinking?.(packageId)) {
          await this.host.whenUnlocked?.(packageId)
          session = this.ensure(projectId, packageId, packageName)
        }
        if (session.loaded && !session.loading) break
      }
      await this.load(projectId, packageId, packageName, { force: true, ...(loadVariables ? { loadVariables } : {}) })
      if (this.disposed) return { applied: false }
      session = this.ensure(projectId, packageId, packageName)
      if (session.loaded || session.loading) continue
      const failure = session.error
      if (known) this.releaseUnshown(packageId)
      else this.discardPackage(packageId)
      return { applied: false, failure }
    }
    const row = followed.current()
    if (!row) {
      this.releaseUnshown(packageId)
      return { applied: false }
    }
    this.edit(packageId, row.localKey, edit(row))
    const back = this.bound
    if (back?.packageId !== packageId && !(back && this.isDirty(back.packageId))) {
      this.followActivePackage(target)
      this.held = back
    }
    return { applied: true }
  }

  /** The rows as they are but for their previews, which are no edit. */
  showPreviews(packageId: string, rows: readonly EditableVariableRow[]): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return
    session.rows = rows
    this.notify(packageId)
  }

  /**
   * Adds a variable to the scope the list shows and returns its row's `localKey`. The text filter goes, or the row would
   * vanish as its name is typed; so does a scope filter that shows no scope.
   */
  addVariable(packageId: string): string | undefined {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || this.host.refuseEdit?.(packageId)) return undefined
    const scopes = session.snapshot?.scopes ?? []
    const shownScope = scopes.find(s => session.scopeFilter === 'all' || session.scopeFilter === s.id || session.scopeFilter === `kind:${s.kind}`)
    const defaultScope = shownScope ?? scopes[0]
    if (!defaultScope) return undefined
    if (!shownScope) session.scopeFilter = 'all'
    session.filter = ''
    const idx = session.counter++
    const used = new Set(session.rows.map(r => r.name.toLowerCase()))
    let name = `Variable_${idx}`
    while (used.has(name.toLowerCase())) name = `Variable_${session.counter++}`
    const localKey = `new-var-${Date.now()}-${idx}`
    session.rows = [...session.rows, {
      localKey,
      scopeId: defaultScope.id,
      scopeName: defaultScope.name,
      scopeKind: defaultScope.kind,
      namespace: 'User',
      name,
      dataType: 8,
      ssisType: 'DT_WSTR(4000)',
      value: '',
      hasValue: false,
      sensitive: false,
      clearSecret: false,
      readOnly: false,
      raiseChangedEvent: false,
      evaluateAsExpression: false,
      expression: '',
      evaluatedPreview: '',
      evaluationError: null
    }]
    this.markDirty(session)
    return localKey
  }

  removeVariable(packageId: string, localKey: string): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || this.host.refuseEdit?.(packageId)) return
    if (session.rows.some(row => row.localKey === localKey && isSystemVariable(row))) return
    session.rows = session.rows.filter(r => r.localKey !== localKey)
    this.markDirty(session)
  }

  /** Asks the pane, bound to this package, to show one variable. */
  revealVariable(packageId: string, qualifiedName: string): void {
    if (this.bound?.packageId !== packageId) return
    const session = this.ensure(this.bound.projectId, packageId, this.bound.packageName)
    session.reveal = { qualifiedName }
    // The later request gets the focus.
    session.showRefusal = undefined
    this.notify(packageId)
  }

  /** The row to show, once the rows are there: the package's own variable first. Clears the filters when they hide it. */
  takeReveal(packageId: string, shown: readonly EditableVariableRow[]): EditableVariableRow | undefined {
    const session = this.sessions.get(packageId)
    if (!session?.reveal || !session.loaded || session.loading) return undefined
    const name = session.reveal.qualifiedName.toLowerCase()
    const named = session.rows.filter(row => `${row.namespace}::${row.name}`.toLowerCase() === name)
    const row = named.find(item => item.scopeKind === 'package') ?? named[0]
    if (row && isSystemVariable(row) && !session.showSystem) {
      this.setShowSystem(packageId, true)
      return undefined
    }
    if (row && !shown.includes(row) && (session.filter || session.scopeFilter !== 'all')) {
      session.filter = ''
      session.scopeFilter = 'all'
      this.notify(packageId)
      return undefined
    }
    session.reveal = undefined
    return row
  }

  setScopeFilter(packageId: string, scopeFilter: string): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || session.scopeFilter === scopeFilter) return
    session.scopeFilter = scopeFilter
    this.notify(packageId)
  }

  setShowSystem(packageId: string, showSystem: boolean): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || session.showSystem === showSystem) return
    session.showSystem = showSystem
    this.notify(packageId)
  }

  setFilter(packageId: string, filter: string): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || session.filter === filter) return
    session.filter = filter
    this.notify(packageId)
  }

  setError(packageId: string, error: string): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed || session.error === error) return
    session.error = error
    this.notify(packageId)
  }

  /** The file version the package's variables were read from or last wrote. */
  fileVersion(packageId: string): string | undefined {
    const session = this.sessions.get(packageId)
    return session?.loaded ? session.snapshot?.fileSha256 : undefined
  }

  /** Reads the package's variables from disk again in place, losing unsaved edits. */
  async reload(packageId: string): Promise<void> {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return
    session.dirty = false
    // The version it was read from no longer counts, even if this read fails.
    session.loaded = false
    this.syncDirty(session)
    await this.load(session.projectId, packageId, session.packageName, { force: true })
    this.releaseUnshown(packageId)
  }

  /**
   * Discards unsaved variable edits for `packageId` without clearing `boundTarget` (e.g. pane Discard or Reload+Discard).
   * Its subscribers stay: an open Expression Editor follows the package across a closed and reopened pane.
   */
  discardPackage(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (!session) return
    session.disposed = true
    session.loadSeq += 1
    session.dirtyDisposer?.dispose()
    session.dirtyDisposer = null
    this.host.markDocumentClean(`ssis-vars:${packageId}`)
    this.sessions.delete(packageId)
    this.followHeld(packageId)
  }

  /** Disposes `packageId` session and clears `boundTarget` if it pointed to this package. */
  disposePackage(packageId: string): void {
    if (this.held?.packageId === packageId) this.held = null
    this.discardPackage(packageId)
    if (this.bound?.packageId === packageId) {
      this.bindSeq += 1
      this.bound = null
      this.notifyTarget()
    }
  }

  disposeForProject(projectId: string): void {
    for (const [pkgId, session] of [...this.sessions.entries()]) {
      if (session.projectId === projectId) {
        this.disposePackage(pkgId)
      }
    }
    if (this.bound?.projectId === projectId) {
      this.bindSeq += 1
      this.bound = null
      this.notifyTarget()
    }
  }

  disposeAll(): void {
    this.bindSeq += 1
    this.held = null
    for (const pkgId of [...this.sessions.keys()]) {
      this.discardPackage(pkgId)
    }
    if (this.bound !== null) {
      this.bound = null
      this.notifyTarget()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll()
    this.listeners.clear()
    this.targetListeners.clear()
  }
}
