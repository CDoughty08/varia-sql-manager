import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { DockviewReact, themeDark, themeLight, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from 'dockview-react'
import type { SsisRecentView, SsisScriptNode, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { registerExpressionEditorHook, type SsisExpressionEditorRequest, type SsisExpressionEditorResult } from '../../../shared/ssis-studio/expression-hook'
import { defaultSsisLayout, emptySsisLayoutState, mergeHiddenSsisPopoutLayout, parseSsisLayout, ssisDockReference, ssisHidesHeader, ssisPaneIds, ssisPaneTitles, withoutSsisHeaderState, type SsisLayoutState, type SsisPaneId, type SsisPopoutPaneId, type SsisWorkspaceLayout } from '../../../shared/ssis-studio/layouts'
import type { ThemeType } from '../../../shared/theme/types'
import type { SsisShellHost } from '../contributions/shell'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import DockShell, { type PanelPlacementDefaults, type ReturnLocation, type WorkspaceShellHandle } from '../dock/DockShell'
import EmptyState from '../kit/EmptyState'
import PaneMenuButton from '../PaneMenuButton'
import { countLiveSqlConnections } from '../services/connection-availability'
import Icon from '../Icon'
import ConnectionManagerEditor from './ConnectionManagerEditor'
import ConnectionManagersTab from './ConnectionManagersTab'
import ConnectionManagersTray from './ConnectionManagersTray'
import ExpressionEditorModal from './ExpressionEditorModal'
import NewProjectModal from './NewProjectModal'
import PackageNameModal from './PackageNameModal'
import ProjectParamsTab from './ProjectParamsTab'
import EnvMatrixTab from './EnvMatrixTab'
import PackageDesignerTab from './canvas/PackageDesignerTab'
import ScriptEditorTab from './ScriptEditorTab'
import { scriptSessionKey } from './scripts/ScriptSessionStore'
import './canvas/DataFlowView'
import SolutionExplorer from './SolutionExplorer'
import StartPage, { type SsisStartRecentEntry } from './StartPage'
import TrustBanner from './TrustBanner'
import UnlockModal from './UnlockModal'
import VariablesDock from './VariablesDock'
import SsisSearchDock from './SsisSearchDock'
import { getSsisCanvasController } from './canvas/canvas-registry'
import type { PackageSubTab, SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import VaultModal from './VaultModal'
import RemoteHostsModal from './RemoteHostsModal'
import PluginManagerModal from './PluginManagerModal'
import RemoteExtensionEditorModal from './RemoteExtensionEditorModal'
import RemoteWinFormsModal from './RemoteWinFormsModal'
import WinFormsOverlay from './WinFormsOverlay'
import DeployModal from './DeployModal'
import ImportSsisdbModal from './ImportSsisdbModal'
import SemanticDiffView from './SemanticDiffView'
import BlueprintUpdateModal from './BlueprintUpdateModal'
import { sortSsisByName } from './sort'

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

interface SsisShellState {
  readonly active: boolean
  readonly platform: ReturnType<typeof useWorkbench>['platform']
  readonly workspace: SsisWorkspaceSnapshot
  readonly recent: readonly SsisRecentView[]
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
  readonly openProjectParams: (projectId: string) => void
  readonly openEnvMatrix: (projectId: string) => void
  readonly openPackageVariables: (projectId: string | undefined, packageId: string, packageName: string) => void
  readonly openPackage: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly openScript: (projectId: string, script: SsisScriptNode) => void
  readonly closeScript: () => void
  readonly openDeployModal: (projectId?: string) => void
  readonly openSemanticDiff: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string }) => void
  readonly closeSemanticDiff: () => void
}

const SsisShellContext = createContext<SsisShellState | null>(null)

const dockThemes = {
  dark: { ...themeDark, name: 'varia-dark', className: 'dockview-theme-dark varia-dock' },
  light: { ...themeLight, name: 'varia-light', className: 'dockview-theme-light varia-dock' }
} satisfies Record<ThemeType, typeof themeDark>

function formatTargetVersion(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

function SsisExplorerPane() {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const vault = useServiceSelector(ssisStudio, s => s.vault)
  const filter = useServiceSelector(ssisStudio, s => s.filter)
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const restoringWorkspaceName = useServiceSelector(ssisStudio, s => s.restoringWorkspaceName)
  const error = useServiceSelector(ssisStudio, s => s.error)
  const handleFilterChange = useCallback((value: string) => ssisStudio.setFilter(value), [ssisStudio])
  const handleSelectNode = useCallback((key: string) => ssisStudio.selectNode(key), [ssisStudio])
  const handleDismissError = useCallback(() => ssisStudio.clearError(), [ssisStudio])
  const handleCheckBlueprintUpdates = useCallback((f?: Parameters<typeof ssisStudio.openBlueprintUpdateModal>[0]) => ssisStudio.openBlueprintUpdateModal(f), [ssisStudio])
  return <SolutionExplorer
    platform={shell.platform}
    workspace={workspace}
    recent={shell.recent}
    vault={vault}
    filter={filter}
    selectedNodeKey={selectedNodeKey}
    busy={busy}
    restoringWorkspaceName={restoringWorkspaceName}
    error={error}
    onFilterChange={handleFilterChange}
    onSelectNode={handleSelectNode}
    onOpenSolution={shell.openSolution}
    onNewProject={shell.newProject}
    onImportSsisdb={shell.importSsisdb}
    onOpenRecent={shell.openRecent}
    onCloseSolution={shell.closeSolution}
    onLoadProject={shell.loadProject}
    onUnloadProject={shell.unloadProject}
    onUnlockProject={shell.openUnlockModal}
    onTrustWorkspace={shell.trustWorkspace}
    onManageVault={shell.manageVault}
    onDismissError={handleDismissError}
    onOpenPackage={shell.openPackage}
    onOpenScript={shell.openScript}
    onDeploy={shell.openDeployModal}
    onCompareGitDiff={shell.openSemanticDiff}
    onCheckBlueprintUpdates={handleCheckBlueprintUpdates}
  />
}

function SsisWorkspaceOverview() {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const state = { workspace, busy }
  const lockedCount = workspace.projects.filter(p => p.state === 'locked').length
  const loadedCount = workspace.projects.filter(p => p.state === 'loaded').length
  const vaultedCount = workspace.projects.filter(p => p.vaultUnlocked).length

  return <main className="ssis-start-page ssis-workspace-overview" aria-label="SSIS Solution Overview">
    <div className="ssis-start-inner">
      <header className="ssis-overview-header">
        <div className="ssis-start-hero">
          <div className="ssis-start-hero-icon" aria-hidden="true">
            <Icon name={workspace.kind === 'standalone' ? 'file-code' : workspace.kind === 'project' ? 'ssis-package' : 'ssis-solution'} />
          </div>
          <div className="ssis-start-hero-copy">
            <div className="ssis-overview-title-row">
              <h1>{workspace.name}</h1>
              <span className={`ssis-pill ${workspace.trusted ? 'ok' : 'warn'}`}>
                <Icon name={workspace.trusted ? 'workspace-trusted' : 'warning'} />
                <span>{workspace.trusted ? 'Trusted Workspace' : 'Restricted Mode'}</span>
              </span>
              {workspace.format && <span className="ssis-pill neutral">.{workspace.format}</span>}
            </div>
            <p className="ssis-overview-location">{workspace.displayLocation}</p>
          </div>
        </div>
        <div className="ssis-overview-actions">
          {workspace.kind === 'solution' && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => ssisStudio.openNewProjectModal('addToSolution')}>
            <Icon name="add" />
            <span>Add Project…</span>
          </button>}
          {loadedCount > 0 && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => ssisStudio.openSearchDock({ mode: 'search' })}>
            <Icon name="search" />
            <span>Find in Solution</span>
          </button>}
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.openSemanticDiff()}>
            <Icon name="git-compare" />
            <span>Git Diff…</span>
          </button>
          {loadedCount > 0 && <button type="button" className="ui-button primary" disabled={state.busy} onClick={() => shell.openDeployModal()}>
            <Icon name="ssis-deploy" />
            <span>Build &amp; Deploy…</span>
          </button>}
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={shell.manageVault}>
            <Icon name="key" />
            <span>Saved Passwords</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openRemoteHostsModal()}>
            <Icon name="remote" />
            <span>Remote Execution Hosts…</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openPluginsModal()}>
            <Icon name="package" />
            <span>Plugins…</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={shell.closeSolution}>
            <Icon name="close" />
            <span>Close Solution</span>
          </button>
        </div>
      </header>

      {!workspace.trusted && <TrustBanner
        folderLabel={workspace.name}
        busy={state.busy}
        onTrust={() => shell.trustWorkspace()}
      />}

      {shell.statusNotice && <div className="ssis-start-notice" role="status">
        <Icon name="info" />
        <span>{shell.statusNotice}</span>
        <button type="button" className="ui-button icon-button ssis-notice-dismiss" aria-label="Dismiss notice" onClick={shell.dismissNotice}>
          <Icon name="close" />
        </button>
      </div>}

      <section className="ssis-overview-metrics" aria-label="Solution summary">
        <div className="ssis-metric-card">
          <span className="ssis-metric-label">Projects</span>
          <strong className="ssis-metric-value">{workspace.projects.length}</strong>
          <span className="ssis-metric-sub">{loadedCount} loaded · {lockedCount} locked</span>
        </div>
        <div className="ssis-metric-card">
          <span className="ssis-metric-label">Vault Auto-Unlock</span>
          <strong className="ssis-metric-value">{vaultedCount}</strong>
          <span className="ssis-metric-sub">{workspace.vaultAvailable ? 'OS credential store active' : 'Session memory only'}</span>
        </div>
        <div className="ssis-metric-card">
          <span className="ssis-metric-label">Workspace Trust</span>
          <strong className="ssis-metric-value">{workspace.trusted ? 'Trusted' : 'Restricted'}</strong>
          <span className="ssis-metric-sub">{workspace.trusted ? 'Build, scripts & runs allowed' : 'Metadata-only inspection'}</span>
        </div>
        <div className="ssis-metric-card">
          <span className="ssis-metric-label">Runtime Host</span>
          <strong className="ssis-metric-value">{shell.platform === 'win32' ? workspace.hostState.status : 'Core'}</strong>
          <span className="ssis-metric-sub">{shell.platform === 'win32' ? 'Varia.SsisHost (net48 x64)' : 'Varia.Ssis.Core (net11)'}</span>
        </div>
      </section>

      {workspace.kind === 'standalone' && workspace.standalonePackage ? <section className="ssis-start-section" aria-label="Standalone package">
        <div className="ssis-section-header">
          <h2>Standalone Package</h2>
        </div>
        <div className="ssis-project-cards">
          <article className="ssis-project-card">
            <div className="ssis-project-card-top">
              <Icon name="ssis-package" />
              <strong>{workspace.standalonePackage.name}</strong>
              <span className="ssis-pill info">{workspace.standalonePackage.protectionLevel}</span>
            </div>
            <p className="ssis-project-card-meta">
              {workspace.standalonePackage.executableCount} control flow executables · {workspace.standalonePackage.hasLayoutSidecar ? 'Has .varia.json sidecar' : 'Canonical XML layout'}
            </p>
            <div className="ssis-project-card-actions">
              <button type="button" className="ui-button primary" onClick={() => shell.openPackage({ id: workspace.standalonePackage!.id, name: workspace.standalonePackage!.name })}>
                <Icon name="ssis-controlflow" />
                <span>Open Control Flow Designer</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => shell.openPackageVariables(undefined, workspace.standalonePackage!.id, workspace.standalonePackage!.name)}>
                <Icon name="ssis-expression" />
                <span>Variables</span>
              </button>
            </div>
          </article>
        </div>
      </section> : <section className="ssis-start-section" aria-label="Projects in solution">
        <div className="ssis-section-header">
          <h2>Solution Projects</h2>
        </div>
        <div className="ssis-project-cards">
          {sortSsisByName(workspace.projects).map(project => <article key={project.id} className={`ssis-project-card state-${project.state}`}>
            <div className="ssis-project-card-top">
              <span className={`ssis-tree-ico state-${project.state}`} aria-hidden="true">
                <Icon name={project.state === 'locked' ? 'lock' : project.state === 'unloaded' ? 'circle-slash' : project.state === 'error' ? 'warning' : 'ssis-package'} />
              </span>
              <strong>{project.name}</strong>
              {project.startup && <span className="ssis-pill accent">Startup</span>}
              {project.vaultUnlocked && project.state === 'loaded' && <span className="ssis-pill ok"><Icon name="key" />Vault</span>}
              {project.state === 'locked' && <span className="ssis-pill warn"><Icon name="lock" />Locked</span>}
              {project.state === 'unloaded' && <span className="ssis-pill neutral">Unloaded</span>}
              {project.state === 'loaded' && !project.vaultUnlocked && <span className="ssis-pill info">Loaded</span>}
              <span className="ssis-pill neutral">{formatTargetVersion(project.targetServerVersion)}</span>
            </div>
            <p className="ssis-project-card-meta">
              {project.deploymentModel} model · {project.protectionLevel}
              {project.state === 'loaded'
                ? ` · ${project.packages.length} ${project.packages.length === 1 ? 'package' : 'packages'} · ${project.connectionManagers.length} ${project.connectionManagers.length === 1 ? 'connection' : 'connections'} · ${project.projectParamCount} ${project.projectParamCount === 1 ? 'param' : 'params'}`
                : ''}
            </p>
            {project.error && <p className="ssis-project-card-error">{project.error}</p>}
            <div className="ssis-project-card-actions">
              {project.state === 'locked' && <button type="button" className="ui-button primary" disabled={state.busy} onClick={() => shell.openUnlockModal(project.id)}>
                <Icon name="unlock" />
                <span>Unlock Project…</span>
              </button>}
              {project.state === 'unloaded' && <button type="button" className="ui-button primary" disabled={state.busy} onClick={() => shell.loadProject(project.id)}>
                <Icon name="refresh" />
                <span>Load Project</span>
              </button>}
              {(project.state === 'loaded' || project.state === 'locked') && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.unloadProject(project.id)}>
                <Icon name="circle-slash" />
                <span>Unload</span>
              </button>}
              {project.state === 'loaded' && project.packages.length > 0 && <button type="button" className="ui-button primary" disabled={state.busy} onClick={() => {
                const sortedPkgs = sortSsisByName(project.packages)
                const entry = sortedPkgs.find(p => p.entryPoint) ?? sortedPkgs[0]!
                shell.openPackage({ id: entry.id, name: entry.name, projectId: project.id })
              }}>
                <Icon name="ssis-controlflow" />
                <span>Open {(project.packages.find(p => p.entryPoint) ?? project.packages[0]!).name}</span>
              </button>}
              {project.state === 'loaded' && project.hasProjectParams && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.openProjectParams(project.id)}>
                <Icon name="ssis-parameters" />
                <span>Project.params</span>
              </button>}
              {project.state === 'loaded' && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.openEnvMatrix(project.id)}>
                <Icon name="ssis-environment" />
                <span>Env Matrix</span>
              </button>}
              {project.state === 'loaded' && project.packages.length > 0 && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => {
                const entry = project.packages.find(p => p.entryPoint) ?? project.packages[0]!
                shell.openPackageVariables(project.id, entry.id, entry.name)
              }}>
                <Icon name="ssis-expression" />
                <span>Variables</span>
              </button>}
              {project.state === 'loaded' && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.openDeployModal(project.id)}>
                <Icon name="ssis-deploy" />
                <span>Build &amp; Deploy…</span>
              </button>}
              {project.state === 'loaded' && !project.startup && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.setStartupProject(project.id)}>
                <Icon name="star-full" />
                <span>Set as Startup</span>
              </button>}
              {project.isExternal && !project.trusted && <button type="button" className="ui-button" data-control-variant="secondary" disabled={state.busy} onClick={() => shell.trustWorkspace(project.id)}>
                <Icon name="workspace-trusted" />
                <span>Trust External Folder</span>
              </button>}
            </div>
          </article>)}
        </div>
      </section>}
    </div>
  </main>
}

function SsisCenterSurface() {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const activeTab = useServiceSelector(ssisStudio, s => s.activeTab)
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const connectionsLoading = useServiceSelector(ssisStudio, s => s.connectionsLoading)
  const testResults = useServiceSelector(ssisStudio, s => s.testResults)
  const testingConnectionIds = useServiceSelector(ssisStudio, s => s.testingConnectionIds)
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const extensionsTargetKey = useServiceSelector(ssisStudio, s => s.extensionsTargetKey)
  const error = useServiceSelector(ssisStudio, s => s.error)
  const state = {
    workspace,
    activeTab,
    selectedNodeKey,
    connectionsByProject,
    connectionsLoading,
    testResults,
    testingConnectionIds,
    extensions,
    extensionsTargetKey,
    error
  }
  const activeProjId = ssisStudio.activeProjectId()
  const activeProject = workspace.projects.find(p => p.id === activeProjId)
    ?? workspace.projects.find(p => p.state === 'loaded')
    ?? workspace.projects[0]
  const isStandalone = workspace.kind === 'standalone'
  const showActiveProjectLabel = !isStandalone && workspace.projects.length > 1 ? activeProject?.name : undefined
  const connectionProjectId = isStandalone
    ? (workspace.standalonePackage?.id ?? workspace.solutionId ?? '')
    : (activeProject?.id ?? '')
  const connections = connectionProjectId ? (state.connectionsByProject[connectionProjectId] ?? []) : []
  const testingSet = useMemo(() => new Set(state.testingConnectionIds), [state.testingConnectionIds])
  const projectTrusted = isStandalone ? workspace.trusted : (activeProject?.trusted ?? workspace.trusted)
  const expectedExtKey = activeProject?.targetServerVersion
    ? `version:${activeProject.targetServerVersion}`
    : activeProject?.id
      ? `project:${activeProject.id}`
      : 'default'
  const autoScannedExtRef = useRef<string | null>(null)
  useEffect(() => {
    if (state.activeTab !== 'connections') return
    if (shell.platform !== 'win32' || !workspace.hostState.supported || !projectTrusted) return
    if (autoScannedExtRef.current === expectedExtKey) return
    if (state.extensions !== null && state.extensionsTargetKey === expectedExtKey) {
      autoScannedExtRef.current = expectedExtKey
      return
    }
    autoScannedExtRef.current = expectedExtKey
    void ssisStudio.listExtensions(activeProject?.id ? { projectId: activeProject.id } : undefined).catch(() => {})
  }, [
    state.activeTab,
    shell.platform,
    workspace.hostState.supported,
    projectTrusted,
    state.extensions,
    state.extensionsTargetKey,
    expectedExtKey,
    ssisStudio,
    activeProject?.id
  ])

  return <div className="ssis-center-stack">
    <div className="ssis-doc-tabstrip" role="tablist" aria-label="SSIS Studio documents">
      <button
        type="button"
        role="tab"
        aria-selected={state.activeTab === 'overview'}
        className={`ssis-doc-tab${state.activeTab === 'overview' ? ' is-active' : ''}`}
        onClick={() => ssisStudio.setActiveTab('overview')}
      >
        <Icon name={workspace.kind === 'standalone' ? 'file-code' : 'ssis-solution'} />
        <span className="ssis-doc-tab-title">{workspace.name}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={state.activeTab === 'connections'}
        className={`ssis-doc-tab${state.activeTab === 'connections' ? ' is-active' : ''}`}
        onClick={() => ssisStudio.openConnectionsTab()}
      >
        <Icon name="plug" />
        <span className="ssis-doc-tab-title">Connection Managers</span>
        <span className="ssis-pill neutral">{connections.length}</span>
      </button>
    </div>

    <div className="ssis-center-main">
      {state.activeTab === 'connections' ? <ConnectionManagersTab
        project={activeProject}
        isStandalone={isStandalone}
        standalonePackage={workspace.standalonePackage}
        connections={connections}
        extensions={state.extensions}
        testResults={state.testResults}
        testingIds={testingSet}
        trusted={projectTrusted}
        loading={state.connectionsLoading}
        error={state.error}
        onDismissError={() => ssisStudio.clearError()}
        onTrustWorkspace={projectId => shell.trustWorkspace(projectId)}
        onRefresh={() => { void ssisStudio.refreshConnections(connectionProjectId || undefined) }}
        onNewConnection={() => {
          if (connectionProjectId) {
            ssisStudio.openConnectionEditor({
              mode: 'create',
              projectId: connectionProjectId,
              initialScope: isStandalone ? 'package' : 'project'
            })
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
      /> : <SsisWorkspaceOverview />}
    </div>

    <ConnectionManagersTray
      projectName={showActiveProjectLabel}
      connections={connections}
      extensions={state.extensions}
      testResults={state.testResults}
      testingIds={testingSet}
      trusted={projectTrusted}
      loading={state.connectionsLoading}
      onOpenStudioTab={() => ssisStudio.openConnectionsTab()}
      onNewConnection={() => {
        if (connectionProjectId) {
          ssisStudio.openConnectionEditor({
            mode: 'create',
            projectId: connectionProjectId,
            initialScope: isStandalone ? 'package' : 'project'
          })
        }
      }}
      onEditConnection={conn => ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })}
      onTestConnection={conn => {
        void ssisStudio.testConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        }).catch(() => {})
      }}
      onTestAll={() => { void ssisStudio.testAllConnections(connectionProjectId || undefined) }}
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
  </div>
}

function SsisStartPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const restoringWorkspaceName = useServiceSelector(ssisStudio, s => s.restoringWorkspaceName)
  if (shell.workspace.kind !== 'none') return <SsisCenterSurface />
  return <StartPage
    platform={shell.platform}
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
}

function SsisProjectParamsPanel(props: IDockviewPanelProps<{ readonly projectId: string; readonly projectName: string }>) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const projectId = props.params.projectId
  const projectName = props.params.projectName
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
      return {
        envName: livePreviewFromPin.envLabel,
        overrides: livePreviewFromPin.overrides,
        statuses: livePreviewFromPin.statuses
      }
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
    sessionStore={ssisDocuments?.projectParams}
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

function SsisProjectParamsTab({ api, params }: IDockviewPanelHeaderProps<{ readonly projectId: string; readonly projectName: string }>) {
  const { ssisStudio } = useWorkbench()
  const docId = `ssis-params:${params.projectId}`
  const dirty = useServiceSelector(ssisStudio, s => s.dirtyDocuments.some(doc => doc.id === docId))
  const title = api.title ?? `Project.params — ${params.projectName}`
  return <div className="ssis-pkg-tab">
    <span className="ssis-pkg-tab-title">{title}</span>
    {dirty && <span className="ssis-tab-dirty-dot" title="Unsaved Project.params changes" aria-label="Unsaved changes" />}
    <button
      type="button"
      className="ssis-pkg-tab-close"
      aria-label={`Close ${title}`}
      title={`Close ${title}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation()
        void ssisStudio.confirmDirtyDocument(docId).then(ok => {
          if (ok) api.close()
        })
      }}
    >
      <Icon name="close" />
    </button>
  </div>
}

function SsisEnvMatrixPanel(props: IDockviewPanelProps<{ readonly projectId: string; readonly projectName: string }>) {
  const shell = useContext(SsisShellContext)!
  const { connections, documents, longRuns, ssisStudio, ssisDocuments, workspace: workbenchWorkspace } = useWorkbench()
  const liveConnections = useServiceSnapshot(connections)
  const projectId = props.params.projectId
  const projectTrusted = useServiceSelector(ssisStudio, s => s.workspace.projects.find(p => p.id === projectId)?.trusted ?? s.workspace.trusted)
  const cachedMatrix = useServiceSelector(ssisStudio, s => s.envMatrixByProject[projectId])
  const activePreviewColumnKey = useServiceSelector(ssisStudio, s => s.envPreviewColumnByProject[projectId])

  const handleLoadMatrix = useCallback(
    (input: Parameters<typeof ssisStudio.loadEnvMatrix>[0]) => ssisStudio.loadEnvMatrix(input),
    [ssisStudio]
  )
  const handleGenerateSyncScript = useCallback(
    (input: Parameters<typeof ssisStudio.generateEnvSyncScript>[0]) => ssisStudio.generateEnvSyncScript(input),
    [ssisStudio]
  )
  const handleApplySync = useCallback(
    (input: Parameters<typeof ssisStudio.applyEnvSync>[0]) => ssisStudio.applyEnvSync(input),
    [ssisStudio]
  )
  const handleOpenSqlScript = useCallback(
    (script: string, title: string, connectionId: string, database: string) => {
      workbenchWorkspace.switchTo('sql')
      documents.newQuery(script, title, connectionId || null, database || undefined)
    },
    [documents, workbenchWorkspace]
  )
  const handleTrustWorkspace = useCallback(
    (id: string) => shell.trustWorkspace(id),
    [shell]
  )
  const handlePinEnvPreview = useCallback(
    (id: string, preview: Parameters<typeof ssisStudio.setProjectEnvPreview>[1]) =>
      ssisStudio.setProjectEnvPreview(id, preview),
    [ssisStudio]
  )
  const handleBeginLongRun = useCallback(
    (connectionId: string, server: string, onRefused: (message: string) => void) => longRuns.begin({
      kind: 'ssis.envSync',
      connectionId,
      server,
      scope: 'server',
      refused: onRefused
    }),
    [longRuns]
  )

  return <EnvMatrixTab
    projectId={projectId}
    projectName={props.params.projectName}
    sessionStore={ssisDocuments?.envMatrix}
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

function SsisVariablesContent({
  projectId,
  packageId,
  packageName,
  onRequestClose
}: {
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
  readonly onRequestClose: () => void
}) {
  const { ssisStudio, ssisDocuments } = useWorkbench()

  const loadVariables = useCallback((projId: string | undefined, pkgId: string) => ssisStudio.getPackageVariables(projId, pkgId), [ssisStudio])
  const saveVariables = useCallback((input: Parameters<typeof ssisStudio.savePackageVariables>[0]) => ssisStudio.savePackageVariables(input), [ssisStudio])
  const evaluateExpression = useCallback((input: Parameters<typeof ssisStudio.evaluateExpression>[0]) => ssisStudio.evaluateExpression(input), [ssisStudio])
  const confirmDirtyReload = useCallback(() => ssisStudio.confirmDirtyDocument(`ssis-vars:${packageId}`), [packageId, ssisStudio])

  return <VariablesDock
    projectId={projectId}
    packageId={packageId}
    packageName={packageName}
    sessionStore={ssisDocuments?.variables}
    loadVariables={loadVariables}
    saveVariables={saveVariables}
    evaluateExpression={evaluateExpression}
    onConfirmDirtyReload={confirmDirtyReload}
    onClose={onRequestClose}
  />
}

function SsisVariablesPane({
  mounted,
  openEpoch,
  target,
  onRequestClose
}: {
  readonly mounted: boolean
  readonly openEpoch: number
  readonly target: { readonly projectId?: string; readonly packageId: string; readonly packageName: string } | null
  readonly onRequestClose: () => void
}) {
  if (!mounted) return null
  if (!target) {
    return <section className="ssis-variables-dock" aria-label="Package Variables">
      <div className="ssis-dock-bar" role="toolbar" aria-label="Package Variables toolbar">
        <div className="ssis-dock-title-group">
          <Icon name="ssis-expression" />
          <strong className="ssis-dock-title">Package Variables</strong>
        </div>
        <div className="ssis-toolbar-grow" />
        <button type="button" className="ui-button icon-button" title="Close Variables dock" aria-label="Close Variables" onClick={onRequestClose}>
          <Icon name="close" />
        </button>
        <PaneMenuButton workspace="ssis" pane="variables" />
      </div>
      <EmptyState className="ssis-variables-empty" icon="ssis-expression" title="No package selected." detail="Open an SSIS package to view and edit its variables." />
    </section>
  }
  return <SsisVariablesContent
    key={`${target.packageId}:${openEpoch}`}
    projectId={target.projectId}
    packageId={target.packageId}
    packageName={target.packageName}
    onRequestClose={onRequestClose}
  />
}

function SsisSearchPane({ onRequestClose }: { readonly onRequestClose: () => void }) {
  const { ssisStudio } = useWorkbench()
  const searchMode = useServiceSelector(ssisStudio, s => s.searchMode)
  const searchQuery = useServiceSelector(ssisStudio, s => s.searchQuery)
  const searchCategories = useServiceSelector(ssisStudio, s => s.searchCategories)
  const searchProjectId = useServiceSelector(ssisStudio, s => s.searchProjectId)
  const projects = useServiceSelector(ssisStudio, s => s.workspace.projects)
  const searchCaseSensitive = useServiceSelector(ssisStudio, s => s.searchCaseSensitive)
  const searchWholeWord = useServiceSelector(ssisStudio, s => s.searchWholeWord)
  const searchUseRegex = useServiceSelector(ssisStudio, s => s.searchUseRegex)
  const searchSymbolKind = useServiceSelector(ssisStudio, s => s.searchSymbolKind)
  const searchLoading = useServiceSelector(ssisStudio, s => s.searchLoading)
  const searchError = useServiceSelector(ssisStudio, s => s.searchError)
  const searchResult = useServiceSelector(ssisStudio, s => s.searchResult)
  const searchExecutedQuery = useServiceSelector(ssisStudio, s => s.searchExecutedQuery)
  const searchExecutedMode = useServiceSelector(ssisStudio, s => s.searchExecutedMode)
  const searchFocusToken = useServiceSelector(ssisStudio, s => s.searchFocusToken)
  return <SsisSearchDock
    mode={searchMode}
    query={searchQuery}
    categories={searchCategories}
    projectId={searchProjectId}
    projects={projects}
    caseSensitive={searchCaseSensitive}
    wholeWord={searchWholeWord}
    useRegex={searchUseRegex}
    symbolKind={searchSymbolKind}
    loading={searchLoading}
    error={searchError}
    result={searchResult}
    executedQuery={searchExecutedQuery}
    executedMode={searchExecutedMode}
    focusToken={searchFocusToken}
    onOptionsChange={patch => ssisStudio.setSearchOptions(patch)}
    onRunSearch={options => { void ssisStudio.runSolutionSearch(options) }}
    onNavigate={match => ssisStudio.navigateToSearchTarget(match.target, match)}
    onFindReferencesForSymbol={(symbol, kind) => { void ssisStudio.runFindAllReferences(symbol, kind) }}
    onClose={onRequestClose}
  />
}

function SsisPackagePanel({ params }: IDockviewPanelProps<{ readonly packageId: string; readonly packageName: string; readonly projectId?: string; readonly initialSubTab?: PackageSubTab; readonly navigationRequest?: SsisPackageNavigationRequest }>) {
  const { ssisDocuments } = useWorkbench()
  return <PackageDesignerTab
    packageId={params.packageId}
    packageName={params.packageName}
    projectId={params.projectId}
    initialSubTab={params.initialSubTab}
    navigationRequest={params.navigationRequest}
    sessionStore={ssisDocuments?.packages}
  />
}

function SsisPackageTab({ api, params }: IDockviewPanelHeaderProps<{ readonly packageId: string; readonly packageName: string }>) {
  const { ssisStudio } = useWorkbench()
  const pkgPrefix = `df:${params.packageId}:`
  const dirty = useServiceSelector(ssisStudio, s => s.dirtyDocuments.some(doc => doc.id === `pkg:${params.packageId}` || doc.id.startsWith(pkgPrefix)))
  return <div className="ssis-pkg-tab">
    <span className="ssis-pkg-tab-title">{api.title ?? params.packageName}</span>
    {dirty && <span className="ssis-tab-dirty-dot" title="Unsaved logical .dtsx changes" aria-label="Unsaved changes" />}
    <button
      type="button"
      className="ssis-pkg-tab-close"
      aria-label={`Close ${params.packageName}`}
      title={`Close ${params.packageName}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation()
        void ssisStudio.closePackageGuarded(params.packageId)
      }}
    >
      <Icon name="close" />
    </button>
  </div>
}

function SsisScriptPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const activeScriptSession = useServiceSelector(ssisStudio, s => s.activeScriptSession)
  const activeScriptDiagnostics = useServiceSelector(ssisStudio, s => s.activeScriptDiagnostics)
  const activeScriptBuildOutcome = useServiceSelector(ssisStudio, s => s.activeScriptBuildOutcome)
  if (!activeScriptSession) return null
  return <ScriptEditorTab
    key={scriptSessionKey(activeScriptSession.projectId, activeScriptSession.sourcePath)}
    session={activeScriptSession}
    sessionStore={ssisDocuments?.scripts}
    initialDiagnostics={activeScriptDiagnostics}
    initialBuildOutcome={activeScriptBuildOutcome}
    onTrustWorkspace={() => shell.trustWorkspace(activeScriptSession.projectId)}
    onClose={shell.closeScript}
  />
}

function SsisScriptTab({ api }: IDockviewPanelHeaderProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const session = useServiceSelector(ssisStudio, s => s.activeScriptSession)
  const prefix = session ? `ssis-script:${session.sessionId}:` : ''
  const dirty = useServiceSelector(ssisStudio, s => !!prefix && s.dirtyDocuments.some(doc => doc.id.startsWith(prefix)))
  const title = api.title ?? session?.scriptName ?? 'Script'
  return <div className="ssis-pkg-tab">
    <span className="ssis-pkg-tab-title">{title}</span>
    {dirty && <span className="ssis-tab-dirty-dot" title="Unsaved C# script changes" aria-label="Unsaved changes" />}
    <button
      type="button"
      className="ssis-pkg-tab-close"
      aria-label={`Close ${title}`}
      title={`Close ${title}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation()
        shell.closeScript()
      }}
    >
      <Icon name="close" />
    </button>
  </div>
}

function SsisSemanticDiffPanel(props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const semanticDiffSeq = useServiceSelector(ssisStudio, s => s.semanticDiffSeq)
  const semanticDiffTarget = useServiceSelector(ssisStudio, s => s.semanticDiffTarget)
  const [panelVisible, setPanelVisible] = useState(() => props.api.isVisible)

  useEffect(() => {
    setPanelVisible(props.api.isVisible)
    const disposable = props.api.onDidVisibilityChange(event => {
      setPanelVisible(event.isVisible)
    })
    return () => { disposable.dispose() }
  }, [props.api])

  return <SemanticDiffView
    key={semanticDiffSeq}
    diffId="ssis-semantic-diff"
    sessionStore={ssisDocuments?.semanticDiff}
    workspace={workspace}
    visible={panelVisible && shell.active}
    initialTarget={semanticDiffTarget ?? undefined}
    onGetContext={input => ssisStudio.getDiffContext(input)}
    onListBranchFiles={input => ssisStudio.listBranchDiffFiles(input)}
    onLoadPr={input => ssisStudio.loadPrDiff(input)}
    onPickLocalFile={() => ssisStudio.pickDiffLocalFile()}
    onCompare={input => ssisStudio.computeSemanticDiff(input)}
    onTrustWorkspace={shell.trustWorkspace}
    onUnlockProject={shell.openUnlockModal}
    onClose={shell.closeSemanticDiff}
  />
}

function SsisSemanticDiffTab({ api }: IDockviewPanelHeaderProps) {
  const shell = useContext(SsisShellContext)!
  const title = api.title ?? 'Semantic Git Diff'
  return <div className="ssis-pkg-tab">
    <span className="ssis-pkg-tab-title">{title}</span>
    <button
      type="button"
      className="ssis-pkg-tab-close"
      aria-label={`Close ${title}`}
      title={`Close ${title}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation()
        shell.closeSemanticDiff()
      }}
    >
      <Icon name="close" />
    </button>
  </div>
}

const components = {
  ssisStart: SsisStartPanel,
  ssisProjectParams: SsisProjectParamsPanel,
  ssisEnvMatrix: SsisEnvMatrixPanel,
  ssisPackage: SsisPackagePanel,
  ssisScript: SsisScriptPanel,
  ssisSemanticDiff: SsisSemanticDiffPanel
}

const tabComponents = {
  ssisPackageTab: SsisPackageTab,
  ssisScriptTab: SsisScriptTab,
  ssisProjectParamsTab: SsisProjectParamsTab,
  ssisSemanticDiffTab: SsisSemanticDiffTab
}

function syncSinglePanelHeaders(api: DockviewApi): void {
  for (const group of api.groups) {
    // Keep Semantic Diff tab header visible so its close button remains accessible.
    const keepHeaderVisible = group.panels.some(p => p.id === 'ssis-semantic-diff')
    const hide = group.panels.length <= 1 && !keepHeaderVisible
    if (group.header.hidden !== hide) {
      group.header.hidden = hide
      group.relayout()
    }
  }
}

function SsisStudioModals({ liveConnections }: { readonly liveConnections: ReturnType<typeof useWorkbench>['connections'] extends { getSnapshot(): infer R } ? R : never }) {
  const { ssisStudio, workspace: workbenchWorkspace, operations, longRuns } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const unlockModalProjectId = useServiceSelector(ssisStudio, s => s.unlockModalProjectId)
  const vaultModalOpen = useServiceSelector(ssisStudio, s => s.vaultModalOpen)
  const vault = useServiceSelector(ssisStudio, s => s.vault)
  const newProjectModalOpen = useServiceSelector(ssisStudio, s => s.newProjectModalOpen)
  const newProjectMode = useServiceSelector(ssisStudio, s => s.newProjectMode)
  const packageNameModal = useServiceSelector(ssisStudio, s => s.packageNameModal)
  const deleteConfirmModal = useServiceSelector(ssisStudio, s => s.deleteConfirmModal)
  const error = useServiceSelector(ssisStudio, s => s.error)
  const connectionEditor = useServiceSelector(ssisStudio, s => s.connectionEditor)
  const winFormsSession = useServiceSelector(ssisStudio, s => s.winFormsSession)
  const deployModalOpen = useServiceSelector(ssisStudio, s => s.deployModalOpen)
  const deployModalProjectId = useServiceSelector(ssisStudio, s => s.deployModalProjectId)
  const importModalOpen = useServiceSelector(ssisStudio, s => s.importModalOpen)
  const blueprintUpdateModalOpen = useServiceSelector(ssisStudio, s => s.blueprintUpdateModalOpen)
  const blueprintUpdateFilter = useServiceSelector(ssisStudio, s => s.blueprintUpdateFilter)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const remoteHostsModalOpen = useServiceSelector(ssisStudio, s => s.remoteHostsModalOpen)
  const remoteHosts = useServiceSelector(ssisStudio, s => s.remoteHosts)
  const pluginsModalOpen = useServiceSelector(ssisStudio, s => s.pluginsModalOpen)
  const plugins = useServiceSelector(ssisStudio, s => s.plugins)
  const remoteExtensionEditor = useServiceSelector(ssisStudio, s => s.remoteExtensionEditor)
  const remoteWinFormsSession = useServiceSelector(ssisStudio, s => s.remoteWinFormsSession)
  const [exprModalState, setExprModalState] = useState<{
    readonly request: SsisExpressionEditorRequest
    readonly resolve: (result: SsisExpressionEditorResult) => void
  } | null>(null)
  const exprModalStateRef = useRef(exprModalState)
  exprModalStateRef.current = exprModalState

  // Wire PR 2A's pluggable Expression Editor hook seam so VariablesDock, PR 2C, and PR 3C-1 open our modal cleanly.
  useEffect(() => {
    const disposeHook = registerExpressionEditorHook(request => new Promise<SsisExpressionEditorResult>(resolve => {
      setExprModalState(prev => {
        prev?.resolve({ accepted: false, expression: prev.request.initialExpression })
        return { request, resolve }
      })
    }))
    return () => {
      disposeHook()
      const pending = exprModalStateRef.current
      if (pending) {
        exprModalStateRef.current = null
        pending.resolve({ accepted: false, expression: pending.request.initialExpression })
      }
    }
  }, [])

  const unlockProject = unlockModalProjectId
    ? workspace.projects.find(project => project.id === unlockModalProjectId)
    : undefined
  const otherLockedCount = unlockProject
    ? workspace.projects.filter(project => project.id !== unlockProject.id && project.state === 'locked').length
    : 0

  return <>
    {unlockProject && <UnlockModal
      key={unlockProject.id}
      project={unlockProject}
      otherLockedCount={otherLockedCount}
      vaultAvailable={workspace.vaultAvailable}
      vaultReason={workspace.vaultReason}
      onUnlock={async (password, rememberInVault, tryOtherLocked) => {
        await ssisStudio.unlockProject({
          projectId: unlockProject.id,
          password,
          rememberInVault,
          tryOtherLocked
        })
      }}
      onUnloadInstead={() => ssisStudio.unloadProject(unlockProject.id)}
      onClose={() => ssisStudio.closeUnlockModal()}
    />}
    {vaultModalOpen && <VaultModal
      vault={vault}
      busy={busy}
      onForget={entryId => ssisStudio.forgetProjectPassword(entryId)}
      onForgetAll={() => ssisStudio.clearVault()}
      onClose={() => ssisStudio.closeVaultModal()}
    />}
    {newProjectModalOpen && <NewProjectModal
      initialMode={newProjectMode}
      canAddToSolution={workspace.kind === 'solution'}
      openSolutionName={workspace.kind === 'solution' ? workspace.name : undefined}
      vaultAvailable={workspace.vaultAvailable}
      onPickFolder={() => ssisStudio.pickProjectFolder()}
      onCreate={async input => { await ssisStudio.createProject(input) }}
      onClose={() => ssisStudio.closeNewProjectModal()}
    />}
    {packageNameModal && <PackageNameModal
      open
      mode={packageNameModal.mode}
      projectName={workspace.projects.find(p => p.id === packageNameModal.projectId)?.name ?? 'Project'}
      initialName={packageNameModal.initialName}
      busy={busy}
      error={error}
      onSubmit={name => {
        if (packageNameModal.mode === 'create') {
          void ssisStudio.createPackage({ projectId: packageNameModal.projectId, packageName: name })
        } else if (packageNameModal.packageId) {
          void ssisStudio.renamePackage({
            projectId: packageNameModal.projectId,
            packageId: packageNameModal.packageId,
            newName: name
          })
        }
      }}
      onClose={() => { ssisStudio.clearError(); ssisStudio.closePackageNameModal() }}
    />}
    {deleteConfirmModal && <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={event => { if (event.target === event.currentTarget && !busy) ssisStudio.closeDeleteConfirmModal() }}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) ssisStudio.closeDeleteConfirmModal() }}
    >
      <div
        className="modal-card ssis-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssis-del-confirm-title"
        data-ssis-delete-confirm-modal=""
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <Icon name="trash" />
            <h2 id="ssis-del-confirm-title">
              {deleteConfirmModal.kind === 'package' ? 'Delete SSIS Package' : 'Delete Connection Manager'}
            </h2>
          </div>
          <button type="button" className="ui-button icon-button" aria-label="Close dialog" disabled={busy} onClick={() => ssisStudio.closeDeleteConfirmModal()}>
            <Icon name="close" />
          </button>
        </div>
        <div className="ssis-modal-body">
          <p className="ssis-modal-intro">
            {deleteConfirmModal.kind === 'package'
              ? <>Delete <strong>{deleteConfirmModal.name}</strong> from disk and remove it from the project? This permanently removes the <code>.dtsx</code> file and any <code>.varia</code> layout sidecar.</>
              : <>Delete connection manager <strong>{deleteConfirmModal.name}</strong> from the project?</>}
          </p>
          <div className="modal-footer">
            <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => ssisStudio.closeDeleteConfirmModal()}>
              Cancel
            </button>
            <button type="button" className="ui-button ssis-cm-danger-btn" disabled={busy} onClick={() => { void ssisStudio.confirmDeleteModal() }}>
              Delete
            </button>
          </div>
        </div>
      </div>
    </div>}
    {connectionEditor && (() => {
      const editor = connectionEditor
      const isStandalone = workspace.kind === 'standalone'
      const editorProject = workspace.projects.find(p => p.id === editor.projectId) ?? {
        id: editor.projectId,
        name: workspace.name,
        projectKey: editor.projectId,
        relativePath: workspace.standalonePackage?.relativePath ?? '',
        isExternal: false,
        trusted: workspace.trusted,
        state: 'loaded' as const,
        vaultUnlocked: false,
        startup: true,
        deploymentModel: 'Package' as const,
        targetServerVersion: 'SQLServer2022' as const,
        protectionLevel: workspace.standalonePackage?.protectionLevel ?? 'DontSaveSensitive',
        requiresPassword: false,
        hasProjectParams: false,
        projectParamCount: 0,
        sensitiveParamCount: 0,
        packages: workspace.standalonePackage ? [workspace.standalonePackage] : [],
        connectionManagers: [],
        externalScripts: [],
        variaLayouts: []
      }
      const editorKey = `${editor.mode}:${editor.projectId}:${editor.connection?.id ?? 'new'}:${editor.initialScope ?? ''}`
      return <ConnectionManagerEditor
        key={editorKey}
        mode={editor.mode}
        project={editorProject}
        isStandalone={isStandalone}
        standalonePackage={workspace.standalonePackage}
        initialScope={editor.initialScope}
        initialConnection={editor.connection}
        trusted={isStandalone ? workspace.trusted : editorProject.trusted}
        onSave={(input, pendingPassword) => ssisStudio.saveConnection(input, pendingPassword).then(() => {})}
        onTest={(input, pendingPassword) => ssisStudio.testConnection(input, pendingPassword)}
        onDiscardDraftSecret={(projectId, ownerId) => { void ssisStudio.discardDraftConnectionSecret(projectId, ownerId) }}
        onTrustWorkspace={projectId => ssisStudio.trustWorkspace(projectId)}
        onClose={() => ssisStudio.closeConnectionEditor()}
      />
    })()}
    {exprModalState && <ExpressionEditorModal
      request={exprModalState.request}
      evaluate={input => ssisStudio.evaluateExpression(input)}
      onApply={nextExpression => {
        const current = exprModalState
        setExprModalState(null)
        current.resolve({ accepted: true, expression: nextExpression })
      }}
      onCancel={() => {
        const current = exprModalState
        setExprModalState(null)
        current.resolve({ accepted: false, expression: current.request.initialExpression })
      }}
    />}
    {winFormsSession && <WinFormsOverlay
      session={winFormsSession}
      onBringToFront={() => ssisStudio.bringWinFormsToFront()}
      onForceClose={() => ssisStudio.forceCloseWinFormsHost()}
    />}
    {deployModalOpen && <DeployModal
      projects={workspace.projects}
      initialProjectId={deployModalProjectId ?? undefined}
      connections={liveConnections}
      onTrustWorkspace={projectId => ssisStudio.trustWorkspace(projectId)}
      onBuild={input => ssisStudio.buildIspac(input)}
      onListCatalog={input => ssisStudio.listCatalog(input)}
      onDiff={input => ssisStudio.diffDeploy(input)}
      onDeploy={input => ssisStudio.deployProject(input)}
      onCancelRequest={reqId => ssisStudio.cancelRequest(reqId)}
      onBeginLongRun={(connectionId, server, onRefused) => longRuns.begin({
        kind: 'ssis.deploy',
        connectionId,
        server,
        scope: 'server',
        refused: onRefused
      })}
      onWatchOperations={connectionId => {
        workbenchWorkspace.switchTo('sql')
        try { operations.open(connectionId, 'operations') } catch { /* connection closed */ }
      }}
      onClose={() => ssisStudio.closeDeployModal()}
    />}
    {importModalOpen && <ImportSsisdbModal
      connections={liveConnections}
      onListCatalog={input => ssisStudio.listCatalog(input)}
      onPickIspacFile={() => ssisStudio.pickIspacFile()}
      onPickFolder={() => ssisStudio.pickProjectFolder()}
      onImport={input => ssisStudio.importProject(input)}
      onCancelRequest={reqId => ssisStudio.cancelRequest(reqId)}
      onClose={() => ssisStudio.closeImportModal()}
    />}
    {blueprintUpdateModalOpen && <BlueprintUpdateModal
      initialFilter={blueprintUpdateFilter ?? undefined}
      connectionsByProject={connectionsByProject}
      onCheckUpdates={input => ssisStudio.checkBlueprintUpdates(input)}
      onPreviewReapply={input => ssisStudio.previewBlueprintReapply(input)}
      onReapply={input => ssisStudio.reapplyBlueprint(input)}
      onClose={() => ssisStudio.closeBlueprintUpdateModal()}
    />}
    {remoteHostsModalOpen && <RemoteHostsModal
      snapshot={remoteHosts}
      busy={busy}
      onRefresh={() => ssisStudio.refreshRemoteHosts().then(() => {})}
      onPair={input => ssisStudio.pairRemoteHost(input)}
      onTest={hostId => ssisStudio.testRemoteHost(hostId)}
      onProbe={hostId => ssisStudio.probeRemoteHost(hostId)}
      onRenew={hostId => ssisStudio.renewRemoteHostCert(hostId)}
      onRemove={hostId => ssisStudio.removeRemoteHost(hostId)}
      onClose={() => ssisStudio.closeRemoteHostsModal()}
    />}
    {pluginsModalOpen && <PluginManagerModal
      snapshot={plugins}
      busy={busy}
      onRefresh={() => ssisStudio.refreshPlugins({ throwOnError: true }).then(() => {})}
      onInstall={input => ssisStudio.installPlugin(input)}
      onPin={input => ssisStudio.pinPlugin(input)}
      onRemove={input => ssisStudio.removePlugin(input)}
      onProbeTools={input => ssisStudio.probePluginTools(input)}
      onTrustWorkspace={() => {
        void ssisStudio.trustWorkspace().then(() => ssisStudio.refreshPlugins())
      }}
      onClose={() => ssisStudio.closePluginsModal()}
    />}
    {remoteExtensionEditor && <RemoteExtensionEditorModal
      key={`${remoteExtensionEditor.data.targetId}:${remoteExtensionEditor.data.inspect.targetKind}:${remoteExtensionEditor.data.inspect.targetName}`}
      data={remoteExtensionEditor.data}
      busy={busy}
      onApply={updates => ssisStudio.applyRemoteExtensionUpdates(updates)}
      onOpenNativeWinForms={mode => { void ssisStudio.openRemoteWinFormsFromExtension(mode) }}
      onClose={() => ssisStudio.closeRemoteExtensionEditor()}
    />}
    {remoteWinFormsSession && <RemoteWinFormsModal
      session={remoteWinFormsSession}
      onSendInput={cmd => ssisStudio.sendRemoteWinFormsInput(cmd)}
      onClipboard={input => ssisStudio.remoteWinFormsClipboard(input)}
      onResize={input => ssisStudio.resizeRemoteWinForms(input)}
      onSwitchMode={mode => { void ssisStudio.switchRemoteWinFormsMode(mode) }}
      onCancel={() => ssisStudio.cancelRemoteWinFormsSession()}
      onClose={() => ssisStudio.closeRemoteWinFormsModal()}
    />}
  </>
}

/**
 * Second Dockview root hosting SSIS Studio. Mounted alongside SQL Workbench inside `.workspace-stack` so switching
 * workspaces preserves both Dockview layouts without collapsing either root to `0×0`.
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
  const { theme, connections, platform, ssisStudio, ssisDocuments, ssisPanes } = workbench
  const themeType = useServiceSelector(theme, s => s.active.type)
  const liveConnections = useServiceSnapshot(connections)
  const liveConnectionCount = countLiveSqlConnections(liveConnections)
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const recent = useServiceSelector(ssisStudio, s => s.recent)
  const notice = useServiceSelector(ssisStudio, s => s.notice)
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const nodeActivationSeq = useServiceSelector(ssisStudio, s => s.nodeActivationSeq)
  const openPackages = useServiceSelector(ssisStudio, s => s.openPackages)
  const activePackageId = useServiceSelector(ssisStudio, s => s.activePackageId)
  const packageActivationSeq = useServiceSelector(ssisStudio, s => s.packageActivationSeq)
  const activeScriptSession = useServiceSelector(ssisStudio, s => s.activeScriptSession)
  const semanticDiffOpen = useServiceSelector(ssisStudio, s => s.semanticDiffOpen)
  const semanticDiffSeq = useServiceSelector(ssisStudio, s => s.semanticDiffSeq)
  const searchDockOpen = useServiceSelector(ssisStudio, s => s.searchDockOpen)
  const pendingNavigationTarget = useServiceSelector(ssisStudio, s => s.pendingNavigationTarget)
  const openVariablesRequest = useServiceSelector(ssisStudio, s => s.openVariablesRequest)
  const variablesLocation = useServiceSelector(ssisPanes, () => ssisPanes.location('variables'))
  const searchLocation = useServiceSelector(ssisPanes, () => ssisPanes.location('search'))
  const [localNotice, setLocalNotice] = useState('')
  const [dockReady, setDockReady] = useState(false)
  const [variablesTarget, setVariablesTarget] = useState<{ readonly projectId?: string; readonly packageId: string; readonly packageName: string } | null>(null)
  const variablesTargetRef = useRef(variablesTarget)
  variablesTargetRef.current = variablesTarget
  const [variablesEpoch, setVariablesEpoch] = useState(1)
  const outerShellRef = useRef<WorkspaceShellHandle<SsisPaneId> | null>(null)
  const dockApiRef = useRef<DockviewApi | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const onLayoutRef = useRef(onActiveLayoutChange)
  onLayoutRef.current = onActiveLayoutChange
  const subscriptionRef = useRef<{ dispose(): void } | null>(null)
  const prevSolutionKeyRef = useRef<string>('')
  const prevVariablesLocationRef = useRef(variablesLocation)
  const prevSearchLocationRef = useRef(searchLocation)

  const recentViews = useMemo<readonly SsisRecentView[]>(() => {
    if (recentEntries && recentEntries.length > 0) {
      return recentEntries.map(entry => ({
        id: entry.id,
        name: entry.name,
        displayPath: entry.path,
        kind: entry.kind,
        openedAt: '',
        pinned: !!entry.pinned,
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
      pinned: entry.pinned,
      ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
      ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
    }))
  }, [recentEntries, recent])

  const statusNotice = notice || localNotice
  const dismissNotice = useCallback(() => {
    setLocalNotice('')
    ssisStudio.clearNotice()
  }, [ssisStudio])

  const importSsisdbHandler = useCallback(() => {
    if (onImportSsisdb) { onImportSsisdb(); return }
    ssisStudio.openImportModal()
  }, [onImportSsisdb, ssisStudio])

  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace

  const openProjectParams = useCallback((projectId: string) => {
    const api = dockApiRef.current
    const project = workspaceRef.current.projects.find(p => p.id === projectId)
    if (!api || !project) return
    const panelId = `ssis-params-${project.id}`
    const existing = api.getPanel(panelId)
    if (existing) {
      existing.api.setActive()
      return
    }
    const startPanel = api.getPanel('ssis-start')
    api.addPanel({
      id: panelId,
      title: `Project.params — ${project.name}`,
      component: 'ssisProjectParams',
      tabComponent: 'ssisProjectParamsTab',
      renderer: 'always',
      params: { projectId: project.id, projectName: project.name },
      ...(startPanel ? { position: { referencePanel: startPanel, direction: 'within' } } : {})
    })
    syncSinglePanelHeaders(api)
  }, [])

  const openEnvMatrix = useCallback((projectId: string) => {
    const api = dockApiRef.current
    const project = workspaceRef.current.projects.find(p => p.id === projectId)
    if (!api || !project) return
    const panelId = `ssis-env-matrix-${project.id}`
    const existing = api.getPanel(panelId)
    if (existing) {
      existing.api.setActive()
      return
    }
    const startPanel = api.getPanel('ssis-start')
    api.addPanel({
      id: panelId,
      title: `Env Matrix — ${project.name}`,
      component: 'ssisEnvMatrix',
      renderer: 'always',
      params: { projectId: project.id, projectName: project.name },
      ...(startPanel ? { position: { referencePanel: startPanel, direction: 'within' } } : {})
    })
    syncSinglePanelHeaders(api)
  }, [])

  const openPackageVariables = useCallback((projectId: string | undefined, packageId: string, packageName: string) => {
    const outer = outerShellRef.current
    const current = variablesTargetRef.current
    const isOpen = ssisPanes.location('variables') !== 'closed'
    if (isOpen && current?.packageId && current.packageId !== packageId) {
      const currentDocId = `ssis-vars:${current.packageId}`
      void ssisStudio.confirmDirtyDocument(currentDocId).then(ok => {
        if (!ok) return
        ssisDocuments?.variables.discardPackage(current.packageId)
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

  // Increment open epoch whenever the outer Variables pane transitions to closed so confirming Discard remounts clean state.
  useEffect(() => {
    const prev = prevVariablesLocationRef.current
    prevVariablesLocationRef.current = variablesLocation
    if (prev !== 'closed' && variablesLocation === 'closed') {
      setVariablesEpoch(epoch => epoch + 1)
    }
  }, [variablesLocation])

  // Bidirectional sync between outer `search` pane location and `ssisStudio.searchDockOpen`.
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
        if (ok) ssisDocuments?.variables.discardPackage(target.packageId)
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
        const activePkg = snap.openPackages.find(p => p.id === snap.activePackageId) ?? snap.openPackages[0]
        if (activePkg) {
          setVariablesTarget({ projectId: activePkg.projectId, packageId: activePkg.id, packageName: activePkg.name })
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
    // SSIS popouts enable in PR 5 once unified popout WebGL budgeting lands.
    canPopOut: () => false
  }), [ssisStudio])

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

  // React to Solution Explorer node activation via incrementing activation sequence so re-clicking already-open
  // items (Project.params, Connection Managers, packages, scripts) always focuses their panel (P1-09), while
  // unrelated workspace refreshes never steal focus. Also stop auto-force-opening VariablesDock on package click (P1-08).
  const lastHandledActivationSeqRef = useRef(0)

  useEffect(() => {
    const key = selectedNodeKey
    if (!key) {
      lastHandledActivationSeqRef.current = nodeActivationSeq
      return
    }
    if (nodeActivationSeq === lastHandledActivationSeqRef.current) return
    lastHandledActivationSeqRef.current = nodeActivationSeq
    const ws = workspaceRef.current
    if (key.startsWith('params:')) {
      const projectId = key.slice('params:'.length)
      openProjectParams(projectId)
    } else if (key.includes(':connections') || key.startsWith('conn:')) {
      dockApiRef.current?.getPanel('ssis-start')?.api.setActive()
    } else if (key.startsWith('pkg:')) {
      const rest = key.slice('pkg:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const pkgId = rest.slice(sep + 1)
        const project = ws.projects.find(p => p.id === projectId)
        const pkg = project?.packages.find(p => p.id === pkgId)
        if (pkg) {
          ssisStudio.openPackage({ id: pkg.id, name: pkg.name, projectId })
        }
      } else if (ws.standalonePackage?.id === rest) {
        ssisStudio.openPackage({ id: rest, name: ws.standalonePackage.name })
      }
    } else if (key.startsWith('script:')) {
      const rest = key.slice('script:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const scriptId = rest.slice(sep + 1)
        const project = ws.projects.find(p => p.id === projectId)
        const script = project?.externalScripts.find(s => s.id === scriptId)
        if (script) {
          void ssisStudio.openScript({
            projectId,
            sourcePath: script.relativePath,
            scriptName: script.taskName || script.name,
            packageName: script.packageName
          }).then(opened => {
            if (opened) dockApiRef.current?.getPanel('ssis-script')?.api.setActive()
          })
        }
      }
    }
  }, [openProjectParams, ssisStudio, selectedNodeKey, nodeActivationSeq])

  // Prune stale Dockview panels on close, direct Solution A -> Solution B switch, or single-project unload/lock (P1-17).
  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const nextSolutionKey = workspace.kind === 'none' ? '' : `${workspace.kind}:${workspace.solutionId ?? ''}`
    const leftOpenSolution = prevSolutionKeyRef.current !== '' && prevSolutionKeyRef.current !== nextSolutionKey
    const solutionSwitched = workspace.kind === 'none' || leftOpenSolution
    prevSolutionKeyRef.current = nextSolutionKey
    const loadedProjectIds = new Set(workspace.projects.filter(p => p.state === 'loaded').map(p => p.id))
    const validPackageIds = new Set<string>()
    if (workspace.standalonePackage) validPackageIds.add(workspace.standalonePackage.id)
    for (const p of workspace.projects) {
      if (p.state === 'loaded') {
        for (const pkg of p.packages) validPackageIds.add(pkg.id)
      }
    }

    // Prune stale outer tool panes (Variables / Search) on actual solution switch/close or project unload/lock.
    if (leftOpenSolution) {
      outerShellRef.current?.forceClose('variables')
      setVariablesTarget(null)
      outerShellRef.current?.forceClose('search')
      if (ssisStudio.getSnapshot().searchDockOpen) ssisStudio.closeSearchDock()
    } else if (variablesTargetRef.current?.packageId && !validPackageIds.has(variablesTargetRef.current.packageId)) {
      outerShellRef.current?.forceClose('variables')
      setVariablesTarget(null)
    }

    let removedAny = false
    for (const panel of [...api.panels]) {
      if (solutionSwitched) {
        if (
          panel.id.startsWith('ssis-params-')
          || panel.id.startsWith('ssis-env-matrix-')
          || panel.id === 'ssis-script'
          || panel.id === 'ssis-semantic-diff'
        ) {
          api.removePanel(panel)
          removedAny = true
        }
      } else if (panel.id.startsWith('ssis-params-')) {
        const projId = panel.id.slice('ssis-params-'.length)
        if (!loadedProjectIds.has(projId)) {
          api.removePanel(panel)
          removedAny = true
        }
      } else if (panel.id.startsWith('ssis-env-matrix-')) {
        const projId = panel.id.slice('ssis-env-matrix-'.length)
        if (!loadedProjectIds.has(projId)) {
          api.removePanel(panel)
          removedAny = true
        }
      }
    }
    if (removedAny) syncSinglePanelHeaders(api)
  }, [workspace, ssisStudio])

  const contextValue = useMemo<SsisShellState>(() => ({
    active,
    platform,
    workspace,
    recent: recentViews,
    recentStartEntries,
    liveConnectionCount,
    statusNotice,
    dismissNotice,
    openSolution: onOpenSolution ?? (() => { void ssisStudio.openSolution() }),
    newProject: onNewProject ?? (() => { ssisStudio.openNewProjectModal() }),
    importSsisdb: importSsisdbHandler,
    openStandalone: onOpenStandalone ?? (() => { void ssisStudio.openStandalone() }),
    openRecent: onOpenRecent ?? (id => { void ssisStudio.openRecent(id) }),
    pinRecent: (id, pinned) => { void ssisStudio.pinRecent(id, pinned) },
    removeRecent: id => { void ssisStudio.removeRecent(id) },
    closeSolution: () => { void ssisStudio.closeSolution() },
    loadProject: id => { void ssisStudio.loadProject(id) },
    unloadProject: id => { void ssisStudio.unloadProject(id) },
    openUnlockModal: id => { ssisStudio.openUnlockModal(id) },
    setStartupProject: id => { void ssisStudio.setStartupProject(id) },
    trustWorkspace: projectId => { void ssisStudio.trustWorkspace(projectId) },
    manageVault: onManageVault ?? (() => { ssisStudio.openVaultModal() }),
    openProjectParams,
    openEnvMatrix,
    openPackageVariables,
    openPackage: pkg => { ssisStudio.openPackage(pkg) },
    openScript: (projectId, script) => {
      void ssisStudio.openScript({
        projectId,
        sourcePath: script.relativePath,
        scriptName: script.taskName || script.name,
        packageName: script.packageName
      }).then(opened => {
        if (opened) dockApiRef.current?.getPanel('ssis-script')?.api.setActive()
      })
    },
    closeScript: () => {
      const closingSessionId = ssisStudio.getSnapshot().activeScriptSession?.sessionId
      void ssisStudio.closeScript().then(closed => {
        if (closed && closingSessionId) {
          ssisDocuments?.scripts.disposeBySessionId(closingSessionId, { closeMainSession: false })
        }
      })
    },
    openDeployModal: projectId => { ssisStudio.openDeployModal(projectId) },
    openSemanticDiff: target => { ssisStudio.openSemanticDiff(target) },
    closeSemanticDiff: () => {
      ssisDocuments?.semanticDiff.disposeDiff('ssis-semantic-diff')
      ssisStudio.closeSemanticDiff()
    }
  }), [
    active,
    platform,
    workspace,
    recentViews,
    recentStartEntries,
    liveConnectionCount,
    statusNotice,
    dismissNotice,
    onOpenSolution,
    onNewProject,
    importSsisdbHandler,
    onOpenStandalone,
    onOpenRecent,
    onManageVault,
    openProjectParams,
    openEnvMatrix,
    openPackageVariables,
    ssisDocuments,
    ssisStudio
  ])

  const lastHandledPackageActivationRef = useRef(0)
  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const desiredIds = new Set(openPackages.map(pkg => `ssis-pkg-${pkg.id}`))
    // Close panels whose package is no longer open
    for (const panel of [...api.panels]) {
      if (panel.id.startsWith('ssis-pkg-') && !desiredIds.has(panel.id)) {
        panel.api.close()
      }
    }
    // Open panels for newly opened packages
    let added = false
    for (const pkg of openPackages) {
      const panelId = `ssis-pkg-${pkg.id}`
      const existing = api.getPanel(panelId)
      if (!existing) {
        const ref = api.getPanel('ssis-start')
        api.addPanel({
          id: panelId,
          title: pkg.name,
          component: 'ssisPackage',
          tabComponent: 'ssisPackageTab',
          renderer: 'always',
          params: { packageId: pkg.id, packageName: pkg.name, projectId: pkg.projectId },
          ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
        })
        added = true
      } else if (existing.api.title !== pkg.name) {
        existing.api.setTitle(pkg.name)
        existing.api.updateParameters({ packageId: pkg.id, packageName: pkg.name, projectId: pkg.projectId })
      }
    }
    if (activePackageId && (added || packageActivationSeq !== lastHandledPackageActivationRef.current)) {
      lastHandledPackageActivationRef.current = packageActivationSeq
      api.getPanel(`ssis-pkg-${activePackageId}`)?.api.setActive()
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, openPackages, activePackageId, packageActivationSeq])

  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const session = activeScriptSession
    const existing = api.getPanel('ssis-script')
    if (!session) {
      if (existing) existing.api.close()
      syncSinglePanelHeaders(api)
      return
    }
    if (existing) {
      existing.api.setTitle(session.scriptName)
      existing.api.setActive()
    } else {
      const ref = api.getPanel('ssis-start')
      api.addPanel({
        id: 'ssis-script',
        title: session.scriptName,
        component: 'ssisScript',
        tabComponent: 'ssisScriptTab',
        renderer: 'always',
        ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
      })
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, activeScriptSession])

  const prevSemanticDiffSeqRef = useRef(semanticDiffSeq)
  useEffect(() => {
    if (semanticDiffSeq !== prevSemanticDiffSeqRef.current) {
      prevSemanticDiffSeqRef.current = semanticDiffSeq
      if (semanticDiffOpen) ssisDocuments?.semanticDiff.disposeDiff('ssis-semantic-diff')
    }
    const api = dockApiRef.current
    if (!api) return
    const existing = api.getPanel('ssis-semantic-diff')
    if (!semanticDiffOpen) {
      if (existing) existing.api.close()
      syncSinglePanelHeaders(api)
      return
    }
    if (existing) {
      existing.api.setActive()
    } else {
      const ref = api.getPanel('ssis-start')
      api.addPanel({
        id: 'ssis-semantic-diff',
        title: 'Semantic Git Diff',
        component: 'ssisSemanticDiff',
        tabComponent: 'ssisSemanticDiffTab',
        renderer: 'always',
        ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
      })
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, semanticDiffOpen, semanticDiffSeq, ssisDocuments])

  useEffect(() => {
    const outer = outerShellRef.current
    if (!outer) return
    if (searchDockOpen) {
      outer.reveal('search', { raise: true })
    } else if (outer.location('search') !== 'closed') {
      outer.forceClose('search')
    }
  }, [searchDockOpen])

  // Jump-to-target navigation triggered from SsisSearchDock or Ctrl+Q workbench.search (PR 7C).
  const lastNavSeqRef = useRef(0)
  useEffect(() => {
    const nav = pendingNavigationTarget
    if (!nav || nav.seq === lastNavSeqRef.current) return
    lastNavSeqRef.current = nav.seq
    const api = dockApiRef.current
    const ws = workspaceRef.current
    const { target, match } = nav

    if (target.surface === 'projectParams') {
      if (target.projectId) openProjectParams(target.projectId)
      return
    }

    if (target.surface === 'connections') {
      if (target.projectId) {
        const proj = ws.projects.find(p => p.id === target.projectId)
        const symbolNorm = (match?.symbolName ?? '').replace(/\.conmgr$/i, '').toLowerCase()
        const matchedConn = symbolNorm
          ? proj?.connectionManagers.find(c => c.name.replace(/\.conmgr$/i, '').toLowerCase() === symbolNorm)
          : undefined
        ssisStudio.selectNode(matchedConn ? `conn:${target.projectId}:${matchedConn.id}` : `folder:${target.projectId}:connections`)
      }
      ssisStudio.openConnectionsTab()
      api?.getPanel('ssis-start')?.api.setActive()
      return
    }

    if (target.surface === 'script') {
      if (target.projectId && target.scriptPath) {
        void ssisStudio.openScript({
          projectId: target.projectId,
          sourcePath: target.scriptPath,
          scriptName: match?.symbolName || target.scriptPath,
          ...(match?.packageName ? { packageName: match.packageName } : {})
        }).then(opened => {
          if (opened) dockApiRef.current?.getPanel('ssis-script')?.api.setActive()
        })
      }
      return
    }

    const ownerProject = target.projectId ? ws.projects.find(p => p.id === target.projectId) : undefined
    const pkg = target.packageId
      ? (ownerProject?.packages.find(p => p.id === target.packageId)
        ?? ws.projects.flatMap(p => p.packages).find(p => p.id === target.packageId)
        ?? (ws.standalonePackage?.id === target.packageId ? ws.standalonePackage : undefined))
      : undefined

    if (target.surface === 'variables') {
      if (pkg) openPackageVariables(ownerProject?.id, pkg.id, pkg.name)
      return
    }

    if (pkg) {
      const desiredSubTab: PackageSubTab = target.surface === 'dataFlow'
        ? 'dataFlow'
        : target.surface === 'eventHandlers'
          ? 'eventHandlers'
          : 'controlFlow'
      const navigationRequest: SsisPackageNavigationRequest = {
        seq: nav.seq,
        subTab: desiredSubTab,
        ...(target.parentTaskId ? { dataFlowTaskId: target.parentTaskId } : {}),
        ...(target.nodeId ? { nodeId: target.nodeId } : {})
      }
      ssisStudio.openPackage({ id: pkg.id, name: pkg.name, ...(ownerProject ? { projectId: ownerProject.id } : {}) })
      if (api) {
        const panelId = `ssis-pkg-${pkg.id}`
        const existing = api.getPanel(panelId)
        if (existing) {
          existing.api.updateParameters({ packageId: pkg.id, packageName: pkg.name, projectId: ownerProject?.id, initialSubTab: desiredSubTab, navigationRequest })
          existing.api.setActive()
        } else {
          const ref = api.getPanel('ssis-start')
          api.addPanel({
            id: panelId,
            title: pkg.name,
            component: 'ssisPackage',
            tabComponent: 'ssisPackageTab',
            renderer: 'always',
            params: { packageId: pkg.id, packageName: pkg.name, projectId: ownerProject?.id, initialSubTab: desiredSubTab, navigationRequest },
            ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
          })
          syncSinglePanelHeaders(api)
        }
      }
      if (target.surface === 'eventHandlers') {
        const ctrl = getSsisCanvasController(pkg.id)
        if (ctrl?.packageId === pkg.id) {
          ctrl.openEventHandlers(target.nodeId)
        }
      }
    }
  }, [openPackageVariables, openProjectParams, ssisStudio, pendingNavigationTarget])

  const lastOpenVarsSeqRef = useRef(0)
  useEffect(() => {
    if (!openVariablesRequest || openVariablesRequest.seq === lastOpenVarsSeqRef.current) return
    lastOpenVarsSeqRef.current = openVariablesRequest.seq
    openPackageVariables(openVariablesRequest.projectId, openVariablesRequest.packageId, openVariablesRequest.packageName)
  }, [openVariablesRequest, openPackageVariables])

  useEffect(() => () => { subscriptionRef.current?.dispose() }, [])

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api
    dockApiRef.current = api
    subscriptionRef.current?.dispose()
    api.addPanel({ id: 'ssis-start', title: 'Start Page', component: 'ssisStart', renderer: 'always', minimumWidth: 360, minimumHeight: 200 })
    syncSinglePanelHeaders(api)
    const activeChanged = api.onDidActivePanelChange(activeEvent => {
      const panel = activeEvent.panel
      ssisStudio.setActivePanel(panel?.id ?? null)
    })
    const closePanelRegistration = ssisStudio.registerPanelCloseHandler(async panelId => {
      if (panelId === 'ssis-variables-dock') {
        const outer = outerShellRef.current
        if (!outer || outer.location('variables') === 'closed') return false
        const target = variablesTargetRef.current
        if (target?.packageId) {
          if (!await ssisStudio.confirmDirtyDocument(`ssis-vars:${target.packageId}`)) return false
          ssisDocuments?.variables.discardPackage(target.packageId)
        }
        outer.forceClose('variables')
        return true
      }
      if (panelId === 'ssis-search-dock') {
        const outer = outerShellRef.current
        if (!outer || outer.location('search') === 'closed') return false
        outer.forceClose('search')
        return true
      }
      const dockNow = dockApiRef.current
      const panel = dockNow?.getPanel(panelId)
      if (!panel) return false
      if (panelId.startsWith('ssis-params-')) {
        const docId = `ssis-params:${panelId.slice('ssis-params-'.length)}`
        if (!await ssisStudio.confirmDirtyDocument(docId)) return false
      }
      panel.api.close()
      return true
    })
    const removed = api.onDidRemovePanel(panel => {
      if (panel.id.startsWith('ssis-pkg-')) {
        const pkgId = panel.id.slice('ssis-pkg-'.length)
        ssisStudio.closePackage(pkgId)
        ssisDocuments?.packages.disposePackage(pkgId)
      } else if (panel.id.startsWith('ssis-params-')) {
        ssisDocuments?.projectParams.disposeProject(panel.id.slice('ssis-params-'.length))
      } else if (panel.id.startsWith('ssis-env-matrix-')) {
        ssisDocuments?.envMatrix.disposeProject(panel.id.slice('ssis-env-matrix-'.length))
      } else if (panel.id === 'ssis-script' && ssisStudio.getSnapshot().activeScriptSession) {
        const closingSessionId = ssisStudio.getSnapshot().activeScriptSession?.sessionId
        void ssisStudio.closeScript().then(closed => {
          if (closed) {
            if (closingSessionId) ssisDocuments?.scripts.disposeBySessionId(closingSessionId, { closeMainSession: false })
            return
          }
          // User cancelled closing a dirty script removed via Dockview API: restore panel so session is never orphaned (P0-03).
          const session = ssisStudio.getSnapshot().activeScriptSession
          const dockNow = dockApiRef.current
          if (!session || !dockNow || dockNow.getPanel('ssis-script')) return
          const ref = dockNow.getPanel('ssis-start')
          dockNow.addPanel({
            id: 'ssis-script',
            title: session.scriptName,
            component: 'ssisScript',
            tabComponent: 'ssisScriptTab',
            renderer: 'always',
            ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
          })
          syncSinglePanelHeaders(dockNow)
        })
      } else if (panel.id === 'ssis-semantic-diff') {
        ssisDocuments?.semanticDiff.disposeDiff('ssis-semantic-diff')
        if (ssisStudio.getSnapshot().semanticDiffOpen) {
          ssisStudio.closeSemanticDiff()
        }
      }
    })
    const layout = api.onDidLayoutChange(() => {
      if (!activeRef.current || api.width <= 0 || api.height <= 0) return
      syncSinglePanelHeaders(api)
      onLayoutRef.current?.()
    })
    subscriptionRef.current = { dispose: () => { activeChanged.dispose(); closePanelRegistration.dispose(); removed.dispose(); layout.dispose() } }
    setDockReady(true)
  }, [ssisDocuments, ssisStudio])

  const outerPanelDefaults = useCallback((id: SsisPaneId, api: DockviewApi, previous?: ReturnLocation<SsisPaneId>): PanelPlacementDefaults => {
    const preferred = previous?.reference && api.getPanel(previous.reference)
    const isBottomTool = id === 'variables' || id === 'search'
    const peerId: SsisPaneId | undefined = id === 'variables' ? 'search' : id === 'search' ? 'variables' : undefined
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
      minimumWidth: id === 'editor' ? 320 : 200,
      minimumHeight: id === 'editor' ? 180 : isBottomTool ? 160 : 100,
      initialWidth: previous?.width ?? (id === 'solutionExplorer' ? 278 : undefined),
      initialHeight: previous?.height ?? (isBottomTool ? 240 : undefined),
      position: reference ? { referencePanel: reference.id, direction, ...index !== undefined ? { index } : {} } : undefined
    }
  }, [])

  const closeVariablesPane = useCallback(() => { outerShellRef.current?.close('variables') }, [])
  const closeSearchPane = useCallback(() => { outerShellRef.current?.close('search') }, [])

  const outerPanes = useMemo<Record<SsisPaneId, React.ReactNode>>(() => ({
    solutionExplorer: <SsisExplorerPane />,
    editor: <div className="ssis-editor-slot">
      <div className="ssis-editor-pane-menu">
        <PaneMenuButton workspace="ssis" pane="editor" />
      </div>
      <DockviewReact
        className="dock-workbench ssis-dock ssis-inner-dock"
        theme={dockThemes[themeType]}
        components={components}
        tabComponents={tabComponents}
        defaultRenderer="always"
        disableFloatingGroups
        dndStrategy="pointer"
        proportionalLayout={false}
        onReady={onReady}
      />
    </div>,
    variables: <SsisVariablesPane mounted={variablesLocation !== 'closed'} openEpoch={variablesEpoch} target={variablesTarget} onRequestClose={closeVariablesPane} />,
    search: <SsisSearchPane onRequestClose={closeSearchPane} />
  }), [themeType, onReady, variablesLocation, variablesEpoch, variablesTarget, closeVariablesPane, closeSearchPane])

  const loadSsisLayouts = useCallback(() => (
    window.varia?.loadSsisLayouts
      ? window.varia.loadSsisLayouts()
      : Promise.resolve({ ok: true as const, value: { state: emptySsisLayoutState() } })
  ), [])
  const saveSsisLayouts = useCallback((next: SsisLayoutState) => (
    window.varia?.saveSsisLayouts
      ? window.varia.saveSsisLayouts(next)
      : Promise.resolve({ ok: true as const, value: undefined })
  ), [])
  const importSsisLayout = useCallback(() => (
    window.varia?.importSsisLayout
      ? window.varia.importSsisLayout()
      : Promise.resolve({ ok: true as const, value: null })
  ), [])
  const exportSsisLayout = useCallback((layout: SsisWorkspaceLayout) => (
    window.varia?.exportSsisLayout
      ? window.varia.exportSsisLayout(layout)
      : Promise.resolve({ ok: true as const, value: false })
  ), [])

  return <SsisShellContext.Provider value={contextValue}>
    <DockShell<SsisPaneId, SsisPopoutPaneId, SsisWorkspaceLayout, SsisLayoutState>
      ref={outerShellRef}
      workspace="ssis"
      rootClass="ssis-studio-shell dock-shell"
      dockClassName="dock-workbench ssis-outer-dock"
      paneIds={ssisPaneIds}
      paneTitles={ssisPaneTitles}
      canPopOut={(_id): _id is SsisPopoutPaneId => false}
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
  </SsisShellContext.Provider>
}
