import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisResumeExecutionSchema,
  ssisStartExecutionSchema,
  ssisStopExecutionSchema,
  type SsisActiveExecutionSnapshot,
  type SsisResumeExecutionResult,
  type SsisStartExecutionInput,
  type SsisStartExecutionResult,
  type SsisStopExecutionResult
} from '../../shared/ssis-studio/execution.ts'
import type { SsisHostExecutionClient } from '../ssis-host/execution-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisStudioSessionService } from './session'

export class SsisExecutionUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages locally.') {
    super(message)
    this.name = 'SsisExecutionUntrustedError'
  }
}

export interface SsisExecutionServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend'>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly client: Pick<SsisHostExecutionClient, 'supported' | 'getActiveRuns' | 'start' | 'resume' | 'stop' | 'reset'>
  readonly hostSupported?: () => boolean
}

export interface SsisStudioExecutionIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly execution: SsisExecutionService
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2025') return '17.0'
  return '16.0'
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Main-process orchestration service for PR 5B Local Execution, Partial Subset Run & Pause at Start.
 * - Enforces exact-root Workspace Trust (`SSIS_UNTRUSTED_WORKSPACE`) BEFORE touching `Varia.SsisHost` or reading package XML.
 * - Degrades cleanly on non-Windows (`{ supported: false, reason: 'windows-only' }`).
 * - Reads decrypted logical package XML strictly in memory via `Varia.Ssis.Core` (`ssisStudio.readPackageXml`),
 *   which fails closed on `UserKey` (DPAPI) and locked password-protected packages.
 */
export class SsisExecutionService {
  constructor(private readonly deps: SsisExecutionServiceDeps) {}

  getActiveRuns(): readonly SsisActiveExecutionSnapshot[] {
    return this.deps.client.getActiveRuns()
  }

  async start(input: SsisStartExecutionInput): Promise<SsisStartExecutionResult> {
    // 1. Resolve opaque packageId strictly via SsisWorkspaceRegistry (never accepts raw paths from renderer).
    const target = this.deps.session.resolvePackageTarget(input.packageId)

    // 2. Enforce exact-root Workspace Trust BEFORE touching Varia.SsisHost or reading package XML!
    const isTrusted = await this.deps.trust.isTrusted(target.canonicalRoot)
    if (!isTrusted) {
      throw new SsisExecutionUntrustedError()
    }

    // 3. Fast non-Windows clean diagnostic before reading package XML.
    const supported = this.deps.hostSupported ? this.deps.hostSupported() : this.deps.client.supported
    if (!supported) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Local SSIS package execution requires Windows with a local SQL Server Integration Services runtime.'
      }
    }

    // 4. Read logical package XML strictly in memory via Varia.Ssis.Core (fails closed on UserKey / locked projects).
    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath
    })

    const targetBand = targetBandFor(target.targetServerVersion)
    return this.deps.client.start({
      trusted: true,
      packageId: target.packageId,
      packageName: readRes.packageName,
      scope: input.scope,
      targetBand,
      packageXml: readRes.packageXml,
      ...(input.targetExecutableId ? { targetExecutableId: input.targetExecutableId } : {}),
      ...(input.selectedExecutableIds ? { selectedExecutableIds: input.selectedExecutableIds } : {}),
      pauseAtStart: input.pauseAtStart === true
    })
  }

  resume(runId: string): Promise<SsisResumeExecutionResult> {
    return this.deps.client.resume(runId)
  }

  stop(runId: string): Promise<SsisStopExecutionResult> {
    return this.deps.client.stop(runId)
  }

  reset(): Promise<void> {
    return this.deps.client.reset()
  }
}

/** Registers strict main-only local execution IPC channels (`varia:ssis-studio-exec-*`). */
export function registerSsisStudioExecutionIpc(deps: SsisStudioExecutionIpcDeps): void {
  const { ipcMain, trusted, execution } = deps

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

  register('varia:ssis-studio-exec-state', () => execution.getActiveRuns(), 'Could not read local SSIS execution state.')

  register('varia:ssis-studio-exec-start', async arg => {
    const input = ssisStartExecutionSchema.parse(arg)
    return execution.start(input)
  }, 'Could not start local SSIS execution.')

  register('varia:ssis-studio-exec-resume', async arg => {
    const { runId } = ssisResumeExecutionSchema.parse(arg)
    return execution.resume(runId)
  }, 'Could not resume paused SSIS execution.')

  register('varia:ssis-studio-exec-stop', async arg => {
    const { runId } = ssisStopExecutionSchema.parse(arg)
    return execution.stop(runId)
  }, 'Could not stop local SSIS execution.')
}
