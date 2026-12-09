import type { SsisProtectionLevel, SsisUpdateSolutionMetaInput } from '../../../shared/ssis-studio/contracts.ts'
import type { SsisRecentKind } from '../../ssis-recent'
import { SsisPathViolationError } from '../../ssis-workspace-registry'
import type { SsisBackendRequestTracker } from './request-tracker'
import type { SsisSecretStagingManager } from './secret-staging'
import type { SsisStudioSessionDeps, OpenSolutionRecord, SsisRequestBackendFn } from './types'
import { collectSolutionHandleIds, collectSolutionProjectAndPackageIds } from './types'

export async function teardownSingleSolution(
  target: OpenSolutionRecord,
  remainingSolutions: number,
  deps: SsisStudioSessionDeps,
  secretStaging: SsisSecretStagingManager,
  requestBackend: SsisRequestBackendFn
): Promise<void> {
  const { projectIds, packageIds } = collectSolutionProjectAndPackageIds(target)
  for (const pid of projectIds) {
    deps.vault.scrubProjectSession(pid)
    secretStaging.scrubForProject(pid)
    deps.onProjectSecretsCleared?.(pid)
  }
  secretStaging.scrubForSolution(target.solutionId)
  deps.registry.deleteHandles(collectSolutionHandleIds(target))
  deps.registry.deleteHandlesForSolution?.(target.solutionId)

  if (deps.onSolutionClosed) {
    await Promise.resolve(deps.onSolutionClosed(target.solutionId, projectIds, packageIds, remainingSolutions)).catch(() => {})
  } else if (remainingSolutions === 0) {
    await Promise.resolve(deps.onWorkspaceClosed?.()).catch(() => {})
  }

  await requestBackend('ssisStudio.closeSolution', { solutionSessionId: target.solutionSessionId }).catch(() => {})
  if (remainingSolutions === 0 && deps.host?.supported) {
    await deps.host.reset().catch(() => {})
  }
}

export async function teardownAllSolutions(
  priorSolutions: readonly OpenSolutionRecord[],
  deps: SsisStudioSessionDeps,
  secretStaging: SsisSecretStagingManager,
  requestBackend: SsisRequestBackendFn
): Promise<void> {
  deps.vault.scrubAllSessions()
  secretStaging.scrubAll()
  deps.onProjectSecretsCleared?.()
  for (const sol of priorSolutions) {
    deps.registry.deleteHandles(collectSolutionHandleIds(sol))
    deps.registry.deleteHandlesForSolution?.(sol.solutionId)
  }

  if (deps.onSolutionClosed && priorSolutions.length > 0) {
    for (let i = 0; i < priorSolutions.length; i++) {
      const sol = priorSolutions[i]!
      const { projectIds, packageIds } = collectSolutionProjectAndPackageIds(sol)
      await Promise.resolve(deps.onSolutionClosed(sol.solutionId, projectIds, packageIds, priorSolutions.length - 1 - i)).catch(() => {})
    }
  } else {
    await Promise.resolve(deps.onWorkspaceClosed?.()).catch(() => {})
  }
  for (const sol of priorSolutions) {
    await requestBackend('ssisStudio.closeSolution', { solutionSessionId: sol.solutionSessionId }).catch(() => {})
  }
  if (deps.host?.supported) {
    await deps.host.reset().catch(() => {})
  }
}

export async function commitReplacementSolutions(
  priorSolutions: readonly OpenSolutionRecord[],
  nextRecord: OpenSolutionRecord,
  sessions: Map<string, OpenSolutionRecord>,
  deps: SsisStudioSessionDeps,
  secretStaging: SsisSecretStagingManager,
  requestBackend: SsisRequestBackendFn
): Promise<void> {
  for (const prior of priorSolutions) {
    const { projectIds } = collectSolutionProjectAndPackageIds(prior)
    for (const pid of projectIds) {
      deps.vault.scrubProjectSession(pid)
      secretStaging.scrubForProject(pid)
      deps.onProjectSecretsCleared?.(pid)
    }
    secretStaging.scrubForSolution(prior.solutionId)
    deps.registry.deleteHandles(collectSolutionHandleIds(prior))
    deps.registry.deleteHandlesForSolution?.(prior.solutionId)
  }
  sessions.clear()
  sessions.set(nextRecord.solutionId, nextRecord)

  if (priorSolutions.length > 0) {
    if (deps.onSolutionClosed) {
      for (const prior of priorSolutions) {
        const { projectIds, packageIds } = collectSolutionProjectAndPackageIds(prior)
        await Promise.resolve(deps.onSolutionClosed(prior.solutionId, projectIds, packageIds, sessions.size)).catch(() => {})
      }
    } else {
      await Promise.resolve(deps.onWorkspaceClosed?.()).catch(() => {})
    }
    for (const prior of priorSolutions) {
      await requestBackend('ssisStudio.closeSolution', { solutionSessionId: prior.solutionSessionId }).catch(() => {})
    }
  }
}

export function applyPackageMetadataPatch(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  packageId: string,
  patch: { readonly executableCount?: number; readonly hasLayoutSidecar?: boolean; readonly protectionLevel?: SsisProtectionLevel }
): boolean {
  for (const sol of sessions.values()) {
    if (sol.standalonePackage?.id === packageId) {
      const cur = sol.standalonePackage
      const next = { ...cur, ...patch }
      if (next.executableCount !== cur.executableCount || next.hasLayoutSidecar !== cur.hasLayoutSidecar || next.protectionLevel !== cur.protectionLevel) {
        sol.standalonePackage = next
        return true
      }
      return false
    }
    for (const rec of sol.projects.values()) {
      const index = rec.summary.packages.findIndex(item => item.id === packageId)
      if (index < 0) continue
      const cur = rec.summary.packages[index]
      const next = { ...cur, ...patch }
      if (next.executableCount !== cur.executableCount || next.hasLayoutSidecar !== cur.hasLayoutSidecar || next.protectionLevel !== cur.protectionLevel) {
        const packages = [...rec.summary.packages]
        packages[index] = next
        rec.summary = { ...rec.summary, packages }
        return true
      }
      return false
    }
  }
  return false
}

function recentKindOf(sol: OpenSolutionRecord): SsisRecentKind {
  if (sol.kind === 'solution') return sol.format ?? 'sln'
  if (sol.kind === 'project') return 'dtproj'
  return 'dtsx'
}

export async function updateSolutionMetaInStore(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  deps: SsisStudioSessionDeps,
  input: SsisUpdateSolutionMetaInput
): Promise<void> {
  await deps.recent.load()
  const patch = {
    ...(input.alias !== undefined ? { alias: input.alias } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.favorite !== undefined ? { favorite: input.favorite } : {})
  }
  if (input.solutionId) {
    const sol = sessions.get(input.solutionId)
    if (!sol) throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
    const firstVersion = sol.startupProjectId ? sol.projects.get(sol.startupProjectId)?.summary.targetServerVersion : undefined
    await deps.recent.upsertMetaByPath({
      path: sol.canonicalPath,
      kind: recentKindOf(sol),
      ...(firstVersion ? { targetSqlVersion: firstVersion } : {}),
      ...(sol.kind !== 'standalone' ? { projectCount: sol.projects.size } : {})
    }, patch)
  } else if (input.recentId) {
    await deps.recent.updateMeta(input.recentId, patch)
  }
}

export function resetAllSessions(
  priorSolutions: readonly OpenSolutionRecord[],
  deps: SsisStudioSessionDeps,
  secretStaging: SsisSecretStagingManager,
  requests: SsisBackendRequestTracker
): void {
  deps.vault.scrubAllSessions()
  secretStaging.scrubAll()
  deps.onProjectSecretsCleared?.()
  if (deps.onSolutionClosed && priorSolutions.length > 0) {
    for (let i = 0; i < priorSolutions.length; i++) {
      const sol = priorSolutions[i]!
      const { projectIds, packageIds } = collectSolutionProjectAndPackageIds(sol)
      void Promise.resolve(deps.onSolutionClosed(sol.solutionId, projectIds, packageIds, priorSolutions.length - 1 - i)).catch(() => {})
    }
  }
  void Promise.resolve(deps.onWorkspaceClosed?.()).catch(() => {})
  deps.registry.clearAll()
  requests.resetAll()
  for (const sol of priorSolutions) {
    void deps.backend.request('ssisStudio.closeSolution', { solutionSessionId: sol.solutionSessionId }).catch(() => {})
  }
}
