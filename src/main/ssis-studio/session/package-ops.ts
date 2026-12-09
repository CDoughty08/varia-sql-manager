import type {
  SsisCreatePackageInput,
  SsisDeletePackageInput,
  SsisDeletePackageResult,
  SsisDuplicatePackageInput,
  SsisPackageCrudResult,
  SsisRenamePackageInput,
  SsisSetEntryPointPackageInput,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts.ts'
import type {
  SsisEvaluateExpressionInput,
  SsisEvaluateExpressionResult,
  SsisPackageVariablesSnapshot,
  SsisProjectParamsSnapshot,
  SsisSavePackageVariablesInput,
  SsisSaveProjectParamsInput
} from '../../../shared/ssis-studio/expressions.ts'
import { SsisPathViolationError } from '../../ssis-workspace-registry'
import type { SsisSecretStagingManager } from './secret-staging'
import type {
  ActiveProjectRecord,
  OpenSolutionRecord,
  SsisRequestBackendFn,
  SsisResolvedPackageTarget,
  SsisStudioSessionDeps
} from './types'

export interface SsisPackageOpsHost {
  readonly deps: SsisStudioSessionDeps
  readonly requestBackend: SsisRequestBackendFn
  readonly secretStaging: SsisSecretStagingManager
  requireProjectWithSolution(projectId: string): { readonly solution: OpenSolutionRecord; readonly record: ActiveProjectRecord }
  resolvePackageTarget(packageId: string): SsisResolvedPackageTarget
  resolveScopedPackageTarget(projectId: string | undefined, packageId: string): {
    readonly solutionSessionId: string
    readonly ownerProjectId: string
    readonly rootPath: string
    readonly packagePath: string
    readonly projectPath?: string
    readonly projectKey?: string
  }
  getActiveSolutionSessionId(): string | undefined
  refreshProjectSummary(projectId: string): Promise<void>
  buildSnapshot(): Promise<SsisWorkspaceSnapshot>
  emitWorkspaceChanged(): Promise<SsisWorkspaceSnapshot>
}

/**
 * Multi-solution-aware package CRUD, `Project.params`, package variables, and expression evaluation operations.
 * Every operation routes strictly to the owning solution's `solutionSessionId`.
 */
export class SsisPackageOps {
  constructor(private readonly host: SsisPackageOpsHost) {}

  async createPackage(input: SsisCreatePackageInput): Promise<SsisPackageCrudResult> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before creating packages.`)
    const created = await this.host.requestBackend('ssisStudio.createPackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packageName: input.packageName,
      ...(input.cleanGitMode !== undefined ? { cleanGitMode: input.cleanGitMode } : {})
    }, input.requestId)
    await this.host.refreshProjectSummary(rec.handle.id)
    const workspace = await this.host.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === created.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Created package "${created.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async addExistingPackageFromDialogPath(projectId: string, sourcePackagePath: string, requestId?: string): Promise<SsisPackageCrudResult> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before adding packages.`)
    const added = await this.host.requestBackend('ssisStudio.addExistingPackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      sourcePackagePath
    }, requestId)
    await this.host.refreshProjectSummary(rec.handle.id)
    const workspace = await this.host.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === added.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Added package "${added.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async renamePackage(input: SsisRenamePackageInput): Promise<SsisPackageCrudResult> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before renaming packages.`)
    const target = this.host.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    const renamed = await this.host.requestBackend('ssisStudio.renamePackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath,
      newName: input.newName
    }, input.requestId)
    if (target.relativePath.replaceAll('\\', '/').toLowerCase() !== renamed.relativePath.replaceAll('\\', '/').toLowerCase()) {
      this.host.deps.registry.deleteHandles([input.packageId])
      solution.ownedHandleIds.delete(input.packageId)
    }
    await this.host.refreshProjectSummary(rec.handle.id)
    const workspace = await this.host.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === renamed.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Renamed package "${renamed.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name, oldPackageId: input.packageId }
  }

  async duplicatePackage(input: SsisDuplicatePackageInput): Promise<SsisPackageCrudResult> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before duplicating packages.`)
    const target = this.host.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    const duplicated = await this.host.requestBackend('ssisStudio.duplicatePackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath,
      ...(input.newName ? { newName: input.newName } : {})
    }, input.requestId)
    await this.host.refreshProjectSummary(rec.handle.id)
    const workspace = await this.host.buildSnapshot()
    const match = rec.summary.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === duplicated.relativePath.replaceAll('\\', '/').toLowerCase())
    if (!match) throw new Error(`Duplicated package "${duplicated.name}" could not be registered.`)
    return { workspace, packageId: match.id, packageName: match.name }
  }

  async deletePackage(input: SsisDeletePackageInput): Promise<SsisDeletePackageResult> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before deleting packages.`)
    const target = this.host.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    await this.host.requestBackend('ssisStudio.deletePackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath
    }, input.requestId)
    this.host.deps.registry.deleteHandles([input.packageId])
    solution.ownedHandleIds.delete(input.packageId)
    await this.host.refreshProjectSummary(rec.handle.id)
    const workspace = await this.host.buildSnapshot()
    return { workspace, deletedPackageId: input.packageId }
  }

  async setEntryPointPackage(input: SsisSetEntryPointPackageInput): Promise<SsisWorkspaceSnapshot> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    if (rec.summary.state !== 'loaded') throw new Error(`Project "${rec.name}" must be loaded and unlocked before updating the entry point.`)
    const target = this.host.resolvePackageTarget(input.packageId)
    if (target.projectId !== rec.handle.id) {
      throw new SsisPathViolationError('Package does not belong to the specified SSIS project.')
    }
    await this.host.requestBackend('ssisStudio.setEntryPointPackage', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      packagePath: target.relativePath
    }, input.requestId)
    await this.host.refreshProjectSummary(rec.handle.id)
    return this.host.buildSnapshot()
  }

  async getProjectParams(projectId: string, requestId?: string): Promise<SsisProjectParamsSnapshot> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(projectId)
    return this.host.requestBackend('ssisStudio.getProjectParams', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey
    }, requestId)
  }

  async saveProjectParams(input: SsisSaveProjectParamsInput): Promise<SsisProjectParamsSnapshot> {
    const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
    const saved = await this.host.requestBackend('ssisStudio.saveProjectParams', {
      solutionSessionId: solution.solutionSessionId,
      rootPath: rec.handle.canonicalRoot,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey,
      ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
      parameters: input.parameters
    }, input.requestId)
    this.host.secretStaging.reconcileProjectParamSecretsAfterSave(rec.handle.id, input.parameters, saved.parameters)
    rec.summary = {
      ...rec.summary,
      hasProjectParams: true,
      protectionLevel: saved.protectionLevel,
      requiresPassword: saved.requiresPassword,
      projectParamCount: saved.parameters.length,
      sensitiveParamCount: saved.parameters.filter(p => p.sensitive).length
    }
    void this.host.emitWorkspaceChanged()
    return saved
  }

  async getPackageVariables(input: { readonly projectId?: string; readonly packageId: string; readonly requestId?: string }): Promise<SsisPackageVariablesSnapshot> {
    const target = this.host.resolveScopedPackageTarget(input.projectId, input.packageId)
    return this.host.requestBackend('ssisStudio.getPackageVariables', {
      solutionSessionId: target.solutionSessionId,
      rootPath: target.rootPath,
      packagePath: target.packagePath,
      ...(target.projectPath ? { projectPath: target.projectPath } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {})
    }, input.requestId)
  }

  async savePackageVariables(input: SsisSavePackageVariablesInput): Promise<SsisPackageVariablesSnapshot> {
    const target = this.host.resolveScopedPackageTarget(input.projectId, input.packageId)
    const saved = await this.host.requestBackend('ssisStudio.savePackageVariables', {
      solutionSessionId: target.solutionSessionId,
      rootPath: target.rootPath,
      packagePath: target.packagePath,
      ...(target.projectPath ? { projectPath: target.projectPath } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      variables: input.variables
    }, input.requestId)
    this.host.secretStaging.reconcilePackageVariableSecretsAfterSave(target.ownerProjectId, input.variables, saved)
    return saved
  }

  async evaluateExpression(input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> {
    let sessionId = this.host.getActiveSolutionSessionId() ?? 'ephemeral-expr'
    let rootPath: string | undefined
    let packagePath: string | undefined
    let projectPath: string | undefined
    let projectKey: string | undefined

    if (input.packageId) {
      const target = this.host.resolveScopedPackageTarget(input.projectId, input.packageId)
      sessionId = target.solutionSessionId
      rootPath = target.rootPath
      packagePath = target.packagePath
      projectPath = target.projectPath
      projectKey = target.projectKey
    } else if (input.projectId) {
      const { solution, record: rec } = this.host.requireProjectWithSolution(input.projectId)
      sessionId = solution.solutionSessionId
      rootPath = rec.handle.canonicalRoot
      projectPath = rec.handle.canonicalPath
      projectKey = rec.projectKey
    }

    return this.host.requestBackend('ssisStudio.evaluateExpression', {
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
}
