import {
  type SsisHostMethods,
  type SsisHostProbeResult,
  type SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import {
  type SsisDiagnosticItem,
  type SsisValidatePackageResult
} from '../../shared/ssis-studio/diagnostics.ts'
import { SsisHostError } from './errors'
import type { SsisHostRequestOptions } from './supervisor'

/**
 * Minimal Varia.SsisHost transport contract needed by SsisHostValidateClient.
 * Satisfied by `SsisHostSupervisor` and by lightweight Node mock sidecars in Vitest.
 */
export interface SsisHostValidateTransport {
  readonly supported: boolean
  /** Bind probe, staging, validation and cleanup to the target chosen before compilation. */
  resolveExecutionTransport?(targetId?: string): SsisHostValidateTransport | undefined
  probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult>
  stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }>
  abortStage?(stageId: string, options?: SsisHostRequestOptions): Promise<unknown>
  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']>
}

export interface HostValidateStandaloneParams {
  readonly trusted: boolean
  readonly targetId?: string
  readonly packageId: string
  readonly packageName: string
  readonly targetBand: SsisHostTargetBand
  readonly packageXml: string
  readonly packagePassword?: string
  readonly allowUserKey?: boolean
}

export interface HostValidateProjectParams {
  readonly trusted: boolean
  readonly targetId?: string
  readonly packageId: string
  readonly packageName: string
  readonly packageEntryName: string
  readonly targetBand: SsisHostTargetBand
  readonly ispacBytes: Uint8Array
  readonly packagePassword?: string
  readonly allowUserKey?: boolean
}

export interface SsisHostValidateClientDeps {
  readonly host?: SsisHostValidateTransport
  /** Standalone XML payloads larger than this UTF-8 byte threshold transfer via chunked `stageSnapshot`. */
  readonly inlineThresholdBytes?: number
}

const DEFAULT_INLINE_THRESHOLD_BYTES = 1_500_000

/**
 * Main-process client supervising explicit on-demand `Executable.Validate(...)` in `Varia.SsisHost` (PR 7G).
 * - Never auto-runs on package open; always Workspace-Trust-gated (`trusted: true`).
 * - Cleanly reports `{ supported: false, reason }` on non-Windows or missing local SSIS runtime.
 * - Supports both project-mode (`kind: 'project'` via staged in-memory `.ispac`) and standalone (`kind: 'package'`)
 *   packages with zero plaintext temp files and immediate buffer zeroing in `finally`.
 */
export class SsisHostValidateClient {
  private readonly inlineThresholdBytes: number

  constructor(private readonly deps: SsisHostValidateClientDeps = {}) {
    this.inlineThresholdBytes = deps.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES
  }

  get supported(): boolean {
    return !!this.deps.host?.supported
  }

  async validateStandalone(params: HostValidateStandaloneParams): Promise<SsisValidatePackageResult> {
    this.requireTrusted(params.trusted)

    const ready = await this.probeReadyBand(params.packageId, params.targetBand, params.targetId)
    if (!ready.ok) return ready.unsupported

    const { host, effectiveBand } = ready
    const xmlBytes = Buffer.from(params.packageXml, 'utf8')
    let stagedId: string | undefined
    let stagedGen: number | undefined
    try {
      let req: SsisHostMethods['ssisHost.exec.validate']['params']
      let pinnedGeneration: number | undefined

      if (xmlBytes.byteLength > this.inlineThresholdBytes) {
        const staged = await host.stageSnapshot(xmlBytes, { kind: 'package', targetBand: effectiveBand })
        stagedId = staged.stageId
        stagedGen = staged.generation
        pinnedGeneration = staged.generation
        req = {
          trusted: true,
          kind: 'package',
          stageId: staged.stageId,
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          targetBand: effectiveBand
        }
      } else {
        req = {
          trusted: true,
          kind: 'package',
          packageXmlBase64: xmlBytes.toString('base64'),
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          targetBand: effectiveBand
        }
      }

      const raw = await host.validatePackage(req, {
        ...(pinnedGeneration !== undefined ? { generation: pinnedGeneration } : {}),
        targetBand: effectiveBand
      })
      return this.mapOutcome(params.packageId, params.packageName, raw)
    } catch (error) {
      if (stagedId && stagedGen !== undefined) {
        await host.abortStage?.(stagedId, { generation: stagedGen }).catch(() => {})
      }
      throw error
    } finally {
      xmlBytes.fill(0)
    }
  }

  async validateProject(params: HostValidateProjectParams): Promise<SsisValidatePackageResult> {
    this.requireTrusted(params.trusted)

    const ready = await this.probeReadyBand(params.packageId, params.targetBand, params.targetId)
    if (!ready.ok) return ready.unsupported

    const { host, effectiveBand } = ready
    let stagedId: string | undefined
    let stagedGen: number | undefined
    try {
      const staged = await host.stageSnapshot(params.ispacBytes, { kind: 'project', targetBand: effectiveBand })
      stagedId = staged.stageId
      stagedGen = staged.generation
      const raw = await host.validatePackage({
        trusted: true,
        kind: 'project',
        stageId: staged.stageId,
        packageEntryName: params.packageEntryName,
        ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
        ...(params.allowUserKey ? { allowUserKey: true } : {}),
        targetBand: effectiveBand
      }, {
        generation: staged.generation,
        targetBand: effectiveBand
      })
      return this.mapOutcome(params.packageId, params.packageName, raw)
    } catch (error) {
      if (stagedId && stagedGen !== undefined) {
        await host.abortStage?.(stagedId, { generation: stagedGen }).catch(() => {})
      }
      throw error
    }
  }

  private requireTrusted(trusted: boolean): void {
    if (!trusted) {
      throw Object.assign(
        new Error('This SSIS workspace is in Restricted Mode. Trust the workspace folder before validating packages via Windows SSIS.'),
        { code: 'SSIS_UNTRUSTED_WORKSPACE' }
      )
    }
  }

  private async probeReadyBand(
    packageId: string,
    targetBand: SsisHostTargetBand,
    targetId?: string
  ): Promise<
    | { readonly ok: true; readonly host: SsisHostValidateTransport; readonly effectiveBand: SsisHostTargetBand }
    | { readonly ok: false; readonly unsupported: Extract<SsisValidatePackageResult, { readonly supported: false }> }
  > {
    const rawHost = this.deps.host
    const host = rawHost?.resolveExecutionTransport ? rawHost.resolveExecutionTransport(targetId) : rawHost
    if (!host || !host.supported) {
      if (targetId) {
        return {
          ok: false,
          unsupported: {
            supported: false, reason: 'host-unavailable', packageId,
            message: 'The selected SSIS validation target is no longer available. Choose a target and try again.'
          }
        }
      }
      return {
        ok: false,
        unsupported: {
          supported: false,
          reason: 'windows-only',
          packageId,
          message: 'Live SSIS package validation requires Windows with a local SQL Server Integration Services runtime. The offline Best-Practices Linter remains available on all platforms.'
        }
      }
    }

    let probeResult: SsisHostProbeResult
    try {
      probeResult = await host.probe(targetBand)
    } catch (error) {
      if (error instanceof SsisHostError && error.code === 'SSIS_HOST_BAND_BUSY') {
        throw error
      }
      const detail = error instanceof Error && error.message ? error.message : 'Varia.SsisHost could not be started.'
      return {
        ok: false,
        unsupported: {
          supported: false,
          reason: 'host-unavailable',
          packageId,
          message: detail
        }
      }
    }

    if (!probeResult.supported) {
      return {
        ok: false,
        unsupported: {
          supported: false,
          reason: 'windows-only',
          packageId,
          message: 'Live SSIS package validation requires Windows.'
        }
      }
    }

    const installedBands = probeResult.bands.filter(b => b.installed)
    if (installedBands.length === 0) {
      return {
        ok: false,
        unsupported: {
          supported: false,
          reason: 'runtime-missing',
          packageId,
          message: 'No local SQL Server Integration Services runtime (15.0 / 16.0 / 17.0) was detected on this machine. Install SSIS to run live COM validation.'
        }
      }
    }

    const effectiveBand: SsisHostTargetBand = installedBands.some(b => b.band === targetBand)
      ? targetBand
      : installedBands[installedBands.length - 1]!.band

    return { ok: true, host, effectiveBand }
  }

  private mapOutcome(
    packageId: string,
    packageName: string,
    raw: SsisHostMethods['ssisHost.exec.validate']['result']
  ): SsisValidatePackageResult {
    const diagnostics: SsisDiagnosticItem[] = raw.diagnostics.map(d => ({
      code: d.code,
      severity: d.severity,
      source: 'validate',
      message: d.message,
      ...(d.nodeId ? { nodeId: d.nodeId } : {}),
      ...(d.refId ? { refId: d.refId } : {}),
      ...(d.objectName ? { objectName: d.objectName } : {}),
      ...(d.surface ? { surface: d.surface } : {}),
      ...(d.parentTaskId ? { parentTaskId: d.parentTaskId } : {}),
      ...(d.subComponent ? { subComponent: d.subComponent } : {}),
      ...(d.errorCode !== undefined ? { errorCode: d.errorCode } : {})
    }))

    return {
      supported: true,
      ok: raw.ok,
      status: raw.status,
      mode: raw.mode,
      packageId,
      packageName,
      elapsedMs: raw.elapsedMs,
      diagnostics,
      errorCount: raw.errorCount,
      warningCount: raw.warningCount,
      infoCount: raw.infoCount,
      truncated: raw.truncated,
      message: raw.message,
      ...(raw.code ? { code: raw.code } : {}),
      ranAt: new Date().toISOString()
    }
  }
}
