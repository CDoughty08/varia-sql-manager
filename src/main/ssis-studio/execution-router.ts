import type { CancelReason } from '../../shared/ipc/wire/protocol'
import type { SsisHostMethod, SsisHostMethods, SsisHostProbeResult, SsisHostTargetBand } from '../../shared/ssis-host/methods'
import {
  SSIS_TARGET_AUTO_ID,
  SSIS_TARGET_LOCAL_CP_ID,
  type SsisExecutionTargetCapabilities,
  type SsisExecutionTargetDescriptor,
  type SsisExecutionTargetKind,
  type SsisExecutionTargetOs,
  type SsisExecutionTargetsSnapshot
} from '../../shared/ssis-studio/portability.ts'
import type { SsisHostExecutionTransport } from '../ssis-host/execution-client'
import type { SsisHostRequestOptions } from '../ssis-host/supervisor'

/**
 * Unified execution provider abstraction for SSIS Studio (Phase 8A-2).
 * Local Windows (`Varia.SsisHost`), Remote Windows (`VariaRemoteHostService`, Phase 8B),
 * and Local Cross-Platform `.NET` (`Varia.Ssis.Runner`, Phase 8C) all implement this interface
 * behind the shared `ssisHost.*` Protocol v2 telemetry contract.
 */
export interface ISsisExecutionProvider {
  readonly targetId: string
  readonly kind: SsisExecutionTargetKind
  readonly label: string
  readonly shortLabel: string
  readonly description?: string
  readonly supported: boolean
  readonly unavailableReason?: string

  getCapabilities(options?: {
    readonly forceRefresh?: boolean
    readonly targetBand?: SsisHostTargetBand
  }): Promise<SsisExecutionTargetCapabilities>

  probe?(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult>
  createIsolatedExecutionHost?(): SsisHostExecutionTransport | undefined

  stageSnapshot?(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }>

  abortStage?(stageId: string, options?: SsisHostRequestOptions): Promise<unknown>

  runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']>

  resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']>

  stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']>

  controlDataViewer?(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']>

  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']>

  refreshMetadata?(
    params: SsisHostMethods['ssisHost.metadata.refresh']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.metadata.refresh']['result']>

  testConnection?(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']>

  listExtensions?(
    params: SsisHostMethods['ssisHost.extensions.list']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.list']['result']>

  inspectExtension?(
    params: SsisHostMethods['ssisHost.extensions.inspect']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.inspect']['result']>

  applyExtensionProperties?(
    params: SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.applyAndValidate']['result']>

  openWinForms?(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']>

  sendWinFormsInput?(
    params: SsisHostMethods['ssisHost.winforms.input']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.input']['result']>

  winFormsClipboard?(
    params: SsisHostMethods['ssisHost.winforms.clipboard']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.clipboard']['result']>

  resizeWinForms?(
    params: SsisHostMethods['ssisHost.winforms.resize']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.resize']['result']>

  cancel?(generation: number, id: number, reason: CancelReason): void
  restart?(): Promise<void>
  stop?(): Promise<void>
}

export interface SsisExecutionRouterOptions {
  readonly initialSelectedTargetId?: string
  readonly solutionSelections?: () => readonly { readonly solutionId: string; readonly targetId: string | undefined }[]
  readonly onTargetsChanged?: (snapshot: SsisExecutionTargetsSnapshot) => void
}

const autoPriorityOrder: readonly SsisExecutionTargetKind[] = [
  'localWindows',
  'localCrossPlatform',
  'remoteWindows'
]

function normalizeTargetOs(platform: NodeJS.Platform): SsisExecutionTargetOs {
  if (platform === 'win32' || platform === 'darwin') return platform
  return 'linux'
}

/**
 * Capability-only preview descriptor for Local `.NET` Cross-Platform target until `Varia.Ssis.Runner`
 * ships in Phase 8C. Allows Windows, Linux, and macOS users to evaluate cross-platform portability
 * verdicts and preview 1-click Tier A -> Tier B migrations immediately in Phase 8A.
 */
export class LocalCrossPlatformPreviewProvider implements ISsisExecutionProvider {
  readonly targetId = SSIS_TARGET_LOCAL_CP_ID
  readonly kind = 'localCrossPlatform' as const
  readonly label = 'Local .NET (Preview)'
  readonly shortLabel = 'Local .NET'
  readonly description = 'Cross-platform .NET SSIS engine preview — evaluates portability and Tier B readiness (execution runner ships in Phase 8C).'
  readonly supported = false
  readonly unavailableReason = 'Local .NET cross-platform execution engine arrives in Phase 8C. Portability analysis and Tier A -> Tier B migration preview are active now.'

  private readonly os: SsisExecutionTargetOs
  private readonly arch: string

  constructor(options?: { readonly platform?: NodeJS.Platform; readonly arch?: string }) {
    this.os = normalizeTargetOs(options?.platform ?? process.platform)
    this.arch = options?.arch ?? process.arch
  }

  async getCapabilities(): Promise<SsisExecutionTargetCapabilities> {
    return {
      targetId: this.targetId,
      kind: this.kind,
      os: this.os,
      arch: this.arch,
      installedProviders: ['Microsoft.Data.SqlClient', 'FlatFile', 'ODBC'],
      supportsWindowsAuth: this.os === 'win32',
      supportsMsdtc: false,
      supportsUnixOdbc: this.os !== 'win32',
      latencyMs: 0
    }
  }

  async runExecution(): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    return {
      ok: false,
      status: 'unsupported',
      elapsedMs: 0,
      ssisHostPid: 1,
      errorCount: 1,
      warningCount: 0,
      droppedEvents: 0,
      skippedExecutableIds: [],
      message: this.unavailableReason,
      code: 'UNSUPPORTED_PLATFORM'
    }
  }

  async resumeExecution(params: SsisHostMethods['ssisHost.exec.resume']['params']): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    return { runId: params.runId, resumed: false, found: false }
  }

  async stopExecution(params: SsisHostMethods['ssisHost.exec.stop']['params']): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    return { runId: params.runId, stopped: false, found: false }
  }

  async validatePackage(): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    return {
      ok: false,
      status: 'unsupported',
      mode: 'package',
      elapsedMs: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      truncated: false,
      diagnostics: [],
      message: this.unavailableReason,
      code: 'UNSUPPORTED_PLATFORM'
    }
  }
}

/**
 * Registry and capability-aware router managing SSIS execution providers (`Auto`, `Local Windows`,
 * future `Local .NET` / `Remote Windows`). Preserves existing Windows behavior while enabling
 * target-specific portability evaluation and future multi-target execution routing.
 */
export class SsisExecutionRouter {
  private readonly providers = new Map<string, ISsisExecutionProvider>()
  private readonly cachedCapabilities = new Map<string, SsisExecutionTargetCapabilities>()
  private selectedTarget: string
  private readonly solutionSelections?: SsisExecutionRouterOptions['solutionSelections']
  private readonly onTargetsChanged?: (snapshot: SsisExecutionTargetsSnapshot) => void

  constructor(options: SsisExecutionRouterOptions = {}) {
    this.selectedTarget = options.initialSelectedTargetId || SSIS_TARGET_AUTO_ID
    this.solutionSelections = options.solutionSelections
    this.onTargetsChanged = options.onTargetsChanged
  }

  get selectedTargetId(): string {
    return this.selectedTarget
  }

  restoredTargetId(saved: string | undefined): string {
    return saved && this.providers.get(saved)?.supported ? saved : SSIS_TARGET_AUTO_ID
  }

  register(provider: ISsisExecutionProvider): void {
    this.providers.set(provider.targetId, provider)
    this.cachedCapabilities.delete(provider.targetId)
  }

  unregister(targetId: string): boolean {
    const removed = this.providers.delete(targetId)
    this.cachedCapabilities.delete(targetId)
    if (removed && this.selectedTarget === targetId) {
      this.selectedTarget = SSIS_TARGET_AUTO_ID
    }
    return removed
  }

  getProvider(targetId: string): ISsisExecutionProvider | undefined {
    return this.providers.get(targetId)
  }

  listProviders(): readonly ISsisExecutionProvider[] {
    return [...this.providers.values()]
  }

  /**
   * Resolves the concrete execution provider for an explicit `overrideTargetId` or the current
   * `selectedTargetId`. In `'auto'` mode, prefers the highest-priority `supported` provider
   * (`localWindows` -> `localCrossPlatform` -> `remoteWindows`), falling back to the first
   * registered provider so capability evaluation always has a concrete descriptor.
   */
  resolveProvider(overrideTargetId?: string): ISsisExecutionProvider | undefined {
    const requested = overrideTargetId ?? this.selectedTarget
    if (requested !== SSIS_TARGET_AUTO_ID) {
      return this.providers.get(requested)
    }
    const all = [...this.providers.values()]
    for (const kind of autoPriorityOrder) {
      const available = all.find(p => p.kind === kind && p.supported)
      if (available) return available
    }
    // No runtime currently available (e.g. non-Windows before Phase 8B/8C): prefer cross-platform preview for portability checks.
    return all.find(p => p.kind === 'localCrossPlatform') ?? all[0]
  }

  /** Returns the active executable provider only when it is `supported` (available for execution). */
  resolveExecutableProvider(overrideTargetId?: string): ISsisExecutionProvider | undefined {
    const provider = this.resolveProvider(overrideTargetId)
    return provider?.supported ? provider : undefined
  }

  async getProviderCapabilities(
    provider: ISsisExecutionProvider,
    options?: { readonly forceRefresh?: boolean; readonly targetBand?: SsisHostTargetBand }
  ): Promise<SsisExecutionTargetCapabilities> {
    if (!options?.forceRefresh && !options?.targetBand) {
      const hit = this.cachedCapabilities.get(provider.targetId)
      if (hit) return hit
    }
    const caps = await provider.getCapabilities(options)
    this.cachedCapabilities.set(provider.targetId, caps)
    return caps
  }

  async resolveCapabilities(
    overrideTargetId?: string,
    options?: { readonly forceRefresh?: boolean; readonly targetBand?: SsisHostTargetBand }
  ): Promise<{
    readonly provider: ISsisExecutionProvider
    readonly capabilities: SsisExecutionTargetCapabilities
  } | null> {
    const provider = this.resolveProvider(overrideTargetId)
    if (!provider) return null
    const capabilities = await this.getProviderCapabilities(provider, options)
    return { provider, capabilities }
  }

  async listTargets(options?: { readonly forceRefresh?: boolean }): Promise<SsisExecutionTargetsSnapshot> {
    const targets: SsisExecutionTargetDescriptor[] = []
    for (const provider of this.providers.values()) {
      const capabilities = await this.getProviderCapabilities(provider, options)
      targets.push({
        targetId: provider.targetId,
        kind: provider.kind,
        label: provider.label,
        shortLabel: provider.shortLabel,
        ...(provider.description ? { description: provider.description } : {}),
        available: provider.supported,
        ...(!provider.supported && provider.unavailableReason ? { unavailableReason: provider.unavailableReason } : {}),
        capabilities
      })
    }
    // A solution switch can change the selection while a provider is still returning capabilities.
    const resolved = this.resolveProvider()
    const solutionTargets = this.solutionSelections?.().map(({ solutionId, targetId }) => {
      const selectedTargetId = this.restoredTargetId(targetId)
      return { solutionId, selectedTargetId, resolvedTargetId: this.resolveProvider(selectedTargetId)?.targetId ?? null }
    })
    return {
      selectedTargetId: this.selectedTarget,
      resolvedTargetId: resolved?.targetId ?? null,
      ...(solutionTargets ? { solutionTargets } : {}),
      targets: targets.map(target => target.targetId === resolved?.targetId ? { ...target, isDefault: true } : target)
    }
  }

  async selectTarget(targetId: string): Promise<SsisExecutionTargetsSnapshot> {
    if (targetId !== SSIS_TARGET_AUTO_ID && !this.providers.has(targetId)) {
      throw new Error(`Unknown SSIS execution target '${targetId}'.`)
    }
    this.selectedTarget = targetId
    const snapshot = await this.listTargets()
    this.onTargetsChanged?.(snapshot)
    return snapshot
  }

  clearCapabilityCache(targetId?: string): void {
    if (targetId) this.cachedCapabilities.delete(targetId)
    else this.cachedCapabilities.clear()
  }

  /** Emits an updated execution-targets snapshot to subscribers (e.g., after pairing/removing a remote host). */
  async notifyTargetsChanged(): Promise<SsisExecutionTargetsSnapshot> {
    const snapshot = await this.listTargets()
    this.onTargetsChanged?.(snapshot)
    return snapshot
  }
}

/**
 * Creates a transport pinned to a single concrete `ISsisExecutionProvider`
 * instance so target switches never reroute `stageSnapshot`, `validatePackage`, `runExecution`, `resume`, `stop`,
 * `controlDataViewer`, `cancel`, `abortStage`, or fallback `restart` to a different provider.
 */
export function createPinnedExecutionTransport(provider: ISsisExecutionProvider) {
  return {
    createIsolatedExecutionHost: () => provider.createIsolatedExecutionHost?.(),
    get supported(): boolean {
      return provider.supported
    },
    get targetId(): string {
      return provider.targetId
    },
    async probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
      if (!provider.probe) return { supported: false, reason: 'windows-only' }
      return provider.probe(targetBand)
    },
    stageSnapshot(
      bytes: Uint8Array,
      options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
    ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
      if (!provider.stageSnapshot) throw new Error(`${provider.label} does not support chunked staging.`)
      return provider.stageSnapshot(bytes, options)
    },
    async abortStage(stageId: string, options?: SsisHostRequestOptions): Promise<void> {
      if (provider.abortStage) await provider.abortStage(stageId, options)
    },
    validatePackage(params: SsisHostMethods['ssisHost.exec.validate']['params'], options?: SsisHostRequestOptions) {
      return provider.validatePackage(params, options)
    },
    runExecution(params: SsisHostMethods['ssisHost.exec.run']['params'], options?: SsisHostRequestOptions) {
      return provider.runExecution(params, options)
    },
    resumeExecution(params: SsisHostMethods['ssisHost.exec.resume']['params'], options?: SsisHostRequestOptions) {
      return provider.resumeExecution(params, options)
    },
    stopExecution(params: SsisHostMethods['ssisHost.exec.stop']['params'], options?: SsisHostRequestOptions) {
      return provider.stopExecution(params, options)
    },
    controlDataViewer(params: SsisHostMethods['ssisHost.exec.viewerControl']['params'], options?: SsisHostRequestOptions) {
      if (!provider.controlDataViewer) {
        return Promise.resolve({ runId: params.runId, viewerId: params.viewerId, action: params.action, applied: false, found: false, state: 'detached' })
      }
      return provider.controlDataViewer(params, options)
    },
    cancel(generation: number, id: number, reason: CancelReason): void {
      provider.cancel?.(generation, id, reason)
    },
    ...(typeof provider.restart === 'function'
      ? {
          async restart(): Promise<void> {
            await provider.restart!()
          }
        }
      : {}),
    async stop(): Promise<void> {
      await provider.stop?.()
    }
  }
}

const MAX_PINNED_STAGES = 64

/**
 * Dynamic transport adapter over `SsisExecutionRouter` so `SsisHostExecutionClient`, `SsisHostValidateClient`,
 * `SsisHostMetadataClient`, `SsisHostExtensionsClient`, and `SsisConnectionsService` seamlessly dispatch to
 * whichever provider (`localWindows`, `localCrossPlatform`, `remoteWindows`, or `hybridSplit`) is currently selected.
 */
export function createRoutedSsisHostTransport(router: SsisExecutionRouter) {
  const stagedProviders = new Map<string, ISsisExecutionProvider>()

  const active = (): ISsisExecutionProvider => {
    const provider = router.resolveExecutableProvider()
    if (!provider) {
      const selected = router.resolveProvider()
      throw new Error(selected?.unavailableReason ?? 'No SSIS execution provider is available.')
    }
    return provider
  }

  const rememberStage = (stageId: string, provider: ISsisExecutionProvider): void => {
    stagedProviders.set(stageId, provider)
    if (stagedProviders.size > MAX_PINNED_STAGES) {
      const oldest = stagedProviders.keys().next().value
      if (oldest !== undefined) stagedProviders.delete(oldest)
    }
  }

  const getStageProvider = (stageId: string | undefined): ISsisExecutionProvider | undefined => {
    if (!stageId) return undefined
    return stagedProviders.get(stageId)
  }

  const takeStageProvider = (stageId: string | undefined): ISsisExecutionProvider | undefined => {
    if (!stageId) return undefined
    const provider = stagedProviders.get(stageId)
    stagedProviders.delete(stageId)
    return provider
  }

  return {
    get supported(): boolean {
      return Boolean(router.resolveExecutableProvider())
    },
    get activeTargetId(): string | undefined {
      return router.resolveExecutableProvider()?.targetId
    },
    get supportsMetadataRefresh(): boolean {
      return typeof router.resolveExecutableProvider()?.refreshMetadata === 'function'
    },
    get supportsListExtensions(): boolean {
      return typeof router.resolveExecutableProvider()?.listExtensions === 'function'
    },
    resolveExecutionTransport(targetId?: string) {
      const provider = targetId
        ? router.getProvider(targetId)
        : router.resolveExecutableProvider()
      return provider && provider.supported ? createPinnedExecutionTransport(provider) : undefined
    },
    async probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
      const p = router.resolveExecutableProvider()
      if (!p || !p.probe) return { supported: false, reason: 'windows-only' }
      return p.probe(targetBand)
    },
    async stageSnapshot(
      bytes: Uint8Array,
      options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
    ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
      const p = active()
      if (!p.stageSnapshot) throw new Error(`${p.label} does not support chunked staging.`)
      const staged = await p.stageSnapshot(bytes, options)
      rememberStage(staged.stageId, p)
      return staged
    },
    async abortStage(stageId: string, options?: SsisHostRequestOptions): Promise<void> {
      const p = takeStageProvider(stageId) ?? router.resolveExecutableProvider()
      if (p?.abortStage) await p.abortStage(stageId, options)
    },
    async runExecution(params: SsisHostMethods['ssisHost.exec.run']['params'], options?: SsisHostRequestOptions) {
      const p = getStageProvider(params.stageId) ?? active()
      const res = await p.runExecution(params, options)
      if (params.stageId) stagedProviders.delete(params.stageId)
      return res
    },
    resumeExecution(params: SsisHostMethods['ssisHost.exec.resume']['params'], options?: SsisHostRequestOptions) {
      return active().resumeExecution(params, options)
    },
    stopExecution(params: SsisHostMethods['ssisHost.exec.stop']['params'], options?: SsisHostRequestOptions) {
      return active().stopExecution(params, options)
    },
    controlDataViewer(params: SsisHostMethods['ssisHost.exec.viewerControl']['params'], options?: SsisHostRequestOptions) {
      const p = active()
      if (!p.controlDataViewer) {
        return Promise.resolve({ runId: params.runId, viewerId: params.viewerId, action: params.action, applied: false, found: false, state: 'detached' })
      }
      return p.controlDataViewer(params, options)
    },
    async validatePackage(params: SsisHostMethods['ssisHost.exec.validate']['params'], options?: SsisHostRequestOptions) {
      const p = getStageProvider(params.stageId) ?? active()
      const res = await p.validatePackage(params, options)
      if (params.stageId) stagedProviders.delete(params.stageId)
      return res
    },
    testConnection(params: SsisHostMethods['ssisHost.connection.test']['params'], options?: SsisHostRequestOptions) {
      const p = active()
      if (!p.testConnection) throw new Error(`${p.label} does not support remote connection testing.`)
      return p.testConnection(params, options)
    },
    async request<M extends SsisHostMethod>(
      method: M,
      params: SsisHostMethods[M]['params'],
      options?: SsisHostRequestOptions
    ): Promise<SsisHostMethods[M]['result']> {
      if (method === 'ssisHost.stage.abort') {
        const { stageId } = params as SsisHostMethods['ssisHost.stage.abort']['params']
        const p = takeStageProvider(stageId) ?? router.resolveExecutableProvider()
        if (p?.abortStage) {
          const res = await p.abortStage(stageId, options)
          if (res && typeof res === 'object' && 'aborted' in res) {
            return res as SsisHostMethods[M]['result']
          }
          return { stageId, aborted: true } as SsisHostMethods[M]['result']
        }
        return { stageId, aborted: false } as SsisHostMethods[M]['result']
      }
      if (method === 'ssisHost.metadata.refresh') {
        const refreshParams = params as SsisHostMethods['ssisHost.metadata.refresh']['params']
        const p = getStageProvider(refreshParams.stageId) ?? active()
        if (!p.refreshMetadata) throw new Error(`${p.label} does not support metadata refresh.`)
        const res = await p.refreshMetadata(refreshParams, options) as SsisHostMethods[M]['result']
        if (refreshParams.stageId) stagedProviders.delete(refreshParams.stageId)
        return res
      }
      const p = active()
      if (method === 'ssisHost.extensions.list') {
        if (!p.listExtensions) throw new Error(`${p.label} does not support extension discovery.`)
        return p.listExtensions(params as SsisHostMethods['ssisHost.extensions.list']['params'], options) as Promise<SsisHostMethods[M]['result']>
      }
      if (method === 'ssisHost.extensions.inspect') {
        if (!p.inspectExtension) throw new Error(`${p.label} does not support extension reflection.`)
        return p.inspectExtension(params as SsisHostMethods['ssisHost.extensions.inspect']['params'], options) as Promise<SsisHostMethods[M]['result']>
      }
      if (method === 'ssisHost.extensions.applyAndValidate') {
        if (!p.applyExtensionProperties) throw new Error(`${p.label} does not support extension property updates.`)
        return p.applyExtensionProperties(params as SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'], options) as Promise<SsisHostMethods[M]['result']>
      }
      if (method === 'ssisHost.connection.test') {
        if (!p.testConnection) throw new Error(`${p.label} does not support connection testing.`)
        return p.testConnection(params as SsisHostMethods['ssisHost.connection.test']['params'], options) as Promise<SsisHostMethods[M]['result']>
      }
      throw new Error(`Unsupported routed SSIS host method '${method}'.`)
    },
    cancel(generation: number, id: number, reason: CancelReason): void {
      router.resolveExecutableProvider()?.cancel?.(generation, id, reason)
    },
    async restart(): Promise<void> {
      const p = router.resolveExecutableProvider()
      if (!p) return
      if (typeof p.restart === 'function') await p.restart()
      else await p.stop?.()
    },
    async stop(): Promise<void> {
      stagedProviders.clear()
      await Promise.allSettled(router.listProviders().map(p => p.stop?.()))
    }
  }
}
