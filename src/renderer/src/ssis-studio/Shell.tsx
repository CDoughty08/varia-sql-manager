import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DockviewApi } from 'dockview-react'
import type { SsisRecentView, SsisScriptNode } from '../../../shared/ssis-studio/contracts'
import { defaultSsisLayout, emptySsisLayoutState, isSsisPopoutPane, mergeHiddenSsisPopoutLayout, parseSsisLayout, ssisDockReference, ssisHidesHeader, ssisPaneIds, ssisPaneTitles, ssisRightDockMinWidth, ssisRightDockWidth, withoutSsisHeaderState, type SsisLayoutState, type SsisPaneId, type SsisPopoutPaneId, type SsisWorkspaceLayout } from '../../../shared/ssis-studio/layouts'
import type { SsisShellHost } from '../contributions/shell'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import DockShell, { type PanelPlacementDefaults, type ReturnLocation, type WorkspaceShellHandle } from '../dock/DockShell'
import WorkbenchEditorArea from '../editor-groups/WorkbenchEditorArea'
import { countLiveSqlConnections } from '../services/connection-availability'
import './canvas/DataFlowView'
import SsisColumnLineagePane from './properties/SsisColumnLineagePane'
import SsisPropertiesPane from './properties/SsisPropertiesPane'
import { createSsisTabAdapter, SsisShellActionsContext, type SsisShellActions } from './SsisDocumentPanels'
import { SsisExplorerPane, SsisSearchPane, SsisVariablesPane, type SsisVariablesTarget } from './SsisOuterPanes'
import SsisStudioModals from './SsisStudioModals'
import type { SsisStartRecentEntry } from './StartPage'
import { useSsisDocumentSync } from './useSsisDocumentSync'

export interface SsisStudioShellProps {
  /** Whether SSIS Studio is the currently active workspace root; layout persistence is suppressed while inactive. */
  readonly active: boolean
  readonly recentEntries?: readonly SsisStartRecentEntry[]
  readonly onOpenSolution?: () => void
  readonly onNewProject?: () => void
  readonly onImportSsisdb?: () => void
  readonly onOpenStandalone?: () => void
  readonly onOpenRecent?: (id: string) => void
  readonly onManageVault?: () => void
  /** Optional observer for layout change events (fires only while active). */
  readonly onActiveLayoutChange?: () => void
  /** Registers SSIS Studio's outer `DockShell` command host while mounted. */
  readonly onShellHost?: (host: SsisShellHost | null) => void
}

/**
 * Second DockShell root hosting SSIS Studio (`solutionExplorer`, `editor`, `variables`, `search`),
 * with the center `editor` pane backed by shared `WorkbenchEditorArea` + `SsisDocumentService`.
 */
export default function SsisStudioShell({
  active,
  recentEntries,
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenStandalone,
  onOpenRecent,
  onManageVault,
  onActiveLayoutChange,
  onShellHost
}: SsisStudioShellProps) {
  const workbench = useWorkbench()
  const { connections, ssisStudio, ssisDocuments, ssisPanes, notifications } = workbench
  const liveConnections = useServiceSnapshot(connections)
  const liveConnectionCount = countLiveSqlConnections(liveConnections)
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const recent = useServiceSelector(ssisStudio, s => s.recent)
  const notice = useServiceSelector(ssisStudio, s => s.notice)
  const variablesLocation = useServiceSelector(ssisPanes, () => ssisPanes.location('variables'))
  const searchLocation = useServiceSelector(ssisPanes, () => ssisPanes.location('search'))
  const propertiesRevealSeq = useServiceSelector(ssisDocuments.properties, s => s.revealSeq)
  const propertiesCloseSeq = useServiceSelector(ssisDocuments.properties, s => s.closeSeq)
  const lineageRevealSeq = useServiceSelector(ssisDocuments.columnLineage, s => s.revealSeq)
  const lineageCloseSeq = useServiceSelector(ssisDocuments.columnLineage, s => s.closeSeq)

  const [localNotice, setLocalNotice] = useState('')
  const [variablesTarget, setVariablesTarget] = useState<SsisVariablesTarget | null>(null)
  const variablesTargetRef = useRef(variablesTarget)
  variablesTargetRef.current = variablesTarget
  const [variablesEpoch, setVariablesEpoch] = useState(1)
  const outerShellRef = useRef<WorkspaceShellHandle<SsisPaneId> | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const onLayoutRef = useRef(onActiveLayoutChange)
  onLayoutRef.current = onActiveLayoutChange
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const prevVariablesLocationRef = useRef(variablesLocation)
  const prevSearchLocationRef = useRef(searchLocation)

  const [tabAdapter] = useState(() => createSsisTabAdapter(workbench))

  const recentViews = useMemo<readonly SsisRecentView[]>(() => {
    if (recentEntries && recentEntries.length > 0) {
      return recentEntries.map(entry => ({
        id: entry.id,
        name: entry.name,
        displayPath: entry.path,
        kind: entry.kind,
        openedAt: '',
        pinned: Boolean(entry.favorite ?? entry.pinned),
        ...(entry.favorite !== undefined ? { favorite: entry.favorite } : entry.pinned ? { favorite: true } : {}),
        ...(entry.alias ? { alias: entry.alias } : {}),
        ...(entry.color ? { color: entry.color } : {}),
        ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
        ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
      }))
    }
    return recent
  }, [recentEntries, recent])

  const recentStartEntries = useMemo<readonly SsisStartRecentEntry[]>(() => {
    if (recentEntries && recentEntries.length > 0) return recentEntries
    return recent.map(entry => ({
      id: entry.id,
      name: entry.name,
      path: entry.displayPath,
      kind: entry.kind,
      pinned: Boolean(entry.favorite ?? entry.pinned),
      favorite: Boolean(entry.favorite ?? entry.pinned),
      ...(entry.alias ? { alias: entry.alias } : {}),
      ...(entry.color ? { color: entry.color } : {}),
      ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
      ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
    }))
  }, [recentEntries, recent])

  const statusNotice = notice || localNotice
  const dismissNotice = useCallback(() => {
    setLocalNotice('')
    ssisStudio.clearNotice()
  }, [ssisStudio])

  useEffect(() => {
    if (statusNotice) {
      notifications?.notify({
        key: 'ssis:shell-notice',
        severity: 'info',
        message: statusNotice,
        onDismiss: dismissNotice
      })
    } else {
      notifications?.dismissByKey('ssis:shell-notice', { silent: true })
    }
  }, [statusNotice, dismissNotice, notifications])

  const importSsisdbHandler = useCallback(() => {
    if (onImportSsisdb) { onImportSsisdb(); return }
    ssisStudio.openImportModal()
  }, [onImportSsisdb, ssisStudio])

  const openOverview = useCallback((solutionId?: string) => {
    const ws = (solutionId ? ssisStudio.solutionById(solutionId) : undefined) ?? workspaceRef.current
    if (ws.kind === 'none') return
    if (ws.solutionId) ssisStudio.setActiveSolution(ws.solutionId)
    ssisDocuments.openOverview(ws.solutionId, 'Overview')
  }, [ssisDocuments, ssisStudio])

  const openConnections = useCallback((projectId?: string, solutionId?: string) => {
    const ownerSol = (projectId ? ssisStudio.solutionForProject(projectId) : undefined)
      ?? (solutionId ? ssisStudio.solutionById(solutionId) : undefined)
      ?? workspaceRef.current
    if (ownerSol.kind === 'none') return
    if (ownerSol.kind === 'standalone') {
      const id = ownerSol.standalonePackage?.id ?? ownerSol.solutionId ?? 'standalone'
      ssisDocuments.openConnections(id, ownerSol.standalonePackage?.name ?? ownerSol.name, ownerSol.solutionId)
      void ssisStudio.refreshConnections(id)
      return
    }
    const targetId = projectId ?? ssisStudio.activeProjectId()
    const proj = (targetId ? ownerSol.projects.find(p => p.id === targetId) : undefined)
      ?? ownerSol.projects.find(p => p.state === 'loaded')
      ?? ownerSol.projects[0]
    if (!proj) return
    ssisDocuments.openConnections(proj.id, proj.name, ownerSol.solutionId)
    void ssisStudio.refreshConnections(proj.id)
  }, [ssisDocuments, ssisStudio])

  const openProjectParams = useCallback((projectId: string) => {
    const project = ssisStudio.projectById(projectId)
    if (!project) return
    const ownerSol = ssisStudio.solutionForProject(projectId)
    ssisDocuments.openProjectParams(project.id, project.name, ownerSol?.solutionId)
  }, [ssisDocuments, ssisStudio])

  const openEnvMatrix = useCallback((projectId: string) => {
    const project = ssisStudio.projectById(projectId)
    if (!project) return
    const ownerSol = ssisStudio.solutionForProject(projectId)
    ssisDocuments.openEnvMatrix(project.id, project.name, ownerSol?.solutionId)
  }, [ssisDocuments, ssisStudio])

  const openScriptTab = useCallback((projectId: string, input: {
    readonly sourcePath: string
    readonly scriptName?: string
    readonly packageName?: string
    readonly packageId?: string
  }) => {
    const ownerSol = ssisStudio.solutionForProject(projectId) ?? workspaceRef.current
    void ssisDocuments.openScript({
      projectId,
      sourcePath: input.sourcePath,
      ...(input.scriptName ? { scriptName: input.scriptName } : {}),
      ...(input.packageName ? { packageName: input.packageName } : {}),
      ...(input.packageId ? { packageId: input.packageId } : {}),
      ...(ownerSol.solutionId ? { solutionId: ownerSol.solutionId } : {})
    }).catch(error => {
      ssisStudio.showNotice(error instanceof Error ? error.message : 'Could not open C# script.')
    })
  }, [ssisDocuments, ssisStudio])

  const openPackageVariables = useCallback((projectId: string | undefined, packageId: string, packageName: string) => {
    const outer = outerShellRef.current
    const current = variablesTargetRef.current
    const isOpen = ssisPanes.location('variables') !== 'closed'
    if (isOpen && current?.packageId && current.packageId !== packageId) {
      void ssisStudio.confirmDirtyDocument(`ssis-vars:${current.packageId}`).then(ok => {
        if (!ok) return
        ssisDocuments.variables.discardPackage(current.packageId)
        setVariablesTarget({ projectId, packageId, packageName })
        setVariablesEpoch(epoch => epoch + 1)
        outerShellRef.current?.reveal('variables', { raise: true })
      })
      return
    }
    if (!isOpen || current?.packageId !== packageId || current?.packageName !== packageName || current?.projectId !== projectId) {
      setVariablesTarget({ projectId, packageId, packageName })
      setVariablesEpoch(epoch => epoch + 1)
    }
    outer?.reveal('variables', { raise: true })
  }, [ssisDocuments, ssisPanes, ssisStudio])

  useSsisDocumentSync({
    outerShellRef,
    variablesTargetRef,
    setVariablesTarget,
    openConnections,
    openProjectParams,
    openScriptTab,
    openPackageVariables
  })

  useEffect(() => {
    const prev = prevVariablesLocationRef.current
    prevVariablesLocationRef.current = variablesLocation
    if (prev !== 'closed' && variablesLocation === 'closed') setVariablesEpoch(epoch => epoch + 1)
  }, [variablesLocation])

  useEffect(() => {
    const prev = prevSearchLocationRef.current
    prevSearchLocationRef.current = searchLocation
    if (prev !== 'closed' && searchLocation === 'closed' && ssisStudio.getSnapshot().searchDockOpen) {
      ssisStudio.closeSearchDock()
    } else if (prev === 'closed' && searchLocation !== 'closed' && !ssisStudio.getSnapshot().searchDockOpen) {
      ssisStudio.openSearchDock({ mode: 'search' })
    }
  }, [searchLocation, ssisStudio])

  const beforeOuterClose = useCallback(async (paneId: SsisPaneId): Promise<boolean> => {
    if (paneId === 'variables') {
      const target = variablesTargetRef.current
      if (target?.packageId) {
        const ok = await ssisStudio.confirmDirtyDocument(`ssis-vars:${target.packageId}`)
        if (ok) ssisDocuments.variables.discardPackage(target.packageId)
        return ok
      }
    }
    return true
  }, [ssisDocuments, ssisStudio])

  const ssisShellHost = useMemo<SsisShellHost>(() => ({
    reveal: (pane, options) => {
      if (pane === 'search') {
        if (!ssisStudio.getSnapshot().searchDockOpen) ssisStudio.openSearchDock({ mode: 'search' })
        outerShellRef.current?.reveal('search', options)
        return
      }
      if (pane === 'variables' && !variablesTargetRef.current) {
        const snap = ssisStudio.getSnapshot()
        const activeDoc = ssisDocuments.active
        const activePkgDoc = activeDoc?.kind === 'package' && activeDoc.packageId ? activeDoc : undefined
        if (activePkgDoc?.packageId) {
          setVariablesTarget({ projectId: activePkgDoc.projectId, packageId: activePkgDoc.packageId, packageName: activePkgDoc.name })
          setVariablesEpoch(epoch => epoch + 1)
        } else if (snap.workspace.standalonePackage) {
          setVariablesTarget({ packageId: snap.workspace.standalonePackage.id, packageName: snap.workspace.standalonePackage.name })
          setVariablesEpoch(epoch => epoch + 1)
        } else {
          const loaded = snap.workspace.projects.find(p => p.state === 'loaded' && p.packages.length > 0)
          const pkg = loaded?.packages[0]
          if (loaded && pkg) {
            setVariablesTarget({ projectId: loaded.id, packageId: pkg.id, packageName: pkg.name })
            setVariablesEpoch(epoch => epoch + 1)
          }
        }
      }
      outerShellRef.current?.reveal(pane, options)
    },
    manageLayouts: mode => outerShellRef.current?.manage(mode),
    resetLayout: () => outerShellRef.current?.reset(),
    closePane: pane => outerShellRef.current?.close(pane),
    paneLocation: pane => outerShellRef.current?.location(pane) ?? 'closed',
    dockPaneAt: (pane, side) => outerShellRef.current?.dockAt(pane, side),
    tabPaneWith: (pane, other) => outerShellRef.current?.tabWith(pane, other),
    movePaneToWindow: pane => outerShellRef.current?.moveToWindow(pane),
    movePaneToMainWindow: pane => outerShellRef.current?.moveToMainWindow(pane),
    canPopOut: pane => isSsisPopoutPane(pane)
  }), [ssisDocuments, ssisStudio])

  useEffect(() => {
    if (!onShellHost) return
    onShellHost(ssisShellHost)
    return () => onShellHost(null)
  }, [onShellHost, ssisShellHost])

  useEffect(() => {
    const attached = workbench.attachLayoutHost({
      flushLayout: async () => { await outerShellRef.current?.flush(true) },
      layoutCloseCancelled: () => { outerShellRef.current?.closeCancelled() }
    })
    return () => attached.dispose()
  }, [workbench])

  const shellActions = useMemo<SsisShellActions>(() => ({
    active,
    recentStartEntries,
    liveConnectionCount,
    statusNotice,
    dismissNotice,
    openSolution: onOpenSolution ?? (() => { void ssisStudio.openSolution('add') }),
    newProject: solutionId => {
      if (onNewProject && !solutionId) { onNewProject(); return }
      ssisStudio.openNewProjectModal(solutionId ? 'addToSolution' : undefined, solutionId)
    },
    importSsisdb: importSsisdbHandler,
    openStandalone: onOpenStandalone ?? (() => { void ssisStudio.openStandalone('add') }),
    openRecent: onOpenRecent ?? (id => { void ssisStudio.openRecent(id, 'add') }),
    pinRecent: (id, pinned) => { void ssisStudio.pinRecent(id, pinned) },
    removeRecent: id => { void ssisStudio.removeRecent(id) },
    editSolutionAppearance: target => { ssisStudio.openSolutionAppearanceModal(target) },
    toggleSolutionFavorite: input => { void ssisStudio.updateSolutionMeta(input) },
    setActiveSolution: solutionId => { ssisStudio.setActiveSolution(solutionId) },
    closeSolution: solutionId => { void ssisStudio.closeSolution(solutionId ? { solutionId } : undefined) },
    loadProject: id => { void ssisStudio.loadProject(id) },
    unloadProject: id => { void ssisStudio.unloadProject(id) },
    openUnlockModal: id => { ssisStudio.openUnlockModal(id) },
    setStartupProject: id => { void ssisStudio.setStartupProject(id) },
    trustWorkspace: target => { void ssisStudio.trustWorkspace(target) },
    manageVault: onManageVault ?? (() => { ssisStudio.openVaultModal() }),
    openOverview,
    openConnections,
    openProjectParams,
    openEnvMatrix,
    openPackageVariables,
    openPackage: pkg => { ssisStudio.openPackage(pkg) },
    openScript: (projectId: string, script: SsisScriptNode) => {
      openScriptTab(projectId, {
        sourcePath: script.relativePath,
        scriptName: script.taskName || script.name,
        packageName: script.packageName
      })
    },
    openDeployModal: (projectId, solutionId) => { ssisStudio.openDeployModal(projectId, solutionId) },
    openSemanticDiff: target => { ssisStudio.openSemanticDiff(target) }
  }), [
    active, recentStartEntries, liveConnectionCount, statusNotice, dismissNotice,
    onOpenSolution, onNewProject, importSsisdbHandler, onOpenStandalone, onOpenRecent, onManageVault,
    openOverview, openConnections, openProjectParams, openEnvMatrix, openPackageVariables, openScriptTab, ssisStudio
  ])

  const outerPanelDefaults = useCallback((id: SsisPaneId, api: DockviewApi, previous?: ReturnLocation<SsisPaneId>): PanelPlacementDefaults => {
    const preferred = previous?.reference && api.getPanel(previous.reference)
    const isBottomTool = id === 'variables' || id === 'search'
    const isRightTool = id === 'properties' || id === 'columnLineage'
    const peerId: SsisPaneId | undefined = id === 'variables' ? 'search' : id === 'search' ? 'variables'
      : id === 'properties' ? 'columnLineage' : id === 'columnLineage' ? 'properties' : undefined
    const toolPeer = !preferred && peerId ? api.getPanel(peerId) : undefined
    const toolPeerDocked = toolPeer?.api.location.type === 'grid' ? toolPeer : undefined
    const reference = preferred || toolPeerDocked || api.getPanel('editor') || api.panels.find(item => item.api.location.type === 'grid')
    const direction = toolPeerDocked || previous?.position === 'center' ? 'within' as const
      : previous?.position === 'top' ? 'above' as const
        : previous?.position === 'bottom' ? 'below' as const
          : previous?.position ?? (id === 'solutionExplorer' ? 'left' as const : isBottomTool ? 'below' as const : 'right' as const)
    const index = !reference || direction !== 'within' ? undefined
      : previous?.index !== undefined ? Math.min(previous.index, reference.group.panels.length) : undefined
    return {
      minimumWidth: id === 'editor' ? 320 : isRightTool ? ssisRightDockMinWidth : 200,
      minimumHeight: id === 'editor' ? 180 : isBottomTool ? 160 : 100,
      initialWidth: previous?.width ?? (id === 'solutionExplorer' ? 278 : isRightTool ? ssisRightDockWidth : undefined),
      initialHeight: previous?.height ?? (isBottomTool ? 240 : undefined),
      position: reference ? { referencePanel: reference.id, direction, ...(index !== undefined ? { index } : {}) } : undefined
    }
  }, [])

  const closeVariablesPane = useCallback(() => { outerShellRef.current?.close('variables') }, [])
  const closeSearchPane = useCallback(() => { outerShellRef.current?.close('search') }, [])
  const closePropertiesPane = useCallback(() => { outerShellRef.current?.close('properties') }, [])

  // Explicit Properties requests (F4, Alt+Enter, the Properties menu item) and Data Flow's Lineage toggle reveal their panes.
  const lastPropertiesRevealRef = useRef(propertiesRevealSeq)
  useEffect(() => {
    if (propertiesRevealSeq === lastPropertiesRevealRef.current) return
    lastPropertiesRevealRef.current = propertiesRevealSeq
    const focus = ssisDocuments.properties.getSnapshot().revealFocus
    outerShellRef.current?.reveal('properties', focus ? { focus: true } : { raise: true })
  }, [propertiesRevealSeq, ssisDocuments])
  const lastPropertiesCloseRef = useRef(propertiesCloseSeq)
  useEffect(() => {
    if (propertiesCloseSeq === lastPropertiesCloseRef.current) return
    lastPropertiesCloseRef.current = propertiesCloseSeq
    outerShellRef.current?.close('properties')
  }, [propertiesCloseSeq])
  const lastLineageRevealRef = useRef(lineageRevealSeq)
  useEffect(() => {
    if (lineageRevealSeq === lastLineageRevealRef.current) return
    lastLineageRevealRef.current = lineageRevealSeq
    outerShellRef.current?.reveal('columnLineage', { raise: true })
  }, [lineageRevealSeq])
  const lastLineageCloseRef = useRef(lineageCloseSeq)
  useEffect(() => {
    if (lineageCloseSeq === lastLineageCloseRef.current) return
    lastLineageCloseRef.current = lineageCloseSeq
    outerShellRef.current?.close('columnLineage')
  }, [lineageCloseSeq])

  const outerPanes = useMemo<Record<SsisPaneId, React.ReactNode>>(() => ({
    solutionExplorer: <SsisExplorerPane recent={recentViews} />,
    editor: <WorkbenchEditorArea adapter={tabAdapter} />,
    variables: <SsisVariablesPane mounted={variablesLocation !== 'closed'} openEpoch={variablesEpoch} target={variablesTarget} onRequestClose={closeVariablesPane} />,
    search: <SsisSearchPane onRequestClose={closeSearchPane} />,
    properties: <SsisPropertiesPane onRequestClose={closePropertiesPane} />,
    columnLineage: <SsisColumnLineagePane />
  }), [recentViews, tabAdapter, variablesLocation, variablesEpoch, variablesTarget, closeVariablesPane, closeSearchPane, closePropertiesPane])

  const loadSsisLayouts = useCallback(() => (
    window.varia?.loadSsisLayouts ? window.varia.loadSsisLayouts() : Promise.resolve({ ok: true as const, value: { state: emptySsisLayoutState() } })
  ), [])
  const saveSsisLayouts = useCallback((next: SsisLayoutState) => (
    window.varia?.saveSsisLayouts ? window.varia.saveSsisLayouts(next) : Promise.resolve({ ok: true as const, value: undefined })
  ), [])
  const importSsisLayout = useCallback(() => (
    window.varia?.importSsisLayout ? window.varia.importSsisLayout() : Promise.resolve({ ok: true as const, value: null })
  ), [])
  const exportSsisLayout = useCallback((layout: SsisWorkspaceLayout) => (
    window.varia?.exportSsisLayout ? window.varia.exportSsisLayout(layout) : Promise.resolve({ ok: true as const, value: false })
  ), [])

  return <SsisShellActionsContext.Provider value={shellActions}>
    <DockShell<SsisPaneId, SsisPopoutPaneId, SsisWorkspaceLayout, SsisLayoutState>
      ref={outerShellRef}
      workspace="ssis"
      rootClass="ssis-studio-shell dock-shell"
      dockClassName="dock-workbench ssis-outer-dock"
      paneIds={ssisPaneIds}
      paneTitles={ssisPaneTitles}
      canPopOut={isSsisPopoutPane}
      emptyActionLabel="Open Solution Explorer"
      emptyActionPane="solutionExplorer"
      layoutManagerTitle="SSIS Studio layouts"
      layoutManagerPlaceholder="e.g. Package debugging"
      hidden={!active}
      panes={outerPanes}
      emptyState={emptySsisLayoutState}
      defaultLayout={defaultSsisLayout}
      parseLayout={parseSsisLayout}
      withoutHeaderState={withoutSsisHeaderState}
      mergeHiddenPopoutLayout={mergeHiddenSsisPopoutLayout}
      hidesHeader={ssisHidesHeader}
      dockReference={ssisDockReference}
      loadLayouts={loadSsisLayouts}
      saveLayouts={saveSsisLayouts}
      importLayout={importSsisLayout}
      exportLayout={exportSsisLayout}
      panelDefaults={outerPanelDefaults}
      beforeClose={beforeOuterClose}
      onLayoutChange={() => { if (activeRef.current) onLayoutRef.current?.() }}
      onPublishVisibility={(_api, { showing, location }) => {
        const each = <T,>(read: (id: SsisPaneId) => T) => Object.fromEntries(ssisPaneIds.map(id => [id, read(id)])) as Record<SsisPaneId, T>
        ssisPanes.set(each(showing), each(location))
      }}
    />
    <SsisStudioModals liveConnections={liveConnections} />
  </SsisShellActionsContext.Provider>
}
