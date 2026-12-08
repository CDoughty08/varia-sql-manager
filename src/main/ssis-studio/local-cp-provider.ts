import type { CancelReason } from '../../shared/ipc/wire/protocol'
import type {
  SsisHostMethod,
  SsisHostMethods,
  SsisHostProbeResult,
  SsisHostState,
  SsisHostTargetBand,
  SsisVariableOverrideValue
} from '../../shared/ssis-host/methods'
import {
  SSIS_TARGET_LOCAL_CP_ID,
  type SsisExecutionTargetCapabilities,
  type SsisExecutionTargetOs
} from '../../shared/ssis-studio/portability.ts'
import {
  SsisHostSupervisor,
  type SsisHostRequestOptions,
  type SsisHostSupervisorDeps
} from '../ssis-host/supervisor'
import type { SsisRunnerSpawnSpec } from '../ssis-runner/spawn-spec'
import type { ISsisExecutionProvider } from './execution-router'

/** Protocol v2 methods required in `Varia.Ssis.Runner --rpc` HELLO (no Windows-only DPAPI/WinForms/COM methods). */
export const LOCAL_CP_REQUIRED_METHODS: readonly SsisHostMethod[] = [
  'ssisHost.probe',
  'ssisHost.stage.begin',
  'ssisHost.stage.chunk',
  'ssisHost.stage.commit',
  'ssisHost.stage.abort',
  'ssisHost.exec.run',
  'ssisHost.exec.resume',
  'ssisHost.exec.stop',
  'ssisHost.exec.viewerControl',
  'ssisHost.exec.validate',
  'ssisHost.connection.test'
]

export interface LocalCrossPlatformExecutionProviderOptions extends Omit<SsisHostSupervisorDeps, 'crossPlatform' | 'requiredMethods'> {
  readonly arch?: string
  readonly requiredMethods?: readonly SsisHostMethod[]
}

function normalizeOs(platform: NodeJS.Platform): SsisExecutionTargetOs {
  if (platform === 'win32' || platform === 'darwin') return platform
  return 'linux'
}

/**
 * Live cross-platform `.NET` SSIS execution provider backed by `SsisHostSupervisor` spawning
 * `Varia.Ssis.Runner --rpc` over `StdioProtocolTransport` (Windows, macOS, and Linux).
 *
 * Enforces **0 MB Standby**: `getCapabilities()` returns deterministic local `.NET` engine capabilities
 * without spawning `Varia.Ssis.Runner` until the user explicitly runs, validates, probes, or tests a
 * connection on the Local (.NET) target.
 */
export class LocalCrossPlatformExecutionProvider implements ISsisExecutionProvider {
  readonly targetId = SSIS_TARGET_LOCAL_CP_ID
  readonly kind = 'localCrossPlatform' as const
  readonly label = 'Local (.NET Cross-Platform)'
  readonly shortLabel = 'Local (.NET)'
  readonly description = 'Cross-platform .NET SSIS engine (Varia.Ssis.Runner) — runs Control Flow, Columnar Data Flow, Live Data Viewers, and auto-translates SQL Server OLE DB to SqlClient.'

  readonly supervisor: SsisHostSupervisor
  private readonly platform: NodeJS.Platform
  private readonly arch: string

  constructor(
    spec: SsisRunnerSpawnSpec | undefined,
    options: LocalCrossPlatformExecutionProviderOptions = {}
  ) {
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.supervisor = new SsisHostSupervisor(spec, {
      ...options,
      platform: this.platform,
      crossPlatform: true,
      requiredMethods: options.requiredMethods ?? LOCAL_CP_REQUIRED_METHODS
    })
  }

  get supported(): boolean {
    return this.supervisor.supported
  }

  get unavailableReason(): string | undefined {
    return this.supervisor.supported
      ? undefined
      : 'Local .NET SSIS runner (Varia.Ssis.Runner) is not configured for this build.'
  }

  get state(): SsisHostState {
    return this.supervisor.state
  }

  async getCapabilities(options?: {
    readonly forceRefresh?: boolean
    readonly targetBand?: SsisHostTargetBand
  }): Promise<SsisExecutionTargetCapabilities> {
    let arch = this.arch
    if (this.supervisor.supported && options?.forceRefresh) {
      try {
        const probed = await this.supervisor.probe(options.targetBand)
        if (probed.supported) arch = probed.arch
      } catch {
        // Keep static capability descriptor if runner binary is not yet built.
      }
    } else if (this.supervisor.state.status === 'ready') {
      arch = this.supervisor.state.arch
    }

    const os = normalizeOs(this.platform)
    return {
      targetId: this.targetId,
      kind: this.kind,
      os,
      arch,
      supports32BitRuntime: false,
      installedProviders: ['Microsoft.Data.SqlClient', 'FlatFile', 'ODBC'],
      supportsWindowsAuth: os === 'win32',
      supportsMsdtc: false,
      supportsUnixOdbc: os !== 'win32',
      latencyMs: 0
    }
  }

  probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
    return this.supervisor.probe(targetBand)
  }

  stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
    return this.supervisor.stageSnapshot(bytes, options)
  }

  abortStage(stageId: string, options?: SsisHostRequestOptions): Promise<unknown> {
    return this.supervisor.abortStage(stageId, options)
  }

  runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    const { allowUserKey: _allowUserKey, ...cpParams } = params
    return this.supervisor.runExecution(cpParams, options)
  }

  resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    return this.supervisor.resumeExecution(params, options)
  }

  stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    return this.supervisor.stopExecution(params, options)
  }

  controlDataViewer(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']> {
    return this.supervisor.controlDataViewer(params, options)
  }

  /** Delivers a completed remote Windows leaf result back to an active hybrid run inside `Varia.Ssis.Runner`. */
  async completeHybridLeaf(
    params: {
      readonly runId: string
      readonly proxyCallId: string
      readonly ok: boolean
      readonly cancelled?: boolean
      readonly hostOrigin: string
      readonly durationMs?: number
      readonly errorMessage?: string
      readonly errorCode?: number
      readonly rowsProcessed?: number
      readonly variableMutations?: Readonly<Record<string, SsisVariableOverrideValue>>
    },
    options?: { readonly generation?: number }
  ): Promise<{ readonly runId: string; readonly proxyCallId: string; readonly completed: boolean; readonly found: boolean }> {
    const conn = this.supervisor.current
    if (!conn || conn.lost || (options?.generation !== undefined && conn.generation !== options.generation)) {
      return { runId: params.runId, proxyCallId: params.proxyCallId, completed: false, found: false }
    }
    await conn.ready
    if (!conn.isMethodSupported('ssisHost.exec.hybridLeafComplete')) {
      return { runId: params.runId, proxyCallId: params.proxyCallId, completed: false, found: false }
    }
    const sent = conn.sendRunnerCallback('ssisHost.exec.hybridLeafComplete', params, {
      deadlineMs: 10_000,
      backstopMs: 15_000,
      sensitive: true
    })
    const raw = await sent.done as { runId?: string; proxyCallId?: string; completed?: boolean; found?: boolean }
    return {
      runId: raw?.runId ?? params.runId,
      proxyCallId: raw?.proxyCallId ?? params.proxyCallId,
      completed: raw?.completed === true,
      found: raw?.found === true
    }
  }

  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    return this.supervisor.validatePackage(params, options)
  }

  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']> {
    return this.supervisor.request('ssisHost.connection.test', params, options)
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    this.supervisor.cancel(generation, id, reason)
  }

  reset(): Promise<void> {
    return this.supervisor.reset()
  }

  restart(): Promise<void> {
    return this.supervisor.restart()
  }

  stop(): Promise<void> {
    return this.supervisor.stop()
  }
}
