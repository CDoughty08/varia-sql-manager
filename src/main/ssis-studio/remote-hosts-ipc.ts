import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  remoteTargetIdForHost,
  ssisLocalRemoteHostArmPairSchema,
  ssisLocalRemoteHostInstallSchema,
  ssisLocalRemoteHostPolicyUpdateSchema,
  ssisLocalRemoteHostRevokeSchema,
  ssisLocalRemoteHostUninstallSchema,
  ssisRemoteExtApplySchema,
  ssisRemoteExtInspectSchema,
  ssisRemoteHostIdSchema,
  ssisRemoteHostPairSchema
} from '../../shared/ssis-studio/remote-hosts.ts'
import {
  ssisRemoteWinFormsCancelSchema,
  ssisRemoteWinFormsClipboardSchema,
  ssisRemoteWinFormsInputSchema,
  ssisRemoteWinFormsOpenSchema,
  ssisRemoteWinFormsResizeSchema
} from '../../shared/ssis-studio/remote-winforms.ts'
import { hybridTargetIdForRemote } from '../../shared/ssis-studio/portability.ts'
import type { SsisExecutionRouter } from './execution-router'
import { HybridExecutionCoordinator, type HybridLocalProviderLike } from './hybrid-coordinator'
import type { SsisRemoteExtensionEditorService } from './remote-extension-editor'
import type { LocalWindowsRemoteHostManager, RemoteHostRegistry } from './remote-hosts'
import type { RemoteWinFormsClient } from './remote-winforms-client'
import { RemoteWindowsExecutionProvider } from './remote-windows-provider'

export interface SsisStudioRemoteHostsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly getWindow?: () => BrowserWindow | null
  readonly registry: RemoteHostRegistry
  readonly router: SsisExecutionRouter
  readonly localHostManager?: LocalWindowsRemoteHostManager
  readonly extensionEditor?: SsisRemoteExtensionEditorService
  readonly remoteWinForms?: RemoteWinFormsClient
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Synchronizes all paired remote hosts from `RemoteHostRegistry` into `SsisExecutionRouter`
 * so newly paired, re-probed, or removed hosts immediately appear/disappear in the RunBar Target dropdown.
 */
export async function syncRemoteHostsToRouter(
  registry: RemoteHostRegistry,
  router: SsisExecutionRouter
): Promise<void> {
  await registry.load()
  const profiles = registry.listProfileViews()
  const wantedIds = new Set(profiles.map(p => p.targetId))
  const wantedHybridIds = new Set(profiles.map(p => hybridTargetIdForRemote(p.targetId)))

  for (const existing of router.listProviders()) {
    if (existing.kind === 'remoteWindows' && !wantedIds.has(existing.targetId)) {
      await existing.stop?.().catch(() => {})
      router.unregister(existing.targetId)
    } else if (existing.kind === 'hybridSplit' && !wantedHybridIds.has(existing.targetId)) {
      if (existing instanceof HybridExecutionCoordinator) {
        await existing.disposeRemote().catch(() => {})
      }
      router.unregister(existing.targetId)
    }
  }

  const localCp = router.listProviders().find(
    (p): p is HybridLocalProviderLike =>
      p.kind === 'localCrossPlatform' && p.supported && typeof (p as Partial<HybridLocalProviderLike>).completeHybridLeaf === 'function'
  )

  for (const profile of profiles) {
    let remoteProvider = router.getProvider(profile.targetId)
    if (!remoteProvider) {
      remoteProvider = new RemoteWindowsExecutionProvider(profile.id, registry)
      router.register(remoteProvider)
    } else {
      router.clearCapabilityCache(profile.targetId)
    }

    if (localCp) {
      const hybridId = hybridTargetIdForRemote(profile.targetId)
      if (!router.getProvider(hybridId)) {
        router.register(new HybridExecutionCoordinator(localCp, remoteProvider))
      } else {
        router.clearCapabilityCache(hybridId)
      }
    }
  }

  await router.notifyTargetsChanged()
}

export function registerSsisStudioRemoteHostsIpc(deps: SsisStudioRemoteHostsIpcDeps): void {
  const { ipcMain, trusted, getWindow, registry, router, localHostManager, extensionEditor, remoteWinForms } = deps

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

  register('varia:ssis-studio-remote-hosts-list', async () => {
    const snap = await registry.getSnapshot()
    await syncRemoteHostsToRouter(registry, router)
    return snap
  }, 'Could not list paired remote SSIS execution hosts.')

  register('varia:ssis-studio-remote-hosts-pair', async arg => {
    const input = ssisRemoteHostPairSchema.parse(arg)
    const profile = await registry.pairHost(input)
    await syncRemoteHostsToRouter(registry, router)
    return profile
  }, 'Could not pair remote SSIS execution host.')

  register('varia:ssis-studio-remote-hosts-test', async arg => {
    const { hostId } = ssisRemoteHostIdSchema.parse(arg)
    const res = await registry.testHost(hostId)
    const targetId = remoteTargetIdForHost(hostId)
    router.clearCapabilityCache(targetId)
    router.clearCapabilityCache(hybridTargetIdForRemote(targetId))
    await router.notifyTargetsChanged()
    return res
  }, 'Could not test remote SSIS execution host.')

  register('varia:ssis-studio-remote-hosts-probe', async arg => {
    const { hostId } = ssisRemoteHostIdSchema.parse(arg)
    const profile = await registry.probeCapabilities(hostId)
    router.clearCapabilityCache(profile.targetId)
    router.clearCapabilityCache(hybridTargetIdForRemote(profile.targetId))
    await router.notifyTargetsChanged()
    return profile
  }, 'Could not re-probe remote SSIS execution host capabilities.')

  register('varia:ssis-studio-remote-hosts-renew', async arg => {
    const { hostId } = ssisRemoteHostIdSchema.parse(arg)
    const profile = await registry.renewCertificate(hostId)
    await router.notifyTargetsChanged()
    return profile
  }, 'Could not renew remote SSIS execution host certificate.')

  register('varia:ssis-studio-remote-hosts-remove', async arg => {
    const { hostId } = ssisRemoteHostIdSchema.parse(arg)
    const targetId = remoteTargetIdForHost(hostId)
    const hybridId = hybridTargetIdForRemote(targetId)
    const hybridProvider = router.getProvider(hybridId)
    if (hybridProvider) {
      if (hybridProvider instanceof HybridExecutionCoordinator) {
        await hybridProvider.disposeRemote().catch(() => {})
      } else {
        await hybridProvider.stop?.().catch(() => {})
      }
      router.unregister(hybridId)
    }
    const provider = router.getProvider(targetId)
    if (provider) {
      await provider.stop?.().catch(() => {})
      router.unregister(targetId)
    }
    const removed = await registry.removeHost(hostId)
    await router.notifyTargetsChanged()
    return { removed }
  }, 'Could not remove remote SSIS execution host.')

  if (localHostManager) {
    register('varia:ssis-studio-local-remote-host-status', () => localHostManager.getStatus(), 'Could not read local Windows Remote Execution Host status.')

    register('varia:ssis-studio-local-remote-host-update-policy', arg => {
      const input = ssisLocalRemoteHostPolicyUpdateSchema.parse(arg)
      return localHostManager.updatePolicy(input)
    }, 'Could not update local Windows Remote Execution Host policy.')

    register('varia:ssis-studio-local-remote-host-pick-executable', () => {
      return localHostManager.pickExecutable(async () => {
        const win = getWindow?.() ?? null
        const options: Electron.OpenDialogOptions = {
          title: 'Select Varia.SsisRemoteHost.exe',
          properties: ['openFile'],
          filters: [{ name: 'Varia Remote Execution Host (Varia.SsisRemoteHost.exe)', extensions: ['exe'] }]
        }
        const picked = win && !win.isDestroyed()
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        if (picked.canceled || picked.filePaths.length === 0) return null
        return picked.filePaths[0]
      })
    }, 'Could not select Varia.SsisRemoteHost.exe.')

    register('varia:ssis-studio-local-remote-host-arm-pairing', arg => {
      const { ttlMinutes } = ssisLocalRemoteHostArmPairSchema.parse(arg ?? {})
      return localHostManager.armPairing(ttlMinutes)
    }, 'Could not generate a pairing code for the local Windows Remote Execution Host.')

    register('varia:ssis-studio-local-remote-host-revoke-client', arg => {
      const { thumbprintSha256 } = ssisLocalRemoteHostRevokeSchema.parse(arg)
      return localHostManager.revokeClient(thumbprintSha256)
    }, 'Could not revoke paired client certificate.')

    register('varia:ssis-studio-local-remote-host-install', arg => {
      const { mode, account } = ssisLocalRemoteHostInstallSchema.parse(arg)
      return localHostManager.installMode(mode, account)
    }, 'Could not install local Windows Remote Execution Host.')

    register('varia:ssis-studio-local-remote-host-uninstall', arg => {
      const { mode } = ssisLocalRemoteHostUninstallSchema.parse(arg)
      return localHostManager.uninstallMode(mode)
    }, 'Could not uninstall local Windows Remote Execution Host.')
  }

  if (extensionEditor) {
    register('varia:ssis-studio-remote-ext-inspect', arg => {
      const input = ssisRemoteExtInspectSchema.parse(arg)
      return extensionEditor.inspect(input)
    }, 'Could not inspect custom SSIS extension properties.')

    register('varia:ssis-studio-remote-ext-apply', arg => {
      const input = ssisRemoteExtApplySchema.parse(arg)
      return extensionEditor.apply(input)
    }, 'Could not apply custom SSIS extension property updates.')
  }

  if (remoteWinForms) {
    register('varia:ssis-studio-remote-winforms-open', arg => {
      const input = ssisRemoteWinFormsOpenSchema.parse(arg)
      return remoteWinForms.open(input)
    }, 'Could not open remote native WinForms editor.')

    register('varia:ssis-studio-remote-winforms-input', arg => {
      const input = ssisRemoteWinFormsInputSchema.parse(arg)
      return remoteWinForms.sendInput(input)
    }, 'Could not forward input to remote WinForms editor.')

    register('varia:ssis-studio-remote-winforms-clipboard', arg => {
      const input = ssisRemoteWinFormsClipboardSchema.parse(arg)
      return remoteWinForms.clipboard(input)
    }, 'Could not synchronize clipboard with remote WinForms editor.')

    register('varia:ssis-studio-remote-winforms-resize', arg => {
      const input = ssisRemoteWinFormsResizeSchema.parse(arg)
      return remoteWinForms.resize(input)
    }, 'Could not resize remote WinForms viewport.')

    register('varia:ssis-studio-remote-winforms-cancel', arg => {
      const { sessionId } = ssisRemoteWinFormsCancelSchema.parse(arg)
      return remoteWinForms.cancel(sessionId)
    }, 'Could not cancel remote WinForms session.')
  }
}
