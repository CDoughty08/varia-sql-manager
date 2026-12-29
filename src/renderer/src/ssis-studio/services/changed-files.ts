import { ssisFileChangedCode, ssisNotSavedMessage, ssisPackageFileLimits, type SsisChangedFileRef, type SsisOutsideChange, type SsisPackageFileCheck } from '../../../../shared/ssis-studio/package-files'
import type { ApiResult } from '../../../../shared/contracts'
import type { SsisConnectionManagerView, SsisSaveConnectionManagerInput } from '../../../../shared/ssis-studio/connections'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../../services/files'
import { unwrap, type SsisServiceHost } from './types'

/** The user kept a save from replacing another program's change: nothing was written, and nothing went wrong. */
export class SsisSaveDeclinedError extends Error {
  constructor() { super(ssisNotSavedMessage) }
}

/** What an editor shows for a save that did not happen; a save the user declined needs no message. */
export function saveFailureText(error: unknown, fallback: string): string {
  if (error instanceof SsisSaveDeclinedError) return ''
  return error instanceof Error ? error.message : fallback
}

/** Dirty document ID prefix for an open SSIS task/component/constraint modal editor tied to a package. */
export const ssisEditorDirtyDocPrefix = (packageId: string): string => `ssis-editor:${packageId}:`

/** Whether a dirty document ID represents an open SSIS modal editor (optionally scoped to one package). */
export function isSsisEditorDirtyDoc(docId: string, packageId?: string): boolean {
  return packageId !== undefined ? docId.startsWith(ssisEditorDirtyDocPrefix(packageId)) : docId.startsWith('ssis-editor:')
}

/** What an editor edits, as its dirty document ID names it: a task or container, a precedence constraint, or a Data Flow component. */
export type SsisEditorKind = 'exec' | 'pc' | 'comp'

/** The package's open editors with changes, optionally only those of some kinds. */
export function ssisEditorsWithChanges(docs: readonly SsisDirtyDocument[] | undefined, packageId: string, kinds?: readonly SsisEditorKind[]): readonly SsisDirtyDocument[] {
  const prefix = ssisEditorDirtyDocPrefix(packageId)
  return (docs ?? []).filter(doc => kinds ? kinds.some(kind => doc.id.startsWith(`${prefix}${kind}:`)) : doc.id.startsWith(prefix))
}

/** Extracts the owning `packageId` from an `ssis-editor:<packageId>:<targetKey>` dirty document, or undefined. */
export function ssisEditorPackageId(docOrId: SsisDirtyDocument | string): string | undefined {
  const docId = typeof docOrId === 'string' ? docOrId : docOrId.id
  if (!docId.startsWith('ssis-editor:')) return undefined
  if (typeof docOrId !== 'string' && docOrId.packageId) return docOrId.packageId
  const rest = docId.slice('ssis-editor:'.length)
  for (const marker of [':exec:', ':pc:', ':comp:']) {
    const idx = rest.lastIndexOf(marker)
    if (idx > 0) return rest.slice(0, idx)
  }
  const sep = rest.indexOf(':')
  return sep > 0 ? rest.slice(0, sep) : undefined
}

/** Whether a dirty document belongs to a package designer tab (Control Flow, Data Flow, or open task/component/constraint editor). */
export function isPackageDesignerDirtyDoc(docId: string, packageId: string): boolean {
  return docId === `pkg:${packageId}` || docId.startsWith(`df:${packageId}:`) || isSsisEditorDirtyDoc(docId, packageId)
}

/** Whether a dirty document is one of the package's editors: designer, data flow, open modal editor, Variables, Properties or a connection manager in it. */
export function isPackageDirtyDoc({ id: docId, connection }: SsisDirtyDocument, packageId: string): boolean {
  return connection?.packageId === packageId
    || isPackageDesignerDirtyDoc(docId, packageId)
    || docId === `ssis-vars:${packageId}`
    || docId === `ssis-props:package:${packageId}`
}

export interface SaveChangeActions {
  readonly reload: () => void
  /** Cancel left the file at `fileSha256`, another program's version. */
  readonly declined?: (fileSha256: string) => void
  /** Varia's own version to save on top of, when an earlier Overwrite covers an editor that holds `base`. */
  readonly accepted?: (base: string | undefined) => string | undefined
  /** The file now holds `written`; `overwrote` when the user let this save replace another program's version. */
  readonly saved?: (written: string | undefined, overwrote: boolean) => void
}

/** The version a save wrote, which every kind of save returns: a data flow's within the data flow it read back. */
function writtenVersion(value: unknown): string | undefined {
  const saved = value as { readonly fileSha256?: string; readonly dataFlow?: { readonly fileSha256?: string } } | undefined
  return saved?.fileSha256 ?? saved?.dataFlow?.fileSha256
}

/**
 * Runs a save based on the file version `baseSha256`. When another program has changed the file since, the user picks
 * Overwrite, Reload or Cancel. Overwrite covers the package's other editors too, but it is used up once the version asked
 * about has been replaced: that version put back on disk asks again, as any further change does.
 */
export async function saveUnlessChanged<T>(
  host: SsisServiceHost,
  file: SsisChangedFileRef,
  baseSha256: string | undefined,
  save: (base: { readonly baseSha256?: string }) => Promise<ApiResult<T>>,
  actions: SaveChangeActions
): Promise<T> {
  let base = host.detectExternalChanges() ? baseSha256 : undefined
  let overwrote = false
  for (;;) {
    const result = await save(base ? { baseSha256: base } : {})
    if (result.ok) {
      actions.saved?.(writtenVersion(result.value), overwrote)
      return result.value
    }
    const confirm = host.api.ssisStudio?.confirmFileOverwrite
    if (result.code !== ssisFileChangedCode || !confirm) return unwrap(result)
    const accepted = actions.accepted?.(baseSha256)
    if (accepted && accepted !== base) { base = accepted; continue }
    const { answer, fileSha256 } = unwrap(await confirm(file))
    if (host.isDisposed()) throw new SsisSaveDeclinedError()
    if (answer === 'reload') actions.reload()
    if (answer === 'cancel' && fileSha256) actions.declined?.(fileSha256)
    if (answer !== 'overwrite') throw new SsisSaveDeclinedError()
    base = fileSha256
    overwrote = true
  }
}

/** The user's last answer about an outside version of a package. */
interface OutsideChangeAnswer {
  /** The versions its editors held then. One of them on disk again, or a version read later, is not part of the answer. */
  readonly covers: Set<string>
  /** What those editors count as based on since: the version Varia wrote over the outside one, or the one left in place. */
  readonly sha256: string
  readonly overwrite: boolean
}

/** What the user has answered about outside changes to open packages, for their saves and for the check on focus. */
export class PackageChangeGuard {
  private readonly answers = new Map<string, OutsideChangeAnswer>()
  /** The versions of each package its editors were given, by a load or by their own save. */
  private readonly given = new Map<string, Set<string>>()
  /** Packages already reported as deleted, so each focus does not repeat the notice. */
  private readonly missingPackages = new Set<string>()
  /** Saves of each package, native editors included: how many run now and how many ever started. */
  private readonly saves = new Map<string, { running: number; started: number }>()
  /** Packages a check left out because they were being saved. */
  private readonly unchecked = new Set<string>()
  private checkAgain: (() => void) | undefined

  constructor(private readonly host: SsisServiceHost, private readonly refreshConnections: (projectId: string) => void) {}

  /** An editor now holds this version of the package, read or written after any earlier answer. */
  give(packageId: string | undefined, sha256: string | undefined): void {
    if (!packageId || !sha256) return
    const given = this.given.get(packageId)
    if (given) given.add(sha256)
    else this.given.set(packageId, new Set([sha256]))
    this.answers.get(packageId)?.covers.delete(sha256)
  }

  private answer(packageId: string, held: readonly string[], sha256: string, overwrite: boolean): void {
    this.answers.set(packageId, { covers: new Set([...this.given.get(packageId) ?? [], ...held]), sha256, overwrite })
  }

  /** Runs a save of the package, which `check` waits for: the file and the editors' versions only agree once it ends. */
  async saving<T>(packageId: string | undefined, run: () => Promise<T>): Promise<T> {
    if (!packageId) return run()
    const saves = this.saves.get(packageId) ?? { running: 0, started: 0 }
    this.saves.set(packageId, saves)
    saves.running += 1
    saves.started += 1
    try { return await run() }
    finally {
      saves.running -= 1
      if (!saves.running && this.unchecked.delete(packageId)) this.checkAgain?.()
    }
  }

  private savesStarted(packageId: string): number { return this.saves.get(packageId)?.started ?? 0 }

  /** Whether a save of the package runs, or began after the first `started`, so a check has to come back to it. */
  private leaveToSave(packageId: string, started: number): boolean {
    if (this.saves.get(packageId)?.running) this.unchecked.add(packageId)
    else if (this.savesStarted(packageId) !== started) this.checkAgain?.()
    else return false
    return true
  }

  private writing<T>(packageId: string | undefined, save: () => Promise<T>): Promise<T> {
    return packageId ? this.host.packageLinks.track(packageId, () => this.saving(packageId, save)) : save()
  }

  save<I extends { readonly packageId: string; readonly baseSha256?: string }, T>(input: I, write: (input: I) => Promise<ApiResult<T>>): Promise<T> {
    const { baseSha256, ...edit } = input
    return this.writing(input.packageId, () => saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => write({ ...edit, ...base } as I), this.actions(input.packageId, baseSha256)))
  }

  /**
   * Whether another program has changed the package since an editor was given the version `held`. Varia's own later writes do not
   * count. Anything that keeps the file from being compared does: then only what is read from it now is known to be in it.
   */
  async changedOutside(packageId: string, held: string | undefined): Promise<boolean> {
    const check = this.host.api.ssisStudio?.checkPackageFiles
    if (!held || !check) return true
    const result = await check({ packages: [{ packageId, known: [held] }] }).catch(() => undefined)
    return !result?.ok || result.value.find(file => file.packageId === packageId)?.state !== 'unchanged'
  }

  /** Runs a native editor of the package. Main saves its changes and asks about an outside change; the answer counts here as any other does. */
  native<T extends { readonly supported: boolean; readonly outsideChange?: SsisOutsideChange }>(packageId: string, run: () => Promise<T>): Promise<T> {
    return this.saving(packageId, async () => {
      const result = await run(), change = result.outsideChange
      if (!change || this.host.isDisposed()) return result
      if (change.answer === 'reload') this.reload(packageId)
      else if (change.fileSha256) this.answer(packageId, [], change.fileSha256, change.answer === 'overwrite')
      return result
    })
  }

  /** A project's connection manager is its own `.conmgr` file; a package's is part of the package. */
  saveConnection(
    input: SsisSaveConnectionManagerInput,
    write: (input: SsisSaveConnectionManagerInput) => Promise<ApiResult<SsisConnectionManagerView>>,
    closeEditor: () => void
  ): Promise<SsisConnectionManagerView> {
    const { baseSha256, ...edit } = input
    const packageId = edit.scope === 'package' ? edit.packageId : undefined
    const file = packageId
      ? { packageId }
      : { projectId: edit.projectId, connectionManagerId: edit.originalId ?? '' }
    return this.writing(packageId, () => saveUnlessChanged(this.host, file, baseSha256, base => write({ ...edit, ...base }), {
      ...this.actions(packageId, baseSha256),
      reload: () => {
        closeEditor()
        if (packageId) return this.reload(packageId)
        this.discard(doc => doc.projectId === edit.projectId && doc.connection?.id === edit.originalId)
        this.refreshConnections(edit.projectId)
      }
    }))
  }

  private actions(packageId: string | undefined, held: string | undefined): SaveChangeActions {
    if (!packageId) return { reload: () => {} }
    return {
      reload: () => this.reload(packageId),
      declined: fileSha256 => this.answer(packageId, held ? [held] : [], fileSha256, false),
      accepted: base => {
        const answer = this.answers.get(packageId)
        return answer?.overwrite && base && answer.covers.has(base) ? answer.sha256 : undefined
      },
      saved: (written, overwrote) => {
        if (overwrote && written) this.answer(packageId, held ? [held] : [], written, true)
        this.give(packageId, written)
      }
    }
  }

  private discard(belongs: (doc: SsisDirtyDocument) => boolean): void {
    for (const { doc } of [...this.host.dirtyMap.values()]) if (belongs(doc)) this.host.discardDirtyDocument(doc.id)
  }

  /** Reads a package again in every open editor, losing their unsaved edits to it. */
  reload(packageId: string): void {
    const { packageLinks } = this.host
    if (packageLinks.isLocked(packageId)) {
      void packageLinks.whenFree(packageId).then(() => { if (!this.host.isDisposed()) this.reload(packageId) })
      return
    }
    this.answers.delete(packageId)
    this.given.delete(packageId)
    this.discard(doc => isPackageDirtyDoc(doc, packageId))
    this.host.emitPackageReload(packageId)
    this.host.raisePackageReload([packageId])
    const owner = this.host.solutionForPackage(packageId)
    this.refreshConnections(owner?.projects.find(project => project.packages.some(pkg => pkg.id === packageId))?.id ?? packageId)
  }

  /**
   * Visual Studio's check when the window gets focus: asks about each open package another program changed, or reloads
   * it silently when it has no unsaved edits and `autoReload` is on. A package kept as it is is asked about again only
   * when its file changes again, and its next save asks first. A package being saved is left to the save's own question;
   * `again` asks for another check once it has ended.
   */
  async check(
    all: readonly { readonly packageId: string; readonly name: string; readonly known: readonly string[] }[],
    options: { readonly autoReload: boolean; readonly deleted: (name: string) => void; readonly again: () => void }
  ): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.checkPackageFiles || !ssis.confirmPackageReload) return
    this.checkAgain = options.again
    const started = new Map(all.map(({ packageId }) => [packageId, this.savesStarted(packageId)]))
    const saved = (packageId: string) => this.leaveToSave(packageId, started.get(packageId)!)
    const open = all.filter(({ packageId }) => !saved(packageId))
    if (open.length === 0) return
    const held = new Map(open.map(({ packageId, known }) => [packageId, known]))
    const packages = open.map(({ packageId, known }) => {
      const answer = this.answers.get(packageId)
      return { packageId, known: answer ? [...new Set(known.map(version => answer.covers.has(version) ? answer.sha256 : version))] : known }
    })
    const checks: SsisPackageFileCheck[] = []
    for (let start = 0; start < packages.length; start += ssisPackageFileLimits.maxFiles) {
      checks.push(...unwrap(await ssis.checkPackageFiles({ packages: packages.slice(start, start + ssisPackageFileLimits.maxFiles) })))
    }
    const names = new Map(open.map(item => [item.packageId, item.name]))
    for (const check of checks) {
      if (check.state !== 'missing') this.missingPackages.delete(check.packageId)
      else if (!this.missingPackages.has(check.packageId)) {
        this.missingPackages.add(check.packageId)
        options.deleted(names.get(check.packageId) ?? 'The package')
      }
    }
    const isDirty = (packageId: string) => [...this.host.dirtyMap.values()].some(({ doc }) => isPackageDirtyDoc(doc, packageId))
    const silent = (packageId: string) => options.autoReload && !isDirty(packageId)
    // The outside change may be gone again, leaving the very version the editors hold.
    const changed = checks.filter(check => check.state === 'changed' && !held.get(check.packageId)?.every(version => version === check.fileSha256))
    let forAll: 'yes' | 'no' | undefined
    for (const [index, { packageId, fileSha256 }] of changed.entries()) {
      if (this.host.isDisposed()) return
      if (saved(packageId)) continue
      let reload = silent(packageId) || forAll === 'yes'
      if (!reload && !forAll) {
        const more = changed.slice(index + 1).some(later => !silent(later.packageId))
        const ask = async (dirty: boolean) => {
          const answer = unwrap(await ssis.confirmPackageReload!({ packageId, dirty, more: more && !forAll }))
          if (answer === 'yesToAll') forAll = 'yes'
          if (answer === 'noToAll') forAll = 'no'
          return answer === 'yes' || answer === 'yesToAll'
        }
        const dirty = isDirty(packageId)
        reload = await ask(dirty)
        // An edit made in another window while the question was open was not part of it.
        if (reload && !dirty && isDirty(packageId)) reload = await ask(true)
      }
      if (reload) this.reload(packageId)
      else if (fileSha256 && !saved(packageId)) this.answer(packageId, held.get(packageId) ?? [], fileSha256, false)
    }
  }
}

/** Waits until the document's package is not locked by a link. An editor that links waits for that itself, as its save is the rest of the same Apply. */
export async function waitForLink({ dirtyMap, packageLinks }: Pick<SsisServiceHost, 'dirtyMap' | 'packageLinks'>, id: string): Promise<void> {
  for (;;) {
    const doc = dirtyMap.get(id)?.doc
    const locked = doc && !isSsisEditorDirtyDoc(id) && [...packageLinks.getSnapshot()].find(packageId => isPackageDirtyDoc(doc, packageId))
    if (!locked) return
    await packageLinks.whenFree(locked)
  }
}

/** Saves the documents one by one, as they change. A package whose open editor could not apply its changes is not written without them. */
export async function saveOneByOne(guard: Pick<SsisDirtyCloseGuard, 'saveDocument'>, dirtyMap: SsisServiceHost['dirtyMap'], dirtyIds: () => readonly string[]): Promise<boolean> {
  const attempted = new Set<string>(), heldBack = new Set<string>()
  let allSaved = true
  for (;;) {
    const nextId = dirtyIds().find(id => !attempted.has(id) && ![...heldBack].some(packageId => isPackageDesignerDirtyDoc(id, packageId)))
    if (!nextId) break
    attempted.add(nextId)
    const editorOf = ssisEditorPackageId(dirtyMap.get(nextId)?.doc ?? nextId)
    if (await guard.saveDocument(nextId)) continue
    allSaved = false
    if (editorOf) heldBack.add(editorOf)
  }
  return attempted.size > 0 && allSaved
}
