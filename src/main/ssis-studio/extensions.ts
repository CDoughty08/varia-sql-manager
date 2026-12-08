import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisProjectSummary, SsisTargetServerVersion, SsisWorkspaceSnapshot } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisListExtensionsSchema,
  type SsisExtensionsCatalogResult,
  type SsisListExtensionsInput
} from '../../shared/ssis-studio/extensions.ts'
import type { SsisHostExtensionsClient } from '../ssis-host/extensions-client'

export interface SsisExtensionsServiceDeps {
  readonly client: Pick<SsisHostExtensionsClient, 'supported' | 'listExtensions' | 'clearCache'>
  readonly findProjectSummary?: (projectId: string) => SsisProjectSummary | undefined
  readonly getWorkspace?: () => Promise<SsisWorkspaceSnapshot> | SsisWorkspaceSnapshot
}

export interface SsisStudioExtensionsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly extensions: SsisExtensionsService
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand | undefined {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2022') return '16.0'
  if (version === 'SQLServer2025') return '17.0'
  return undefined
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Main-process service for listing installed 3rd-party / Feature Pack SSIS components for the Toolbox (PR 3C-5).
 * Resolves the optional `projectId` to its target SQL band (falling back to highest installed band when omitted
 * or when the project targets an uninstalled band and auto-fallback is preferred).
 */
export class SsisExtensionsService {
  constructor(private readonly deps: SsisExtensionsServiceDeps) {}

  async list(input: SsisListExtensionsInput = {}): Promise<SsisExtensionsCatalogResult> {
    let targetBand = input.targetBand
    if (!targetBand && input.projectId) {
      let project: SsisProjectSummary | undefined
      if (this.deps.findProjectSummary) {
        project = this.deps.findProjectSummary(input.projectId)
      } else if (this.deps.getWorkspace) {
        const ws = await this.deps.getWorkspace()
        project = ws.projects.find(p => p.id === input.projectId)
      }
      if (project && project.state === 'loaded') {
        targetBand = targetBandFor(project.targetServerVersion)
      }
    }

    const result = await this.deps.client.listExtensions({
      ...(targetBand ? { targetBand } : {}),
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
      ...(input.includeBuiltIn !== undefined ? { includeBuiltIn: input.includeBuiltIn } : {})
    })

    // If the project targeted a specific band (e.g. default SQLServer2022 / 16.0) that isn't installed on this machine,
    // gracefully fall back to the highest locally installed SQL Server band (e.g. SQL Server 2025 / 17.0)
    // unless the caller explicitly pinned `input.targetBand`.
    if (!input.targetBand && targetBand && result.supported && !result.installed && result.reason === 'not-installed') {
      return this.deps.client.listExtensions({
        ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
        ...(input.includeBuiltIn !== undefined ? { includeBuiltIn: input.includeBuiltIn } : {})
      })
    }

    return result
  }

  clearCache(): void {
    this.deps.client.clearCache()
  }
}

/** Registers the main-only `varia:ssis-studio-list-extensions` IPC channel with `trusted()` + strict zod. */
export function registerSsisStudioExtensionsIpc(deps: SsisStudioExtensionsIpcDeps): void {
  const { ipcMain, trusted, extensions } = deps

  ipcMain.handle('varia:ssis-studio-list-extensions', async (event, arg): Promise<ApiResult<SsisExtensionsCatalogResult>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const parsed = ssisListExtensionsSchema.parse(arg)
      return { ok: true, value: await extensions.list(parsed ?? {}) }
    } catch (error) {
      return asFailure(error, 'Could not discover installed SSIS extensions.')
    }
  })
}
