import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisCancelSchema,
  ssisCreateProjectSchema,
  ssisOptionalProjectIdSchema,
  ssisPinRecentSchema,
  ssisProjectIdSchema,
  ssisRecentIdSchema,
  ssisSetSecretSchema,
  ssisUnlockProjectSchema,
  ssisVaultEntryIdSchema
} from '../../shared/ssis-studio/schemas.ts'
import {
  ssisEvaluateExpressionSchema,
  ssisGetPackageVariablesSchema,
  ssisGetProjectParamsSchema,
  ssisSavePackageVariablesSchema,
  ssisSaveProjectParamsSchema
} from '../../shared/ssis-studio/expressions.ts'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../../shared/ssis-studio/contracts.ts'
import type { ExternalProjectAuthorizationRequest } from '../ssis-workspace-registry'
import type { SsisStudioSessionService } from './session'
import type { ProviderId } from '../../shared/providers'
import type { SsisHostMetadataClient } from '../ssis-host/metadata-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import { registerSsisConnectionsIpc, type SsisConnectionsService } from './connections'
import { registerSsisStudioGraphIpc } from './graph'
import { registerSsisStudioWinFormsIpc, type SsisWinFormsService } from './winforms'
import { registerSsisStudioDataFlowIpc } from './dataflow'
import { registerSsisStudioExecutionIpc, type SsisExecutionService } from './execution'
import { registerSsisStudioDeployIpc } from './deploy-handlers'
import { registerSsisStudioExtensionsIpc, type SsisExtensionsService } from './extensions'
import { registerSsisStudioDiagnosticsIpc, type SsisDiagnosticsService } from './diagnostics'

export interface SsisStudioIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly getWindow: () => BrowserWindow | null
  readonly session: SsisStudioSessionService
  readonly connections?: SsisConnectionsService
  readonly winforms?: SsisWinFormsService
  readonly execution?: SsisExecutionService
  readonly extensions?: SsisExtensionsService
  readonly diagnostics?: SsisDiagnosticsService
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly hostMetadata?: Pick<SsisHostMetadataClient, 'supported' | 'refreshMetadata'>
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
  readonly onWorkspaceChanged?: (snapshot: SsisWorkspaceSnapshot) => void
  readonly onRecentChanged?: (items: readonly SsisRecentView[]) => void
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/** Prompts the user explicitly before adding an external sibling `.dtproj` outside the solution directory. */
export async function promptExternalProjectAuthorization(
  getWindow: () => BrowserWindow | null,
  request: ExternalProjectAuthorizationRequest
): Promise<boolean> {
  const win = getWindow()
  const options = {
    type: 'warning' as const,
    title: 'Authorize External SSIS Project',
    message: `Allow solution to open external project "${request.projectName}"?`,
    detail: `This solution references "${request.relativePath}", which lives outside the solution folder:\n${request.canonicalPath}\n\nExternal projects always open in Restricted (Untrusted) Mode until you explicitly trust their folder.`,
    buttons: ['Allow in Restricted Mode', 'Skip Project'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }
  const { response } = win && !win.isDestroyed()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 0
}

/**
 * Modular registration seam for all `varia:ssis-studio-*` IPC channels.
 * Every channel verifies `trusted(event)` and validates inputs with strict zod schemas accepting opaque IDs only.
 */
export function registerSsisStudioIpc(deps: SsisStudioIpcDeps): void {
  const { ipcMain, trusted, getWindow, session } = deps

  const register = <T>(channel: string, action: (arg: unknown) => Promise<T> | T, fallback: string): void => {
    ipcMain.handle(channel, async (event, arg): Promise<ApiResult<T>> => {
      if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
      try {
        return { ok: true, value: await action(arg) }
      } catch (error) {
        return asFailure(error, fallback)
      }
    })
  }

  register('varia:ssis-studio-get-workspace', () => session.getWorkspace(), 'Could not read SSIS workspace state.')

  register('varia:ssis-studio-open-solution-dialog', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Open SSIS Solution or Project',
      properties: ['openFile'],
      filters: [
        { name: 'SSIS Solutions & Projects', extensions: ['sln', 'slnx', 'dtproj'] },
        { name: 'Visual Studio Solutions', extensions: ['sln', 'slnx'] },
        { name: 'SSIS Projects', extensions: ['dtproj'] }
      ]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.openFromDialogPath(picked.filePaths[0])
  }, 'Could not open SSIS solution or project.')

  register('varia:ssis-studio-open-standalone-dialog', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Open Standalone SSIS Package',
      properties: ['openFile'],
      filters: [{ name: 'SSIS Packages', extensions: ['dtsx'] }]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.openStandaloneFromDialogPath(picked.filePaths[0])
  }, 'Could not open standalone SSIS package.')

  register('varia:ssis-studio-pick-folder', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Choose Folder for New SSIS Project',
      properties: ['openDirectory', 'createDirectory']
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.registerPickedFolder(picked.filePaths[0])
  }, 'Could not select folder.')

  register('varia:ssis-studio-create-project', async arg => {
    const input = ssisCreateProjectSchema.parse(arg)
    return session.createProject(input)
  }, 'Could not create SSIS project.')

  register('varia:ssis-studio-close-solution', () => session.closeSolution(), 'Could not close SSIS solution.')

  register('varia:ssis-studio-load-project', async arg => {
    const { projectId, requestId } = ssisProjectIdSchema.parse(arg)
    return session.loadProject(projectId, requestId)
  }, 'Could not load SSIS project.')

  register('varia:ssis-studio-unload-project', async arg => {
    const { projectId } = ssisProjectIdSchema.parse(arg)
    return session.unloadProject(projectId)
  }, 'Could not unload SSIS project.')

  register('varia:ssis-studio-unlock-project', async arg => {
    const input = ssisUnlockProjectSchema.parse(arg)
    return session.unlockProject(input)
  }, 'Could not unlock encrypted SSIS project.')

  register('varia:ssis-studio-set-startup-project', async arg => {
    const { projectId } = ssisProjectIdSchema.parse(arg)
    return session.setStartupProject(projectId)
  }, 'Could not set startup SSIS project.')

  register('varia:ssis-studio-trust-workspace', async arg => {
    const { projectId } = ssisOptionalProjectIdSchema.parse(arg ?? {})
    return session.trustWorkspace(projectId)
  }, 'Could not trust SSIS workspace folder.')

  register('varia:ssis-studio-revoke-trust', async arg => {
    const { projectId } = ssisOptionalProjectIdSchema.parse(arg ?? {})
    return session.revokeTrust(projectId)
  }, 'Could not revoke SSIS workspace trust.')

  register('varia:ssis-studio-list-vault', () => session.listVault(), 'Could not list saved project passwords.')

  register('varia:ssis-studio-forget-project-password', async arg => {
    const { entryId } = ssisVaultEntryIdSchema.parse(arg)
    return session.forgetProjectPassword(entryId)
  }, 'Could not forget saved project password.')

  register('varia:ssis-studio-clear-vault', () => session.clearVault(), 'Could not clear saved project passwords.')

  register('varia:ssis-studio-list-recent', () => session.listRecent(), 'Could not list recent SSIS workspaces.')

  register('varia:ssis-studio-open-recent', async arg => {
    const { id, requestId } = ssisRecentIdSchema.parse(arg)
    return session.openRecent(id, requestId)
  }, 'Could not open recent SSIS workspace.')

  register('varia:ssis-studio-pin-recent', async arg => {
    const { id, pinned } = ssisPinRecentSchema.parse(arg)
    return session.pinRecent(id, pinned)
  }, 'Could not update recent SSIS workspace pin.')

  register('varia:ssis-studio-remove-recent', async arg => {
    const { id } = ssisRecentIdSchema.parse(arg)
    return session.removeRecent(id)
  }, 'Could not remove recent SSIS workspace.')

  register('varia:ssis-studio-probe-host', () => session.probeHost(), 'Could not probe Windows SSIS host.')

  register('varia:ssis-studio-set-secret', async arg => {
    const input = ssisSetSecretSchema.parse(arg)
    return session.setSecret(input)
  }, 'Could not store SSIS secret.')

  register('varia:ssis-studio-get-project-params', async arg => {
    const { projectId, requestId } = ssisGetProjectParamsSchema.parse(arg)
    return session.getProjectParams(projectId, requestId)
  }, 'Could not load Project.params.')

  register('varia:ssis-studio-save-project-params', async arg => {
    const input = ssisSaveProjectParamsSchema.parse(arg)
    return session.saveProjectParams(input)
  }, 'Could not save Project.params.')

  register('varia:ssis-studio-get-package-variables', async arg => {
    const input = ssisGetPackageVariablesSchema.parse(arg)
    return session.getPackageVariables(input)
  }, 'Could not load package variables.')

  register('varia:ssis-studio-save-package-variables', async arg => {
    const input = ssisSavePackageVariablesSchema.parse(arg)
    return session.savePackageVariables(input)
  }, 'Could not save package variables.')

  register('varia:ssis-studio-evaluate-expression', async arg => {
    const input = ssisEvaluateExpressionSchema.parse(arg)
    return session.evaluateExpression(input)
  }, 'Could not evaluate SSIS expression.')

  register('varia:ssis-studio-cancel', arg => {
    const { requestIds } = ssisCancelSchema.parse(arg)
    return session.cancel(requestIds)
  }, 'Could not cancel SSIS Studio request.')

  if (deps.connections) {
    registerSsisConnectionsIpc({ register, connections: deps.connections })
  }
  registerSsisStudioGraphIpc(deps)
  if (deps.winforms) {
    registerSsisStudioWinFormsIpc({ ipcMain, trusted, winforms: deps.winforms })
  }
  registerSsisStudioDataFlowIpc(deps)
  if (deps.execution) {
    registerSsisStudioExecutionIpc({ ipcMain, trusted, execution: deps.execution })
  }
  registerSsisStudioDeployIpc(deps)
  if (deps.extensions) {
    registerSsisStudioExtensionsIpc({ ipcMain, trusted, extensions: deps.extensions })
  }
  if (deps.diagnostics) {
    registerSsisStudioDiagnosticsIpc({ ipcMain, trusted, diagnostics: deps.diagnostics })
  }
}
