import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { IDockviewPanelProps, IWatermarkPanelProps } from 'dockview-react'
import { chordFromEvent } from '../../../shared/commands/keybindings'
import { editorGroupLimits } from '../../../shared/editor-groups'
import type { IconId } from '../../../shared/icons'
import { gitDiffTitle } from '../../../shared/page-title'
import type { SsisScriptNode, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { focusNowhere, isElement } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusHeld } from '../core/modal'
import { windows } from '../core/windows'
import type { Workbench } from '../core/workbench'
import { useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import type { ExternalStore, TabDocumentAdapter, TabDocumentItem, TabDocumentSnapshot } from '../editor-groups/tab-document-host'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'
import ConnectionManagersTab from './ConnectionManagersTab'
import EnvMatrixTab from './EnvMatrixTab'
import { envPreviewValue } from './env-matrix-merge'
import PackageDesignerTab from './canvas/PackageDesignerTab'
import ProjectParamsTab from './ProjectParamsTab'
import ScriptEditorTab from './ScriptEditorTab'
import SemanticDiffView from './SemanticDiffView'
import {
  activeWorkspacesFromSnapshot,
  projectByIdInWorkspaces,
  solutionById,
  solutionDisplayName,
  solutionForPackage,
  solutionForProject
} from './services/workspace-collection'
import { ssisEditorsWithChanges } from './services/changed-files'
import { isExecutionActive, type SsisSolutionAppearanceTarget, type SsisStudioSnapshot } from './services/types'
import { focusContent, handOnFocus } from './document-focus'
import SolutionOverviewTab from './SolutionOverviewTab'
import type { SsisDocument } from './SsisDocumentService'
import StartPage, { type SsisStartRecentEntry } from './StartPage'
import { solutionIcon } from './solution-icon'

export interface SsisShellActions {
  readonly active: boolean
  readonly recentStartEntries: readonly SsisStartRecentEntry[]
  readonly liveConnectionCount: number
  readonly statusNotice: string
  readonly dismissNotice: () => void
  readonly openSolution: () => void
  readonly newProject: (solutionId?: string) => void
  readonly importSsisdb: () => void
  readonly openStandalone: () => void
  readonly openRecent: (id: string) => void
  readonly pinRecent: (id: string, pinned: boolean) => void
  readonly removeRecent: (id: string) => void
  readonly editSolutionAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly toggleSolutionFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly setActiveSolution?: (solutionId: string) => void
  readonly closeSolution: (solutionId?: string) => void
  readonly loadProject: (projectId: string) => void
  readonly unloadProject: (projectId: string) => void
  readonly openUnlockModal: (projectId: string) => void
  readonly setStartupProject: (projectId: string) => void
  readonly trustWorkspace: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly manageVault: () => void
  readonly openOverview: (solutionId?: string) => void
  readonly openConnections: (projectId?: string, solutionId?: string) => void
  readonly openProjectParams: (projectId: string) => void
  readonly openEnvMatrix: (projectId: string) => void
  readonly openPackageVariables: (projectId: string | undefined, packageId: string, packageName: string) => void
  readonly openPackage: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly openScript: (projectId: string, script: SsisScriptNode) => void
  readonly openDeployModal: (projectId?: string, solutionId?: string) => void
  readonly openSemanticDiff: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string; readonly solutionId?: string }) => void
}

export const SsisShellActionsContext = createContext<SsisShellActions | null>(null)

function resolveDocSolution(
  doc: SsisDocument,
  workspaces: readonly SsisWorkspaceSnapshot[],
  fallback: SsisWorkspaceSnapshot
): SsisWorkspaceSnapshot {
  if (doc.solutionId) {
    const byId = solutionById(workspaces, doc.solutionId)
    if (byId) return byId
  }
  if (doc.projectId) {
    const byProj = solutionForProject(workspaces, doc.projectId)
    if (byProj) return byProj
  }
  if (doc.packageId) {
    const byPkg = solutionForPackage(workspaces, doc.packageId)
    if (byPkg) return byPkg
  }
  return fallback
}

function documentMeta(
  doc: SsisDocument,
  workspaces: readonly SsisWorkspaceSnapshot[],
  fallbackWorkspace: SsisWorkspaceSnapshot,
  workbench: Workbench
): {
  readonly icon: IconId
  readonly iconLabel: string
  readonly accentColor?: string
  readonly tabLabel?: string
  readonly subtitle?: string
  readonly tooltip: string
} {
  const owner = resolveDocSolution(doc, workspaces, fallbackWorkspace)
  const project = doc.projectId ? projectByIdInWorkspaces(workspaces, doc.projectId) ?? owner.projects.find(p => p.id === doc.projectId) : undefined
  const multi = workspaces.length > 1
  const showSolLabel = multi || Boolean(owner.alias?.trim())
  const solLabel = solutionDisplayName(owner)
  const accentColor = owner.color
  const withSol = (sub: string | undefined): string | undefined => {
    if (!showSolLabel || !solLabel) return sub
    if (!sub || sub === solLabel) return solLabel
    return `${solLabel} · ${sub}`
  }
  const withSolTip = (tip: string): string => (showSolLabel && solLabel && !tip.includes(solLabel) ? `${solLabel} — ${tip}` : tip)
  const projectLabels = (fallback: string) => {
    const separator = ' — ', split = doc.name.indexOf(separator)
    const name = project?.name || (split > 0 ? doc.name.slice(split + separator.length) : undefined)
    const subject = name || fallback
    return {
      tabLabel: name && split > 0 ? doc.name.slice(0, split) : doc.name,
      // A long solution alias can otherwise push the only visible project name out of the tab.
      subtitle: showSolLabel && solLabel && solLabel !== subject ? `${subject} · ${solLabel}` : subject,
      tooltip: withSolTip(doc.name)
    }
  }

  switch (doc.kind) {
    case 'package': {
      const sub = withSol(project?.name ?? (owner.kind === 'standalone' ? 'Standalone' : undefined))
      const baseTip = project?.name ? `${project.name} / ${doc.name}` : doc.name
      return {
        icon: 'ssis-controlflow',
        iconLabel: 'SSIS Package',
        ...(accentColor ? { accentColor } : {}),
        ...(sub ? { subtitle: sub } : {}),
        tooltip: withSolTip(baseTip)
      }
    }
    case 'script': {
      const rec = doc.scriptKey ? workbench.ssisDocuments.scripts.get(doc.scriptKey) : undefined
      const sub = withSol(rec?.session.packageName || project?.name)
      const sourcePath = rec?.session.sourcePath
      const baseTip = sourcePath ? `${doc.name} (${sourcePath})` : doc.name
      return {
        icon: 'file-code',
        iconLabel: 'C# Script',
        ...(accentColor ? { accentColor } : {}),
        ...(sub ? { subtitle: sub } : {}),
        tooltip: withSolTip(baseTip)
      }
    }
    case 'projectParams':
      return {
        icon: 'ssis-parameters',
        iconLabel: 'Project Parameters',
        ...(accentColor ? { accentColor } : {}),
        ...projectLabels('Project.params')
      }
    case 'envMatrix':
      return {
        icon: 'ssis-environment',
        iconLabel: 'SSISDB Environment Matrix',
        ...(accentColor ? { accentColor } : {}),
        ...projectLabels('SSISDB Environments')
      }
    case 'connections':
      return {
        icon: 'plug',
        iconLabel: 'Connection Managers',
        ...(accentColor ? { accentColor } : {}),
        ...projectLabels(owner.kind === 'standalone' ? 'Standalone' : 'Connections')
      }
    case 'overview': {
      const icon: IconId = solutionIcon(owner.kind)
      return {
        icon,
        iconLabel: 'Solution Overview',
        ...(accentColor ? { accentColor } : {}),
        subtitle: solLabel || 'SSIS Studio',
        tooltip: solLabel ? `${solLabel} — Solution Overview` : 'Solution Overview'
      }
    }
    case 'semanticDiff':
      return {
        icon: 'git-compare',
        iconLabel: gitDiffTitle,
        ...(accentColor ? { accentColor } : {}),
        subtitle: withSol(project?.name ?? 'Offline Diff'),
        tooltip: withSolTip(doc.name)
      }
  }
}

function SsisProjectParamsPanel({ doc, visible }: { readonly doc: SsisDocument; readonly visible: boolean }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const projectId = doc.projectId ?? ''
  const projectName = useServiceSelector(
    ssisStudio,
    s => projectByIdInWorkspaces(activeWorkspacesFromSnapshot(s), projectId)?.name ?? doc.name.replace(/^Project\.params — /, '')
  )
  const livePreviewFromPin = useServiceSelector(ssisStudio, s => s.envPreviewByProject[projectId])
  const liveMatrix = useServiceSelector(ssisStudio, s => s.envMatrixByProject[projectId])
  const previewColumnId = useServiceSelector(ssisStudio, s => s.envPreviewColumnByProject[projectId])

  const loadParams = useCallback((id: string) => ssisStudio.getProjectParams(id), [ssisStudio])
  const saveParams = useCallback((input: Parameters<typeof ssisStudio.saveProjectParams>[0]) => ssisStudio.saveProjectParams(input), [ssisStudio])
  const setSecret = useCallback((input: Parameters<typeof ssisStudio.setSecret>[0]) => ssisStudio.setSecret(input), [ssisStudio])
  const confirmDirtyReload = useCallback(() => ssisStudio.confirmDirtyDocument(`ssis-params:${projectId}`), [projectId, ssisStudio])
  const handleOpenEnvMatrix = useCallback(() => shell.openEnvMatrix(projectId), [projectId, shell])

  const livePreview = useMemo(() => {
    if (livePreviewFromPin) {
      return { envName: livePreviewFromPin.envLabel, overrides: livePreviewFromPin.overrides, statuses: livePreviewFromPin.statuses }
    }
    if (!liveMatrix?.catalogAvailable || liveMatrix.columns.length === 0) return undefined
    const col = liveMatrix.columns.find(c => c.columnId === previewColumnId)
      ?? liveMatrix.columns.find(c => c.isReferenced)
      ?? liveMatrix.columns[0]
    if (!col) return undefined
    const overrides: Record<string, string> = {}
    const statuses: Record<string, { readonly status: string; readonly detail: string }> = {}
    for (const row of liveMatrix.rows) {
      if (row.rowKind !== 'parameter' || row.objectType !== 20) continue
      const cell = row.cells.find(c => c.columnId === col.columnId)
      if (!cell) continue
      statuses[row.parameterName] = { status: cell.status, detail: cell.detail }
      const value = envPreviewValue(cell, row.sensitive)
      if (value !== undefined) overrides[row.parameterName] = value
    }
    return { envName: col.displayLabel, overrides, statuses }
  }, [liveMatrix, livePreviewFromPin, previewColumnId])

  return <ProjectParamsTab
    projectId={projectId}
    projectName={projectName}
    visible={visible}
    sessionStore={ssisDocuments.projectParams}
    loadParams={loadParams}
    saveParams={saveParams}
    setSecret={setSecret}
    onConfirmDirtyReload={confirmDirtyReload}
    ssisdbEnvName={livePreview?.envName}
    ssisdbOverrides={livePreview?.overrides}
    ssisdbOverrideStatuses={livePreview?.statuses}
    onOpenEnvMatrix={handleOpenEnvMatrix}
    onOpenProjectProperties={() => ssisDocuments.properties.open({ kind: 'project', projectId, projectName }, { focus: true })}
  />
}

function SsisEnvMatrixPanel({ doc }: { readonly doc: SsisDocument }) {
  const shell = useContext(SsisShellActionsContext)!
  const { connections, documents, longRuns, ssisStudio, ssisDocuments, workspace: workbenchWorkspace } = useWorkbench()
  const liveConnections = useServiceSnapshot(connections)
  const projectId = doc.projectId ?? ''
  const projectName = useServiceSelector(
    ssisStudio,
    s => projectByIdInWorkspaces(activeWorkspacesFromSnapshot(s), projectId)?.name ?? doc.name.replace(/^Env Matrix — /, '')
  )
  const projectTrusted = useServiceSelector(ssisStudio, s => {
    const wsList = activeWorkspacesFromSnapshot(s)
    const owner = solutionForProject(wsList, projectId) ?? s.workspace
    return projectByIdInWorkspaces(wsList, projectId)?.trusted ?? owner.trusted
  })
  const cachedMatrix = useServiceSelector(ssisStudio, s => s.envMatrixByProject[projectId])
  const activePreviewColumnKey = useServiceSelector(ssisStudio, s => s.envPreviewColumnByProject[projectId])

  const handleLoadMatrix = useCallback((input: Parameters<typeof ssisStudio.loadEnvMatrix>[0]) => ssisStudio.loadEnvMatrix(input), [ssisStudio])
  const handleGenerateSyncScript = useCallback((input: Parameters<typeof ssisStudio.generateEnvSyncScript>[0]) => ssisStudio.generateEnvSyncScript(input), [ssisStudio])
  const handleApplySync = useCallback((input: Parameters<typeof ssisStudio.applyEnvSync>[0]) => ssisStudio.applyEnvSync(input), [ssisStudio])
  const handleOpenSqlScript = useCallback((script: string, title: string, connectionId: string, database: string) => {
    workbenchWorkspace.switchTo('sql')
    documents.newQuery(script, title, connectionId || null, database || undefined)
  }, [documents, workbenchWorkspace])
  const handleTrustWorkspace = useCallback((id: string) => shell.trustWorkspace(id), [shell])
  const handlePinEnvPreview = useCallback(
    (id: string, preview: Parameters<typeof ssisStudio.setProjectEnvPreview>[1]) => ssisStudio.setProjectEnvPreview(id, preview),
    [ssisStudio]
  )
  const handleBeginLongRun = useCallback((connectionId: string, server: string, onRefused: (message: string) => void) => longRuns.begin({
    kind: 'ssis.envSync',
    connectionId,
    server,
    scope: 'server',
    refused: onRefused
  }), [longRuns])

  return <EnvMatrixTab
    projectId={projectId}
    projectName={projectName}
    sessionStore={ssisDocuments.envMatrix}
    trusted={projectTrusted}
    connections={liveConnections}
    cachedMatrix={cachedMatrix}
    activePreviewColumnKey={activePreviewColumnKey}
    onLoadMatrix={handleLoadMatrix}
    onGenerateSyncScript={handleGenerateSyncScript}
    onApplySync={handleApplySync}
    onOpenSqlScript={handleOpenSqlScript}
    onTrustWorkspace={handleTrustWorkspace}
    onPinEnvPreview={handlePinEnvPreview}
    onBeginLongRun={handleBeginLongRun}
  />
}

function SsisConnectionManagersPanel({ doc }: { readonly doc: SsisDocument }) {
  const shell = useContext(SsisShellActionsContext)!
  const { platform, ssisStudio } = useWorkbench()
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const fallbackWorkspace = useServiceSelector(ssisStudio, s => s.workspace)
  const workspace = resolveDocSolution(doc, workspaces, fallbackWorkspace)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const connectionsLoading = useServiceSelector(ssisStudio, s => s.connectionsLoading)
  const testResults = useServiceSelector(ssisStudio, s => s.testResults)
  const testingConnectionIds = useServiceSelector(ssisStudio, s => s.testingConnectionIds)
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const extensionsTargetKey = useServiceSelector(ssisStudio, s => s.extensionsTargetKey)

  const isStandalone = workspace.kind === 'standalone'
  const activeProject = (doc.projectId ? workspace.projects.find(p => p.id === doc.projectId) : undefined)
    ?? workspace.projects.find(p => p.state === 'loaded')
    ?? workspace.projects[0]
  const connectionProjectId = isStandalone
    ? (workspace.standalonePackage?.id ?? workspace.solutionId ?? doc.projectId ?? '')
    : (activeProject?.id ?? doc.projectId ?? '')
  const connections = connectionProjectId ? (connectionsByProject[connectionProjectId] ?? []) : []
  const testingSet = useMemo(() => new Set(testingConnectionIds), [testingConnectionIds])
  const projectTrusted = isStandalone ? workspace.trusted : (activeProject?.trusted ?? workspace.trusted)
  const expectedExtKey = activeProject?.targetServerVersion
    ? `version:${activeProject.targetServerVersion}`
    : activeProject?.id ? `project:${activeProject.id}` : 'default'
  const autoScannedExtRef = useRef<string | null>(null)

  useEffect(() => {
    if (platform !== 'win32' || !workspace.hostState.supported || !projectTrusted) return
    if (autoScannedExtRef.current === expectedExtKey) return
    if (extensions !== null && extensionsTargetKey === expectedExtKey) {
      autoScannedExtRef.current = expectedExtKey
      return
    }
    autoScannedExtRef.current = expectedExtKey
    void ssisStudio.listExtensions(activeProject?.id ? { projectId: activeProject.id } : undefined).catch(() => {})
  }, [platform, workspace.hostState.supported, projectTrusted, extensions, extensionsTargetKey, expectedExtKey, ssisStudio, activeProject?.id])

  return <ConnectionManagersTab
    project={activeProject}
    isStandalone={isStandalone}
    standalonePackage={workspace.standalonePackage}
    connections={connections}
    extensions={extensions}
    testResults={testResults}
    testingIds={testingSet}
    trusted={projectTrusted}
    loading={connectionsLoading}
    pending={connectionsLoading && connectionsByProject[connectionProjectId] === undefined}
    onTrustWorkspace={projectId => shell.trustWorkspace(projectId)}
    onRefresh={() => { void ssisStudio.refreshConnections(connectionProjectId || undefined) }}
    onNewConnection={() => {
      if (connectionProjectId) {
        ssisStudio.openConnectionEditor({ mode: 'create', projectId: connectionProjectId, initialScope: isStandalone ? 'package' : 'project' })
      }
    }}
    onEditConnection={conn => ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })}
    onDeleteConnection={conn => {
      void ssisStudio.deleteConnection({
        projectId: conn.projectId,
        scope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        connectionManagerId: conn.id
      })
    }}
    onMoveScope={(conn, targetScope, targetPackageId) => {
      void ssisStudio.moveConnectionScope({
        projectId: conn.projectId,
        sourceScope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        targetScope,
        ...(targetPackageId ? { targetPackageId } : {}),
        connectionManagerId: conn.id
      })
    }}
    onTestConnection={conn => {
      void ssisStudio.testConnection({
        projectId: conn.projectId,
        scope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        connectionManagerId: conn.id
      }).catch(() => {})
    }}
    onTestAll={visible => { void ssisStudio.testAllConnections(connectionProjectId || undefined, visible) }}
    onOpenExpression={(conn, prop, expr) => { void ssisStudio.editConnectionExpression(conn, prop, expr) }}
    onOpenInSqlWorkbench={conn => {
      void ssisStudio.openInSqlWorkbench({
        projectId: conn.projectId,
        scope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        connectionManagerId: conn.id
      })
    }}
  />
}

function SsisScriptPanel({ doc }: { readonly doc: SsisDocument }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const scriptKey = doc.scriptKey ?? ''
  const record = useServiceSelector(ssisDocuments, () => (scriptKey ? ssisDocuments.scripts.get(scriptKey) : undefined))
  if (!record) return null
  return <ScriptEditorTab
    key={record.key}
    session={record.session}
    sessionStore={ssisDocuments.scripts}
    initialDiagnostics={record.diagnostics}
    initialBuildOutcome={record.buildOutcome}
    onTrustWorkspace={() => shell.trustWorkspace(record.session.projectId)}
    onOpenScriptSettings={target => { ssisStudio.openScriptTargetSettings(target) }}
    onClose={() => { void ssisDocuments.close(doc.id) }}
  />
}

function SsisSemanticDiffPanel({ doc, api }: { readonly doc: SsisDocument; readonly api: IDockviewPanelProps['api'] }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio, ssisDocuments, ssisEditorGroups } = useWorkbench()
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const fallbackWorkspace = useServiceSelector(ssisStudio, s => s.workspace)
  const workspace = resolveDocSolution(doc, workspaces, fallbackWorkspace)
  const inPopout = useServiceSelector(ssisEditorGroups, snap => snap.groups.some(g => g.windowId !== null && g.documents.includes(doc.id)))
  const [panelVisible, setPanelVisible] = useState(() => api.isVisible)

  useEffect(() => {
    setPanelVisible(api.isVisible)
    const disposable = api.onDidVisibilityChange(event => setPanelVisible(event.isVisible))
    return () => { disposable.dispose() }
  }, [api])

  return <SemanticDiffView
    diffId={doc.diffId ?? doc.id}
    sessionStore={ssisDocuments.semanticDiff}
    workspace={workspace}
    workspaces={workspaces}
    visible={panelVisible && (shell.active || inPopout)}
    initialTarget={doc.initialDiffTarget}
    onGetContext={input => ssisStudio.getDiffContext(input)}
    onListBranchFiles={input => ssisStudio.listBranchDiffFiles(input)}
    onLoadPr={input => ssisStudio.loadPrDiff(input)}
    onPickLocalFile={() => ssisStudio.pickDiffLocalFile()}
    onCompare={input => ssisStudio.computeSemanticDiff(input)}
    onTrustWorkspace={shell.trustWorkspace}
    onUnlockProject={shell.openUnlockModal}
  />
}

function SsisDocumentPanelView({ id, api }: { readonly id: string; readonly api: IDockviewPanelProps['api'] }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisDocuments, ssisEditorGroups, ssisPanes } = useWorkbench()
  const doc = useServiceSelector(ssisDocuments, s => s.documents.find(item => item.id === id))
  const currentDocument = useServiceSelector(ssisDocuments, s => s.activeId === id)
  const editorVisible = useServiceSelector(ssisPanes, panes => panes.editor)
  const inPopout = useServiceSelector(ssisEditorGroups, snap => snap.groups.some(g => g.windowId !== null && g.documents.includes(id)))
  const [panelVisible, setPanelVisible] = useState(() => api.isVisible)
  useEffect(() => {
    setPanelVisible(api.isVisible)
    const disp = api.onDidVisibilityChange(event => setPanelVisible(event.isVisible))
    return () => disp.dispose()
  }, [api])
  const handOn = useRef<{ dispose(): void } | undefined>(undefined)
  useEffect(() => () => handOn.current?.dispose(), [])
  const panel = useRef<HTMLDivElement>(null)
  const shown = panelVisible && (inPopout || shell.active && editorVisible)
  useEffect(() => {
    if (!shown || (doc?.kind !== 'overview' && doc?.kind !== 'package')) return
    // Opening from Start or Overview removes the button that held the keyboard.
    // The panel can hold it while loading, then hand it on to the canvas.
    const input = windows.inputRevision
    return nextFrame(() => {
      const area = panel.current, page = area?.ownerDocument
      if (input !== windows.inputRevision || focusHeld() || !area?.isConnected || !page?.hasFocus() || windows.activeDocument() !== page
        || ssisDocuments.getSnapshot().activeId !== id || !focusNowhere(page.activeElement, area)) return
      if (!focusContent(area)) area.focus()
    })
  }, [shown, doc?.kind, id, ssisDocuments])
  if (!doc) return null
  return <div
    ref={panel}
    className="document-view ssis-doc-panel"
    data-ssis-doc-panel={doc.id}
    data-focus-stand-in
    tabIndex={-1}
    onFocus={event => {
      if (event.target !== event.currentTarget) return
      handOn.current?.dispose()
      handOn.current = handOnFocus(event.currentTarget)
    }}
  >
    {doc.kind === 'package' && doc.packageId && <PackageDesignerTab
      packageId={doc.packageId}
      packageName={doc.name}
      projectId={doc.projectId}
      initialSubTab={doc.initialSubTab}
      navigationRequest={doc.navigationRequest}
      active={panelVisible && (shell.active || inPopout)}
      currentDocument={currentDocument}
      sessionStore={ssisDocuments.packages}
    />}
    {doc.kind === 'script' && <SsisScriptPanel doc={doc} />}
    {doc.kind === 'projectParams' && <SsisProjectParamsPanel doc={doc} visible={panelVisible && (editorVisible || inPopout)} />}
    {doc.kind === 'envMatrix' && <SsisEnvMatrixPanel doc={doc} />}
    {doc.kind === 'connections' && <SsisConnectionManagersPanel doc={doc} />}
    {doc.kind === 'overview' && <SolutionOverviewTab
      solutionId={doc.solutionId}
      onCloseSolution={shell.closeSolution}
      onLoadProject={shell.loadProject}
      onUnloadProject={shell.unloadProject}
      onOpenUnlockModal={shell.openUnlockModal}
      onSetStartupProject={shell.setStartupProject}
      onTrustWorkspace={shell.trustWorkspace}
      onManageVault={shell.manageVault}
      onOpenProjectParams={shell.openProjectParams}
      onOpenEnvMatrix={shell.openEnvMatrix}
      onOpenConnections={shell.openConnections}
      onOpenPackageVariables={shell.openPackageVariables}
      onOpenPackage={shell.openPackage}
      onOpenDeployModal={shell.openDeployModal}
      onOpenSemanticDiff={shell.openSemanticDiff}
      onEditAppearance={shell.editSolutionAppearance}
      onToggleFavorite={shell.toggleSolutionFavorite}
    />}
    {doc.kind === 'semanticDiff' && <SsisSemanticDiffPanel doc={doc} api={api} />}
  </div>
}

function SsisWatermark({ group, windowId, restored }: { readonly group?: IWatermarkPanelProps['group']; readonly windowId?: string; readonly restored: boolean }) {
  const shell = useContext(SsisShellActionsContext)!
  const { platform, ssisStudio } = useWorkbench()
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const restoringWorkspaceName = useServiceSelector(ssisStudio, s => s.restoringWorkspaceName)
  const accent = useConnectionAccent(workspace.color)
  if (!restored) return null
  const solutionOpen = workspaces.length > 0
  const loadedCount = workspaces.reduce((sum, ws) => sum + ws.projects.filter(p => p.state === 'loaded').length, 0)
  const label = solutionDisplayName(workspace)
  return <div className="editor-empty ssis-editor-empty">
    {!windowId && !group && <div className="editor-group-actions"><PaneMenuButton pane="editor" workspace="ssis" /></div>}
    {solutionOpen && <section className="ssis-watermark-solution-bar" aria-label="Open solution quick actions">
      <div className="ssis-watermark-solution-info">
        {accent && <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />}
        <Icon name={solutionIcon(workspace.kind)} />
        <strong>{label}</strong>
        {workspaces.length > 1 && <span className="ssis-pill neutral">{workspaces.length} solutions</span>}
        <span className="ssis-watermark-solution-hint">No tabs open</span>
      </div>
      <div className="ssis-watermark-solution-actions">
        <button type="button" className="ui-button primary" data-empty-focus onClick={() => shell.openOverview(workspace.solutionId)}>
          <Icon name="ssis-solution" />
          <span>Solution Overview</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => shell.openConnections(undefined, workspace.solutionId)}>
          <Icon name="plug" />
          <span>Connection Managers</span>
        </button>
        {loadedCount > 0 && <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openSearchDock({ mode: 'search', solutionId: workspace.solutionId })}>
          <Icon name="search" />
          <span>Find in Solution</span>
        </button>}
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => shell.openSemanticDiff(workspace.solutionId ? { solutionId: workspace.solutionId } : undefined)}>
          <Icon name="git-compare" />
          <span>{gitDiffTitle}…</span>
        </button>
      </div>
    </section>}
    <StartPage
      platform={platform}
      recentEntries={shell.recentStartEntries}
      liveConnectionCount={shell.liveConnectionCount}
      openSolutionCount={workspaces.length}
      onOpenSolution={shell.openSolution}
      onNewProject={() => shell.newProject()}
      onImportSsisdb={shell.importSsisdb}
      onOpenStandalone={shell.openStandalone}
      onOpenRecent={shell.openRecent}
      onPinRecent={shell.pinRecent}
      onRemoveRecent={shell.removeRecent}
      onEditAppearance={shell.editSolutionAppearance}
      onToggleFavorite={shell.toggleSolutionFavorite}
      onManageVault={shell.manageVault}
      restoringWorkspaceName={restoringWorkspaceName}
    />
  </div>
}

const ssisFollowerPaneTabSelector = [
  '[data-pane-workspace="ssis"][data-pane-tab="variables"]',
  '[data-pane-workspace="ssis"][data-pane-tab="properties"]',
  '[data-pane-workspace="ssis"][data-pane-tab="columnLineage"]'
].join(', ')

const ssisFollowerPaneBodySelector = [
  '[data-pane-workspace="ssis"][data-pane="variables"]',
  '[data-pane-workspace="ssis"][data-pane="properties"]',
  '[data-pane-workspace="ssis"][data-pane="columnLineage"]',
  ssisFollowerPaneTabSelector,
  '.ssis-variables-dock',
  '.ssis-properties-pane',
  '.ssis-column-lineage-pane',
  '[data-ssis-follower-menu]'
].join(', ')

/**
 * True for elements belonging to SSIS Studio's main-window panes that follow the active package or selection across
 * windows (Variables, Properties, Column Lineage), including Dockview's focusable `.dv-tab` wrapper around their
 * `PaneTab` and overflow menus opened from them.
 */
function isSsisFollowerElement(target: Element | null | undefined): boolean {
  if (!target) return false
  if (target.closest(ssisFollowerPaneBodySelector)) return true
  const dvTab = target.closest('.dv-tab')
  return !!dvTab && !!dvTab.querySelector(ssisFollowerPaneTabSelector)
}

/** Builds the `TabDocumentAdapter` plugging `SsisDocumentService` + `ssisEditorGroups` into shared `WorkbenchEditorArea`. */
export function createSsisTabAdapter(workbench: Workbench): TabDocumentAdapter {
  const { ssisDocuments, ssisEditorGroups, ssisStudio } = workbench
  const toItem = (
    doc: SsisDocument,
    workspaces: readonly SsisWorkspaceSnapshot[],
    fallbackWorkspace: SsisWorkspaceSnapshot
  ): TabDocumentItem => {
    const meta = documentMeta(doc, workspaces, fallbackWorkspace, workbench)
    const overflowKey = `${meta.accentColor ?? ''}|${meta.subtitle ?? ''}|${meta.tooltip}`
    return {
      id: doc.id,
      name: doc.name,
      ...(meta.tabLabel ? { tabLabel: meta.tabLabel } : {}),
      dirty: doc.dirty,
      pinned: doc.pinned,
      icon: meta.icon,
      iconLabel: meta.iconLabel,
      ...(meta.accentColor ? { accentColor: meta.accentColor } : {}),
      ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
      tooltip: meta.tooltip,
      overflowKey,
      canPin: true,
      canRename: false,
      canPopOut: ssisDocuments.canPopOut(doc.id),
      ...(isRunning(doc) ? { busy: true } : {})
    }
  }
  const isRunning = (doc: SsisDocument) => doc.kind === 'package' && !!doc.packageId
    && isExecutionActive(ssisStudio.getSnapshot().executionsByPackage[doc.packageId])
  // A run publishes with every log event; the tabs only care which packages run.
  const runningKey = (executions: SsisStudioSnapshot['executionsByPackage']) =>
    Object.keys(executions).filter(id => isExecutionActive(executions[id])).join('\n')
  let cachedDocs: ReturnType<typeof ssisDocuments.getSnapshot> | undefined
  let cachedWorkspace: SsisWorkspaceSnapshot | undefined
  let cachedWorkspaces: readonly SsisWorkspaceSnapshot[] | undefined
  let cachedRunning = ''
  let cachedSnapshot: TabDocumentSnapshot | undefined
  const store: ExternalStore<TabDocumentSnapshot> = {
    getSnapshot: () => {
      const rawDocs = ssisDocuments.getSnapshot()
      const studioSnap = ssisStudio.getSnapshot()
      const ws = studioSnap.workspace
      const wsList = studioSnap.workspaces
      const running = runningKey(studioSnap.executionsByPackage)
      if (rawDocs === cachedDocs && ws === cachedWorkspace && wsList === cachedWorkspaces && running === cachedRunning && cachedSnapshot) return cachedSnapshot
      cachedRunning = running
      cachedDocs = rawDocs
      cachedWorkspace = ws
      cachedWorkspaces = wsList
      const activeList = activeWorkspacesFromSnapshot(studioSnap)
      cachedSnapshot = {
        documents: rawDocs.documents.map(doc => toItem(doc, activeList, ws)),
        activeId: rawDocs.activeId,
        busy: rawDocs.busy
      }
      return cachedSnapshot
    },
    subscribe: listener => {
      const stopDocs = ssisDocuments.subscribe(listener)
      let lastWs = ssisStudio.getSnapshot().workspace
      let lastWsList = ssisStudio.getSnapshot().workspaces
      let lastRunning = runningKey(ssisStudio.getSnapshot().executionsByPackage)
      const stopStudio = ssisStudio.subscribe(() => {
        const snap = ssisStudio.getSnapshot()
        const running = runningKey(snap.executionsByPackage)
        if (snap.workspace !== lastWs || snap.workspaces !== lastWsList || running !== lastRunning) {
          lastRunning = running
          lastWs = snap.workspace
          lastWsList = snap.workspaces
          listener()
        }
      })
      return () => { stopDocs(); stopStudio() }
    }
  }
  return {
    workspace: 'ssis',
    tablistLabel: 'SSIS documents',
    overflowNoun: 'SSIS',
    editorGroups: ssisEditorGroups,
    store,
    get: id => {
      const doc = ssisDocuments.get(id)
      if (!doc) return undefined
      const snap = ssisStudio.getSnapshot()
      return toItem(doc, activeWorkspacesFromSnapshot(snap), snap.workspace)
    },
    activate: id => { ssisDocuments.activate(id) },
    reorder: ids => { ssisDocuments.reorder(ids) },
    close: (id, source) => { void workbench.commands.execute('file.close', { tabId: id, state: { activeWorkspace: 'ssis' } }, source) },
    setPinned: (id, pinned) => ssisDocuments.setPinned(id, pinned),
    focusDocument: id => {
      const selector = `[data-ssis-doc-panel="${CSS.escape(id)}"]`
      const candidates = windows.all().length > 0 ? windows.all() : (typeof window !== 'undefined' ? [window] : [])
      for (const view of candidates) {
        const doc = view === windows.main ? document : view.document
        const panel = doc?.querySelector<HTMLElement>(selector)
        if (!panel) continue
        if (windows.active() !== view) view.focus()
        if (ssisDocuments.scripts.focusEditorIn(panel)) return
        if (!focusContent(panel)) panel.focus()
        return
      }
    },
    canPopOut: id => ssisDocuments.canPopOut(id),
    // The designer mounts again in the other window, and an editor open from it does not come along.
    confirmMoveToWindow: (ids, gone) => {
      const packageIds = ids.flatMap(id => {
        const doc = ssisDocuments.get(id)
        return doc?.kind === 'package' && doc.packageId ? [doc.packageId] : []
      }).filter(id => ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, id).length > 0)
      if (packageIds.length === 0) return undefined
      return (async () => {
        for (const id of packageIds) {
          if (gone) {
            for (const doc of ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, id)) await ssisStudio.dirtyCloseGuard.saveDocument(doc.id)
          } else if (!await ssisStudio.confirmPackageEditorsDirty(id)) return false
        }
        return true
      })()
    },
    keepsActiveDocument: (target, event) => {
      const page = target.ownerDocument
      // While the HTML menubar or a dropdown in this document owns focus, the true pre-menu focus is `menus.restoreElement()`.
      const activeFocus = () => (
        workbench.menus?.ownsKeyboard?.()
        && (!workbench.menus.surfaceDocument || workbench.menus.surfaceDocument() === page)
      )
        ? workbench.menus.restoreElement?.()
        : (isElement(page?.activeElement) ? page.activeElement : target)
      if (!event) return isSsisFollowerElement(activeFocus())
      if (isSsisFollowerElement(target)) return true
      if (event.type === 'keydown' && workbench.platform !== 'darwin') {
        const chord = chordFromEvent(event as KeyboardEvent, workbench.platform)
        if (chord === 'alt+w' || chord === 'f10') return true
      }
      // On Windows/Linux, opening the Window menu (to reveal Variables/Properties/Column Lineage) or using menubar
      // actions while focus belongs to a follower pane keeps the popped-out package; MenuService.onMenubarOpen and
      // onMenubarCommand synchronize main's document right before resolving or running non-passive commands.
      if (target.closest('[role="menubar"]')) {
        if (event.type === 'keydown') {
          const keyEvent = event as KeyboardEvent
          if (keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.key === 'Tab') return isSsisFollowerElement(activeFocus())
          if (workbench.menus?.ownsKeyboard?.()) return true
        }
        if (target.closest('#menubar-window')) return true
        if (isSsisFollowerElement(activeFocus())) return true
      }
      if (target.closest('.menu-layer [role="menu"]')) {
        if (workbench.menus?.controller?.view?.source === 'menubar') {
          if (event.type === 'keydown') {
            const keyEvent = event as KeyboardEvent
            if (keyEvent.ctrlKey || keyEvent.metaKey) return isSsisFollowerElement(activeFocus())
          }
          return true
        }
        if (isSsisFollowerElement(workbench.menus?.menuFor?.getSnapshot?.())) return true
      }
      return false
    },
    contextMenuTarget: (id, popout) => ssisDocuments.get(id)
      ? { kind: 'documentTab', tabId: id, workspace: 'ssis', ...(popout ? { popout: true } : {}) }
      : null,
    popoutWindowTitle: activeDoc => activeDoc ? `${activeDoc.dirty ? '* ' : ''}${activeDoc.name} — Varia SSIS Studio` : 'SSIS Studio — Varia SQL Manager',
    popoutRootAttributes: windowId => ({ 'data-ssis-popout': windowId, 'data-workspace': 'ssis-popout' }),
    renderPanel: (id, { api }) => <SsisDocumentPanelView id={id} api={api} />,
    renderWatermark: ({ group, windowId, restored }) => <SsisWatermark group={group} windowId={windowId} restored={restored} />,
    groupCapWarning: scope => scope === 'window'
      ? `SSIS Studio shows at most ${editorGroupLimits.groups} editor groups per window.`
      : `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`,
    popoutErrorWarning: docName => `Could not open a new window for ${docName}. The document stays in its current window.`
  }
}
