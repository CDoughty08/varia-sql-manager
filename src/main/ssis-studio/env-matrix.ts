import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { ProviderId } from '../../shared/providers'
import {
  ssisEnvApplySyncSchema,
  ssisEnvGenerateSyncScriptSchema,
  ssisEnvMatrixLoadSchema,
  type SsisEnvApplySyncInput,
  type SsisEnvApplySyncView,
  type SsisEnvGenerateSyncScriptInput,
  type SsisEnvGenerateSyncScriptView,
  type SsisEnvMatrixLoadInput,
  type SsisEnvMatrixLoadView
} from '../../shared/ssis-studio/env-matrix.ts'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisStudioSessionService } from './session'

export interface SsisStudioEnvMatrixIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: Pick<SsisStudioSessionService, 'resolveConnectionProject' | 'invokeBackend'>
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function assertSqlServerMethod(
  method: 'ssisStudio.envMatrix.load' | 'ssisStudio.envMatrix.applySync',
  connectionId: string,
  providerOfConnection?: (connectionId: string) => ProviderId | undefined
): void {
  const provider = providerOfConnection?.(connectionId)
  if (!methodAllows(method, provider)) {
    throw makeCodedError('UNSUPPORTED_PROVIDER', 'SSISDB Environment Matrix requires a SQL Server connection.')
  }
}

export async function loadSsisEnvMatrix(
  deps: Pick<SsisStudioEnvMatrixIpcDeps, 'session' | 'providerOfConnection'>,
  input: SsisEnvMatrixLoadInput
): Promise<SsisEnvMatrixLoadView> {
  assertSqlServerMethod('ssisStudio.envMatrix.load', input.connectionId, deps.providerOfConnection)
  const project = deps.session.resolveConnectionProject(input.projectId)
  if (project.isStandalone) {
    throw makeCodedError('INVALID_PARAMS', 'Environment Matrix requires an open SSIS .dtproj project.')
  }

  return deps.session.invokeBackend('ssisStudio.envMatrix.load', {
    connectionId: input.connectionId,
    solutionSessionId: project.solutionSessionId,
    rootPath: project.canonicalRoot,
    projectPath: project.canonicalPath,
    projectKey: project.projectKey,
    ...(input.folderName !== undefined ? { folderName: input.folderName } : {}),
    ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
    ...(input.selectedEnvironments !== undefined ? { selectedEnvironments: input.selectedEnvironments } : {}),
    ...(input.includePackageParameters !== undefined ? { includePackageParameters: input.includePackageParameters } : {})
  }, input.requestId)
}

export async function generateSsisEnvSyncScript(
  deps: Pick<SsisStudioEnvMatrixIpcDeps, 'session'>,
  input: SsisEnvGenerateSyncScriptInput
): Promise<SsisEnvGenerateSyncScriptView> {
  return deps.session.invokeBackend('ssisStudio.envMatrix.generateSyncScript', {
    operations: input.operations.map(op => op.sensitive ? { ...op, value: undefined } : op),
    ...(input.catalogDatabase ? { catalogDatabase: input.catalogDatabase } : {})
  }, input.requestId)
}

export async function applySsisEnvSync(
  deps: Pick<SsisStudioEnvMatrixIpcDeps, 'session' | 'trust' | 'providerOfConnection'>,
  input: SsisEnvApplySyncInput
): Promise<SsisEnvApplySyncView> {
  assertSqlServerMethod('ssisStudio.envMatrix.applySync', input.connectionId, deps.providerOfConnection)
  const project = deps.session.resolveConnectionProject(input.projectId)
  if (project.isStandalone) {
    throw makeCodedError('INVALID_PARAMS', 'Applying SSISDB environment sync requires an open SSIS .dtproj project.')
  }

  const isTrusted = deps.trust ? await deps.trust.isTrusted(project.canonicalRoot) : false
  if (!isTrusted) {
    throw makeCodedError(
      'SSIS_UNTRUSTED_WORKSPACE',
      'Applying SSISDB environment changes directly is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.'
    )
  }

  return deps.session.invokeBackend('ssisStudio.envMatrix.applySync', {
    connectionId: input.connectionId,
    trusted: true,
    operations: input.operations
  }, input.requestId)
}

/** Registers opaque-handle Main IPC channels for the Live SSISDB Environment Matrix (PR 7D). */
export function registerSsisStudioEnvMatrixIpc(deps: SsisStudioEnvMatrixIpcDeps): void {
  const { ipcMain, trusted } = deps

  ipcMain.handle('varia:ssis-studio-env-matrix-load', async (event, arg): Promise<ApiResult<SsisEnvMatrixLoadView>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisEnvMatrixLoadSchema.parse(arg)
      return { ok: true, value: await loadSsisEnvMatrix(deps, input) }
    } catch (error) {
      return asFailure(error, 'Could not load SSISDB Environment Matrix.')
    }
  })

  ipcMain.handle('varia:ssis-studio-env-matrix-generate-sync', async (event, arg): Promise<ApiResult<SsisEnvGenerateSyncScriptView>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisEnvGenerateSyncScriptSchema.parse(arg)
      return { ok: true, value: await generateSsisEnvSyncScript(deps, input) }
    } catch (error) {
      return asFailure(error, 'Could not generate SSISDB sync T-SQL script.')
    }
  })

  ipcMain.handle('varia:ssis-studio-env-matrix-apply-sync', async (event, arg): Promise<ApiResult<SsisEnvApplySyncView>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisEnvApplySyncSchema.parse(arg)
      return { ok: true, value: await applySsisEnvSync(deps, input) }
    } catch (error) {
      return asFailure(error, 'Could not apply SSISDB environment sync.')
    }
  })
}
