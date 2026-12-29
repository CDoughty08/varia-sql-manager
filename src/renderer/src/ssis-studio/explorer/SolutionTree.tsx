import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { SsisScriptNode, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import { isElement } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import Skeleton from '../../kit/Skeleton'
import type { SsisExplorerFolderKind, SsisExplorerTarget } from '../../menus/targets'
import { useMenuTarget } from '../../menus/useMenuTarget'
import { getSsisCanvasController } from '../canvas/canvas-registry'
import { allProjectsOf, librariesAvailable, sharedScriptOpenRequest, solutionDisplayName } from '../services/workspace-collection'
import type { SsisSolutionAppearanceTarget } from '../services/types'
import { useOptionalConnectionAccent } from './solution-accent'
import { buildFilteredSolutions, collectVisibleRowKeys } from './solution-tree-model'
import { RowMenuTargetContext } from './row-menu-target'
import SolutionRootHeader from './SolutionRootHeader'
import {
  BlueprintsSection,
  ProjectTreeGroup,
  SharedScriptsSection,
  StandalonePackageRow
} from './SolutionTreeRows'

const emptySharedScripts: readonly SsisSharedScriptIndexEntry[] = []
const emptyBlueprints: readonly SsisBlueprintSummaryView[] = []
const emptySharedMap: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>> = {}
const emptyBlueprintMap: Readonly<Record<string, readonly SsisBlueprintSummaryView[]>> = {}
/** Rows whose double-click opens a document, so Enter does too. On every other row Enter clicks, like Space. */
const enterOpens: ReadonlySet<string> = new Set(['solution', 'package', 'param', 'connection', 'script'])
const noLibrariesLoading: readonly string[] = []
const noopSubscribe = (): (() => void) => () => {}

function StickySolutionBand({
  workspace,
  workspaces,
  onJumpToRoot
}: {
  readonly workspace: SsisWorkspaceSnapshot
  readonly workspaces: readonly SsisWorkspaceSnapshot[]
  readonly onJumpToRoot: () => void
}) {
  const accent = useOptionalConnectionAccent(workspace.color)
  const displayName = solutionDisplayName(workspace, workspaces)
  const iconName = workspace.kind === 'standalone' ? 'file-code' : workspace.kind === 'project' ? 'ssis-project' : 'ssis-solution'
  return <button
    type="button"
    className="ssis-sticky-solution-band"
    style={accent ? ({ '--ssis-sol-accent': accent } as React.CSSProperties) : undefined}
    title={`Jump to ${displayName}`}
    onClick={onJumpToRoot}
  >
    {accent && <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />}
    <Icon name={iconName} />
    <span className="ssis-sticky-solution-name">{displayName}</span>
    <Icon name="chevron-up" />
  </button>
}

export interface SolutionTreeProps {
  readonly workspace: SsisWorkspaceSnapshot
  readonly workspaces?: readonly SsisWorkspaceSnapshot[]
  readonly activeSolutionId?: string | null
  readonly sharedScriptsBySolution?: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>>
  readonly blueprintsBySolution?: Readonly<Record<string, readonly SsisBlueprintSummaryView[]>>
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly dirtyDraftKeys?: ReadonlySet<string>
  readonly busy: boolean
  readonly collapseSeq: number
  readonly onSelectNode: (key: string) => void
  /** Opens the document of a node whose row only knows its key: Project.params or a connection manager. */
  readonly onOpenNode?: (key: string) => void
  readonly onSetActiveSolution?: (solutionId: string) => void
  readonly onOpenOverview?: (solutionId?: string) => void
  readonly onCloseSolution?: (solutionId?: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onUnlockProject: (projectId: string) => void
  readonly onTrustWorkspace: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenScript?: (projectId: string, script: SsisScriptNode) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly onOpenSharedScript?: (entry: SsisSharedScriptIndexEntry) => void
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly onDeleteBlueprint?: (name: string, solutionId?: string) => void
  readonly onCheckBlueprintUpdates?: (filter?: { readonly packageId?: string; readonly blueprintName?: string; readonly solutionId?: string }) => void
}

/**
 * Multi-root ARIA `role="tree"` for SSIS Studio Solution Explorer: renders one or more open solutions
 * simultaneously with per-solution accent stripes, sticky scrolled-out headers, roving focus, and `MenuService` targets.
 */
export default function SolutionTree({
  workspace,
  workspaces: workspacesProp,
  activeSolutionId,
  sharedScriptsBySolution: sharedScriptsBySolutionProp,
  blueprintsBySolution: blueprintsBySolutionProp,
  filter,
  selectedNodeKey,
  dirtyDraftKeys: dirtyDraftKeysProp,
  busy,
  collapseSeq,
  onSelectNode,
  onOpenNode,
  onSetActiveSolution,
  onOpenOverview,
  onCloseSolution,
  onEditAppearance,
  onToggleFavorite,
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
  const propertiesStore = workbench?.ssisDocuments?.properties
  const subscribeProperties = useCallback(
    (cb: () => void) => (propertiesStore?.subscribe ? propertiesStore.subscribe(cb) : noopSubscribe()),
    [propertiesStore]
  )
  const getDraftsRevSnapshot = useCallback(
    () => propertiesStore?.getSnapshot?.().draftsRev ?? 0,
    [propertiesStore]
  )
  const draftsRev = useSyncExternalStore(subscribeProperties, getDraftsRevSnapshot, getDraftsRevSnapshot)
  const subscribeStudio = useCallback(
    (cb: () => void) => (ssisStudio?.subscribe ? ssisStudio.subscribe(cb) : noopSubscribe()),
    [ssisStudio]
  )
  const getSharedScriptsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().sharedScripts ?? emptySharedScripts,
    [ssisStudio]
  )
  const getSharedBySolSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().sharedScriptsBySolution ?? emptySharedMap,
    [ssisStudio]
  )
  const getBlueprintsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().blueprints ?? emptyBlueprints,
    [ssisStudio]
  )
  const getBlueprintsBySolSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().blueprintsBySolution ?? emptyBlueprintMap,
    [ssisStudio]
  )
  const getLibrariesLoading = useCallback(
    () => ssisStudio?.getSnapshot?.().librariesLoading ?? noLibrariesLoading,
    [ssisStudio]
  )
  const getFolderToggleSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().folderToggleRequest ?? null,
    [ssisStudio]
  )
  const storeSharedScripts = useSyncExternalStore(subscribeStudio, getSharedScriptsSnapshot, getSharedScriptsSnapshot)
  const storeSharedBySol = useSyncExternalStore(subscribeStudio, getSharedBySolSnapshot, getSharedBySolSnapshot)
  const storeBlueprints = useSyncExternalStore(subscribeStudio, getBlueprintsSnapshot, getBlueprintsSnapshot)
  const storeBlueprintsBySol = useSyncExternalStore(subscribeStudio, getBlueprintsBySolSnapshot, getBlueprintsBySolSnapshot)
  const librariesLoading = useSyncExternalStore(subscribeStudio, getLibrariesLoading, getLibrariesLoading)
  const folderToggleRequest = useSyncExternalStore(subscribeStudio, getFolderToggleSnapshot, getFolderToggleSnapshot)
  const lastFolderToggleSeqRef = useRef(folderToggleRequest?.seq ?? 0)
  const lastCollapseSeqRef = useRef(collapseSeq)

  const openWorkspaces = useMemo<readonly SsisWorkspaceSnapshot[]>(() => {
    if (workspacesProp && workspacesProp.length > 0) return workspacesProp.filter(w => w.kind !== 'none')
    return workspace.kind !== 'none' ? [workspace] : []
  }, [workspacesProp, workspace])
  const dirtyDraftKeys = useMemo<ReadonlySet<string>>(() => {
    void draftsRev
    if (dirtyDraftKeysProp) return dirtyDraftKeysProp
    const drafts = propertiesStore?.dirtyDrafts?.() ?? []
    if (drafts.length === 0) return new Set()
    const keys = new Set<string>()
    const projects = allProjectsOf(openWorkspaces)
    const normPath = (p: string) => p.replace(/\\/g, '/').toLowerCase()
    for (const draft of drafts) {
      keys.add(draft.targetKey)
      const target = draft.target
      if (target.kind === 'connection') {
        const proj = projects.find(p => p.id === target.projectId)
        const view = draft.value as SsisConnectionManagerView | undefined
        if (proj && view) {
          const matched = proj.connectionManagers.find(c =>
            c.id === target.connectionId
            || (view.relativePath && normPath(c.relativePath) === normPath(view.relativePath))
            || c.name.toLowerCase() === view.name.toLowerCase()
          )
          if (matched) keys.add(`conn:${proj.id}:${matched.id}`)
        }
      }
    }
    return keys
  }, [dirtyDraftKeysProp, propertiesStore, draftsRev, openWorkspaces])
  const multiRoot = openWorkspaces.length > 1
  const sharedBySol = sharedScriptsBySolutionProp ?? storeSharedBySol
  const blueprintsBySol = blueprintsBySolutionProp ?? storeBlueprintsBySol

  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({})
  const [focusedNodeKey, setFocusedNodeKey] = useState<string | null>(null)
  const [stickyRootId, setStickyRootId] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const query = filter.trim().toLowerCase()

  const filteredSolutions = useMemo(
    () => buildFilteredSolutions(
      openWorkspaces,
      sharedBySol,
      blueprintsBySol,
      sharedScriptsProp ?? storeSharedScripts,
      blueprintsProp ?? storeBlueprints,
      query,
      librariesLoading
    ),
    [openWorkspaces, sharedBySol, blueprintsBySol, sharedScriptsProp, storeSharedScripts, blueprintsProp, storeBlueprints, query, librariesLoading]
  )

  const hasAnyVisibleRow = filteredSolutions.length > 0

  const handleInsertBlueprintEntry = (bp: SsisBlueprintSummaryView) => {
    if (onInsertBlueprint) { onInsertBlueprint(bp); return }
    getSsisCanvasController()?.insertBlueprint?.(bp.name)
  }

  const handleDeleteBlueprintEntry = (name: string, solutionId?: string) => {
    if (onDeleteBlueprint) { onDeleteBlueprint(name, solutionId); return }
    ssisStudio?.requestDeleteBlueprint({ name, ...(solutionId ? { solutionId } : {}) })
  }

  const handleCheckBlueprintUpdates = (
    filterInput?: { readonly packageId?: string; readonly blueprintName?: string; readonly solutionId?: string },
    solutionId?: string
  ) => {
    const merged = solutionId
      ? { ...(filterInput ?? {}), solutionId: filterInput?.solutionId ?? solutionId }
      : filterInput
    if (onCheckBlueprintUpdates) { onCheckBlueprintUpdates(merged); return }
    workbench?.ssisStudio?.openBlueprintUpdateModal?.(merged)
  }

  const handleOpenSharedEntry = (ws: SsisWorkspaceSnapshot, entry: SsisSharedScriptIndexEntry) => {
    if (onOpenSharedScript) { onOpenSharedScript(entry); return }
    const request = sharedScriptOpenRequest(ws, entry)
    if (request && onOpenScript) {
      onOpenScript(request.projectId, {
        id: `shared:${entry.sourcePath}`,
        name: request.scriptName,
        relativePath: request.sourcePath,
        packageName: request.packageName ?? '',
        taskName: request.scriptName,
        isLinked: true
      })
    }
  }

  useEffect(() => {
    if (openWorkspaces.length === 0) {
      setExpanded({})
      return
    }
    setExpanded(prev => {
      const next: Record<string, boolean> = { ...prev }
      let changed = false
      for (let i = 0; i < openWorkspaces.length; i++) {
        const ws = openWorkspaces[i]!
        const rootId = ws.solutionId ?? `workspace-${i}`
        const solKey = `solution:${rootId}`
        if (next[solKey] === undefined) { next[solKey] = true; changed = true }
        const sharedKey = `folder:${rootId}:shared-scripts`
        if (next[sharedKey] === undefined) { next[sharedKey] = true; changed = true }
        const bpKey = `folder:${rootId}:blueprints`
        if (next[bpKey] === undefined) { next[bpKey] = true; changed = true }
        for (const project of ws.projects) {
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
      }
      return changed ? next : prev
    })
  }, [openWorkspaces])

  const toggleNode = useCallback((key: string) => {
    const defaultOpen = key.startsWith('solution:') || key.endsWith(':shared-scripts') || key.endsWith(':blueprints')
    setExpanded(prev => ({ ...prev, [key]: !(prev[key] ?? defaultOpen) }))
  }, [])

  useEffect(() => {
    if (!folderToggleRequest || folderToggleRequest.seq === lastFolderToggleSeqRef.current) return
    lastFolderToggleSeqRef.current = folderToggleRequest.seq
    toggleNode(folderToggleRequest.key)
  }, [folderToggleRequest, toggleNode])

  useEffect(() => {
    if (collapseSeq === lastCollapseSeqRef.current) return
    lastCollapseSeqRef.current = collapseSeq
    const collapsed: Record<string, boolean> = {}
    for (let i = 0; i < openWorkspaces.length; i++) {
      const rootId = openWorkspaces[i]!.solutionId ?? `workspace-${i}`
      collapsed[`solution:${rootId}`] = false
      collapsed[`folder:${rootId}:shared-scripts`] = false
      collapsed[`folder:${rootId}:blueprints`] = false
    }
    setExpanded(collapsed)
  }, [collapseSeq, openWorkspaces])

  const updateStickySolution = useCallback(() => {
    const scroller = scrollContainerRef.current
    if (!scroller || openWorkspaces.length < 2 || scroller.scrollTop <= 4) {
      setStickyRootId(prev => (prev === null ? prev : null))
      return
    }
    const groups = scroller.querySelectorAll<HTMLElement>('[data-ssis-solution-group]')
    const containerTop = scroller.getBoundingClientRect().top
    let candidate: string | null = null
    for (const group of groups) {
      const rect = group.getBoundingClientRect()
      if (rect.top < containerTop - 6 && rect.bottom > containerTop + 24) {
        candidate = group.getAttribute('data-ssis-solution-group')
        break
      }
    }
    setStickyRootId(prev => (prev === candidate ? prev : candidate))
  }, [openWorkspaces.length])

  useEffect(() => {
    updateStickySolution()
  }, [updateStickySolution, openWorkspaces, expanded, query])

  const stickyWorkspace = useMemo(
    () => (stickyRootId ? openWorkspaces.find((w, idx) => (w.solutionId ?? `workspace-${idx}`) === stickyRootId) : undefined),
    [openWorkspaces, stickyRootId]
  )

  const visibleRowKeys = useMemo(
    () => collectVisibleRowKeys(filteredSolutions, expanded, query),
    [filteredSolutions, expanded, query]
  )

  const activeTabStopKey = useMemo(() => {
    if (focusedNodeKey && visibleRowKeys.has(focusedNodeKey)) return focusedNodeKey
    if (selectedNodeKey && visibleRowKeys.has(selectedNodeKey)) return selectedNodeKey
    return visibleRowKeys.values().next().value ?? null
  }, [focusedNodeKey, selectedNodeKey, visibleRowKeys])

  // A held key moves only the focus: each selection reads its item's properties, so the row it stops on is selected once.
  const selectOnKeyUpRef = useRef(false)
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
      if (!key) return
      selectOnKeyUpRef.current = event.repeat
      if (!event.repeat) onSelectNode(key)
    }
    if (event.key === 'ArrowDown') { event.preventDefault(); focusRow(idx + 1) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusRow(idx - 1) }
    else if (event.key === 'Home') { event.preventDefault(); focusRow(0) }
    else if (event.key === 'End') { event.preventDefault(); focusRow(rows.length - 1) }
    else if (event.key === 'ArrowRight') {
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
      const kind = currentRow.getAttribute('data-ssis-node-kind') ?? ''
      const opens = event.key === 'Enter' && enterOpens.has(kind)
      // A solution row's click also folds it, which opening its Overview should not.
      if (!opens || kind !== 'solution') currentRow.click()
      if (opens) currentRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    }
  }, [onSelectNode])

  const handleTreeKeyUp = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!selectOnKeyUpRef.current) return
    selectOnKeyUpRef.current = false
    const key = isElement(event.target) ? event.target.closest('[role="treeitem"]')?.getAttribute('data-ssis-node-key') : null
    if (key) onSelectNode(key)
  }, [onSelectNode])

  // Each row registers itself through the context; the tree's own registration answers for its empty area.
  const menuTargetRef = useMenuTarget<HTMLElement>((_registered, from) => {
    if (openWorkspaces.length === 0) return null
    const row = from.closest<HTMLElement>('[data-ssis-node-kind]')
    const rootAttr = row?.getAttribute('data-ssis-root-id')
      ?? from.closest<HTMLElement>('[data-ssis-root-id]')?.getAttribute('data-ssis-root-id')
      ?? undefined
    const ownerSol = (rootAttr ? openWorkspaces.find((w, idx) => (w.solutionId ?? `workspace-${idx}`) === rootAttr) : undefined)
      ?? openWorkspaces[0]!
    const resolvedRootId = ownerSol.solutionId ?? rootAttr ?? 'workspace'
    if (!row) {
      return { kind: 'ssisExplorer', nodeKind: 'solution', rootId: resolvedRootId, trusted: ownerSol.trusted, favorite: Boolean(ownerSol.favorite) }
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
    const project = projectId ? allProjectsOf(openWorkspaces).find(item => item.id === projectId) : undefined
    return {
      kind: 'ssisExplorer',
      nodeKind,
      rootId: resolvedRootId,
      favorite: Boolean(ownerSol.favorite),
      ...(folderKind ? { folderKind } : {}),
      ...(folderKey ? { folderKey } : {}),
      ...(folderExpanded !== undefined ? { folderExpanded } : {}),
      ...(projectId ? { projectId } : {}),
      ...(packageId ? { packageId } : {}),
      ...(packageEntryPoint !== undefined ? { packageEntryPoint } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(blueprintName ? { blueprintName } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(project ? { projectState: project.state, isStartup: project.startup, trusted: project.trusted } : { trusted: ownerSol.trusted })
    }
  })

  const setTreeRefs = useCallback((el: HTMLDivElement | null) => {
    scrollContainerRef.current = el
    menuTargetRef(el)
  }, [menuTargetRef])

  let assignedTabStop = false
  const tabIndexFor = (key: string): number => {
    if (activeTabStopKey === key) { assignedTabStop = true; return 0 }
    if (!activeTabStopKey && !assignedTabStop) { assignedTabStop = true; return 0 }
    return -1
  }

  return <RowMenuTargetContext.Provider value={menuTargetRef}><div className="ssis-tree-container">
    {stickyWorkspace && stickyRootId && <StickySolutionBand
      workspace={stickyWorkspace}
      workspaces={openWorkspaces}
      onJumpToRoot={() => {
        const el = scrollContainerRef.current?.querySelector<HTMLElement>(`[data-ssis-solution-group="${CSS.escape(stickyRootId)}"]`)
        el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }}
    />}
    <div
      ref={setTreeRefs}
      className="ssis-tree-scroll"
      role="tree"
      aria-label="Solution Explorer tree"
      onScroll={updateStickySolution}
      onKeyDown={handleTreeKeyDown}
      onKeyUp={handleTreeKeyUp}
      onFocus={event => {
        const row = isElement(event.target) ? event.target.closest<HTMLElement>('[role="treeitem"]') : null
        const key = row?.getAttribute('data-ssis-node-key')
        if (key) setFocusedNodeKey(key)
      }}
    >
      {query && !hasAnyVisibleRow ? <div className="ssis-tree-empty" role="status">
        No items match &ldquo;{filter.trim()}&rdquo;.
      </div> : filteredSolutions.map(sol => {
        const solKey = `solution:${sol.rootId}`
        const solExpanded = query ? true : (expanded[solKey] ?? true)
        const sharedKey = `folder:${sol.rootId}:shared-scripts`
        const bpKey = `folder:${sol.rootId}:blueprints`
        const unavailable = librariesAvailable(sol.workspace) ? undefined : 'Load a project first.'
        const isSolActive = Boolean(activeSolutionId && sol.workspace.solutionId === activeSolutionId)
        return <div key={sol.rootId} className="ssis-sol-group" data-ssis-solution-group={sol.rootId} data-ssis-root-id={sol.rootId} role="group">
          <SolutionRootHeader
            workspace={sol.workspace}
            workspaces={openWorkspaces}
            rootId={sol.rootId}
            nodeKey={solKey}
            expanded={solExpanded}
            selected={selectedNodeKey === solKey}
            active={isSolActive}
            multiRoot={multiRoot}
            busy={busy}
            tabIndex={tabIndexFor(solKey)}
            onSelect={() => {
              onSelectNode(solKey)
              if (sol.workspace.solutionId && onSetActiveSolution) onSetActiveSolution(sol.workspace.solutionId)
            }}
            onToggle={() => toggleNode(solKey)}
            onOpenOverview={onOpenOverview}
            onCloseSolution={onCloseSolution}
            onEditAppearance={onEditAppearance}
            onToggleFavorite={onToggleFavorite}
            onTrustSolution={solId => onTrustWorkspace(solId ? { solutionId: solId } : undefined)}
            onUnlockFirstLocked={onUnlockProject}
          />
          {solExpanded && (sol.loading ? <Skeleton label="Loading solution items" /> : <>
            {sol.filteredSharedScripts.length > 0 && <SharedScriptsSection
              entries={sol.filteredSharedScripts}
              rootId={sol.rootId}
              baseDepth={1}
              folderKey={sharedKey}
              expanded={query ? true : (expanded[sharedKey] ?? true)}
              selectedNodeKey={selectedNodeKey}
              tabIndexFor={tabIndexFor}
              onSelectNode={onSelectNode}
              onToggleNode={toggleNode}
              onOpenSharedEntry={entry => handleOpenSharedEntry(sol.workspace, entry)}
              unavailable={unavailable}
            />}
            {(sol.filteredBlueprints.length > 0 || (!query && sol.blueprints.length > 0)) && <BlueprintsSection
              blueprints={sol.filteredBlueprints}
              rootId={sol.rootId}
              baseDepth={1}
              folderKey={bpKey}
              expanded={query ? true : (expanded[bpKey] ?? true)}
              selectedNodeKey={selectedNodeKey}
              tabIndexFor={tabIndexFor}
              onSelectNode={onSelectNode}
              onToggleNode={toggleNode}
              onInsertBlueprint={handleInsertBlueprintEntry}
              onDeleteBlueprint={name => handleDeleteBlueprintEntry(name, sol.workspace.solutionId)}
              onCheckBlueprintUpdates={filterInput => handleCheckBlueprintUpdates(filterInput, sol.workspace.solutionId)}
              unavailable={unavailable}
            />}
            {sol.standaloneMatches && sol.workspace.standalonePackage && <StandalonePackageRow
              pkg={sol.workspace.standalonePackage}
              rootId={sol.rootId}
              baseDepth={1}
              selectedNodeKey={selectedNodeKey}
              dirty={dirtyDraftKeys.has(`package:${sol.workspace.standalonePackage.id}`)}
              tabIndexFor={tabIndexFor}
              onSelectNode={onSelectNode}
              onOpenPackage={onOpenPackage}
            />}
            {sol.filteredProjects.map(entry => <ProjectTreeGroup
              key={entry.project.id}
              entry={entry}
              rootId={sol.rootId}
              baseDepth={1}
              query={query}
              expanded={expanded}
              selectedNodeKey={selectedNodeKey}
              dirtyDraftKeys={dirtyDraftKeys}
              busy={busy}
              tabIndexFor={tabIndexFor}
              onSelectNode={onSelectNode}
              onToggleNode={toggleNode}
              onLoadProject={onLoadProject}
              onUnloadProject={onUnloadProject}
              onUnlockProject={onUnlockProject}
              onTrustWorkspace={onTrustWorkspace}
              onOpenNode={onOpenNode}
              onOpenPackage={onOpenPackage}
              onOpenScript={onOpenScript}
            />)}
          </>)}
        </div>
      })}
    </div>
  </div></RowMenuTargetContext.Provider>
}
