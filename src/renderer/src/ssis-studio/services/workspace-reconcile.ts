import type { SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisTestConnectionResult } from '../../../../shared/ssis-studio/connections'
import type { SsisDataViewerAttachSpec } from '../../../../shared/ssis-studio/execution'
import type { SsisPerfSnapshot } from '../../../../shared/ssis-studio/perf'
import type { SsisLiveDataViewerState } from '../DataViewerPanel'
import type {
  SsisPackageDiagnosticsState,
  SsisPackageExecutionState,
  SsisPackagePortabilityState,
  SsisSolutionClosedEvent,
  SsisStudioSnapshot
} from './types'
import {
  activeWorkspacesFromSnapshot,
  allProjectsOf,
  buildSolutionClosedEvent,
  collectMultiWorkspaceValidIds,
  normalizeIncomingWorkspaces,
  pruneRecordByKeys,
  solutionForPackage,
  solutionForProject
} from './workspace-collection'

export interface WorkspaceApplyCleanupHooks {
  readonly tombstonedViewers: Set<string>
  readonly tombstonedViewerRunPackages: Set<string>
  readonly rememberRunPackageTombstone: (runId: string, packageId: string) => void
  readonly lintGenByPackage: Map<string, number>
  readonly validateGenByPackage: Map<string, number>
  readonly portabilityGenByPackage: Map<string, number>
  readonly livePerfRunsByPackage: Map<string, unknown>
  readonly packageNodeMetaByPackage: Map<string, unknown>
  readonly releaseLocalLongRun: (runId: string) => void
  readonly closeScriptSession?: (sessionId: string) => void
}

export interface WorkspaceApplyResult {
  readonly patch: Partial<SsisStudioSnapshot>
  readonly workspaces: readonly SsisWorkspaceSnapshot[]
  readonly activeWorkspace: SsisWorkspaceSnapshot
  readonly workspaceCleared: boolean
  readonly addedSolutionIds: readonly string[]
  readonly closedEvents: readonly SsisSolutionClosedEvent[]
}

/**
 * Computes the multi-solution state patch for `SsisStudioService.applyWorkspace`, computing valid
 * project/package/solution IDs as the UNION across all open `workspaces` so closing or updating
 * Solution A never wipes Solution B's executions, connections, env matrices, diagnostics, or libraries.
 */
export function reconcileWorkspaceApply(
  current: SsisStudioSnapshot,
  incoming: SsisWorkspaceSnapshot,
  platform: string | undefined,
  hooks: WorkspaceApplyCleanupHooks
): WorkspaceApplyResult {
  const previousWorkspaces = activeWorkspacesFromSnapshot(current)
  const {
    workspaces,
    activeSolutionId,
    activeWorkspace,
    addedSolutionIds,
    closedSolutions
  } = normalizeIncomingWorkspaces(incoming, current.activeSolutionId, previousWorkspaces, platform)

  const workspaceCleared = workspaces.length === 0
  const { solutionIds, loadedProjectIds, validPackageIds } = collectMultiWorkspaceValidIds(workspaces)
  const allProjects = allProjectsOf(workspaces)

  const closedEvents = closedSolutions.map((sol, idx) =>
    buildSolutionClosedEvent(sol, workspaces.length + (closedSolutions.length - 1 - idx))
  )

  const unlockStillValid = current.unlockModalProjectId
    && allProjects.some(p => p.id === current.unlockModalProjectId && p.state === 'locked')
    ? current.unlockModalProjectId
    : null

  if (workspaceCleared) {
    hooks.tombstonedViewers.clear()
    hooks.tombstonedViewerRunPackages.clear()
  }

  const openPackages = current.openPackages.filter(pkg => validPackageIds.has(pkg.id))
  const activePackageId = current.activePackageId && validPackageIds.has(current.activePackageId)
    ? current.activePackageId
    : openPackages[0]?.id ?? null

  let nextScriptSession = current.activeScriptSession
  let nextScriptDiagnostics = current.activeScriptDiagnostics
  let nextScriptBuildOutcome = current.activeScriptBuildOutcome
  if (nextScriptSession) {
    const ownerSol = solutionForProject(workspaces, nextScriptSession.projectId)
    const scriptProject = allProjects.find(p => p.id === nextScriptSession!.projectId)
    const invalid = workspaceCleared || !ownerSol || (ownerSol.kind !== 'standalone' && (!scriptProject || scriptProject.state !== 'loaded'))
    if (invalid) {
      const closingId = nextScriptSession.sessionId
      nextScriptSession = null
      nextScriptDiagnostics = []
      nextScriptBuildOutcome = null
      hooks.closeScriptSession?.(closingId)
    } else {
      const nextTrusted = scriptProject ? scriptProject.trusted : ownerSol.trusted
      if (nextTrusted !== nextScriptSession.trusted) {
        nextScriptSession = { ...nextScriptSession, trusted: nextTrusted }
      }
    }
  }

  // Prune package executions against the UNION of all open solutions.
  let nextExecutions = current.executionsByPackage
  let executionsChanged = false
  if (Object.keys(current.executionsByPackage).length > 0) {
    const pruned: Record<string, SsisPackageExecutionState> = {}
    for (const [pkgId, exec] of Object.entries(current.executionsByPackage)) {
      if (!workspaceCleared && validPackageIds.has(pkgId)) {
        pruned[pkgId] = exec
      } else {
        hooks.rememberRunPackageTombstone(exec.runId, pkgId)
        hooks.releaseLocalLongRun(exec.runId)
        executionsChanged = true
      }
    }
    if (executionsChanged) nextExecutions = pruned
  }

  const prunePkgMap = <T,>(map: Readonly<Record<string, T>>) =>
    workspaceCleared
      ? { map: {} as Readonly<Record<string, T>>, changed: Object.keys(map).length > 0 }
      : pruneRecordByKeys(map, validPackageIds)

  const prunedAttached = prunePkgMap<readonly SsisDataViewerAttachSpec[]>(current.attachedViewersByPackage)
  const prunedLive = prunePkgMap<Readonly<Record<string, SsisLiveDataViewerState>>>(current.liveViewersByPackage)
  const prunedDiag = prunePkgMap<SsisPackageDiagnosticsState>(current.diagnosticsByPackage)
  const prunedPort = prunePkgMap<SsisPackagePortabilityState>(current.portabilityByPackage)
  const prunedPerf = prunePkgMap<SsisPerfSnapshot>(current.perfByPackage)
  const prunedHeat = prunePkgMap<boolean>(current.heatMapEnabledByPackage)
  const prunedReloadSeq = prunePkgMap<number>(current.packageReloadSeqByPackage)

  if (workspaceCleared) {
    hooks.lintGenByPackage.clear()
    hooks.validateGenByPackage.clear()
    hooks.portabilityGenByPackage.clear()
    hooks.livePerfRunsByPackage.clear()
    hooks.packageNodeMetaByPackage.clear()
  } else {
    for (const pkgId of [...hooks.lintGenByPackage.keys()]) if (!validPackageIds.has(pkgId)) hooks.lintGenByPackage.delete(pkgId)
    for (const pkgId of [...hooks.validateGenByPackage.keys()]) if (!validPackageIds.has(pkgId)) hooks.validateGenByPackage.delete(pkgId)
    for (const pkgId of [...hooks.portabilityGenByPackage.keys()]) if (!validPackageIds.has(pkgId)) hooks.portabilityGenByPackage.delete(pkgId)
    for (const pkgId of [...hooks.livePerfRunsByPackage.keys()]) if (!validPackageIds.has(pkgId)) hooks.livePerfRunsByPackage.delete(pkgId)
    for (const pkgId of [...hooks.packageNodeMetaByPackage.keys()]) if (!validPackageIds.has(pkgId)) hooks.packageNodeMetaByPackage.delete(pkgId)
  }

  const prunedConns = pruneRecordByKeys(current.connectionsByProject, loadedProjectIds)
  const prunedEnvMatrix = pruneRecordByKeys(current.envMatrixByProject, loadedProjectIds)
  const prunedEnvPreviewCol = pruneRecordByKeys(current.envPreviewColumnByProject, loadedProjectIds)
  const prunedEnvPreview = pruneRecordByKeys(current.envPreviewByProject, loadedProjectIds)
  const prunedSharedBySol = pruneRecordByKeys(current.sharedScriptsBySolution, solutionIds)
  const prunedBpsBySol = pruneRecordByKeys(current.blueprintsBySolution, solutionIds)

  let nextTestResults = current.testResults
  let testResultsChanged = false
  if (workspaceCleared && Object.keys(current.testResults).length > 0) {
    nextTestResults = {}
    testResultsChanged = true
  } else if (prunedConns.changed && Object.keys(current.testResults).length > 0) {
    const remainingConnIds = new Set<string>()
    for (const list of Object.values(prunedConns.map)) for (const c of list) remainingConnIds.add(c.id)
    const nextTests: Record<string, SsisTestConnectionResult> = {}
    for (const [cid, res] of Object.entries(current.testResults)) {
      if (remainingConnIds.has(cid)) nextTests[cid] = res
      else testResultsChanged = true
    }
    if (testResultsChanged) nextTestResults = nextTests
  }
  // A refusal says "trust this folder"; once the folder is trusted the connection is simply untested again.
  const blocked = Object.entries(nextTestResults).filter(([, res]) => res.status === 'untrusted').map(([cid]) => cid)
  if (blocked.length > 0) {
    const restrictedConnIds = new Set<string>()
    for (const project of allProjects) if (!project.trusted) for (const c of project.connectionManagers) restrictedConnIds.add(c.id)
    for (const [ownerId, list] of Object.entries(prunedConns.map)) {
      const trusted = allProjects.find(p => p.id === ownerId)?.trusted ?? solutionForPackage(workspaces, ownerId)?.trusted
      if (!trusted) for (const c of list) restrictedConnIds.add(c.id)
    }
    const stale = new Set(blocked.filter(cid => !restrictedConnIds.has(cid)))
    if (stale.size > 0) {
      nextTestResults = Object.fromEntries(Object.entries(nextTestResults).filter(([cid]) => !stale.has(cid)))
      testResultsChanged = true
    }
  }

  const nextConnectionEditor = current.connectionEditor && validLoadedId(loadedProjectIds, current.connectionEditor.projectId)
    ? current.connectionEditor
    : null
  const nextSearchSolutionId = current.searchSolutionId && solutionIds.has(current.searchSolutionId)
    ? current.searchSolutionId
    : null
  const nextSearchProjectId = current.searchProjectId && loadedProjectIds.has(current.searchProjectId)
    ? current.searchProjectId
    : null
  const nextDeployModalProjectId = current.deployModalProjectId && loadedProjectIds.has(current.deployModalProjectId)
    ? current.deployModalProjectId
    : null
  const nextDeployModalOpen = current.deployModalOpen && (nextDeployModalProjectId !== null || loadedProjectIds.size > 0)
  const nextNewProjectSolutionId = current.newProjectSolutionId && solutionIds.has(current.newProjectSolutionId)
    ? current.newProjectSolutionId
    : null
  const nextPluginsSolutionId = current.pluginsSolutionId && solutionIds.has(current.pluginsSolutionId)
    ? current.pluginsSolutionId
    : (activeSolutionId ?? null)

  const activeSharedScripts = activeSolutionId ? (prunedSharedBySol.map[activeSolutionId] ?? []) : []
  const activeBlueprints = activeSolutionId ? (prunedBpsBySol.map[activeSolutionId] ?? []) : []

  const patch: Partial<SsisStudioSnapshot> = {
    workspace: activeWorkspace,
    workspaces,
    activeSolutionId,
    unlockModalProjectId: unlockStillValid,
    openPackages,
    activePackageId,
    activeScriptSession: nextScriptSession,
    activeScriptDiagnostics: nextScriptDiagnostics,
    activeScriptBuildOutcome: nextScriptBuildOutcome,
    ...(executionsChanged ? { executionsByPackage: nextExecutions } : {}),
    ...(prunedPerf.changed ? { perfByPackage: prunedPerf.map } : {}),
    ...(prunedHeat.changed ? { heatMapEnabledByPackage: prunedHeat.map } : {}),
    ...(prunedAttached.changed ? { attachedViewersByPackage: prunedAttached.map } : {}),
    ...(prunedLive.changed ? { liveViewersByPackage: prunedLive.map } : {}),
    ...(prunedDiag.changed ? { diagnosticsByPackage: prunedDiag.map } : {}),
    ...(prunedPort.changed ? { portabilityByPackage: prunedPort.map } : {}),
    ...(prunedConns.changed ? { connectionsByProject: prunedConns.map } : {}),
    ...(prunedEnvMatrix.changed ? { envMatrixByProject: prunedEnvMatrix.map } : {}),
    ...(prunedEnvPreviewCol.changed ? { envPreviewColumnByProject: prunedEnvPreviewCol.map } : {}),
    ...(prunedEnvPreview.changed ? { envPreviewByProject: prunedEnvPreview.map } : {}),
    ...(prunedSharedBySol.changed ? { sharedScriptsBySolution: prunedSharedBySol.map } : {}),
    ...(prunedBpsBySol.changed ? { blueprintsBySolution: prunedBpsBySol.map } : {}),
    ...(activeSharedScripts !== current.sharedScripts ? { sharedScripts: activeSharedScripts } : {}),
    ...(activeBlueprints !== current.blueprints ? { blueprints: activeBlueprints } : {}),
    ...(testResultsChanged ? { testResults: nextTestResults } : {}),
    ...(nextConnectionEditor !== current.connectionEditor ? { connectionEditor: nextConnectionEditor } : {}),
    ...(nextSearchSolutionId !== current.searchSolutionId ? { searchSolutionId: nextSearchSolutionId } : {}),
    ...(nextSearchProjectId !== current.searchProjectId ? { searchProjectId: nextSearchProjectId } : {}),
    ...(nextDeployModalProjectId !== current.deployModalProjectId ? { deployModalProjectId: nextDeployModalProjectId } : {}),
    ...(nextDeployModalOpen !== current.deployModalOpen ? { deployModalOpen: nextDeployModalOpen } : {}),
    ...(nextNewProjectSolutionId !== current.newProjectSolutionId ? { newProjectSolutionId: nextNewProjectSolutionId } : {}),
    ...(nextPluginsSolutionId !== current.pluginsSolutionId ? { pluginsSolutionId: nextPluginsSolutionId } : {}),
    ...(prunedReloadSeq.changed ? { packageReloadSeqByPackage: prunedReloadSeq.map } : {}),
    ...(workspaceCleared ? {
      filter: '',
      selectedNodeKey: null,
      activePanelId: null,
      activeTab: 'overview',
      testingConnectionIds: [],
      sharedScripts: [],
      sharedScriptsBySolution: {},
      blueprints: [],
      blueprintsBySolution: {},
      blueprintUpdateModalOpen: false,
      blueprintUpdateFilter: null,
      searchDockOpen: false,
      searchLoading: false,
      searchError: '',
      searchResult: null,
      searchUnloadedProjects: [],
      searchExecutedQuery: '',
      searchExecutedMode: 'search',
      pendingNavigationTarget: null,
      semanticDiffOpen: false,
      semanticDiffTarget: null
    } : {}),
    ...(!workspaceCleared && current.restoringWorkspaceName !== null ? { restoringWorkspaceName: null } : {})
  }

  return {
    patch,
    workspaces,
    activeWorkspace,
    workspaceCleared,
    addedSolutionIds,
    closedEvents
  }
}

function validLoadedId(set: ReadonlySet<string>, id: string): boolean {
  return set.has(id)
}
