import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisExecutionTargetSelection, SsisExecutionTargetsSnapshot } from '../../../../shared/ssis-studio/portability'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import { emptySsisWorkspace, type SsisSolutionClosedEvent, type SsisStudioSnapshot } from './types'

export function solutionKeyOf(ws: SsisWorkspaceSnapshot): string {
  return ws.solutionId ?? (ws.kind === 'none' ? '' : `${ws.kind}:${ws.name}:${ws.displayLocation}`)
}

function targetSelection(snapshot: SsisExecutionTargetsSnapshot | null, solutionId?: string): SsisExecutionTargetSelection | null {
  return snapshot?.solutionTargets?.find(item => item.solutionId === solutionId) ?? snapshot
}

/** A designer can stay visible while the router switches to another solution. */
export function executionTargetsForSolution(
  snapshot: SsisExecutionTargetsSnapshot | null,
  solutionId: string | undefined
): SsisExecutionTargetsSnapshot | null {
  const owner = targetSelection(snapshot, solutionId)
  if (!snapshot || !owner || (snapshot.selectedTargetId === owner.selectedTargetId && snapshot.resolvedTargetId === owner.resolvedTargetId)) return snapshot
  return {
    ...snapshot, selectedTargetId: owner.selectedTargetId, resolvedTargetId: owner.resolvedTargetId,
    targets: snapshot.targets.map(target => ({ ...target, isDefault: target.targetId === owner.resolvedTargetId }))
  }
}

/** Changing focus alone must not invalidate another solution's portability reports. */
export function packagesWithTargetChanges(current: SsisStudioSnapshot, next: SsisExecutionTargetsSnapshot): string[] {
  const changed: string[] = []
  for (const pkg of current.openPackages) {
    if (!current.portabilityByPackage[pkg.id]) continue
    const owner = pkg.solutionId ?? solutionForPackage(activeWorkspacesFromSnapshot(current), pkg.id)?.solutionId
    const before = targetSelection(current.executionTargets, owner)
    const after = targetSelection(next, owner)
    if (before?.selectedTargetId !== after?.selectedTargetId || before?.resolvedTargetId !== after?.resolvedTargetId) changed.push(pkg.id)
  }
  return changed
}

export function portabilityTarget(current: SsisStudioSnapshot, packageId: string, override?: string) {
  const owner = current.openPackages.find(pkg => pkg.id === packageId)?.solutionId
    ?? solutionForPackage(activeWorkspacesFromSnapshot(current), packageId)?.solutionId
  const targets = targetSelection(current.executionTargets, owner)
  const requestedTargetId = override ?? targets?.selectedTargetId
  const effectiveTargetId = requestedTargetId === targets?.selectedTargetId ? targets?.resolvedTargetId ?? requestedTargetId : requestedTargetId
  return { requestedTargetId, effectiveTargetId }
}

/** The one name an open solution is shown under: its alias or name, with main's label while another open one has the same. */
export function solutionDisplayName(ws: Pick<SsisWorkspaceSnapshot, 'name' | 'alias' | 'folderLabel'>): string {
  const base = ws.alias?.trim() || ws.name
  return ws.folderLabel ? `${base} (${ws.folderLabel})` : base
}

/** Whether a solution's shared scripts and blueprints can be listed and used: both are read through a loaded project. */
export function librariesAvailable(ws: Pick<SsisWorkspaceSnapshot, 'projects'>): boolean {
  return ws.projects.length === 0 || ws.projects.some(project => project.state === 'loaded')
}

/** How a shared script opens: through a loaded project that uses it, else its solution's first loaded one; undefined when none is loaded. */
export function sharedScriptOpenRequest(ws: Pick<SsisWorkspaceSnapshot, 'projects'>, entry: SsisSharedScriptIndexEntry): {
  readonly projectId: string
  readonly sourcePath: string
  readonly scriptName: string
  readonly packageName?: string
} | undefined {
  const loaded = ws.projects.filter(p => p.state === 'loaded')
  const usage = entry.usages.find(item => loaded.some(p => p.id === item.projectId))
  const projectId = usage?.projectId ?? loaded[0]?.id
  if (!projectId) return undefined
  return { projectId, sourcePath: entry.sourcePath, scriptName: entry.name, ...(usage ? { packageName: usage.packageName } : {}) }
}

/** The shared script a Solution Explorer node key stands for, with its solution. */
export function sharedScriptForNodeKey(
  workspaces: readonly SsisWorkspaceSnapshot[],
  sharedScriptsBySolution: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>>,
  key: string
): { readonly workspace: SsisWorkspaceSnapshot; readonly entry: SsisSharedScriptIndexEntry } | undefined {
  for (const workspace of workspaces) {
    const id = workspace.solutionId
    const entry = id ? sharedScriptsBySolution[id]?.find(item => key === `shared-script:${id}:${item.sourcePath}`) : undefined
    if (entry) return { workspace, entry }
  }
  return undefined
}

/**
 * Normalizes an incoming `SsisWorkspaceSnapshot` from Main (either PR 6 multi-solution snapshot carrying
 * `workspaces` + `activeSolutionId`, or a legacy single-solution mock without `workspaces`) into an
 * ordered list of open solutions and the preferred active solution ID.
 */
export function normalizeIncomingWorkspaces(
  incoming: SsisWorkspaceSnapshot,
  currentActiveSolutionId: string | null,
  previousWorkspaces: readonly SsisWorkspaceSnapshot[],
  platform?: string
): {
  readonly workspaces: readonly SsisWorkspaceSnapshot[]
  readonly activeSolutionId: string | null
  readonly activeWorkspace: SsisWorkspaceSnapshot
  readonly addedSolutionIds: readonly string[]
  readonly closedSolutions: readonly SsisWorkspaceSnapshot[]
} {
  const rawList: readonly SsisWorkspaceSnapshot[] = incoming.workspaces && incoming.workspaces.length > 0
    ? incoming.workspaces.filter(w => w.kind !== 'none')
    : incoming.kind === 'none'
      ? []
      : [incoming]

  const workspaces: SsisWorkspaceSnapshot[] = rawList.map(w => ({
    ...w,
    ...(w.solutionId ? {} : { solutionId: solutionKeyOf(w) })
  }))

  const prevIds = new Set(previousWorkspaces.map(solutionKeyOf).filter(Boolean))
  const nextIds = new Set(workspaces.map(solutionKeyOf).filter(Boolean))
  const addedSolutionIds = workspaces.map(solutionKeyOf).filter(id => id && !prevIds.has(id))
  const closedSolutions = previousWorkspaces.filter(w => {
    const id = solutionKeyOf(w)
    return id !== '' && !nextIds.has(id)
  })

  if (workspaces.length === 0) {
    const empty: SsisWorkspaceSnapshot = {
      ...emptySsisWorkspace(platform),
      vaultAvailable: incoming.vaultAvailable,
      ...(incoming.vaultReason ? { vaultReason: incoming.vaultReason } : {}),
      hostState: incoming.hostState,
      workspaces: []
    }
    return {
      workspaces: [],
      activeSolutionId: null,
      activeWorkspace: empty,
      addedSolutionIds,
      closedSolutions
    }
  }

  const incomingActiveId = incoming.activeSolutionId ?? incoming.solutionId ?? solutionKeyOf(workspaces[0]!)
  const keepCurrentActive = currentActiveSolutionId !== null
    && addedSolutionIds.length === 0
    && !incoming.alreadyOpen
    && nextIds.has(currentActiveSolutionId)

  const resolvedActiveId = keepCurrentActive
    ? currentActiveSolutionId
    : (nextIds.has(incomingActiveId) ? incomingActiveId : solutionKeyOf(workspaces[workspaces.length - 1]!))

  const matched = workspaces.find(w => solutionKeyOf(w) === resolvedActiveId) ?? workspaces[0]!
  const activeWorkspace: SsisWorkspaceSnapshot = {
    ...matched,
    workspaces,
    activeSolutionId: resolvedActiveId,
    ...(incoming.alreadyOpen ? { alreadyOpen: true } : {})
  }

  return {
    workspaces,
    activeSolutionId: resolvedActiveId,
    activeWorkspace,
    addedSolutionIds,
    closedSolutions
  }
}

export function solutionById(
  workspaces: readonly SsisWorkspaceSnapshot[],
  solutionId?: string | null
): SsisWorkspaceSnapshot | undefined {
  if (!solutionId) return undefined
  return workspaces.find(w => w.solutionId === solutionId || solutionKeyOf(w) === solutionId)
}

export function solutionForProject(
  workspaces: readonly SsisWorkspaceSnapshot[],
  projectId: string
): SsisWorkspaceSnapshot | undefined {
  for (const ws of workspaces) {
    if (ws.kind === 'standalone' && (ws.standalonePackage?.id === projectId || ws.solutionId === projectId)) {
      return ws
    }
    if (ws.projects.some(p => p.id === projectId)) return ws
  }
  return undefined
}

export function solutionForPackage(
  workspaces: readonly SsisWorkspaceSnapshot[],
  packageId: string
): SsisWorkspaceSnapshot | undefined {
  for (const ws of workspaces) {
    if (ws.standalonePackage?.id === packageId) return ws
    if (ws.projects.some(p => p.packages.some(pkg => pkg.id === packageId))) return ws
  }
  return undefined
}

export function allProjectsOf(workspaces: readonly SsisWorkspaceSnapshot[]): readonly SsisProjectSummary[] {
  const out: SsisProjectSummary[] = []
  for (const ws of workspaces) {
    for (const p of ws.projects) out.push(p)
  }
  return out
}

/** The projects a search of this scope leaves out because they are unloaded; the search itself never reports them. */
export function unloadedProjectsInScope(
  workspaces: readonly SsisWorkspaceSnapshot[],
  solutionId?: string | null,
  projectId?: string | null
): readonly SsisProjectSummary[] {
  const solution = solutionById(workspaces, solutionId)
  return allProjectsOf(solution ? [solution] : workspaces).filter(p => p.state === 'unloaded' && (!projectId || p.id === projectId))
}

export function projectByIdInWorkspaces(
  workspaces: readonly SsisWorkspaceSnapshot[],
  projectId: string
): SsisProjectSummary | undefined {
  for (const ws of workspaces) {
    const found = ws.projects.find(p => p.id === projectId)
    if (found) return found
  }
  return undefined
}

/** The listed connection manager for an id from the list itself or from Solution Explorer, whose project summary has its own ids. */
export function connectionViewFor(
  listed: readonly SsisConnectionManagerView[] | undefined,
  project: Pick<SsisProjectSummary, 'connectionManagers'> | undefined,
  connectionId: string
): SsisConnectionManagerView | undefined {
  const direct = listed?.find(view => view.id === connectionId)
  const summary = direct ? undefined : project?.connectionManagers.find(item => item.id === connectionId)
  if (!listed || !summary) return direct
  const pathOf = (relativePath: string) => relativePath.replaceAll('\\', '/').toLowerCase()
  const inProject = listed.filter(view => view.scope === 'project')
  return inProject.find(view => view.relativePath && pathOf(view.relativePath) === pathOf(summary.relativePath))
    ?? inProject.find(view => view.name.toLowerCase() === summary.name.toLowerCase())
}

/**
 * The key Solution Explorer marks for an edited connection manager. It goes by the one that was read, whose name the edit may
 * have changed: a project connection's own row, by id, then file, then name; for one inside a package, the package's row.
 */
export function editedConnectionRowKey(
  project: Pick<SsisProjectSummary, 'id' | 'connectionManagers'> | undefined,
  target: { readonly connectionId: string; readonly packageId?: string },
  read: Pick<SsisConnectionManagerView, 'scope' | 'packageId' | 'relativePath' | 'name'>
): string | undefined {
  const packageId = target.packageId ?? read.packageId
  if (read.scope === 'package') return packageId ? `package:${packageId}` : undefined
  if (!project) return undefined
  const pathOf = (relativePath: string) => relativePath.replaceAll('\\', '/').toLowerCase()
  const listed = project.connectionManagers
  const row = listed.find(item => item.id === target.connectionId)
    ?? (read.relativePath ? listed.find(item => pathOf(item.relativePath) === pathOf(read.relativePath!)) : undefined)
    ?? listed.find(item => item.name.toLowerCase() === read.name.toLowerCase())
  return row && `conn:${project.id}:${row.id}`
}

export function activeProjectIdInSnapshot(snap: Pick<SsisStudioSnapshot, 'workspace' | 'workspaces' | 'selectedNodeKey'>): string | undefined {
  const workspaces = activeWorkspacesFromSnapshot(snap)
  if (snap.selectedNodeKey) {
    const parts = snap.selectedNodeKey.split(':')
    if (parts.length >= 2) {
      const match = projectByIdInWorkspaces(workspaces, parts[1]!)
      if (match?.state === 'loaded') return match.id
    }
  }
  const ws = snap.workspace
  if (ws.kind === 'standalone') return ws.standalonePackage?.id ?? ws.solutionId
  const startup = ws.startupProjectId ? ws.projects.find(p => p.id === ws.startupProjectId && p.state === 'loaded') : undefined
  return startup?.id ?? ws.projects.find(p => p.state === 'loaded')?.id
}

export function projectIdsForSolution(ws: SsisWorkspaceSnapshot): readonly string[] {
  const ids = new Set<string>()
  if (ws.kind === 'standalone') {
    if (ws.solutionId) ids.add(ws.solutionId)
    if (ws.standalonePackage?.id) ids.add(ws.standalonePackage.id)
  }
  for (const p of ws.projects) ids.add(p.id)
  return [...ids]
}

export function packageIdsForSolution(ws: SsisWorkspaceSnapshot): readonly string[] {
  const ids = new Set<string>()
  if (ws.standalonePackage?.id) ids.add(ws.standalonePackage.id)
  for (const p of ws.projects) {
    for (const pkg of p.packages) ids.add(pkg.id)
  }
  return [...ids]
}

export function buildSolutionClosedEvent(
  closed: SsisWorkspaceSnapshot,
  remainingSolutions: number
): SsisSolutionClosedEvent {
  return {
    solutionId: solutionKeyOf(closed),
    projectIds: projectIdsForSolution(closed),
    packageIds: packageIdsForSolution(closed),
    remainingSolutions
  }
}

export function collectMultiWorkspaceValidIds(workspaces: readonly SsisWorkspaceSnapshot[]): {
  readonly solutionIds: ReadonlySet<string>
  readonly loadedProjectIds: ReadonlySet<string>
  readonly allProjectIds: ReadonlySet<string>
  readonly validPackageIds: ReadonlySet<string>
} {
  const solutionIds = new Set<string>()
  const loadedProjectIds = new Set<string>()
  const allProjectIds = new Set<string>()
  const validPackageIds = new Set<string>()

  for (const ws of workspaces) {
    if (ws.kind === 'none') continue
    const sid = solutionKeyOf(ws)
    if (sid) solutionIds.add(sid)
    if (ws.kind === 'standalone') {
      const standId = ws.standalonePackage?.id ?? ws.solutionId
      if (standId) {
        loadedProjectIds.add(standId)
        allProjectIds.add(standId)
      }
      if (ws.solutionId) {
        loadedProjectIds.add(ws.solutionId)
        allProjectIds.add(ws.solutionId)
      }
    }
    if (ws.standalonePackage) validPackageIds.add(ws.standalonePackage.id)
    for (const p of ws.projects) {
      allProjectIds.add(p.id)
      if (p.state === 'loaded') {
        loadedProjectIds.add(p.id)
        for (const pkg of p.packages) validPackageIds.add(pkg.id)
      }
    }
  }
  return { solutionIds, loadedProjectIds, allProjectIds, validPackageIds }
}

/**
 * Deterministic fingerprint of the open workspaces governing connection, shared-script,
 * and blueprint refreshes (excluding cosmetic alias/color/favorite updates).
 */
export function singleSolutionRefreshSignature(workspace: SsisWorkspaceSnapshot): string {
  if (workspace.kind === 'none') return 'none'
  const stand = workspace.standalonePackage
    ? `${workspace.standalonePackage.id}:${workspace.standalonePackage.protectionLevel}`
    : ''
  const projects = (workspace.projects ?? []).map(p => (
    `${p.id}:${p.state}:${p.trusted ? 1 : 0}:${p.vaultUnlocked ? 1 : 0}:`
    + `${(p.packages ?? []).map(pkg => pkg.id).join(',')}:`
    + `${(p.connectionManagers ?? []).map(cm => cm.id).join(',')}:`
    + `${(p.externalScripts ?? []).map(s => s.id).join(',')}`
  )).join('|')
  return `${workspace.kind}|${workspace.solutionId ?? ''}|${workspace.trusted ? 1 : 0}|${stand}|${projects}`
}

export function multiWorkspaceRefreshSignature(workspaces: readonly SsisWorkspaceSnapshot[]): string {
  if (workspaces.length === 0) return 'none'
  return workspaces.map(singleSolutionRefreshSignature).join('||')
}

export function pruneRecordByKeys<T>(
  map: Readonly<Record<string, T>>,
  validKeys: ReadonlySet<string>
): { readonly map: Readonly<Record<string, T>>; readonly changed: boolean } {
  const entries = Object.entries(map)
  if (entries.length === 0) return { map, changed: false }
  const next: Record<string, T> = {}
  let changed = false
  for (const [key, value] of entries) {
    if (validKeys.has(key)) next[key] = value
    else changed = true
  }
  return { map: changed ? next : map, changed }
}

const emptyWorkspaceList: readonly SsisWorkspaceSnapshot[] = []
const emptySharedScriptsList: readonly SsisSharedScriptIndexEntry[] = []
const emptyBlueprintsList: readonly SsisBlueprintSummaryView[] = []
const singleWorkspaceListCache = new WeakMap<SsisWorkspaceSnapshot, readonly SsisWorkspaceSnapshot[]>()

/**
 * Returns a referentially stable array of open workspaces from a studio snapshot,
 * safe for `useSyncExternalStore` / `useServiceSelector` even on partial test mocks.
 */
export function activeWorkspacesFromSnapshot(snap: Pick<SsisStudioSnapshot, 'workspace' | 'workspaces'>): readonly SsisWorkspaceSnapshot[] {
  if (snap.workspaces && snap.workspaces.length > 0) return snap.workspaces
  if (!snap.workspace || snap.workspace.kind === 'none') return emptyWorkspaceList
  let cached = singleWorkspaceListCache.get(snap.workspace)
  if (!cached) {
    cached = [snap.workspace]
    singleWorkspaceListCache.set(snap.workspace, cached)
  }
  return cached
}

/**
 * Resolves the shared scripts belonging strictly to `solutionId` without leaking another solution's
 * scripts when multiple solutions are open or `solutionId` is not the active solution.
 */
export function sharedScriptsForSolution(
  snap: Pick<SsisStudioSnapshot, 'workspace' | 'workspaces' | 'activeSolutionId' | 'sharedScripts' | 'sharedScriptsBySolution'>,
  solutionId: string | undefined
): readonly SsisSharedScriptIndexEntry[] {
  if (solutionId) {
    const scoped = snap.sharedScriptsBySolution?.[solutionId]
    if (scoped) return scoped
    if (activeWorkspacesFromSnapshot(snap).length > 1 || (snap.activeSolutionId && snap.activeSolutionId !== solutionId)) {
      return emptySharedScriptsList
    }
  }
  return snap.sharedScripts ?? emptySharedScriptsList
}

/**
 * Resolves the blueprints belonging strictly to `solutionId` without leaking another solution's
 * blueprints when multiple solutions are open or `solutionId` is not the active solution.
 */
export function blueprintsForSolution(
  snap: Pick<SsisStudioSnapshot, 'workspace' | 'workspaces' | 'activeSolutionId' | 'blueprints' | 'blueprintsBySolution'>,
  solutionId: string | undefined
): readonly SsisBlueprintSummaryView[] {
  if (solutionId) {
    const scoped = snap.blueprintsBySolution?.[solutionId]
    if (scoped) return scoped
    if (activeWorkspacesFromSnapshot(snap).length > 1 || (snap.activeSolutionId && snap.activeSolutionId !== solutionId)) {
      return emptyBlueprintsList
    }
  }
  return snap.blueprints ?? emptyBlueprintsList
}
