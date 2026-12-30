import { join } from 'node:path'
import {
  resolveFolderConfigRequestSchema,
  revokeFolderTrustRequestSchema,
  sqlFormatProfileSchema,
  trustFolderRequestSchema
} from '../shared/formatting'
import type { SqlFormattingProfileStore } from './sql-formatting-profiles'
import type { SqlFormatTrustStore } from './sql-format-trust'
import { resolveFolderFormatConfigForFileId, trustFolderFormatConfigForFileId, type VariaFormatConfigDeps } from './varia-format-config'
import type { SqlFileStore } from './sql-files'

export type IpcRegistrar = (channel: string, fn: (value: unknown) => unknown | Promise<unknown>) => void

export interface FormattingIpcDeps {
  readonly formattingProfiles: Pick<
    SqlFormattingProfileStore,
    'listState' | 'saveProfile' | 'deleteProfile' | 'setScopedDefault' | 'exportProfileToFile' | 'importProfileFromFile'
  >
  readonly formattingTrust: SqlFormatTrustStore
  readonly getFiles: () => Pick<SqlFileStore, 'sessionFile'>
  readonly smokeProfile?: string | null
  readonly folderDeps?: VariaFormatConfigDeps
  readonly documentsDir: () => string
  readonly showSaveDialog: (options: {
    readonly title: string
    readonly defaultPath: string
    readonly filters: { name: string; extensions: string[] }[]
    readonly properties: ('showOverwriteConfirmation' | 'createDirectory')[]
  }) => Promise<{ readonly canceled: boolean; readonly filePath?: string }>
  readonly showOpenDialog: (options: {
    readonly title: string
    readonly filters: { name: string; extensions: string[] }[]
    readonly properties: ('openFile')[]
  }) => Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>
}

/**
 * Registers all 10 `formatting:*` main-process IPC handlers with strict Zod validation,
 * canonical folder-trust binding (`expectedConfigDir`), and sandboxed `.varia-profile.json` dialogs.
 */
export function registerFormattingIpc(handle: IpcRegistrar, deps: FormattingIpcDeps): void {
  const { formattingProfiles, formattingTrust, getFiles, smokeProfile, folderDeps, documentsDir, showSaveDialog, showOpenDialog } = deps
  const effectiveFolderDeps: VariaFormatConfigDeps = { ...folderDeps, smokeProfile }

  handle('formatting:listState', () => formattingProfiles.listState())
  handle('formatting:saveProfile', value => formattingProfiles.saveProfile(value))
  handle('formatting:deleteProfile', value => formattingProfiles.deleteProfile(value))
  handle('formatting:setScopedDefault', value => formattingProfiles.setScopedDefault(value))
  handle('formatting:resolveFolderConfig', value => {
    const req = resolveFolderConfigRequestSchema.parse(value ?? {})
    return resolveFolderFormatConfigForFileId(req.fileId, getFiles(), formattingTrust, effectiveFolderDeps)
  })
  handle('formatting:trustFolder', value => {
    const req = trustFolderRequestSchema.parse(value)
    return trustFolderFormatConfigForFileId(req.fileId, req.expectedConfigDir, getFiles(), formattingTrust, effectiveFolderDeps)
  })
  handle('formatting:listTrustedFolders', () => formattingTrust.list())
  handle('formatting:revokeFolderTrust', async value => {
    const req = revokeFolderTrustRequestSchema.parse(value)
    return { revoked: await formattingTrust.revoke(req.canonicalRoot) }
  })
  handle('formatting:exportProfile', async value => {
    const profile = sqlFormatProfileSchema.parse(value)
    const safeName = profile.id.replace(/[^a-z0-9_-]/gi, '-') || 'profile'
    const selection = await showSaveDialog({
      title: 'Export SQL formatting profile',
      defaultPath: join(documentsDir(), `${safeName}.varia-profile.json`),
      filters: [{ name: 'Varia SQL Formatting Profile', extensions: ['json'] }],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    if (selection.canceled || !selection.filePath) return false
    return formattingProfiles.exportProfileToFile(selection.filePath, profile)
  })
  handle('formatting:importProfile', async () => {
    const selection = await showOpenDialog({
      title: 'Import SQL formatting profile',
      filters: [{ name: 'Varia SQL Formatting Profile', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (selection.canceled || !selection.filePaths[0]) return null
    return formattingProfiles.importProfileFromFile(selection.filePaths[0])
  })
}
