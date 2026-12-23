import { ssisFileChangedCode, type SsisChangedFileRef } from '../../../../shared/ssis-studio/package-files'
import type { ApiResult } from '../../../../shared/contracts'
import { unwrap, type SsisServiceHost } from './types'

/** The user kept a save from replacing another program's change: nothing was written, and nothing went wrong. */
export class SsisSaveDeclinedError extends Error {
  constructor() { super('Not saved: the file was changed outside Varia SQL Manager.') }
}

/** What an editor shows for a save that did not happen; a save the user declined needs no message. */
export function saveFailureText(error: unknown, fallback: string): string {
  if (error instanceof SsisSaveDeclinedError) return ''
  return error instanceof Error ? error.message : fallback
}

/** Whether a dirty document is one of the package's editors: designer, data flow, Variables or Properties. */
export function isPackageDirtyDoc(docId: string, packageId: string): boolean {
  return docId === `pkg:${packageId}` || docId === `ssis-vars:${packageId}` || docId === `ssis-props:package:${packageId}` || docId.startsWith(`df:${packageId}:`)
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
  actions: { readonly reload: () => void; readonly accepted?: () => string | undefined; readonly overwritten?: (sha256: string) => void }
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
