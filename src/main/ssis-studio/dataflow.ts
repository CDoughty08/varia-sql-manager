import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ProviderId } from '../../shared/providers'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisApplySchemaPropagationSchema,
  ssisLoadDataFlowSchema,
  ssisPlanSchemaPropagationSchema,
  ssisRefreshMetadataSchema,
  ssisSaveDataFlowSchema,
  type BackendSsisLoadDataFlowResult,
  type SsisApplySchemaPropagationInput,
  type SsisApplySchemaPropagationResult,
  type SsisDataFlowGraphDto,
  type SsisLoadDataFlowInput,
  type SsisPlanSchemaPropagationInput,
  type SsisPlanSchemaPropagationResult,
  type SsisRefreshMetadataInput,
  type SsisRefreshMetadataResult,
  type SsisSaveDataFlowInput,
  type SsisSaveDataFlowResult
} from '../../shared/ssis-studio/dataflow.ts'
import type { SsisHostMetadataClient } from '../ssis-host/metadata-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisExecutionRouter } from './execution-router'
import type { SsisStudioSessionService } from './session'
import { withPasswordRemovalConfirmation } from './connections'
import { asFailure } from './failure'

export interface SsisStudioDataFlowIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: SsisStudioSessionService
  readonly confirmPasswordRemoval?: (names: string) => Promise<boolean>
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly router?: Pick<SsisExecutionRouter, 'resolveExecutableProvider'>
  readonly hostMetadata?: Pick<SsisHostMetadataClient, 'supported' | 'refreshMetadata'>
    & Partial<Pick<SsisHostMetadataClient, 'supportsMetadataRefresh'>>
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand | undefined {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2022') return '16.0'
  if (version === 'SQLServer2025') return '17.0'
  return undefined
}

function attachTargetIds(
  packageId: string,
  projectId: string | undefined,
  res: BackendSsisLoadDataFlowResult
): SsisDataFlowGraphDto {
  return {
    packageId,
    ...(projectId ? { projectId } : {}),
    packageName: res.packageName,
    taskId: res.taskId,
    taskRefId: res.taskRefId,
    taskName: res.taskName,
    protectionLevel: res.protectionLevel,
    components: res.components,
    paths: res.paths,
    tracesByLineageId: res.tracesByLineageId,
    diagnostics: res.diagnostics,
    hasCycles: res.hasCycles,
    cycleComponentIds: res.cycleComponentIds,
    taskLayout: res.taskLayout,
    layout: res.layout,
    ...(res.fileSha256 ? { fileSha256: res.fileSha256 } : {})
  }
}

/**
 * Loads a Data Flow Task's pipeline components, paths, full Column Lineage traces, diagnostics,
 * and `.varia.json` geometry. NEVER auto-runs metadata refresh (safe in Restricted/Untrusted Mode).
 */
export async function loadSsisDataFlow(
  session: SsisStudioSessionService,
  input: SsisLoadDataFlowInput
): Promise<SsisDataFlowGraphDto> {
  const target = session.resolvePackageTarget(input.packageId)
  const res = await session.invokeBackend('ssisStudio.loadDataFlow', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    taskId: input.taskId
  }, input.requestId)
  return attachTargetIds(target.packageId, target.projectId, res)
}

/**
 * Saves logical Data Flow mutations to canonical `.dtsx` XML (preserving unknown `<component>` properties)
 * and updates `dataFlows[taskRefId]` in `.varia/<Package>.dtsx.varia.json` preserving `controlFlow`,
 * `eventHandlers`, and `scripts`.
 */
export async function saveSsisDataFlow(
  session: SsisStudioSessionService,
  input: SsisSaveDataFlowInput,
  confirmedPasswordRemoval?: string
): Promise<SsisSaveDataFlowResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const res = await session.invokeBackend('ssisStudio.saveDataFlow', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    taskId: input.taskId,
    components: input.components,
    paths: input.paths,
    ...(input.taskLayout ? { taskLayout: input.taskLayout } : {}),
    ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
    ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
    ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {})
  }, input.requestId)
  if (res.layoutSaved) {
    session.updatePackageMetadata(target.packageId, { hasLayoutSidecar: true })
  }
  return {
    saved: res.saved,
    layoutSaved: res.layoutSaved,
    componentCount: res.componentCount,
    dataFlow: attachTargetIds(target.packageId, target.projectId, res.dataFlow)
  }
}

/**
 * Explicitly user-triggered, Workspace-Trust-gated Data Flow Metadata Refresh (PR 3B):
 * 1. Refuses untrusted workspaces in Main BEFORE touching Backend or `Varia.SsisHost`.
 * 2. Enforces SQL-Server-only `connectionId` parity (`Providers.cs` / `methodAllows`).
 * 3. On Windows when local `Varia.SsisHost` is available (and no explicit cross-platform SQL/FlatFile
 *    override is requested), attempts in-memory `Application.LoadFromXml` + `ReinitializeMetaData`
 *    via `SsisHostMetadataClient` (chunked stage RPC if > 2 MiB; zero plaintext temp files), then
 *    applies the refreshed columns cleanly via `Varia.Backend`.
 * 4. If `Varia.SsisHost` is unavailable or reports `SSIS_RUNTIME_MISSING`, falls back seamlessly to
 *    cross-platform `Varia.Backend` (`sp_describe_first_result_set` or Flat File inference).
 */
export async function refreshSsisMetadata(
  deps: Pick<SsisStudioDataFlowIpcDeps, 'session' | 'trust' | 'router' | 'hostMetadata' | 'providerOfConnection' | 'confirmPasswordRemoval'>,
  input: SsisRefreshMetadataInput
): Promise<SsisRefreshMetadataResult> {
  const target = deps.session.resolvePackageTarget(input.packageId)

  // 1. Main-process Workspace Trust Gate (hard block in Restricted Mode).
  const isTrusted = deps.trust ? await deps.trust.isTrusted(target.canonicalRoot) : false
  if (!isTrusted) {
    return {
      ok: false,
      status: 'untrusted',
      engine: 'none',
      elapsedMs: 0,
      componentId: input.componentId ?? '',
      componentName: '',
      updatedColumnCount: 0,
      savedToDisk: false,
      code: 'SSIS_UNTRUSTED_WORKSPACE',
      message: 'Metadata Refresh is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.',
      warnings: []
    }
  }

  // 2. Main-process Providers.cs SQL-Server-only parity check when connectionId is supplied.
  if (input.connectionId) {
    const provider = deps.providerOfConnection?.(input.connectionId)
    if (!methodAllows('ssisStudio.refreshMetadata', provider)) {
      return {
        ok: false,
        status: 'failed',
        engine: 'none',
        elapsedMs: 0,
        componentId: input.componentId ?? '',
        componentName: '',
        updatedColumnCount: 0,
        savedToDisk: false,
        code: 'UNSUPPORTED_PROVIDER',
        message: 'Metadata Refresh via connectionId is only available for SQL Server connections.',
        warnings: []
      }
    }
  }

  let projectPath: string | undefined
  let targetBand: SsisHostTargetBand | undefined
  if (target.projectId) {
    try {
      const proj = deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) projectPath = proj.canonicalPath
      targetBand = targetBandFor(proj.targetServerVersion)
    } catch {
      // Standalone package or unavailable project metadata; continue with package-scoped resolution.
    }
  }

  // 3. Windows Varia.SsisHost in-memory ReinitializeMetaData primary path (when appropriate & available).
  let hostRefreshedColumns: readonly {
    readonly name: string
    readonly lineageId?: string
    readonly dataType?: string
    readonly length?: number
    readonly precision?: number
    readonly scale?: number
    readonly codePage?: number
  }[] | undefined

  const hostCanRefresh = deps.hostMetadata
    ? (deps.hostMetadata.supportsMetadataRefresh ?? deps.hostMetadata.supported) === true
    : false
  const shouldTryHost = hostCanRefresh
    && input.preferHost !== false
    && !input.connectionId
    && !input.flatFilePath
    && !input.sqlCommand
    && !input.tableName

  if (shouldTryHost && deps.hostMetadata) {
    try {
      const packagePassword = target.projectId ? deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined
      const activeProvider = deps.router?.resolveExecutableProvider()
      const isLocalWindows = activeProvider
        ? activeProvider.kind === 'localWindows'
        : (!deps.router && process.platform === 'win32')
      const hostResult = await deps.hostMetadata.refreshMetadata({
        trusted: true,
        canonicalPackagePath: target.canonicalPath,
        taskId: input.taskId,
        ...(input.componentId ? { componentId: input.componentId } : {}),
        ...(packagePassword ? { packagePassword } : {}),
        ...(isLocalWindows ? { allowUserKey: true } : {}),
        ...(targetBand ? { targetBand } : {}),
        ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {})
      })

      if (hostResult.ok && hostResult.columns.length > 0) {
        hostRefreshedColumns = hostResult.columns
      } else if (
        hostResult.code === 'SSIS_UNSUPPORTED_PROTECTION_LEVEL'
        || hostResult.code === 'SSIS_UNTRUSTED_WORKSPACE'
      ) {
        // Fail closed immediately on UserKey / untrusted refusals; never fall back or strip encryption.
        // Note: when Main did not pass a packagePassword to Varia.SsisHost and host reports INVALID_PASSWORD,
        // fall through to Varia.Backend (which holds unlocked project passwords and still fails closed with
        // SSIS_INVALID_PASSWORD if the project is locked!).
        return {
          ok: false,
          status: hostResult.code === 'SSIS_UNTRUSTED_WORKSPACE' ? 'untrusted' : 'failed',
          engine: 'ssishost',
          elapsedMs: hostResult.elapsedMs,
          componentId: hostResult.componentId ?? input.componentId ?? '',
          componentName: hostResult.componentName ?? '',
          updatedColumnCount: 0,
          savedToDisk: false,
          code: hostResult.code,
          message: hostResult.message,
          warnings: []
        }
      }
      // On SSIS_RUNTIME_MISSING / unsupported, fall through cleanly to cross-platform Backend fallback!
    } catch {
      // Host unavailable; fall through cleanly to cross-platform Backend fallback.
    }
  }

  // 4. Cross-platform Varia.Backend refresh (or applying hostRefreshedColumns into canonical pipeline model).
  const backendRes = await withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => deps.session.invokeBackend('ssisStudio.refreshMetadata', {
    ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    taskId: input.taskId,
    trusted: true,
    ...(input.componentId ? { componentId: input.componentId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    ...(input.database ? { database: input.database } : {}),
    ...(input.sqlCommand ? { sqlCommand: input.sqlCommand } : {}),
    ...(input.tableName ? { tableName: input.tableName } : {}),
    ...(input.flatFilePath ? { flatFilePath: input.flatFilePath } : {}),
    ...(input.flatFileDelimiter ? { flatFileDelimiter: input.flatFileDelimiter } : {}),
    ...(input.flatFileHasHeader !== undefined ? { flatFileHasHeader: input.flatFileHasHeader } : {}),
    ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
    ...(input.persistToDisk !== undefined ? { persistToDisk: input.persistToDisk } : {}),
    ...(hostRefreshedColumns ? { hostRefreshedColumns } : {})
  }, input.requestId))

  return {
    ok: backendRes.ok,
    status: backendRes.status,
    engine: backendRes.engine,
    elapsedMs: backendRes.elapsedMs,
    componentId: backendRes.componentId,
    componentName: backendRes.componentName,
    updatedColumnCount: backendRes.updatedColumnCount,
    savedToDisk: backendRes.savedToDisk,
    message: backendRes.message,
    warnings: backendRes.warnings,
    ...(backendRes.dataFlow ? { dataFlow: attachTargetIds(target.packageId, target.projectId, backendRes.dataFlow) } : {}),
    ...(backendRes.code ? { code: backendRes.code } : {})
  }
}

/**
 * Plans downstream schema propagation strictly in memory (zero disk writes; safe in Restricted Mode).
 * Merges unsaved renderer Data Flow components/paths over the package DOM so unsaved edits are preserved.
 */
export async function planSsisSchemaPropagation(
  session: SsisStudioSessionService,
  input: SsisPlanSchemaPropagationInput
): Promise<SsisPlanSchemaPropagationResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const res = await session.invokeBackend('ssisStudio.planSchemaPropagation', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    taskId: input.taskId,
    ...(input.refreshedComponentId ? { refreshedComponentId: input.refreshedComponentId } : {}),
    ...(input.components ? { components: input.components } : {}),
    ...(input.paths ? { paths: input.paths } : {}),
    ...(input.previousOutputColumns ? { previousOutputColumns: input.previousOutputColumns } : {})
  }, input.requestId)
  return {
    plan: res.plan,
    dataFlow: attachTargetIds(target.packageId, target.projectId, res.dataFlow)
  }
}

/**
 * Applies user-selected schema propagation changes strictly in memory (zero disk writes!) and returns the
 * updated `SsisDataFlowGraphDto` so `DataFlowView` pushes a single atomic `DataFlowHistory` snapshot.
 */
export async function applySsisSchemaPropagation(
  session: SsisStudioSessionService,
  input: SsisApplySchemaPropagationInput
): Promise<SsisApplySchemaPropagationResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const res = await session.invokeBackend('ssisStudio.applySchemaPropagation', {
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    rootPath: target.canonicalRoot,
    packagePath: target.canonicalPath,
    taskId: input.taskId,
    selectedChangeIds: input.selectedChangeIds,
    ...(input.refreshedComponentId ? { refreshedComponentId: input.refreshedComponentId } : {}),
    ...(input.components ? { components: input.components } : {}),
    ...(input.paths ? { paths: input.paths } : {}),
    ...(input.previousOutputColumns ? { previousOutputColumns: input.previousOutputColumns } : {})
  }, input.requestId)
  return {
    appliedCount: res.appliedCount,
    skippedCount: res.skippedCount,
    appliedChangeIds: res.appliedChangeIds,
    warnings: res.warnings,
    savedToDisk: res.savedToDisk,
    remainingPlan: res.remainingPlan,
    dataFlow: attachTargetIds(target.packageId, target.projectId, res.dataFlow)
  }
}

/** Registers PR 3B/PR 7A Data Flow, Metadata Refresh & Schema Propagation IPC channels (`varia:ssis-studio-*`) with `trusted()` + strict zod. */
export function registerSsisStudioDataFlowIpc(deps: SsisStudioDataFlowIpcDeps): void {
  const { ipcMain, trusted, session } = deps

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

  register('varia:ssis-studio-load-data-flow', async arg => {
    const input = ssisLoadDataFlowSchema.parse(arg)
    return loadSsisDataFlow(session, input)
  }, 'Could not load SSIS Data Flow pipeline.')

  register('varia:ssis-studio-save-data-flow', async arg => {
    const input = ssisSaveDataFlowSchema.parse(arg)
    return withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, names => saveSsisDataFlow(session, input, names))
  }, 'Could not save SSIS Data Flow pipeline.')

  register('varia:ssis-studio-refresh-metadata', async arg => {
    const input = ssisRefreshMetadataSchema.parse(arg)
    return refreshSsisMetadata(deps, input)
  }, 'Could not refresh Data Flow metadata.')

  register('varia:ssis-studio-plan-schema-propagation', async arg => {
    const input = ssisPlanSchemaPropagationSchema.parse(arg)
    return planSsisSchemaPropagation(session, input)
  }, 'Could not plan downstream schema propagation.')

  register('varia:ssis-studio-apply-schema-propagation', async arg => {
    const input = ssisApplySchemaPropagationSchema.parse(arg)
    return applySsisSchemaPropagation(session, input)
  }, 'Could not apply downstream schema propagation.')
}
