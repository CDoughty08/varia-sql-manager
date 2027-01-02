import { dirname, join, relative } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import {
  ssisCancelSchema,
  ssisCloseSolutionSchema,
  ssisCreatePackageSchema,
  ssisCreateProjectSchema,
  ssisDuplicatePackageSchema,
  ssisOpenDialogOptionsSchema,
  ssisOptionalProjectIdSchema,
  ssisOptionalSolutionIdSchema,
  ssisPackageTargetSchema,
  ssisPinRecentSchema,
  ssisProjectIdSchema,
  ssisRecentIdSchema,
  ssisRenamePackageSchema,
  ssisSetSecretSchema,
  ssisUnlockProjectSchema,
  ssisUpdateSolutionMetaSchema,
  ssisVaultEntryIdSchema
} from '../../shared/ssis-studio/schemas.ts'
import {
  ssisEvaluateExpressionSchema,
  ssisGetPackageVariablesSchema,
  ssisGetProjectParamsSchema,
  ssisSavePackageVariablesSchema,
  ssisSaveProjectParamsSchema
} from '../../shared/ssis-studio/expressions.ts'
import {
  ssisGetPackagePropertiesSchema,
  ssisGetProjectPropertiesSchema,
  ssisSavePackagePropertiesSchema,
  ssisSaveProjectPropertiesSchema
} from '../../shared/ssis-studio/properties.ts'
import {
  ssisScriptDetachSchema,
  ssisScriptEnsureExternalizedSchema,
  ssisScriptInspectTargetSchema,
  ssisScriptLinkSharedSchema,
  ssisScriptPromoteToSharedSchema,
  ssisScriptScanContractSchema,
  ssisScriptSyncWrappersSchema,
  ssisScriptUpdateBindingsSchema,
  ssisScriptUpdateConfigSchema
} from '../../shared/ssis-studio/scripts.ts'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../../shared/ssis-studio/contracts.ts'
import { canonicalizeWorkspaceRoot, resolveContainedPath, type ExternalProjectAuthorizationRequest } from '../ssis-workspace-registry'
import type { ScriptBuildRunner } from './script-build-runner'
import type { SsisStudioSessionService, SsisTrustRequest } from './session'
import type { ProviderId } from '../../shared/providers'
import type { SsisHostMetadataClient } from '../ssis-host/metadata-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import { registerSsisConnectionsIpc, type SsisConnectionsService, withPasswordRemovalConfirmation } from './connections'
import { registerSsisStudioGraphIpc } from './graph'
import { registerSsisStudioPackageFilesIpc, type SsisFileChangePrompts } from './package-files'
import { registerSsisStudioWinFormsIpc, type SsisWinFormsService } from './winforms'
import { registerSsisStudioDataFlowIpc } from './dataflow'
import { registerSsisStudioExecutionIpc, type SsisExecutionService } from './execution'
import { registerSsisStudioDeployIpc, type SsisDeployCoordinator } from './deploy-handlers'
import type { SsisScriptEditorHost } from './script-lang-ipc'
import { registerSsisStudioExtensionsIpc, type SsisExtensionsService } from './extensions'
import { registerSsisStudioDiagnosticsIpc, type SsisDiagnosticsService } from './diagnostics'
import { registerSsisStudioSearchIpc } from './search'
import { registerSsisStudioEnvMatrixIpc } from './env-matrix'
import { registerSsisStudioBlueprintsIpc } from './blueprints'
import { registerSsisStudioDiffIpc, type SsisDiffService } from './diff'
import { registerSsisStudioPerfIpc } from './perf'
import { registerSsisStudioPortabilityIpc, type SsisPortabilityService } from './portability'
import { registerSsisStudioPluginsIpc, type SsisPluginsService } from './plugins'
import { registerSsisStudioRemoteHostsIpc, type SsisStudioRemoteHostsIpcDeps } from './remote-hosts-ipc'
import { asFailure } from './failure'

export interface SsisStudioIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly getWindow: () => BrowserWindow | null
  readonly session: SsisStudioSessionService
  /**
   * Asks before a folder leaves Restricted Mode. Main asks, so no click, menu item or renderer call trusts a folder
   * alone; without it no folder can be trusted.
   */
  readonly confirmTrust?: (request: SsisTrustRequest) => Promise<boolean>
  readonly confirmPasswordRemoval?: (names: string) => Promise<boolean>
  readonly connections?: SsisConnectionsService
  readonly winforms?: SsisWinFormsService
  readonly execution?: SsisExecutionService
  readonly extensions?: SsisExtensionsService
  readonly diagnostics?: SsisDiagnosticsService
  readonly diff?: SsisDiffService
  readonly portability?: SsisPortabilityService
  readonly plugins?: SsisPluginsService
  readonly remoteHosts?: Omit<SsisStudioRemoteHostsIpcDeps, 'ipcMain' | 'trusted'>
  readonly scriptEditor?: Pick<SsisScriptEditorHost, 'reset'>
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly buildRunner?: Pick<ScriptBuildRunner, 'runTierABuild'> & Partial<Pick<ScriptBuildRunner, 'runTierBBuild' | 'cancel'>>
  readonly bundledSdkDir?: string
  readonly hostMetadata?: Pick<SsisHostMetadataClient, 'supported' | 'refreshMetadata'> & Partial<Pick<SsisHostMetadataClient, 'supportsMetadataRefresh'>>
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
  readonly fileChangePrompts?: SsisFileChangePrompts
  readonly onWorkspaceChanged?: (snapshot: SsisWorkspaceSnapshot) => void
  readonly onRecentChanged?: (items: readonly SsisRecentView[]) => void
}

/** Prompts the user explicitly before adding an external sibling `.dtproj` outside the solution directory. */
export async function promptExternalProjectAuthorization(
  getWindow: () => BrowserWindow | null,
  request: ExternalProjectAuthorizationRequest
): Promise<boolean> {
  const win = getWindow()
  const options = {
    type: 'warning' as const,
    title: 'Authorize External SSIS Project',
    message: `Allow solution to open external project "${request.projectName}"?`,
    detail: `This solution references "${request.relativePath}", which lives outside the solution folder:\n${request.canonicalPath}\n\nExternal projects always open in Restricted (Untrusted) Mode until you explicitly trust their folder.`,
    buttons: ['Allow in Restricted Mode', 'Skip Project'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }
  const { response } = win && !win.isDestroyed()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 0
}

/**
 * Modular registration seam for all `varia:ssis-studio-*` IPC channels.
 * Every channel verifies `trusted(event)` and validates inputs with strict zod schemas accepting opaque IDs only.
 */
export function registerSsisStudioIpc(deps: SsisStudioIpcDeps): { readonly deployCoordinator: SsisDeployCoordinator } {
  const { ipcMain, trusted, getWindow, session } = deps
  const deployCoordinator = registerSsisStudioDeployIpc(deps)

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

  register('varia:ssis-studio-get-workspace', () => session.getWorkspace(), 'Could not read SSIS workspace state.')

  register('varia:ssis-studio-open-solution-dialog', async arg => {
    const opts = ssisOpenDialogOptionsSchema.parse(arg ?? {})
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Open SSIS Solution or Project',
      properties: ['openFile'],
      filters: [
        { name: 'SSIS Solutions & Projects', extensions: ['sln', 'slnx', 'dtproj'] },
        { name: 'Visual Studio Solutions', extensions: ['sln', 'slnx'] },
        { name: 'SSIS Projects', extensions: ['dtproj'] }
      ]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.openFromDialogPath(picked.filePaths[0], opts.requestId, opts.mode)
  }, 'Could not open SSIS solution or project.')

  register('varia:ssis-studio-open-standalone-dialog', async arg => {
    const opts = ssisOpenDialogOptionsSchema.parse(arg ?? {})
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Open Standalone SSIS Package',
      properties: ['openFile'],
      filters: [{ name: 'SSIS Packages', extensions: ['dtsx'] }]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.openStandaloneFromDialogPath(picked.filePaths[0], opts.requestId, opts.mode)
  }, 'Could not open standalone SSIS package.')

  register('varia:ssis-studio-pick-folder', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Choose Folder for New SSIS Project',
      properties: ['openDirectory', 'createDirectory']
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.registerPickedFolder(picked.filePaths[0])
  }, 'Could not select folder.')

  register('varia:ssis-studio-create-project', async arg => {
    const input = ssisCreateProjectSchema.parse(arg)
    return session.createProject(input)
  }, 'Could not create SSIS project.')

  register('varia:ssis-studio-close-solution', arg => {
    const opts = ssisCloseSolutionSchema.parse(arg ?? {})
    return session.closeSolution(opts)
  }, 'Could not close SSIS solution.')

  register('varia:ssis-studio-load-project', async arg => {
    const { projectId, requestId } = ssisProjectIdSchema.parse(arg)
    return session.loadProject(projectId, requestId)
  }, 'Could not load SSIS project.')

  register('varia:ssis-studio-refresh-project', async arg => {
    const { projectId } = ssisProjectIdSchema.parse(arg)
    return session.refreshProject(projectId)
  }, 'Could not refresh SSIS project.')

  register('varia:ssis-studio-create-package', async arg => {
    const input = ssisCreatePackageSchema.parse(arg)
    return session.createPackage(input)
  }, 'Could not create SSIS package.')

  register('varia:ssis-studio-add-existing-package-dialog', async arg => {
    const { projectId, requestId } = ssisProjectIdSchema.parse(arg)
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Add Existing SSIS Package',
      properties: ['openFile'],
      filters: [{ name: 'SSIS Packages', extensions: ['dtsx'] }]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return session.addExistingPackageFromDialogPath(projectId, picked.filePaths[0], requestId)
  }, 'Could not add existing SSIS package.')

  register('varia:ssis-studio-rename-package', async arg => {
    const input = ssisRenamePackageSchema.parse(arg)
    return session.renamePackage(input)
  }, 'Could not rename SSIS package.')

  register('varia:ssis-studio-duplicate-package', async arg => {
    const input = ssisDuplicatePackageSchema.parse(arg)
    return session.duplicatePackage(input)
  }, 'Could not duplicate SSIS package.')

  register('varia:ssis-studio-delete-package', async arg => {
    const input = ssisPackageTargetSchema.parse(arg)
    deps.execution?.scrubDataViewers({ packageId: input.packageId })
    return session.deletePackage(input)
  }, 'Could not delete SSIS package.')

  register('varia:ssis-studio-set-entry-point-package', async arg => {
    const input = ssisPackageTargetSchema.parse(arg)
    return session.setEntryPointPackage(input)
  }, 'Could not set package as entry point.')

  register('varia:ssis-studio-unload-project', async arg => {
    const { projectId } = ssisProjectIdSchema.parse(arg)
    if (deps.execution) {
      try {
        const ctx = session.resolveConnectionProject(projectId)
        for (const pkg of ctx.packages) {
          deps.execution.scrubDataViewers({ packageId: pkg.id })
        }
      } catch {
        // Project may already be locked or unloaded; proceed with unload.
      }
    }
    return session.unloadProject(projectId)
  }, 'Could not unload SSIS project.')

  register('varia:ssis-studio-unlock-project', async arg => {
    const input = ssisUnlockProjectSchema.parse(arg)
    return session.unlockProject(input)
  }, 'Could not unlock encrypted SSIS project.')

  register('varia:ssis-studio-set-startup-project', async arg => {
    const { projectId } = ssisProjectIdSchema.parse(arg)
    return session.setStartupProject(projectId)
  }, 'Could not set startup SSIS project.')

  register('varia:ssis-studio-trust-workspace', async arg => {
    const { projectId, solutionId } = ssisOptionalProjectIdSchema.parse(arg ?? {})
    const target = await session.trustTarget(projectId, solutionId)
    if (!target.trusted && !await deps.confirmTrust?.(target)) return session.getWorkspace()
    return session.trustWorkspace(target.folder)
  }, 'Could not trust SSIS workspace folder.')

  register('varia:ssis-studio-revoke-trust', async arg => {
    const { projectId, solutionId } = ssisOptionalProjectIdSchema.parse(arg ?? {})
    return session.revokeTrust(projectId, solutionId)
  }, 'Could not revoke SSIS workspace trust.')

  register('varia:ssis-studio-list-vault', () => session.listVault(), 'Could not list saved project passwords.')

  register('varia:ssis-studio-forget-project-password', async arg => {
    const { entryId } = ssisVaultEntryIdSchema.parse(arg)
    return session.forgetProjectPassword(entryId)
  }, 'Could not forget saved project password.')

  register('varia:ssis-studio-clear-vault', () => session.clearVault(), 'Could not clear saved project passwords.')

  register('varia:ssis-studio-list-recent', () => session.listRecent(), 'Could not list recent SSIS workspaces.')

  register('varia:ssis-studio-open-recent', async arg => {
    const { id, mode, requestId } = ssisRecentIdSchema.parse(arg)
    return session.openRecent(id, requestId, mode)
  }, 'Could not open recent SSIS workspace.')

  register('varia:ssis-studio-pin-recent', async arg => {
    const { id, pinned } = ssisPinRecentSchema.parse(arg)
    return session.pinRecent(id, pinned)
  }, 'Could not update recent SSIS workspace pin.')

  register('varia:ssis-studio-remove-recent', async arg => {
    const { id } = ssisRecentIdSchema.parse(arg)
    return session.removeRecent(id)
  }, 'Could not remove recent SSIS workspace.')

  register('varia:ssis-studio-update-solution-meta', async arg => {
    const input = ssisUpdateSolutionMetaSchema.parse(arg)
    return session.updateSolutionMeta(input)
  }, 'Could not update SSIS solution presentation metadata.')

  register('varia:ssis-studio-restart-failed-host', () => session.restartFailedHost(), 'Could not restart the Windows SSIS host.')
  register('varia:ssis-studio-probe-host', () => session.probeHost(), 'Could not probe Windows SSIS host.')

  register('varia:ssis-studio-set-secret', async arg => {
    const input = ssisSetSecretSchema.parse(arg)
    return session.setSecret(input)
  }, 'Could not store SSIS secret.')

  register('varia:ssis-studio-get-project-params', async arg => {
    const { projectId, requestId } = ssisGetProjectParamsSchema.parse(arg)
    return session.getProjectParams(projectId, requestId)
  }, 'Could not load Project.params.')

  register('varia:ssis-studio-save-project-params', async arg => {
    const input = ssisSaveProjectParamsSchema.parse(arg)
    return session.saveProjectParams(input)
  }, 'Could not save Project.params.')

  register('varia:ssis-studio-get-package-variables', async arg => {
    const input = ssisGetPackageVariablesSchema.parse(arg)
    return session.getPackageVariables(input)
  }, 'Could not load package variables.')

  register('varia:ssis-studio-save-package-variables', async arg => {
    const input = ssisSavePackageVariablesSchema.parse(arg)
    return withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, names => session.savePackageVariables(input, names))
  }, 'Could not save package variables.')

  register('varia:ssis-studio-evaluate-expression', async arg => {
    const input = ssisEvaluateExpressionSchema.parse(arg)
    return session.evaluateExpression(input)
  }, 'Could not evaluate SSIS expression.')

  register('varia:ssis-studio-get-project-properties', async arg => {
    const { projectId, requestId } = ssisGetProjectPropertiesSchema.parse(arg)
    return session.getProjectProperties(projectId, requestId)
  }, 'Could not load SSIS project properties.')

  register('varia:ssis-studio-save-project-properties', async arg => {
    const input = ssisSaveProjectPropertiesSchema.parse(arg)
    return withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, names => session.saveProjectProperties(input, names))
  }, 'Could not save SSIS project properties.')

  register('varia:ssis-studio-get-package-properties', async arg => {
    const { packageId, requestId } = ssisGetPackagePropertiesSchema.parse(arg)
    return session.getPackageProperties(packageId, requestId)
  }, 'Could not load SSIS package properties.')

  register('varia:ssis-studio-save-package-properties', async arg => {
    const input = ssisSavePackagePropertiesSchema.parse(arg)
    return withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, names => session.savePackageProperties(input, names))
  }, 'Could not save SSIS package properties.')

  register('varia:ssis-studio-cancel', arg => {
    const { requestIds } = ssisCancelSchema.parse(arg)
    return session.cancel(requestIds)
  }, 'Could not cancel SSIS Studio request.')

  const resolvePackageContainedPath = async (projectId: string, packageId: string): Promise<{ rootPath: string; packagePath: string; targetServerVersion?: import('../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion }> => {
    const ctx = session.resolveConnectionProject(projectId)
    if (ctx.isStandalone) {
      return { rootPath: ctx.canonicalRoot, packagePath: ctx.canonicalPath, targetServerVersion: ctx.targetServerVersion }
    }
    const pkgNode = ctx.packages.find(p => p.id === packageId)
    if (!pkgNode) {
      throw new Error('Selected SSIS package handle was not found in this project.')
    }
    const canonicalRoot = await canonicalizeWorkspaceRoot(ctx.canonicalRoot)
    const projectDir = await canonicalizeWorkspaceRoot(dirname(ctx.canonicalPath))
    const relFromRoot = relative(canonicalRoot, join(projectDir, pkgNode.relativePath)).replace(/\\/g, '/')
    const resolvedPkg = await resolveContainedPath(canonicalRoot, relFromRoot)
    return { rootPath: canonicalRoot, packagePath: resolvedPkg, targetServerVersion: ctx.targetServerVersion }
  }

  register('varia:ssis-studio-scripts-index-shared', async arg => {
    const { solutionId } = ssisOptionalSolutionIdSchema.parse(arg ?? {})
    const ws = typeof session.getSolutionSnapshot === 'function'
      ? await session.getSolutionSnapshot(solutionId)
      : await session.getWorkspace()
    if (!ws || ws.kind === 'none') {
      return { sharedScripts: [], totalUsages: 0, truncated: false }
    }
    if (ws.kind === 'standalone') {
      const rootPath = typeof session.getWorkspaceRoot === 'function'
        ? session.getWorkspaceRoot(solutionId)
        : session.getActiveWorkspaceRoot()
      if (!rootPath) return { sharedScripts: [], totalUsages: 0, truncated: false }
      return session.invokeBackend('ssisStudio.scripts.indexShared', {
        rootPath,
        projects: []
      })
    }
    const loadedProjects = ws.projects.filter(p => p.state === 'loaded')
    if (loadedProjects.length === 0) {
      return { sharedScripts: [], totalUsages: 0, truncated: false }
    }
    // Prefer the first non-external loaded project's canonical solution root so an external
    // project appearing earlier in the solution does not lock out in-solution projects.
    let rootPath: string | null = null
    let fallbackRootPath: string | null = null
    const descriptors: Array<{ projectId: string; projectName: string; projectDirectoryPath: string }> = []
    for (const proj of loadedProjects) {
      try {
        const ctx = session.resolveConnectionProject(proj.id)
        if (!fallbackRootPath) fallbackRootPath = ctx.canonicalRoot
        if (!proj.isExternal && !rootPath) rootPath = ctx.canonicalRoot
        descriptors.push({
          projectId: ctx.projectId,
          projectName: ctx.projectName,
          projectDirectoryPath: dirname(ctx.canonicalPath)
        })
      } catch {
        // Skip unloaded or unavailable projects.
      }
    }
    const effectiveRootPath = rootPath ?? fallbackRootPath
    if (!effectiveRootPath) {
      return { sharedScripts: [], totalUsages: 0, truncated: false }
    }
    return session.invokeBackend('ssisStudio.scripts.indexShared', {
      rootPath: effectiveRootPath,
      projects: descriptors
    })
  }, 'Could not index linked shared scripts.')

  register('varia:ssis-studio-scripts-scan-contract', async arg => {
    const input = ssisScriptScanContractSchema.parse(arg)
    const ctx = session.resolveConnectionProject(input.projectId)
    let packagePath: string | undefined
    if (input.packageId) {
      packagePath = (await resolvePackageContainedPath(input.projectId, input.packageId)).packagePath
    }
    return session.invokeBackend('ssisStudio.scripts.scanContract', {
      rootPath: ctx.canonicalRoot,
      sourcePath: input.sourcePath,
      ...(packagePath ? { packagePath } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {})
    })
  }, 'Could not scan script binding contract.')

  register('varia:ssis-studio-scripts-update-bindings', async arg => {
    const input = ssisScriptUpdateBindingsSchema.parse(arg)
    const { rootPath, packagePath } = await resolvePackageContainedPath(input.projectId, input.packageId)
    return session.invokeBackend('ssisStudio.scripts.updateBindings', {
      rootPath,
      packagePath,
      targetId: input.targetId,
      ...(input.variableBindings ? { variableBindings: input.variableBindings } : {}),
      ...(input.inputColumnBindings ? { inputColumnBindings: input.inputColumnBindings } : {}),
      ...(input.outputColumnBindings ? { outputColumnBindings: input.outputColumnBindings } : {}),
      ...(input.isLinked !== undefined ? { isLinked: input.isLinked } : {}),
      ...(input.sourcePath ? { sourcePath: input.sourcePath } : {})
    })
  }, 'Could not update script contract bindings.')

  register('varia:ssis-studio-scripts-detach', async arg => {
    const input = ssisScriptDetachSchema.parse(arg)
    const { rootPath, packagePath, targetServerVersion } = await resolvePackageContainedPath(input.projectId, input.packageId)
    const detached = await withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => session.invokeBackend('ssisStudio.scripts.detach', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      rootPath,
      packagePath,
      targetId: input.targetId,
      ...(targetServerVersion ? { targetServerVersion } : {}),
      ...(input.writeUpdatedPackage !== undefined ? { writeUpdatedPackage: input.writeUpdatedPackage } : {}),
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {})
    }))
    await session.refreshAfterScriptMutation(input.projectId).catch(() => {})
    return detached
  }, 'Could not detach linked shared script to a local copy.')

  register('varia:ssis-studio-execution-script-sources', async arg => {
    const { packageId } = ssisPackageTargetSchema.pick({ packageId: true }).parse(arg)
    return deployCoordinator.executionScriptSources(packageId)
  }, 'Could not identify the script files used by this package.')

  register('varia:ssis-studio-scripts-inspect-target', async arg => {
    const input = ssisScriptInspectTargetSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    return session.invokeBackend('ssisStudio.scripts.inspectTarget', {
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    })
  }, 'Could not inspect script target metadata.')

  register('varia:ssis-studio-scripts-ensure-externalized', async arg => {
    const input = ssisScriptEnsureExternalizedSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    const result = await withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => session.invokeBackend('ssisStudio.scripts.ensureExternalized', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      ...(resolved.targetServerVersion ? { targetServerVersion: resolved.targetServerVersion } : {}),
      ...(input.tier ? { tier: input.tier } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.initialPackages ? { initialPackages: input.initialPackages } : {}),
      ...(input.initialSharedLibraries ? { initialSharedLibraries: input.initialSharedLibraries } : {}),
      ...(input.stripSourceBinaries !== undefined ? { stripSourceBinaries: input.stripSourceBinaries } : {}),
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    }))
    await session.refreshAfterScriptMutation(resolved.projectId).catch(() => {})
    return result
  }, 'Could not externalize SSIS script.')

  register('varia:ssis-studio-scripts-update-config', async arg => {
    const input = ssisScriptUpdateConfigSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    return withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => session.invokeBackend('ssisStudio.scripts.updateConfig', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      ...(input.language ? { language: input.language } : {}),
      ...(input.entryPoint ? { entryPoint: input.entryPoint } : {}),
      ...(input.readOnlyVariables ? { readOnlyVariables: input.readOnlyVariables } : {}),
      ...(input.readWriteVariables ? { readWriteVariables: input.readWriteVariables } : {}),
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    }))
  }, 'Could not update script configuration.')

  register('varia:ssis-studio-scripts-sync-wrappers', async arg => {
    const input = ssisScriptSyncWrappersSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    return session.invokeBackend('ssisStudio.scripts.syncWrappers', {
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    })
  }, 'Could not synchronize script wrapper files.')

  register('varia:ssis-studio-scripts-link-shared', async arg => {
    const input = ssisScriptLinkSharedSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    const result = await withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => session.invokeBackend('ssisStudio.scripts.linkShared', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      sharedSourcePath: input.sharedSourcePath,
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    }))
    await session.refreshAfterScriptMutation(resolved.projectId).catch(() => {})
    return result
  }, 'Could not link shared script.')

  register('varia:ssis-studio-scripts-promote-to-shared', async arg => {
    const input = ssisScriptPromoteToSharedSchema.parse(arg)
    const resolved = session.resolveScriptPackageTarget(input.packageId, input.projectId)
    const result = await withPasswordRemovalConfirmation(deps.confirmPasswordRemoval, confirmedPasswordRemoval => session.invokeBackend('ssisStudio.scripts.promoteToShared', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      rootPath: resolved.rootPath,
      packagePath: resolved.packagePath,
      targetId: input.targetId,
      sharedName: input.sharedName,
      ...(input.removeLocalFolder !== undefined ? { removeLocalFolder: input.removeLocalFolder } : {}),
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
      ...(resolved.solutionSessionId ? { solutionSessionId: resolved.solutionSessionId } : {}),
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {})
    }))
    await session.refreshAfterScriptMutation(resolved.projectId).catch(() => {})
    return result
  }, 'Could not promote script to shared script.')

  if (deps.connections) {
    registerSsisConnectionsIpc({ register, connections: deps.connections, confirmPasswordRemoval: deps.confirmPasswordRemoval })
  }
  registerSsisStudioGraphIpc(deps)
  registerSsisStudioPackageFilesIpc(deps)
  if (deps.winforms) {
    registerSsisStudioWinFormsIpc({ ipcMain, trusted, winforms: deps.winforms })
  }
  registerSsisStudioDataFlowIpc({
    ...deps,
    ...(deps.remoteHosts?.router ? { router: deps.remoteHosts.router } : {})
  })
  if (deps.execution) {
    registerSsisStudioExecutionIpc({ ipcMain, trusted, execution: deps.execution })
  }
  registerSsisStudioSearchIpc(deps)
  registerSsisStudioEnvMatrixIpc(deps)
  registerSsisStudioBlueprintsIpc(deps)
  registerSsisStudioPerfIpc(deps)
  if (deps.extensions) {
    registerSsisStudioExtensionsIpc({ ipcMain, trusted, extensions: deps.extensions })
  }
  if (deps.diagnostics) {
    registerSsisStudioDiagnosticsIpc({ ipcMain, trusted, diagnostics: deps.diagnostics })
  }
  if (deps.diff) {
    registerSsisStudioDiffIpc({ ipcMain, trusted, diff: deps.diff })
  }
  if (deps.portability) {
    registerSsisStudioPortabilityIpc({ ipcMain, trusted, portability: deps.portability })
  }
  if (deps.plugins) {
    registerSsisStudioPluginsIpc({ ipcMain, trusted, plugins: deps.plugins })
  }
  if (deps.remoteHosts) {
    registerSsisStudioRemoteHostsIpc({ ipcMain, trusted, getWindow, ...deps.remoteHosts })
  }

  return { deployCoordinator }
}
