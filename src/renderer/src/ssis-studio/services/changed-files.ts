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
  readonly accepted?: () => string | undefined
  readonly overwritten?: (sha256: string) => void
}

/**
 * Runs a save based on the file version `baseSha256`. When another program has changed the file since, the user picks
 * Overwrite, Reload or Cancel. Overwrite covers the package's other editors too, but only the version asked about: a
 * further change asks again.
 */
export async function saveUnlessChanged<T>(
  host: SsisServiceHost,
  file: SsisChangedFileRef,
  baseSha256: string | undefined,
  save: (base: { readonly baseSha256?: string }) => Promise<ApiResult<T>>,
  actions: SaveChangeActions
): Promise<T> {
  let base = host.detectExternalChanges() ? baseSha256 : undefined
  for (;;) {
    const result = await save(base ? { baseSha256: base } : {})
    const confirm = host.api.ssisStudio?.confirmFileOverwrite
    if (result.ok || result.code !== ssisFileChangedCode || !confirm) return unwrap(result)
    const accepted = actions.accepted?.()
    if (accepted && accepted !== base) { base = accepted; continue }
    const { answer, fileSha256 } = unwrap(await confirm(file))
    if (host.isDisposed()) throw new SsisSaveDeclinedError()
    if (answer === 'reload') actions.reload()
    if (answer !== 'overwrite') throw new SsisSaveDeclinedError()
    base = fileSha256
    if (fileSha256) actions.overwritten?.(fileSha256)
  }
}

/** Which outside versions of open packages the user has answered about, for their saves and for the check on focus. */
export class PackageChangeGuard {
  /** The outside version of a package the user last answered about, and whether a save may replace it. */
  private readonly answeredVersions = new Map<string, { readonly sha256: string; readonly overwrite: boolean }>()
  /** Packages already reported as deleted, so each focus does not repeat the notice. */
  private readonly missingPackages = new Set<string>()

  constructor(private readonly host: SsisServiceHost, private readonly refreshConnections: (projectId: string) => void) {}

  /** A designer has read the package again, so earlier answers no longer apply. */
  adopted(packageId: string): void { this.answeredVersions.delete(packageId) }

  save<I extends { readonly packageId: string; readonly baseSha256?: string }, T>(input: I, write: (input: I) => Promise<ApiResult<T>>): Promise<T> {
    const { baseSha256, ...edit } = input
    return saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => write({ ...edit, ...base } as I), this.actions(input.packageId))
  }

  /** A project's connection manager is its own `.conmgr` file; a package's is part of the package. */
  saveConnection(
    input: SsisSaveConnectionManagerInput,
    write: (input: SsisSaveConnectionManagerInput) => Promise<ApiResult<SsisConnectionManagerView>>,
    closeEditor: () => void
  ): Promise<SsisConnectionManagerView> {
    const { baseSha256, ...edit } = input
    const file = edit.scope === 'package' && edit.packageId
      ? { packageId: edit.packageId }
      : { projectId: edit.projectId, connectionManagerId: edit.originalId ?? '' }
    return saveUnlessChanged(this.host, file, baseSha256, base => write({ ...edit, ...base }), {
      ...this.actions(edit.packageId),
      reload: () => {
        closeEditor()
        if (edit.packageId) return this.reload(edit.packageId)
        this.discard(doc => doc.projectId === edit.projectId && doc.connection?.id === edit.originalId)
        this.refreshConnections(edit.projectId)
      }
    })
  }

  private actions(packageId: string | undefined): SaveChangeActions {
    return {
      reload: () => { if (packageId) this.reload(packageId) },
      accepted: () => {
        const answered = packageId ? this.answeredVersions.get(packageId) : undefined
        return answered?.overwrite ? answered.sha256 : undefined
      },
      overwritten: sha256 => { if (packageId) this.answeredVersions.set(packageId, { sha256, overwrite: true }) }
    }
  }

  private discard(belongs: (doc: SsisDirtyDocument) => boolean): void {
    for (const { doc } of [...this.host.dirtyMap.values()]) if (belongs(doc)) this.host.discardDirtyDocument(doc.id)
  }

  /** Reads a package again in every open editor, losing their unsaved edits to it. */
  reload(packageId: string): void {
    this.answeredVersions.delete(packageId)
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
    const packages = open.map(({ packageId, known }) => {
      const answered = this.answeredVersions.get(packageId)
      return { packageId, known: answered ? [answered.sha256] : known }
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
    const changed = checks.filter(check => check.state === 'changed')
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
      else if (fileSha256) this.answeredVersions.set(packageId, { sha256: fileSha256, overwrite: false })
    }
  }
}
