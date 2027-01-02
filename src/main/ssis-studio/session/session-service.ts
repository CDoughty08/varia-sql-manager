import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { SsisHostTargetBand } from '../../../shared/ssis-host/methods'
import {
  ssisStudioLimits, type SsisCloseSolutionInput, type SsisCreatePackageInput, type SsisCreateProjectInput,
  type SsisDeletePackageInput, type SsisDeletePackageResult, type SsisDuplicatePackageInput, type SsisHostStatusView,
  type SsisPackageCrudResult, type SsisPickedFolder, type SsisProjectSummary, type SsisProtectionLevel, type SsisRecentView,
  type SsisRenamePackageInput, type SsisSetEntryPointPackageInput, type SsisSetSecretInput, type SsisStudioBackendMethod,
  type SsisStudioMainMethods, type SsisUnlockProjectInput, type SsisUnlockProjectResult, type SsisUpdateSolutionMetaInput,
  type SsisUpdateSolutionMetaResult, type SsisVaultListResult, type SsisWorkspaceOpenMode, type SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts.ts'
import type {
  SsisEvaluateExpressionInput, SsisEvaluateExpressionResult, SsisPackageVariablesSnapshot,
  SsisProjectParamsSnapshot, SsisSavePackageVariablesInput, SsisSaveProjectParamsInput
} from '../../../shared/ssis-studio/expressions.ts'
import type {
  SsisPackagePropertiesSnapshot, SsisProjectPropertiesDto, SsisSavePackagePropertiesInput,
  SsisSavePackagePropertiesResult, SsisSaveProjectPropertiesInput, SsisSaveProjectPropertiesResult
} from '../../../shared/ssis-studio/properties.ts'
import { displayLocationOf, SsisPathViolationError, type RegisteredSsisHandle } from '../../ssis-workspace-registry'
import { SsisPackageOps } from './package-ops'
import { resolveSsisSessionWrite, validateRestoredSsisDocument, type ResolvedSsisSessionWrite, type ScriptSessionSourceInfo } from './hot-exit'
import type { SessionWrite } from '../../../shared/files/session'
import type { SessionRecordSsisDocument } from '../../session-store'
import { SsisProjectHydrator } from './project-hydration'
import { SsisProjectLifecycle, type SsisTrustRequest } from './project-lifecycle'
import { SsisBackendRequestTracker } from './request-tracker'
import {
  activeSolutionOf, buildSingleSolutionSnapshot, buildWorkspaceSnapshot, findOpenSolutionByPath,
  findProjectWithSolution, requireProjectWithSolution, resolveConnectionProjectInSessions,
  resolvePackageTargetInSessions, resolveScopedPackageTargetInSessions, resolveSolutionById, toSearchWorkspace
} from './resolvers'
import { SsisSecretStagingManager } from './secret-staging'
import { SsisSolutionLoader } from './solution-loader'
import {
  applyPackageMetadataPatch, commitReplacementSolutions, resetAllSessions,
  teardownAllSolutions, teardownSingleSolution, updateSolutionMetaInStore
} from './teardown'
import {
  mapHostState, SsisTooManySolutionsError, SsisWorkspaceOpenSupersededError, targetBandFor,
  type OpenSolutionRecord, type SsisResolvedConnectionProject, type SsisResolvedPackageTarget,
  type SsisResolvedSearchWorkspace, type SsisStudioSessionDeps
} from './types'

interface InFlightOpenEntry {
  readonly opKey: string
  readonly mode: SsisWorkspaceOpenMode
  readonly targetSolutionId?: string
  readonly isRestore?: boolean
}

/**
 * Coordinates one or more concurrent SSIS Studio solutions/projects/standalone packages inside Electron Main:
 * - Holds `sessions = new Map<string, OpenSolutionRecord>()` capped at `ssisStudioLimits.maxOpenSolutions` (`12`).
 * - Replaces global `openEpoch` with `replaceEpoch` (bumped only by `mode: 'replace'`, `closeSolution({ all: true })`,
 *   `reset()`, and `dispose()`) + per-solution epochs so concurrent `mode: 'add'` opens queue serially without
 *   cancelling siblings and multi-solution Hot Exit batches restore cleanly under a shared `batchEpoch`.
 * - Enforces per-solution teardown, handle ownership cleanup, trust isolation, and multi-solution secret rehydration.
 */
export class SsisStudioSessionService {
  private readonly sessions = new Map<string, OpenSolutionRecord>()
  private activeSolutionId: string | null = null
  private installedBands: readonly SsisHostTargetBand[] | undefined
  private readonly disposers: (() => void)[] = []
  private readonly requests: SsisBackendRequestTracker
  private readonly secretStaging = new SsisSecretStagingManager()
  private readonly hydrator: SsisProjectHydrator
  private readonly loader: SsisSolutionLoader
  private readonly projectLifecycle: SsisProjectLifecycle
  private readonly packageOps: SsisPackageOps
  private replaceEpoch = 0
  private queuedCloseAllEpoch?: number
  private userOpenEpoch = 0
  private readonly solutionEpochs = new Map<string, number>()
  private readonly projectEpochs = new Map<string, number>()
  private readonly inFlightOpens = new Map<string, InFlightOpenEntry>()
  private pendingUserOpens = 0
  private workspaceOpQueue: Promise<void> = Promise.resolve()
  private lastBackendGeneration = 0

  constructor(private readonly deps: SsisStudioSessionDeps) {
    this.requests = new SsisBackendRequestTracker(deps.backend)
    const requestFn = this.requests.request.bind(this.requests)
    this.hydrator = new SsisProjectHydrator(deps, requestFn)
    this.loader = new SsisSolutionLoader(deps, requestFn, this.secretStaging, this.hydrator)
    this.projectLifecycle = new SsisProjectLifecycle({
      deps,
      sessions: this.sessions,
      requestBackend: requestFn,
      secretStaging: this.secretStaging,
      hydrator: this.hydrator,
      getActiveSolutionId: () => this.activeSolutionId,
      getProjectEpoch: id => this.getProjectEpoch(id),
      bumpProjectEpoch: id => this.bumpProjectEpoch(id),
      emitWorkspaceChanged: () => this.emitWorkspaceChanged()
    })
    this.packageOps = new SsisPackageOps({
      deps,
      requestBackend: requestFn,
      secretStaging: this.secretStaging,
      requireProjectWithSolution: id => requireProjectWithSolution(this.sessions, id),
      resolvePackageTarget: id => this.resolvePackageTarget(id),
      resolveScopedPackageTarget: (pid, pkgId) => resolveScopedPackageTargetInSessions(this.sessions, this.deps.registry, pid, pkgId),
      getActiveSolutionSessionId: () => activeSolutionOf(this.sessions, this.activeSolutionId)?.solutionSessionId,
      refreshProjectSummary: id => this.refreshProjectSummary(id),
      updatePackageMetadata: (pkgId, patch) => this.updatePackageMetadata(pkgId, patch),
      buildSnapshot: () => this.buildSnapshot(),
      emitWorkspaceChanged: () => this.emitWorkspaceChanged()
    })

    if (deps.host) {
      this.disposers.push(deps.host.onState(() => { void this.emitWorkspaceChanged() }))
    }
    this.disposers.push(deps.recent.onDidChange(() => {
      this.deps.onRecentChanged?.(this.hydrator.recentViews())
    }))
    if (deps.backend.onState) {
      this.disposers.push(deps.backend.onState(state => {
        if (state.status === 'ready') {
          const restarted = this.lastBackendGeneration > 0 && state.generation !== this.lastBackendGeneration
          this.lastBackendGeneration = state.generation
          if (restarted && this.sessions.size > 0) {
            this.requests.scheduleRehydrate(() =>
              this.secretStaging.rehydrateAllSolutions(this.sessions, this.deps, requestFn)
            )
          }
        }
      }))
    }
  }

  getReplaceEpoch(): number { return this.replaceEpoch }
  /** Close requests invalidate starts immediately, before the workspace queue can remove handles. */
  isSolutionClosing(solutionId: string): boolean {
    return this.queuedCloseAllEpoch !== undefined || this.solutionEpochs.has(solutionId)
  }
  getUserOpenEpoch(): number { return this.userOpenEpoch }
  async getWorkspace(): Promise<SsisWorkspaceSnapshot> { return this.buildSnapshot() }
  getActiveWorkspaceRoot(): string | undefined { return activeSolutionOf(this.sessions, this.activeSolutionId)?.canonicalRoot }
  getWorkspaceRoot(solutionId?: string): string | undefined {
    return resolveSolutionById(this.sessions, this.activeSolutionId, solutionId, solutionId !== undefined)?.canonicalRoot
  }
  hasOpenWorkspace(): boolean { return this.sessions.size > 0 }

  async getSolutionSnapshot(solutionId?: string): Promise<SsisWorkspaceSnapshot | null> {
    const sol = resolveSolutionById(this.sessions, this.activeSolutionId, solutionId, solutionId !== undefined)
    if (!sol) return null
    const storage = await this.deps.vault.state()
    return buildSingleSolutionSnapshot(sol, this.deps, storage, this.installedBands)
  }

  findProjectSummary(projectId: string): SsisProjectSummary | undefined {
    return findProjectWithSolution(this.sessions, projectId)?.record.summary
  }

  getActiveSessionEntry(): { readonly kind: 'solution' | 'project' | 'standalone'; readonly path: string } | undefined {
    const active = activeSolutionOf(this.sessions, this.activeSolutionId)
    return active ? { kind: active.kind, path: active.canonicalPath } : undefined
  }

  getOpenSessionEntries(): readonly { readonly solutionId: string; readonly kind: 'solution' | 'project' | 'standalone'; readonly path: string }[] {
    return [...this.sessions.values()].map(sol => ({ solutionId: sol.solutionId, kind: sol.kind, path: sol.canonicalPath }))
  }

  resolveSessionWrite(
    request: Pick<SessionWrite, 'ssisActiveSolutionId' | 'ssisDocuments' | 'ssisActiveIndex' | 'ssisGroups' | 'keepAllSsisWorkspaces'>,
    resolveScriptSession?: (sessionId: string) => ScriptSessionSourceInfo | undefined
  ): ResolvedSsisSessionWrite {
    return resolveSsisSessionWrite(this.sessions, this.activeSolutionId, request, resolveScriptSession)
  }

  validateRestoredDocument(
    wsHandle: Pick<RegisteredSsisHandle, 'canonicalRoot' | 'kind'>,
    doc: Pick<SessionRecordSsisDocument, 'kind' | 'projectRelativePath' | 'relativePath' | 'scriptTarget'>
  ): Promise<boolean> {
    return validateRestoredSsisDocument(wsHandle, doc)
  }

  async setActiveSolution(solutionId: string): Promise<SsisWorkspaceSnapshot> {
    if (!this.sessions.has(solutionId)) throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
    this.activeSolutionId = solutionId
    return this.emitWorkspaceChanged()
  }

  prepareSessionRestoreHandle(kind: 'solution' | 'project' | 'standalone', savedPath: string): Promise<RegisteredSsisHandle> {
    return this.deps.registry.registerFromRecent(kind, savedPath)
  }

  async openPreparedRestoreHandle(
    handle: RegisteredSsisHandle,
    batchEpoch?: number,
    batchUserOpenEpoch?: number
  ): Promise<SsisWorkspaceSnapshot | null> {
    const effectiveEpoch = batchEpoch ?? this.replaceEpoch
    const expectedUserEpoch = batchUserOpenEpoch ?? this.userOpenEpoch
    if (this.replaceEpoch !== effectiveEpoch || this.pendingUserOpens > 0 || this.userOpenEpoch !== expectedUserEpoch) {
      this.deps.registry.deleteHandles([handle.id])
      return null
    }
    return this.serializeWorkspaceOp(async () => {
      if (this.replaceEpoch !== effectiveEpoch || this.pendingUserOpens > 0 || this.userOpenEpoch !== expectedUserEpoch) {
        this.deps.registry.deleteHandles([handle.id])
        return null
      }
      try {
        return await this.runOpenRegisteredHandle(handle, 'add', effectiveEpoch, undefined, {
          isRestore: true,
          expectedUserOpenEpoch: expectedUserEpoch
        })
      } catch (error) {
        if (error instanceof SsisWorkspaceOpenSupersededError) return null
        throw error
      }
    })
  }

  discardPreparedHandle(handleId: string): void { this.deps.registry.deleteHandles([handleId]) }

  async listRecent(): Promise<readonly SsisRecentView[]> { await this.deps.recent.load(); return this.hydrator.recentViews() }
  async pinRecent(id: string, pinned: boolean): Promise<readonly SsisRecentView[]> { await this.deps.recent.setPinned(id, pinned); return this.hydrator.recentViews() }
  async removeRecent(id: string): Promise<readonly SsisRecentView[]> { await this.deps.recent.remove(id); return this.hydrator.recentViews() }

  async updateSolutionMeta(input: SsisUpdateSolutionMetaInput): Promise<SsisUpdateSolutionMetaResult> {
    await updateSolutionMetaInStore(this.sessions, this.deps, input)
    const workspace = await this.emitWorkspaceChanged()
    return { workspace, recent: this.hydrator.recentViews() }
  }

  openRecent(id: string, requestId?: string, mode: SsisWorkspaceOpenMode = 'replace'): Promise<SsisWorkspaceSnapshot | null> {
    return this.withUserOpen(mode, epoch => this.serializeWorkspaceOp(async () => {
      await this.deps.recent.load()
      if (epoch !== this.replaceEpoch) throw new SsisWorkspaceOpenSupersededError()
      const entry = this.deps.recent.list().find(item => item.id === id)
      const path = this.deps.recent.pathOf(id)
      if (!entry || !path) return null
      const kind = entry.kind === 'sln' || entry.kind === 'slnx' ? 'solution' : entry.kind === 'dtproj' ? 'project' : 'standalone'
      const handle = await this.deps.registry.registerFromRecent(kind, path)
      return this.runOpenRegisteredHandle(handle, mode, epoch, requestId)
    }))
  }

  openFromDialogPath(selectedPath: string, requestId?: string, mode: SsisWorkspaceOpenMode = 'replace'): Promise<SsisWorkspaceSnapshot> {
    return this.withUserOpen(mode, epoch => this.serializeWorkspaceOp(async () => {
      if (epoch !== this.replaceEpoch) throw new SsisWorkspaceOpenSupersededError()
      const ext = extname(selectedPath).toLowerCase()
      const kind = ext === '.sln' || ext === '.slnx' ? 'solution' : ext === '.dtproj' ? 'project' : 'standalone'
      const handle = await this.deps.registry.registerFromDialog(kind, selectedPath)
      return this.runOpenRegisteredHandle(handle, mode, epoch, requestId)
    }))
  }

  openStandaloneFromDialogPath(selectedPath: string, requestId?: string, mode: SsisWorkspaceOpenMode = 'replace'): Promise<SsisWorkspaceSnapshot> {
    return this.withUserOpen(mode, epoch => this.serializeWorkspaceOp(async () => {
      if (epoch !== this.replaceEpoch) throw new SsisWorkspaceOpenSupersededError()
      const handle = await this.deps.registry.registerFromDialog('standalone', selectedPath)
      return this.runOpenRegisteredHandle(handle, mode, epoch, requestId)
    }))
  }

  async registerPickedFolder(selectedDir: string): Promise<SsisPickedFolder> {
    const { locationId, canonicalRoot } = await this.deps.registry.registerFolderFromDialog(selectedDir)
    return { locationId, displayPath: displayLocationOf(canonicalRoot) }
  }

  resolvePickedFolder(locationId: string): string | undefined { return this.deps.registry.getPickedFolder(locationId) }

  async createProject(input: SsisCreateProjectInput): Promise<SsisWorkspaceSnapshot> {
    const needsPassword = input.protectionLevel === 'EncryptSensitiveWithPassword' || input.protectionLevel === 'EncryptAllWithPassword'
    if (input.mode === 'addToSolution') {
      return this.serializeWorkspaceOp(async () => {
        const target = resolveSolutionById(this.sessions, this.activeSolutionId, input.solutionId, input.solutionId !== undefined)
        if (!target || target.kind !== 'solution') throw new Error('Open a solution before adding a project to it.')
        const startReplaceEpoch = this.replaceEpoch
        const startSolutionEpoch = this.solutionEpochs.get(target.solutionId) ?? 0
        const targetId = target.solutionId
        const targetSessionId = target.solutionSessionId
        await this.loader.addProjectToSolution(target, input, () => (
          this.replaceEpoch === startReplaceEpoch
          && (this.solutionEpochs.get(targetId) ?? 0) === startSolutionEpoch
          && this.isSessionLive(targetId, targetSessionId)
        ))
        return this.emitWorkspaceChanged()
      })
    }

    if (!input.locationId) throw new Error('Choose a destination folder for the new solution.')
    const folder = this.deps.registry.getPickedFolder(input.locationId)
    if (!folder) throw new SsisPathViolationError('Selected destination folder is no longer registered. Pick a folder again.')
    const solutionName = input.solutionName?.trim() || input.projectName.trim()
    const openMode: SsisWorkspaceOpenMode = input.openMode ?? 'replace'

    return this.withUserOpen(openMode, async epoch => {
      const created = await this.loader.createNewSolutionHandle(folder, solutionName, input, () => epoch !== this.replaceEpoch)
      if (created.isSolution) {
        return this.serializeWorkspaceOp(async () => {
          const snapshot = await this.runOpenRegisteredHandle(created.handle, openMode, epoch, input.requestId)
          const committedSol = this.sessions.get(created.handle.id)
          if (needsPassword && input.password && epoch === this.replaceEpoch && committedSol) {
            const committedSessionId = committedSol.solutionSessionId
            const match = [...committedSol.projects.values()].find(p => p.projectKey === created.projectKey)
            const isStillOpen = () => epoch === this.replaceEpoch && this.isSessionLive(created.handle.id, committedSessionId)
            if (match && match.summary.state === 'locked') {
              const unlocked = await this.hydrator.unlockSingleProject(match, input.password, created.savedToVault, committedSessionId, input.requestId, isStillOpen)
              if (!unlocked || !isStillOpen()) return snapshot
              this.hydrator.recordProjectSummaryHandles(match.summary, committedSol.ownedHandleIds)
              return this.emitWorkspaceChanged()
            }
          }
          return snapshot
        })
      }
      return this.serializeWorkspaceOp(() => this.runOpenRegisteredHandle(created.handle, openMode, epoch, input.requestId))
    })
  }

  async closeSolution(options: SsisCloseSolutionInput = {}): Promise<SsisWorkspaceSnapshot> {
    if (options.solutionId && !options.all) {
      const targetId = options.solutionId
      this.solutionEpochs.set(targetId, (this.solutionEpochs.get(targetId) ?? 0) + 1)
      this.cancelInFlight(entry => entry.targetSolutionId === targetId)
      return this.serializeWorkspaceOp(async () => {
        const target = this.sessions.get(targetId)
        if (!target) {
          if (![...this.inFlightOpens.values()].some(e => e.targetSolutionId === targetId)) this.solutionEpochs.delete(targetId)
          return this.buildSnapshot()
        }
        this.sessions.delete(targetId)
        for (const projectId of target.projects.keys()) this.projectEpochs.delete(projectId)
        if (this.activeSolutionId === targetId) {
          const keys = [...this.sessions.keys()]
          this.activeSolutionId = keys.length > 0 ? keys[keys.length - 1]! : null
        }
        await teardownSingleSolution(target, this.sessions.size, this.deps, this.secretStaging, this.requests.request.bind(this.requests))
        if (![...this.inFlightOpens.values()].some(e => e.targetSolutionId === targetId)) this.solutionEpochs.delete(targetId)
        return this.emitWorkspaceChanged()
      })
    }

    const epoch = this.advanceReplaceEpoch()
    this.queuedCloseAllEpoch = epoch
    return this.serializeWorkspaceOp(async () => {
      if (this.queuedCloseAllEpoch === epoch) this.queuedCloseAllEpoch = undefined
      if (epoch !== this.replaceEpoch) return this.buildSnapshot()
      const priorSolutions = [...this.sessions.values()]
      this.sessions.clear()
      this.projectEpochs.clear()
      this.activeSolutionId = null
      await teardownAllSolutions(priorSolutions, this.deps, this.secretStaging, this.requests.request.bind(this.requests))
      return this.emitWorkspaceChanged()
    })
  }

  loadProject(projectId: string, requestId?: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.loadProject(projectId, requestId) }
  unloadProject(projectId: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.unloadProject(projectId) }
  unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> { return this.projectLifecycle.unlockProject(input) }
  setStartupProject(projectId: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.setStartupProject(projectId) }
  trustTarget(projectId?: string, solutionId?: string): Promise<SsisTrustRequest> { return this.projectLifecycle.trustTarget(projectId, solutionId) }
  trustWorkspace(folder: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.trustWorkspace(folder) }
  revokeTrust(projectId?: string, solutionId?: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.revokeTrust(projectId, solutionId) }
  listVault(): Promise<SsisVaultListResult> { return this.deps.vault.list() }
  forgetProjectPassword(entryId: string): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.forgetProjectPassword(entryId) }
  clearVault(): Promise<SsisWorkspaceSnapshot> { return this.projectLifecycle.clearVault() }

  async restartFailedHost(): Promise<SsisHostStatusView> {
    const host = this.deps.host
    // A delayed click must never retire a replacement host with running jobs or open editors.
    if (host?.supported && host.state.status === 'failed' && host.restart) {
      await host.restart()
      await this.emitWorkspaceChanged()
    }
    return mapHostState(host, this.installedBands)
  }

  async probeHost(): Promise<SsisHostStatusView> {
    if (!this.deps.host?.supported) return { supported: false, status: 'unsupported' }
    const active = activeSolutionOf(this.sessions, this.activeSolutionId)
    const startup = active?.startupProjectId ? active.projects.get(active.startupProjectId) : undefined
    const probed = await this.deps.host.probe(targetBandFor(startup?.summary.targetServerVersion))
    if (probed.supported && probed.bands) this.installedBands = probed.bands.filter(b => b.installed).map(b => b.band)
    const view = mapHostState(this.deps.host, this.installedBands)
    void this.emitWorkspaceChanged()
    return view
  }

  async setSecret(input: SsisSetSecretInput): Promise<{ readonly stored: boolean }> {
    const ctx = this.resolveConnectionProject(input.projectId)
    const stored = await this.requests.request('ssisStudio.setSecret', {
      solutionSessionId: ctx.solutionSessionId,
      projectKey: ctx.projectKey,
      slotKind: input.slotKind,
      ownerId: input.ownerId,
      secretName: input.secretName,
      value: input.value
    }, input.requestId)
    if (stored.stored) {
      this.secretStaging.remember(ctx.solutionId ?? ctx.projectId, ctx.projectId, ctx.projectKey, input.slotKind, input.ownerId, input.secretName, input.value)
      if (input.slotKind === 'connectionPassword') this.deps.onConnectionSecretSet?.(input.projectId, input.ownerId, input.value)
    }
    return stored
  }

  clearStagedSecret(projectId: string, slotKind: SsisSetSecretInput['slotKind'], ownerId: string, secretName?: string): void {
    this.secretStaging.clear(projectId, slotKind, ownerId, secretName)
  }
  rekeyStagedSecret(projectId: string, slotKind: SsisSetSecretInput['slotKind'], oldOwnerId: string, newOwnerId: string): void {
    this.secretStaging.rekey(projectId, slotKind, oldOwnerId, newOwnerId)
  }
  resolveConnectionProject(projectId: string): SsisResolvedConnectionProject {
    return resolveConnectionProjectInSessions(this.sessions, this.deps.registry.platform, projectId)
  }
  resolvePackageTarget(packageId: string): SsisResolvedPackageTarget {
    return resolvePackageTargetInSessions(this.sessions, this.deps.registry, packageId)
  }

  /**
   * Resolves a script target's package handle (supporting both project-bound packages and standalone `.dtsx`
   * files where `projectId` may be omitted or equal to the standalone package handle).
   */
  resolveScriptPackageTarget(packageId: string, projectId?: string): {
    readonly rootPath: string
    readonly packagePath: string
    readonly isStandalone: boolean
    readonly projectId?: string
    readonly projectKey?: string
    readonly solutionSessionId?: string
    readonly targetServerVersion?: import('../../../shared/ssis-studio/contracts.ts').SsisTargetServerVersion
  } {
    const target = this.resolvePackageTarget(packageId)
    const owningSolution = target.solutionId ? this.sessions.get(target.solutionId) : undefined
    if (owningSolution?.kind === 'standalone' && owningSolution.standalonePackage?.id === packageId) {
      if (projectId && projectId !== owningSolution.solutionId && projectId !== owningSolution.standalonePackage.id) {
        throw new SsisPathViolationError('Package handle does not belong to the specified standalone package.')
      }
      return {
        rootPath: target.canonicalRoot,
        packagePath: target.canonicalPath,
        isStandalone: true,
        projectId: owningSolution.standalonePackage.id,
        ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
        ...(target.targetServerVersion ? { targetServerVersion: target.targetServerVersion } : {})
      }
    }
    if (projectId && target.projectId !== projectId) {
      throw new SsisPathViolationError('Package handle does not belong to the specified SSIS project.')
    }
    return {
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      isStandalone: false,
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.targetServerVersion ? { targetServerVersion: target.targetServerVersion } : {})
    }
  }

  /** Refreshes project externalScripts and notifies renderer subscribers (triggering sharedScripts refresh too). */
  async refreshAfterScriptMutation(projectId?: string): Promise<void> {
    if (projectId && findProjectWithSolution(this.sessions, projectId)) {
      await this.refreshProjectSummary(projectId)
      return
    }
    for (const sol of this.sessions.values()) {
      if (sol.kind === 'standalone') {
        await this.emitWorkspaceChanged()
        return
      }
    }
  }

  getUnlockedProjectPassword(projectId: string): string | undefined { return this.deps.vault.getSessionPassword(projectId) }

  async refreshProjectSummary(projectId: string): Promise<void> {
    const found = findProjectWithSolution(this.sessions, projectId)
    if (!found) return
    const { solution, record } = found
    const epoch = this.bumpProjectEpoch(projectId)
    const isStillCurrent = () => this.isSessionLive(solution.solutionId, solution.solutionSessionId) && this.getProjectEpoch(projectId) === epoch
    if (await this.hydrator.refreshProjectSummary(solution, record, isStillCurrent)) {
      await this.emitWorkspaceChanged()
    }
  }

  async refreshProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    requireProjectWithSolution(this.sessions, projectId)
    await this.refreshProjectSummary(projectId)
    return this.buildSnapshot()
  }

  createPackage(input: SsisCreatePackageInput): Promise<SsisPackageCrudResult> { return this.packageOps.createPackage(input) }
  addExistingPackageFromDialogPath(projectId: string, sourcePackagePath: string, requestId?: string): Promise<SsisPackageCrudResult> {
    return this.packageOps.addExistingPackageFromDialogPath(projectId, sourcePackagePath, requestId)
  }
  renamePackage(input: SsisRenamePackageInput): Promise<SsisPackageCrudResult> { return this.packageOps.renamePackage(input) }
  duplicatePackage(input: SsisDuplicatePackageInput): Promise<SsisPackageCrudResult> { return this.packageOps.duplicatePackage(input) }
  deletePackage(input: SsisDeletePackageInput): Promise<SsisDeletePackageResult> { return this.packageOps.deletePackage(input) }
  setEntryPointPackage(input: SsisSetEntryPointPackageInput): Promise<SsisWorkspaceSnapshot> { return this.packageOps.setEntryPointPackage(input) }
  getProjectParams(projectId: string, requestId?: string): Promise<SsisProjectParamsSnapshot> { return this.packageOps.getProjectParams(projectId, requestId) }
  saveProjectParams(input: SsisSaveProjectParamsInput): Promise<SsisProjectParamsSnapshot> { return this.packageOps.saveProjectParams(input) }
  getPackageVariables(input: { readonly projectId?: string; readonly packageId: string; readonly requestId?: string }): Promise<SsisPackageVariablesSnapshot> {
    return this.packageOps.getPackageVariables(input)
  }
  savePackageVariables(input: SsisSavePackageVariablesInput, confirmedPasswordRemoval?: string): Promise<SsisPackageVariablesSnapshot> {
    return this.packageOps.savePackageVariables(input, confirmedPasswordRemoval)
  }
  evaluateExpression(input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> { return this.packageOps.evaluateExpression(input) }
  getProjectProperties(projectId: string, requestId?: string): Promise<SsisProjectPropertiesDto> { return this.packageOps.getProjectProperties(projectId, requestId) }
  saveProjectProperties(input: SsisSaveProjectPropertiesInput, confirmedPasswordRemoval?: string): Promise<SsisSaveProjectPropertiesResult> {
    return this.packageOps.saveProjectProperties(input, confirmedPasswordRemoval)
  }
  getPackageProperties(packageId: string, requestId?: string): Promise<SsisPackagePropertiesSnapshot> { return this.packageOps.getPackageProperties(packageId, requestId) }
  savePackageProperties(input: SsisSavePackagePropertiesInput, confirmedPasswordRemoval?: string): Promise<SsisSavePackagePropertiesResult> {
    return this.packageOps.savePackageProperties(input, confirmedPasswordRemoval)
  }

  resolveSearchWorkspaces(solutionId?: string): readonly SsisResolvedSearchWorkspace[] {
    if (solutionId !== undefined) {
      const sol = this.sessions.get(solutionId)
      if (!sol) throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
      return [toSearchWorkspace(sol)]
    }
    return [...this.sessions.values()].map(toSearchWorkspace)
  }

  resolveSearchWorkspace(solutionId?: string): SsisResolvedSearchWorkspace | null {
    const sol = resolveSolutionById(this.sessions, this.activeSolutionId, solutionId, solutionId !== undefined)
    return sol ? toSearchWorkspace(sol) : null
  }

  requestTrackedBackend<M extends SsisStudioBackendMethod>(method: M, params: SsisStudioMainMethods[M]['params'], requestId?: string): Promise<SsisStudioMainMethods[M]['result']> {
    return this.requests.request(method, params, requestId)
  }
  invokeBackend<M extends SsisStudioBackendMethod>(method: M, params: SsisStudioMainMethods[M]['params'], requestId?: string): Promise<SsisStudioMainMethods[M]['result']> {
    return this.requests.request(method, params, requestId)
  }
  registerCancelHook(requestId: string, hook: () => void): () => void { return this.requests.registerCancelHook(requestId, hook) }
  isRequestCancelled(requestId: string | undefined): boolean { return this.requests.isRequestCancelled(requestId) }
  cancel(requestIds: readonly string[]): { readonly cancelled: number } { return this.requests.cancel(requestIds) }

  updatePackageMetadata(packageId: string, patch: { readonly executableCount?: number; readonly hasLayoutSidecar?: boolean; readonly protectionLevel?: SsisProtectionLevel }): void {
    if (applyPackageMetadataPatch(this.sessions, packageId, patch)) {
      void this.emitWorkspaceChanged()
    }
  }

  reset(): void {
    this.advanceReplaceEpoch()
    this.queuedCloseAllEpoch = undefined
    const priorSolutions = [...this.sessions.values()]
    this.sessions.clear()
    this.activeSolutionId = null
    this.solutionEpochs.clear()
    this.projectEpochs.clear()
    resetAllSessions(priorSolutions, this.deps, this.secretStaging, this.requests)
  }

  dispose(): void {
    this.reset()
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  private getProjectEpoch(projectId: string): number {
    return this.projectEpochs.get(projectId) ?? 0
  }

  private bumpProjectEpoch(projectId: string): number {
    const next = this.getProjectEpoch(projectId) + 1
    this.projectEpochs.set(projectId, next)
    return next
  }

  private isSessionLive(solutionId: string, solutionSessionId: string): boolean {
    const live = this.sessions.get(solutionId)
    return live !== undefined && live.solutionSessionId === solutionSessionId
  }

  private async withUserOpen<T>(mode: SsisWorkspaceOpenMode, task: (epoch: number) => Promise<T>): Promise<T> {
    this.pendingUserOpens++
    this.userOpenEpoch++
    this.cancelInFlight(entry => entry.isRestore === true)
    try {
      const epoch = mode === 'replace' ? this.advanceReplaceEpoch() : this.replaceEpoch
      return await task(epoch)
    } finally {
      this.pendingUserOpens--
    }
  }

  private serializeWorkspaceOp<T>(task: () => Promise<T>): Promise<T> {
    const next = this.workspaceOpQueue.then(task)
    this.workspaceOpQueue = next.then(() => {}, () => {})
    return next
  }

  private advanceReplaceEpoch(): number {
    this.cancelInFlight(() => true)
    return ++this.replaceEpoch
  }

  private cancelInFlight(predicate: (entry: InFlightOpenEntry) => boolean): void {
    const keys: string[] = []
    for (const [key, entry] of [...this.inFlightOpens.entries()]) {
      if (predicate(entry)) {
        keys.push(key)
        this.inFlightOpens.delete(key)
      }
    }
    if (keys.length > 0) this.requests.cancel(keys)
  }

  private async runOpenRegisteredHandle(
    handle: RegisteredSsisHandle,
    mode: SsisWorkspaceOpenMode,
    expectedReplaceEpoch: number,
    requestId?: string,
    options: { readonly isRestore?: boolean; readonly expectedUserOpenEpoch?: number } = {}
  ): Promise<SsisWorkspaceSnapshot> {
    const opKey = requestId ?? `open:${expectedReplaceEpoch}:${randomUUID()}`
    const startSolutionEpoch = this.solutionEpochs.get(handle.id) ?? 0
    const isSuperseded = (): boolean => (
      expectedReplaceEpoch !== this.replaceEpoch
      || (this.solutionEpochs.get(handle.id) ?? 0) !== startSolutionEpoch
      || (Boolean(options.isRestore) && (this.pendingUserOpens > 0 || (options.expectedUserOpenEpoch !== undefined && this.userOpenEpoch !== options.expectedUserOpenEpoch)))
    )
    if (isSuperseded()) {
      this.deps.registry.deleteHandles([handle.id])
      throw new SsisWorkspaceOpenSupersededError()
    }
    if (mode === 'add') {
      const dup = findOpenSolutionByPath(this.sessions, handle.canonicalPath, this.deps.registry.platform)
      if (dup) {
        this.deps.registry.deleteHandles([handle.id])
        this.activeSolutionId = dup.solutionId
        return { ...(await this.emitWorkspaceChanged()), alreadyOpen: true }
      }
      if (this.sessions.size >= ssisStudioLimits.maxOpenSolutions) {
        this.deps.registry.deleteHandles([handle.id])
        throw new SsisTooManySolutionsError(ssisStudioLimits.maxOpenSolutions)
      }
    }

    this.inFlightOpens.set(opKey, { opKey, mode, targetSolutionId: handle.id, isRestore: options.isRestore })
    try {
      const loaded = await this.loader.loadRegisteredHandle(handle, { opKey, isSuperseded })
      if (isSuperseded()) {
        await this.loader.rollbackPreCommit(loaded.createdProjectIds, loaded.createdHandleIds, loaded.record.solutionSessionId)
        throw new SsisWorkspaceOpenSupersededError()
      }

      if (mode === 'replace') {
        const priorSolutions = [...this.sessions.values()]
        this.activeSolutionId = loaded.record.solutionId
        await commitReplacementSolutions(
          priorSolutions,
          loaded.record,
          this.sessions,
          this.deps,
          this.secretStaging,
          this.requests.request.bind(this.requests)
        )
      } else {
        this.sessions.set(loaded.record.solutionId, loaded.record)
        this.activeSolutionId = loaded.record.solutionId
      }

      await this.hydrator.recordRecent(handle.canonicalPath, loaded.recentKind, loaded.recentVersion, loaded.recentProjectCount)
      return this.emitWorkspaceChanged()
    } finally {
      this.inFlightOpens.delete(opKey)
    }
  }

  private buildSnapshot(): Promise<SsisWorkspaceSnapshot> { return buildWorkspaceSnapshot(this.sessions, this.activeSolutionId, this.deps, this.installedBands) }
  private async emitWorkspaceChanged(): Promise<SsisWorkspaceSnapshot> {
    const snapshot = await this.buildSnapshot()
    this.deps.onWorkspaceChanged?.(snapshot)
    return snapshot
  }
}
