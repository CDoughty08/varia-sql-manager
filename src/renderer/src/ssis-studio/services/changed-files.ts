import { ssisFileChangedCode, ssisNotSavedMessage, ssisPackageFileLimits, type SsisChangedFileRef, type SsisPackageFileCheck } from '../../../../shared/ssis-studio/package-files'
import type { ApiResult } from '../../../../shared/contracts'
import type { SsisConnectionManagerView, SsisSaveConnectionManagerInput } from '../../../../shared/ssis-studio/connections'
import type { SsisDirtyDocument } from '../../services/files'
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

/** Whether a dirty document is one of the package's editors: designer, data flow, Variables, Properties or a connection manager in it. */
export function isPackageDirtyDoc({ id: docId, connection }: SsisDirtyDocument, packageId: string): boolean {
  return connection?.packageId === packageId || docId === `pkg:${packageId}` || docId === `ssis-vars:${packageId}` || docId === `ssis-props:package:${packageId}` || docId.startsWith(`df:${packageId}:`)
}

export interface SaveChangeActions {
  readonly reload: () => void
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

  save<I extends { readonly packageId: string; readonly baseSha256?: string }, T>(input: I, write: (input: I) => Promise<ApiResult<T>>): Promise<T> {
    const { baseSha256, ...edit } = input
    return saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => write({ ...edit, ...base } as I), this.actions(input.packageId, baseSha256))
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
    return saveUnlessChanged(this.host, file, baseSha256, base => write({ ...edit, ...base }), {
      ...this.actions(packageId, baseSha256),
      reload: () => {
        closeEditor()
        if (packageId) return this.reload(packageId)
        this.discard(doc => doc.projectId === edit.projectId && doc.connection?.id === edit.originalId)
        this.refreshConnections(edit.projectId)
      }
    })
  }

  private actions(packageId: string | undefined, held: string | undefined): SaveChangeActions {
    if (!packageId) return { reload: () => {} }
    return {
      reload: () => this.reload(packageId),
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
    this.answers.delete(packageId)
    this.given.delete(packageId)
    this.discard(doc => isPackageDirtyDoc(doc, packageId))
    this.host.emitPackageReload(packageId)
    const seqs = this.host.getSnapshot().packageReloadSeqByPackage
    this.host.patch({ packageReloadSeqByPackage: { ...seqs, [packageId]: (seqs[packageId] ?? 0) + 1 } })
    const owner = this.host.solutionForPackage(packageId)
    this.refreshConnections(owner?.projects.find(project => project.packages.some(pkg => pkg.id === packageId))?.id ?? packageId)
  }

  /**
   * Visual Studio's check when the window gets focus: asks about each open package another program changed, or reloads
   * it silently when it has no unsaved edits and `autoReload` is on. A package kept as it is is asked about again only
   * when its file changes again, and its next save asks first.
   */
  async check(
    open: readonly { readonly packageId: string; readonly name: string; readonly known: readonly string[] }[],
    options: { readonly autoReload: boolean; readonly deleted: (name: string) => void }
  ): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.checkPackageFiles || !ssis.confirmPackageReload || open.length === 0) return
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
    let all: 'yes' | 'no' | undefined
    for (const [index, { packageId, fileSha256 }] of changed.entries()) {
      if (this.host.isDisposed()) return
      let reload = silent(packageId) || all === 'yes'
      if (!reload && !all) {
        const more = changed.slice(index + 1).some(later => !silent(later.packageId))
        const ask = async (dirty: boolean) => {
          const answer = unwrap(await ssis.confirmPackageReload!({ packageId, dirty, more: more && !all }))
          if (answer === 'yesToAll') all = 'yes'
          if (answer === 'noToAll') all = 'no'
          return answer === 'yes' || answer === 'yesToAll'
        }
        const dirty = isDirty(packageId)
        reload = await ask(dirty)
        // An edit made in another window while the question was open was not part of it.
        if (reload && !dirty && isDirty(packageId)) reload = await ask(true)
      }
      if (reload) this.reload(packageId)
      else if (fileSha256) this.answer(packageId, held.get(packageId) ?? [], fileSha256, false)
    }
  }
}
