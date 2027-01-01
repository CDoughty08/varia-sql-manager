// Selection bus and durable state for SSIS Studio's docked Properties pane (F4).
// Canvases, Solution Explorer and the Connection Managers tray publish the inspected target here; open package
// designers register a live source so pane edits commit straight into their Undo/Redo history, while disk-backed
// targets (.dtproj, .conmgr, closed .dtsx) keep their drafts, write-only pending passwords, and dirty-document
// registrations here so they survive the pane being hidden, closed, or popped out.
import type { IconId } from '../../../../shared/icons'
import type {
  SsisConnectionManagerView,
  SsisSaveConnectionManagerInput
} from '../../../../shared/ssis-studio/connections'
import type { SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
import type { SsisPackagePropertiesDto } from '../../../../shared/ssis-studio/graph'
import type { SsisScopeItem } from '../../../../shared/ssis-studio/expression-scope'
import type {
  SsisPackagePropertiesSnapshot,
  SsisProjectPropertiesDto,
  SsisPropertyDescriptor,
  SsisPropertyTarget,
  SsisSavePackagePropertiesInput,
  SsisSavePackagePropertiesResult,
  SsisSaveProjectPropertiesInput,
  SsisSaveProjectPropertiesResult
} from '../../../../shared/ssis-studio/properties'
import { SnapshotStore } from '../../core/store'
import type { Disposable } from '../../core/types'
import type { SsisDirtyDocument } from '../../services/files'
import { SsisSaveDeclinedError } from '../services/changed-files'

/** One entry in the pane's Object Picker. */
export interface SsisPropertyObjectOption {
  readonly key: string
  readonly target: SsisPropertyTarget
  readonly label: string
  /** Short kind label shown beside the name (`Package`, `Task`, `Constraint`, `Event Handler`, `Component`, `Path`). */
  readonly kindLabel: string
  readonly icon: IconId
  readonly depth?: number
}

/**
 * A live, in-memory property source registered by an open designer (Control Flow / Event Handlers per package,
 * Data Flow per task) once its model has loaded; until then the pane stays with what it read from the file. Edits apply to the designer's history as one undoable step and mark the package dirty;
 * `save()` is the designer's own Ctrl+S and resolves true only when persistence succeeded.
 */
export interface SsisLivePropertySource {
  readonly key: string
  readonly packageId: string
  readonly packageName: string
  readonly projectId?: string
  /** Increments on every model change (edit, undo, redo, reload) so the pane re-reads descriptors. */
  revision(): number
  subscribe(listener: () => void): () => void
  /** Descriptors for `target`, or null when this source no longer holds it (deleted, undone away). */
  describe(target: SsisPropertyTarget): readonly SsisPropertyDescriptor[] | null
  /** Display name for the target's header and picker (`LoadSales`, `Execute SQL Task`, `Package · OnError`). */
  labelOf(target: SsisPropertyTarget): string
  apply(target: SsisPropertyTarget, descriptorId: string, nextValue: string | undefined): boolean
  /** Why `apply` would not take this value, in words for the user; null when it would. */
  valueProblem?(target: SsisPropertyTarget, descriptorId: string, nextValue: string | undefined): string | null
  applyExpression(target: SsisPropertyTarget, expressionName: string, expression: string | undefined): boolean
  /** Whether `target` takes custom XML attributes (package, executable, event handler). */
  supportsCustomAttributes(target: SsisPropertyTarget): boolean
  /** Adds a custom XML attribute; returns an error message, or null on success. */
  addCustomAttribute?(target: SsisPropertyTarget, key: string, value: string): string | null
  removeCustomAttribute?(target: SsisPropertyTarget, key: string): boolean
  /** Objects offered by the pane's Object Picker while this source's package is active. */
  objects(): readonly SsisPropertyObjectOption[]
  isDirty(): boolean
  save(): Promise<boolean>
  /** Selects `target` on the design surface that is shown, in view. An object that is not on it leaves the surface alone. */
  selectOnSurface?(target: SsisPropertyTarget): void
  /** Makes the changes of an unsaved edit of the package's file, from `base` to `value`, in the open package as one step. False when it cannot. */
  takeFileEdits?(base: SsisPackagePropertiesDto, value: SsisPackagePropertiesDto): boolean
  /** Opens the rich editor (double-click equivalent) for the target, when one exists. */
  editRich?(target: SsisPropertyTarget): void
  /** The RefId of the package item whose variables an expression on `target` can use; absent for the package itself. */
  readonly expressionScopeId?: (target: SsisPropertyTarget) => string | undefined
  /** The package items around a RefId as they are now, saved or not. */
  readonly scopeItems?: (refId: string | undefined) => readonly SsisScopeItem[]
}

export type SsisPropertySelectOrigin = 'selection' | 'explicit'

export interface SsisProjectPasswordPromptState {
  readonly projectId: string
  readonly targetKey: string
  readonly projectName: string
  readonly nextProtectionLevel: SsisProtectionLevel
  readonly packageCount: number
  readonly connectionCount: number
  readonly error: string
  readonly busy: boolean
}

export interface SsisPropertiesSnapshot {
  readonly target: SsisPropertyTarget | null
  /** Changes when another object is shown, not when the one shown gets another id: what is being typed stays with it. */
  readonly targetSeq: number
  readonly pinned: boolean
  /** Bumps when a command asks the shell to reveal (and focus) the Properties pane. */
  readonly revealSeq: number
  readonly revealFocus: boolean
  /** Bumps when a toolbar toggle asks the shell to close the Properties pane. */
  readonly closeSeq: number
  /** Bumps whenever a live source registers, unregisters or changes, or a designer's load fails. */
  readonly sourcesRev: number
  /** Bumps whenever a disk-backed draft or pending password state changes. */
  readonly draftsRev: number
  /** Pending password prompt required when upgrading an unencrypted `.dtproj` to password encryption. */
  readonly passwordPrompt: SsisProjectPasswordPromptState | null
}

export interface SsisPropertiesStoreHost {
  /** Whether a tab has the package open, loaded or not: its file is then never written behind the designer. */
  isPackageOpen?(packageId: string): boolean
  saveProjectProperties?(input: SsisSaveProjectPropertiesInput): Promise<SsisSaveProjectPropertiesResult>
  savePackageProperties?(input: SsisSavePackagePropertiesInput): Promise<SsisSavePackagePropertiesResult>
  saveConnection?(input: SsisSaveConnectionManagerInput, pendingPassword?: string): Promise<SsisConnectionManagerView>
  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>): Disposable
  markDocumentClean(id: string): void
  confirmDirtyDocument?(docId: string): Promise<boolean>
  notify?(input: { readonly key: string; readonly severity: 'info' | 'warning' | 'error'; readonly message: string }): void
  /** Takes back a notification whose reason is gone. */
  dismissNotice?(key: string): void
}

export function isPasswordProtectionLevel(level: SsisProtectionLevel): boolean {
  return level === 'EncryptSensitiveWithPassword' || level === 'EncryptAllWithPassword'
}

export function liveSourceKeyForPackage(packageId: string): string {
  return `pkg:${packageId}`
}

export function liveSourceKeyForDataFlow(packageId: string, taskId: string): string {
  return `df:${packageId}:${taskId}`
}

/** The live source key that would own `target` (Data Flow components and paths live in their task's source). */
export function liveSourceKeyFor(target: SsisPropertyTarget): string | undefined {
  switch (target.kind) {
    case 'dfComponent':
    case 'dfPath':
      return liveSourceKeyForDataFlow(target.packageId, target.taskId)
    case 'package':
    case 'executable':
    case 'multiExecutable':
    case 'constraint':
    case 'eventHandler':
      return liveSourceKeyForPackage(target.packageId)
    default:
      return undefined
  }
}

/** Stable identity of a target, used for drafts, dirty documents and React keys. */
export function propertyTargetKey(target: SsisPropertyTarget): string {
  switch (target.kind) {
    case 'project': return `project:${target.projectId}`
    case 'package': return `package:${target.packageId}`
    case 'executable': return `exec:${target.packageId}:${target.executableId}`
    case 'multiExecutable': return `multi:${target.packageId}:${[...target.executableIds].sort().join(',')}`
    case 'constraint': return `pc:${target.packageId}:${target.constraintId}`
    case 'eventHandler': return `eh:${target.packageId}:${target.eventHandlerId}`
    case 'dfComponent': return `dfc:${target.packageId}:${target.taskId}:${target.componentId}`
    case 'dfPath': return `dfp:${target.packageId}:${target.taskId}:${target.pathId}`
    case 'connection': return `conn:${target.projectId}:${target.connectionId}`
  }
}

export function samePropertyTarget(a: SsisPropertyTarget | null, b: SsisPropertyTarget | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return propertyTargetKey(a) === propertyTargetKey(b)
}

const openInDesignerProblem = (label: string): string => `${label} is open in a designer. Change its properties there, or close its tab to save them here.`

/** Dirty-document id the store registers for a disk-backed draft. */
export function propertiesDirtyDocId(targetKey: string): string {
  return `ssis-props:${targetKey}`
}

export interface SsisPropertyDraft<T = unknown> {
  readonly targetKey: string
  readonly target: SsisPropertyTarget
  readonly label: string
  /** The last value read from disk (Revert restores it). */
  readonly base: T
  /** The edited value (equal to `base` when clean). */
  readonly value: T
  readonly dirty: boolean
  readonly saving: boolean
  readonly error?: string
}

/**
 * Durable Properties state owned by `SsisDocumentService` (`ssisDocuments.properties`).
 * `select` follows canvas/explorer selection unless the pane is pinned; `open` is an explicit request (F4, the
 * `Properties` context menu item) that also asks the shell to reveal the pane and always retargets, even when pinned.
 * Owns disk-backed drafts, write-only pending connection passwords (never exposed in snapshots), and dirty-document
 * registration/save/discard lifecycle so hiding or popping out the pane never drops unsaved edits or leaks dirty entries.
 */
export class SsisPropertiesStore extends SnapshotStore<SsisPropertiesSnapshot> implements Disposable {
  private readonly sources = new Map<string, SsisLivePropertySource>()
  private readonly sourceUnsubs = new Map<string, () => void>()
  private readonly loadFailures = new Map<string, { readonly message: string }>()
  private readonly drafts = new Map<string, SsisPropertyDraft>()
  /** Write-only pending connection manager passwords kept strictly outside snapshots and scrubbed on clear/save/dispose. */
  private readonly pendingConnPasswords = new Map<string, string>()
  private readonly dirtyDisposers = new Map<string, { readonly revision: number; readonly dispose: () => void }>()
  private readonly draftEditRevs = new Map<string, number>()
  private draftRevCounter = 0
  private disposed = false

  constructor(private readonly host?: SsisPropertiesStoreHost) {
    super({
      target: null,
      targetSeq: 0,
      pinned: false,
      revealSeq: 0,
      revealFocus: false,
      closeSeq: 0,
      sourcesRev: 0,
      draftsRev: 0,
      passwordPrompt: null
    })
  }

  get target(): SsisPropertyTarget | null { return this.getSnapshot().target }
  get pinned(): boolean { return this.getSnapshot().pinned }

  protected override publish(next: SsisPropertiesSnapshot): void {
    const { target, targetSeq } = this.getSnapshot()
    super.publish(samePropertyTarget(target, next.target) ? next : { ...next, targetSeq: targetSeq + 1 })
  }

  /** The component shown, pinned or not, stays shown under the id that a save gave it. */
  followComponentIds(packageId: string, taskId: string, rekey: (id: string) => string): void {
    const snap = this.getSnapshot(), { target } = snap
    if (this.disposed || target?.kind !== 'dfComponent' || target.packageId !== packageId || target.taskId !== taskId) return
    const componentId = rekey(target.componentId)
    if (componentId !== target.componentId) super.publish({ ...snap, target: { ...target, componentId } })
  }

  /** Publishes a selection-driven target; ignored while pinned. Passing null keeps the current target. */
  select(target: SsisPropertyTarget | null, origin: SsisPropertySelectOrigin = 'selection'): void {
    if (this.disposed || !target) return
    const snap = this.getSnapshot()
    if (origin === 'selection' && snap.pinned) return
    if (samePropertyTarget(snap.target, target)) {
      // Same identity but possibly a fresher label: keep the newer object.
      if (snap.target !== target) this.publish({ ...snap, target })
      return
    }
    this.publish({ ...snap, target })
  }

  /** Shows the object chosen in the pane, and selects it in its open designer too. While pinned, only the pane changes. */
  pick(target: SsisPropertyTarget): void {
    if (this.disposed) return
    const { pinned } = this.getSnapshot()
    this.select(target, 'explicit')
    if (pinned || target.kind === 'project') return
    for (const source of [...this.sources.values()]) if (source.packageId === target.packageId) source.selectOnSurface?.(target)
  }

  /** Explicit open: retargets (even when pinned, which it clears) and asks the shell to reveal the pane. */
  open(target?: SsisPropertyTarget | null, options?: { readonly focus?: boolean }): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({
      ...snap,
      ...(target ? { target, pinned: false } : {}),
      revealSeq: snap.revealSeq + 1,
      revealFocus: options?.focus ?? true
    })
  }

  requestClose(): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, closeSeq: snap.closeSeq + 1 })
  }

  setPinned(pinned: boolean): void {
    const snap = this.getSnapshot()
    if (snap.pinned !== pinned) this.publish({ ...snap, pinned })
  }

  togglePinned(): void { this.setPinned(!this.getSnapshot().pinned) }

  dismissPasswordPrompt(): void {
    const snap = this.getSnapshot()
    if (snap.passwordPrompt) this.publish({ ...snap, passwordPrompt: null })
  }

  /** Shows `replacement` when the target matches `predicate`, even while it is pinned: what was pinned is gone. */
  replaceTargetIf(predicate: (target: SsisPropertyTarget) => boolean, replacement: SsisPropertyTarget): void {
    const snap = this.getSnapshot()
    if (!this.disposed && snap.target && predicate(snap.target)) this.publish({ ...snap, target: replacement, pinned: false })
  }

  /** Clears the target when it belongs to `packageId` (package closed) or matches `predicate`. */
  clearTargetIf(predicate: (target: SsisPropertyTarget) => boolean): void {
    const snap = this.getSnapshot()
    if (snap.target && predicate(snap.target)) this.publish({ ...snap, target: null, pinned: false })
  }

  // ---------------------------------------------------------------------------
  // Live sources (open designers)
  // ---------------------------------------------------------------------------

  registerLiveSource(source: SsisLivePropertySource): Disposable {
    const prevUnsub = this.sourceUnsubs.get(source.key)
    prevUnsub?.()
    this.sources.set(source.key, source)
    this.sourceUnsubs.set(source.key, source.subscribe(() => this.bumpSources()))
    // First the source, then its clean draft from the file goes: the pane never has neither.
    this.bumpSources()
    if (source.key === liveSourceKeyForPackage(source.packageId)) {
      const existingDraft = this.drafts.get(`package:${source.packageId}`)
      if (existingDraft && !existingDraft.saving) this.handOverDraft(source, existingDraft)
    }
    return {
      dispose: () => {
        if (this.sources.get(source.key) !== source) return
        this.sources.delete(source.key)
        this.sourceUnsubs.get(source.key)?.()
        this.sourceUnsubs.delete(source.key)
        this.bumpSources()
      }
    }
  }

  /** The open designer takes the place of the file's draft. Edits made before it was there (a tab restored at startup) go on in it, unsaved. */
  private handOverDraft(source: SsisLivePropertySource, draft: SsisPropertyDraft): boolean {
    if (draft.dirty) {
      const { base, value } = draft as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
      if (!source.takeFileEdits?.(base.properties, value.properties)) return false
    }
    this.clearDraft(draft.targetKey)
    return true
  }

  /** A designer could not load its package: until this is disposed (a retry, a closed tab), nothing waits for its live source. */
  registerLoadFailure(packageId: string, message: string): Disposable {
    const failure = { message }
    this.loadFailures.set(packageId, failure)
    this.bumpSources()
    return {
      dispose: () => {
        if (this.loadFailures.get(packageId) !== failure) return
        this.loadFailures.delete(packageId)
        this.bumpSources()
      }
    }
  }

  /** Why the open designer of `packageId` could not load it; undefined while it loads or once it has. */
  loadFailure(packageId: string): string | undefined { return this.loadFailures.get(packageId)?.message }

  liveSource(key: string): SsisLivePropertySource | undefined { return this.sources.get(key) }

  liveSourceFor(target: SsisPropertyTarget): SsisLivePropertySource | undefined {
    const key = liveSourceKeyFor(target)
    return key ? this.sources.get(key) : undefined
  }

  /** True when `packageId` is open and loaded in a designer (its edits must route through the live model). */
  hasLivePackage(packageId: string): boolean {
    return this.sources.has(liveSourceKeyForPackage(packageId))
  }

  // ---------------------------------------------------------------------------
  // Disk-backed drafts (.dtproj, .conmgr, closed .dtsx) & write-only passwords
  // ---------------------------------------------------------------------------

  draft<T>(targetKey: string): SsisPropertyDraft<T> | undefined {
    return this.drafts.get(targetKey) as SsisPropertyDraft<T> | undefined
  }

  setDraft<T>(draft: SsisPropertyDraft<T>): void {
    if (this.disposed) return
    const prev = this.drafts.get(draft.targetKey)
    const contentChanged = !prev || prev.value !== draft.value || prev.dirty !== draft.dirty
    this.drafts.set(draft.targetKey, draft)
    if (!draft.error) this.withdrawFailure(prev)
    if (contentChanged || !this.draftEditRevs.has(draft.targetKey)) {
      this.draftRevCounter += 1
      this.draftEditRevs.set(draft.targetKey, this.draftRevCounter)
    }
    this.syncDirtyRegistration(draft)
    this.bumpDrafts()
  }

  /** A failed save's notification goes with its error: the next edit or save, a revert, or the end of the draft. */
  private withdrawFailure(draft: SsisPropertyDraft | undefined): void {
    if (draft?.error) this.host?.dismissNotice?.(`ssis:props-err:${draft.targetKey}`)
  }

  /** The package's tab was closed: its file can be saved here again, so a save refused for that tab no longer needs saying. */
  packageClosed(packageId: string): void {
    const draft = this.drafts.get(`package:${packageId}`)
    if (draft?.error && draft.error === openInDesignerProblem(draft.label)) this.setDraft({ ...draft, error: undefined })
  }

  clearDraft(targetKey: string): void {
    this.withdrawFailure(this.drafts.get(targetKey))
    const hadDraft = this.drafts.delete(targetKey)
    const hadPwd = this.pendingConnPasswords.delete(targetKey)
    this.draftEditRevs.delete(targetKey)
    this.disposeDirtyRegistration(targetKey)
    const snap = this.getSnapshot()
    const clearPrompt = snap.passwordPrompt?.targetKey === targetKey
    if (hadDraft || hadPwd || clearPrompt) {
      this.draftRevCounter += 1
      this.publish({
        ...snap,
        draftsRev: snap.draftsRev + 1,
        ...(clearPrompt ? { passwordPrompt: null } : {})
      })
    }
  }

  revertDraft(targetKey: string, options?: { readonly silent?: boolean }): void {
    const existing = this.drafts.get(targetKey)
    this.pendingConnPasswords.delete(targetKey)
    this.draftEditRevs.delete(targetKey)
    if (!existing) {
      this.disposeDirtyRegistration(targetKey)
      return
    }
    const reverted: SsisPropertyDraft = {
      ...existing,
      value: existing.base,
      dirty: false,
      saving: false,
      error: undefined
    }
    this.drafts.set(targetKey, reverted)
    this.withdrawFailure(existing)
    this.draftRevCounter += 1
    this.disposeDirtyRegistration(targetKey)
    const snap = this.getSnapshot()
    const clearPrompt = snap.passwordPrompt?.targetKey === targetKey
    this.publish({
      ...snap,
      draftsRev: snap.draftsRev + 1,
      ...(clearPrompt ? { passwordPrompt: null } : {})
    })
    if (!options?.silent) {
      this.host?.notify?.({
        key: `ssis:props-revert:${targetKey}`,
        severity: 'info',
        message: `Reverted unsaved changes to ${existing.label}.`
      })
    }
  }

  /** Called when `confirmDirtyDocument`/`confirmDirtyDocs` discards a `ssis-props:*` dirty entry. */
  discardByDirtyDocId(docId: string): void {
    if (!docId.startsWith('ssis-props:')) return
    const targetKey = docId.slice('ssis-props:'.length)
    this.revertDraft(targetKey, { silent: true })
  }

  /** Write-only pending password for a connection manager draft; never serialized into snapshots. */
  hasPendingConnectionPassword(targetKey: string): boolean {
    const pwd = this.pendingConnPasswords.get(targetKey)
    return Boolean(pwd && pwd.length > 0)
  }

  setPendingConnectionPassword(targetKey: string, password: string): void {
    if (this.disposed || !password) return
    const cur = this.drafts.get(targetKey)
    if (!cur) return
    this.pendingConnPasswords.set(targetKey, password)
    this.draftRevCounter += 1
    this.draftEditRevs.set(targetKey, this.draftRevCounter)
    this.setDraft({ ...cur, dirty: true, error: undefined })
  }

  /** Describes what `Ctrl+S` / `File › Save` should persist when the Properties pane is active. */
  activeTargetSaveDescriptor(): { readonly dirtyDocId?: string; readonly livePackageId?: string } | null {
    const target = this.getSnapshot().target
    if (!target) return null
    const live = this.liveSourceFor(target)
    if (live) return { livePackageId: live.packageId }
    return { dirtyDocId: propertiesDirtyDocId(propertyTargetKey(target)) }
  }

  clearPendingConnectionPassword(targetKey: string): void {
    if (this.pendingConnPasswords.delete(targetKey)) {
      this.draftRevCounter += 1
      this.bumpDrafts()
    }
  }

  dirtyDraftKeys(): readonly string[] {
    return [...this.drafts.values()].filter(d => d.dirty).map(d => d.targetKey)
  }

  dirtyDrafts(): readonly SsisPropertyDraft[] {
    return [...this.drafts.values()].filter(d => d.dirty)
  }

  /**
   * Saves a disk-backed draft (`.dtproj`, closed `.dtsx`, or `.conmgr`). Safe to call even when the Properties pane
   * is closed/unmounted (e.g. from solution close or File › Save). If upgrading an unencrypted `.dtproj` into a
   * password-encrypted mode without a supplied password, reveals the Properties pane with the password modal and
   * returns `false` so any pending close waits cleanly.
   */
  async saveDraft(
    targetKey: string,
    pwdOptions?: { readonly password: string; readonly rememberInVault: boolean; readonly includeSessionPasswords?: boolean }
  ): Promise<boolean> {
    if (this.disposed || !this.host) return false
    const current = this.drafts.get(targetKey)
    if (!current) return true

    const { target } = current

    if (target.kind === 'project') {
      if (!this.host.saveProjectProperties) return false
      const projDraft = current as SsisPropertyDraft<SsisProjectPropertiesDto>
      const base = projDraft.base
      const next = projDraft.value
      const protectionChanged = next.protectionLevel !== base.protectionLevel
      const upgradingFromUnencryptedToPassword = protectionChanged
        && !base.requiresPassword
        && isPasswordProtectionLevel(next.protectionLevel)

      // Only prompt for a new password when upgrading from unencrypted → password-encrypted mode.
      // Switching EncryptSensitiveWithPassword ↔ EncryptAllWithPassword uses the already-unlocked session password.
      if (upgradingFromUnencryptedToPassword && !pwdOptions) {
        const snap = this.getSnapshot()
        this.publish({
          ...snap,
          target,
          pinned: false,
          revealSeq: snap.revealSeq + 1,
          revealFocus: true,
          passwordPrompt: {
            projectId: target.projectId,
            targetKey,
            projectName: next.name,
            nextProtectionLevel: next.protectionLevel,
            packageCount: next.packageCount,
            connectionCount: next.connectionCount,
            error: '',
            busy: false
          }
        })
        return false
      }

      this.setDraft<SsisProjectPropertiesDto>({ ...projDraft, saving: true, error: undefined })
      if (pwdOptions) {
        const snap = this.getSnapshot()
        if (snap.passwordPrompt?.targetKey === targetKey) {
          this.publish({ ...snap, passwordPrompt: { ...snap.passwordPrompt, busy: true, error: '' } })
        }
      }

      try {
        const saved = await this.host.saveProjectProperties({
          projectId: target.projectId,
          description: next.description,
          targetServerVersion: next.targetServerVersion,
          ...(protectionChanged ? { protectionLevel: next.protectionLevel, cascadeProtectionLevel: true } : {}),
          ...(pwdOptions ? {
            password: pwdOptions.password,
            rememberInVault: pwdOptions.rememberInVault,
            ...(pwdOptions.includeSessionPasswords ? { includeSessionPasswords: true } : {}),
            cascadeProtectionLevel: true
          } : {}),
          properties: next.properties
        })
        if (this.disposed) return true
        this.setDraft<SsisProjectPropertiesDto>({
          targetKey,
          target,
          label: `${saved.properties.name}.dtproj`,
          base: saved.properties,
          value: saved.properties,
          dirty: false,
          saving: false
        })
        const snap = this.getSnapshot()
        if (snap.passwordPrompt?.targetKey === targetKey) {
          this.publish({ ...snap, passwordPrompt: null })
        }
        const cascadeSuffix = saved.cascadedPackages > 0 || saved.cascadedConnections > 0
          ? ` (updated ${saved.cascadedPackages} ${saved.cascadedPackages === 1 ? 'package' : 'packages'}, ${saved.cascadedConnections} ${saved.cascadedConnections === 1 ? 'connection' : 'connections'})`
          : ''
        this.host.notify?.({
          key: `ssis:props-save:${targetKey}`,
          severity: saved.vaultWarning ? 'warning' : 'info',
          message: saved.vaultWarning
            ? `Saved ${saved.properties.name}.dtproj${cascadeSuffix}. ${saved.vaultWarning}`
            : `Saved ${saved.properties.name}.dtproj${cascadeSuffix}.`
        })
        return true
      } catch (err) {
        if (this.disposed) return false
        const msg = err instanceof Error ? err.message : 'Could not save project properties.'
        const latest = this.draft<SsisProjectPropertiesDto>(targetKey) ?? projDraft
        this.setDraft<SsisProjectPropertiesDto>({ ...latest, saving: false, error: msg })
        if (pwdOptions) {
          const snap = this.getSnapshot()
          if (snap.passwordPrompt?.targetKey === targetKey) {
            this.publish({ ...snap, passwordPrompt: { ...snap.passwordPrompt, busy: false, error: msg } })
          }
        }
        this.host.notify?.({ key: `ssis:props-err:${targetKey}`, severity: 'error', message: msg })
        return false
      }
    }

    if (target.kind === 'package') {
      const live = this.liveSource(liveSourceKeyForPackage(target.packageId))
      if (live) return this.handOverDraft(live, current) ? live.save() : false
      if (!this.host.savePackageProperties) return false
      const pkgDraft = current as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
      if (!pkgDraft.dirty) return true
      if (this.host.isPackageOpen?.(target.packageId)) {
        const message = openInDesignerProblem(pkgDraft.label)
        this.setDraft<SsisPackagePropertiesSnapshot>({ ...pkgDraft, error: message })
        this.host.notify?.({ key: `ssis:props-err:${targetKey}`, severity: 'error', message })
        return false
      }
      this.setDraft<SsisPackagePropertiesSnapshot>({ ...pkgDraft, saving: true, error: undefined })
      try {
        const saved = await this.host.savePackageProperties({
          packageId: target.packageId,
          packageProperties: pkgDraft.value.properties,
          ...(pkgDraft.value.fileSha256 ? { baseSha256: pkgDraft.value.fileSha256 } : {})
        })
        if (this.disposed) return true
        const nextSnap: SsisPackagePropertiesSnapshot = {
          ...pkgDraft.value,
          properties: saved.properties,
          ...(saved.fileSha256 ? { fileSha256: saved.fileSha256 } : {})
        }
        this.setDraft<SsisPackagePropertiesSnapshot>({
          targetKey,
          target,
          label: `${saved.packageName}.dtsx`,
          base: nextSnap,
          value: nextSnap,
          dirty: false,
          saving: false
        })
        this.host.notify?.({
          key: `ssis:props-save:${targetKey}`,
          severity: 'info',
          message: `Saved ${saved.packageName}.dtsx properties.`
        })
        return true
      } catch (err) {
        if (this.disposed) return false
        if (err instanceof SsisSaveDeclinedError) return this.keepDraftUnsaved(targetKey)
        const msg = err instanceof Error ? err.message : 'Could not save package properties.'
        const latest = this.draft<SsisPackagePropertiesSnapshot>(targetKey) ?? pkgDraft
        this.setDraft<SsisPackagePropertiesSnapshot>({ ...latest, saving: false, error: msg })
        this.host.notify?.({ key: `ssis:props-err:${targetKey}`, severity: 'error', message: msg })
        return false
      }
    }

    if (target.kind === 'connection') {
      if (!this.host.saveConnection) return false
      const connDraft = current as SsisPropertyDraft<SsisConnectionManagerView>
      if (!connDraft.dirty) return true
      const conn = connDraft.value
      const pendingPwd = this.pendingConnPasswords.get(targetKey)
      this.setDraft<SsisConnectionManagerView>({ ...connDraft, saving: true, error: undefined })
      try {
        const saved = await this.host.saveConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          originalId: conn.id,
          name: conn.name,
          creationName: conn.creationName,
          ...(conn.description ? { description: conn.description } : {}),
          delayValidation: conn.delayValidation,
          retainSameConnection: conn.retainSameConnection,
          connectionString: conn.sanitizedConnectionString,
          secretSlotOwnerId: conn.secretSlotOwnerId,
          propertyExpressions: conn.propertyExpressions,
          ...(conn.fileSha256 ? { baseSha256: conn.fileSha256 } : {})
        }, pendingPwd)
        this.pendingConnPasswords.delete(targetKey)
        if (this.disposed) return true
        this.setDraft<SsisConnectionManagerView>({
          targetKey,
          target,
          label: `${saved.name}${saved.scope === 'project' ? '.conmgr' : ''}`,
          base: saved,
          value: saved,
          dirty: false,
          saving: false
        })
        this.host.notify?.({
          key: `ssis:props-save:${targetKey}`,
          severity: 'info',
          message: `Saved connection manager "${saved.name}".`
        })
        return true
      } catch (err) {
        if (this.disposed) return false
        if (err instanceof SsisSaveDeclinedError) return this.keepDraftUnsaved(targetKey)
        const msg = err instanceof Error ? err.message : 'Could not save connection manager.'
        const latest = this.draft<SsisConnectionManagerView>(targetKey) ?? connDraft
        this.setDraft<SsisConnectionManagerView>({ ...latest, saving: false, error: msg })
        this.host.notify?.({ key: `ssis:props-err:${targetKey}`, severity: 'error', message: msg })
        return false
      }
    }

    return true
  }

  /** After a declined save: the draft stays as it was, unless the user chose Reload, which dropped it. */
  private keepDraftUnsaved(targetKey: string): false {
    const draft = this.drafts.get(targetKey)
    if (draft) this.setDraft({ ...draft, saving: false })
    return false
  }

  /**
   * Guards opening a closed `.dtsx` in a designer: if the user has unsaved closed-package edits in Properties,
   * confirms Save / Don't Save / Cancel first, and clears the closed-package draft on handoff.
   */
  async confirmClosedPackageBeforeOpen(packageId: string): Promise<boolean> {
    const key = `package:${packageId}`
    const existing = this.drafts.get(key)
    if (!existing) return true
    if (existing.dirty) {
      const ok = this.host?.confirmDirtyDocument
        ? await this.host.confirmDirtyDocument(propertiesDirtyDocId(key))
        : false
      if (!ok) return false
    }
    this.clearDraft(key)
    return true
  }

  /** Drops drafts, passwords, dirty registrations, and the target for projects/packages no longer in the workspace. */
  prune(valid: { readonly projectIds: ReadonlySet<string>; readonly packageIds: ReadonlySet<string> }): void {
    let changed = false
    for (const key of [...this.drafts.keys()]) {
      const [kind, id] = splitTargetKey(key)
      const keep = kind === 'package' ? valid.packageIds.has(id) : (kind === 'project' || kind === 'conn') ? valid.projectIds.has(id) : true
      if (!keep) {
        this.withdrawFailure(this.drafts.get(key))
        this.drafts.delete(key)
        this.pendingConnPasswords.delete(key)
        this.draftEditRevs.delete(key)
        this.disposeDirtyRegistration(key)
        changed = true
      }
    }
    const snap = this.getSnapshot()
    const clearPrompt = Boolean(snap.passwordPrompt && !valid.projectIds.has(snap.passwordPrompt.projectId))
    if (changed || clearPrompt) {
      this.draftRevCounter += 1
      this.publish({
        ...snap,
        draftsRev: snap.draftsRev + 1,
        ...(clearPrompt ? { passwordPrompt: null } : {})
      })
    }
    this.clearTargetIf(target => {
      if (target.kind === 'project' || target.kind === 'connection') return !valid.projectIds.has(target.projectId)
      return !valid.packageIds.has(target.packageId)
    })
  }

  disposeAll(): void {
    for (const draft of this.drafts.values()) this.withdrawFailure(draft)
    for (const key of [...this.dirtyDisposers.keys()]) {
      this.disposeDirtyRegistration(key)
    }
    this.drafts.clear()
    this.pendingConnPasswords.clear()
    this.draftEditRevs.clear()
    const snap = this.getSnapshot()
    this.publish({ ...snap, target: null, pinned: false, passwordPrompt: null, draftsRev: snap.draftsRev + 1 })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const key of [...this.dirtyDisposers.keys()]) {
      this.disposeDirtyRegistration(key)
    }
    for (const unsub of this.sourceUnsubs.values()) unsub()
    this.sourceUnsubs.clear()
    this.sources.clear()
    this.drafts.clear()
    this.pendingConnPasswords.clear()
    this.draftEditRevs.clear()
    this.clearListeners()
  }

  private syncDirtyRegistration(draft: SsisPropertyDraft): void {
    if (!this.host) return
    const key = draft.targetKey
    const docId = propertiesDirtyDocId(key)
    if (!draft.dirty) {
      this.disposeDirtyRegistration(key)
      return
    }
    const rev = this.draftEditRevs.get(key) ?? this.draftRevCounter
    const existing = this.dirtyDisposers.get(key)
    if (!existing || existing.revision !== rev) {
      existing?.dispose()
      const projectId = 'projectId' in draft.target ? draft.target.projectId : undefined
      const disp = this.host.registerDirtyDocument({
        id: docId,
        name: draft.label,
        ...(projectId ? { projectId } : {}),
        // The target may name the connection by Solution Explorer's id for it; the value holds the listed one.
        ...(draft.target.kind === 'connection' ? { connection: connectionOf(draft.value as SsisConnectionManagerView) } : {}),
        revision: rev
      }, () => this.saveDraft(key))
      this.dirtyDisposers.set(key, { revision: rev, dispose: () => disp.dispose() })
    }
  }

  private disposeDirtyRegistration(targetKey: string): void {
    const existing = this.dirtyDisposers.get(targetKey)
    if (existing) {
      existing.dispose()
      this.dirtyDisposers.delete(targetKey)
    }
    this.host?.markDocumentClean(propertiesDirtyDocId(targetKey))
  }

  private bumpSources(): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, sourcesRev: snap.sourcesRev + 1 })
  }

  private bumpDrafts(): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, draftsRev: snap.draftsRev + 1 })
  }
}

function connectionOf({ id, packageId }: SsisConnectionManagerView): NonNullable<SsisDirtyDocument['connection']> {
  return { id, ...(packageId ? { packageId } : {}) }
}

function splitTargetKey(key: string): readonly [string, string] {
  const sep = key.indexOf(':')
  if (sep < 0) return [key, '']
  const kind = key.slice(0, sep)
  const rest = key.slice(sep + 1)
  const next = rest.indexOf(':')
  return [kind, next < 0 ? rest : rest.slice(0, next)]
}
