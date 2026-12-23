import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisLoadPackageGraphSchema,
  ssisSavePackageGraphSchema,
  ssisSavePackageLayoutSchema,
  type SsisPackageGraphDto,
  type SsisSavePackageGraphInput,
  type SsisSavePackageGraphResult,
  type SsisSavePackageLayoutInput,
  type SsisSavePackageLayoutResult
} from '../../shared/ssis-studio/graph.ts'
import type { SsisStudioSessionService } from './session'

export interface SsisStudioGraphIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: SsisStudioSessionService
}

export interface SsisResolvedPackageTarget {
  readonly packageId: string
  readonly projectId?: string
  readonly projectKey?: string
  readonly solutionSessionId?: string
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly relativePath: string
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Loads a package's Control Flow & Event Handlers logical graph + `.varia.json` layout sidecar
 * via main-only `ssisStudio.loadPackageGraph`, resolving opaque `packageId` through `SsisWorkspaceRegistry`.
 */
export async function loadSsisPackageGraph(
  session: SsisStudioSessionService,
  packageId: string,
  requestId?: string
): Promise<SsisPackageGraphDto> {
  const target = session.resolvePackageTarget(packageId)
  const res = await session.invokeBackend('ssisStudio.loadPackageGraph', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath
  }, requestId)

  return {
    packageId: target.packageId,
    ...(target.projectId ? { projectId: target.projectId } : {}),
    packageName: res.packageName,
    relativePath: target.relativePath,
    dtsId: res.dtsId,
    refId: res.refId,
    protectionLevel: res.protectionLevel,
    packageProperties: res.packageProperties,
    executables: res.executables,
    precedenceConstraints: res.precedenceConstraints,
    eventHandlers: res.eventHandlers,
    layout: res.layout,
    ...(res.fileSha256 ? { fileSha256: res.fileSha256 } : {})
  }
}

/**
 * Saves logical Control Flow & Event Handlers changes to canonical `.dtsx` XML (and optional `.varia.json` sidecar)
 * via main-only `ssisStudio.savePackageGraph`.
 */
export async function saveSsisPackageGraph(
  session: SsisStudioSessionService,
  input: SsisSavePackageGraphInput
): Promise<SsisSavePackageGraphResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const result = await session.invokeBackend('ssisStudio.savePackageGraph', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    ...(input.packageProperties ? { packageProperties: input.packageProperties } : {}),
    executables: input.executables,
    precedenceConstraints: input.precedenceConstraints,
    eventHandlers: input.eventHandlers,
    ...(input.layout ? { layout: input.layout } : {}),
    ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
    ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {})
  }, input.requestId)

  session.updatePackageMetadata(target.packageId, {
    executableCount: result.executableCount,
    ...(result.layoutSaved ? { hasLayoutSidecar: true } : {}),
    ...(result.protectionLevel ? { protectionLevel: result.protectionLevel } : {})
  })
  return result
}

/**
 * Saves ONLY canvas geometry / pan / zoom / collapsed state to `.varia/<Package>.dtsx.varia.json`
 * without touching or dirtying `.dtsx` XML (Clean Git separation).
 */
export async function saveSsisPackageLayout(
  session: SsisStudioSessionService,
  input: SsisSavePackageLayoutInput
): Promise<SsisSavePackageLayoutResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const result = await session.invokeBackend('ssisStudio.savePackageLayout', {
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    layout: input.layout
  }, input.requestId)

  if (result.saved) {
    session.updatePackageMetadata(target.packageId, { hasLayoutSidecar: true })
  }
  return result
}

/** Registers PR 3A package graph & layout IPC channels (`varia:ssis-studio-*`) with `trusted()` + strict zod. */
export function registerSsisStudioGraphIpc(deps: SsisStudioGraphIpcDeps): void {
  const { ipcMain, trusted, session } = deps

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

  register('varia:ssis-studio-load-package-graph', async arg => {
    const { packageId, requestId } = ssisLoadPackageGraphSchema.parse(arg)
    return loadSsisPackageGraph(session, packageId, requestId)
  }, 'Could not load SSIS package control flow.')

  register('varia:ssis-studio-save-package-graph', async arg => {
    const input = ssisSavePackageGraphSchema.parse(arg)
    return saveSsisPackageGraph(session, input)
  }, 'Could not save SSIS package control flow.')

  register('varia:ssis-studio-save-package-layout', async arg => {
    const input = ssisSavePackageLayoutSchema.parse(arg)
    return saveSsisPackageLayout(session, input)
  }, 'Could not save SSIS canvas layout.')
}
