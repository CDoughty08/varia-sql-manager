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
  getProjectEpoch(projectId: string): number
  bumpProjectEpoch(projectId: string): number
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

  private isProjectStillCurrent(solutionId: string, solutionSessionId: string, projectId: string, epoch: number): boolean {
    return this.isSolutionStillOpen(solutionId, solutionSessionId) && this.host.getProjectEpoch(projectId) === epoch
  }

  async loadProject(projectId: string, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    const { solution, record } = requireProjectWithSolution(this.host.sessions, projectId)
    const epoch = this.host.bumpProjectEpoch(projectId)
    const isStillCurrent = () => this.isProjectStillCurrent(solution.solutionId, solution.solutionSessionId, projectId, epoch)
    const loaded = await this.host.requestBackend('ssisStudio.loadProject', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: record.handle.canonicalRoot,
      projectPath: record.handle.canonicalPath,
      projectKey: record.projectKey
    }, requestId)
    if (!isStillCurrent()) return this.host.emitWorkspaceChanged()
    const applied = await this.host.hydrator.applyLoadedProject(record, loaded, {
      allowVaultAutoUnlock: true,
      solutionSessionId: solution.solutionSessionId,
      requestId,
      isStillOpen: isStillCurrent
    })
    if (!applied || !isStillCurrent()) return this.host.emitWorkspaceChanged()
    this.host.hydrator.recordProjectSummaryHandles(record.summary, solution.ownedHandleIds)
    return this.host.emitWorkspaceChanged()
  }

  async unloadProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    const { solution, record } = requireProjectWithSolution(this.host.sessions, projectId)
    const epoch = this.host.bumpProjectEpoch(projectId)
    const packageIds = record.summary.packages.map(pkg => pkg.id)
    this.host.deps.vault.scrubProjectSession(projectId)
    this.host.secretStaging.scrubForProject(projectId)
    this.host.deps.onProjectSecretsCleared?.(projectId)
    await Promise.resolve(this.host.deps.onProjectUnloaded?.(projectId, packageIds)).catch(() => {})
    await this.host.requestBackend('ssisStudio.unloadProject', {
      solutionSessionId: solution.solutionSessionId,
      projectKey: record.projectKey
    }).catch(() => {})
    if (!this.isProjectStillCurrent(solution.solutionId, solution.solutionSessionId, projectId, epoch)) {
      return this.host.emitWorkspaceChanged()
    }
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
    const targetEpoch = this.host.bumpProjectEpoch(target.handle.id)
    const isTargetCurrent = () => this.isProjectStillCurrent(solution.solutionId, solution.solutionSessionId, target.handle.id, targetEpoch)
    const unlockedProjectIds: string[] = []
    const failedProjectIds: string[] = []
    let savedToVault = false
    let warning: string | undefined

    const unlockedTarget = await this.host.hydrator.unlockSingleProject(target, input.password, false, solution.solutionSessionId, input.requestId, isTargetCurrent)
    if (!unlockedTarget || !isTargetCurrent()) {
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
        if (isTargetCurrent()) target.summary = { ...target.summary, vaultUnlocked: true }
      } catch (error) {
        warning = error instanceof Error ? error.message : 'The project unlocked, but the password could not be saved.'
      }
    }

    if (input.tryOtherLocked && isStillOpen()) {
      const others = [...solution.projects.values()].filter(p => p.handle.id !== target.handle.id && p.summary.state === 'locked')
      for (const other of others) {
        if (!isStillOpen()) break
        const otherEpoch = this.host.bumpProjectEpoch(other.handle.id)
        const isOtherCurrent = () => this.isProjectStillCurrent(solution.solutionId, solution.solutionSessionId, other.handle.id, otherEpoch)
        try {
          const ok = await this.host.hydrator.unlockSingleProject(other, input.password, false, solution.solutionSessionId, input.requestId, isOtherCurrent)
          if (!ok || !isOtherCurrent()) {
            if (!isStillOpen()) break
            continue
          }
          this.host.hydrator.recordProjectSummaryHandles(other.summary, solution.ownedHandleIds)
          unlockedProjectIds.push(other.handle.id)
          if (input.rememberInVault) {
            await this.host.deps.vault.set({
              canonicalProjectPath: other.handle.canonicalPath,
              projectKey: other.projectKey,
              projectName: other.name
            }, input.password).then(() => {
              if (isOtherCurrent()) other.summary = { ...other.summary, vaultUnlocked: true }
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

  /** Trusts exactly the folder `trustTarget` named: which solution is active may have changed since the question. */
  async trustWorkspace(folder: string): Promise<SsisWorkspaceSnapshot> {
    await this.host.deps.trust.trust(folder)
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
        if (rec.summary.vaultUnlocked) {
          await this.relockVaultProject(sol, rec)
        } else {
          this.host.bumpProjectEpoch(rec.handle.id)
        }
      }
    }
    return this.host.emitWorkspaceChanged()
  }

  private async relockVaultProject(sol: OpenSolutionRecord, rec: ActiveProjectRecord): Promise<void> {
    const epoch = this.host.bumpProjectEpoch(rec.handle.id)
    const packageIds = rec.summary.packages.map(pkg => pkg.id)
    this.host.deps.vault.scrubProjectSession(rec.handle.id)
    this.host.secretStaging.scrubForProject(rec.handle.id)
    this.host.deps.onProjectSecretsCleared?.(rec.handle.id)
    await Promise.resolve(this.host.deps.onProjectUnloaded?.(rec.handle.id, packageIds)).catch(() => {})
    await this.host.requestBackend('ssisStudio.unloadProject', {
      solutionSessionId: sol.solutionSessionId,
      projectKey: rec.projectKey
    }).catch(() => {})
    if (!this.isProjectStillCurrent(sol.solutionId, sol.solutionSessionId, rec.handle.id, epoch)) return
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
