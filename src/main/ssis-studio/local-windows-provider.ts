import type { CancelReason } from '../../shared/ipc/wire/protocol'
import type {
  SsisHostBandProbe,
  SsisHostMethods,
  SsisHostProbeResult,
  SsisHostState,
  SsisHostSupportedProbe,
  SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import {
  SSIS_TARGET_LOCAL_WINDOWS_ID,
  type SsisExecutionTargetCapabilities,
  type SsisExecutionTargetOs
} from '../../shared/ssis-studio/portability.ts'
import type { SsisHostProbeOptions, SsisHostRequestOptions } from '../ssis-host/supervisor'
import type { ISsisExecutionProvider } from './execution-router'

/**
 * Minimal subset of `SsisHostSupervisor` needed by `LocalWindowsExecutionProvider`.
 * Kept structural so Vitest can inject mock supervisors without Electron or .NET.
 */
export interface LocalWindowsHostLike {
  createIsolatedExecutionHost?(): LocalWindowsHostLike | undefined
  readonly supported: boolean
  readonly state: SsisHostState
  readonly targetBand?: SsisHostTargetBand
  probe(targetBand?: SsisHostTargetBand, options?: SsisHostProbeOptions): Promise<SsisHostProbeResult>
  stageSnapshot(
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
  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']>
  request<M extends 'ssisHost.metadata.refresh' | 'ssisHost.extensions.list' | 'ssisHost.extensions.inspect' | 'ssisHost.extensions.applyAndValidate' | 'ssisHost.winforms.open' | 'ssisHost.winforms.input' | 'ssisHost.winforms.clipboard' | 'ssisHost.winforms.resize'>(
    method: M,
    params: SsisHostMethods[M]['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods[M]['result']>
  cancel(generation: number, id: number, reason: CancelReason): void
  restart?(): Promise<void>
  stop(): Promise<void>
}

export interface LocalWindowsExecutionProviderOptions {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly defaultBand?: SsisHostTargetBand
}

function sqlVersionForBand(band: string | undefined): string | undefined {
  if (band === '17.0') return 'SQL 2025'
  if (band === '16.0') return 'SQL 2022'
  if (band === '15.0') return 'SQL 2019'
  return undefined
}

function highestInstalledBand(bands: readonly SsisHostBandProbe[]): SsisHostBandProbe | undefined {
  const installed = bands.filter(b => b.installed)
  if (installed.length === 0) return undefined
  return installed.find(b => b.band === '17.0')
    ?? installed.find(b => b.band === '16.0')
    ?? installed.find(b => b.band === '15.0')
    ?? installed[0]
}

function normalizeOs(platform: NodeJS.Platform): SsisExecutionTargetOs {
  if (platform === 'win32' || platform === 'darwin') return platform
  return 'linux'
}

/**
 * Wraps the existing Windows `SsisHostSupervisor` (`Varia.SsisHost.exe` / `ManagedDTS`) behind
 * `ISsisExecutionProvider` with zero behavioral regressions.
 *
 * Keeps `Varia.SsisHost.exe` in 0 MB Standby on startup: `getCapabilities()` uses the last cached
 * probe (or live host state when already ready) and only spawns the sidecar when `forceRefresh`
 * or an explicit execution/probe request is invoked.
 */
export class LocalWindowsExecutionProvider implements ISsisExecutionProvider {
  readonly targetId = SSIS_TARGET_LOCAL_WINDOWS_ID
  readonly kind = 'localWindows' as const
  readonly shortLabel = 'Local Windows'
  readonly description = 'Native Microsoft ManagedDTS execution via local Varia.SsisHost.exe with zero provider translation.'

  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly defaultBand?: SsisHostTargetBand
  private lastProbe?: SsisHostSupportedProbe

  constructor(
    private readonly host: LocalWindowsHostLike,
    options: LocalWindowsExecutionProviderOptions = {}
  ) {
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.defaultBand = options.defaultBand
  }

  get supported(): boolean {
    return this.host.supported
  }

  createIsolatedExecutionHost(): LocalWindowsExecutionProvider | undefined {
    const isolated = this.host.createIsolatedExecutionHost?.()
    return isolated && new LocalWindowsExecutionProvider(isolated, {
      platform: this.platform, arch: this.arch, defaultBand: this.defaultBand
    })
  }

  get unavailableReason(): string | undefined {
    return this.host.supported
      ? undefined
      : 'Local Windows ManagedDTS execution requires Windows with SQL Server Integration Services installed.'
  }

  get label(): string {
    if (!this.host.supported) return 'Local Windows (Unavailable)'
    const band = this.activeBand()
    const sqlLabel = sqlVersionForBand(band)
    return sqlLabel ? `Local Windows (${sqlLabel})` : 'Local Windows'
  }

  private activeBand(): string | undefined {
    if (this.lastProbe) {
      return highestInstalledBand(this.lastProbe.bands)?.band ?? this.host.targetBand ?? this.defaultBand
    }
    const st = this.host.state
    if (st.status === 'ready' && st.targetBand) return st.targetBand
    return this.host.targetBand ?? this.defaultBand
  }

  async getCapabilities(options?: {
    readonly forceRefresh?: boolean
    readonly targetBand?: SsisHostTargetBand
  }): Promise<SsisExecutionTargetCapabilities> {
    if (this.host.supported && options?.forceRefresh) {
      const probed = await this.host.probe(options.targetBand)
      if (probed.supported) this.lastProbe = probed
    }

    const st = this.host.state
    const arch = this.lastProbe?.arch ?? (st.status === 'ready' ? st.arch : this.arch)
    const ssisBand = this.activeBand()

    // Omit `installedProviders` until real Windows OLE DB provider probing is implemented so
    // SsisPortabilityAnalyzer.EvaluateForTarget does not falsely block MSOLEDBSQL19 / ACE / Oracle on Windows.
    return {
      targetId: this.targetId,
      kind: this.kind,
      os: normalizeOs(this.platform),
      arch,
      ...(ssisBand ? { ssisBand } : {}),
      supportsWindowsAuth: this.host.supported,
      supportsMsdtc: this.host.supported,
      supportsUnixOdbc: false,
      latencyMs: 0
    }
  }

  async probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
    const result = await this.host.probe(targetBand, { allowInstalledFallback: true })
    if (result.supported) this.lastProbe = result
    return result
  }

  stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
    return this.host.stageSnapshot(bytes, options)
  }

  abortStage(stageId: string, options?: SsisHostRequestOptions): Promise<unknown> {
    return this.host.abortStage ? this.host.abortStage(stageId, options) : Promise.resolve()
  }

  runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    const { workspaceRoot: _workspaceRoot, requireWorkspacePluginPin: _requirePin, hybridMode: _hybridMode, ...hostParams } = params
    return this.host.runExecution(hostParams, options)
  }

  resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    return this.host.resumeExecution(params, options)
  }

  stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    return this.host.stopExecution(params, options)
  }

  controlDataViewer(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']> {
    if (!this.host.controlDataViewer) {
      return Promise.resolve({
        runId: params.runId,
        viewerId: params.viewerId,
        action: params.action,
        applied: false,
        found: false,
        state: 'detached'
      })
    }
    return this.host.controlDataViewer(params, options)
  }

  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    return this.host.validatePackage(params, options)
  }

  refreshMetadata(
    params: SsisHostMethods['ssisHost.metadata.refresh']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.metadata.refresh']['result']> {
    return this.host.request('ssisHost.metadata.refresh', params, options)
  }

  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']> {
    return this.host.testConnection(params, options)
  }

  listExtensions(
    params: SsisHostMethods['ssisHost.extensions.list']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.list']['result']> {
    return this.host.request('ssisHost.extensions.list', params, options)
  }

  inspectExtension(
    params: SsisHostMethods['ssisHost.extensions.inspect']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.inspect']['result']> {
    return this.host.request('ssisHost.extensions.inspect', params, options)
  }

  applyExtensionProperties(
    params: SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.applyAndValidate']['result']> {
    return this.host.request('ssisHost.extensions.applyAndValidate', params, options)
  }

  openWinForms(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']> {
    return this.host.request('ssisHost.winforms.open', params, { targetBand: params.targetBand, ...options })
  }

  sendWinFormsInput(
    params: SsisHostMethods['ssisHost.winforms.input']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.input']['result']> {
    return this.host.request('ssisHost.winforms.input', params, options)
  }

  winFormsClipboard(
    params: SsisHostMethods['ssisHost.winforms.clipboard']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.clipboard']['result']> {
    return this.host.request('ssisHost.winforms.clipboard', params, options)
  }

  resizeWinForms(
    params: SsisHostMethods['ssisHost.winforms.resize']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.resize']['result']> {
    return this.host.request('ssisHost.winforms.resize', params, options)
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    this.host.cancel(generation, id, reason)
  }

  restart(): Promise<void> {
    return this.host.restart ? this.host.restart() : Promise.resolve()
  }

  stop(): Promise<void> {
    return this.host.stop()
  }
}
