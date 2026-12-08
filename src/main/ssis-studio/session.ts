import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import { mapBounded } from '../async-pool'
import type { BackendState } from '../../shared/contracts'
import type { SsisStudioMainMethods } from '../../shared/ssis-studio/contracts'
import type { SsisHostState, SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type {
  BackendSsisProjectResult,
  SsisConnectionSummary,
  SsisCreatePackageInput,
  SsisCreateProjectInput,
  SsisDeletePackageInput,
  SsisDeletePackageResult,
  SsisDuplicatePackageInput,
  SsisHostStatusView,
  SsisLayoutNode,
  SsisPackageCrudResult,
  SsisPackageNode,
  SsisPickedFolder,
  SsisProjectSummary,
  SsisRecentView,
  SsisRenamePackageInput,
  SsisScriptNode,
  SsisSecretSlotKind,
  SsisSetEntryPointPackageInput,
  SsisSetSecretInput,
  SsisStudioBackendMethod,
  SsisTargetServerVersion,
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../shared/ssis-studio/contracts.ts'
import type {
  SsisEvaluateExpressionInput,
  SsisEvaluateExpressionResult,
  SsisPackageVariablesSnapshot,
  SsisProjectParamSaveItem,
  SsisProjectParamsSnapshot,
  SsisProjectParamView,
  SsisSavePackageVariablesInput,
  SsisSaveProjectParamsInput,
  SsisVariableSaveItem
} from '../../shared/ssis-studio/expressions.ts'
import type { SsisRecentKind, SsisRecentStore } from '../ssis-recent'
import type { SsisProjectVault } from '../ssis-project-vault'
import {
  canonicalPathHash,
  displayLocationOf,
  normalizeProjectKey,
  SsisPathViolationError,
  type ExternalProjectAuthorizationRequest,
  type RegisteredSsisHandle,
  type SsisWorkspaceRegistry
} from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'

export interface SsisBackendClient {
  request<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    options?: { onSent?: (id: number, generation: number) => void }
  ): Promise<SsisStudioMainMethods[M]['result']>
  cancel?(generation: number, id: number): void
  onState?(listener: (state: BackendState) => void): () => void
}

export interface SsisHostLifecycleClient {
  readonly supported: boolean
  readonly state: SsisHostState
  probe(targetBand?: SsisHostTargetBand): Promise<{
    readonly supported: boolean
    readonly bands?: readonly { readonly band: SsisHostTargetBand; readonly installed: boolean }[]
  }>
  reset(): Promise<void>
  onState(listener: (state: SsisHostState) => void): () => void
}

export interface SsisStudioSessionDeps {
  readonly backend: SsisBackendClient
  readonly registry: SsisWorkspaceRegistry
  readonly trust: SsisWorkspaceTrustStore
  readonly vault: SsisProjectVault
  readonly recent: SsisRecentStore
  readonly host?: SsisHostLifecycleClient
  readonly authorizeExternalProject: (request: ExternalProjectAuthorizationRequest) => Promise<boolean>
  readonly onWorkspaceChanged?: (snapshot: SsisWorkspaceSnapshot) => void
  readonly onRecentChanged?: (items: readonly SsisRecentView[]) => void
  readonly onConnectionSecretSet?: (projectId: string, ownerId: string, value: string) => void
  readonly onProjectSecretsCleared?: (projectId?: string) => void
  readonly getConnectionSecretEntries?: () => Iterable<readonly [projectId: string, ownerId: string, value: string]>
  /** Invoked whenever the active workspace is closed, replaced, or reset so sibling services stop runs and clear cached state. */
  readonly onWorkspaceClosed?: () => void | Promise<void>
  /** Invoked whenever a loaded project is unloaded or re-locked so its active runs and Roslyn sessions are stopped. */
  readonly onProjectUnloaded?: (projectId: string, packageIds: readonly string[]) => void | Promise<void>
}

interface ActiveProjectRecord {
  readonly handle: RegisteredSsisHandle
  readonly projectKey: string
  readonly relativePath: string
  name: string
  summary: SsisProjectSummary
}

interface ActiveWorkspaceState {
  kind: 'none' | 'solution' | 'project' | 'standalone'
  solutionId?: string
  solutionSessionId?: string
  canonicalRoot?: string
  canonicalPath?: string
  name: string
  displayLocation: string
  format?: 'sln' | 'slnx'
  startupProjectId?: string
  projects: Map<string, ActiveProjectRecord>
  standalonePackage?: SsisPackageNode
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand | undefined {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2022') return '16.0'
  if (version === 'SQLServer2025') return '17.0'
  return undefined
}

function mapHostState(host: SsisHostLifecycleClient | undefined, installedBands?: readonly SsisHostTargetBand[]): SsisHostStatusView {
  if (!host || !host.supported) {
    return { supported: false, status: 'unsupported' }
  }
  const state = host.state
  return {
    supported: true,
    status: state.status,
    ...('targetBand' in state && state.targetBand ? { targetBand: state.targetBand } : {}),
    ...('pid' in state && typeof state.pid === 'number' ? { pid: state.pid } : {}),
    ...(installedBands ? { installedBands } : {})
  }
}

function emptyWorkspaceState(): ActiveWorkspaceState {
  return {
    kind: 'none',
    name: '',
    displayLocation: '',
    projects: new Map()
  }
}

/**
 * Coordinates the active SSIS Studio workspace inside Electron Main:
 * - Translates opaque renderer IDs through `SsisWorkspaceRegistry`.
 * - Enforces exact-root trust via `SsisWorkspaceTrustStore` (newly opened roots default to Restricted Mode).
 * - Auto-unlocks password-protected projects silently from `SsisProjectVault` (`SecretCipher`) using `SensitiveMethods`
 *   frames only, keeps unlocked session passwords strictly in main memory, scrubs them on unload/close/reset/quit,
 *   and re-injects them strictly via `ssisStudio.unlockProject` if `Varia.Backend` restarts.
 * - Connects standby `SsisHostSupervisor` probe/lifecycle on open/close.
 */
export class SsisWorkspaceOpenSupersededError extends Error {
  readonly code = 'SSIS_OPEN_SUPERSEDED' as const
  constructor(message = 'Opening the SSIS workspace was superseded by a newer workspace request.') {
    super(message)
    this.name = 'SsisWorkspaceOpenSupersededError'
  }
}

interface StagedSecretSlot {
  readonly projectId: string
  readonly projectKey: string
  readonly slotKind: SsisSecretSlotKind
  readonly ownerId: string
  readonly secretName: string
  readonly buffer: Buffer
}

const MAX_CANCELLED_REQUEST_IDS = 1024

export class SsisStudioSessionService {
  private active: ActiveWorkspaceState = emptyWorkspaceState()
  private installedBands: readonly SsisHostTargetBand[] | undefined
  private readonly disposers: (() => void)[] = []
  private readonly inflight = new Map<string, Set<{ generation: number; id: number }>>()
  private readonly pendingCounts = new Map<string, number>()
  private readonly cancelHooks = new Map<string, Set<() => void>>()
  private readonly cancelledIds = new Set<string>()
  private readonly stagedSecrets = new Map<string, StagedSecretSlot>()
  private openEpoch = 0
  private pendingUserOpens = 0
  private activeOpenKey: string | undefined
  private workspaceOpQueue: Promise<void> = Promise.resolve()
  private rehydratePromise: Promise<void> | undefined
  private lastBackendGeneration = 0

  constructor(private readonly deps: SsisStudioSessionDeps) {
    if (deps.host) {
      this.disposers.push(deps.host.onState(() => {
        void this.emitWorkspaceChanged()
      }))
    }
    this.disposers.push(deps.recent.onDidChange(() => {
      this.deps.onRecentChanged?.(this.recentViews())
    }))
    if (deps.backend.onState) {
      this.disposers.push(deps.backend.onState(state => {
        if (state.status === 'ready') {
          const restarted = this.lastBackendGeneration > 0 && state.generation !== this.lastBackendGeneration
          this.lastBackendGeneration = state.generation
          if (restarted && this.active.kind !== 'none') {
            this.scheduleRehydrateAfterBackendRestart()
          }
        }
      }))
    }
  }

  async getWorkspace(): Promise<SsisWorkspaceSnapshot> {
    return this.buildSnapshot()
  }

  getActiveWorkspaceRoot(): string | undefined {
    return this.active.canonicalRoot
  }

  hasOpenWorkspace(): boolean {
    return this.active.kind !== 'none'
  }

  /** Returns the active SSIS workspace kind and canonical path for Hot Exit persistence (main-only; never sent to renderer). */
  getActiveSessionEntry(): { readonly kind: 'solution' | 'project' | 'standalone'; readonly path: string } | undefined {
    if (this.active.kind === 'none' || !this.active.canonicalPath) return undefined
    return { kind: this.active.kind, path: this.active.canonicalPath }
  }

  /** Validates and registers a saved Hot-Exit SSIS path without touching Varia.Backend (honors pathsRefused, symlink/UNC/ADS guards). */
  async prepareSessionRestoreHandle(
    kind: 'solution' | 'project' | 'standalone',
    savedPath: string
  ): Promise<RegisteredSsisHandle> {
    return this.deps.registry.registerFromRecent(kind, savedPath)
  }

  /** Opens a pre-validated Hot-Exit handle unless the user already opened or started opening another SSIS workspace first. */
  async openPreparedRestoreHandle(handle: RegisteredSsisHandle): Promise<SsisWorkspaceSnapshot | null> {
    const startEpoch = this.openEpoch
    return this.serializeWorkspaceOp(async () => {
      if (this.active.kind !== 'none' || this.openEpoch !== startEpoch || this.pendingUserOpens > 0) {
        this.deps.registry.deleteHandles([handle.id])
        return null
      }
      try {
        return await this.runOpenRegisteredHandle(handle, startEpoch)
      } catch (error) {
        if (error instanceof SsisWorkspaceOpenSupersededError) {
          return null
        }
        throw error
      }
    })
  }

  discardPreparedHandle(handleId: string): void {
    this.deps.registry.deleteHandles([handleId])
  }

  async listRecent(): Promise<readonly SsisRecentView[]> {
    await this.deps.recent.load()
    return this.recentViews()
  }

  async pinRecent(id: string, pinned: boolean): Promise<readonly SsisRecentView[]> {
    await this.deps.recent.setPinned(id, pinned)
    return this.recentViews()
  }

  async removeRecent(id: string): Promise<readonly SsisRecentView[]> {
    await this.deps.recent.remove(id)
    return this.recentViews()
  }

  async openRecent(id: string, requestId?: string): Promise<SsisWorkspaceSnapshot | null> {
    this.pendingUserOpens++
    try {
      const epoch = this.advanceOpenEpoch()
      await this.deps.recent.load()
      if (epoch !== this.openEpoch) throw new SsisWorkspaceOpenSupersededError()
      const entry = this.deps.recent.list().find(item => item.id === id)
      const path = this.deps.recent.pathOf(id)
      if (!entry || !path) return null
      const kind = entry.kind === 'sln' || entry.kind === 'slnx' ? 'solution' : entry.kind === 'dtproj' ? 'project' : 'standalone'
      const handle = await this.deps.registry.registerFromRecent(kind, path)
      return await this.openRegisteredHandle(handle, requestId, epoch)
    } finally {
      this.pendingUserOpens--
    }
  }

  /** Opens a `.sln`, `.slnx`, or `.dtproj` selected via an OS Open dialog. */
  async openFromDialogPath(selectedPath: string, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    this.pendingUserOpens++
    try {
      const epoch = this.advanceOpenEpoch()
      const ext = extname(selectedPath).toLowerCase()
      const kind = ext === '.sln' || ext === '.slnx' ? 'solution' : ext === '.dtproj' ? 'project' : 'standalone'
      const handle = await this.deps.registry.registerFromDialog(kind, selectedPath)
      return await this.openRegisteredHandle(handle, requestId, epoch)
    } finally {
      this.pendingUserOpens--
    }
  }

  async openStandaloneFromDialogPath(selectedPath: string, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    this.pendingUserOpens++
    try {
      const epoch = this.advanceOpenEpoch()
      const handle = await this.deps.registry.registerFromDialog('standalone', selectedPath)
      return await this.openRegisteredHandle(handle, requestId, epoch)
    } finally {
      this.pendingUserOpens--
    }
  }

  async registerPickedFolder(selectedDir: string): Promise<SsisPickedFolder> {
    const { locationId, canonicalRoot } = await this.deps.registry.registerFolderFromDialog(selectedDir)
    return { locationId, displayPath: displayLocationOf(canonicalRoot) }
  }

  resolvePickedFolder(locationId: string): string | undefined {
    return this.deps.registry.getPickedFolder(locationId)
  }

  async createProject(input: SsisCreateProjectInput): Promise<SsisWorkspaceSnapshot> {
    const needsPassword = input.protectionLevel === 'EncryptSensitiveWithPassword' || input.protectionLevel === 'EncryptAllWithPassword'

    if (input.mode === 'addToSolution') {
      return this.serializeWorkspaceOp(async () => {
        if (
          this.active.kind !== 'solution'
          || !this.active.canonicalRoot
          || !this.active.canonicalPath
          || !this.active.solutionSessionId
          || !this.active.solutionId
        ) {
          throw new Error('Open a solution before adding a project to it.')
        }
        const startEpoch = this.openEpoch
        const rootPath = this.active.canonicalRoot
        const solutionPath = this.active.canonicalPath
        const activeSessionId = this.active.solutionSessionId
        const activeSolutionId = this.active.solutionId
        const isCurrentSolution = (): boolean => (
          this.openEpoch === startEpoch
          && this.active.kind === 'solution'
          && this.active.solutionSessionId === activeSessionId
          && this.active.solutionId === activeSolutionId
        )

        const created = await this.requestBackend('ssisStudio.createProject', {
          solutionSessionId: activeSessionId,
          rootPath,
          solutionPath,
          projectName: input.projectName.trim(),
          deploymentModel: input.deploymentModel,
          targetServerVersion: input.targetServerVersion,
          protectionLevel: input.protectionLevel,
          cleanGitMode: input.cleanGitMode,
          ...(needsPassword && input.password ? { password: input.password } : {})
        }, input.requestId)

        const projectKey = normalizeProjectKey(created.projectGuid, created.projectPath, this.deps.registry.platform)
        let savedToVault = false
        if (needsPassword && input.password && input.rememberPassword) {
          try {
            await this.deps.vault.set({
              canonicalProjectPath: created.projectPath,
              projectKey,
              projectName: created.project.name
            }, input.password)
            savedToVault = true
          } catch {
            savedToVault = false
          }
        }

        if (!isCurrentSolution()) {
          throw new SsisWorkspaceOpenSupersededError()
        }

        const projHandle = await this.deps.registry.registerCreatedHandle(
          'project',
          rootPath,
          created.projectPath,
          { projectGuid: created.projectGuid, parentSolutionId: activeSolutionId }
        )
        const createdIds = new Set<string>([projHandle.id])
        try {
          if (!isCurrentSolution()) {
            throw new SsisWorkspaceOpenSupersededError()
          }
          const relPath = `${input.projectName.trim()}/${input.projectName.trim()}.dtproj`
          const trusted = await this.deps.trust.isTrusted(projHandle.canonicalRoot)
          if (!isCurrentSolution()) {
            throw new SsisWorkspaceOpenSupersededError()
          }
          const isStartup = this.active.startupProjectId === undefined
          const record: ActiveProjectRecord = {
            handle: projHandle,
            projectKey,
            relativePath: relPath,
            name: created.project.name,
            summary: {
              id: projHandle.id,
              name: created.project.name,
              projectKey,
              relativePath: relPath,
              isExternal: false,
              trusted,
              state: 'unloaded',
              vaultUnlocked: false,
              startup: isStartup,
              deploymentModel: created.project.deploymentModel,
              targetServerVersion: created.project.targetServerVersion,
              protectionLevel: created.project.protectionLevel,
              requiresPassword: created.project.requiresPassword,
              hasProjectParams: created.project.hasProjectParams,
              projectParamCount: created.project.projectParamCount,
              sensitiveParamCount: created.project.sensitiveParamCount,
              packages: [],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            }
          }
          const summary = await this.projectResultToSummary(record, created.project, {
            trusted,
            vaultUnlocked: savedToVault
          })
          for (const pkg of summary.packages) createdIds.add(pkg.id)
          for (const cm of summary.connectionManagers) createdIds.add(cm.id)
          for (const s of summary.externalScripts) createdIds.add(s.id)
          for (const l of summary.variaLayouts) createdIds.add(l.id)
          if (!isCurrentSolution()) {
            throw new SsisWorkspaceOpenSupersededError()
          }
          record.summary = summary
          if (this.active.startupProjectId === undefined) {
            this.active.startupProjectId = projHandle.id
          }
          this.active.projects.set(projHandle.id, record)
          if (needsPassword && input.password && !created.project.locked) {
            this.deps.vault.rememberSessionPassword(projHandle.id, input.password)
          }
        } catch (error) {
          this.deps.registry.deleteHandles(createdIds)
          throw error
        }

        if (this.active.canonicalPath && this.active.format) {
          await this.recordRecent(
            this.active.canonicalPath,
            this.active.format,
            this.active.projects.get(this.active.startupProjectId ?? '')?.summary.targetServerVersion,
            this.active.projects.size
          )
        }
        return this.emitWorkspaceChanged()
      })
    }

    if (!input.locationId) throw new Error('Choose a destination folder for the new solution.')
    const folder = this.deps.registry.getPickedFolder(input.locationId)
    if (!folder) throw new SsisPathViolationError('Selected destination folder is no longer registered. Pick a folder again.')
    const rootPath = folder
    const solutionName = input.solutionName?.trim() || input.projectName.trim()

    this.pendingUserOpens++
    try {
      const epoch = this.advanceOpenEpoch()
      const created = await this.requestBackend('ssisStudio.createProject', {
        rootPath,
        solutionName,
        projectName: input.projectName.trim(),
        deploymentModel: input.deploymentModel,
        targetServerVersion: input.targetServerVersion,
        protectionLevel: input.protectionLevel,
        cleanGitMode: input.cleanGitMode,
        ...(needsPassword && input.password ? { password: input.password } : {})
      }, input.requestId)

      const canonicalProjRoot = dirname(created.projectPath)
      const projectKey = normalizeProjectKey(created.projectGuid, created.projectPath, this.deps.registry.platform)
      let savedToVault = false

      if (needsPassword && input.password && input.rememberPassword) {
        try {
          await this.deps.vault.set({
            canonicalProjectPath: created.projectPath,
            projectKey,
            projectName: created.project.name
          }, input.password)
          savedToVault = true
        } catch {
          savedToVault = false
        }
      }

      // Close the transient creation session before opening the newly created solution/project cleanly.
      await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: created.solutionSessionId }).catch(() => {})
      if (epoch !== this.openEpoch) {
        throw new SsisWorkspaceOpenSupersededError()
      }

      if (created.solutionPath) {
        const handle = await this.deps.registry.registerCreatedHandle('solution', dirname(created.solutionPath), created.solutionPath)
        if (epoch !== this.openEpoch) {
          this.deps.registry.deleteHandles([handle.id])
          throw new SsisWorkspaceOpenSupersededError()
        }
        return await this.serializeWorkspaceOp(async () => {
          const snapshot = await this.runOpenRegisteredHandle(handle, epoch, input.requestId)
          if (needsPassword && input.password && epoch === this.openEpoch) {
            const committedSessionId = this.active.solutionSessionId
            const match = [...this.active.projects.values()].find(p => p.projectKey === projectKey)
            if (match && match.summary.state === 'locked' && committedSessionId) {
              await this.unlockSingleProject(match, input.password, savedToVault, committedSessionId, input.requestId)
              if (epoch !== this.openEpoch || this.active.solutionSessionId !== committedSessionId) {
                this.deps.vault.scrubProjectSession(match.handle.id)
                return snapshot
              }
              return this.emitWorkspaceChanged()
            }
          }
          return snapshot
        })
      }

      const projHandle = await this.deps.registry.registerCreatedHandle('project', canonicalProjRoot, created.projectPath, {
        projectGuid: created.projectGuid
      })
      if (epoch !== this.openEpoch) {
        this.deps.registry.deleteHandles([projHandle.id])
        throw new SsisWorkspaceOpenSupersededError()
      }
      return await this.openRegisteredHandle(projHandle, input.requestId, epoch)
    } finally {
      this.pendingUserOpens--
    }
  }

  async closeSolution(): Promise<SsisWorkspaceSnapshot> {
    const epoch = this.advanceOpenEpoch()
    return this.serializeWorkspaceOp(async () => {
      if (epoch !== this.openEpoch) {
        return this.buildSnapshot()
      }
      const sessionId = this.active.solutionSessionId
      this.deps.vault.scrubAllSessions()
      this.scrubAllStagedSecrets()
      this.deps.onProjectSecretsCleared?.()
      this.deps.registry.clearWorkspaceHandles()
      this.active = emptyWorkspaceState()
      await Promise.resolve(this.deps.onWorkspaceClosed?.()).catch(() => {})

      if (sessionId) {
        await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: sessionId }).catch(() => {})
      }
      // Return standby Windows host to 0 MB when no solution is open.
      if (this.deps.host?.supported) {
        await this.deps.host.reset().catch(() => {})
      }
      return this.emitWorkspaceChanged()
    })
  }

  async loadProject(projectId: string, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    const record = this.requireProject(projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No solution session is active.')

    const loaded = await this.requestBackend('ssisStudio.loadProject', {
      solutionSessionId: sessionId,
      rootPath: record.handle.canonicalRoot,
      projectPath: record.handle.canonicalPath,
      projectKey: record.projectKey
    }, requestId)
    await this.applyLoadedProject(record, loaded, { allowVaultAutoUnlock: true, requestId })
    return this.emitWorkspaceChanged()
  }

  async unloadProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    const record = this.requireProject(projectId)
    const packageIds = record.summary.packages.map(pkg => pkg.id)
    this.deps.vault.scrubProjectSession(projectId)
    this.scrubStagedSecretsForProject(projectId)
    this.deps.onProjectSecretsCleared?.(projectId)
    await Promise.resolve(this.deps.onProjectUnloaded?.(projectId, packageIds)).catch(() => {})
    if (this.active.solutionSessionId) {
      await this.requestBackend('ssisStudio.unloadProject', {
        solutionSessionId: this.active.solutionSessionId,
        projectKey: record.projectKey
      }).catch(() => {})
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
    return this.emitWorkspaceChanged()
  }

  async unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> {
    const target = this.requireProject(input.projectId)
    const unlockedProjectIds: string[] = []
    const failedProjectIds: string[] = []
    let savedToVault = false
    let warning: string | undefined

    await this.unlockSingleProject(target, input.password, false, undefined, input.requestId)
    unlockedProjectIds.push(target.handle.id)

    if (input.rememberInVault) {
      try {
        await this.deps.vault.set({
          canonicalProjectPath: target.handle.canonicalPath,
          projectKey: target.projectKey,
          projectName: target.name
        }, input.password)
        savedToVault = true
        target.summary = { ...target.summary, vaultUnlocked: true }
      } catch (error) {
        warning = error instanceof Error ? error.message : 'The project unlocked, but the password could not be saved.'
      }
    }

    if (input.tryOtherLocked) {
      const others = [...this.active.projects.values()].filter(
        project => project.handle.id !== target.handle.id && project.summary.state === 'locked'
      )
      for (const other of others) {
        try {
          await this.unlockSingleProject(other, input.password, false, undefined, input.requestId)
          unlockedProjectIds.push(other.handle.id)
          if (input.rememberInVault) {
            await this.deps.vault.set({
              canonicalProjectPath: other.handle.canonicalPath,
              projectKey: other.projectKey,
              projectName: other.name
            }, input.password).then(() => {
              other.summary = { ...other.summary, vaultUnlocked: true }
            }, () => {})
          }
        } catch {
          failedProjectIds.push(other.handle.id)
        }
      }
    }

    const workspace = await this.emitWorkspaceChanged()
    return {
      workspace,
      unlockedProjectIds,
      failedProjectIds,
      savedToVault,
      ...(warning ? { warning } : {})
    }
  }

  async setStartupProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    this.requireProject(projectId)
    this.active.startupProjectId = projectId
    for (const [id, rec] of this.active.projects) {
      rec.summary = { ...rec.summary, startup: id === projectId }
    }
    return this.emitWorkspaceChanged()
  }

  async trustWorkspace(projectId?: string): Promise<SsisWorkspaceSnapshot> {
    const root = projectId
      ? this.requireProject(projectId).handle.canonicalRoot
      : this.active.canonicalRoot
    if (!root) throw new Error('No SSIS workspace is currently open.')
    await this.deps.trust.trust(root)
    await this.refreshTrustStates()
    return this.emitWorkspaceChanged()
  }

  async revokeTrust(projectId?: string): Promise<SsisWorkspaceSnapshot> {
    const root = projectId
      ? this.requireProject(projectId).handle.canonicalRoot
      : this.active.canonicalRoot
    if (!root) throw new Error('No SSIS workspace is currently open.')
    await this.deps.trust.revoke(root)
    await this.refreshTrustStates()
    return this.emitWorkspaceChanged()
  }

  async listVault(): Promise<SsisVaultListResult> {
    return this.deps.vault.list()
  }

  async forgetProjectPassword(entryId: string): Promise<SsisWorkspaceSnapshot> {
    const removed = await this.deps.vault.forgetById(entryId)
    if (removed) {
      for (const rec of this.active.projects.values()) {
        const hash = canonicalPathHash(rec.handle.canonicalPath, this.deps.registry.platform)
        if (rec.projectKey === removed.projectKey && hash === removed.pathHash) {
          const packageIds = rec.summary.packages.map(pkg => pkg.id)
          this.deps.vault.scrubProjectSession(rec.handle.id)
          this.scrubStagedSecretsForProject(rec.handle.id)
          this.deps.onProjectSecretsCleared?.(rec.handle.id)
          await Promise.resolve(this.deps.onProjectUnloaded?.(rec.handle.id, packageIds)).catch(() => {})
          if (this.active.solutionSessionId) {
            await this.requestBackend('ssisStudio.unloadProject', {
              solutionSessionId: this.active.solutionSessionId,
              projectKey: rec.projectKey
            }).catch(() => {})
          }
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
      }
    }
    return this.emitWorkspaceChanged()
  }

  async clearVault(): Promise<SsisWorkspaceSnapshot> {
    await this.deps.vault.clear()
    for (const rec of this.active.projects.values()) {
      if (rec.summary.vaultUnlocked) {
        const packageIds = rec.summary.packages.map(pkg => pkg.id)
        this.deps.vault.scrubProjectSession(rec.handle.id)
        this.scrubStagedSecretsForProject(rec.handle.id)
        this.deps.onProjectSecretsCleared?.(rec.handle.id)
        await Promise.resolve(this.deps.onProjectUnloaded?.(rec.handle.id, packageIds)).catch(() => {})
        if (this.active.solutionSessionId) {
          await this.requestBackend('ssisStudio.unloadProject', {
            solutionSessionId: this.active.solutionSessionId,
            projectKey: rec.projectKey
          }).catch(() => {})
        }
        rec.summary = {
          ...rec.summary,
          state: rec.summary.requiresPassword ? 'locked' : rec.summary.state,
          vaultUnlocked: false,
          ...(rec.summary.requiresPassword ? { packages: [], connectionManagers: [], externalScripts: [], variaLayouts: [] } : {})
        }
      }
    }
    return this.emitWorkspaceChanged()
  }

  async probeHost(): Promise<SsisHostStatusView> {
    if (!this.deps.host?.supported) {
      return { supported: false, status: 'unsupported' }
    }
    const startup = this.active.startupProjectId ? this.active.projects.get(this.active.startupProjectId) : undefined
    const targetBand = targetBandFor(startup?.summary.targetServerVersion)
    const probed = await this.deps.host.probe(targetBand)
    if (probed.supported && probed.bands) {
      this.installedBands = probed.bands.filter(b => b.installed).map(b => b.band)
    }
    const view = mapHostState(this.deps.host, this.installedBands)
    void this.emitWorkspaceChanged()
    return view
  }

  async setSecret(input: SsisSetSecretInput): Promise<{ readonly stored: boolean }> {
    const ctx = this.resolveConnectionProject(input.projectId)
    const stored = await this.requestBackend('ssisStudio.setSecret', {
      solutionSessionId: ctx.solutionSessionId,
      projectKey: ctx.projectKey,
      slotKind: input.slotKind,
      ownerId: input.ownerId,
      secretName: input.secretName,
      value: input.value
    }, input.requestId)
    if (stored.stored) {
      this.rememberStagedSecret(ctx.projectId, ctx.projectKey, input.slotKind, input.ownerId, input.secretName, input.value)
      if (input.slotKind === 'connectionPassword') {
        this.deps.onConnectionSecretSet?.(input.projectId, input.ownerId, input.value)
      }
    }
    return stored
  }

  clearStagedSecret(projectId: string, slotKind: SsisSecretSlotKind, ownerId: string, secretName?: string): void {
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (
        slot.projectId === projectId
        && slot.slotKind === slotKind
        && slot.ownerId === ownerId
        && (secretName === undefined || slot.secretName === secretName)
      ) {
        slot.buffer.fill(0)
        this.stagedSecrets.delete(key)
      }
    }
  }

  rekeyStagedSecret(projectId: string, slotKind: SsisSecretSlotKind, oldOwnerId: string, newOwnerId: string): void {
    if (oldOwnerId === newOwnerId) return
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === projectId && slot.slotKind === slotKind && slot.ownerId === oldOwnerId) {
        const nextKey = `${projectId}\0${slotKind}\0${newOwnerId}\0${slot.secretName}`
        const existingNext = this.stagedSecrets.get(nextKey)
        if (existingNext) {
          existingNext.buffer.fill(0)
          this.stagedSecrets.delete(nextKey)
        }
        this.stagedSecrets.delete(key)
        this.stagedSecrets.set(nextKey, {
          ...slot,
          ownerId: newOwnerId
        })
      }
    }
  }

  private rememberStagedSecret(
    projectId: string,
    projectKey: string,
    slotKind: SsisSecretSlotKind,
    ownerId: string,
    secretName: string,
    value: string
  ): void {
    const key = `${projectId}\0${slotKind}\0${ownerId}\0${secretName}`
    const existing = this.stagedSecrets.get(key)
    if (existing) {
      existing.buffer.fill(0)
      this.stagedSecrets.delete(key)
    }
    if (value.length > 0) {
      this.stagedSecrets.set(key, {
        projectId,
        projectKey,
        slotKind,
        ownerId,
        secretName,
        buffer: Buffer.from(value, 'utf8')
      })
    }
  }

  private scrubStagedSecretsForProject(projectId: string): void {
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === projectId) {
        slot.buffer.fill(0)
        this.stagedSecrets.delete(key)
      }
    }
  }

  private scrubAllStagedSecrets(): void {
    for (const slot of this.stagedSecrets.values()) {
      slot.buffer.fill(0)
    }
    this.stagedSecrets.clear()
  }

  /** Read-only workspace project/standalone context used by sibling main-process SSIS Studio services (PR 2C). */
  resolveConnectionProject(projectId: string): {
    readonly solutionSessionId: string
    readonly projectId: string
    readonly projectName: string
    readonly projectKey: string
    readonly canonicalRoot: string
    readonly canonicalPath: string
    readonly isStandalone: boolean
    readonly targetServerVersion?: SsisTargetServerVersion
    readonly packages: readonly SsisPackageNode[]
  } {
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')

    if (this.active.kind === 'standalone' && this.active.standalonePackage && this.active.canonicalRoot && this.active.canonicalPath) {
      if (projectId === this.active.solutionId || projectId === this.active.standalonePackage.id) {
        return {
          solutionSessionId: sessionId,
          projectId: this.active.standalonePackage.id,
          projectName: this.active.standalonePackage.name,
          projectKey: `standalone:${canonicalPathHash(this.active.canonicalPath, this.deps.registry.platform)}`,
          canonicalRoot: this.active.canonicalRoot,
          canonicalPath: this.active.canonicalPath,
          isStandalone: true,
          packages: [this.active.standalonePackage]
        }
      }
    }

    const rec = this.requireProject(projectId)
    return {
      solutionSessionId: sessionId,
      projectId: rec.handle.id,
      projectName: rec.name,
      projectKey: rec.projectKey,
      canonicalRoot: rec.handle.canonicalRoot,
      canonicalPath: rec.handle.canonicalPath,
      isStandalone: false,
      targetServerVersion: rec.summary.targetServerVersion,
      packages: rec.summary.packages
    }
  }

  /** Reloads a project's Solution Explorer metadata after connection manager edits without churning existing file handles. */
  async refreshProjectSummary(projectId: string): Promise<void> {
    const rec = this.active.projects.get(projectId)
    const sessionId = this.active.solutionSessionId
    if (!rec || !sessionId || rec.summary.state !== 'loaded') return
    const prev = rec.summary
    const refreshed = await this.requestBackend('ssisStudio.openProject', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey
    })
    const trusted = await this.deps.trust.isTrusted(rec.handle.canonicalRoot)
    const keyOf = (rel: string) => {
      const norm = rel.replaceAll('\\', '/')
      return this.deps.registry.platform === 'linux' ? norm : norm.toLowerCase()
    }
    const prevPkgIds = new Map(prev.packages.map(p => [keyOf(p.relativePath), p.id]))
    const prevCmIds = new Map(prev.connectionManagers.map(c => [keyOf(c.relativePath), c.id]))
    const prevScriptIds = new Map(prev.externalScripts.map(s => [keyOf(s.relativePath), s.id]))
    const prevLayoutIds = new Map(prev.variaLayouts.map(l => [keyOf(l.relativePath), l.id]))

    const packages: SsisPackageNode[] = []
    for (const pkg of refreshed.packages) {
      const existingId = prevPkgIds.get(keyOf(pkg.relativePath))
      const id = existingId && this.deps.registry.get(existingId)
        ? existingId
        : (await this.deps.registry.registerContainedFile(rec.handle.id, pkg.relativePath).catch(() => null))?.id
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
      const existingId = prevCmIds.get(keyOf(conn.relativePath))
      const id = existingId && this.deps.registry.get(existingId)
        ? existingId
        : (await this.deps.registry.registerContainedFile(rec.handle.id, conn.relativePath).catch(() => null))?.id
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
      if (!id) {
        const resolvedHandle = await this.registerExternalScriptHandle(rec.handle, script.relativePath)
        id = resolvedHandle?.id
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
      const existingId = prevLayoutIds.get(keyOf(layout.relativePath))
      const id = existingId && this.deps.registry.get(existingId)
        ? existingId
        : (await this.deps.registry.registerContainedFile(rec.handle.id, layout.relativePath).catch(() => null))?.id
      if (!id) continue
      variaLayouts.push({ id, name: layout.name, relativePath: layout.relativePath })
    }

    rec.summary = {
      ...prev,
      name: refreshed.name,
      trusted,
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
    await this.emitWorkspaceChanged()
  }

  async refreshProject(projectId: string): Promise<SsisWorkspaceSnapshot> {
    this.requireProject(projectId)
    await this.refreshProjectSummary(projectId)
    return this.buildSnapshot()
  }

  async createPackage(input: SsisCreatePackageInput): Promise<SsisPackageCrudResult> {
    const rec = this.requireProject(input.projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before creating packages.`)
    const created = await this.requestBackend('ssisStudio.createPackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packageName: input.packageName,
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {})
    }, input.requestId)
    await this.refreshProjectSummary(rec.handle.id)
    const workspace = await this.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === created.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Created package "${created.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async addExistingPackageFromDialogPath(projectId: string, sourcePackagePath: string, requestId?: string): Promise<SsisPackageCrudResult> {
    const rec = this.requireProject(projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before adding packages.`)
    const added = await this.requestBackend('ssisStudio.addExistingPackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      sourcePackagePath
    }, requestId)
    await this.refreshProjectSummary(rec.handle.id)
    const workspace = await this.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === added.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Added package "${added.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async renamePackage(input: SsisRenamePackageInput): Promise<SsisPackageCrudResult> {
    const rec = this.requireProject(input.projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before renaming packages.`)
    const target = this.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    const renamed = await this.requestBackend('ssisStudio.renamePackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath,
      newName: input.newName
    }, input.requestId)
    if (target.relativePath.replaceAll('\\', '/').toLowerCase() !== renamed.relativePath.replaceAll('\\', '/').toLowerCase()) {
      this.deps.registry.deleteHandles([input.packageId])
    }
    await this.refreshProjectSummary(rec.handle.id)
    const workspace = await this.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === renamed.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Renamed package "${renamed.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name, oldPackageId: input.packageId }
  }

  async duplicatePackage(input: SsisDuplicatePackageInput): Promise<SsisPackageCrudResult> {
    const rec = this.requireProject(input.projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before duplicating packages.`)
    const target = this.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    const duplicated = await this.requestBackend('ssisStudio.duplicatePackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath,
      ...(input.newName ? { newName: input.newName } : {})
    }, input.requestId)
    await this.refreshProjectSummary(rec.handle.id)
    const workspace = await this.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === duplicated.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Duplicated package "${duplicated.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async deletePackage(input: SsisDeletePackageInput): Promise<SsisDeletePackageResult> {
    const rec = this.requireProject(input.projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before deleting packages.`)
    const target = this.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    await this.requestBackend('ssisStudio.deletePackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath
    }, input.requestId)
    this.deps.registry.deleteHandles([input.packageId])
    await this.refreshProjectSummary(rec.handle.id)
    const workspace = await this.buildSnapshot()
    return { workspace, deletedPackageId: input.packageId }
  }

  async setEntryPointPackage(input: SsisSetEntryPointPackageInput): Promise<SsisWorkspaceSnapshot> {
    const rec = this.requireProject(input.projectId)
    const sessionId = this.active.solutionSessionId
    if (!sessionId) throw new Error('No SSIS workspace session is active.')
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before updating the entry point.`)
    const target = this.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    await this.requestBackend('ssisStudio.setEntryPointPackage', {
      solutionSessionId: sessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath
    }, input.requestId)
    await this.refreshProjectSummary(rec.handle.id)
    return this.buildSnapshot()
  }

  /** Read-only workspace targets snapshot used by SSIS Studio Solution Search & Find All References (PR 7C). */
  resolveSearchWorkspace(): {
    readonly solutionSessionId: string
    readonly projects: readonly {
      readonly projectId: string
      readonly projectKey: string
      readonly projectName: string
      readonly rootPath: string
      readonly projectPath: string
      readonly locked: boolean
      readonly unloaded: boolean
      readonly packages: readonly SsisPackageNode[]
      readonly externalScripts: readonly SsisScriptNode[]
    }[]
    readonly standalonePackage?: {
      readonly packageId: string
      readonly packageName: string
      readonly rootPath: string
      readonly packagePath: string
      readonly relativePath: string
      readonly locked: boolean
    }
  } | null {
    const sessionId = this.active.solutionSessionId
    if (!sessionId || this.active.kind === 'none') return null

    if (this.active.kind === 'standalone' && this.active.standalonePackage && this.active.canonicalRoot && this.active.canonicalPath) {
      return {
        solutionSessionId: sessionId,
        projects: [],
        standalonePackage: {
          packageId: this.active.standalonePackage.id,
          packageName: this.active.standalonePackage.name,
          rootPath: this.active.canonicalRoot,
          packagePath: this.active.canonicalPath,
          relativePath: this.active.standalonePackage.relativePath,
          locked: false
        }
      }
    }

    const projects = [...this.active.projects.values()].map(rec => ({
      projectId: rec.handle.id,
      projectKey: rec.projectKey,
      projectName: rec.name,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      locked: rec.summary.state === 'locked',
      unloaded: rec.summary.state === 'unloaded' || rec.summary.state === 'error',
      packages: rec.summary.packages,
      externalScripts: rec.summary.externalScripts
    }))

    return { solutionSessionId: sessionId, projects }
  }

  /** Routes a modular SSIS Studio backend request through this session's `requestId` cancellation tracker. */
  requestTrackedBackend<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    requestId?: string
  ): Promise<SsisStudioMainMethods[M]['result']> {
    return this.requestBackend(method, params, requestId)
  }

  async getProjectParams(projectId: string, requestId?: string): Promise<SsisProjectParamsSnapshot> {
    const rec = this.requireProject(projectId)
    if (!this.active.solutionSessionId) throw new Error('No SSIS workspace session is active.')
    return this.requestBackend('ssisStudio.getProjectParams', {
      solutionSessionId: this.active.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey
    }, requestId)
  }

  async saveProjectParams(input: SsisSaveProjectParamsInput): Promise<SsisProjectParamsSnapshot> {
    const rec = this.requireProject(input.projectId)
    if (!this.active.solutionSessionId) throw new Error('No SSIS workspace session is active.')
    const saved = await this.requestBackend('ssisStudio.saveProjectParams', {
      solutionSessionId: this.active.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
      parameters: input.parameters
    }, input.requestId)
    this.reconcileProjectParamSecretsAfterSave(rec.handle.id, input.parameters, saved.parameters)
    rec.summary = {
      ...rec.summary,
      hasProjectParams: true,
      protectionLevel: saved.protectionLevel,
      requiresPassword: saved.requiresPassword,
      projectParamCount: saved.parameters.length,
      sensitiveParamCount: saved.parameters.filter(p => p.sensitive).length
    }
    void this.emitWorkspaceChanged()
    return saved
  }

  async getPackageVariables(input: { readonly projectId?: string; readonly packageId: string; readonly requestId?: string }): Promise<SsisPackageVariablesSnapshot> {
    if (!this.active.solutionSessionId) throw new Error('No SSIS workspace session is active.')
    const target = this.resolveScopedPackageTarget(input.projectId, input.packageId)
    return this.requestBackend('ssisStudio.getPackageVariables', {
      solutionSessionId: this.active.solutionSessionId,
      rootPath: target.rootPath,
      packagePath: target.packagePath,
      ...(target.projectPath ? { projectPath: target.projectPath } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {})
    }, input.requestId)
  }

  async savePackageVariables(input: SsisSavePackageVariablesInput): Promise<SsisPackageVariablesSnapshot> {
    if (!this.active.solutionSessionId) throw new Error('No SSIS workspace session is active.')
    const target = this.resolveScopedPackageTarget(input.projectId, input.packageId)
    const saved = await this.requestBackend('ssisStudio.savePackageVariables', {
      solutionSessionId: this.active.solutionSessionId,
      rootPath: target.rootPath,
      packagePath: target.packagePath,
      ...(target.projectPath ? { projectPath: target.projectPath } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      variables: input.variables
    }, input.requestId)
    this.reconcilePackageVariableSecretsAfterSave(target.ownerProjectId, input.variables, saved)
    return saved
  }

  async evaluateExpression(input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> {
    const sessionId = this.active.solutionSessionId ?? 'ephemeral-expr'
    let rootPath: string | undefined
    let packagePath: string | undefined
    let projectPath: string | undefined
    let projectKey: string | undefined

    if (input.packageId) {
      const target = this.resolveScopedPackageTarget(input.projectId, input.packageId)
      rootPath = target.rootPath
      packagePath = target.packagePath
      projectPath = target.projectPath
      projectKey = target.projectKey
    } else if (input.projectId) {
      const rec = this.requireProject(input.projectId)
      rootPath = rec.handle.canonicalRoot
      projectPath = rec.handle.canonicalPath
      projectKey = rec.projectKey
    }

    return this.requestBackend('ssisStudio.evaluateExpression', {
      solutionSessionId: sessionId,
      expression: input.expression,
      ...(rootPath ? { rootPath } : {}),
      ...(packagePath ? { packagePath } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(projectKey ? { projectKey } : {}),
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.overrides ? { overrides: input.overrides } : {})
    }, input.requestId)
  }

  private resolveScopedPackageTarget(projectId: string | undefined, packageId: string): {
    readonly ownerProjectId: string
    readonly rootPath: string
    readonly packagePath: string
    readonly projectPath?: string
    readonly projectKey?: string
  } {
    if (this.active.kind === 'standalone' && this.active.standalonePackage?.id === packageId
      && this.active.canonicalRoot && this.active.canonicalPath) {
      return { ownerProjectId: this.active.standalonePackage.id, rootPath: this.active.canonicalRoot, packagePath: this.active.canonicalPath }
    }
    if (projectId) {
      const rec = this.requireProject(projectId)
      if (!rec.summary.packages.some(p => p.id === packageId)) {
        throw new SsisPathViolationError('Package handle does not belong to the specified project.')
      }
      const pkgHandle = this.deps.registry.get(packageId)
      if (!pkgHandle) throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
      return {
        ownerProjectId: rec.handle.id,
        rootPath: rec.handle.canonicalRoot,
        packagePath: pkgHandle.canonicalPath,
        projectPath: rec.handle.canonicalPath,
        projectKey: rec.projectKey
      }
    }
    for (const rec of this.active.projects.values()) {
      if (rec.summary.packages.some(p => p.id === packageId)) {
        const pkgHandle = this.deps.registry.get(packageId)
        if (!pkgHandle) break
        return {
          ownerProjectId: rec.handle.id,
          rootPath: rec.handle.canonicalRoot,
          packagePath: pkgHandle.canonicalPath,
          projectPath: rec.handle.canonicalPath,
          projectKey: rec.projectKey
        }
      }
    }
    throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
  }

  private markCancelledId(requestId: string): void {
    this.cancelledIds.add(requestId)
    if (this.cancelledIds.size > MAX_CANCELLED_REQUEST_IDS) {
      const oldest = this.cancelledIds.keys().next().value
      if (oldest !== undefined) this.cancelledIds.delete(oldest)
    }
  }

  /** Registers an auxiliary cancel hook (e.g. `ScriptBuildRunner.cancel`) bound to an IPC `requestId`. */
  registerCancelHook(requestId: string, hook: () => void): () => void {
    if (this.cancelledIds.has(requestId)) {
      try { hook() } catch { /* ignore */ }
      return () => {}
    }
    let hooks = this.cancelHooks.get(requestId)
    if (!hooks) {
      hooks = new Set()
      this.cancelHooks.set(requestId, hooks)
    }
    hooks.add(hook)
    return () => {
      const set = this.cancelHooks.get(requestId)
      if (!set) return
      set.delete(hook)
      if (set.size === 0) this.cancelHooks.delete(requestId)
    }
  }

  isRequestCancelled(requestId: string | undefined): boolean {
    return Boolean(requestId && this.cancelledIds.has(requestId))
  }

  cancel(requestIds: readonly string[]): { readonly cancelled: number } {
    let cancelled = 0
    for (const requestId of requestIds) {
      const entries = this.inflight.get(requestId)
      if (entries && entries.size > 0) {
        for (const entry of entries) {
          this.deps.backend.cancel?.(entry.generation, entry.id)
          cancelled++
        }
        this.inflight.delete(requestId)
      }
      const hooks = this.cancelHooks.get(requestId)
      if (hooks && hooks.size > 0) {
        this.cancelHooks.delete(requestId)
        for (const hook of hooks) {
          try { hook() } catch { /* ignore */ }
          cancelled++
        }
      }
      this.markCancelledId(requestId)
    }
    return { cancelled }
  }

  /** Called on renderer reload/crash or will-quit: scrubs all main-memory session passwords and handles. */
  reset(): void {
    this.advanceOpenEpoch()
    this.deps.vault.scrubAllSessions()
    this.scrubAllStagedSecrets()
    this.deps.onProjectSecretsCleared?.()
    this.deps.onWorkspaceClosed?.()
    this.deps.registry.clearAll()
    for (const entries of this.inflight.values()) {
      for (const entry of entries) {
        this.deps.backend.cancel?.(entry.generation, entry.id)
      }
    }
    this.inflight.clear()
    for (const hooks of this.cancelHooks.values()) {
      for (const hook of hooks) {
        try { hook() } catch { /* ignore */ }
      }
    }
    this.cancelHooks.clear()
    this.cancelledIds.clear()
    const sessionId = this.active.solutionSessionId
    this.active = emptyWorkspaceState()
    if (sessionId) {
      void this.deps.backend.request('ssisStudio.closeSolution', { solutionSessionId: sessionId }).catch(() => {})
    }
  }

  dispose(): void {
    this.reset()
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  /** Resolves an opaque package handle ID strictly through `SsisWorkspaceRegistry` (never accepts renderer FS paths). */
  resolvePackageTarget(packageId: string): {
    readonly packageId: string
    readonly projectId?: string
    readonly projectKey?: string
    readonly solutionSessionId?: string
    readonly canonicalRoot: string
    readonly canonicalPath: string
    readonly relativePath: string
    readonly targetServerVersion?: SsisTargetServerVersion
  } {
    const handle = this.deps.registry.get(packageId)
    if (!handle || (handle.kind !== 'file' && handle.kind !== 'standalone')) {
      throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
    }
    if (this.active.standalonePackage?.id === packageId) {
      return {
        packageId,
        ...(this.active.solutionSessionId ? { solutionSessionId: this.active.solutionSessionId } : {}),
        canonicalRoot: handle.canonicalRoot,
        canonicalPath: handle.canonicalPath,
        relativePath: this.active.standalonePackage.relativePath
      }
    }
    for (const rec of this.active.projects.values()) {
      const pkg = rec.summary.packages.find(item => item.id === packageId)
      if (pkg) {
        if (rec.summary.state !== 'loaded') {
          throw new Error(`Project "${rec.name}" must be loaded and unlocked before opening packages.`)
        }
        return {
          packageId,
          projectId: rec.handle.id,
          projectKey: rec.projectKey,
          ...(this.active.solutionSessionId ? { solutionSessionId: this.active.solutionSessionId } : {}),
          canonicalRoot: handle.canonicalRoot,
          canonicalPath: handle.canonicalPath,
          relativePath: pkg.relativePath,
          targetServerVersion: rec.summary.targetServerVersion
        }
      }
    }
    throw new SsisPathViolationError('Package does not belong to the active SSIS workspace.')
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
    readonly targetServerVersion?: SsisTargetServerVersion
  } {
    const target = this.resolvePackageTarget(packageId)
    if (this.active.kind === 'standalone' && this.active.standalonePackage?.id === packageId) {
      if (projectId && projectId !== this.active.solutionId && projectId !== this.active.standalonePackage.id) {
        throw new SsisPathViolationError('Package handle does not belong to the specified standalone package.')
      }
      return {
        rootPath: target.canonicalRoot,
        packagePath: target.canonicalPath,
        isStandalone: true,
        projectId: this.active.standalonePackage.id,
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
    if (projectId && this.active.projects.has(projectId)) {
      await this.refreshProjectSummary(projectId)
      return
    }
    if (this.active.kind === 'standalone') {
      await this.emitWorkspaceChanged()
    }
  }

  /** Returns the main-memory unlocked project password if available (never sent to renderer). */
  getUnlockedProjectPassword(projectId: string): string | undefined {
    return this.deps.vault.getSessionPassword(projectId)
  }

  /** Updates cached package counts/sidecar flags in memory and broadcasts workspace snapshot. */
  updatePackageMetadata(packageId: string, patch: { readonly executableCount?: number; readonly hasLayoutSidecar?: boolean }): void {
    let changed = false
    if (this.active.standalonePackage?.id === packageId) {
      const cur = this.active.standalonePackage
      const next = { ...cur, ...patch }
      if (next.executableCount !== cur.executableCount || next.hasLayoutSidecar !== cur.hasLayoutSidecar) {
        this.active.standalonePackage = next
        changed = true
      }
    } else {
      for (const rec of this.active.projects.values()) {
        const index = rec.summary.packages.findIndex(item => item.id === packageId)
        if (index < 0) continue
        const cur = rec.summary.packages[index]
        const next = { ...cur, ...patch }
        if (next.executableCount !== cur.executableCount || next.hasLayoutSidecar !== cur.hasLayoutSidecar) {
          const packages = [...rec.summary.packages]
          packages[index] = next
          rec.summary = { ...rec.summary, packages }
          changed = true
        }
        break
      }
    }
    if (changed) void this.emitWorkspaceChanged()
  }

  /** Modular entry point for sibling SSIS Studio main handlers (`graph.ts`, etc.) to call tracked backend RPCs. */
  invokeBackend<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    requestId?: string
  ): Promise<SsisStudioMainMethods[M]['result']> {
    return this.requestBackend(method, params, requestId)
  }

  private async requestBackend<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    requestId?: string,
    internalOptions?: { readonly bypassRehydrateWait?: boolean }
  ): Promise<SsisStudioMainMethods[M]['result']> {
    while (!internalOptions?.bypassRehydrateWait && this.rehydratePromise) {
      await this.rehydratePromise
    }
    const key = requestId ?? randomUUID()
    let tracked: { generation: number; id: number } | undefined
    if (requestId) {
      this.pendingCounts.set(requestId, (this.pendingCounts.get(requestId) ?? 0) + 1)
    }
    try {
      return await this.deps.backend.request(method, params, {
        onSent: (id, generation) => {
          tracked = { generation, id }
          if (this.cancelledIds.has(key)) {
            this.deps.backend.cancel?.(generation, id)
            return
          }
          let set = this.inflight.get(key)
          if (!set) {
            set = new Set()
            this.inflight.set(key, set)
          }
          set.add(tracked)
        }
      })
    } finally {
      if (tracked) {
        const set = this.inflight.get(key)
        if (set) {
          set.delete(tracked)
          if (set.size === 0) this.inflight.delete(key)
        }
      }
      if (requestId) {
        const remaining = (this.pendingCounts.get(requestId) ?? 1) - 1
        if (remaining <= 0) {
          this.pendingCounts.delete(requestId)
          this.cancelledIds.delete(requestId)
        } else {
          this.pendingCounts.set(requestId, remaining)
        }
      }
    }
  }

  private collectWorkspaceHandleIds(state: ActiveWorkspaceState): Set<string> {
    const ids = new Set<string>()
    if (state.solutionId) ids.add(state.solutionId)
    if (state.standalonePackage) ids.add(state.standalonePackage.id)
    for (const rec of state.projects.values()) {
      ids.add(rec.handle.id)
      for (const pkg of rec.summary.packages) ids.add(pkg.id)
      for (const cm of rec.summary.connectionManagers) ids.add(cm.id)
      for (const script of rec.summary.externalScripts) ids.add(script.id)
      for (const layout of rec.summary.variaLayouts) ids.add(layout.id)
    }
    return ids
  }

  private serializeWorkspaceOp<T>(task: () => Promise<T>): Promise<T> {
    const next = this.workspaceOpQueue.then(task)
    this.workspaceOpQueue = next.then(() => {}, () => {})
    return next
  }

  private advanceOpenEpoch(): number {
    const prevKey = this.activeOpenKey
    this.activeOpenKey = undefined
    if (prevKey) {
      this.cancel([prevKey])
    }
    return ++this.openEpoch
  }

  private openRegisteredHandle(handle: RegisteredSsisHandle, requestId?: string, preallocatedEpoch?: number): Promise<SsisWorkspaceSnapshot> {
    const epoch = preallocatedEpoch ?? this.advanceOpenEpoch()
    return this.serializeWorkspaceOp(() => this.runOpenRegisteredHandle(handle, epoch, requestId))
  }

  private async runOpenRegisteredHandle(handle: RegisteredSsisHandle, epoch: number, requestId?: string): Promise<SsisWorkspaceSnapshot> {
    const createdHandleIds = new Set<string>([handle.id])
    const createdProjectIds: string[] = []
    let newSessionId: string | undefined
    let committed = false
    const opKey = requestId ?? `open:${epoch}`

    const assertCurrentEpoch = (): void => {
      if (epoch !== this.openEpoch) {
        throw new SsisWorkspaceOpenSupersededError()
      }
    }

    const commitNewWorkspace = async (nextActive: ActiveWorkspaceState): Promise<void> => {
      assertCurrentEpoch()
      const priorSession = this.active.solutionSessionId
      const priorKind = this.active.kind
      const priorProjectIds = [...this.active.projects.keys()]
      for (const oldProjId of priorProjectIds) {
        this.deps.vault.scrubProjectSession(oldProjId)
      }
      this.scrubAllStagedSecrets()
      if (priorKind !== 'none') {
        this.deps.onProjectSecretsCleared?.()
      }
      const keepIds = this.collectWorkspaceHandleIds(nextActive)
      keepIds.add(handle.id)
      this.deps.registry.clearWorkspaceHandles(keepIds)
      this.active = nextActive
      committed = true
      if (priorKind !== 'none') {
        await Promise.resolve(this.deps.onWorkspaceClosed?.()).catch(() => {})
      }
      if (priorSession) {
        await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: priorSession }).catch(() => {})
      }
    }

    try {
        assertCurrentEpoch()
        this.activeOpenKey = opKey

        if (handle.kind === 'solution') {
          const sln = await this.requestBackend('ssisStudio.openSolution', {
            rootPath: handle.canonicalRoot,
            solutionPath: handle.canonicalPath
          }, opKey)
          newSessionId = sln.solutionSessionId
          assertCurrentEpoch()

          const projects = new Map<string, ActiveProjectRecord>()
          const projectRecords: ActiveProjectRecord[] = []
          let startupProjectId: string | undefined

          for (const entry of sln.projects) {
            assertCurrentEpoch()
            let projectHandle: RegisteredSsisHandle | null = null
            try {
              projectHandle = await this.deps.registry.registerSolutionProject(
                handle.id,
                entry.name,
                entry.relativePath,
                entry.projectGuid,
                this.deps.authorizeExternalProject
              )
            } catch {
              // Refused or invalid path entry is skipped safely without crashing solution open.
              continue
            }
            assertCurrentEpoch()
            if (!projectHandle) continue
            createdHandleIds.add(projectHandle.id)
            createdProjectIds.push(projectHandle.id)

            const projectKey = projectHandle.projectKey ?? normalizeProjectKey(entry.projectGuid, projectHandle.canonicalPath, this.deps.registry.platform)
            const trusted = await this.deps.trust.isTrusted(projectHandle.canonicalRoot)
            assertCurrentEpoch()
            const isStartup = startupProjectId === undefined
            if (isStartup) startupProjectId = projectHandle.id

            const placeholder: SsisProjectSummary = {
              id: projectHandle.id,
              name: entry.name,
              projectKey,
              relativePath: entry.relativePath,
              isExternal: projectHandle.isExternal,
              trusted,
              state: 'unloaded',
              vaultUnlocked: false,
              startup: isStartup,
              deploymentModel: 'Project',
              targetServerVersion: 'SQLServer2022',
              protectionLevel: 'DontSaveSensitive',
              requiresPassword: false,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            }

            const record: ActiveProjectRecord = {
              handle: projectHandle,
              projectKey,
              relativePath: entry.relativePath,
              name: entry.name,
              summary: placeholder
            }
            projects.set(projectHandle.id, record)
            projectRecords.push(record)
          }

          await mapBounded(projectRecords, 4, async record => {
            assertCurrentEpoch()
            try {
              const opened = await this.requestBackend('ssisStudio.openProject', {
                solutionSessionId: sln.solutionSessionId,
                rootPath: record.handle.canonicalRoot,
                projectPath: record.handle.canonicalPath,
                projectKey: record.projectKey
              }, opKey)
              assertCurrentEpoch()
              await this.applyLoadedProject(record, opened, {
                allowVaultAutoUnlock: true,
                solutionSessionId: sln.solutionSessionId,
                requestId: opKey
              })
              // Always record every registered child handle BEFORE assertCurrentEpoch() so rollback deletes them on supersede.
              for (const pkg of record.summary.packages) createdHandleIds.add(pkg.id)
              for (const cm of record.summary.connectionManagers) createdHandleIds.add(cm.id)
              for (const s of record.summary.externalScripts) createdHandleIds.add(s.id)
              for (const l of record.summary.variaLayouts) createdHandleIds.add(l.id)
              assertCurrentEpoch()
            } catch (error) {
              if (error instanceof SsisWorkspaceOpenSupersededError || epoch !== this.openEpoch) {
                throw new SsisWorkspaceOpenSupersededError()
              }
              this.deps.vault.scrubProjectSession(record.handle.id)
              this.scrubStagedSecretsForProject(record.handle.id)
              this.deps.onProjectSecretsCleared?.(record.handle.id)
              record.summary = {
                ...record.summary,
                state: 'error',
                error: error instanceof Error ? error.message : 'Project could not be opened.'
              }
            }
          }, () => epoch !== this.openEpoch)
          assertCurrentEpoch()

          await commitNewWorkspace({
            kind: 'solution',
            solutionId: handle.id,
            solutionSessionId: sln.solutionSessionId,
            canonicalRoot: handle.canonicalRoot,
            canonicalPath: handle.canonicalPath,
            name: sln.name,
            displayLocation: displayLocationOf(handle.canonicalPath),
            format: sln.format,
            startupProjectId,
            projects
          })

          const firstVersion = startupProjectId ? projects.get(startupProjectId)?.summary.targetServerVersion : undefined
          await this.recordRecent(handle.canonicalPath, sln.format, firstVersion, projects.size)
          return this.emitWorkspaceChanged()
        }

        if (handle.kind === 'project') {
          const projectKey = handle.projectKey ?? normalizeProjectKey(undefined, handle.canonicalPath, this.deps.registry.platform)
          const opened = await this.requestBackend('ssisStudio.openProject', {
            rootPath: handle.canonicalRoot,
            projectPath: handle.canonicalPath,
            projectKey
          }, opKey)
          newSessionId = opened.solutionSessionId
          createdProjectIds.push(handle.id)
          assertCurrentEpoch()

          const trusted = await this.deps.trust.isTrusted(handle.canonicalRoot)
          assertCurrentEpoch()
          const record: ActiveProjectRecord = {
            handle,
            projectKey,
            relativePath: basename(handle.canonicalPath),
            name: opened.name,
            summary: {
              id: handle.id,
              name: opened.name,
              projectKey,
              relativePath: basename(handle.canonicalPath),
              isExternal: false,
              trusted,
              state: 'unloaded',
              vaultUnlocked: false,
              startup: true,
              deploymentModel: opened.deploymentModel,
              targetServerVersion: opened.targetServerVersion,
              protectionLevel: opened.protectionLevel,
              requiresPassword: opened.requiresPassword,
              hasProjectParams: opened.hasProjectParams,
              projectParamCount: opened.projectParamCount,
              sensitiveParamCount: opened.sensitiveParamCount,
              packages: [],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            }
          }

          await this.applyLoadedProject(record, opened, {
            allowVaultAutoUnlock: true,
            solutionSessionId: opened.solutionSessionId,
            requestId: opKey
          })
          assertCurrentEpoch()
          for (const pkg of record.summary.packages) createdHandleIds.add(pkg.id)
          for (const cm of record.summary.connectionManagers) createdHandleIds.add(cm.id)
          for (const s of record.summary.externalScripts) createdHandleIds.add(s.id)
          for (const l of record.summary.variaLayouts) createdHandleIds.add(l.id)

          const projects = new Map<string, ActiveProjectRecord>([[handle.id, record]])
          await commitNewWorkspace({
            kind: 'project',
            solutionId: handle.id,
            solutionSessionId: opened.solutionSessionId,
            canonicalRoot: handle.canonicalRoot,
            canonicalPath: handle.canonicalPath,
            name: opened.name,
            displayLocation: displayLocationOf(handle.canonicalPath),
            startupProjectId: handle.id,
            projects
          })

          await this.recordRecent(handle.canonicalPath, 'dtproj', record.summary.targetServerVersion, 1)
          return this.emitWorkspaceChanged()
        }

        // Standalone .dtsx
        const standalone = await this.requestBackend('ssisStudio.openStandalonePackage', {
          rootPath: handle.canonicalRoot,
          packagePath: handle.canonicalPath
        }, opKey)
        newSessionId = standalone.solutionSessionId
        assertCurrentEpoch()
        const pkgNode: SsisPackageNode = {
          id: handle.id,
          name: standalone.package.name,
          relativePath: standalone.package.relativePath,
          entryPoint: true,
          ...(standalone.package.dtsId ? { dtsId: standalone.package.dtsId } : {}),
          protectionLevel: standalone.package.protectionLevel,
          executableCount: standalone.package.executableCount,
          hasLayoutSidecar: standalone.package.hasLayoutSidecar
        }
        await commitNewWorkspace({
          kind: 'standalone',
          solutionId: handle.id,
          solutionSessionId: standalone.solutionSessionId,
          canonicalRoot: handle.canonicalRoot,
          canonicalPath: handle.canonicalPath,
          name: standalone.package.name,
          displayLocation: displayLocationOf(handle.canonicalPath),
          projects: new Map(),
          standalonePackage: pkgNode
        })
        await this.recordRecent(handle.canonicalPath, 'dtsx')
        return this.emitWorkspaceChanged()
      } catch (error) {
        if (!committed) {
          // Roll back only pre-commit failures or superseded opens so an already-committed workspace is never corrupted.
          for (const projId of createdProjectIds) {
            this.deps.vault.scrubProjectSession(projId)
            this.scrubStagedSecretsForProject(projId)
          }
          this.deps.registry.deleteHandles(createdHandleIds)
          if (newSessionId) {
            await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: newSessionId }).catch(() => {})
          }
        }
        throw error
      } finally {
        if (this.activeOpenKey === opKey) {
          this.activeOpenKey = undefined
        }
      }
  }

  private async applyLoadedProject(
    record: ActiveProjectRecord,
    loaded: BackendSsisProjectResult,
    options: { readonly allowVaultAutoUnlock: boolean; readonly solutionSessionId?: string; readonly requestId?: string }
  ): Promise<void> {
    if (loaded.locked && options.allowVaultAutoUnlock) {
      // Silently attempt auto-unlock from the OS-encrypted project vault via SensitiveMethods frame.
      let savedPassword: string | undefined
      try {
        savedPassword = await this.deps.vault.get({
          canonicalProjectPath: record.handle.canonicalPath,
          projectKey: record.projectKey
        })
      } catch {
        savedPassword = undefined
      }
      if (savedPassword) {
        try {
          await this.unlockSingleProject(record, savedPassword, true, options.solutionSessionId, options.requestId)
          return
        } catch {
          // Wrong or outdated saved password: fall back cleanly to non-blocking Locked inline state.
        }
      }
    }

    const trusted = await this.deps.trust.isTrusted(record.handle.canonicalRoot)
    record.name = loaded.name
    record.summary = await this.projectResultToSummary(record, loaded, {
      trusted,
      vaultUnlocked: false
    })
  }

  private async unlockSingleProject(
    record: ActiveProjectRecord,
    password: string,
    fromVault: boolean,
    explicitSessionId?: string,
    requestId?: string
  ): Promise<void> {
    const sessionId = explicitSessionId ?? this.active.solutionSessionId
    if (!sessionId) throw new Error('No solution session is active.')
    const unlocked = await this.requestBackend('ssisStudio.unlockProject', {
      solutionSessionId: sessionId,
      rootPath: record.handle.canonicalRoot,
      projectPath: record.handle.canonicalPath,
      projectKey: record.projectKey,
      password
    }, requestId)
    this.deps.vault.rememberSessionPassword(record.handle.id, password)
    const trusted = await this.deps.trust.isTrusted(record.handle.canonicalRoot)
    record.name = unlocked.name
    record.summary = await this.projectResultToSummary(record, unlocked, {
      trusted,
      vaultUnlocked: fromVault || record.summary.vaultUnlocked
    })
  }

  private async projectResultToSummary(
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
      variaLayouts.push({
        id: fileHandle.id,
        name: layout.name,
        relativePath: layout.relativePath
      })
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

  private reconcileProjectParamSecretsAfterSave(
    projectId: string,
    requested: readonly SsisProjectParamSaveItem[],
    saved: readonly SsisProjectParamView[]
  ): void {
    for (const item of requested) {
      const trimmedName = item.name.trim()
      const prevName = item.previousName?.trim()
      if (!item.sensitive || item.clearSecret || !prevName || prevName.toLowerCase() === trimmedName.toLowerCase()) {
        continue
      }
      const prevLower = prevName.toLowerCase()
      const nextLower = trimmedName.toLowerCase()
      const hasNewSlot = [...this.stagedSecrets.values()].some(
        slot => slot.projectId === projectId && slot.slotKind === 'projectParam' && slot.secretName.trim().toLowerCase() === nextLower
      )
      for (const [key, slot] of [...this.stagedSecrets.entries()]) {
        if (slot.projectId === projectId && slot.slotKind === 'projectParam' && slot.secretName.trim().toLowerCase() === prevLower) {
          this.stagedSecrets.delete(key)
          if (hasNewSlot) {
            slot.buffer.fill(0)
          } else {
            const nextKey = `${projectId}\0${slot.slotKind}\0${slot.ownerId}\0${trimmedName}`
            this.stagedSecrets.set(nextKey, { ...slot, secretName: trimmedName })
          }
        }
      }
    }

    const keptSensitiveNames = new Set(
      requested
        .filter(item => item.sensitive && !item.clearSecret)
        .map(item => item.name.trim().toLowerCase())
    )
    if (saved.length > 0 || requested.length === 0) {
      const savedSensitiveNames = new Set(
        saved
          .filter(param => param.sensitive)
          .map(param => param.name.trim().toLowerCase())
      )
      for (const name of [...keptSensitiveNames]) {
        if (!savedSensitiveNames.has(name)) {
          keptSensitiveNames.delete(name)
        }
      }
    }

    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === projectId && slot.slotKind === 'projectParam') {
        if (!keptSensitiveNames.has(slot.secretName.trim().toLowerCase())) {
          slot.buffer.fill(0)
          this.stagedSecrets.delete(key)
        }
      }
    }
  }

  private reconcilePackageVariableSecretsAfterSave(
    ownerProjectId: string,
    requested: readonly SsisVariableSaveItem[],
    saved: SsisPackageVariablesSnapshot
  ): void {
    const packageScopeIds = new Set<string>()
    for (const scope of saved.scopes) packageScopeIds.add(scope.id.toLowerCase())
    for (const item of requested) packageScopeIds.add(item.scopeId.toLowerCase())

    const clearedOrNonSensitivePairs = new Set<string>()
    const keptSensitivePairs = new Set<string>()
    for (const item of requested) {
      const pair = `${item.scopeId.toLowerCase()}\0${item.name.trim().toLowerCase()}`
      if (!item.sensitive || item.clearSecret) {
        clearedOrNonSensitivePairs.add(pair)
      } else {
        keptSensitivePairs.add(pair)
      }
    }
    if (saved.variables.length > 0 || requested.length === 0) {
      const savedSensitivePairs = new Set(
        saved.variables
          .filter(v => v.sensitive)
          .map(v => `${v.scopeId.toLowerCase()}\0${v.name.trim().toLowerCase()}`)
      )
      for (const pair of [...keptSensitivePairs]) {
        if (!savedSensitivePairs.has(pair)) {
          keptSensitivePairs.delete(pair)
        }
      }
    }

    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === ownerProjectId && slot.slotKind === 'variable') {
        const scopeLower = slot.ownerId.toLowerCase()
        const pair = `${scopeLower}\0${slot.secretName.trim().toLowerCase()}`
        if (clearedOrNonSensitivePairs.has(pair) || (packageScopeIds.has(scopeLower) && !keptSensitivePairs.has(pair))) {
          slot.buffer.fill(0)
          this.stagedSecrets.delete(key)
        }
      }
    }
  }

  private scheduleRehydrateAfterBackendRestart(): void {
    const previous = this.rehydratePromise
    const current: Promise<void> = (previous ?? Promise.resolve())
      .then(() => this.rehydrateAfterBackendRestart())
      .catch(() => {})
      .finally(() => {
        if (this.rehydratePromise === current) {
          this.rehydratePromise = undefined
        }
      })
    this.rehydratePromise = current
  }

  /** Re-injects active unlocked session passwords and staged write-only secret slots strictly via SensitiveMethods after backend restart. */
  private async rehydrateAfterBackendRestart(): Promise<void> {
    const sessionId = this.active.solutionSessionId
    if (!sessionId) return
    for (const [projectId, password] of this.deps.vault.sessionPasswordEntries()) {
      if (this.active.solutionSessionId !== sessionId) return
      const rec = this.active.projects.get(projectId)
      if (!rec || rec.summary.state !== 'loaded') continue
      await this.requestBackend('ssisStudio.unlockProject', {
        solutionSessionId: sessionId,
        rootPath: rec.handle.canonicalRoot,
        projectPath: rec.handle.canonicalPath,
        projectKey: rec.projectKey,
        password
      }, undefined, { bypassRehydrateWait: true }).catch(() => {})
    }

    const replayedConnectionOwners = new Set<string>()
    for (const slot of [...this.stagedSecrets.values()]) {
      if (this.active.solutionSessionId !== sessionId) return
      if (slot.buffer.byteLength === 0) continue
      const isStandaloneActive = this.active.kind === 'standalone'
        && (slot.projectId === this.active.standalonePackage?.id || slot.projectId === this.active.solutionId)
      const projectRec = this.active.projects.get(slot.projectId)
      if (!isStandaloneActive && (!projectRec || projectRec.summary.state !== 'loaded')) continue
      await this.requestBackend('ssisStudio.setSecret', {
        solutionSessionId: sessionId,
        projectKey: slot.projectKey,
        slotKind: slot.slotKind,
        ownerId: slot.ownerId,
        secretName: slot.secretName,
        value: slot.buffer.toString('utf8')
      }, undefined, { bypassRehydrateWait: true }).catch(() => {})
      if (slot.slotKind === 'connectionPassword') {
        replayedConnectionOwners.add(`${slot.projectId}\0${slot.ownerId}`)
      }
    }

    if (this.deps.getConnectionSecretEntries) {
      for (const [projectId, ownerId, value] of this.deps.getConnectionSecretEntries()) {
        if (this.active.solutionSessionId !== sessionId) return
        if (!value || replayedConnectionOwners.has(`${projectId}\0${ownerId}`)) continue
        let projectKey: string | undefined
        if (
          this.active.kind === 'standalone'
          && this.active.canonicalPath
          && (projectId === this.active.standalonePackage?.id || projectId === this.active.solutionId)
        ) {
          projectKey = `standalone:${canonicalPathHash(this.active.canonicalPath, this.deps.registry.platform)}`
        } else {
          const rec = this.active.projects.get(projectId)
          if (rec && rec.summary.state === 'loaded') {
            projectKey = rec.projectKey
          }
        }
        if (!projectKey) continue
        await this.requestBackend('ssisStudio.setSecret', {
          solutionSessionId: sessionId,
          projectKey,
          slotKind: 'connectionPassword',
          ownerId,
          secretName: 'Password',
          value
        }, undefined, { bypassRehydrateWait: true }).catch(() => {})
      }
    }
  }

  private async refreshTrustStates(): Promise<void> {
    for (const rec of this.active.projects.values()) {
      const trusted = await this.deps.trust.isTrusted(rec.handle.canonicalRoot)
      rec.summary = { ...rec.summary, trusted }
    }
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

  private requireProject(projectId: string): ActiveProjectRecord {
    const record = this.active.projects.get(projectId)
    if (!record) throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
    return record
  }

  private async recordRecent(path: string, kind: SsisRecentKind, targetSqlVersion?: string, projectCount?: number): Promise<void> {
    await this.deps.recent.add({
      path,
      kind,
      ...(targetSqlVersion ? { targetSqlVersion } : {}),
      ...(projectCount !== undefined ? { projectCount } : {})
    }).catch(() => {})
  }

  private recentViews(): SsisRecentView[] {
    return this.deps.recent.list().map(item => ({
      id: item.id,
      name: item.name,
      displayPath: displayLocationOf(item.path),
      kind: item.kind,
      openedAt: item.openedAt,
      pinned: item.pinned,
      ...(item.targetSqlVersion ? { targetSqlVersion: item.targetSqlVersion } : {}),
      ...(item.projectCount !== undefined ? { projectCount: item.projectCount } : {})
    }))
  }

  private async buildSnapshot(): Promise<SsisWorkspaceSnapshot> {
    const storage = await this.deps.vault.state()
    const trusted = this.active.canonicalRoot ? await this.deps.trust.isTrusted(this.active.canonicalRoot) : false
    return {
      kind: this.active.kind,
      ...(this.active.solutionId ? { solutionId: this.active.solutionId } : {}),
      name: this.active.name,
      displayLocation: this.active.displayLocation,
      ...(this.active.format ? { format: this.active.format } : {}),
      trusted,
      ...(this.active.startupProjectId ? { startupProjectId: this.active.startupProjectId } : {}),
      projects: [...this.active.projects.values()].map(rec => rec.summary),
      ...(this.active.standalonePackage ? { standalonePackage: this.active.standalonePackage } : {}),
      vaultAvailable: storage.available,
      ...(storage.reason ? { vaultReason: storage.reason } : {}),
      hostState: mapHostState(this.deps.host, this.installedBands)
    }
  }

  private async emitWorkspaceChanged(): Promise<SsisWorkspaceSnapshot> {
    const snapshot = await this.buildSnapshot()
    this.deps.onWorkspaceChanged?.(snapshot)
    return snapshot
  }
}
