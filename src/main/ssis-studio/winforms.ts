import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisOpenWinFormsSchema,
  type SsisOpenWinFormsInput,
  type SsisWinFormsActiveSession,
  type SsisWinFormsBringToFrontResult,
  type SsisWinFormsForceCloseResult,
  type SsisWinFormsOpenResult
} from '../../shared/ssis-studio/winforms.ts'
import type { WinFormsModalCoordinator } from '../ssis-host/winforms-modal'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisStudioSessionService } from './session'

const gzipAsync = promisify(gzip)
const GZIP_APPLY_THRESHOLD_BYTES = 1_500_000

export class SsisUntrustedWorkspaceError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before opening native Windows WinForms editors.') {
    super(message)
    this.name = 'SsisUntrustedWorkspaceError'
  }
}

export interface SsisWinFormsServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend' | 'updatePackageMetadata'>
    & Partial<Pick<SsisStudioSessionService, 'getUnlockedProjectPassword'>>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly coordinator: WinFormsModalCoordinator
  readonly hostSupported?: () => boolean
}

export interface SsisStudioWinFormsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly winforms: SsisWinFormsService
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
 * Main-process orchestration service for Windows WinForms `IDtsTaskUI` / `IDtsComponentUI` hosting (PR 3C-2).
 * - Enforces Workspace Trust (`SSIS_UNTRUSTED_WORKSPACE`) BEFORE touching `Varia.SsisHost` or reading package XML.
 * - Degrades cleanly on non-Windows (`{ supported: false, reason: 'windows-only' }`).
 * - Reads decrypted logical package XML via `Varia.Ssis.Core` (`ssisStudio.readPackageXml`), which fails closed
 *   on `UserKey` (DPAPI) and locked password-protected packages.
 * - Routes accepted WinForms XML modifications back to `Varia.Ssis.Core` (`ssisStudio.applyPackageXml` sensitive frame)
 *   for canonical deterministic save preserving Clean Git Mode & encryption fail-closed rules.
 */
export class SsisWinFormsService {
  constructor(private readonly deps: SsisWinFormsServiceDeps) {}

  getActiveSession(): SsisWinFormsActiveSession | null {
    return this.deps.coordinator.activeSession
  }

  async open(input: SsisOpenWinFormsInput): Promise<SsisWinFormsOpenResult> {
    // 1. Resolve opaque handle strictly through SsisWorkspaceRegistry (never accepts renderer paths).
    const target = this.deps.session.resolvePackageTarget(input.packageId)

    // 2. Enforce exact-root Workspace Trust BEFORE touching Varia.SsisHost or activating COM/WinForms.
    const isTrusted = await this.deps.trust.isTrusted(target.canonicalRoot)
    if (!isTrusted) {
      throw new SsisUntrustedWorkspaceError()
    }

    // 3. Fast non-Windows clean diagnostic before reading package XML.
    if (this.deps.hostSupported && !this.deps.hostSupported()) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Native Windows SSIS editors (IDtsTaskUI / IDtsComponentUI) require Windows with a local SQL Server Integration Services runtime.'
      }
    }

    // 4. Read package XML through Varia.Ssis.Core (enforces locked password fail-closed rules; preserves UserKey DPAPI for local Windows host).
    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      allowUserKeyForLocalHost: true
    })

    const targetBand = targetBandFor(target.targetServerVersion)
    const effectiveCleanGit = input.cleanGitMode ?? readRes.cleanGitMode
    const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined

    // 5. Coordinate WinForms modal inside local Windows Varia.SsisHost (in-memory only; never calls setEnabled(false)).
    return this.deps.coordinator.open({
      packageId: target.packageId,
      packageName: readRes.packageName,
      targetKind: input.targetKind,
      targetName: input.targetKind === 'component' ? (input.componentName ?? input.taskName) : input.taskName,
      targetTypeLabel: input.targetTypeLabel,
      targetBand,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
      taskName: input.taskName,
      ...(input.componentId ? { componentId: input.componentId } : {}),
      ...(input.componentName ? { componentName: input.componentName } : {}),
      ...(packagePassword ? { packagePassword } : {}),
      allowUserKey: true,
      packageXml: readRes.packageXml,
      applyUpdatedXml: async updatedXml => {
        const xmlBytes = Buffer.from(updatedXml, 'utf8')
        let gzBytes: Buffer | undefined
        try {
          const useGzip = xmlBytes.byteLength > GZIP_APPLY_THRESHOLD_BYTES
          gzBytes = useGzip ? await gzipAsync(xmlBytes) : undefined
          const applyRes = await this.deps.session.invokeBackend('ssisStudio.applyPackageXml', {
            ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
            ...(target.projectKey ? { projectKey: target.projectKey } : {}),
            rootPath: target.canonicalRoot,
            packagePath: target.canonicalPath,
            ...(gzBytes
              ? { packageXmlGzipBase64: gzBytes.toString('base64') }
              : { packageXml: updatedXml }),
            cleanGitMode: effectiveCleanGit,
            allowUserKeyForLocalHost: true
          })
          this.deps.session.updatePackageMetadata(target.packageId, {
            executableCount: applyRes.executableCount
          })
          return { executableCount: applyRes.executableCount }
        } finally {
          gzBytes?.fill(0)
          xmlBytes.fill(0)
        }
      }
    })
  }

  bringToFront(): Promise<SsisWinFormsBringToFrontResult> {
    return this.deps.coordinator.bringToFront()
  }

  forceClose(): Promise<SsisWinFormsForceCloseResult> {
    return this.deps.coordinator.forceClose()
  }

  async resetIfPackageIn(packageIds: Iterable<string>): Promise<boolean> {
    const active = this.deps.coordinator.activeSession
    if (!active) return false
    const targetIds = new Set(packageIds)
    if (!targetIds.has(active.packageId)) return false
    await this.deps.coordinator.reset()
    return true
  }

  reset(): Promise<void> {
    return this.deps.coordinator.reset()
  }
}

/** Registers strict main-only WinForms modal IPC channels (`varia:ssis-studio-winforms-*`). */
export function registerSsisStudioWinFormsIpc(deps: SsisStudioWinFormsIpcDeps): void {
  const { ipcMain, trusted, winforms } = deps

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

  register('varia:ssis-studio-winforms-state', () => winforms.getActiveSession(), 'Could not read native WinForms editor state.')

  register('varia:ssis-studio-winforms-open', async arg => {
    const input = ssisOpenWinFormsSchema.parse(arg)
    return winforms.open(input)
  }, 'Could not open native Windows SSIS editor.')

  register('varia:ssis-studio-winforms-bring-to-front', () => winforms.bringToFront(), 'Could not bring native SSIS dialog to front.')

  register('varia:ssis-studio-winforms-force-close', () => winforms.forceClose(), 'Could not force-close Windows SSIS host.')
}
