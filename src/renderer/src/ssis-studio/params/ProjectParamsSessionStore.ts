import { ssisLeavesSecretsOut, type SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
import type {
  SsisProjectParamSaveItem,
  SsisProjectParamsSnapshot,
  SsisProjectParamView
} from '../../../../shared/ssis-studio/expressions'
import type { Disposable } from '../../core/types'
import type { SsisDirtyDocument } from '../../services/files'
import {
  formatRefusal,
  refusalAfterEdit,
  refusedIssue,
  refusedRow,
  validateProjectParamRows,
  validateSsisDesignValue,
  validateSsisName,
  type RowValidationIssue,
  type SsisRowRefusal
} from '../../../../shared/ssis-studio/variable-validation'
import { rowsAfterSave, sentRows } from '../saved-rows'

export interface EditableParamRow {
  readonly localKey: string
  readonly id?: string
  readonly originalName?: string
  readonly stagedSecretName?: string
  readonly persistedSensitive: boolean
  readonly persistedHasValue: boolean
  readonly name: string
  readonly dataType: number
  readonly sensitive: boolean
  readonly required: boolean
  readonly hasValue: boolean
  /** Always null when sensitive is true; non-sensitive values live here. */
  readonly value: string | null
  readonly secretStaged: boolean
  readonly clearSecret: boolean
  readonly description: string
  readonly refusal?: SsisRowRefusal
}

export function toEditableParamRow(p: SsisProjectParamView, index: number, all: readonly SsisProjectParamView[]): EditableParamRow {
  return {
    // Two parameters of a file can share an id; an edit of one must not reach the other.
    localKey: p.id && all.findIndex(other => other.id === p.id) === index ? p.id : `param-${index}-${p.name}`,
    id: p.id,
    originalName: p.name,
    persistedSensitive: p.sensitive,
    persistedHasValue: p.hasValue,
    name: p.name,
    dataType: p.dataType,
    sensitive: p.sensitive,
    required: p.required,
    hasValue: p.hasValue,
    value: p.sensitive ? null : (p.value ?? ''),
    secretStaged: false,
    clearSecret: false,
    description: p.description
  }
}

/** A row made sensitive while it was saved has a secret only if the file has a value for it now. */
const settledParam = (row: EditableParamRow, { saved }: { readonly saved: EditableParamRow }): EditableParamRow =>
  row.sensitive && !row.secretStaged ? { ...row, hasValue: row.hasValue && saved.hasValue } : row

export interface ProjectParamsStoreHost {
  loadParams(projectId: string): Promise<SsisProjectParamsSnapshot>
  saveParams(input: {
    readonly projectId: string
    readonly protectionLevel?: SsisProtectionLevel
    readonly parameters: readonly SsisProjectParamSaveItem[]
  }): Promise<SsisProjectParamsSnapshot>
  setSecret(input: {
    readonly projectId: string
    readonly slotKind: 'projectParam'
    readonly ownerId: string
    readonly secretName: string
    readonly value: string
  }): Promise<boolean>
  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>): Disposable
  markDocumentClean(id: string): void
  /** Shows an outcome in the notifications; without it the tab shows it itself. */
  notify?(input: { readonly key: string; readonly severity: 'info' | 'warning' | 'error'; readonly message: string }): void
}

export interface ProjectParamsSession {
  readonly projectId: string
  projectName: string
  snapshot: SsisProjectParamsSnapshot | null
  rows: readonly EditableParamRow[]
  protectionLevel: SsisProtectionLevel
  loaded: boolean
  loading: boolean
  saving: boolean
  /** The save that runs: the next one, and a new secret value, wait for its answer. */
  saveRun: Promise<boolean> | null
  dirty: boolean
  dirtyRevision: number
  error: string
  /** The error is about a secret value that was not taken, not about the document. */
  errorOfSecret: boolean
  /** The field the last refused save asks for, until the pane has given it the focus; a new object for each refusal. */
  showRefusal?: RowValidationIssue
  notice: string
  filter: string
  envPreset: string
  counter: number
  loadSeq: number
  dirtyDisposer: Disposable | null
  disposed: boolean
}

/**
 * Durable per-project `Project.params` session store owned by `SsisDocumentService`.
 * Preserves unsaved parameter rows, staged secret slot flags (never plaintext values!), and
 * `registerDirtyDocument` save callbacks across React unmounts. Staged secrets are discarded
 * strictly on explicit reload-discard, tab close, or project/solution close — never on tab switch.
 */
export class ProjectParamsSessionStore implements Disposable {
  private readonly sessions = new Map<string, ProjectParamsSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private disposed = false

  constructor(private readonly host: ProjectParamsStoreHost) {}

  get(projectId: string): ProjectParamsSession | undefined {
    return this.sessions.get(projectId)
  }

  has(projectId: string): boolean {
    return this.sessions.has(projectId)
  }

  listProjectIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  ensure(projectId: string, projectName: string, defaultEnvPreset = 'none'): ProjectParamsSession {
    const existing = this.sessions.get(projectId)
    if (existing && !existing.disposed) {
      if (projectName) existing.projectName = projectName
      return existing
    }
    const created: ProjectParamsSession = {
      projectId,
      projectName,
      snapshot: null,
      rows: [],
      protectionLevel: 'DontSaveSensitive',
      loaded: false,
      loading: true,
      saving: false,
      saveRun: null,
      dirty: false,
      dirtyRevision: 0,
      error: '',
      errorOfSecret: false,
      notice: '',
      filter: '',
      envPreset: defaultEnvPreset,
      counter: 1,
      loadSeq: 0,
      dirtyDisposer: null,
      disposed: false
    }
    this.sessions.set(projectId, created)
    return created
  }

  subscribe(projectId: string, listener: () => void): () => void {
    let set = this.listeners.get(projectId)
    if (!set) {
      set = new Set()
      this.listeners.set(projectId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(projectId)
    }
  }

  private notify(projectId: string): void {
    const set = this.listeners.get(projectId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  private syncDirty(session: ProjectParamsSession): void {
    const docId = `ssis-params:${session.projectId}`
    session.dirtyDisposer?.dispose()
    session.dirtyDisposer = null
    if (session.dirty && !session.disposed) {
      session.dirtyDisposer = this.host.registerDirtyDocument({
        id: docId,
        name: `${session.projectName} — Project.params`,
        projectId: session.projectId,
        revision: session.dirtyRevision
      }, () => this.save(session.projectId))
    } else {
      this.host.markDocumentClean(docId)
    }
  }

  private say(session: ProjectParamsSession, error: string, ofSecret = false): void {
    session.error = error
    session.errorOfSecret = ofSecret
  }

  /** Says why, whoever asked for the save: its button, a key or the question on closing. `issue` is left out once its row has changed. */
  private refuseSave(session: ProjectParamsSession, message: string, issue?: RowValidationIssue): void {
    this.say(session, message)
    session.showRefusal = issue
    // A filter would hide the field that is asked for, or its row as soon as the field is right.
    if (issue) {
      session.filter = ''
    }
    this.notify(session.projectId)
  }

  /** The pane has given the focus to what the last save refused. */
  refusalShown(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (session) session.showRefusal = undefined
  }

  /** The secret being typed has changed, so what was said about it no longer holds. A failed save or read still does. */
  secretDraftChanged(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (!session?.errorOfSecret) return
    this.say(session, '')
    this.notify(projectId)
  }

  private markDirty(session: ProjectParamsSession): void {
    session.dirty = true
    // What the last save or read said may no longer hold.
    this.say(session, '')
    session.showRefusal = undefined
    session.dirtyRevision += 1
    this.syncDirty(session)
    this.notify(session.projectId)
  }

  async load(
    projectId: string,
    projectName: string,
    options?: {
      readonly force?: boolean
      readonly loadParams?: ProjectParamsStoreHost['loadParams']
    }
  ): Promise<void> {
    const session = this.ensure(projectId, projectName)
    if (session.loaded && !options?.force) return
    const seq = ++session.loadSeq
    session.loading = true
    this.say(session, '')
    this.notify(projectId)
    try {
      const loader = options?.loadParams ?? this.host.loadParams
      const loaded = await loader(projectId)
      if (this.disposed || session.disposed || seq !== session.loadSeq) return
      session.snapshot = loaded
      session.protectionLevel = loaded.protectionLevel
      session.rows = loaded.parameters.map(toEditableParamRow)
      session.loaded = true
      session.dirty = false
      session.dirtyRevision = 0
      session.showRefusal = undefined
      this.syncDirty(session)
    } catch (err) {
      if (this.disposed || session.disposed || seq !== session.loadSeq) return
      this.say(session, err instanceof Error ? err.message : 'Failed to load Project.params.')
    } finally {
      if (!this.disposed && !session.disposed && seq === session.loadSeq) {
        session.loading = false
        this.notify(projectId)
      }
    }
  }

  async save(
    projectId: string,
    options?: { readonly saveParams?: ProjectParamsStoreHost['saveParams'] }
  ): Promise<boolean> {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed) return true
    if (session.saveRun) {
      // What was typed since it began goes into a save of its own, which needs the ids that one gives.
      if (!await session.saveRun) return false
      return session.dirty ? this.save(projectId, options) : true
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
    session: ProjectParamsSession,
    options?: { readonly saveParams?: ProjectParamsStoreHost['saveParams'] }
  ): Promise<boolean> {
    const { projectId } = session
    // A save replaces every parameter of the file, so nothing is sent before the file has been read.
    if (!session.loaded || session.snapshot?.unreadable) return false
    const { issues, refused } = validateProjectParamRows(session.rows)
    if (refused) {
      this.refuseSave(session, formatRefusal('Project.params', refused, issues.length), refused)
      return false
    }
    const sent = sentRows(session)
    session.saving = true
    this.say(session, '')
    session.notice = ''
    this.notify(projectId)
    try {
      const sentLevel = session.protectionLevel
      const payload: SsisProjectParamSaveItem[] = sent.rows.map(row => {
        const trimmedName = row.name.trim()
        const previousName = row.stagedSecretName && row.stagedSecretName !== trimmedName
          ? row.stagedSecretName
          : (row.originalName && row.originalName !== trimmedName ? row.originalName : undefined)
        return {
          ...(row.id ? { id: row.id } : {}),
          name: trimmedName,
          ...(previousName ? { previousName } : {}),
          dataType: row.dataType,
          sensitive: row.sensitive,
          required: row.required,
          // SECURITY: Sensitive parameters never carry plaintext in saveProjectParams; edits route through write-only setSecret.
          ...(row.sensitive ? {} : { value: row.value ?? '' }),
          clearSecret: row.clearSecret,
          description: row.description
        }
      })
      const secrets = sent.rows.filter(row => row.sensitive && row.hasValue).length
      const saver = options?.saveParams ?? this.host.saveParams
      const saved = await saver({
        projectId,
        protectionLevel: sentLevel,
        parameters: payload
      })
      if (this.disposed || session.disposed) return true
      session.snapshot = saved
      const newer = sent.newer()
      if (!newer || session.protectionLevel === sentLevel) session.protectionLevel = saved.protectionLevel
      session.rows = rowsAfterSave(saved.parameters.map(toEditableParamRow), sent.rows, sent.now(), row => row.name.trim(), settledParam)
      session.loaded = true
      session.dirty = newer
      if (!newer) session.dirtyRevision = 0
      // The Save button and the tab say that a save went through; only what it left out needs a sentence.
      const omitted = ssisLeavesSecretsOut(saved.protectionLevel) ? secrets : 0
      if (omitted > 0) {
        const count = `Saved ${saved.parameters.length} ${saved.parameters.length === 1 ? 'parameter' : 'parameters'}`
        const message = `${count}. ${omitted} ${omitted === 1 ? 'secret was' : 'secrets were'} not written, because the protection level is ${saved.protectionLevel}.`
        if (this.host.notify) this.host.notify({ key: `ssis:params-saved:${projectId}`, severity: 'info', message })
        else session.notice = message
      }
      this.syncDirty(session)
      this.notify(projectId)
      return true
    } catch (err) {
      if (!this.disposed && !session.disposed) {
        const refused = refusedRow(sent.rows, 'projectParam', err)
        if (refused) {
          // A row edited while the save ran is no longer the one refused.
          const unchanged = session.rows.includes(refused.row), issue = refusedIssue(refused, `$Project::${refused.row.name.trim()}`)
          session.rows = session.rows.map(row => row === refused.row ? { ...row, refusal: refused.refusal } : row.refusal ? { ...row, refusal: undefined } : row)
          this.refuseSave(session, formatRefusal('Project.params', issue), unchanged ? issue : undefined)
        } else {
          this.say(session, err instanceof Error ? err.message : 'Failed to save Project.params.')
          this.notify(projectId)
        }
      }
      return false
    } finally {
      if (!this.disposed && !session.disposed) {
        session.saving = false
        this.notify(projectId)
      }
    }
  }

  private scrubSecretSlot(
    projectId: string,
    secretName: string | undefined,
    setter?: ProjectParamsStoreHost['setSecret']
  ): void {
    const trimmed = secretName?.trim()
    if (!trimmed) return
    void (setter ?? this.host.setSecret)({
      projectId,
      slotKind: 'projectParam',
      ownerId: 'Project.params',
      secretName: trimmed,
      value: ''
    }).catch(() => {})
  }

  discardStagedSecrets(
    projectId: string,
    options?: { readonly setSecret?: ProjectParamsStoreHost['setSecret'] }
  ): void {
    const session = this.sessions.get(projectId)
    if (!session) return
    const setter = options?.setSecret ?? this.host.setSecret
    for (const row of session.rows) {
      if (row.secretStaged && row.stagedSecretName) {
        this.scrubSecretSlot(projectId, row.stagedSecretName, setter)
      }
    }
  }

  async stageSecret(
    projectId: string,
    localKey: string,
    secretValue: string,
    options?: { readonly setSecret?: ProjectParamsStoreHost['setSecret'] }
  ): Promise<boolean> {
    const session = this.sessions.get(projectId)
    // A save that runs may rename or drop the slot the value goes into.
    if (session?.saveRun) await session.saveRun
    if (!session || session.disposed) return false
    const row = session.rows.find(r => r.localKey === localKey)
    if (!row) return false
    const trimmedName = row.name.trim()
    const nameError = trimmedName ? validateSsisName(trimmedName, 'Parameter name') : 'Enter a parameter name before setting its secret value.'
    const valueError = validateSsisDesignValue(secretValue, 'projectParam', row.dataType)
    if (nameError || valueError) {
      // Never echo secretValue in the error message.
      this.say(session, nameError ?? `$Project::${trimmedName} — ${valueError}`, true)
      this.notify(projectId)
      return false
    }
    // The value is stored under the name, which until the save is still the slot of the parameter that had it.
    const sameName = (name: string | undefined) => name?.trim().toLowerCase() === trimmedName.toLowerCase()
    const holder = session.rows.find(other => other.localKey !== localKey && (sameName(other.name) || sameName(other.originalName) || sameName(other.stagedSecretName)))
    const deleted = !holder && row.originalName && !sameName(row.originalName) && session.snapshot?.parameters.some(stored => sameName(stored.name))
    if (holder || deleted) {
      this.say(session, holder && sameName(holder.name)
        ? `Another parameter has the name ${trimmedName}. Rename one of them before setting the secret value.`
        : `${trimmedName} still belongs to ${holder ? holder.name.trim() || 'another parameter' : 'the parameter you deleted'} until Project.params is saved. Save it first, then set the secret value.`, true)
      this.notify(projectId)
      return false
    }
    const previousStagedName = row.secretStaged ? (row.stagedSecretName ?? row.name).trim() : undefined
    this.say(session, '')
    try {
      const setter = options?.setSecret ?? this.host.setSecret
      // Write-only secret handoff: plaintext is forwarded directly to Main and never stored in this session store.
      await setter({
        projectId,
        slotKind: 'projectParam',
        ownerId: 'Project.params',
        secretName: trimmedName,
        value: secretValue
      })
      if (this.disposed || session.disposed || !session.rows.some(r => r.localKey === localKey)) {
        // Session disposed or row removed while setSecret was in flight: immediately scrub the newly staged slot.
        this.scrubSecretSlot(projectId, trimmedName, setter)
        return false
      }
      if (previousStagedName && previousStagedName.toLowerCase() !== trimmedName.toLowerCase()) {
        // Parameter was renamed before re-staging: scrub the old staged secret slot in Main.
        this.scrubSecretSlot(projectId, previousStagedName, setter)
      }
      session.rows = session.rows.map(r => r.localKey === localKey ? {
        ...r,
        hasValue: true,
        secretStaged: true,
        stagedSecretName: trimmedName,
        clearSecret: false,
        value: null,
        refusal: r.refusal?.field === 'value' ? undefined : r.refusal
      } : r)
      session.notice = ssisLeavesSecretsOut(session.protectionLevel)
        ? `Secret set for $Project::${trimmedName}. It is kept only while the project is open: ${session.protectionLevel} does not write secrets to the file.`
        : `Staged encrypted secret for $Project::${trimmedName}. Save Project.params to persist.`
      this.markDirty(session)
      return true
    } catch (err) {
      if (!this.disposed && !session.disposed) {
        this.say(session, err instanceof Error ? err.message : 'Failed to store secret value.', true)
        this.notify(projectId)
      }
      return false
    }
  }

  clearRowSecret(projectId: string, localKey: string): void {
    const session = this.sessions.get(projectId)
    const row = session && !session.disposed ? session.rows.find(r => r.localKey === localKey) : undefined
    if (row?.secretStaged) {
      this.scrubSecretSlot(projectId, row.stagedSecretName ?? row.name)
    }
    this.updateRow(projectId, localKey, {
      hasValue: false,
      secretStaged: false,
      stagedSecretName: undefined,
      clearSecret: true,
      value: null
    })
  }

  updateRow(projectId: string, localKey: string, patch: Partial<EditableParamRow>): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed) return
    const existing = session.rows.find(row => row.localKey === localKey)
    let effectivePatch = patch
    if (patch.sensitive === false && existing?.secretStaged) {
      this.scrubSecretSlot(projectId, existing.stagedSecretName ?? existing.name)
      effectivePatch = { ...patch, secretStaged: false, stagedSecretName: undefined }
    }
    session.rows = session.rows.map(row => row.localKey === localKey ? { ...row, refusal: refusalAfterEdit(row.refusal, effectivePatch), ...effectivePatch } : row)
    this.markDirty(session)
  }

  /** Adds a parameter and returns its row's `localKey`, unless the file has not been read. The filter goes, or the row would vanish as its name is typed. */
  addRow(projectId: string): string | undefined {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || !session.loaded) return undefined
    const idx = session.counter++
    const existingNames = new Set(session.rows.map(r => r.name.toLowerCase()))
    let candidate = `NewParam_${idx}`
    while (existingNames.has(candidate.toLowerCase())) {
      candidate = `NewParam_${session.counter++}`
    }
    const localKey = `new-${Date.now()}-${idx}`
    session.filter = ''
    session.rows = [...session.rows, {
      localKey,
      persistedSensitive: false,
      persistedHasValue: false,
      name: candidate,
      dataType: 18,
      sensitive: false,
      required: false,
      hasValue: false,
      value: '',
      secretStaged: false,
      clearSecret: false,
      description: ''
    }]
    this.markDirty(session)
    return localKey
  }

  removeRow(projectId: string, localKey: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed) return
    const existing = session.rows.find(row => row.localKey === localKey)
    if (existing?.secretStaged) {
      this.scrubSecretSlot(projectId, existing.stagedSecretName ?? existing.name)
    }
    session.rows = session.rows.filter(row => row.localKey !== localKey)
    this.markDirty(session)
  }

  setProtectionLevel(projectId: string, level: SsisProtectionLevel): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || !session.loaded) return
    session.protectionLevel = level
    this.markDirty(session)
  }

  setFilter(projectId: string, filter: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || session.filter === filter) return
    session.filter = filter
    this.notify(projectId)
  }

  setEnvPreset(projectId: string, envPreset: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || session.envPreset === envPreset) return
    session.envPreset = envPreset
    this.notify(projectId)
  }

  setError(projectId: string, error: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || session.error === error) return
    this.say(session, error)
    this.notify(projectId)
  }

  setNotice(projectId: string, notice: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || session.notice === notice) return
    session.notice = notice
    this.notify(projectId)
  }

  isDirty(projectId: string): boolean {
    const session = this.sessions.get(projectId)
    return Boolean(session && !session.disposed && session.dirty)
  }

  /** Explicit tab close / discard / project unload: scrubs any unsaved staged secrets and disposes the session. */
  disposeProject(
    projectId: string,
    options?: { readonly setSecret?: ProjectParamsStoreHost['setSecret'] }
  ): void {
    const session = this.sessions.get(projectId)
    if (!session) return
    if (session.dirty) {
      this.discardStagedSecrets(projectId, options)
    }
    session.disposed = true
    session.loadSeq += 1
    session.dirtyDisposer?.dispose()
    session.dirtyDisposer = null
    this.host.markDocumentClean(`ssis-params:${projectId}`)
    this.sessions.delete(projectId)
    this.listeners.delete(projectId)
  }

  disposeAll(): void {
    for (const projectId of [...this.sessions.keys()]) {
      this.disposeProject(projectId)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll()
    this.listeners.clear()
  }
}
