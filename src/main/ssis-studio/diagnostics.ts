import { basename } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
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
import type { SsisDeployCoordinator } from './deploy-handlers'
import { materializeProjectStream } from './project-stream'
import type { SsisStudioSessionService } from './session'
import { asFailure } from './failure'

export class SsisDiagnosticsUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before running live SSIS package validation.') {
    super(message)
    this.name = 'SsisDiagnosticsUntrustedError'
  }
}

export interface SsisDiagnosticsServiceDeps {
  readonly compileScripts?: SsisDeployCoordinator['compileForExecution']
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'resolveConnectionProject' | 'invokeBackend'>
    & Partial<Pick<SsisStudioSessionService, 'getUnlockedProjectPassword'>>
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
    const activeProvider = this.deps.router?.resolveExecutableProvider()
    if (this.deps.router && !activeProvider) {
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

    const isLocalWindows = !activeProvider || activeProvider.kind === 'localWindows'
    const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined
    using batch = await this.deps.compileScripts?.(target, activeProvider?.kind ?? 'localWindows', input.requestId)
    const compiledScripts = batch?.scripts ?? []
    const targetBand = targetBandFor(batch?.targetServerVersion ?? target.targetServerVersion)

    // 5. Project-deployment package: build pure in-memory .ispac stream & stage into Varia.SsisHost.
    if (target.projectId) {
      const proj = this.deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) {
        const streamMeta = await this.deps.session.invokeBackend('ssisStudio.diagnostics.buildValidationProjectStream', {
          compiledScripts,
          useConnectionPasswords: true,
          ...(activeProvider?.kind === 'localCrossPlatform' ? { forLocalDotNet: true } : {}),
          rootPath: target.canonicalRoot,
          projectPath: proj.canonicalPath,
          packagePath: target.canonicalPath,
          ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
          ...(target.projectKey ? { projectKey: target.projectKey } : {}),
          ...(isLocalWindows ? { allowUserKeyForLocalHost: true } : {})
        }, input.requestId)

        let ispacBytes: Buffer | undefined
        try {
          ispacBytes = await materializeProjectStream(
            (method, params, reqId) => this.deps.session.invokeBackend(method, params, reqId),
            streamMeta,
            input.requestId
          )
          const packageName = basename(streamMeta.packageEntryName, '.dtsx') || streamMeta.packageEntryName
          return await client.validateProject({
            trusted: true,
            ...(activeProvider ? { targetId: activeProvider.targetId } : {}),
            packageId: target.packageId,
            packageName,
            packageEntryName: streamMeta.packageEntryName,
            targetBand,
            ispacBytes,
            ...(packagePassword ? { packagePassword } : {}),
            ...(isLocalWindows ? { allowUserKey: true } : {})
          })
        } finally {
          ispacBytes?.fill(0)
        }
      }
    }

    // 6. Standalone .dtsx package: read logical XML in memory & validate.
    const projectKey = target.projectKey ?? this.deps.session.resolveConnectionProject(target.packageId).projectKey
    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      compiledScripts,
      useConnectionPasswords: true,
      ...(activeProvider?.kind === 'localCrossPlatform' ? { forLocalDotNet: true } : {}),
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(projectKey ? { projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(isLocalWindows ? { allowUserKeyForLocalHost: true } : {})
    }, input.requestId)

    return client.validateStandalone({
      trusted: true,
      ...(activeProvider ? { targetId: activeProvider.targetId } : {}),
      packageId: target.packageId,
      packageName: readRes.packageName,
      targetBand,
      packageXml: readRes.packageXml,
      ...(packagePassword ? { packagePassword } : {}),
      ...(isLocalWindows ? { allowUserKey: true } : {})
    })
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
