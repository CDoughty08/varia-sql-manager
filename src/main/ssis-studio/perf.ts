import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { ProviderId } from '../../shared/providers'
import {
  ssisPerfListRunsSchema,
  ssisPerfLoadRunSchema,
  type SsisPerfListRunsInput,
  type SsisPerfListRunsView,
  type SsisPerfLoadRunInput,
  type SsisPerfLoadRunView
} from '../../shared/ssis-studio/perf.ts'
import type { SsisStudioSessionService } from './session'

export interface SsisStudioPerfIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend'>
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
  method: 'ssisStudio.perf.listRuns' | 'ssisStudio.perf.loadRun',
  connectionId: string,
  providerOfConnection?: (connectionId: string) => ProviderId | undefined
): void {
  const provider = providerOfConnection?.(connectionId)
  if (!methodAllows(method, provider)) {
    throw makeCodedError('UNSUPPORTED_PROVIDER', 'Importing SSISDB execution telemetry requires a SQL Server connection.')
  }
}

export async function listSsisPerfRuns(
  deps: Pick<SsisStudioPerfIpcDeps, 'session' | 'providerOfConnection'>,
  input: SsisPerfListRunsInput
): Promise<SsisPerfListRunsView> {
  assertSqlServerMethod('ssisStudio.perf.listRuns', input.connectionId, deps.providerOfConnection)
  return deps.session.invokeBackend('ssisStudio.perf.listRuns', {
    connectionId: input.connectionId,
    folderName: input.folderName,
    projectName: input.projectName,
    packageName: input.packageName,
    ...(input.requestId ? { requestId: input.requestId } : {})
  }, input.requestId)
}

export async function loadSsisPerfRun(
  deps: Pick<SsisStudioPerfIpcDeps, 'session' | 'providerOfConnection'>,
  input: SsisPerfLoadRunInput
): Promise<SsisPerfLoadRunView> {
  assertSqlServerMethod('ssisStudio.perf.loadRun', input.connectionId, deps.providerOfConnection)
  const target = deps.session.resolvePackageTarget(input.packageId)
  return deps.session.invokeBackend('ssisStudio.perf.loadRun', {
    connectionId: input.connectionId,
    executionId: input.executionId,
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {})
  }, input.requestId)
}

/** Registers opaque-handle Main IPC channels for Historical SSISDB Execution Perf Import (PR 7F). */
export function registerSsisStudioPerfIpc(deps: SsisStudioPerfIpcDeps): void {
  const { ipcMain, trusted } = deps

  ipcMain.handle('varia:ssis-studio-perf-list-runs', async (event, arg): Promise<ApiResult<SsisPerfListRunsView>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisPerfListRunsSchema.parse(arg)
      return { ok: true, value: await listSsisPerfRuns(deps, input) }
    } catch (error) {
      return asFailure(error, 'Could not list SSISDB execution runs.')
    }
  })

  ipcMain.handle('varia:ssis-studio-perf-load-run', async (event, arg): Promise<ApiResult<SsisPerfLoadRunView>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisPerfLoadRunSchema.parse(arg)
      return { ok: true, value: await loadSsisPerfRun(deps, input) }
    } catch (error) {
      return asFailure(error, 'Could not load SSISDB execution telemetry.')
    }
  })
}
