import type {
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts.ts'
import { canonicalPathHash } from '../../ssis-workspace-registry'
import type { SsisProjectHydrator } from './project-hydration'
import { requireProjectWithSolution, resolveSolutionById } from './resolvers'
import type { SsisSecretStagingManager } from './secret-staging'
import type {
  ActiveProjectRecord,
  OpenSolutionRecord,
  SsisRequestBackendFn,
  SsisStudioSessionDeps
} from './types'

export interface SsisTrustRequest {
  readonly name: string
  readonly folder: string
  readonly trusted: boolean
}

export interface SsisProjectLifecycleHost {
  readonly deps: SsisStudioSessionDeps
  readonly sessions: Map<string, OpenSolutionRecord>
  readonly requestBackend: SsisRequestBackendFn
  readonly secretStaging: SsisSecretStagingManager
  readonly hydrator: SsisProjectHydrator
  getActiveSolutionId(): string | null
  emitWorkspaceChanged(): Promise<SsisWorkspaceSnapshot>
}

/**
 * Multi-solution project load/unload, password unlock, startup selection, workspace trust,
 * and vault password revocation/clear across all open `OpenSolutionRecord`s.
 */
export class SsisProjectLifecycle {
  constructor(private readonly host: SsisProjectLifecycleHost) {}

  private isSolutionStillOpen(solutionId: string, solutionSessionId: string): boolean {
    const live = this.host.sessions.get(solutionId)
    return live !== undefined && live.solutionSessionId === solutionSessionId
  }

  async loadProject(projectId: string, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    const { solution, record } = requireProjectWithSolution(this.host.sessions, projectId)
    const isStillOpen = () => this.isSolutionStillOpen(solution.solutionId, solution.solutionSessionId)
    const loaded = await this.host.requestBackend('ssisStudio.loadProject', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: record.handle.canonicalRoot,
      projectPath: record.handle.canonicalPath,
      projectKey: record.projectKey
    }, requestId)
    const applied = await this.host.hydrator.applyLoadedProject(record, loaded, {
      allowVaultAutoUnlock: true,
      solutionSessionId: solution.solutionSessionId,
      requestId,
      isStillOpen
    })
    if (!applied || !isStillOpen()) return this.host.emitWorkspaceChanged()
    this.host.hydrator.recordProjectSummaryHandles(record.summary, solution.ownedHandleIds)
    return this.host.emitWorkspaceChanged()
  }

  async unloadProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    const { solution, record } = requireProjectWithSolution(this.host.sessions, projectId)
    const packageIds = record.summary.packages.map(pkg => pkg.id)
    this.host.deps.vault.scrubProjectSession(projectId)
    this.host.secretStaging.scrubForProject(projectId)
    this.host.deps.onProjectSecretsCleared?.(projectId)
    await Promise.resolve(this.host.deps.onProjectUnloaded?.(projectId, packageIds)).catch(() => {})
    await this.host.requestBackend('ssisStudio.unloadProject', {
      solutionSessionId: solution.solutionSessionId,
      projectKey: record.projectKey
    }).catch(() => {})
    record.summary = {
      ...record.summary,
      state: 'unloaded',
      vaultUnlocked: false,
      packages: [],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: [],
      error: undefined
    }
    return this.host.emitWorkspaceChanged()
  }

  async unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> {
    const { solution, record: target } = requireProjectWithSolution(this.host.sessions, input.projectId)
    const isStillOpen = () => this.isSolutionStillOpen(solution.solutionId, solution.solutionSessionId)
    const unlockedProjectIds: string[] = []
    const failedProjectIds: string[] = []
    let savedToVault = false
    let warning: string | undefined

    const unlockedTarget = await this.host.hydrator.unlockSingleProject(target, input.password, false, solution.solutionSessionId, input.requestId, isStillOpen)
    if (!unlockedTarget || !isStillOpen()) {
      const workspace = await this.host.emitWorkspaceChanged()
      return { workspace, unlockedProjectIds, failedProjectIds, savedToVault }
    }
    this.host.hydrator.recordProjectSummaryHandles(target.summary, solution.ownedHandleIds)
    unlockedProjectIds.push(target.handle.id)

    if (input.rememberInVault) {
      try {
        await this.host.deps.vault.set({
          canonicalProjectPath: target.handle.canonicalPath,
          projectKey: target.projectKey,
          projectName: target.name
        }, input.password)
        savedToVault = true
        if (isStillOpen()) target.summary = { ...target.summary, vaultUnlocked: true }
      } catch (error) {
        warning = error instanceof Error ? error.message : 'The project unlocked, but the password could not be saved.'
      }
    }

    if (input.tryOtherLocked && isStillOpen()) {
      const others = [...solution.projects.values()].filter(p => p.handle.id !== target.handle.id && p.summary.state === 'locked')
      for (const other of others) {
        if (!isStillOpen()) break
        try {
          const ok = await this.host.hydrator.unlockSingleProject(other, input.password, false, solution.solutionSessionId, input.requestId, isStillOpen)
          if (!ok || !isStillOpen()) break
          this.host.hydrator.recordProjectSummaryHandles(other.summary, solution.ownedHandleIds)
          unlockedProjectIds.push(other.handle.id)
          if (input.rememberInVault) {
            await this.host.deps.vault.set({
              canonicalProjectPath: other.handle.canonicalPath,
              projectKey: other.projectKey,
              projectName: other.name
            }, input.password).then(() => {
              if (isStillOpen()) other.summary = { ...other.summary, vaultUnlocked: true }
            }, () => {})
          }
        } catch {
          failedProjectIds.push(other.handle.id)
        }
      }
    }

    const workspace = await this.host.emitWorkspaceChanged()
    return { workspace, unlockedProjectIds, failedProjectIds, savedToVault, ...(warning ? { warning } : {}) }
  }

  async setStartupProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    const { solution } = requireProjectWithSolution(this.host.sessions, projectId)
    solution.startupProjectId = projectId
    for (const [id, rec] of solution.projects) {
      rec.summary = { ...rec.summary, startup: id === projectId }
    }
    return this.host.emitWorkspaceChanged()
  }

  /** The folder a trust request is about, for main's own question. */
  async trustTarget(projectId?: string, solutionId?: string): Promise<SsisTrustRequest> {
    const project = projectId ? requireProjectWithSolution(this.host.sessions, projectId) : undefined
    const solution = project ? undefined : resolveSolutionById(this.host.sessions, this.host.getActiveSolutionId(), solutionId, solutionId !== undefined)
    const folder = project ? project.record.handle.canonicalRoot : solution?.canonicalRoot
    if (!folder) throw new Error('No SSIS workspace is currently open.')
    return { name: project ? project.record.name : solution!.name, folder, trusted: await this.host.deps.trust.isTrusted(folder) }
  }

  async trustWorkspace(projectId?: string, solutionId?: string): Promise<SsisWorkspaceSnapshot> {
    const root = projectId
      ? requireProjectWithSolution(this.host.sessions, projectId).record.handle.canonicalRoot
      : resolveSolutionById(this.host.sessions, this.host.getActiveSolutionId(), solutionId, solutionId !== undefined)?.canonicalRoot
    if (!root) throw new Error('No SSIS workspace is currently open.')
    await this.host.deps.trust.trust(root)
    await this.refreshTrustStates()
    return this.host.emitWorkspaceChanged()
  }

  async revokeTrust(projectId?: string, solutionId?: string): Promise<SsisWorkspaceSnapshot> {
    const root = projectId
      ? requireProjectWithSolution(this.host.sessions, projectId).record.handle.canonicalRoot
      : resolveSolutionById(this.host.sessions, this.host.getActiveSolutionId(), solutionId, solutionId !== undefined)?.canonicalRoot
    if (!root) throw new Error('No SSIS workspace is currently open.')
    await this.host.deps.trust.revoke(root)
    await this.refreshTrustStates()
    return this.host.emitWorkspaceChanged()
  }

  async forgetProjectPassword(entryId: string): Promise<SsisWorkspaceSnapshot> {
    const removed = await this.host.deps.vault.forgetById(entryId)
    if (removed) {
      for (const sol of this.host.sessions.values()) {
        for (const rec of sol.projects.values()) {
          const hash = canonicalPathHash(rec.handle.canonicalPath, this.host.deps.registry.platform)
          if (rec.projectKey === removed.projectKey && hash === removed.pathHash) {
            await this.relockVaultProject(sol, rec)
          }
        }
      }
    }
    return this.host.emitWorkspaceChanged()
  }

  async clearVault(): Promise<SsisWorkspaceSnapshot> {
    await this.host.deps.vault.clear()
    for (const sol of this.host.sessions.values()) {
      for (const rec of sol.projects.values()) {
        if (rec.summary.vaultUnlocked) await this.relockVaultProject(sol, rec)
      }
    }
    return this.host.emitWorkspaceChanged()
  }

  private async relockVaultProject(sol: OpenSolutionRecord, rec: ActiveProjectRecord): Promise<void> {
    const packageIds = rec.summary.packages.map(pkg => pkg.id)
    this.host.deps.vault.scrubProjectSession(rec.handle.id)
    this.host.secretStaging.scrubForProject(rec.handle.id)
    this.host.deps.onProjectSecretsCleared?.(rec.handle.id)
    await Promise.resolve(this.host.deps.onProjectUnloaded?.(rec.handle.id, packageIds)).catch(() => {})
    await this.host.requestBackend('ssisStudio.unloadProject', {
      solutionSessionId: sol.solutionSessionId,
      projectKey: rec.projectKey
    }).catch(() => {})
    if (rec.summary.requiresPassword && rec.summary.state === 'loaded') {
      rec.summary = {
        ...rec.summary,
        state: 'locked',
        vaultUnlocked: false,
        packages: [],
        connectionManagers: [],
        externalScripts: [],
        variaLayouts: []
      }
    } else {
      rec.summary = { ...rec.summary, vaultUnlocked: false }
    }
  }

  private async refreshTrustStates(): Promise<void> {
    for (const sol of this.host.sessions.values()) {
      for (const rec of sol.projects.values()) {
        const trusted = await this.host.deps.trust.isTrusted(rec.handle.canonicalRoot)
        rec.summary = { ...rec.summary, trusted }
      }
    }
  }
}
