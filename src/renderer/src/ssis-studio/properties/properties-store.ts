// Selection bus and durable state for SSIS Studio's docked Properties pane (F4).
// Canvases, Solution Explorer and the Connection Managers tray publish the inspected target here; open package
// designers register a live source so pane edits commit straight into their Undo/Redo history, while disk-backed
// targets (.dtproj, .conmgr, closed .dtsx) keep their drafts here so they survive the pane being hidden or popped out.
import type { IconId } from '../../../../shared/icons'
import type {
  SsisPropertyDescriptor,
  SsisPropertyTarget
} from '../../../../shared/ssis-studio/properties'
import { SnapshotStore } from '../../core/store'
import type { Disposable } from '../../core/types'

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
 * Data Flow per task). Edits apply to the designer's history as one undoable step and mark the package dirty;
 * `save()` is the designer's own Ctrl+S.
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
  applyExpression(target: SsisPropertyTarget, expressionName: string, expression: string | undefined): boolean
  /** Whether `target` takes custom XML attributes (package, executable, event handler). */
  supportsCustomAttributes(target: SsisPropertyTarget): boolean
  /** Adds a custom XML attribute; returns an error message, or null on success. */
  addCustomAttribute?(target: SsisPropertyTarget, key: string, value: string): string | null
  removeCustomAttribute?(target: SsisPropertyTarget, key: string): boolean
  /** Objects offered by the pane's Object Picker while this source's package is active. */
  objects(): readonly SsisPropertyObjectOption[]
  isDirty(): boolean
  save(): void
  /** Opens the rich editor (double-click equivalent) for the target, when one exists. */
  editRich?(target: SsisPropertyTarget): void
  /** Optional project id used for `fx` Expression Editor variable scope. */
  readonly expressionScopeId?: (target: SsisPropertyTarget) => string | undefined
}

export type SsisPropertySelectOrigin = 'selection' | 'explicit'

export interface SsisPropertiesSnapshot {
  readonly target: SsisPropertyTarget | null
  readonly pinned: boolean
  /** Bumps when a command asks the shell to reveal (and focus) the Properties pane. */
  readonly revealSeq: number
  readonly revealFocus: boolean
  /** Bumps when a toolbar toggle asks the shell to close the Properties pane. */
  readonly closeSeq: number
  /** Bumps whenever a live source registers, unregisters or changes. */
  readonly sourcesRev: number
  /** Bumps whenever a disk-backed draft changes. */
  readonly draftsRev: number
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

/** Dirty-document id the pane registers for a disk-backed draft. */
export function propertiesDirtyDocId(targetKey: string): string {
  return `ssis-props:${targetKey}`
}

export interface SsisPropertyDraft<T = unknown> {
  readonly targetKey: string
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
 */
export class SsisPropertiesStore extends SnapshotStore<SsisPropertiesSnapshot> implements Disposable {
  private readonly sources = new Map<string, SsisLivePropertySource>()
  private readonly sourceUnsubs = new Map<string, () => void>()
  private readonly drafts = new Map<string, SsisPropertyDraft>()
  private disposed = false

  constructor() {
    super({ target: null, pinned: false, revealSeq: 0, revealFocus: false, closeSeq: 0, sourcesRev: 0, draftsRev: 0 })
  }

  get target(): SsisPropertyTarget | null { return this.getSnapshot().target }
  get pinned(): boolean { return this.getSnapshot().pinned }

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
    this.bumpSources()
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

  liveSource(key: string): SsisLivePropertySource | undefined { return this.sources.get(key) }

  liveSourceFor(target: SsisPropertyTarget): SsisLivePropertySource | undefined {
    const key = liveSourceKeyFor(target)
    return key ? this.sources.get(key) : undefined
  }

  /** True when `packageId` is open in a designer (its edits must route through the live model). */
  hasLivePackage(packageId: string): boolean {
    return this.sources.has(liveSourceKeyForPackage(packageId))
  }

  // ---------------------------------------------------------------------------
  // Disk-backed drafts (.dtproj, .conmgr, closed .dtsx)
  // ---------------------------------------------------------------------------

  draft<T>(targetKey: string): SsisPropertyDraft<T> | undefined {
    return this.drafts.get(targetKey) as SsisPropertyDraft<T> | undefined
  }

  setDraft<T>(draft: SsisPropertyDraft<T>): void {
    if (this.disposed) return
    this.drafts.set(draft.targetKey, draft)
    this.bumpDrafts()
  }

  clearDraft(targetKey: string): void {
    if (this.drafts.delete(targetKey)) this.bumpDrafts()
  }

  dirtyDraftKeys(): readonly string[] {
    return [...this.drafts.values()].filter(d => d.dirty).map(d => d.targetKey)
  }

  /** Drops drafts and the target for projects/packages no longer in the workspace. */
  prune(valid: { readonly projectIds: ReadonlySet<string>; readonly packageIds: ReadonlySet<string> }): void {
    let changed = false
    for (const key of [...this.drafts.keys()]) {
      const [kind, id] = splitTargetKey(key)
      const keep = kind === 'package' ? valid.packageIds.has(id) : (kind === 'project' || kind === 'conn') ? valid.projectIds.has(id) : true
      if (!keep) { this.drafts.delete(key); changed = true }
    }
    if (changed) this.bumpDrafts()
    this.clearTargetIf(target => {
      if (target.kind === 'project' || target.kind === 'connection') return !valid.projectIds.has(target.projectId)
      return !valid.packageIds.has(target.packageId)
    })
  }

  disposeAll(): void {
    this.drafts.clear()
    const snap = this.getSnapshot()
    this.publish({ ...snap, target: null, pinned: false, draftsRev: snap.draftsRev + 1 })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsub of this.sourceUnsubs.values()) unsub()
    this.sourceUnsubs.clear()
    this.sources.clear()
    this.drafts.clear()
    this.clearListeners()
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

function splitTargetKey(key: string): readonly [string, string] {
  const sep = key.indexOf(':')
  if (sep < 0) return [key, '']
  const kind = key.slice(0, sep)
  const rest = key.slice(sep + 1)
  const next = rest.indexOf(':')
  return [kind, next < 0 ? rest : rest.slice(0, next)]
}
