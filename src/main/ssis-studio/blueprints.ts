import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisBlueprintCheckUpdatesSchema,
  ssisBlueprintDeleteSchema,
  ssisBlueprintGetSchema,
  ssisBlueprintInstantiateSchema,
  ssisBlueprintListSchema,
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
import { isPathContained, SsisPathViolationError } from '../ssis-workspace-registry'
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

async function getTargetSolutionSnapshot(session: SsisStudioSessionService, solutionId?: string) {
  if (typeof session.getSolutionSnapshot === 'function') {
    return session.getSolutionSnapshot(solutionId)
  }
  const ws = await session.getWorkspace()
  if (solutionId && ws.solutionId !== solutionId) {
    throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
  }
  return ws.kind === 'none' ? null : ws
}

/**
 * Resolves all distinct canonical roots loaded in the target solution, with the primary
 * solution root (first non-external loaded project, or standalone package root) listed first,
 * followed by any external sibling project roots.
 */
async function resolveWorkspaceBlueprintRoots(session: SsisStudioSessionService, solutionId?: string): Promise<string[]> {
  const ws = await getTargetSolutionSnapshot(session, solutionId)
  if (!ws || ws.kind === 'none') return []

  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (root: string, preferFirst = false): void => {
    const key = process.platform === 'linux' ? root : root.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    if (preferFirst) roots.unshift(root)
    else roots.push(root)
  }

  let hasPreferred = false
  for (const proj of ws.projects) {
    if (proj.state !== 'loaded') continue
    try {
      const ctx = session.resolveConnectionProject(proj.id)
      if (!proj.isExternal && !hasPreferred) {
        hasPreferred = true
        addRoot(ctx.canonicalRoot, true)
      } else {
        addRoot(ctx.canonicalRoot)
      }
    } catch {
      // Skip unavailable projects.
    }
  }

  if (roots.length === 0 && ws.kind === 'standalone' && ws.standalonePackage) {
    try {
      addRoot(session.resolvePackageTarget(ws.standalonePackage.id).canonicalRoot)
    } catch {
      return []
    }
  }
  return roots
}

/**
 * Resolves the canonical solution root for solution-level `blueprints/<Name>/` storage,
 * preferring the first non-external loaded project (or standalone package root).
 */
async function resolveSolutionRoot(session: SsisStudioSessionService, solutionId?: string): Promise<string | null> {
  const roots = await resolveWorkspaceBlueprintRoots(session, solutionId)
  return roots[0] ?? null
}

/**
 * Picks the backend containment `rootPath` for a package-scoped blueprint operation.
 * Uses `solutionRoot` of the package's owning solution when the package resides inside the solution tree,
 * and falls back to `target.canonicalRoot` for external sibling `.dtproj` projects so backend containment
 * validation (`SsisPathGuard.ResolveContainedPath(rootPath, packagePath)`) succeeds cleanly.
 */
async function resolveEffectiveBlueprintRoot(
  session: SsisStudioSessionService,
  target: { readonly solutionId?: string; readonly canonicalRoot: string; readonly canonicalPath: string }
): Promise<string> {
  const solutionRoot = await resolveSolutionRoot(session, target.solutionId)
  if (solutionRoot && isPathContained(solutionRoot, target.canonicalPath, false)) {
    return solutionRoot
  }
  return target.canonicalRoot
}

export async function listSsisBlueprints(session: SsisStudioSessionService, solutionId?: string): Promise<SsisBlueprintListResult> {
  const roots = await resolveWorkspaceBlueprintRoots(session, solutionId)
  if (roots.length === 0) return { blueprints: [] }
  if (roots.length === 1) {
    return session.invokeBackend('ssisStudio.blueprints.list', { rootPath: roots[0] })
  }
  const merged: SsisBlueprintListResult['blueprints'][number][] = []
  const seenNames = new Set<string>()
  let succeeded = 0
  let lastError: unknown
  for (const rootPath of roots) {
    try {
      const res = await session.invokeBackend('ssisStudio.blueprints.list', { rootPath })
      succeeded++
      for (const bp of res.blueprints) {
        const key = bp.name.toLowerCase()
        if (seenNames.has(key)) continue
        seenNames.add(key)
        merged.push(bp)
      }
    } catch (error) {
      lastError = error
    }
  }
  if (succeeded === 0 && lastError !== undefined) {
    throw lastError
  }
  return { blueprints: merged }
}

export async function getSsisBlueprint(session: SsisStudioSessionService, name: string, solutionId?: string): Promise<SsisBlueprintGetResult> {
  const roots = await resolveWorkspaceBlueprintRoots(session, solutionId)
  if (roots.length === 0) throw new Error('Open an SSIS solution or project first.')
  let lastError: unknown
  for (const rootPath of roots) {
    try {
      return await session.invokeBackend('ssisStudio.blueprints.get', { rootPath, name })
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Blueprint '${name}' was not found.`)
}

export async function saveSsisBlueprint(
  session: SsisStudioSessionService,
  input: SsisBlueprintSaveInput
): Promise<SsisBlueprintSaveResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const effectiveRoot = await resolveEffectiveBlueprintRoot(session, target)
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
    rootPath: effectiveRoot,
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
  const effectiveRoot = await resolveEffectiveBlueprintRoot(session, target)
  let targetServerVersion: import('../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion | undefined
  if (target.projectId) {
    try {
      targetServerVersion = session.resolveConnectionProject(target.projectId).targetServerVersion
    } catch {
      // Default to SQLServer2022.
    }
  }

  const result = await session.invokeBackend('ssisStudio.blueprints.instantiate', {
    rootPath: effectiveRoot,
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
  const roots = await resolveWorkspaceBlueprintRoots(session, input.solutionId)
  if (roots.length === 0) throw new Error('Open an SSIS solution or project first.')
  let lastResult: SsisBlueprintDeleteResult | undefined
  for (const rootPath of roots) {
    const res = await session.invokeBackend('ssisStudio.blueprints.delete', { rootPath, name: input.name })
    lastResult = res
    if (res.deleted) return res
  }
  return lastResult ?? { deleted: false }
}

export async function insertSsisSharedScript(
  session: SsisStudioSessionService,
  input: SsisInsertSharedScriptInput
): Promise<SsisInsertSharedScriptResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const effectiveRoot = await resolveEffectiveBlueprintRoot(session, target)
  let targetServerVersion: import('../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion | undefined
  if (target.projectId) {
    try {
      targetServerVersion = session.resolveConnectionProject(target.projectId).targetServerVersion
    } catch {
      // Default to SQLServer2022.
    }
  }

  return session.invokeBackend('ssisStudio.blueprints.insertSharedScript', {
    rootPath: effectiveRoot,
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
  let effectiveSolutionId = input?.solutionId
  if (input?.packageId) {
    const target = session.resolvePackageTarget(input.packageId)
    if (effectiveSolutionId && target.solutionId && target.solutionId !== effectiveSolutionId) {
      throw new SsisPathViolationError('Package handle does not belong to the specified SSIS solution.')
    }
    effectiveSolutionId = target.solutionId ?? effectiveSolutionId
  }
  const ws = await getTargetSolutionSnapshot(session, effectiveSolutionId)
  if (!ws || ws.kind === 'none') return { instances: [] }

  const solutionRoot = await resolveSolutionRoot(session, effectiveSolutionId)
  if (!solutionRoot) return { instances: [] }

  type CheckPackageDescriptor = {
    readonly packageId: string
    readonly packageName: string
    readonly packagePath: string
    readonly projectId?: string
    readonly projectKey?: string
    readonly projectPath?: string
  }
  const packagesByRoot = new Map<string, { readonly rootPath: string; readonly packages: CheckPackageDescriptor[] }>()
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
      const effectiveRoot = isPathContained(solutionRoot, target.canonicalPath, false)
        ? solutionRoot
        : target.canonicalRoot
      const rootKey = process.platform === 'linux' ? effectiveRoot : effectiveRoot.toLowerCase()
      const existing = packagesByRoot.get(rootKey)
      const group = existing?.packages ?? []
      group.push({
        packageId: target.packageId,
        packageName: pkgName,
        packagePath: target.canonicalPath,
        ...(target.projectId ? { projectId: target.projectId } : {}),
        ...(target.projectKey ? { projectKey: target.projectKey } : {}),
        ...(projectPath ? { projectPath } : {})
      })
      if (!existing) {
        packagesByRoot.set(rootKey, { rootPath: effectiveRoot, packages: group })
      }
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

  if (packagesByRoot.size === 0) return { instances: [] }

  const allInstances: SsisBlueprintCheckUpdatesResult['instances'][number][] = []
  for (const { rootPath, packages } of packagesByRoot.values()) {
    const res = await session.invokeBackend('ssisStudio.blueprints.checkUpdates', {
      rootPath,
      packages,
      ...(input?.blueprintName ? { blueprintName: input.blueprintName } : {}),
      ...(solutionSessionId ? { solutionSessionId } : {})
    })
    allInstances.push(...res.instances)
  }
  return { instances: allInstances }
}

export async function previewSsisBlueprintReapply(
  session: SsisStudioSessionService,
  input: SsisBlueprintPreviewReapplyInput
): Promise<SsisBlueprintPreviewReapplyResult> {
  const target = session.resolvePackageTarget(input.packageId)
  const effectiveRoot = await resolveEffectiveBlueprintRoot(session, target)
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
    rootPath: effectiveRoot,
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
  const effectiveRoot = await resolveEffectiveBlueprintRoot(session, target)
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
    rootPath: effectiveRoot,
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

  register('varia:ssis-studio-blueprints-list', arg => {
    const { solutionId } = ssisBlueprintListSchema.parse(arg ?? {})
    return listSsisBlueprints(session, solutionId)
  }, 'Could not list SSIS blueprints.')

  register('varia:ssis-studio-blueprints-get', async arg => {
    const { name, solutionId } = ssisBlueprintGetSchema.parse(arg)
    return getSsisBlueprint(session, name, solutionId)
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
