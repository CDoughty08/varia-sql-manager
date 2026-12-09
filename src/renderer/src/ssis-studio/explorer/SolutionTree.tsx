import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { SsisScriptNode, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import { isElement } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import type { SsisExplorerFolderKind, SsisExplorerTarget } from '../../menus/targets'
import { useMenuTarget } from '../../menus/useMenuTarget'
import { getSsisCanvasController } from '../canvas/canvas-registry'
import { sortSsisByName } from '../sort'
import {
  BlueprintsSection,
  ProjectTreeGroup,
  SharedScriptsSection,
  StandalonePackageRow,
  type FilteredProjectEntry
} from './SolutionTreeRows'

const emptySharedScripts: readonly SsisSharedScriptIndexEntry[] = []
const emptyBlueprints: readonly SsisBlueprintSummaryView[] = []
const noopSubscribe = (): (() => void) => () => {}

function matchesQuery(query: string, ...fields: readonly string[]): boolean {
  if (!query) return true
  return fields.some(field => field.toLowerCase().includes(query))
}

export interface SolutionTreeProps {
  readonly workspace: SsisWorkspaceSnapshot
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly busy: boolean
  readonly collapseSeq: number
  readonly onSelectNode: (key: string) => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onUnlockProject: (projectId: string) => void
  readonly onTrustWorkspace: (projectId?: string) => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenScript?: (projectId: string, script: SsisScriptNode) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly onOpenSharedScript?: (entry: SsisSharedScriptIndexEntry) => void
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly onDeleteBlueprint?: (name: string) => void
  readonly onCheckBlueprintUpdates?: (filter?: { readonly packageId?: string; readonly blueprintName?: string }) => void
}

/**
 * ARIA `role="tree"` for SSIS Studio Solution Explorer: roving focus, keyboard navigation
 * (cross-window safe via `isElement`), folder expansion state, and `MenuService` context menu binding.
 */
export default function SolutionTree({
  workspace,
  filter,
  selectedNodeKey,
  busy,
  collapseSeq,
  onSelectNode,
  onLoadProject,
  onUnloadProject,
  onUnlockProject,
  onTrustWorkspace,
  onOpenPackage,
  onOpenScript,
  sharedScripts: sharedScriptsProp,
  onOpenSharedScript,
  blueprints: blueprintsProp,
  onInsertBlueprint,
  onDeleteBlueprint,
  onCheckBlueprintUpdates
}: SolutionTreeProps) {
  const workbench = useOptionalWorkbench()
  const ssisStudio = workbench?.ssisStudio
  const subscribeStudio = useCallback(
    (cb: () => void) => (ssisStudio?.subscribe ? ssisStudio.subscribe(cb) : noopSubscribe()),
    [ssisStudio]
  )
  const getSharedScriptsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().sharedScripts ?? emptySharedScripts,
    [ssisStudio]
  )
  const getBlueprintsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().blueprints ?? emptyBlueprints,
    [ssisStudio]
  )
  const getFolderToggleSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().folderToggleRequest ?? null,
    [ssisStudio]
  )
  const storeSharedScripts = useSyncExternalStore(subscribeStudio, getSharedScriptsSnapshot, getSharedScriptsSnapshot)
  const storeBlueprints = useSyncExternalStore(subscribeStudio, getBlueprintsSnapshot, getBlueprintsSnapshot)
  const folderToggleRequest = useSyncExternalStore(subscribeStudio, getFolderToggleSnapshot, getFolderToggleSnapshot)
  const lastFolderToggleSeqRef = useRef(folderToggleRequest?.seq ?? 0)
  const lastCollapseSeqRef = useRef(collapseSeq)
  const sharedScripts = sharedScriptsProp ?? storeSharedScripts
  const blueprints = blueprintsProp ?? storeBlueprints

  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({
    'folder:shared-scripts': true,
    'folder:blueprints': true
  })
  const [focusedNodeKey, setFocusedNodeKey] = useState<string | null>(null)
  const prevSolutionIdRef = useRef<string | undefined>(workspace.solutionId)
  const query = filter.trim().toLowerCase()
  const hasWorkspace = workspace.kind !== 'none'
  const rootId = workspace.solutionId ?? 'workspace'

  const filteredSharedScripts = useMemo(
    () => sortSsisByName(
      sharedScripts.filter(entry => matchesQuery(query, entry.name, entry.sourcePath, entry.usageSummary))
    ),
    [sharedScripts, query]
  )

  const filteredBlueprints = useMemo(
    () => sortSsisByName(
      blueprints.filter(bp => matchesQuery(query, bp.name, bp.description, bp.kind, bp.version))
    ),
    [blueprints, query]
  )

  const standaloneMatches = useMemo(() => {
    if (workspace.kind !== 'standalone' || !workspace.standalonePackage) return false
    return matchesQuery(query, workspace.standalonePackage.name, workspace.standalonePackage.relativePath)
  }, [workspace.kind, workspace.standalonePackage, query])

  const filteredProjects = useMemo<readonly FilteredProjectEntry[]>(() => {
    return sortSsisByName(workspace.projects).map(project => {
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
  }, [workspace.projects, query])

  const hasAnyVisibleRow = filteredSharedScripts.length > 0
    || filteredBlueprints.length > 0
    || (!query && blueprints.length > 0)
    || standaloneMatches
    || filteredProjects.length > 0

  const handleInsertBlueprintEntry = (bp: SsisBlueprintSummaryView) => {
    if (onInsertBlueprint) { onInsertBlueprint(bp); return }
    getSsisCanvasController()?.insertBlueprint?.(bp.name)
  }

  const handleDeleteBlueprintEntry = (name: string) => {
    if (onDeleteBlueprint) { onDeleteBlueprint(name); return }
    void workbench?.ssisStudio?.deleteBlueprint?.({ name }).catch(() => {})
  }

  const handleCheckBlueprintUpdates = (filterInput?: { readonly packageId?: string; readonly blueprintName?: string }) => {
    if (onCheckBlueprintUpdates) { onCheckBlueprintUpdates(filterInput); return }
    workbench?.ssisStudio?.openBlueprintUpdateModal?.(filterInput)
  }

  const handleOpenSharedEntry = (entry: SsisSharedScriptIndexEntry) => {
    if (onOpenSharedScript) { onOpenSharedScript(entry); return }
    const targetProjectId = entry.usages[0]?.projectId
      ?? workspace.projects.find(p => p.state === 'loaded')?.id
    if (targetProjectId && onOpenScript) {
      onOpenScript(targetProjectId, {
        id: `shared:${entry.sourcePath}`,
        name: entry.name,
        relativePath: entry.sourcePath,
        packageName: entry.usages[0]?.packageName ?? '',
        taskName: entry.name,
        isLinked: true
      })
    }
  }

  useEffect(() => {
    if (!hasWorkspace) {
      prevSolutionIdRef.current = undefined
      setExpanded({})
      return
    }
    const solutionSwitched = prevSolutionIdRef.current !== undefined && prevSolutionIdRef.current !== workspace.solutionId
    prevSolutionIdRef.current = workspace.solutionId
    setExpanded(prev => {
      const next: Record<string, boolean> = solutionSwitched
        ? { 'folder:shared-scripts': true, 'folder:blueprints': true }
        : { ...prev }
      let changed = solutionSwitched
      for (const project of workspace.projects) {
        const projKey = `project:${project.id}`
        if (project.state === 'loaded' && next[projKey] === undefined) {
          next[projKey] = true
          changed = true
        }
        const pkgFolder = `folder:${project.id}:packages`
        if (project.state === 'loaded' && project.startup && next[pkgFolder] === undefined) {
          next[pkgFolder] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [hasWorkspace, workspace.solutionId, workspace.projects])

  const toggleNode = useCallback((key: string) => {
    setExpanded(prev => ({ ...prev, [key]: !(prev[key] ?? (key === 'folder:shared-scripts' || key === 'folder:blueprints')) }))
  }, [])

  useEffect(() => {
    if (!folderToggleRequest || folderToggleRequest.seq === lastFolderToggleSeqRef.current) return
    lastFolderToggleSeqRef.current = folderToggleRequest.seq
    toggleNode(folderToggleRequest.key)
  }, [folderToggleRequest, toggleNode])

  useEffect(() => {
    if (collapseSeq === lastCollapseSeqRef.current) return
    lastCollapseSeqRef.current = collapseSeq
    setExpanded({ 'folder:shared-scripts': false, 'folder:blueprints': false })
  }, [collapseSeq])

  const visibleRowKeys = useMemo(() => {
    const keys: string[] = []
    if (filteredSharedScripts.length > 0) {
      const sharedFolderKey = 'folder:shared-scripts'
      keys.push(sharedFolderKey)
      if (query ? true : (expanded[sharedFolderKey] ?? true)) {
        for (const entry of filteredSharedScripts) keys.push(`shared-script:${entry.sourcePath}`)
      }
    }
    if (filteredBlueprints.length > 0 || (!query && blueprints.length > 0)) {
      const bpFolderKey = 'folder:blueprints'
      keys.push(bpFolderKey)
      if (query ? true : (expanded[bpFolderKey] ?? true)) {
        for (const bp of filteredBlueprints) keys.push(`blueprint:${bp.name}`)
      }
    }
    if (standaloneMatches && workspace.standalonePackage) {
      keys.push(`pkg:${workspace.standalonePackage.id}`)
    }
    for (const { project, filteredPackages, filteredConns, filteredScripts, filteredLayouts, paramsMatches } of filteredProjects) {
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
    return new Set(keys)
  }, [filteredSharedScripts, filteredBlueprints, blueprints.length, standaloneMatches, workspace.standalonePackage, filteredProjects, expanded, query])

  const activeTabStopKey = useMemo(() => {
    if (focusedNodeKey && visibleRowKeys.has(focusedNodeKey)) return focusedNodeKey
    if (selectedNodeKey && visibleRowKeys.has(selectedNodeKey)) return selectedNodeKey
    return visibleRowKeys.values().next().value ?? null
  }, [focusedNodeKey, selectedNodeKey, visibleRowKeys])

  const handleTreeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const target = isElement(event.target) ? event.target as HTMLElement : null
    if (!target) return
    const currentRow = target.closest<HTMLElement>('[role="treeitem"]')
    if (!currentRow || target !== currentRow) return
    const tree = event.currentTarget
    const rows = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    if (rows.length === 0) return
    const idx = rows.indexOf(currentRow)
    if (idx < 0) return
    const focusRow = (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(rows.length - 1, nextIndex))
      const nextRow = rows[clamped]
      if (!nextRow) return
      const key = nextRow.getAttribute('data-ssis-node-key')
      if (key) setFocusedNodeKey(key)
      nextRow.focus()
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusRow(idx + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusRow(idx - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusRow(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusRow(rows.length - 1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      const isExpandedAttr = currentRow.getAttribute('aria-expanded')
      if (isExpandedAttr === 'false') currentRow.click()
      else if (idx + 1 < rows.length) focusRow(idx + 1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      const isExpandedAttr = currentRow.getAttribute('aria-expanded')
      if (isExpandedAttr === 'true') currentRow.click()
      else if (idx > 0) focusRow(idx - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      currentRow.click()
    }
  }, [])

  const treeMenuRef = useMenuTarget<HTMLDivElement>((_registered, from) => {
    if (!hasWorkspace) return null
    const row = from.closest<HTMLElement>('[data-ssis-node-kind]')
    if (!row) {
      return { kind: 'ssisExplorer', nodeKind: 'solution', rootId, trusted: workspace.trusted }
    }
    const nodeKind = row.getAttribute('data-ssis-node-kind') as SsisExplorerTarget['nodeKind'] | null
    if (!nodeKind) return null
    const folderKind = (row.getAttribute('data-ssis-folder-kind') ?? undefined) as SsisExplorerFolderKind | undefined
    const folderKey = nodeKind === 'folder' ? (row.getAttribute('data-ssis-node-key') ?? undefined) : undefined
    const folderExpanded = nodeKind === 'folder' ? row.getAttribute('aria-expanded') === 'true' : undefined
    const projectId = row.getAttribute('data-ssis-project-id') ?? undefined
    const packageId = row.getAttribute('data-ssis-package-id') ?? undefined
    const packageEntryPoint = nodeKind === 'package' ? row.getAttribute('data-ssis-package-entry-point') === 'true' : undefined
    const connectionId = row.getAttribute('data-ssis-connection-id') ?? undefined
    const blueprintName = row.getAttribute('data-ssis-blueprint-name') ?? undefined
    const relativePath = row.getAttribute('data-ssis-relative-path') ?? undefined
    const project = projectId ? workspace.projects.find(item => item.id === projectId) : undefined
    return {
      kind: 'ssisExplorer',
      nodeKind,
      rootId,
      ...(folderKind ? { folderKind } : {}),
      ...(folderKey ? { folderKey } : {}),
      ...(folderExpanded !== undefined ? { folderExpanded } : {}),
      ...(projectId ? { projectId } : {}),
      ...(packageId ? { packageId } : {}),
      ...(packageEntryPoint !== undefined ? { packageEntryPoint } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(blueprintName ? { blueprintName } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(project ? { projectState: project.state, isStartup: project.startup, trusted: project.trusted } : { trusted: workspace.trusted })
    }
  })

  let assignedTabStop = false
  const tabIndexFor = (key: string): number => {
    if (activeTabStopKey === key) { assignedTabStop = true; return 0 }
    if (!activeTabStopKey && !assignedTabStop) { assignedTabStop = true; return 0 }
    return -1
  }

  return <div
    ref={treeMenuRef}
    className="ssis-tree-scroll"
    role="tree"
    aria-label="Solution Explorer tree"
    onKeyDown={handleTreeKeyDown}
    onFocus={event => {
      const row = isElement(event.target) ? event.target.closest<HTMLElement>('[role="treeitem"]') : null
      const key = row?.getAttribute('data-ssis-node-key')
      if (key) setFocusedNodeKey(key)
    }}
  >
    {query && !hasAnyVisibleRow ? <div className="ssis-tree-empty" role="status">
      No items match &ldquo;{filter.trim()}&rdquo;.
    </div> : <>
      {filteredSharedScripts.length > 0 && <SharedScriptsSection
        entries={filteredSharedScripts}
        expanded={query ? true : (expanded['folder:shared-scripts'] ?? true)}
        selectedNodeKey={selectedNodeKey}
        tabIndexFor={tabIndexFor}
        onSelectNode={onSelectNode}
        onToggleNode={toggleNode}
        onOpenSharedEntry={handleOpenSharedEntry}
      />}
      {(filteredBlueprints.length > 0 || (!query && blueprints.length > 0)) && <BlueprintsSection
        blueprints={filteredBlueprints}
        expanded={query ? true : (expanded['folder:blueprints'] ?? true)}
        selectedNodeKey={selectedNodeKey}
        tabIndexFor={tabIndexFor}
        onSelectNode={onSelectNode}
        onToggleNode={toggleNode}
        onInsertBlueprint={handleInsertBlueprintEntry}
        onDeleteBlueprint={handleDeleteBlueprintEntry}
        onCheckBlueprintUpdates={handleCheckBlueprintUpdates}
      />}
      {standaloneMatches && workspace.standalonePackage && <StandalonePackageRow
        pkg={workspace.standalonePackage}
        selectedNodeKey={selectedNodeKey}
        tabIndexFor={tabIndexFor}
        onSelectNode={onSelectNode}
        onOpenPackage={onOpenPackage}
      />}
      {filteredProjects.map(entry => <ProjectTreeGroup
        key={entry.project.id}
        entry={entry}
        query={query}
        expanded={expanded}
        selectedNodeKey={selectedNodeKey}
        busy={busy}
        tabIndexFor={tabIndexFor}
        onSelectNode={onSelectNode}
        onToggleNode={toggleNode}
        onLoadProject={onLoadProject}
        onUnloadProject={onUnloadProject}
        onUnlockProject={onUnlockProject}
        onTrustWorkspace={onTrustWorkspace}
        onOpenPackage={onOpenPackage}
        onOpenScript={onOpenScript}
      />)}
    </>}
  </div>
}
