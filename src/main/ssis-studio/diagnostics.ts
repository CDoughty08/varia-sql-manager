import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisDiagnosticsLimits,
  ssisLintPackageSchema,
  ssisValidatePackageSchema,
  type SsisLintPackageInput,
  type SsisLintPackageResult,
  type SsisValidatePackageInput,
  type SsisValidatePackageResult
} from '../../shared/ssis-studio/diagnostics.ts'
import type { SsisHostValidateClient } from '../ssis-host/validate-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisExecutionRouter } from './execution-router'
import type { SsisStudioSessionService } from './session'

export class SsisDiagnosticsUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before running live SSIS package validation.') {
    super(message)
    this.name = 'SsisDiagnosticsUntrustedError'
  }
}

export interface SsisDiagnosticsServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'resolveConnectionProject' | 'invokeBackend'>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly validateClient?: Pick<SsisHostValidateClient, 'supported' | 'validateStandalone' | 'validateProject'>
  readonly hostSupported?: () => boolean
  readonly router?: Pick<SsisExecutionRouter, 'resolveProvider' | 'resolveExecutableProvider'>
}

export interface SsisStudioDiagnosticsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly diagnostics: SsisDiagnosticsService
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
 * Main-process orchestration service for PR 7G:
 * 1. Offline Best-Practices Linter (`lintPackage`): 100% offline, zero-COM, safe in Restricted (Untrusted) Mode.
 * 2. Explicit On-Demand "Validate Package" (`validatePackage`): Workspace-Trust-gated, builds an in-memory `.ispac`
 *    validation stream (`ProtectionLevelOverride: ServerStorage`, zero writes to `bin/` or source files) for project
 *    packages — using the bounded chunked-read sibling when `> 10 MiB` — or reads logical XML for standalone packages,
 *    then stages strictly in memory into `Varia.SsisHost` (`ssisHost.exec.validate`) and zeroes buffers in `finally`.
 */
export class SsisDiagnosticsService {
  constructor(private readonly deps: SsisDiagnosticsServiceDeps) {}

  async lintPackage(input: SsisLintPackageInput): Promise<SsisLintPackageResult> {
    const target = this.deps.session.resolvePackageTarget(input.packageId)
    let projectPath: string | undefined
    if (target.projectId) {
      const proj = this.deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) {
        projectPath = proj.canonicalPath
      }
    }

    const res = await this.deps.session.invokeBackend('ssisStudio.diagnostics.lintPackage', {
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(projectPath ? { projectPath } : {}),
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {})
    }, input.requestId)

    return {
      packageId: target.packageId,
      packageName: res.packageName,
      protectionLevel: res.protectionLevel,
      diagnostics: res.diagnostics,
      errorCount: res.errorCount,
      warningCount: res.warningCount,
      infoCount: res.infoCount,
      truncated: res.truncated,
      configLoaded: res.configLoaded,
      rulesEvaluated: res.rulesEvaluated,
      ranAt: new Date().toISOString()
    }
  }

  async validatePackage(input: SsisValidatePackageInput): Promise<SsisValidatePackageResult> {
    // 1. Resolve opaque packageId strictly via SsisWorkspaceRegistry (never accepts raw FS paths).
    const target = this.deps.session.resolvePackageTarget(input.packageId)

    // 2. Enforce exact-root Workspace Trust BEFORE touching Varia.SsisHost or reading project/package streams.
    const isTrusted = await this.deps.trust.isTrusted(target.canonicalRoot)
    if (!isTrusted) {
      throw new SsisDiagnosticsUntrustedError()
    }

    // 3. Respect selected execution target in SsisExecutionRouter before building any project stream.
    if (this.deps.router && !this.deps.router.resolveExecutableProvider()) {
      const selected = this.deps.router.resolveProvider()
      return {
        supported: false,
        reason: 'windows-only',
        packageId: target.packageId,
        message: selected?.unavailableReason ?? 'The selected SSIS execution target does not support live package validation.'
      }
    }

    // 4. Fast non-Windows clean diagnostic before building any project stream.
    const client = this.deps.validateClient
    const supported = this.deps.hostSupported ? this.deps.hostSupported() : (client?.supported ?? false)
    if (!supported || !client) {
      return {
        supported: false,
        reason: 'windows-only',
        packageId: target.packageId,
        message: 'Live SSIS package validation requires Windows with a local SQL Server Integration Services runtime. The offline Best-Practices Linter remains available on all platforms.'
      }
    }

    const targetBand = targetBandFor(target.targetServerVersion)

    // 4. Project-deployment package: build pure in-memory .ispac stream (ServerStorage) & stage into Varia.SsisHost.
    if (target.projectId) {
      const proj = this.deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) {
        const streamMeta = await this.deps.session.invokeBackend('ssisStudio.diagnostics.buildValidationProjectStream', {
          rootPath: target.canonicalRoot,
          projectPath: proj.canonicalPath,
          packagePath: target.canonicalPath,
          ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
          ...(target.projectKey ? { projectKey: target.projectKey } : {})
        }, input.requestId)

        let ispacBytes: Buffer | undefined
        try {
          ispacBytes = await this.materializeProjectStream(streamMeta, input.requestId)
          const packageName = basename(streamMeta.packageEntryName, '.dtsx') || streamMeta.packageEntryName
          return await client.validateProject({
            trusted: true,
            packageId: target.packageId,
            packageName,
            packageEntryName: streamMeta.packageEntryName,
            targetBand,
            ispacBytes
          })
        } finally {
          ispacBytes?.fill(0)
        }
      }
    }

    // 5. Standalone .dtsx package: read logical XML in memory (fails closed on UserKey / locked password) & validate.
    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath
    }, input.requestId)

    return client.validateStandalone({
      trusted: true,
      packageId: target.packageId,
      packageName: readRes.packageName,
      targetBand,
      packageXml: readRes.packageXml
    })
  }

  private async materializeProjectStream(
    meta: {
      readonly totalBytes: number
      readonly sha256: string
      readonly chunked: boolean
      readonly ispacBase64?: string | null
      readonly streamId?: string | null
      readonly chunkCount?: number | null
    },
    requestId?: string
  ): Promise<Buffer> {
    if (meta.totalBytes <= 0 || meta.totalBytes > ssisDiagnosticsLimits.maxStreamBytes) {
      throw new Error('In-memory validation project stream exceeds the 64 MiB limit.')
    }

    let assembled: Buffer
    if (!meta.chunked) {
      if (!meta.ispacBase64) throw new Error('Validation project stream response was empty.')
      assembled = Buffer.from(meta.ispacBase64, 'base64')
    } else {
      const streamId = meta.streamId
      const chunkCount = meta.chunkCount ?? 0
      if (!streamId || chunkCount <= 0) {
        throw new Error('Chunked validation project stream metadata was incomplete.')
      }

      const chunks: Buffer[] = []
      let collected = 0
      try {
        for (let i = 0; i < chunkCount; i++) {
          const chunk = await this.deps.session.invokeBackend('ssisStudio.diagnostics.readValidationProjectStreamChunk', {
            streamId,
            chunkIndex: i
          }, requestId)
          const buf = Buffer.from(chunk.dataBase64, 'base64')
          collected += buf.byteLength
          if (collected > ssisDiagnosticsLimits.maxStreamBytes) {
            buf.fill(0)
            throw new Error('Chunked validation project stream exceeded the 64 MiB limit.')
          }
          chunks.push(buf)
        }
        assembled = Buffer.concat(chunks, collected)
      } catch (error) {
        // Best-effort abort so backend immediately zeroes the remaining buffered stream.
        await this.deps.session.invokeBackend('ssisStudio.diagnostics.readValidationProjectStreamChunk', {
          streamId,
          chunkIndex: 0,
          abort: true
        }).catch(() => {})
        throw error
      } finally {
        for (const buf of chunks) buf.fill(0)
      }
    }

    const digest = createHash('sha256').update(assembled).digest('hex')
    if (assembled.byteLength !== meta.totalBytes || digest !== meta.sha256.toLowerCase()) {
      assembled.fill(0)
      throw new Error('In-memory validation project stream integrity verification failed.')
    }
    return assembled
  }
}

/** Registers strict main-only diagnostics IPC channels (`varia:ssis-studio-lint-package`, `varia:ssis-studio-validate-package`). */
export function registerSsisStudioDiagnosticsIpc(deps: SsisStudioDiagnosticsIpcDeps): void {
  const { ipcMain, trusted, diagnostics } = deps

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

  register('varia:ssis-studio-lint-package', async arg => {
    const input = ssisLintPackageSchema.parse(arg)
    return diagnostics.lintPackage(input)
  }, 'Could not lint SSIS package.')

  register('varia:ssis-studio-validate-package', async arg => {
    const input = ssisValidatePackageSchema.parse(arg)
    return diagnostics.validatePackage(input)
  }, 'Could not validate SSIS package.')
}
