import type { CancelReason } from '../../shared/ipc/wire/protocol'
import type { SsisHostMethods, SsisHostProbeResult, SsisHostTargetBand } from '../../shared/ssis-host/methods'
import {
  SSIS_TARGET_AUTO_ID,
  SSIS_TARGET_LOCAL_CP_ID,
  type SsisExecutionTargetCapabilities,
  type SsisExecutionTargetDescriptor,
  type SsisExecutionTargetKind,
  type SsisExecutionTargetOs,
  type SsisExecutionTargetsSnapshot
} from '../../shared/ssis-studio/portability.ts'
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

  cancel?(generation: number, id: number, reason: CancelReason): void
  restart?(): Promise<void>
  stop?(): Promise<void>
}

export interface SsisExecutionRouterOptions {
  readonly initialSelectedTargetId?: string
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
      supports32BitRuntime: false,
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
  private readonly onTargetsChanged?: (snapshot: SsisExecutionTargetsSnapshot) => void

  constructor(options: SsisExecutionRouterOptions = {}) {
    this.selectedTarget = options.initialSelectedTargetId || SSIS_TARGET_AUTO_ID
    this.onTargetsChanged = options.onTargetsChanged
  }

  get selectedTargetId(): string {
    return this.selectedTarget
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
    const resolved = this.resolveProvider()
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
        ...(resolved?.targetId === provider.targetId ? { isDefault: true } : {}),
        capabilities
      })
    }
    return {
      selectedTargetId: this.selectedTarget,
      resolvedTargetId: resolved?.targetId ?? null,
      targets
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
}
