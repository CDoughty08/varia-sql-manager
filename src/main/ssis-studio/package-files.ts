import { basename, dirname, join } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult, ReloadAnswer } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisChangedFileRefSchema, ssisCheckPackageFilesSchema, ssisPackageReloadPromptSchema,
  type SsisChangedFileRef, type SsisCheckPackageFilesInput, type SsisFileOverwriteAnswer, type SsisPackageFileCheck
} from '../../shared/ssis-studio/package-files'
import type { SsisConnectionsService } from './connections'
import type { SsisStudioSessionService } from './session'

/** Main's questions about a file another program changed. Both name the file by main's own path for it. */
export interface SsisFileChangePrompts {
  /** Before a save replaces the change. */
  overwrite(path: string): Promise<SsisFileOverwriteAnswer['answer']>
  /** When the window gets focus. */
  reload(path: string, dirty: boolean, more: boolean): Promise<ReloadAnswer>
}

export interface SsisStudioPackageFilesIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'resolveConnectionProject' | 'requestTrackedBackend'>
  readonly connections?: Pick<SsisConnectionsService, 'connectionFile'>
  readonly fileChangePrompts?: SsisFileChangePrompts
}

/** Compares open packages with their files. A package closed since the renderer asked is left out. */
export async function checkSsisPackageFiles(
  session: SsisStudioPackageFilesIpcDeps['session'],
  input: SsisCheckPackageFilesInput
): Promise<readonly SsisPackageFileCheck[]> {
  const targets = input.packages.flatMap(item => {
    try {
      const target = session.resolvePackageTarget(item.packageId)
      return [{ packageId: item.packageId, rootPath: target.canonicalRoot, packagePath: target.canonicalPath, known: item.known }]
    } catch { return [] }
  })
  if (!targets.length) return []
  const { files } = await session.requestTrackedBackend('ssisStudio.checkPackageFiles', {
    files: targets.map(({ rootPath, packagePath, known }) => ({ rootPath, packagePath, known }))
  })
  return targets.map((target, index) => ({ packageId: target.packageId, state: files[index]!.state, ...files[index]!.fileSha256 ? { fileSha256: files[index]!.fileSha256 } : {} }))
}

/** Asks what to do about a save the backend refused, and names the version on disk the answer is about. */
export async function confirmSsisFileOverwrite(
  deps: Pick<SsisStudioPackageFilesIpcDeps, 'session' | 'connections' | 'fileChangePrompts'>,
  ref: SsisChangedFileRef
): Promise<SsisFileOverwriteAnswer> {
  if (!deps.fileChangePrompts) return { answer: 'cancel' }
  let file: { readonly rootPath: string; readonly path: string }
  if ('packageId' in ref) {
    const target = deps.session.resolvePackageTarget(ref.packageId)
    file = { rootPath: target.canonicalRoot, path: target.canonicalPath }
  } else {
    const relativePath = deps.connections?.connectionFile(ref.projectId, ref.connectionManagerId)
    if (!relativePath) return { answer: 'cancel' }
    const rootPath = dirname(deps.session.resolveConnectionProject(ref.projectId).canonicalPath)
    file = { rootPath, path: join(rootPath, relativePath) }
  }
  const { files } = await deps.session.requestTrackedBackend('ssisStudio.checkPackageFiles', {
    files: [{ rootPath: file.rootPath, packagePath: file.path, known: [] }]
  })
  // Overwriting a version nobody could read would replace it unseen.
  if (files[0]?.state === 'unreadable') throw new Error(`${basename(file.path)} could not be read. Another program may have it open.`)
  const answer = await deps.fileChangePrompts.overwrite(file.path)
  const fileSha256 = files[0]?.fileSha256
  return { answer, ...(fileSha256 ? { fileSha256 } : {}) }
}

export function registerSsisStudioPackageFilesIpc(deps: SsisStudioPackageFilesIpcDeps): void {
  const register = <T>(channel: string, action: (arg: unknown) => Promise<T>, fallback: string): void => {
    deps.ipcMain.handle(channel, async (event, arg): Promise<ApiResult<T>> => {
      if (!deps.trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
      try {
        return { ok: true, value: await action(arg) }
      } catch (error) {
        const { code } = error as { code?: ErrorCode }
        return { ok: false, error: error instanceof Error && error.message ? error.message : fallback, ...(code ? { code } : {}) }
      }
    })
  }

  register('varia:ssis-studio-check-package-files', arg => checkSsisPackageFiles(deps.session, ssisCheckPackageFilesSchema.parse(arg)), 'Could not check the open packages for changes.')
  register('varia:ssis-studio-confirm-file-overwrite', arg => confirmSsisFileOverwrite(deps, ssisChangedFileRefSchema.parse(arg)), 'Could not ask about the changed file.')
  register('varia:ssis-studio-confirm-package-reload', async (arg): Promise<ReloadAnswer> => {
    const { packageId, dirty, more } = ssisPackageReloadPromptSchema.parse(arg)
    return deps.fileChangePrompts?.reload(deps.session.resolvePackageTarget(packageId).canonicalPath, dirty, more) ?? 'no'
  }, 'Could not ask about the changed package.')
}
