import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisPluginsInstallSchema,
  ssisPluginsListSchema,
  ssisPluginsPinSchema,
  ssisPluginsProbeToolsSchema,
  ssisPluginsRemoveSchema,
  type SsisPluginEntry,
  type SsisPluginProbeToolsResult,
  type SsisPluginsInstallInput,
  type SsisPluginsListInput,
  type SsisPluginsPinInput,
  type SsisPluginsProbeToolsInput,
  type SsisPluginsRemoveInput,
  type SsisPluginsSnapshot
} from '../../shared/ssis-studio/plugins.ts'
import {
  isRootedSyntax,
  nativeRealpath,
  SsisPathViolationError,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath,
  type SsisPathGuardDeps
} from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisStudioSessionService } from './session'

export class SsisPluginUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before installing plugins, pinning digests, or probing external tools.') {
    super(message)
    this.name = 'SsisPluginUntrustedError'
  }
}

export interface SsisPluginsServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'invokeBackend'> & {
    readonly getActiveWorkspaceRoot?: () => string | undefined
    readonly getWorkspaceRoot?: (solutionId?: string) => string | undefined
  }
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly getWindow?: () => BrowserWindow | null
  readonly pickArchivePath?: () => Promise<string | null>
  readonly storeRoot?: string
  readonly pathGuardDeps?: SsisPathGuardDeps
}

export interface SsisStudioPluginsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly plugins: SsisPluginsService
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Main-process orchestrator for Phase 8E Cross-Platform SSIS Plugins (`.varia-ssis-pkg.zip` store):
 * - `listPlugins`: Read-only, zero-execution, safe in Restricted Mode (inspects SHA-256 integrity,
 *   `.varia/plugins.lock.json` pin status, Ed25519 signature status, and `PEReader` static IL scan).
 * - `installFromDialog` / `installArchive`: Strictly Workspace-Trust-gated; opens native OS file picker
 *   in Main (renderer never supplies arbitrary filesystem paths).
 * - `pinPlugin`: Strictly Workspace-Trust-gated; writes verified SHA-256 digests to `.varia/plugins.lock.json`.
 * - `probeTools`: Strictly Workspace-Trust-gated; runs safe `externalTools` probes via `Varia.Backend`.
 * - `removePlugin`: Removes installed bundle version and unpins from `.varia/plugins.lock.json`.
 */
export class SsisPluginsService {
  constructor(private readonly deps: SsisPluginsServiceDeps) {}

  private async resolveWorkspaceState(solutionId?: string): Promise<{ readonly workspaceRoot?: string; readonly workspaceTrusted: boolean }> {
    const workspaceRoot = this.deps.session.getWorkspaceRoot
      ? this.deps.session.getWorkspaceRoot(solutionId)
      : this.deps.session.getActiveWorkspaceRoot?.()
    if (!workspaceRoot) {
      return { workspaceTrusted: false }
    }
    const workspaceTrusted = this.deps.trust ? await this.deps.trust.isTrusted(workspaceRoot) : false
    return { workspaceRoot, workspaceTrusted }
  }

  private async requireTrustedWorkspace(actionLabel: string, solutionId?: string): Promise<{ readonly workspaceRoot: string; readonly workspaceTrusted: true }> {
    const { workspaceRoot, workspaceTrusted } = await this.resolveWorkspaceState(solutionId)
    if (!workspaceRoot || !workspaceTrusted) {
      throw new SsisPluginUntrustedError(
        `This SSIS workspace is in Restricted Mode. Trust the workspace folder before ${actionLabel}.`
      )
    }
    return { workspaceRoot, workspaceTrusted: true }
  }

  async listPlugins(input: SsisPluginsListInput = {}): Promise<SsisPluginsSnapshot> {
    const { workspaceRoot, workspaceTrusted } = await this.resolveWorkspaceState(input.solutionId)
    const res = await this.deps.session.invokeBackend('ssisStudio.plugins.list', {
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(this.deps.storeRoot ? { storeRoot: this.deps.storeRoot } : {})
    })
    return {
      storeRoot: res.storeRoot,
      currentOs: res.currentOs,
      workspaceTrusted,
      hasWorkspace: Boolean(workspaceRoot),
      plugins: res.plugins
    }
  }

  async installFromDialog(input: SsisPluginsInstallInput = {}): Promise<{ readonly plugin: SsisPluginEntry } | null> {
    const { workspaceRoot } = await this.requireTrustedWorkspace('installing SSIS plugin bundles', input.solutionId)
    const picked = await this.pickArchiveFile()
    if (!picked) return null
    return this.installArchivePath(picked, workspaceRoot, input.pinToWorkspace ?? true, input.solutionId)
  }

  async installArchivePath(
    archivePath: string,
    workspaceRootOverride?: string,
    pinToWorkspace = true,
    solutionId?: string
  ): Promise<{ readonly plugin: SsisPluginEntry }> {
    const { workspaceRoot } = await this.requireTrustedWorkspace('installing SSIS plugin bundles', solutionId)
    const pathDeps = this.deps.pathGuardDeps ?? {}
    const platform = pathDeps.platform ?? process.platform
    const rp = pathDeps.realpath ?? nativeRealpath
    const st = pathDeps.stat ?? (p => stat(p))

    validateRawPathSyntax(archivePath, true, platform)
    if (!isRootedSyntax(archivePath, platform) && !isAbsolute(archivePath)) {
      throw new SsisPathViolationError('Selected plugin archive path must be an absolute local file path.')
    }
    await verifyNoUnsafeSymlinksBeforeRealpath(archivePath, pathDeps)

    const canonicalArchivePath = await rp(archivePath)
    validateRawPathSyntax(canonicalArchivePath, true, platform)
    if (canonicalArchivePath.startsWith('\\\\') || canonicalArchivePath.startsWith('//')) {
      throw new SsisPathViolationError('Network/UNC plugin archive paths are prohibited.')
    }
    const info = await st(canonicalArchivePath)
    if (!info.isFile()) {
      throw new SsisPathViolationError('Selected plugin archive path is not a regular file.')
    }

    const effectiveRoot = workspaceRootOverride ?? workspaceRoot
    return this.deps.session.invokeBackend('ssisStudio.plugins.install', {
      archivePath: canonicalArchivePath,
      workspaceTrusted: true,
      workspaceRoot: effectiveRoot,
      pinToWorkspace,
      ...(this.deps.storeRoot ? { storeRoot: this.deps.storeRoot } : {})
    })
  }

  async removePlugin(input: SsisPluginsRemoveInput): Promise<{ readonly id: string; readonly version: string; readonly removed: boolean }> {
    const { workspaceRoot, workspaceTrusted } = await this.resolveWorkspaceState(input.solutionId)
    return this.deps.session.invokeBackend('ssisStudio.plugins.remove', {
      id: input.id,
      version: input.version,
      ...(workspaceTrusted && workspaceRoot ? { workspaceRoot, workspaceTrusted: true } : { workspaceTrusted: false }),
      ...(this.deps.storeRoot ? { storeRoot: this.deps.storeRoot } : {})
    })
  }

  async pinPlugin(input: SsisPluginsPinInput): Promise<{ readonly plugin: SsisPluginEntry }> {
    const { workspaceRoot } = await this.requireTrustedWorkspace('pinning plugin digests to .varia/plugins.lock.json', input.solutionId)
    return this.deps.session.invokeBackend('ssisStudio.plugins.pin', {
      workspaceRoot,
      id: input.id,
      version: input.version,
      workspaceTrusted: true,
      ...(this.deps.storeRoot ? { storeRoot: this.deps.storeRoot } : {})
    })
  }

  async probeTools(input: SsisPluginsProbeToolsInput = {}): Promise<SsisPluginProbeToolsResult> {
    const { workspaceRoot } = await this.requireTrustedWorkspace('probing plugin external tools', input.solutionId)
    return this.deps.session.invokeBackend('ssisStudio.plugins.probeTools', {
      workspaceTrusted: true,
      workspaceRoot,
      ...(input.id ? { id: input.id } : {}),
      ...(input.version ? { version: input.version } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(this.deps.storeRoot ? { storeRoot: this.deps.storeRoot } : {})
    })
  }

  private async pickArchiveFile(): Promise<string | null> {
    if (this.deps.pickArchivePath) {
      return this.deps.pickArchivePath()
    }
    const win = this.deps.getWindow?.() ?? null
    const options: Electron.OpenDialogOptions = {
      title: 'Install SSIS Cross-Platform Plugin Bundle',
      properties: ['openFile'],
      filters: [
        { name: 'Varia SSIS Plugin Bundles (.varia-ssis-pkg.zip)', extensions: ['zip'] }
      ]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return picked.filePaths[0]
  }
}

/** Registers strict main-only SSIS Plugin Store IPC channels (`trusted()` + strict zod). */
export function registerSsisStudioPluginsIpc(deps: SsisStudioPluginsIpcDeps): void {
  const { ipcMain, trusted, plugins } = deps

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

  register('varia:ssis-studio-plugins-list', arg => {
    const input = ssisPluginsListSchema.parse(arg ?? {})
    return plugins.listPlugins(input)
  }, 'Could not list installed SSIS plugins.')

  register('varia:ssis-studio-plugins-install', arg => {
    const input = ssisPluginsInstallSchema.parse(arg ?? {})
    return plugins.installFromDialog(input)
  }, 'Could not install SSIS plugin bundle.')

  register('varia:ssis-studio-plugins-remove', arg => {
    const input = ssisPluginsRemoveSchema.parse(arg)
    return plugins.removePlugin(input)
  }, 'Could not remove SSIS plugin.')

  register('varia:ssis-studio-plugins-pin', arg => {
    const input = ssisPluginsPinSchema.parse(arg)
    return plugins.pinPlugin(input)
  }, 'Could not pin SSIS plugin to workspace lockfile.')

  register('varia:ssis-studio-plugins-probe-tools', arg => {
    const input = ssisPluginsProbeToolsSchema.parse(arg ?? {})
    return plugins.probeTools(input)
  }, 'Could not probe plugin external tools.')
}
