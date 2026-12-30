import type { SsisHostTargetBand } from '../../../shared/ssis-host/methods'
import type { SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts.ts'
import {
  canonicalPathHash,
  normalizeCanonicalComparison,
  SsisPathViolationError
} from '../../ssis-workspace-registry'
import { folderLabelsOf } from './folder-labels'
import {
  mapHostState,
  type ActiveProjectRecord,
  type OpenSolutionRecord,
  type SsisResolvedConnectionProject,
  type SsisResolvedPackageTarget,
  type SsisResolvedSearchWorkspace,
  type SsisStudioSessionDeps
} from './types'

export function findOpenSolutionByPath(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  canonicalPath: string,
  platform: NodeJS.Platform
): OpenSolutionRecord | undefined {
  const cmp = normalizeCanonicalComparison(canonicalPath, platform)
  for (const sol of sessions.values()) {
    if (normalizeCanonicalComparison(sol.canonicalPath, platform) === cmp) {
      return sol
    }
  }
  return undefined
}

export function activeSolutionOf(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  activeSolutionId: string | null
): OpenSolutionRecord | undefined {
  if (activeSolutionId) {
    const found = sessions.get(activeSolutionId)
    if (found) return found
  }
  for (const sol of sessions.values()) return sol
  return undefined
}

export function resolveSolutionById(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  activeSolutionId: string | null,
  solutionId: string | undefined,
  requireExplicit: boolean
): OpenSolutionRecord | undefined {
  if (solutionId !== undefined) {
    const found = sessions.get(solutionId)
    if (!found && requireExplicit) {
      throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
    }
    return found
  }
  return activeSolutionOf(sessions, activeSolutionId)
}

export function findProjectWithSolution(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  projectId: string
): { readonly solution: OpenSolutionRecord; readonly record: ActiveProjectRecord } | undefined {
  for (const solution of sessions.values()) {
    const record = solution.projects.get(projectId)
    if (record) return { solution, record }
  }
  return undefined
}

export function requireProjectWithSolution(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  projectId: string
): { readonly solution: OpenSolutionRecord; readonly record: ActiveProjectRecord } {
  const found = findProjectWithSolution(sessions, projectId)
  if (!found) throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
  return found
}

export function resolveConnectionProjectInSessions(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  platform: NodeJS.Platform,
  projectId: string
): SsisResolvedConnectionProject {
  if (sessions.size === 0) throw new Error('No SSIS workspace session is active.')
  for (const sol of sessions.values()) {
    if (sol.kind === 'standalone' && sol.standalonePackage) {
      if (projectId === sol.solutionId || projectId === sol.standalonePackage.id) {
        return {
          solutionId: sol.solutionId,
          solutionSessionId: sol.solutionSessionId,
          projectId: sol.standalonePackage.id,
          projectName: sol.standalonePackage.name,
          projectKey: `standalone:${canonicalPathHash(sol.canonicalPath, platform)}`,
          canonicalRoot: sol.canonicalRoot,
          canonicalPath: sol.canonicalPath,
          isStandalone: true,
          packages: [sol.standalonePackage]
        }
      }
    }
    const rec = sol.projects.get(projectId)
    if (rec) {
      return {
        solutionId: sol.solutionId,
        solutionSessionId: sol.solutionSessionId,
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
  }
  throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
}

export function resolvePackageTargetInSessions(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  registry: SsisStudioSessionDeps['registry'],
  packageId: string
): SsisResolvedPackageTarget {
  const handle = registry.get(packageId)
  if (!handle || (handle.kind !== 'file' && handle.kind !== 'standalone')) {
    throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
  }
  for (const sol of sessions.values()) {
    if (sol.standalonePackage?.id === packageId) {
      return {
        solutionId: sol.solutionId,
        packageId,
        solutionSessionId: sol.solutionSessionId,
        canonicalRoot: handle.canonicalRoot,
        canonicalPath: handle.canonicalPath,
        relativePath: sol.standalonePackage.relativePath
      }
    }
    for (const rec of sol.projects.values()) {
      const pkg = rec.summary.packages.find(item => item.id === packageId)
      if (pkg) {
        if (rec.summary.state !== 'loaded') {
          throw new Error(`Project "${rec.name}" must be loaded and unlocked before opening packages.`)
        }
        return {
          solutionId: sol.solutionId,
          packageId,
          projectId: rec.handle.id,
          projectKey: rec.projectKey,
          solutionSessionId: sol.solutionSessionId,
          canonicalRoot: handle.canonicalRoot,
          canonicalPath: handle.canonicalPath,
          relativePath: pkg.relativePath,
          targetServerVersion: rec.summary.targetServerVersion
        }
      }
    }
  }
  throw new SsisPathViolationError('Package does not belong to the active SSIS workspace.')
}

export function resolveScopedPackageTargetInSessions(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  registry: SsisStudioSessionDeps['registry'],
  projectId: string | undefined,
  packageId: string
): {
  readonly solutionSessionId: string
  readonly ownerProjectId: string
  readonly rootPath: string
  readonly packagePath: string
  readonly projectPath?: string
  readonly projectKey?: string
} {
  for (const sol of sessions.values()) {
    if (sol.kind === 'standalone' && sol.standalonePackage?.id === packageId) {
      return {
        solutionSessionId: sol.solutionSessionId,
        ownerProjectId: sol.standalonePackage.id,
        rootPath: sol.canonicalRoot,
        packagePath: sol.canonicalPath
      }
    }
  }
  if (projectId) {
    const { solution, record: rec } = requireProjectWithSolution(sessions, projectId)
    if (!rec.summary.packages.some(p => p.id === packageId)) {
      throw new SsisPathViolationError('Package handle does not belong to the specified project.')
    }
    const pkgHandle = registry.get(packageId)
    if (!pkgHandle) throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
    return {
      solutionSessionId: solution.solutionSessionId,
      ownerProjectId: rec.handle.id,
      rootPath: rec.handle.canonicalRoot,
      packagePath: pkgHandle.canonicalPath,
      projectPath: rec.handle.canonicalPath,
      projectKey: rec.projectKey
    }
  }
  for (const sol of sessions.values()) {
    for (const rec of sol.projects.values()) {
      if (rec.summary.packages.some(p => p.id === packageId)) {
        const pkgHandle = registry.get(packageId)
        if (!pkgHandle) break
        return {
          solutionSessionId: sol.solutionSessionId,
          ownerProjectId: rec.handle.id,
          rootPath: rec.handle.canonicalRoot,
          packagePath: pkgHandle.canonicalPath,
          projectPath: rec.handle.canonicalPath,
          projectKey: rec.projectKey
        }
      }
    }
  }
  throw new SsisPathViolationError('Package handle is not registered in the active workspace.')
}

export function toSearchWorkspace(sol: OpenSolutionRecord): SsisResolvedSearchWorkspace {
  if (sol.kind === 'standalone' && sol.standalonePackage) {
    return {
      solutionId: sol.solutionId,
      solutionSessionId: sol.solutionSessionId,
      projects: [],
      standalonePackage: {
        packageId: sol.standalonePackage.id,
        packageName: sol.standalonePackage.name,
        rootPath: sol.canonicalRoot,
        packagePath: sol.canonicalPath,
        relativePath: sol.standalonePackage.relativePath,
        locked: false
      }
    }
  }
  return {
    solutionId: sol.solutionId,
    solutionSessionId: sol.solutionSessionId,
    projects: [...sol.projects.values()].map(rec => ({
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
  }
}

export async function buildSingleSolutionSnapshot(
  sol: OpenSolutionRecord,
  deps: SsisStudioSessionDeps,
  storage: Awaited<ReturnType<SsisStudioSessionDeps['vault']['state']>>,
  installedBands?: readonly SsisHostTargetBand[]
): Promise<SsisWorkspaceSnapshot> {
  const trusted = await deps.trust.isTrusted(sol.canonicalRoot)
  const recentMeta = typeof deps.recent.findByPath === 'function'
    ? deps.recent.findByPath(sol.canonicalPath)
    : undefined
  return {
    kind: sol.kind,
    solutionId: sol.solutionId,
    name: sol.name,
    displayLocation: sol.displayLocation,
    ...(sol.format ? { format: sol.format } : {}),
    trusted,
    ...(sol.startupProjectId ? { startupProjectId: sol.startupProjectId } : {}),
    projects: [...sol.projects.values()].map(rec => rec.summary),
    ...(sol.standalonePackage ? { standalonePackage: sol.standalonePackage } : {}),
    vaultAvailable: storage.available,
    ...(storage.reason ? { vaultReason: storage.reason } : {}),
    hostState: mapHostState(deps.host, installedBands),
    ...(recentMeta?.alias ? { alias: recentMeta.alias } : {}),
    ...(recentMeta?.color ? { color: recentMeta.color } : {}),
    ...(recentMeta?.favorite ? { favorite: true } : {})
  }
}

export async function buildWorkspaceSnapshot(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  activeSolutionId: string | null,
  deps: SsisStudioSessionDeps,
  installedBands?: readonly SsisHostTargetBand[]
): Promise<SsisWorkspaceSnapshot> {
  const storage = await deps.vault.state()
  const open: { readonly path: string; readonly snapshot: SsisWorkspaceSnapshot }[] = []
  for (const sol of sessions.values()) {
    open.push({ path: sol.canonicalPath, snapshot: await buildSingleSolutionSnapshot(sol, deps, storage, installedBands) })
  }
  const labels = folderLabelsOf(open.map(({ path, snapshot }) => ({ name: snapshot.alias?.trim() || snapshot.name, path })))
  const workspaces = open.map(({ snapshot }, index) => labels[index] ? { ...snapshot, folderLabel: labels[index] } : snapshot)
  const active = activeSolutionOf(sessions, activeSolutionId)
  if (!active) {
    return {
      kind: 'none',
      name: '',
      displayLocation: '',
      trusted: false,
      projects: [],
      vaultAvailable: storage.available,
      ...(storage.reason ? { vaultReason: storage.reason } : {}),
      hostState: mapHostState(deps.host, installedBands),
      workspaces
    }
  }
  const activeSnap = workspaces.find(w => w.solutionId === active.solutionId) ?? workspaces[0]!
  return {
    ...activeSnap,
    workspaces,
    activeSolutionId: active.solutionId
  }
}
