import { stat } from 'node:fs/promises'
import type {
  BackendSsisProjectResult,
  SsisConnectionSummary,
  SsisLayoutNode,
  SsisPackageNode,
  SsisProjectSummary,
  SsisRecentView,
  SsisScriptNode
} from '../../../shared/ssis-studio/contracts.ts'
import type { SsisRecentKind } from '../../ssis-recent'
import { displayLocationOf, type RegisteredSsisHandle } from '../../ssis-workspace-registry'
import type {
  ActiveProjectRecord,
  OpenSolutionRecord,
  SsisRequestBackendFn,
  SsisStudioSessionDeps
} from './types'

/**
 * Hydrates SSIS project summaries, performs silent vault auto-unlock, refreshes project children
 * without handle churn, and projects `SsisRecentStore` entries into renderer-safe views.
 */
export class SsisProjectHydrator {
  constructor(
    private readonly deps: SsisStudioSessionDeps,
    private readonly requestBackend: SsisRequestBackendFn
  ) {}

  async applyLoadedProject(
    record: ActiveProjectRecord,
    loaded: BackendSsisProjectResult,
    options: {
      readonly allowVaultAutoUnlock: boolean
      readonly solutionSessionId: string
      readonly requestId?: string
      readonly isStillOpen?: () => boolean
    }
  ): Promise<boolean> {
    if (options.isStillOpen && !options.isStillOpen()) return false
    if (loaded.locked && options.allowVaultAutoUnlock) {
      let savedPassword: string | undefined
      try {
        savedPassword = await this.deps.vault.get({
          canonicalProjectPath: record.handle.canonicalPath,
          projectKey: record.projectKey
        })
      } catch {
        savedPassword = undefined
      }
      if (options.isStillOpen && !options.isStillOpen()) return false
      if (savedPassword) {
        try {
          return await this.unlockSingleProject(record, savedPassword, true, options.solutionSessionId, options.requestId, options.isStillOpen)
        } catch {
          // Wrong or outdated saved password: fall back cleanly to non-blocking Locked inline state.
        }
      }
    }

    const trusted = await this.deps.trust.isTrusted(record.handle.canonicalRoot)
    if (options.isStillOpen && !options.isStillOpen()) return false
    const summary = await this.projectResultToSummary(record, loaded, {
      trusted,
      vaultUnlocked: false
    })
    if (options.isStillOpen && !options.isStillOpen()) {
      this.rollbackSummaryHandles(summary)
      return false
    }
    record.name = loaded.name
    record.summary = summary
    return true
  }

  async unlockSingleProject(
    record: ActiveProjectRecord,
    password: string,
    fromVault: boolean,
    solutionSessionId: string,
    requestId?: string,
    isStillOpen?: () => boolean
  ): Promise<boolean> {
    const unlocked = await this.requestBackend('ssisStudio.unlockProject', {
      solutionSessionId,
      rootPath: record.handle.canonicalRoot,
      projectPath: record.handle.canonicalPath,
      projectKey: record.projectKey,
      password
    }, requestId)
    if (isStillOpen && !isStillOpen()) return false
    this.deps.vault.rememberSessionPassword(record.handle.id, password)
    const trusted = await this.deps.trust.isTrusted(record.handle.canonicalRoot)
    if (isStillOpen && !isStillOpen()) {
      this.deps.vault.scrubProjectSession(record.handle.id)
      return false
    }
    let summary: SsisProjectSummary
    try {
      summary = await this.projectResultToSummary(record, unlocked, {
        trusted,
        vaultUnlocked: fromVault || record.summary.vaultUnlocked
      })
    } catch (error) {
      if (isStillOpen && !isStillOpen()) {
        this.deps.vault.scrubProjectSession(record.handle.id)
        return false
      }
      throw error
    }
    if (isStillOpen && !isStillOpen()) {
      this.deps.vault.scrubProjectSession(record.handle.id)
      this.rollbackSummaryHandles(summary)
      return false
    }
    record.name = unlocked.name
    record.summary = summary
    return true
  }

  private async registerExternalScriptHandle(
    projectHandle: RegisteredSsisHandle,
    relativePath: string
  ): Promise<RegisteredSsisHandle | null> {
    const projHandle = await this.deps.registry.registerContainedFile(projectHandle.id, relativePath).catch(() => null)
    if (projectHandle.parentSolutionId && !projectHandle.isExternal) {
      const existsInProject = projHandle ? Boolean(await stat(projHandle.canonicalPath).catch(() => null)) : false
      if (!existsInProject) {
        const slnHandle = await this.deps.registry.registerContainedFile(projectHandle.parentSolutionId, relativePath).catch(() => null)
        if (slnHandle) {
          const existsInSolution = Boolean(await stat(slnHandle.canonicalPath).catch(() => null))
          if (!projHandle || existsInSolution) {
            if (projHandle) this.deps.registry.deleteHandles([projHandle.id])
            return slnHandle
          }
          this.deps.registry.deleteHandles([slnHandle.id])
        }
      }
    }
    return projHandle
  }

  private rollbackSummaryHandles(summary: SsisProjectSummary): void {
    const ids = new Set<string>()
    this.recordProjectSummaryHandles(summary, ids)
    if (ids.size > 0) this.deps.registry.deleteHandles(ids)
  }

  async projectResultToSummary(
    record: ActiveProjectRecord,
    loaded: BackendSsisProjectResult,
    flags: { readonly trusted: boolean; readonly vaultUnlocked: boolean }
  ): Promise<SsisProjectSummary> {
    const allRelativePaths: string[] = [
      ...loaded.packages.map(pkg => pkg.relativePath),
      ...loaded.connectionManagers.map(conn => conn.relativePath),
      ...loaded.externalScripts.map(script => script.relativePath),
      ...loaded.variaLayouts.map(layout => layout.relativePath)
    ]

    let allHandles: (RegisteredSsisHandle | null)[]
    if (typeof this.deps.registry.registerContainedFiles === 'function') {
      allHandles = await this.deps.registry.registerContainedFiles(record.handle.id, allRelativePaths)
    } else {
      allHandles = []
      for (const relPath of allRelativePaths) {
        allHandles.push(await this.deps.registry.registerContainedFile(record.handle.id, relPath).catch(() => null))
      }
    }

    let cursor = 0
    const packages: SsisPackageNode[] = []
    for (const pkg of loaded.packages) {
      const fileHandle = allHandles[cursor++] ?? null
      if (!fileHandle) continue
      packages.push({
        id: fileHandle.id,
        name: pkg.name,
        relativePath: pkg.relativePath,
        entryPoint: pkg.entryPoint,
        ...(pkg.dtsId ? { dtsId: pkg.dtsId } : {}),
        protectionLevel: pkg.protectionLevel,
        executableCount: pkg.executableCount,
        hasLayoutSidecar: pkg.hasLayoutSidecar
      })
    }

    const connectionManagers: SsisConnectionSummary[] = []
    for (const conn of loaded.connectionManagers) {
      const fileHandle = allHandles[cursor++] ?? null
      if (!fileHandle) continue
      connectionManagers.push({
        id: fileHandle.id,
        name: conn.name,
        relativePath: conn.relativePath,
        creationName: conn.creationName,
        hasSensitive: conn.hasSensitive
      })
    }

    const externalScripts: SsisScriptNode[] = []
    for (const script of loaded.externalScripts) {
      let fileHandle = allHandles[cursor++] ?? null
      if (record.handle.parentSolutionId && !record.handle.isExternal) {
        const existsInProject = fileHandle ? Boolean(await stat(fileHandle.canonicalPath).catch(() => null)) : false
        if (!existsInProject) {
          const solutionHandle = await this.deps.registry.registerContainedFile(record.handle.parentSolutionId, script.relativePath).catch(() => null)
          if (solutionHandle) {
            const existsInSolution = Boolean(await stat(solutionHandle.canonicalPath).catch(() => null))
            if (!fileHandle || existsInSolution) {
              if (fileHandle) this.deps.registry.deleteHandles([fileHandle.id])
              fileHandle = solutionHandle
            } else {
              this.deps.registry.deleteHandles([solutionHandle.id])
            }
          }
        }
      }
      if (!fileHandle) continue
      externalScripts.push({
        id: fileHandle.id,
        name: script.name,
        relativePath: script.relativePath,
        packageName: script.packageName,
        taskName: script.taskName
      })
    }

    const variaLayouts: SsisLayoutNode[] = []
    for (const layout of loaded.variaLayouts) {
      const fileHandle = allHandles[cursor++] ?? null
      if (!fileHandle) continue
      variaLayouts.push({ id: fileHandle.id, name: layout.name, relativePath: layout.relativePath })
    }

    return {
      id: record.handle.id,
      name: loaded.name,
      projectKey: record.projectKey,
      relativePath: record.relativePath,
      isExternal: record.handle.isExternal,
      trusted: flags.trusted,
      state: loaded.locked ? 'locked' : 'loaded',
      vaultUnlocked: !loaded.locked && flags.vaultUnlocked,
      startup: record.summary.startup,
      deploymentModel: loaded.deploymentModel,
      targetServerVersion: loaded.targetServerVersion,
      protectionLevel: loaded.protectionLevel,
      requiresPassword: loaded.requiresPassword,
      hasProjectParams: loaded.hasProjectParams,
      projectParamCount: loaded.projectParamCount,
      sensitiveParamCount: loaded.sensitiveParamCount,
      packages,
      connectionManagers,
      externalScripts,
      variaLayouts
    }
  }

  async refreshProjectSummary(
    solution: OpenSolutionRecord,
    rec: ActiveProjectRecord,
    isStillOpen?: () => boolean
  ): Promise<boolean> {
    if (rec.summary.state !== 'loaded') return false
    const prev = rec.summary
    const refreshed = await this.requestBackend('ssisStudio.openProject', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey
    })
    if (isStillOpen && !isStillOpen()) return false
    const trusted = await this.deps.trust.isTrusted(rec.handle.canonicalRoot)
    if (isStillOpen && !isStillOpen()) return false
    const keyOf = (rel: string): string => {
      const norm = rel.replaceAll('\\', '/')
      return this.deps.registry.platform === 'linux' ? norm : norm.toLowerCase()
    }
    const newlyRegistered = new Set<string>()
    const resolveOrRegister = async (prevMap: Map<string, string>, relPath: string): Promise<string | undefined> => {
      const existingId = prevMap.get(keyOf(relPath))
      if (existingId && this.deps.registry.get(existingId)) {
        solution.ownedHandleIds.add(existingId)
        return existingId
      }
      const created = (await this.deps.registry.registerContainedFile(rec.handle.id, relPath).catch(() => null))?.id
      if (created) {
        newlyRegistered.add(created)
        solution.ownedHandleIds.add(created)
      }
      return created
    }

    const prevPkgIds = new Map(prev.packages.map(p => [keyOf(p.relativePath), p.id]))
    const prevCmIds = new Map(prev.connectionManagers.map(c => [keyOf(c.relativePath), c.id]))
    const prevScriptIds = new Map(prev.externalScripts.map(s => [keyOf(s.relativePath), s.id]))
    const prevLayoutIds = new Map(prev.variaLayouts.map(l => [keyOf(l.relativePath), l.id]))

    const packages: SsisPackageNode[] = []
    for (const pkg of refreshed.packages) {
      const id = await resolveOrRegister(prevPkgIds, pkg.relativePath)
      if (!id) continue
      packages.push({
        id,
        name: pkg.name,
        relativePath: pkg.relativePath,
        entryPoint: pkg.entryPoint,
        ...(pkg.dtsId ? { dtsId: pkg.dtsId } : {}),
        protectionLevel: pkg.protectionLevel,
        executableCount: pkg.executableCount,
        hasLayoutSidecar: pkg.hasLayoutSidecar
      })
    }

    const connectionManagers: SsisConnectionSummary[] = []
    for (const conn of refreshed.connectionManagers) {
      const id = await resolveOrRegister(prevCmIds, conn.relativePath)
      if (!id) continue
      connectionManagers.push({
        id,
        name: conn.name,
        relativePath: conn.relativePath,
        creationName: conn.creationName,
        hasSensitive: conn.hasSensitive
      })
    }

    const externalScripts: SsisScriptNode[] = []
    for (const script of refreshed.externalScripts) {
      const existingId = prevScriptIds.get(keyOf(script.relativePath))
      let id: string | undefined = existingId && this.deps.registry.get(existingId) ? existingId : undefined
      if (id) {
        solution.ownedHandleIds.add(id)
      } else {
        const resolvedHandle = await this.registerExternalScriptHandle(rec.handle, script.relativePath)
        id = resolvedHandle?.id
        if (id) {
          newlyRegistered.add(id)
          solution.ownedHandleIds.add(id)
        }
      }
      if (!id) continue
      externalScripts.push({
        id,
        name: script.name,
        relativePath: script.relativePath,
        packageName: script.packageName,
        taskName: script.taskName
      })
    }

    const variaLayouts: SsisLayoutNode[] = []
    for (const layout of refreshed.variaLayouts) {
      const id = await resolveOrRegister(prevLayoutIds, layout.relativePath)
      if (!id) continue
      variaLayouts.push({ id, name: layout.name, relativePath: layout.relativePath })
    }

    if (isStillOpen && !isStillOpen()) {
      if (newlyRegistered.size > 0) {
        this.deps.registry.deleteHandles(newlyRegistered)
        for (const id of newlyRegistered) solution.ownedHandleIds.delete(id)
      }
      return false
    }

    rec.summary = {
      ...prev,
      name: refreshed.name,
      trusted,
      startup: rec.summary.startup,
      state: refreshed.locked ? 'locked' : 'loaded',
      vaultUnlocked: refreshed.locked ? false : prev.vaultUnlocked,
      deploymentModel: refreshed.deploymentModel,
      targetServerVersion: refreshed.targetServerVersion,
      protectionLevel: refreshed.protectionLevel,
      requiresPassword: refreshed.requiresPassword,
      hasProjectParams: refreshed.hasProjectParams,
      projectParamCount: refreshed.projectParamCount,
      sensitiveParamCount: refreshed.sensitiveParamCount,
      packages,
      connectionManagers,
      externalScripts,
      variaLayouts
    }
    return true
  }

  recordProjectSummaryHandles(summary: SsisProjectSummary, target: Set<string>): void {
    for (const pkg of summary.packages) target.add(pkg.id)
    for (const cm of summary.connectionManagers) target.add(cm.id)
    for (const s of summary.externalScripts) target.add(s.id)
    for (const l of summary.variaLayouts) target.add(l.id)
  }

  async recordRecent(path: string, kind: SsisRecentKind, targetSqlVersion?: string, projectCount?: number): Promise<void> {
    await this.deps.recent.add({
      path,
      kind,
      ...(targetSqlVersion ? { targetSqlVersion } : {}),
      ...(projectCount !== undefined ? { projectCount } : {})
    }).catch(() => {})
  }

  recentViews(): SsisRecentView[] {
    return this.deps.recent.list().map(item => ({
      id: item.id,
      name: item.name,
      displayPath: displayLocationOf(item.path),
      kind: item.kind,
      openedAt: item.openedAt,
      pinned: item.pinned,
      favorite: item.favorite ?? item.pinned,
      ...(item.alias ? { alias: item.alias } : {}),
      ...(item.color ? { color: item.color } : {}),
      ...(item.targetSqlVersion ? { targetSqlVersion: item.targetSqlVersion } : {}),
      ...(item.projectCount !== undefined ? { projectCount: item.projectCount } : {})
    }))
  }
}
