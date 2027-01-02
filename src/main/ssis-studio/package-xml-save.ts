import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { ssisFileChangedCode, type SsisFileOverwriteAnswer, type SsisOutsideChange } from '../../shared/ssis-studio/package-files.ts'
import type { SsisStudioSessionService } from './session'
import { withPasswordRemovalConfirmation } from './connections'

const gzipAsync = promisify(gzip)
const GZIP_APPLY_THRESHOLD_BYTES = 1_500_000

/** What a native editor needs when another program changed the package while its dialog was open. */
export interface SsisOutsideChangeCheck {
  readonly confirmPasswordRemoval?: (names: string) => Promise<boolean>
  /** Tools › Options: whether a save compares the file with the version the editor was given. */
  detect(): Promise<boolean>
  ask(packageId: string): Promise<SsisFileOverwriteAnswer>
}

export interface PackageXmlSaveDeps {
  readonly session: Pick<SsisStudioSessionService, 'invokeBackend' | 'updatePackageMetadata'>
  /** Without it a changed file refuses the save. */
  readonly outsideChanges?: SsisOutsideChangeCheck
}

export interface PackageXmlSaveResult {
  readonly executableCount?: number
  /** Set when another program had changed the file, with what the user answered. */
  readonly outsideChange?: SsisOutsideChange
}

/**
 * Writes the whole package a native editor returns. `baseSha256` is the version that editor was given: when another
 * program has replaced it since, the user picks Overwrite, Reload or Cancel, as for every other save of a package.
 */
export async function savePackageXml(
  deps: PackageXmlSaveDeps,
  target: ReturnType<SsisStudioSessionService['resolvePackageTarget']>,
  updatedXml: string,
  options: {
    readonly baseSha256: string | undefined
    readonly cleanGitMode: boolean
    readonly allowUserKeyForLocalHost?: boolean
    readonly allowUserKeyForRemoteApp?: boolean
  }
): Promise<PackageXmlSaveResult> {
  const xmlBytes = Buffer.from(updatedXml, 'utf8')
  let gzBytes: Buffer | undefined
  try {
    gzBytes = xmlBytes.byteLength > GZIP_APPLY_THRESHOLD_BYTES ? await gzipAsync(xmlBytes) : undefined
    const params = {
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(gzBytes ? { packageXmlGzipBase64: gzBytes.toString('base64') } : { packageXml: updatedXml }),
      cleanGitMode: options.cleanGitMode,
      ...(options.allowUserKeyForLocalHost ? { allowUserKeyForLocalHost: true } : {}),
      ...(options.allowUserKeyForRemoteApp ? { allowUserKeyForRemoteApp: true } : {})
    }
    let baseSha256 = !deps.outsideChanges || await deps.outsideChanges.detect() ? options.baseSha256 : undefined
    let overwrote = false
    for (;;) {
      try {
        const { executableCount, fileSha256 } = await withPasswordRemovalConfirmation(deps.outsideChanges?.confirmPasswordRemoval, confirmedPasswordRemoval =>
          deps.session.invokeBackend('ssisStudio.applyPackageXml', {
            ...params,
            ...(baseSha256 ? { baseSha256 } : {}),
            ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {})
          }))
        deps.session.updatePackageMetadata(target.packageId, { executableCount })
        return { executableCount, ...(overwrote ? { outsideChange: { answer: 'overwrite', ...(fileSha256 ? { fileSha256 } : {}) } } : {}) }
      } catch (error) {
        if (!deps.outsideChanges || (error as { code?: unknown } | undefined)?.code !== ssisFileChangedCode) throw error
        const { answer, fileSha256 } = await deps.outsideChanges.ask(target.packageId)
        if (answer !== 'overwrite') return { outsideChange: { answer, ...(fileSha256 ? { fileSha256 } : {}) } }
        baseSha256 = fileSha256
        overwrote = true
      }
    }
  } finally {
    gzBytes?.fill(0)
    xmlBytes.fill(0)
  }
}
