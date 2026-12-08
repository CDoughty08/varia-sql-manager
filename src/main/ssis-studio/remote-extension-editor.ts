import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { basename } from 'node:path'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import type {
  SsisRemoteExtApplyInput,
  SsisRemoteExtensionApplyResponse,
  SsisRemoteExtensionInspectResponse,
  SsisRemoteExtInspectInput
} from '../../shared/ssis-studio/remote-hosts.ts'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisExecutionRouter } from './execution-router'
import { materializeProjectStream } from './project-stream'
import type { SsisStudioSessionService } from './session'

const gzipAsync = promisify(gzip)

const INLINE_THRESHOLD_BYTES = 1_500_000
const GZIP_APPLY_THRESHOLD_BYTES = 1_500_000

export class SsisRemoteExtensionUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before inspecting or editing custom SSIS extensions.') {
    super(message)
    this.name = 'SsisRemoteExtensionUntrustedError'
  }
}

export interface SsisRemoteExtensionEditorServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend' | 'updatePackageMetadata'>
    & Partial<Pick<SsisStudioSessionService, 'getUnlockedProjectPassword' | 'resolveConnectionProject'>>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly router: SsisExecutionRouter
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2025') return '17.0'
  return '16.0'
}

/**
 * Main-process orchestrator for the Tier 1 Reflected Custom Extension Editor (PR 8B-2).
 * - Enforces exact-root Workspace Trust before touching any local or remote SSIS host.
 * - Routes `ssisHost.extensions.inspect` and `ssisHost.extensions.applyAndValidate` through the active
 *   `ISsisExecutionProvider` (Local Windows or Remote Windows mTLS host).
 * - Persists validated XML updates back via `Varia.Ssis.Core`'s `ssisStudio.applyPackageXml` (gzipped > 1.5 MiB)
 *   and zeroes all sensitive buffers in `finally`.
 */
export class SsisRemoteExtensionEditorService {
  constructor(private readonly deps: SsisRemoteExtensionEditorServiceDeps) {}

  async inspect(input: SsisRemoteExtInspectInput): Promise<SsisRemoteExtensionInspectResponse> {
    const target = this.deps.session.resolvePackageTarget(input.packageId)
    if (!(await this.deps.trust.isTrusted(target.canonicalRoot))) {
      throw new SsisRemoteExtensionUntrustedError()
    }

    const provider = this.deps.router.resolveExecutableProvider(input.targetId)
    if (!provider || !provider.inspectExtension) {
      throw new Error('No Windows or Remote SSIS execution host is available to inspect this extension. Pair a Remote Execution Host in SSIS Studio › Remote Execution Hosts.')
    }

    const targetBand = targetBandFor(target.targetServerVersion)
    const caps = await this.deps.router.getProviderCapabilities(provider)
    const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined

    // For project-deployment packages when `buildValidationProjectStream` + staging are available,
    // send `kind: 'project'` with `packageEntryName` so project-level parameters/connections resolve accurately.
    let kind: 'package' | 'project' = 'package'
    let packageEntryName: string | undefined
    let payloadBytes: Buffer | undefined

    if (target.projectId && this.deps.session.resolveConnectionProject && provider.stageSnapshot) {
      try {
        const proj = this.deps.session.resolveConnectionProject(target.projectId)
        if (!proj.isStandalone) {
          const streamMeta = await this.deps.session.invokeBackend('ssisStudio.diagnostics.buildValidationProjectStream', {
            rootPath: target.canonicalRoot,
            projectPath: proj.canonicalPath,
            packagePath: target.canonicalPath,
            ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
            ...(target.projectKey ? { projectKey: target.projectKey } : {}),
            ...(provider.kind === 'localWindows' ? { allowUserKeyForLocalHost: true } : {})
          })
          payloadBytes = await materializeProjectStream(
            (method, params, reqId) => this.deps.session.invokeBackend(method, params, reqId),
            streamMeta
          )
          kind = 'project'
          packageEntryName = streamMeta.packageEntryName || basename(target.canonicalPath)
        }
      } catch {
        // Fall back to direct package XML inspection below.
      }
    }

    if (!payloadBytes) {
      const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
        ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
        ...(target.projectKey ? { projectKey: target.projectKey } : {}),
        rootPath: target.canonicalRoot,
        packagePath: target.canonicalPath,
        ...(provider.kind === 'localWindows' ? { allowUserKeyForLocalHost: true } : {})
      })
      payloadBytes = Buffer.from(readRes.packageXml, 'utf8')
    }

    let stagedId: string | undefined
    let stagedGen: number | undefined

    try {
      let inspectResult
      if ((kind === 'project' || payloadBytes.byteLength > INLINE_THRESHOLD_BYTES) && provider.stageSnapshot) {
        const staged = await provider.stageSnapshot(payloadBytes, { kind, targetBand })
        stagedId = staged.stageId
        stagedGen = staged.generation
        inspectResult = await provider.inspectExtension({
          trusted: true,
          kind,
          targetKind: input.targetKind,
          targetBand,
          stageId: staged.stageId,
          ...(packageEntryName ? { packageEntryName } : {}),
          ...(packagePassword ? { packagePassword } : {}),
          ...(provider.kind === 'localWindows' ? { allowUserKey: true } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {})
        }, { generation: staged.generation, targetBand })
      } else {
        inspectResult = await provider.inspectExtension({
          trusted: true,
          kind: 'package',
          targetKind: input.targetKind,
          targetBand,
          packageXmlBase64: payloadBytes.toString('base64'),
          ...(packagePassword ? { packagePassword } : {}),
          ...(provider.kind === 'localWindows' ? { allowUserKey: true } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {})
        }, { targetBand })
      }

      return {
        supported: true,
        targetId: provider.targetId,
        targetLabel: provider.label,
        isRemote: provider.kind === 'remoteWindows' || provider.kind === 'hybridSplit',
        remoteWinFormsModes: caps.remoteWinFormsModes ?? [],
        inspect: inspectResult
      }
    } catch (error) {
      if (stagedId && stagedGen !== undefined) {
        await provider.abortStage?.(stagedId, { generation: stagedGen }).catch(() => {})
      }
      throw error
    } finally {
      payloadBytes.fill(0)
    }
  }

  async apply(input: SsisRemoteExtApplyInput): Promise<SsisRemoteExtensionApplyResponse> {
    const target = this.deps.session.resolvePackageTarget(input.packageId)
    if (!(await this.deps.trust.isTrusted(target.canonicalRoot))) {
      throw new SsisRemoteExtensionUntrustedError()
    }

    const provider = this.deps.router.resolveExecutableProvider(input.targetId)
    if (!provider || !provider.applyExtensionProperties) {
      throw new Error('No Windows or Remote SSIS execution host is available to apply extension property updates.')
    }

    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(provider.kind === 'localWindows' ? { allowUserKeyForLocalHost: true } : {})
    })

    const targetBand = targetBandFor(target.targetServerVersion)
    const effectiveCleanGit = input.cleanGitMode ?? readRes.cleanGitMode
    const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined
    const xmlBytes = Buffer.from(readRes.packageXml, 'utf8')
    let stagedId: string | undefined
    let stagedGen: number | undefined

    try {
      let applyResult
      if (xmlBytes.byteLength > INLINE_THRESHOLD_BYTES && provider.stageSnapshot) {
        const staged = await provider.stageSnapshot(xmlBytes, { kind: 'package', targetBand })
        stagedId = staged.stageId
        stagedGen = staged.generation
        applyResult = await provider.applyExtensionProperties({
          trusted: true,
          kind: 'package',
          targetKind: input.targetKind,
          targetBand,
          stageId: staged.stageId,
          ...(packagePassword ? { packagePassword } : {}),
          ...(provider.kind === 'localWindows' ? { allowUserKey: true } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {}),
          updates: input.updates
        }, { generation: staged.generation, targetBand })
      } else {
        applyResult = await provider.applyExtensionProperties({
          trusted: true,
          kind: 'package',
          targetKind: input.targetKind,
          targetBand,
          packageXmlBase64: xmlBytes.toString('base64'),
          ...(packagePassword ? { packagePassword } : {}),
          ...(provider.kind === 'localWindows' ? { allowUserKey: true } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {}),
          updates: input.updates
        }, { targetBand })
      }

      let executableCount: number | undefined
      if (applyResult.ok && applyResult.changed && applyResult.updatedXml) {
        const outBytes = Buffer.from(applyResult.updatedXml, 'utf8')
        let gzBytes: Buffer | undefined
        try {
          const useGzip = outBytes.byteLength > GZIP_APPLY_THRESHOLD_BYTES
          gzBytes = useGzip ? await gzipAsync(outBytes) : undefined
          const persisted = await this.deps.session.invokeBackend('ssisStudio.applyPackageXml', {
            ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
            ...(target.projectKey ? { projectKey: target.projectKey } : {}),
            rootPath: target.canonicalRoot,
            packagePath: target.canonicalPath,
            ...(gzBytes
              ? { packageXmlGzipBase64: gzBytes.toString('base64') }
              : { packageXml: applyResult.updatedXml }),
            cleanGitMode: effectiveCleanGit,
            ...(provider.kind === 'localWindows' ? { allowUserKeyForLocalHost: true } : {})
          })
          executableCount = persisted.executableCount
          this.deps.session.updatePackageMetadata(target.packageId, {
            executableCount: persisted.executableCount
          })
        } finally {
          gzBytes?.fill(0)
          outBytes.fill(0)
        }
      }

      // Never return raw updatedXml back to renderer; renderer reloads the package graph cleanly.
      const { updatedXml: _redactedXml, ...safeApply } = applyResult
      return {
        supported: true,
        targetId: provider.targetId,
        apply: safeApply,
        ...(executableCount !== undefined ? { executableCount } : {})
      }
    } catch (error) {
      if (stagedId && stagedGen !== undefined) {
        await provider.abortStage?.(stagedId, { generation: stagedGen }).catch(() => {})
      }
      throw error
    } finally {
      xmlBytes.fill(0)
    }
  }
}
