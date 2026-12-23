import type {
  SsisPluginEntry,
  SsisPluginsInstallInput,
  SsisPluginsPinInput,
  SsisPluginsProbeToolsInput,
  SsisPluginsRemoveInput,
  SsisPluginsSnapshot
} from '../../../../shared/ssis-studio/plugins'
import { ssisNotSavedMessage } from '../../../../shared/ssis-studio/package-files'
import type { SsisRemoteWinFormsMode } from '../../../../shared/ssis-studio/portability'
import type {
  SsisRemoteExtApplyInput,
  SsisRemoteExtInspectInput,
  SsisRemoteHostPairInput,
  SsisRemoteHostProfileView,
  SsisRemoteHostsSnapshot,
  SsisRemoteHostTestResult
} from '../../../../shared/ssis-studio/remote-hosts'
import type {
  SsisRemoteWinFormsClipboardInput,
  SsisRemoteWinFormsClipboardResult,
  SsisRemoteWinFormsInputCommand,
  SsisRemoteWinFormsInputResult,
  SsisRemoteWinFormsResizeInput,
  SsisRemoteWinFormsResizeResult
} from '../../../../shared/ssis-studio/remote-winforms'
import type {
  SsisOpenWinFormsInput,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult,
  SsisWinFormsOpenResult
} from '../../../../shared/ssis-studio/winforms'
import { unwrap, type SsisServiceHost } from './types'

interface RemoteWinFormsOrigin {
  readonly input: SsisRemoteExtInspectInput
  readonly targetLabel: string
  readonly targetName: string
  readonly availableModes: readonly SsisRemoteWinFormsMode[]
}

/**
 * Coordinates local WinForms editor sessions, Remote Execution Hosts, per-solution Plugin Manager,
 * Remote Custom Extension inspection, and Remote WinForms streaming sessions.
 */
export class SsisRemoteAndPluginsController {
  private pluginsRefreshSeq = 0
  private remoteExtInspectSeq = 0
  private remoteWinFormsOrigin: RemoteWinFormsOrigin | null = null
  private activeRemoteWinFormsPromise: Promise<void> | null = null

  constructor(private readonly host: SsisServiceHost) {}

  async openWinFormsEditor(input: SsisOpenWinFormsInput): Promise<SsisWinFormsOpenResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.openWinFormsEditor) {
      return {
        supported: false,
        reason: 'host-unavailable',
        message: 'Native Windows WinForms editor bridge is unavailable in this session.'
      }
    }
    const result = unwrap(await ssis.openWinFormsEditor(input))
    if (result.supported && result.outsideChange === 'reload') this.host.reloadPackage(input.packageId)
    return result
  }

  async bringWinFormsToFront(): Promise<SsisWinFormsBringToFrontResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.bringWinFormsToFront) return { focused: false, active: false, hasWindow: false }
    return unwrap(await ssis.bringWinFormsToFront())
  }

  async forceCloseWinFormsHost(): Promise<SsisWinFormsForceCloseResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.forceCloseWinFormsHost) {
      this.host.patch({ winFormsSession: null })
      return { closed: false, hadActiveSession: false }
    }
    try {
      return unwrap(await ssis.forceCloseWinFormsHost())
    } finally {
      if (!this.host.isDisposed()) this.host.patch({ winFormsSession: null })
    }
  }

  openRemoteHostsModal(): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ remoteHostsModalOpen: true })
    void this.refreshRemoteHosts()
  }

  closeRemoteHostsModal(): void {
    this.host.patch({ remoteHostsModalOpen: false })
  }

  async refreshRemoteHosts(): Promise<SsisRemoteHostsSnapshot | null> {
    const fn = this.host.api.ssisStudio?.listRemoteHosts
    if (!fn || this.host.isDisposed()) return null
    try {
      const res = await fn()
      if (this.host.isDisposed() || !res.ok) return null
      this.host.patch({ remoteHosts: res.value })
      return res.value
    } catch {
      return null
    }
  }

  async pairRemoteHost(input: SsisRemoteHostPairInput): Promise<SsisRemoteHostProfileView> {
    const fn = this.host.api.ssisStudio?.pairRemoteHost
    if (!fn) throw new Error('Remote execution host pairing bridge is unavailable.')
    const created = unwrap(await fn(input))
    await this.refreshRemoteHosts()
    await this.host.refreshExecutionTargets()
    return created
  }

  async testRemoteHost(hostId: string): Promise<SsisRemoteHostTestResult> {
    const fn = this.host.api.ssisStudio?.testRemoteHost
    if (!fn) throw new Error('Remote execution host test bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    return res
  }

  async probeRemoteHost(hostId: string): Promise<SsisRemoteHostProfileView> {
    const fn = this.host.api.ssisStudio?.probeRemoteHost
    if (!fn) throw new Error('Remote execution host probe bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    await this.host.refreshExecutionTargets()
    return res
  }

  async renewRemoteHostCert(hostId: string): Promise<SsisRemoteHostProfileView> {
    const fn = this.host.api.ssisStudio?.renewRemoteHostCert
    if (!fn) throw new Error('Remote execution host renew bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    return res
  }

  async removeRemoteHost(hostId: string): Promise<void> {
    const fn = this.host.api.ssisStudio?.removeRemoteHost
    if (!fn) throw new Error('Remote execution host remove bridge is unavailable.')
    unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    await this.host.refreshExecutionTargets()
  }

  openPluginsModal(solutionId?: string): void {
    this.host.workspace?.switchTo('ssis')
    const resolvedId = solutionId ?? this.host.getSnapshot().activeSolutionId ?? null
    this.host.patch({ pluginsModalOpen: true, pluginsSolutionId: resolvedId })
    void this.refreshPlugins({ ...(resolvedId ? { solutionId: resolvedId } : {}) })
  }

  closePluginsModal(): void {
    this.host.patch({ pluginsModalOpen: false, pluginsSolutionId: null })
  }

  private effectivePluginSolutionId(explicit?: string): string | undefined {
    return explicit ?? this.host.getSnapshot().pluginsSolutionId ?? this.host.getSnapshot().activeSolutionId ?? undefined
  }

  async refreshPlugins(options?: { readonly throwOnError?: boolean; readonly solutionId?: string }): Promise<SsisPluginsSnapshot | null> {
    const fn = this.host.api.ssisStudio?.listPlugins
    if (!fn || this.host.isDisposed()) return null
    const seq = ++this.pluginsRefreshSeq
    const solutionId = this.effectivePluginSolutionId(options?.solutionId)
    try {
      const res = await fn(solutionId ? { solutionId } : undefined)
      if (this.host.isDisposed() || this.pluginsRefreshSeq !== seq) return null
      if (!res.ok) {
        if (options?.throwOnError) throw new Error(res.error || 'Could not refresh installed SSIS plugins.')
        return null
      }
      const prevProbes = new Map<string, SsisPluginEntry['externalToolProbes']>()
      const current = this.host.getSnapshot()
      if (res.value.workspaceTrusted) {
        for (const p of current.plugins.plugins) {
          if (p.externalToolProbes) prevProbes.set(`${p.id}@${p.version}`, p.externalToolProbes)
        }
      }
      const merged: SsisPluginsSnapshot = {
        ...res.value,
        plugins: res.value.plugins.map(p => {
          const prev = prevProbes.get(`${p.id}@${p.version}`)
          return p.externalToolProbes || !prev ? p : { ...p, externalToolProbes: prev }
        })
      }
      this.host.patch({ plugins: merged })
      return merged
    } catch (err) {
      if (options?.throwOnError) throw err
      return null
    }
  }

  async installPlugin(input?: SsisPluginsInstallInput): Promise<SsisPluginEntry | null> {
    const fn = this.host.api.ssisStudio?.installPlugin
    if (!fn) throw new Error('SSIS plugin installation bridge is unavailable.')
    const solutionId = this.effectivePluginSolutionId(input?.solutionId)
    const res = unwrap(await fn({ ...(input ?? {}), ...(solutionId ? { solutionId } : {}) }))
    if (!res) return null
    await this.refreshPlugins({ ...(solutionId ? { solutionId } : {}) })
    return res.plugin
  }

  async pinPlugin(input: SsisPluginsPinInput): Promise<SsisPluginEntry> {
    const fn = this.host.api.ssisStudio?.pinPlugin
    if (!fn) throw new Error('SSIS plugin pinning bridge is unavailable.')
    const solutionId = this.effectivePluginSolutionId(input.solutionId)
    const res = unwrap(await fn({ ...input, ...(solutionId ? { solutionId } : {}) }))
    await this.refreshPlugins({ ...(solutionId ? { solutionId } : {}) })
    return res.plugin
  }

  async removePlugin(input: SsisPluginsRemoveInput): Promise<void> {
    const fn = this.host.api.ssisStudio?.removePlugin
    if (!fn) throw new Error('SSIS plugin removal bridge is unavailable.')
    const solutionId = this.effectivePluginSolutionId(input.solutionId)
    unwrap(await fn({ ...input, ...(solutionId ? { solutionId } : {}) }))
    await this.refreshPlugins({ ...(solutionId ? { solutionId } : {}) })
  }

  async probePluginTools(input?: SsisPluginsProbeToolsInput): Promise<void> {
    const fn = this.host.api.ssisStudio?.probePluginTools
    if (!fn) throw new Error('SSIS plugin external tool probe bridge is unavailable.')
    const solutionId = this.effectivePluginSolutionId(input?.solutionId)
    const probed = unwrap(await fn({ ...(input ?? {}), ...(solutionId ? { solutionId } : {}) }))
    if (this.host.isDisposed()) return
    const byKey = new Map(probed.results.map(r => [`${r.id}@${r.version}`, r.tools]))
    const currentPlugins = this.host.getSnapshot().plugins
    this.host.patch({
      plugins: {
        ...currentPlugins,
        plugins: currentPlugins.plugins.map(p => {
          const tools = byKey.get(`${p.id}@${p.version}`)
          return tools ? { ...p, externalToolProbes: tools } : p
        })
      }
    })
  }

  async openRemoteExtensionEditor(input: SsisRemoteExtInspectInput): Promise<void> {
    const fn = this.host.api.ssisStudio?.inspectRemoteExtension
    if (!fn) throw new Error('Custom extension inspection bridge is unavailable.')
    const seq = ++this.remoteExtInspectSeq
    this.host.patch({ busy: true, error: '' })
    try {
      const data = unwrap(await fn(input))
      if (!this.host.isDisposed() && this.remoteExtInspectSeq === seq) {
        this.host.patch({ busy: false, remoteExtensionEditor: { input, data } })
      }
    } catch (error) {
      if (!this.host.isDisposed() && this.remoteExtInspectSeq === seq) {
        this.host.patch({ busy: false, error: error instanceof Error ? error.message : 'Could not inspect custom extension.' })
      }
      throw error
    }
  }

  async applyRemoteExtensionUpdates(
    updates: readonly SsisRemoteExtApplyInput['updates'][number][]
  ): Promise<{
    readonly ok: boolean
    readonly message: string
    readonly diagnostics: readonly { readonly code: string; readonly severity: 'error' | 'warning' | 'info'; readonly message: string; readonly propertyName?: string }[]
  }> {
    const fn = this.host.api.ssisStudio?.applyRemoteExtension
    const active = this.host.getSnapshot().remoteExtensionEditor
    if (!fn || !active) throw new Error('Custom extension apply bridge is unavailable.')
    const res = unwrap(await fn({
      packageId: active.input.packageId,
      targetKind: active.input.targetKind,
      ...(active.input.taskId ? { taskId: active.input.taskId } : {}),
      ...(active.input.taskRefId ? { taskRefId: active.input.taskRefId } : {}),
      ...(active.input.taskName ? { taskName: active.input.taskName } : {}),
      ...(active.input.componentId ? { componentId: active.input.componentId } : {}),
      ...(active.input.componentName ? { componentName: active.input.componentName } : {}),
      ...(active.input.targetId ? { targetId: active.input.targetId } : {}),
      updates: [...updates]
    }))
    if (res.apply.ok && res.apply.changed) {
      const cur = this.host.getSnapshot()
      const pkgId = active.input.packageId
      this.host.patch({
        packageReloadSeqByPackage: {
          ...cur.packageReloadSeqByPackage,
          [pkgId]: (cur.packageReloadSeqByPackage[pkgId] ?? 0) + 1
        }
      })
    }
    if (res.outsideChange) {
      if (res.outsideChange === 'reload') {
        // The dialog still shows the values of the version that is gone.
        this.closeRemoteExtensionEditor()
        this.host.reloadPackage(active.input.packageId)
      }
      return { ok: false, message: ssisNotSavedMessage, diagnostics: [] }
    }
    return { ok: res.apply.ok, message: res.apply.message, diagnostics: res.apply.diagnostics }
  }

  closeRemoteExtensionEditor(): void {
    this.host.patch({ remoteExtensionEditor: null })
  }

  async openRemoteWinFormsFromExtension(mode: SsisRemoteWinFormsMode): Promise<void> {
    const active = this.host.getSnapshot().remoteExtensionEditor
    if (!active) return
    const origin: RemoteWinFormsOrigin = {
      input: active.input,
      targetLabel: active.data.targetLabel,
      targetName: active.data.inspect.targetName,
      availableModes: active.data.remoteWinFormsModes
    }
    this.remoteWinFormsOrigin = origin
    await this.launchRemoteWinFormsSession(origin, mode)
  }

  async switchRemoteWinFormsMode(mode: SsisRemoteWinFormsMode): Promise<void> {
    const origin = this.remoteWinFormsOrigin
    const current = this.host.getSnapshot().remoteWinFormsSession
    if (!origin || !current || current.mode === mode) return
    const prior = this.activeRemoteWinFormsPromise
    await this.cancelRemoteWinFormsSession().catch(() => {})
    if (prior) await prior.catch(() => {})
    await this.launchRemoteWinFormsSession(origin, mode)
  }

  private launchRemoteWinFormsSession(origin: RemoteWinFormsOrigin, mode: SsisRemoteWinFormsMode): Promise<void> {
    const run = this.executeRemoteWinFormsSession(origin, mode)
    this.activeRemoteWinFormsPromise = run
    return run.finally(() => {
      if (this.activeRemoteWinFormsPromise === run) this.activeRemoteWinFormsPromise = null
    })
  }

  private async executeRemoteWinFormsSession(origin: RemoteWinFormsOrigin, mode: SsisRemoteWinFormsMode): Promise<void> {
    const fn = this.host.api.ssisStudio?.openRemoteWinForms
    if (!fn) throw new Error('Remote WinForms bridge is unavailable.')
    const sessionId = crypto.randomUUID()
    this.host.patch({
      remoteWinFormsSession: {
        sessionId,
        mode,
        availableModes: origin.availableModes,
        targetLabel: origin.targetLabel,
        targetName: origin.targetName,
        status: 'connecting',
        width: 960,
        height: 640,
        dpi: 96,
        dpiScale: typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1,
        virtualOriginX: 0,
        virtualOriginY: 0,
        frameCount: 0,
        hostDesktopVisibleWarning: 'The native WinForms dialog is currently visible on the interactive Windows host desktop.',
        pendingTiles: [],
        tilesRevision: 0,
        tileQueue: []
      }
    })
    try {
      const res = unwrap(await fn({
        sessionId,
        packageId: origin.input.packageId,
        targetKind: origin.input.targetKind,
        ...(origin.input.taskId ? { taskId: origin.input.taskId } : {}),
        ...(origin.input.taskRefId ? { taskRefId: origin.input.taskRefId } : {}),
        ...(origin.input.taskName ? { taskName: origin.input.taskName } : {}),
        ...(origin.input.componentId ? { componentId: origin.input.componentId } : {}),
        ...(origin.input.componentName ? { componentName: origin.input.componentName } : {}),
        ...(origin.input.targetId ? { targetId: origin.input.targetId } : {}),
        mode,
        viewportWidth: 960,
        viewportHeight: 640,
        clientDpiScale: typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
      }))
      if (!this.host.isDisposed()) {
        const cur = this.host.getSnapshot()
        if (res.changed) {
          const pkgId = origin.input.packageId
          this.host.patch({
            packageReloadSeqByPackage: {
              ...cur.packageReloadSeqByPackage,
              [pkgId]: (cur.packageReloadSeqByPackage[pkgId] ?? 0) + 1
            }
          })
        }
        if (res.outsideChange === 'reload') this.host.reloadPackage(origin.input.packageId)
        const live = this.host.getSnapshot().remoteWinFormsSession
        if (live && live.sessionId === sessionId) {
          this.host.patch({
            remoteWinFormsSession: {
              ...live,
              status: res.supported ? 'completed' : 'error',
              statusMessage: res.changed
                ? 'Saved changes from native WinForms editor.'
                : (res.message ?? (res.cancelled ? 'Native WinForms editor was cancelled.' : 'Native WinForms session finished.')),
              ...(!res.supported && res.message ? { errorMessage: res.message } : {})
            }
          })
        }
      }
    } catch (error) {
      if (!this.host.isDisposed()) {
        const live = this.host.getSnapshot().remoteWinFormsSession
        if (live && live.sessionId === sessionId) {
          this.host.patch({
            remoteWinFormsSession: {
              ...live,
              status: 'error',
              errorMessage: error instanceof Error ? error.message : 'Remote WinForms session failed.'
            }
          })
        }
      }
    }
  }

  async sendRemoteWinFormsInput(input: SsisRemoteWinFormsInputCommand): Promise<SsisRemoteWinFormsInputResult> {
    const fn = this.host.api.ssisStudio?.sendRemoteWinFormsInput
    if (!fn) return { accepted: false, active: false }
    const res = await fn(input)
    return res.ok ? res.value : { accepted: false, active: false }
  }

  async remoteWinFormsClipboard(input: SsisRemoteWinFormsClipboardInput): Promise<SsisRemoteWinFormsClipboardResult> {
    const fn = this.host.api.ssisStudio?.remoteWinFormsClipboard
    if (!fn) return { ok: false, active: false, action: input.action }
    return unwrap(await fn(input))
  }

  async resizeRemoteWinForms(input: SsisRemoteWinFormsResizeInput): Promise<SsisRemoteWinFormsResizeResult> {
    const fn = this.host.api.ssisStudio?.resizeRemoteWinForms
    if (!fn) return { resized: false, active: false, width: input.width, height: input.height }
    const res = await fn(input)
    return res.ok ? res.value : { resized: false, active: false, width: input.width, height: input.height }
  }

  async cancelRemoteWinFormsSession(): Promise<void> {
    const cur = this.host.getSnapshot().remoteWinFormsSession
    const fn = this.host.api.ssisStudio?.cancelRemoteWinForms
    if (!cur || !fn) return
    await fn(cur.sessionId).catch(() => {})
  }

  closeRemoteWinFormsModal(): void {
    this.host.patch({ remoteWinFormsSession: null })
  }
}
