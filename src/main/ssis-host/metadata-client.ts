import { readFile, stat } from 'node:fs/promises'
import { ssisHostStageLimits, type SsisHostMethods, type SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisHostSupervisor } from './supervisor'

export interface SsisHostMetadataRefreshClientDeps {
  readonly host: Pick<SsisHostSupervisor, 'supported' | 'stageSnapshot' | 'request'>
    & Partial<Pick<SsisHostSupervisor, 'abortStage'>>
    & { readonly supportsMetadataRefresh?: boolean }
  /** Optional override for inline vs chunked stage threshold (defaults to 2 MiB per docs/ssis-studio-plan.md). */
  readonly inlineThresholdBytes?: number
  /** Optional file reader (injectable for tests). */
  readonly readPackageBytes?: (canonicalPath: string) => Promise<Uint8Array>
  /** Optional file stat probe (injectable for tests). */
  readonly statPackageSize?: (canonicalPath: string) => Promise<number>
}

export interface HostMetadataRefreshInput {
  readonly trusted: boolean
  readonly canonicalPackagePath: string
  readonly taskId: string
  readonly componentId?: string
  readonly packagePassword?: string
  readonly allowUserKey?: boolean
  readonly targetBand?: SsisHostTargetBand
  readonly timeoutSeconds?: number
}

export type HostMetadataRefreshResult = SsisHostMethods['ssisHost.metadata.refresh']['result']

/**
 * Main-process client for Windows `Varia.SsisHost` in-memory `ReinitializeMetaData` (PR 3B).
 * - Enforces Workspace Trust before reading package XML or contacting `Varia.SsisHost`.
 * - Transfers package XML strictly in memory (inline sensitive frame ≤ 2 MiB; bounded chunked
 *   `stageSnapshot` > 2 MiB; zero plaintext temp files!).
 * - Zeroes local sensitive package buffers immediately after transfer.
 */
export class SsisHostMetadataClient {
  private readonly inlineLimit: number
  private readonly customReader?: (path: string) => Promise<Uint8Array>
  private readonly statSize: (path: string) => Promise<number>

  constructor(private readonly deps: SsisHostMetadataRefreshClientDeps) {
    this.inlineLimit = Math.min(
      ssisHostStageLimits.maxChunkBytes,
      Math.max(1, deps.inlineThresholdBytes ?? ssisHostStageLimits.maxChunkBytes)
    )
    this.customReader = deps.readPackageBytes
    this.statSize = deps.statPackageSize ?? (async path => (await stat(path)).size)
  }

  get supportsMetadataRefresh(): boolean {
    return this.deps.host.supported && this.deps.host.supportsMetadataRefresh !== false
  }

  get supported(): boolean {
    return this.supportsMetadataRefresh
  }

  async refreshMetadata(input: HostMetadataRefreshInput): Promise<HostMetadataRefreshResult> {
    if (!input.trusted) {
      return {
        ok: false,
        status: 'failed',
        elapsedMs: 0,
        message: 'Metadata Refresh is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.',
        columns: [],
        code: 'SSIS_UNTRUSTED_WORKSPACE'
      }
    }

    if (!this.supportsMetadataRefresh) {
      return {
        ok: false,
        status: 'unsupported',
        elapsedMs: 0,
        message: 'Windows Varia.SsisHost is unavailable on this platform.',
        columns: [],
        code: 'UNSUPPORTED_PLATFORM'
      }
    }

    // Pre-read file-size guard on default filesystem reader so oversized files never cause an OOM readFile().
    if (!this.customReader || this.deps.statPackageSize) {
      const size = await this.statSize(input.canonicalPackagePath)
      if (size === 0) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          message: 'Package file is empty.',
          columns: [],
          code: 'INVALID_PARAMS'
        }
      }
      if (size > ssisHostStageLimits.maxTotalBytes) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          message: 'Package exceeds the 256 MiB in-memory staging limit.',
          columns: [],
          code: 'TOO_LARGE'
        }
      }
    }

    // Zero owned Buffer directly in finally when reading from disk (no unzeroed duplicate copy left in RAM!).
    let ownedBuf: Uint8Array
    if (this.customReader) {
      const supplied = await this.customReader(input.canonicalPackagePath)
      ownedBuf = new Uint8Array(supplied)
    } else {
      ownedBuf = await readFile(input.canonicalPackagePath)
    }
    try {
      if (ownedBuf.byteLength === 0) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          message: 'Package file is empty.',
          columns: [],
          code: 'INVALID_PARAMS'
        }
      }

      if (ownedBuf.byteLength > ssisHostStageLimits.maxTotalBytes) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          message: 'Package exceeds the 256 MiB in-memory staging limit.',
          columns: [],
          code: 'TOO_LARGE'
        }
      }

      if (ownedBuf.byteLength > this.inlineLimit) {
        const staged = await this.deps.host.stageSnapshot(ownedBuf, {
          kind: 'package',
          ...(input.targetBand ? { targetBand: input.targetBand } : {})
        })
        try {
          return await this.deps.host.request('ssisHost.metadata.refresh', {
            trusted: true,
            taskId: input.taskId,
            ...(input.componentId ? { componentId: input.componentId } : {}),
            stageId: staged.stageId,
            ...(input.packagePassword ? { packagePassword: input.packagePassword } : {}),
            ...(input.allowUserKey ? { allowUserKey: true } : {}),
            ...(input.targetBand ? { targetBand: input.targetBand } : {}),
            ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {})
          }, {
            generation: staged.generation,
            ...(input.targetBand ? { targetBand: input.targetBand } : {})
          })
        } catch (error) {
          if (this.deps.host.abortStage) {
            await this.deps.host.abortStage(staged.stageId, {
              generation: staged.generation
            }).catch(() => {})
          } else {
            await this.deps.host.request('ssisHost.stage.abort', { stageId: staged.stageId }, {
              generation: staged.generation
            }).catch(() => {})
          }
          throw error
        }
      }

      const packageXmlBase64 = Buffer.from(ownedBuf.buffer, ownedBuf.byteOffset, ownedBuf.byteLength).toString('base64')
      return await this.deps.host.request('ssisHost.metadata.refresh', {
        trusted: true,
        taskId: input.taskId,
        ...(input.componentId ? { componentId: input.componentId } : {}),
        packageXmlBase64,
        ...(input.packagePassword ? { packagePassword: input.packagePassword } : {}),
        ...(input.allowUserKey ? { allowUserKey: true } : {}),
        ...(input.targetBand ? { targetBand: input.targetBand } : {}),
        ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {})
      }, {
        ...(input.targetBand ? { targetBand: input.targetBand } : {})
      })
    } finally {
      ownedBuf.fill(0)
    }
  }
}
