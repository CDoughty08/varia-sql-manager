import { basename, dirname } from 'node:path'
import { mapBounded } from '../../async-pool'
import type { SsisCreateProjectInput, SsisPackageNode } from '../../../shared/ssis-studio/contracts.ts'
import type { SsisRecentKind } from '../../ssis-recent'
import {
  displayLocationOf,
  normalizeProjectKey,
  type RegisteredSsisHandle
} from '../../ssis-workspace-registry'
import type { SsisProjectHydrator } from './project-hydration'
import type { SsisSecretStagingManager } from './secret-staging'
import {
  SsisWorkspaceOpenSupersededError,
  type ActiveProjectRecord,
  type OpenSolutionRecord,
  type SsisRequestBackendFn,
  type SsisStudioSessionDeps
} from './types'

export interface LoadHandleContext {
  readonly opKey: string
  readonly isSuperseded: () => boolean
}

export interface LoadedSolutionResult {
  readonly record: OpenSolutionRecord
  readonly createdHandleIds: Set<string>
  readonly createdProjectIds: string[]
  readonly recentKind: SsisRecentKind
  readonly recentVersion?: string
  readonly recentProjectCount?: number
}

/**
 * Loads `.sln`/`.slnx`, `.dtproj`, and standalone `.dtsx` handles into `OpenSolutionRecord`s,
 * handles external sibling project authorization and solution/project creation, and rolls back
 * strictly pre-commit resources if loading fails or is superseded.
 */
export class SsisSolutionLoader {
  constructor(
    private readonly deps: SsisStudioSessionDeps,
    private readonly requestBackend: SsisRequestBackendFn,
    private readonly secretStaging: SsisSecretStagingManager,
    readonly hydrator: SsisProjectHydrator
  ) {}

  async loadRegisteredHandle(handle: RegisteredSsisHandle, ctx: LoadHandleContext): Promise<LoadedSolutionResult> {
    const createdHandleIds = new Set<string>([handle.id])
    const createdProjectIds: string[] = []
    let newSessionId: string | undefined
    const assertCurrent = (): void => {
      if (ctx.isSuperseded()) throw new SsisWorkspaceOpenSupersededError()
    }

    try {
      assertCurrent()
      if (handle.kind === 'solution') {
        const sln = await this.requestBackend('ssisStudio.openSolution', {
          rootPath: handle.canonicalRoot,
          solutionPath: handle.canonicalPath
        }, ctx.opKey)
        newSessionId = sln.solutionSessionId
        assertCurrent()

        const projects = new Map<string, ActiveProjectRecord>()
        const projectRecords: ActiveProjectRecord[] = []
        let startupProjectId: string | undefined

        for (const entry of sln.projects) {
          assertCurrent()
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
            continue
          }
          assertCurrent()
          if (!projectHandle) continue
          createdHandleIds.add(projectHandle.id)
          createdProjectIds.push(projectHandle.id)

          const projectKey = projectHandle.projectKey ?? normalizeProjectKey(entry.projectGuid, projectHandle.canonicalPath, this.deps.registry.platform)
          const trusted = await this.deps.trust.isTrusted(projectHandle.canonicalRoot)
          assertCurrent()
          const isStartup = startupProjectId === undefined
          if (isStartup) startupProjectId = projectHandle.id

          const record: ActiveProjectRecord = {
            handle: projectHandle,
            projectKey,
            relativePath: entry.relativePath,
            name: entry.name,
            summary: {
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
          }
          projects.set(projectHandle.id, record)
          projectRecords.push(record)
        }

        await mapBounded(projectRecords, 4, async record => {
          assertCurrent()
          try {
            const opened = await this.requestBackend('ssisStudio.openProject', {
              solutionSessionId: sln.solutionSessionId,
              rootPath: record.handle.canonicalRoot,
              projectPath: record.handle.canonicalPath,
              projectKey: record.projectKey
            }, ctx.opKey)
            assertCurrent()
            await this.hydrator.applyLoadedProject(record, opened, {
              allowVaultAutoUnlock: true,
              solutionSessionId: sln.solutionSessionId,
              requestId: ctx.opKey
            })
            this.hydrator.recordProjectSummaryHandles(record.summary, createdHandleIds)
            assertCurrent()
          } catch (error) {
            if (error instanceof SsisWorkspaceOpenSupersededError || ctx.isSuperseded()) {
              throw new SsisWorkspaceOpenSupersededError()
            }
            this.deps.vault.scrubProjectSession(record.handle.id)
            this.secretStaging.scrubForProject(record.handle.id)
            this.deps.onProjectSecretsCleared?.(record.handle.id)
            record.summary = {
              ...record.summary,
              state: 'error',
              error: error instanceof Error ? error.message : 'Project could not be opened.'
            }
          }
        }, () => ctx.isSuperseded())
        assertCurrent()

        const firstVersion = startupProjectId ? projects.get(startupProjectId)?.summary.targetServerVersion : undefined
        return {
          record: {
            kind: 'solution',
            solutionId: handle.id,
            solutionSessionId: sln.solutionSessionId,
            canonicalRoot: handle.canonicalRoot,
            canonicalPath: handle.canonicalPath,
            name: sln.name,
            displayLocation: displayLocationOf(handle.canonicalPath),
            format: sln.format,
            startupProjectId,
            projects,
            ownedHandleIds: new Set(createdHandleIds)
          },
          createdHandleIds,
          createdProjectIds,
          recentKind: sln.format,
          recentVersion: firstVersion,
          recentProjectCount: projects.size
        }
      }

      if (handle.kind === 'project') {
        const projectKey = handle.projectKey ?? normalizeProjectKey(undefined, handle.canonicalPath, this.deps.registry.platform)
        const opened = await this.requestBackend('ssisStudio.openProject', {
          rootPath: handle.canonicalRoot,
          projectPath: handle.canonicalPath,
          projectKey
        }, ctx.opKey)
        newSessionId = opened.solutionSessionId
        createdProjectIds.push(handle.id)
        assertCurrent()

        const trusted = await this.deps.trust.isTrusted(handle.canonicalRoot)
        assertCurrent()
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
        await this.hydrator.applyLoadedProject(record, opened, {
          allowVaultAutoUnlock: true,
          solutionSessionId: opened.solutionSessionId,
          requestId: ctx.opKey
        })
        this.hydrator.recordProjectSummaryHandles(record.summary, createdHandleIds)
        assertCurrent()

        return {
          record: {
            kind: 'project',
            solutionId: handle.id,
            solutionSessionId: opened.solutionSessionId,
            canonicalRoot: handle.canonicalRoot,
            canonicalPath: handle.canonicalPath,
            name: opened.name,
            displayLocation: displayLocationOf(handle.canonicalPath),
            startupProjectId: handle.id,
            projects: new Map<string, ActiveProjectRecord>([[handle.id, record]]),
            ownedHandleIds: new Set(createdHandleIds)
          },
          createdHandleIds,
          createdProjectIds,
          recentKind: 'dtproj',
          recentVersion: record.summary.targetServerVersion,
          recentProjectCount: 1
        }
      }

      const standalone = await this.requestBackend('ssisStudio.openStandalonePackage', {
        rootPath: handle.canonicalRoot,
        packagePath: handle.canonicalPath
      }, ctx.opKey)
      newSessionId = standalone.solutionSessionId
      assertCurrent()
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
      return {
        record: {
          kind: 'standalone',
          solutionId: handle.id,
          solutionSessionId: standalone.solutionSessionId,
          canonicalRoot: handle.canonicalRoot,
          canonicalPath: handle.canonicalPath,
          name: standalone.package.name,
          displayLocation: displayLocationOf(handle.canonicalPath),
          projects: new Map(),
          standalonePackage: pkgNode,
          ownedHandleIds: new Set(createdHandleIds)
        },
        createdHandleIds,
        createdProjectIds,
        recentKind: 'dtsx'
      }
    } catch (error) {
      await this.rollbackPreCommit(createdProjectIds, createdHandleIds, newSessionId)
      throw error
    }
  }

  async rollbackPreCommit(
    createdProjectIds: readonly string[],
    createdHandleIds: Iterable<string>,
    newSessionId: string | undefined
  ): Promise<void> {
    for (const projId of createdProjectIds) {
      this.deps.vault.scrubProjectSession(projId)
      this.secretStaging.scrubForProject(projId)
    }
    this.deps.registry.deleteHandles(createdHandleIds)
    if (newSessionId) {
      await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: newSessionId }).catch(() => {})
    }
  }

  async addProjectToSolution(
    targetSolution: OpenSolutionRecord,
    input: SsisCreateProjectInput,
    isCurrentSolution: () => boolean
  ): Promise<void> {
    const needsPassword = input.protectionLevel === 'EncryptSensitiveWithPassword' || input.protectionLevel === 'EncryptAllWithPassword'
    const created = await this.requestBackend('ssisStudio.createProject', {
      solutionSessionId: targetSolution.solutionSessionId,
      rootPath: targetSolution.canonicalRoot,
      solutionPath: targetSolution.canonicalPath,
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
    if (!isCurrentSolution()) throw new SsisWorkspaceOpenSupersededError()

    const projHandle = await this.deps.registry.registerCreatedHandle(
      'project',
      targetSolution.canonicalRoot,
      created.projectPath,
      { projectGuid: created.projectGuid, parentSolutionId: targetSolution.solutionId }
    )
    const createdIds = new Set<string>([projHandle.id])
    try {
      if (!isCurrentSolution()) throw new SsisWorkspaceOpenSupersededError()
      const relPath = `${input.projectName.trim()}/${input.projectName.trim()}.dtproj`
      const trusted = await this.deps.trust.isTrusted(projHandle.canonicalRoot)
      if (!isCurrentSolution()) throw new SsisWorkspaceOpenSupersededError()
      const isStartup = targetSolution.startupProjectId === undefined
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
      const summary = await this.hydrator.projectResultToSummary(record, created.project, {
        trusted,
        vaultUnlocked: savedToVault
      })
      this.hydrator.recordProjectSummaryHandles(summary, createdIds)
      if (!isCurrentSolution()) throw new SsisWorkspaceOpenSupersededError()
      record.summary = summary
      if (targetSolution.startupProjectId === undefined) targetSolution.startupProjectId = projHandle.id
      targetSolution.projects.set(projHandle.id, record)
      for (const id of createdIds) targetSolution.ownedHandleIds.add(id)
      if (needsPassword && input.password && !created.project.locked) {
        this.deps.vault.rememberSessionPassword(projHandle.id, input.password)
      }
    } catch (error) {
      this.deps.registry.deleteHandles(createdIds)
      throw error
    }

    if (targetSolution.format) {
      await this.hydrator.recordRecent(
        targetSolution.canonicalPath,
        targetSolution.format,
        targetSolution.projects.get(targetSolution.startupProjectId ?? '')?.summary.targetServerVersion,
        targetSolution.projects.size
      )
    }
  }

  async createNewSolutionHandle(
    rootPath: string,
    solutionName: string,
    input: SsisCreateProjectInput,
    isSuperseded: () => boolean
  ): Promise<{
    readonly handle: RegisteredSsisHandle
    readonly projectKey: string
    readonly savedToVault: boolean
    readonly isSolution: boolean
  }> {
    const needsPassword = input.protectionLevel === 'EncryptSensitiveWithPassword' || input.protectionLevel === 'EncryptAllWithPassword'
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

    await this.requestBackend('ssisStudio.closeSolution', { solutionSessionId: created.solutionSessionId }).catch(() => {})
    if (isSuperseded()) throw new SsisWorkspaceOpenSupersededError()

    if (created.solutionPath) {
      const handle = await this.deps.registry.registerCreatedHandle('solution', dirname(created.solutionPath), created.solutionPath)
      if (isSuperseded()) {
        this.deps.registry.deleteHandles([handle.id])
        throw new SsisWorkspaceOpenSupersededError()
      }
      return { handle, projectKey, savedToVault, isSolution: true }
    }

    const projHandle = await this.deps.registry.registerCreatedHandle('project', canonicalProjRoot, created.projectPath, {
      projectGuid: created.projectGuid
    })
    if (isSuperseded()) {
      this.deps.registry.deleteHandles([projHandle.id])
      throw new SsisWorkspaceOpenSupersededError()
    }
    return { handle: projHandle, projectKey, savedToVault, isSolution: false }
  }
}
