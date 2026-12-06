import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisBlueprintCheckUpdatesSchema,
  ssisBlueprintDeleteSchema,
  ssisBlueprintGetSchema,
  ssisBlueprintInstantiateSchema,
  ssisBlueprintPreviewReapplySchema,
  ssisBlueprintReapplySchema,
  ssisBlueprintSaveSchema,
  ssisInsertSharedScriptSchema,
  type SsisBlueprintCheckUpdatesInput,
  type SsisBlueprintCheckUpdatesResult,
  type SsisBlueprintDeleteInput,
  type SsisBlueprintDeleteResult,
  type SsisBlueprintGetResult,
  type SsisBlueprintInstantiateInput,
  type SsisBlueprintInstantiateResult,
  type SsisBlueprintListResult,
  type SsisBlueprintPreviewReapplyInput,
  type SsisBlueprintPreviewReapplyResult,
  type SsisBlueprintReapplyInput,
  type SsisBlueprintReapplyResult,
  type SsisBlueprintSaveInput,
  type SsisBlueprintSaveResult,
  type SsisInsertSharedScriptInput,
  type SsisInsertSharedScriptResult
} from '../../shared/ssis-studio/blueprints.ts'
import type { SsisStudioSessionService } from './session'

export interface SsisStudioBlueprintsIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: SsisStudioSessionService
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/**
 * Resolves the canonical solution root for solution-level `blueprints/<Name>/` storage,
 * preferring the first non-external loaded project (or standalone package root).
 */
async function resolveSolutionRoot(session: SsisStudioSessionService): Promise<string | null> {
  const ws = await session.getWorkspace()
  if (ws.kind === 'none') return null

  let preferredRoot: string | null = null
  let fallbackRoot: string | null = null

  for (const proj of ws.projects) {
    if (proj.state !== 'loaded') continue
    try {
      const ctx = session.resolveConnectionProject(proj.id)
      if (!fallbackRoot) fallbackRoot = ctx.canonicalRoot
      if (!proj.isExternal && !preferredRoot) preferredRoot = ctx.canonicalRoot
    } catch {
      // Skip unavailable projects.
    }
  }

  if (preferredRoot) return preferredRoot
  if (fallbackRoot) return fallbackRoot

  if (ws.kind === 'standalone' && ws.standalonePackage) {
    try {
      return session.resolvePackageTarget(ws.standalonePackage.id).canonicalRoot
    } catch {
      return null
    }
  }
  return null
}

export async function listSsisBlueprints(session: SsisStudioSessionService): Promise<SsisBlueprintListResult> {
  const rootPath = await resolveSolutionRoot(session)
  if (!rootPath) return { blueprints: [] }
  return session.invokeBackend('ssisStudio.blueprints.list', { rootPath })
}

export async function getSsisBlueprint(session: SsisStudioSessionService, name: string): Promise<SsisBlueprintGetResult> {
  const rootPath = await resolveSolutionRoot(session)
  if (!rootPath) throw new Error('Open an SSIS solution or project first.')
  return session.invokeBackend('ssisStudio.blueprints.get', { rootPath, name })
}

export async function saveSsisBlueprint(
  session: SsisStudioSessionService,
  input: SsisBlueprintSaveInput
): Promise<SsisBlueprintSaveResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const solutionRoot = (await resolveSolutionRoot(session)) ?? target.canonicalRoot
  let projectPath: string | undefined
  if (target.projectId) {
    try {
      const projCtx = session.resolveConnectionProject(target.projectId)
      if (!projCtx.isStandalone) projectPath = projCtx.canonicalPath
    } catch {
      // Optional project connections lookup.
    }
  }

  return session.invokeBackend('ssisStudio.blueprints.save', {
    rootPath: solutionRoot,
    packagePath: target.canonicalPath,
    kind: input.kind,
    name: input.name,
    selectedIds: input.selectedIds,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.executables ? { executables: input.executables } : {}),
    ...(input.precedenceConstraints ? { precedenceConstraints: input.precedenceConstraints } : {}),
    ...(input.eventHandlers ? { eventHandlers: input.eventHandlers } : {}),
    ...(input.components ? { components: input.components } : {}),
    ...(input.paths ? { paths: input.paths } : {})
  })
}

export async function instantiateSsisBlueprint(
  session: SsisStudioSessionService,
  input: SsisBlueprintInstantiateInput
): Promise<SsisBlueprintInstantiateResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const solutionRoot = (await resolveSolutionRoot(session)) ?? target.canonicalRoot
  let targetServerVersion: import('../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion | undefined
  if (target.projectId) {
    try {
      targetServerVersion = session.resolveConnectionProject(target.projectId).targetServerVersion
    } catch {
      // Default to SQLServer2022.
    }
  }

  const result = await session.invokeBackend('ssisStudio.blueprints.instantiate', {
    rootPath: solutionRoot,
    packagePath: target.canonicalPath,
    blueprintName: input.blueprintName,
    dropX: input.dropX,
    dropY: input.dropY,
    ...(input.targetContainerId ? { targetContainerId: input.targetContainerId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.namePrefix ? { namePrefix: input.namePrefix } : {}),
    ...(targetServerVersion ? { targetServerVersion } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(input.connectionBindings ? { connectionBindings: input.connectionBindings } : {}),
    ...(input.parameterBindings ? { parameterBindings: input.parameterBindings } : {}),
    ...(input.variableBindings ? { variableBindings: input.variableBindings } : {}),
    ...(input.inputColumnBindings ? { inputColumnBindings: input.inputColumnBindings } : {}),
    ...(input.executables ? { executables: input.executables } : {}),
    ...(input.precedenceConstraints ? { precedenceConstraints: input.precedenceConstraints } : {}),
    ...(input.eventHandlers ? { eventHandlers: input.eventHandlers } : {}),
    ...(input.components ? { components: input.components } : {}),
    ...(input.paths ? { paths: input.paths } : {})
  })

  if (result.dataFlow) {
    return {
      ...result,
      dataFlow: {
        ...result.dataFlow,
        packageId: target.packageId,
        ...(target.projectId ? { projectId: target.projectId } : {})
      }
    }
  }
  return result
}

export async function deleteSsisBlueprint(
  session: SsisStudioSessionService,
  input: SsisBlueprintDeleteInput
): Promise<SsisBlueprintDeleteResult> {
  const rootPath = await resolveSolutionRoot(session)
  if (!rootPath) throw new Error('Open an SSIS solution or project first.')
  return session.invokeBackend('ssisStudio.blueprints.delete', { rootPath, name: input.name })
}

export async function insertSsisSharedScript(
  session: SsisStudioSessionService,
  input: SsisInsertSharedScriptInput
): Promise<SsisInsertSharedScriptResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const solutionRoot = (await resolveSolutionRoot(session)) ?? target.canonicalRoot
  let targetServerVersion: import('../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion | undefined
  if (target.projectId) {
    try {
      targetServerVersion = session.resolveConnectionProject(target.projectId).targetServerVersion
    } catch {
      // Default to SQLServer2022.
    }
  }

  return session.invokeBackend('ssisStudio.blueprints.insertSharedScript', {
    rootPath: solutionRoot,
    packagePath: target.canonicalPath,
    kind: input.kind,
    sharedSourcePath: input.sharedSourcePath,
    mode: input.mode,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.targetPrefix ? { targetPrefix: input.targetPrefix } : {}),
    ...(targetServerVersion ? { targetServerVersion } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {})
  })
}

export async function checkSsisBlueprintUpdates(
  session: SsisStudioSessionService,
  input?: SsisBlueprintCheckUpdatesInput
): Promise<SsisBlueprintCheckUpdatesResult> {
  const ws = await session.getWorkspace()
  if (ws.kind === 'none') return { instances: [] }

  const solutionRoot = await resolveSolutionRoot(session)
  if (!solutionRoot) return { instances: [] }

  const packages: {
    readonly packageId: string
    readonly packageName: string
    readonly packagePath: string
    readonly projectId?: string
    readonly projectKey?: string
    readonly projectPath?: string
  }[] = []
  let solutionSessionId: string | undefined

  const pushPackage = (pkgId: string, pkgName: string) => {
    try {
      const target = session.resolvePackageTarget(pkgId)
      if (!solutionSessionId && target.solutionSessionId) solutionSessionId = target.solutionSessionId
      let projectPath: string | undefined
      if (target.projectId) {
        try {
          const projCtx = session.resolveConnectionProject(target.projectId)
          if (!projCtx.isStandalone) projectPath = projCtx.canonicalPath
        } catch {
          // Optional project connections lookup.
        }
      }
      packages.push({
        packageId: target.packageId,
        packageName: pkgName,
        packagePath: target.canonicalPath,
        ...(target.projectId ? { projectId: target.projectId } : {}),
        ...(target.projectKey ? { projectKey: target.projectKey } : {}),
        ...(projectPath ? { projectPath } : {})
      })
    } catch {
      // Skip locked or unavailable package handles.
    }
  }

  if (input?.packageId) {
    const standalone = ws.standalonePackage?.id === input.packageId ? ws.standalonePackage : undefined
    const projPkg = standalone
      ?? ws.projects.flatMap(p => p.state === 'loaded' ? p.packages : []).find(p => p.id === input.packageId)
    pushPackage(input.packageId, projPkg?.name ?? 'Package.dtsx')
  } else if (ws.kind === 'standalone' && ws.standalonePackage) {
    pushPackage(ws.standalonePackage.id, ws.standalonePackage.name)
  } else {
    for (const proj of ws.projects) {
      if (proj.state !== 'loaded') continue
      for (const pkg of proj.packages) {
        pushPackage(pkg.id, pkg.name)
      }
    }
  }

  if (packages.length === 0) return { instances: [] }

  return session.invokeBackend('ssisStudio.blueprints.checkUpdates', {
    rootPath: solutionRoot,
    packages,
    ...(input?.blueprintName ? { blueprintName: input.blueprintName } : {}),
    ...(solutionSessionId ? { solutionSessionId } : {})
  })
}

export async function previewSsisBlueprintReapply(
  session: SsisStudioSessionService,
  input: SsisBlueprintPreviewReapplyInput
): Promise<SsisBlueprintPreviewReapplyResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const solutionRoot = (await resolveSolutionRoot(session)) ?? target.canonicalRoot
  let projectPath: string | undefined
  let targetServerVersion = target.targetServerVersion
  if (target.projectId) {
    try {
      const projCtx = session.resolveConnectionProject(target.projectId)
      if (!projCtx.isStandalone) projectPath = projCtx.canonicalPath
      targetServerVersion = projCtx.targetServerVersion
    } catch {
      // Optional project metadata lookup.
    }
  }

  return session.invokeBackend('ssisStudio.blueprints.previewReapply', {
    rootPath: solutionRoot,
    packagePath: target.canonicalPath,
    instanceId: input.instanceId,
    ...(projectPath ? { projectPath } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(targetServerVersion ? { targetServerVersion } : {}),
    ...(input.namePrefixOverride !== undefined ? { namePrefixOverride: input.namePrefixOverride } : {}),
    ...(input.connectionBindingOverrides ? { connectionBindingOverrides: input.connectionBindingOverrides } : {}),
    ...(input.parameterBindingOverrides ? { parameterBindingOverrides: input.parameterBindingOverrides } : {}),
    ...(input.variableBindingOverrides ? { variableBindingOverrides: input.variableBindingOverrides } : {}),
    ...(input.inputColumnBindingOverrides ? { inputColumnBindingOverrides: input.inputColumnBindingOverrides } : {})
  })
}

export async function reapplySsisBlueprint(
  session: SsisStudioSessionService,
  input: SsisBlueprintReapplyInput
): Promise<SsisBlueprintReapplyResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const solutionRoot = (await resolveSolutionRoot(session)) ?? target.canonicalRoot
  let projectPath: string | undefined
  let targetServerVersion = target.targetServerVersion
  if (target.projectId) {
    try {
      const projCtx = session.resolveConnectionProject(target.projectId)
      if (!projCtx.isStandalone) projectPath = projCtx.canonicalPath
      targetServerVersion = projCtx.targetServerVersion
    } catch {
      // Optional project metadata lookup.
    }
  }

  const result = await session.invokeBackend('ssisStudio.blueprints.reapply', {
    rootPath: solutionRoot,
    packagePath: target.canonicalPath,
    instanceId: input.instanceId,
    ...(projectPath ? { projectPath } : {}),
    ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
    ...(target.projectKey ? { projectKey: target.projectKey } : {}),
    ...(targetServerVersion ? { targetServerVersion } : {}),
    ...(input.namePrefixOverride !== undefined ? { namePrefixOverride: input.namePrefixOverride } : {}),
    ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {}),
    ...(input.connectionBindingOverrides ? { connectionBindingOverrides: input.connectionBindingOverrides } : {}),
    ...(input.parameterBindingOverrides ? { parameterBindingOverrides: input.parameterBindingOverrides } : {}),
    ...(input.variableBindingOverrides ? { variableBindingOverrides: input.variableBindingOverrides } : {}),
    ...(input.inputColumnBindingOverrides ? { inputColumnBindingOverrides: input.inputColumnBindingOverrides } : {})
  })

  if (result.applied) {
    session.updatePackageMetadata(target.packageId, {
      executableCount: result.executableCount,
      hasLayoutSidecar: true
    })
  }
  return result
}

export function registerSsisStudioBlueprintsIpc(deps: SsisStudioBlueprintsIpcDeps): void {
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

  register('varia:ssis-studio-blueprints-list', () => listSsisBlueprints(session), 'Could not list SSIS blueprints.')

  register('varia:ssis-studio-blueprints-get', async arg => {
    const { name } = ssisBlueprintGetSchema.parse(arg)
    return getSsisBlueprint(session, name)
  }, 'Could not load SSIS blueprint.')

  register('varia:ssis-studio-blueprints-save', async arg => {
    const input = ssisBlueprintSaveSchema.parse(arg)
    return saveSsisBlueprint(session, input)
  }, 'Could not save SSIS blueprint.')

  register('varia:ssis-studio-blueprints-instantiate', async arg => {
    const input = ssisBlueprintInstantiateSchema.parse(arg)
    return instantiateSsisBlueprint(session, input)
  }, 'Could not instantiate SSIS blueprint.')

  register('varia:ssis-studio-blueprints-delete', async arg => {
    const input = ssisBlueprintDeleteSchema.parse(arg)
    return deleteSsisBlueprint(session, input)
  }, 'Could not delete SSIS blueprint.')

  register('varia:ssis-studio-blueprints-insert-shared-script', async arg => {
    const input = ssisInsertSharedScriptSchema.parse(arg)
    return insertSsisSharedScript(session, input)
  }, 'Could not insert shared script from Solution Library.')

  register('varia:ssis-studio-blueprints-check-updates', async arg => {
    const input = ssisBlueprintCheckUpdatesSchema.parse(arg ?? {})
    return checkSsisBlueprintUpdates(session, input)
  }, 'Could not check for SSIS blueprint updates.')

  register('varia:ssis-studio-blueprints-preview-reapply', async arg => {
    const input = ssisBlueprintPreviewReapplySchema.parse(arg)
    return previewSsisBlueprintReapply(session, input)
  }, 'Could not preview SSIS blueprint update.')

  register('varia:ssis-studio-blueprints-reapply', async arg => {
    const input = ssisBlueprintReapplySchema.parse(arg)
    return reapplySsisBlueprint(session, input)
  }, 'Could not re-apply SSIS blueprint.')
}
