import type { SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import { isExecutionActive, type SsisPackageExecutionState } from '../services/types'
import { solutionDisplayName } from '../services/workspace-collection'
import { sortSsisByName } from '../sort'
import type { FilteredProjectEntry } from './SolutionTreeRows'

const emptySharedScripts: readonly SsisSharedScriptIndexEntry[] = []
const emptyBlueprints: readonly SsisBlueprintSummaryView[] = []

/** A run belongs to its package even when the designer tab is closed. */
export function activePackageRun(exec: SsisPackageExecutionState | undefined) {
  return exec?.runId && isExecutionActive(exec) ? exec : undefined
}

export interface FilteredSolutionEntry {
  readonly workspace: SsisWorkspaceSnapshot
  readonly rootId: string
  readonly sharedScripts: readonly SsisSharedScriptIndexEntry[]
  readonly blueprints: readonly SsisBlueprintSummaryView[]
  readonly filteredSharedScripts: readonly SsisSharedScriptIndexEntry[]
  readonly filteredBlueprints: readonly SsisBlueprintSummaryView[]
  readonly standaloneMatches: boolean
  readonly filteredProjects: readonly FilteredProjectEntry[]
  readonly visible: boolean
  /** Its shared scripts and blueprints, which come first in the tree, are still being listed. */
  readonly loading: boolean
}

function matchesQuery(query: string, ...fields: readonly (string | undefined)[]): boolean {
  if (!query) return true
  return fields.some(field => Boolean(field && field.toLowerCase().includes(query)))
}

export function buildFilteredSolutions(
  openWorkspaces: readonly SsisWorkspaceSnapshot[],
  sharedBySol: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>>,
  blueprintsBySol: Readonly<Record<string, readonly SsisBlueprintSummaryView[]>>,
  fallbackShared: readonly SsisSharedScriptIndexEntry[],
  fallbackBlueprints: readonly SsisBlueprintSummaryView[],
  query: string,
  librariesLoading: readonly string[] = []
): readonly FilteredSolutionEntry[] {
  return openWorkspaces.map((ws, idx) => {
    const rootId = ws.solutionId ?? `workspace-${idx}`
    const solShared = (ws.solutionId ? sharedBySol[ws.solutionId] : undefined)
      ?? (openWorkspaces.length === 1 ? fallbackShared : emptySharedScripts)
    const solBlueprints = (ws.solutionId ? blueprintsBySol[ws.solutionId] : undefined)
      ?? (openWorkspaces.length === 1 ? fallbackBlueprints : emptyBlueprints)

    const filteredSharedScripts = sortSsisByName(
      solShared.filter(entry => matchesQuery(query, entry.name, entry.sourcePath, entry.usageSummary))
    )
    const filteredBlueprints = sortSsisByName(
      solBlueprints.filter(bp => matchesQuery(query, bp.name, bp.description, bp.kind, bp.version))
    )
    const standaloneMatches = ws.kind === 'standalone' && Boolean(ws.standalonePackage)
      && matchesQuery(query, ws.standalonePackage!.name, ws.standalonePackage!.relativePath, solutionDisplayName(ws))
    const filteredProjects: FilteredProjectEntry[] = sortSsisByName(ws.projects).map(project => {
      const filteredPackages = sortSsisByName(
        project.packages.filter(pkg => matchesQuery(query, project.name, pkg.name, pkg.relativePath))
      )
      const filteredConns = sortSsisByName(
        project.connectionManagers.filter(conn => matchesQuery(query, project.name, conn.name, conn.creationName))
      )
      const filteredScripts = sortSsisByName(
        project.externalScripts.filter(script => matchesQuery(query, project.name, script.name, script.taskName, script.packageName))
      )
      const filteredLayouts = sortSsisByName(
        project.variaLayouts.filter(layout => matchesQuery(query, project.name, layout.name))
      )
      const paramsMatches = project.hasProjectParams && matchesQuery(query, project.name, 'Project.params')
      const projectMatches = matchesQuery(query, project.name, project.relativePath)
      const hasChildMatch = paramsMatches || filteredPackages.length > 0 || filteredConns.length > 0 || filteredScripts.length > 0 || filteredLayouts.length > 0
      return {
        project,
        filteredPackages,
        filteredConns,
        filteredScripts,
        filteredLayouts,
        paramsMatches,
        visible: !query || projectMatches || hasChildMatch
      }
    }).filter(entry => entry.visible)

    const solutionMatches = matchesQuery(query, ws.name, ws.alias ?? '', ws.folderLabel, ws.displayLocation)
    const hasVisibleChild = filteredSharedScripts.length > 0
      || filteredBlueprints.length > 0
      || (!query && solBlueprints.length > 0)
      || standaloneMatches
      || filteredProjects.length > 0

    return {
      workspace: ws,
      rootId,
      sharedScripts: solShared,
      blueprints: solBlueprints,
      filteredSharedScripts,
      filteredBlueprints,
      standaloneMatches,
      filteredProjects,
      visible: !query || solutionMatches || hasVisibleChild,
      loading: ws.solutionId !== undefined && librariesLoading.includes(ws.solutionId)
    }
  }).filter(entry => entry.visible)
}

/** The rows to mark for unsaved changes the tree does not show: of each such item, the nearest row above it that is shown. */
export function parentsOfHiddenChanges(
  openWorkspaces: readonly SsisWorkspaceSnapshot[],
  dirty: ReadonlySet<string>,
  visible: ReadonlySet<string>
): ReadonlySet<string> {
  const parents = new Set<string>()
  if (dirty.size === 0) return parents
  const mark = (dirtyKey: string, row: string, ...above: readonly string[]) => {
    if (!dirty.has(dirtyKey) || visible.has(row)) return
    const shown = above.find(key => visible.has(key))
    if (shown) parents.add(shown)
  }
  openWorkspaces.forEach((ws, idx) => {
    const solution = `solution:${ws.solutionId ?? `workspace-${idx}`}`
    if (ws.standalonePackage) mark(`package:${ws.standalonePackage.id}`, `pkg:${ws.standalonePackage.id}`, solution)
    for (const project of ws.projects) {
      const row = `project:${project.id}`
      mark(row, row, solution)
      for (const pkg of project.packages) mark(`package:${pkg.id}`, `pkg:${project.id}:${pkg.id}`, `folder:${project.id}:packages`, row, solution)
      for (const conn of project.connectionManagers) {
        const key = `conn:${project.id}:${conn.id}`
        mark(key, key, `folder:${project.id}:connections`, row, solution)
      }
    }
  })
  return parents
}

export function collectVisibleRowKeys(
  filteredSolutions: readonly FilteredSolutionEntry[],
  expanded: Readonly<Record<string, boolean>>,
  query: string
): ReadonlySet<string> {
  const keys: string[] = []
  for (const sol of filteredSolutions) {
    const solKey = `solution:${sol.rootId}`
    keys.push(solKey)
    const solExpanded = query ? true : (expanded[solKey] ?? true)
    if (!solExpanded || sol.loading) continue
    if (sol.filteredSharedScripts.length > 0) {
      const sharedKey = `folder:${sol.rootId}:shared-scripts`
      keys.push(sharedKey)
      if (query ? true : (expanded[sharedKey] ?? true)) {
        for (const entry of sol.filteredSharedScripts) keys.push(`shared-script:${sol.rootId}:${entry.sourcePath}`)
      }
    }
    if (sol.filteredBlueprints.length > 0 || (!query && sol.blueprints.length > 0)) {
      const bpKey = `folder:${sol.rootId}:blueprints`
      keys.push(bpKey)
      if (query ? true : (expanded[bpKey] ?? true)) {
        for (const bp of sol.filteredBlueprints) keys.push(`blueprint:${sol.rootId}:${bp.name}`)
      }
    }
    if (sol.standaloneMatches && sol.workspace.standalonePackage) {
      keys.push(`pkg:${sol.workspace.standalonePackage.id}`)
    }
    for (const { project, filteredPackages, filteredConns, filteredScripts, filteredLayouts, paramsMatches } of sol.filteredProjects) {
      const projKey = `project:${project.id}`
      keys.push(projKey)
      const projExpanded = project.state === 'loaded' && (query ? true : !!expanded[projKey])
      if (projExpanded) {
        if (paramsMatches) keys.push(`params:${project.id}`)
        if (!query || filteredConns.length > 0) {
          const connKey = `folder:${project.id}:connections`
          keys.push(connKey)
          if (query ? filteredConns.length > 0 : !!expanded[connKey]) {
            for (const conn of filteredConns) keys.push(`conn:${project.id}:${conn.id}`)
          }
        }
        if (!query || filteredPackages.length > 0) {
          const pkgKey = `folder:${project.id}:packages`
          keys.push(pkgKey)
          if (query ? filteredPackages.length > 0 : !!expanded[pkgKey]) {
            for (const pkg of filteredPackages) keys.push(`pkg:${project.id}:${pkg.id}`)
          }
        }
        if (filteredScripts.length > 0) {
          const scrKey = `folder:${project.id}:scripts`
          keys.push(scrKey)
          if (query ? true : !!expanded[scrKey]) {
            for (const script of filteredScripts) keys.push(`script:${project.id}:${script.id}`)
          }
        }
        if (filteredLayouts.length > 0) {
          const layKey = `folder:${project.id}:layouts`
          keys.push(layKey)
          if (query ? true : !!expanded[layKey]) {
            for (const layout of filteredLayouts) keys.push(`layout:${project.id}:${layout.id}`)
          }
        }
      }
    }
  }
  return new Set(keys)
}
