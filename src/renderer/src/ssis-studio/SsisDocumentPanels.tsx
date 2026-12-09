import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { IDockviewPanelProps, IWatermarkPanelProps } from 'dockview-react'
import { editorGroupLimits } from '../../../shared/editor-groups'
import type { IconId } from '../../../shared/icons'
import type { SsisScriptNode, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { windows } from '../core/windows'
import type { Workbench } from '../core/workbench'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import type { ExternalStore, TabDocumentAdapter, TabDocumentItem, TabDocumentSnapshot } from '../editor-groups/tab-document-host'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'
import ConnectionManagersTab from './ConnectionManagersTab'
import EnvMatrixTab from './EnvMatrixTab'
import PackageDesignerTab from './canvas/PackageDesignerTab'
import ProjectParamsTab from './ProjectParamsTab'
import ScriptEditorTab from './ScriptEditorTab'
import SemanticDiffView from './SemanticDiffView'
import SolutionOverviewTab from './SolutionOverviewTab'
import type { SsisDocument } from './SsisDocumentService'
import StartPage, { type SsisStartRecentEntry } from './StartPage'

export interface SsisShellActions {
  readonly active: boolean
  readonly recentStartEntries: readonly SsisStartRecentEntry[]
  readonly liveConnectionCount: number
  readonly statusNotice: string
  readonly dismissNotice: () => void
  readonly openSolution: () => void
  readonly newProject: () => void
  readonly importSsisdb: () => void
  readonly openStandalone: () => void
  readonly openRecent: (id: string) => void
  readonly pinRecent: (id: string, pinned: boolean) => void
  readonly removeRecent: (id: string) => void
  readonly closeSolution: () => void
  readonly loadProject: (projectId: string) => void
  readonly unloadProject: (projectId: string) => void
  readonly openUnlockModal: (projectId: string) => void
  readonly setStartupProject: (projectId: string) => void
  readonly trustWorkspace: (projectId?: string) => void
  readonly manageVault: () => void
  readonly openOverview: () => void
  readonly openConnections: (projectId?: string) => void
  readonly openProjectParams: (projectId: string) => void
  readonly openEnvMatrix: (projectId: string) => void
  readonly openPackageVariables: (projectId: string | undefined, packageId: string, packageName: string) => void
  readonly openPackage: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly openScript: (projectId: string, script: SsisScriptNode) => void
  readonly openDeployModal: (projectId?: string) => void
  readonly openSemanticDiff: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string }) => void
}

export const SsisShellActionsContext = createContext<SsisShellActions | null>(null)

function documentMeta(
  doc: SsisDocument,
  workspace: SsisWorkspaceSnapshot,
  workbench: Workbench
): { readonly icon: IconId; readonly iconLabel: string; readonly subtitle?: string; readonly tooltip: string } {
  const project = doc.projectId ? workspace.projects.find(p => p.id === doc.projectId) : undefined
  switch (doc.kind) {
    case 'package': {
      const sub = project?.name ?? (workspace.kind === 'standalone' ? 'Standalone' : undefined)
      return { icon: 'ssis-controlflow', iconLabel: 'SSIS Package', ...(sub ? { subtitle: sub } : {}), tooltip: sub ? `${sub} / ${doc.name}` : doc.name }
    }
    case 'script': {
      const rec = doc.scriptKey ? workbench.ssisDocuments.scripts.get(doc.scriptKey) : undefined
      const sub = rec?.session.packageName || project?.name
      const sourcePath = rec?.session.sourcePath
      return { icon: 'file-code', iconLabel: 'C# Script', ...(sub ? { subtitle: sub } : {}), tooltip: sourcePath ? `${doc.name} (${sourcePath})` : doc.name }
    }
    case 'projectParams':
      return { icon: 'ssis-parameters', iconLabel: 'Project Parameters', subtitle: project?.name ?? 'Project.params', tooltip: doc.name }
    case 'envMatrix':
      return { icon: 'ssis-environment', iconLabel: 'SSISDB Environment Matrix', subtitle: project?.name ?? 'SSISDB Environments', tooltip: doc.name }
    case 'connections':
      return { icon: 'plug', iconLabel: 'Connection Managers', subtitle: project?.name ?? (workspace.kind === 'standalone' ? 'Standalone' : 'Connections'), tooltip: doc.name }
    case 'overview': {
      const icon: IconId = workspace.kind === 'standalone' ? 'file-code' : workspace.kind === 'project' ? 'ssis-package' : 'ssis-solution'
      return { icon, iconLabel: 'Solution Overview', subtitle: workspace.name || 'SSIS Studio', tooltip: workspace.name ? `${workspace.name} — Solution Overview` : 'Solution Overview' }
    }
    case 'semanticDiff':
      return { icon: 'git-compare', iconLabel: 'Semantic Git Diff', subtitle: project?.name ?? 'Offline Diff', tooltip: doc.name }
  }
}

function SsisProjectParamsPanel({ doc }: { readonly doc: SsisDocument }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const projectId = doc.projectId ?? ''
  const projectName = useServiceSelector(ssisStudio, s => s.workspace.projects.find(p => p.id === projectId)?.name ?? doc.name.replace(/^Project\.params — /, ''))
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
      if (cell.displayValue !== null && cell.displayValue !== undefined) {
        overrides[row.parameterName] = row.sensitive ? '[SSISDB Sensitive]' : cell.displayValue
      }
    }
    return { envName: col.displayLabel, overrides, statuses }
  }, [liveMatrix, livePreviewFromPin, previewColumnId])

  return <ProjectParamsTab
    projectId={projectId}
    projectName={projectName}
    sessionStore={ssisDocuments.projectParams}
    loadParams={loadParams}
    saveParams={saveParams}
    setSecret={setSecret}
    onConfirmDirtyReload={confirmDirtyReload}
    ssisdbEnvName={livePreview?.envName}
    ssisdbOverrides={livePreview?.overrides}
    ssisdbOverrideStatuses={livePreview?.statuses}
    onOpenEnvMatrix={handleOpenEnvMatrix}
  />
}

function SsisEnvMatrixPanel({ doc }: { readonly doc: SsisDocument }) {
  const shell = useContext(SsisShellActionsContext)!
  const { connections, documents, longRuns, ssisStudio, ssisDocuments, workspace: workbenchWorkspace } = useWorkbench()
  const liveConnections = useServiceSnapshot(connections)
  const projectId = doc.projectId ?? ''
  const projectName = useServiceSelector(ssisStudio, s => s.workspace.projects.find(p => p.id === projectId)?.name ?? doc.name.replace(/^Env Matrix — /, ''))
  const projectTrusted = useServiceSelector(ssisStudio, s => s.workspace.projects.find(p => p.id === projectId)?.trusted ?? s.workspace.trusted)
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
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const connectionsLoading = useServiceSelector(ssisStudio, s => s.connectionsLoading)
  const testResults = useServiceSelector(ssisStudio, s => s.testResults)
  const testingConnectionIds = useServiceSelector(ssisStudio, s => s.testingConnectionIds)
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const extensionsTargetKey = useServiceSelector(ssisStudio, s => s.extensionsTargetKey)
  const error = useServiceSelector(ssisStudio, s => s.error)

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
    error={error}
    onDismissError={() => ssisStudio.clearError()}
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
  const { ssisDocuments } = useWorkbench()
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
    onClose={() => { void ssisDocuments.close(doc.id) }}
  />
}

function SsisSemanticDiffPanel({ doc, api }: { readonly doc: SsisDocument; readonly api: IDockviewPanelProps['api'] }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio, ssisDocuments, ssisEditorGroups } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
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
    visible={panelVisible && (shell.active || inPopout)}
    initialTarget={doc.initialDiffTarget}
    onGetContext={input => ssisStudio.getDiffContext(input)}
    onListBranchFiles={input => ssisStudio.listBranchDiffFiles(input)}
    onLoadPr={input => ssisStudio.loadPrDiff(input)}
    onPickLocalFile={() => ssisStudio.pickDiffLocalFile()}
    onCompare={input => ssisStudio.computeSemanticDiff(input)}
    onTrustWorkspace={shell.trustWorkspace}
    onUnlockProject={shell.openUnlockModal}
    onClose={() => { void ssisDocuments.close(doc.id) }}
  />
}

function SsisDocumentPanelView({ id, api }: { readonly id: string; readonly api: IDockviewPanelProps['api'] }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisDocuments } = useWorkbench()
  const doc = useServiceSelector(ssisDocuments, s => s.documents.find(item => item.id === id))
  if (!doc) return null
  return <div className="document-view ssis-doc-panel" data-ssis-doc-panel={doc.id} tabIndex={-1}>
    {doc.kind === 'package' && doc.packageId && <PackageDesignerTab
      packageId={doc.packageId}
      packageName={doc.name}
      projectId={doc.projectId}
      initialSubTab={doc.initialSubTab}
      navigationRequest={doc.navigationRequest}
      sessionStore={ssisDocuments.packages}
    />}
    {doc.kind === 'script' && <SsisScriptPanel doc={doc} />}
    {doc.kind === 'projectParams' && <SsisProjectParamsPanel doc={doc} />}
    {doc.kind === 'envMatrix' && <SsisEnvMatrixPanel doc={doc} />}
    {doc.kind === 'connections' && <SsisConnectionManagersPanel doc={doc} />}
    {doc.kind === 'overview' && <SolutionOverviewTab
      statusNotice={shell.statusNotice}
      onDismissNotice={shell.dismissNotice}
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
    />}
    {doc.kind === 'semanticDiff' && <SsisSemanticDiffPanel doc={doc} api={api} />}
  </div>
}

function SsisWatermark({ group, windowId, restored }: { readonly group?: IWatermarkPanelProps['group']; readonly windowId?: string; readonly restored: boolean }) {
  const shell = useContext(SsisShellActionsContext)!
  const { platform, ssisStudio } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const restoringWorkspaceName = useServiceSelector(ssisStudio, s => s.restoringWorkspaceName)
  if (!restored) return null
  const solutionOpen = workspace.kind !== 'none'
  const loadedCount = workspace.projects.filter(p => p.state === 'loaded').length
  return <div className="editor-empty ssis-editor-empty">
    {!windowId && !group && <div className="editor-group-actions"><PaneMenuButton pane="editor" workspace="ssis" /></div>}
    {solutionOpen && <section className="ssis-watermark-solution-bar" aria-label="Open solution quick actions">
      <div className="ssis-watermark-solution-info">
        <Icon name={workspace.kind === 'standalone' ? 'file-code' : workspace.kind === 'project' ? 'ssis-package' : 'ssis-solution'} />
        <strong>{workspace.name}</strong>
        <span className="ssis-watermark-solution-hint">No tabs open</span>
      </div>
      <div className="ssis-watermark-solution-actions">
        <button type="button" className="ui-button primary" onClick={shell.openOverview}>
          <Icon name="ssis-solution" />
          <span>Solution Overview</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => shell.openConnections()}>
          <Icon name="plug" />
          <span>Connection Managers</span>
        </button>
        {loadedCount > 0 && <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openSearchDock({ mode: 'search' })}>
          <Icon name="search" />
          <span>Find in Solution</span>
        </button>}
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => shell.openSemanticDiff()}>
          <Icon name="git-compare" />
          <span>Git Diff…</span>
        </button>
      </div>
    </section>}
    <StartPage
      platform={platform}
      recentEntries={shell.recentStartEntries}
      liveConnectionCount={shell.liveConnectionCount}
      onOpenSolution={shell.openSolution}
      onNewProject={shell.newProject}
      onImportSsisdb={shell.importSsisdb}
      onOpenStandalone={shell.openStandalone}
      onOpenRecent={shell.openRecent}
      onPinRecent={shell.pinRecent}
      onRemoveRecent={shell.removeRecent}
      onManageVault={shell.manageVault}
      statusNotice={shell.statusNotice}
      onDismissNotice={shell.dismissNotice}
      restoringWorkspaceName={restoringWorkspaceName}
    />
  </div>
}

/** Builds the `TabDocumentAdapter` plugging `SsisDocumentService` + `ssisEditorGroups` into shared `WorkbenchEditorArea`. */
export function createSsisTabAdapter(workbench: Workbench): TabDocumentAdapter {
  const { ssisDocuments, ssisEditorGroups, ssisStudio } = workbench
  const toItem = (doc: SsisDocument, workspace: SsisWorkspaceSnapshot): TabDocumentItem => {
    const meta = documentMeta(doc, workspace, workbench)
    return {
      id: doc.id,
      name: doc.name,
      dirty: doc.dirty,
      pinned: doc.pinned,
      icon: meta.icon,
      iconLabel: meta.iconLabel,
      ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
      tooltip: meta.tooltip,
      canPin: true,
      canRename: false,
      canPopOut: ssisDocuments.canPopOut(doc.id)
    }
  }
  let cachedDocs: ReturnType<typeof ssisDocuments.getSnapshot> | undefined
  let cachedWorkspace: SsisWorkspaceSnapshot | undefined
  let cachedSnapshot: TabDocumentSnapshot | undefined
  const store: ExternalStore<TabDocumentSnapshot> = {
    getSnapshot: () => {
      const rawDocs = ssisDocuments.getSnapshot()
      const ws = ssisStudio.getSnapshot().workspace
      if (rawDocs === cachedDocs && ws === cachedWorkspace && cachedSnapshot) return cachedSnapshot
      cachedDocs = rawDocs
      cachedWorkspace = ws
      cachedSnapshot = {
        documents: rawDocs.documents.map(doc => toItem(doc, ws)),
        activeId: rawDocs.activeId,
        busy: rawDocs.busy
      }
      return cachedSnapshot
    },
    subscribe: listener => {
      const stopDocs = ssisDocuments.subscribe(listener)
      let lastWs = ssisStudio.getSnapshot().workspace
      const stopStudio = ssisStudio.subscribe(() => {
        const nextWs = ssisStudio.getSnapshot().workspace
        if (nextWs !== lastWs) {
          lastWs = nextWs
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
      return doc ? toItem(doc, ssisStudio.getSnapshot().workspace) : undefined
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
        const target = panel.querySelector<HTMLElement>('[data-ssis-canvas], button:not(:disabled), input:not(:disabled), [tabindex="0"]') ?? panel
        target.focus()
        return
      }
    },
    canPopOut: id => ssisDocuments.canPopOut(id),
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
