import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { DockviewReact, themeDark, themeLight, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from 'dockview-react'
import type { SsisRecentView, SsisScriptNode, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { registerExpressionEditorHook, type SsisExpressionEditorRequest, type SsisExpressionEditorResult } from '../../../shared/ssis-studio/expression-hook'
import type { ThemeType } from '../../../shared/theme/types'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import Icon from '../Icon'
import ConnectionManagerEditor from './ConnectionManagerEditor'
import ConnectionManagersTab from './ConnectionManagersTab'
import ConnectionManagersTray from './ConnectionManagersTray'
import ExpressionEditorModal from './ExpressionEditorModal'
import NewProjectModal from './NewProjectModal'
import ProjectParamsTab from './ProjectParamsTab'
import EnvMatrixTab from './EnvMatrixTab'
import PackageDesignerTab from './canvas/PackageDesignerTab'
import ScriptEditorTab from './ScriptEditorTab'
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
}

interface SsisShellState {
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

function SsisExplorerPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  return <SolutionExplorer
    platform={shell.platform}
    workspace={state.workspace}
    recent={shell.recent}
    vault={state.vault}
    filter={state.filter}
    selectedNodeKey={state.selectedNodeKey}
    busy={state.busy}
    error={state.error}
    onFilterChange={value => ssisStudio.setFilter(value)}
    onSelectNode={key => {
      ssisStudio.selectNode(key)
      if (key.startsWith('script:') && key === state.selectedNodeKey) {
        const rest = key.slice('script:'.length)
        const sep = rest.indexOf(':')
        if (sep > 0) {
          const projectId = rest.slice(0, sep)
          const scriptId = rest.slice(sep + 1)
          const script = state.workspace.projects.find(p => p.id === projectId)?.externalScripts.find(s => s.id === scriptId)
          if (script) shell.openScript(projectId, script)
        }
      }
    }}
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
    onDismissError={() => ssisStudio.clearError()}
    onOpenPackage={shell.openPackage}
    onOpenScript={shell.openScript}
    onDeploy={shell.openDeployModal}
    onCompareGitDiff={shell.openSemanticDiff}
    onCheckBlueprintUpdates={filter => ssisStudio.openBlueprintUpdateModal(filter)}
  />
}

function SsisWorkspaceOverview() {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  const { workspace } = state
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
          {workspace.projects.map(project => <article key={project.id} className={`ssis-project-card state-${project.state}`}>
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
                const entry = project.packages.find(p => p.entryPoint) ?? project.packages[0]!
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
  const state = useServiceSnapshot(ssisStudio)
  const { workspace } = state
  const activeProjId = ssisStudio.activeProjectId()
  const activeProject = workspace.projects.find(p => p.id === activeProjId)
    ?? workspace.projects.find(p => p.state === 'loaded')
    ?? workspace.projects[0]
  const isStandalone = workspace.kind === 'standalone'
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
          })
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
        })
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
  />
}

function SsisProjectParamsPanel(props: IDockviewPanelProps<{ readonly projectId: string; readonly projectName: string }>) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  const dirtyDisposerRef = useRef<{ dispose(): void } | null>(null)
  const revisionRef = useRef(0)

  const handleDirtyChange = useCallback((dirty: boolean, save: () => Promise<boolean>, revision?: number) => {
    dirtyDisposerRef.current?.dispose()
    dirtyDisposerRef.current = null
    const docId = `ssis-params:${props.params.projectId}`
    if (dirty) {
      revisionRef.current = Math.max(revisionRef.current + 1, revision ?? 1)
      dirtyDisposerRef.current = ssisStudio.registerDirtyDocument({
        id: docId,
        name: `${props.params.projectName} — Project.params`,
        projectId: props.params.projectId,
        revision: revisionRef.current
      }, save)
    } else {
      ssisStudio.markDocumentClean(docId)
    }
  }, [props.params.projectId, props.params.projectName, ssisStudio])

  useEffect(() => () => { dirtyDisposerRef.current?.dispose() }, [])

  const livePreviewFromPin = state.envPreviewByProject[props.params.projectId]
  const liveMatrix = state.envMatrixByProject[props.params.projectId]
  const previewColumnId = state.envPreviewColumnByProject[props.params.projectId]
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
    projectId={props.params.projectId}
    projectName={props.params.projectName}
    loadParams={id => ssisStudio.getProjectParams(id)}
    saveParams={input => ssisStudio.saveProjectParams(input)}
    setSecret={input => ssisStudio.setSecret(input)}
    onDirtyChange={handleDirtyChange}
    ssisdbEnvName={livePreview?.envName}
    ssisdbOverrides={livePreview?.overrides}
    ssisdbOverrideStatuses={livePreview?.statuses}
    onOpenEnvMatrix={() => shell.openEnvMatrix(props.params.projectId)}
  />
}

function SsisEnvMatrixPanel(props: IDockviewPanelProps<{ readonly projectId: string; readonly projectName: string }>) {
  const shell = useContext(SsisShellContext)!
  const { connections, documents, longRuns, ssisStudio, workspace: workbenchWorkspace } = useWorkbench()
  const liveConnections = useServiceSnapshot(connections)
  const state = useServiceSnapshot(ssisStudio)
  const project = state.workspace.projects.find(p => p.id === props.params.projectId)
  const projectTrusted = project?.trusted ?? state.workspace.trusted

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
    (projectId: string) => shell.trustWorkspace(projectId),
    [shell]
  )
  const handlePinEnvPreview = useCallback(
    (projectId: string, preview: Parameters<typeof ssisStudio.setProjectEnvPreview>[1]) =>
      ssisStudio.setProjectEnvPreview(projectId, preview),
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
    projectId={props.params.projectId}
    projectName={props.params.projectName}
    trusted={projectTrusted}
    connections={liveConnections}
    cachedMatrix={state.envMatrixByProject[props.params.projectId]}
    activePreviewColumnKey={state.envPreviewColumnByProject[props.params.projectId]}
    onLoadMatrix={handleLoadMatrix}
    onGenerateSyncScript={handleGenerateSyncScript}
    onApplySync={handleApplySync}
    onOpenSqlScript={handleOpenSqlScript}
    onTrustWorkspace={handleTrustWorkspace}
    onPinEnvPreview={handlePinEnvPreview}
    onBeginLongRun={handleBeginLongRun}
  />
}

function SsisVariablesPanel(props: IDockviewPanelProps<{ readonly projectId?: string; readonly packageId: string; readonly packageName: string }>) {
  const { ssisStudio } = useWorkbench()
  const dirtyDisposerRef = useRef<{ dispose(): void } | null>(null)
  const revisionRef = useRef(0)

  const handleDirtyChange = useCallback((dirty: boolean, save: () => Promise<boolean>, revision?: number) => {
    dirtyDisposerRef.current?.dispose()
    dirtyDisposerRef.current = null
    const docId = `ssis-vars:${props.params.packageId}`
    if (dirty) {
      revisionRef.current = Math.max(revisionRef.current + 1, revision ?? 1)
      dirtyDisposerRef.current = ssisStudio.registerDirtyDocument({
        id: docId,
        name: `${props.params.packageName} — Variables`,
        ...(props.params.projectId ? { projectId: props.params.projectId } : {}),
        revision: revisionRef.current
      }, save)
    } else {
      ssisStudio.markDocumentClean(docId)
    }
  }, [props.params.packageId, props.params.packageName, props.params.projectId, ssisStudio])

  useEffect(() => () => { dirtyDisposerRef.current?.dispose() }, [])

  return <VariablesDock
    projectId={props.params.projectId}
    packageId={props.params.packageId}
    packageName={props.params.packageName}
    loadVariables={(projId, pkgId) => ssisStudio.getPackageVariables(projId, pkgId)}
    saveVariables={input => ssisStudio.savePackageVariables(input)}
    evaluateExpression={input => ssisStudio.evaluateExpression(input)}
    onDirtyChange={handleDirtyChange}
  />
}

function SsisSearchPanel(_props: IDockviewPanelProps) {
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  return <SsisSearchDock
    mode={state.searchMode}
    query={state.searchQuery}
    categories={state.searchCategories}
    projectId={state.searchProjectId}
    projects={state.workspace.projects}
    caseSensitive={state.searchCaseSensitive}
    wholeWord={state.searchWholeWord}
    useRegex={state.searchUseRegex}
    symbolKind={state.searchSymbolKind}
    loading={state.searchLoading}
    error={state.searchError}
    result={state.searchResult}
    focusToken={state.searchFocusToken}
    onOptionsChange={patch => ssisStudio.setSearchOptions(patch)}
    onRunSearch={options => { void ssisStudio.runSolutionSearch(options) }}
    onNavigate={match => ssisStudio.navigateToSearchTarget(match.target, match)}
    onFindReferencesForSymbol={(symbol, kind) => { void ssisStudio.runFindAllReferences(symbol, kind) }}
    onClose={() => ssisStudio.closeSearchDock()}
  />
}

function SsisPackagePanel({ params }: IDockviewPanelProps<{ readonly packageId: string; readonly packageName: string; readonly projectId?: string; readonly initialSubTab?: PackageSubTab; readonly navigationRequest?: SsisPackageNavigationRequest }>) {
  return <PackageDesignerTab
    packageId={params.packageId}
    packageName={params.packageName}
    projectId={params.projectId}
    initialSubTab={params.initialSubTab}
    navigationRequest={params.navigationRequest}
  />
}

function SsisPackageTab({ api, params }: IDockviewPanelHeaderProps<{ readonly packageId: string; readonly packageName: string }>) {
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  const dirty = state.dirtyDocuments.some(doc => doc.id === `pkg:${params.packageId}`)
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
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  if (!state.activeScriptSession) return null
  return <ScriptEditorTab
    key={state.activeScriptSession.sessionId}
    session={state.activeScriptSession}
    initialDiagnostics={state.activeScriptDiagnostics}
    initialBuildOutcome={state.activeScriptBuildOutcome}
    onTrustWorkspace={() => shell.trustWorkspace(state.activeScriptSession!.projectId)}
    onClose={shell.closeScript}
  />
}

function SsisScriptTab({ api }: IDockviewPanelHeaderProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  const session = state.activeScriptSession
  const prefix = session ? `ssis-script:${session.sessionId}:` : ''
  const dirty = !!prefix && state.dirtyDocuments.some(doc => doc.id.startsWith(prefix))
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

function SsisSemanticDiffPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const { ssisStudio } = useWorkbench()
  const state = useServiceSnapshot(ssisStudio)
  return <SemanticDiffView
    key={state.semanticDiffSeq}
    workspace={state.workspace}
    initialTarget={state.semanticDiffTarget ?? undefined}
    onGetContext={input => ssisStudio.getDiffContext(input)}
    onListBranchFiles={input => ssisStudio.listBranchDiffFiles(input)}
    onLoadPr={input => ssisStudio.loadPrDiff(input)}
    onPickLocalFile={() => ssisStudio.pickDiffLocalFile()}
    onCompare={input => ssisStudio.computeSemanticDiff(input)}
    onTrustWorkspace={shell.trustWorkspace}
    onUnlockProject={shell.openUnlockModal}
  />
}

const components = {
  ssisExplorer: SsisExplorerPanel,
  ssisStart: SsisStartPanel,
  ssisProjectParams: SsisProjectParamsPanel,
  ssisEnvMatrix: SsisEnvMatrixPanel,
  ssisVariables: SsisVariablesPanel,
  ssisSearch: SsisSearchPanel,
  ssisPackage: SsisPackagePanel,
  ssisScript: SsisScriptPanel,
  ssisSemanticDiff: SsisSemanticDiffPanel
}

const tabComponents = {
  ssisPackageTab: SsisPackageTab,
  ssisScriptTab: SsisScriptTab
}

function syncSinglePanelHeaders(api: DockviewApi): void {
  for (const group of api.groups) {
    const hide = group.panels.length <= 1
    if (group.header.hidden !== hide) {
      group.header.hidden = hide
      group.relayout()
    }
  }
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
  onActiveLayoutChange
}: SsisStudioShellProps) {
  const { theme, connections, platform, ssisStudio, workspace: workbenchWorkspace, operations, longRuns } = useWorkbench()
  const themeType = useServiceSnapshot(theme).active.type
  const liveConnections = useServiceSnapshot(connections)
  const liveConnectionCount = liveConnections.filter(isLiveConnection).length
  const studioState = useServiceSnapshot(ssisStudio)
  const [localNotice, setLocalNotice] = useState('')
  const [dockReady, setDockReady] = useState(false)
  const [exprModalState, setExprModalState] = useState<{
    readonly request: SsisExpressionEditorRequest
    readonly resolve: (result: SsisExpressionEditorResult) => void
  } | null>(null)
  const dockApiRef = useRef<DockviewApi | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const onLayoutRef = useRef(onActiveLayoutChange)
  onLayoutRef.current = onActiveLayoutChange
  const subscriptionRef = useRef<{ dispose(): void } | null>(null)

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
    return studioState.recent
  }, [recentEntries, studioState.recent])

  const recentStartEntries = useMemo<readonly SsisStartRecentEntry[]>(() => {
    if (recentEntries && recentEntries.length > 0) return recentEntries
    return studioState.recent.map(entry => ({
      id: entry.id,
      name: entry.name,
      path: entry.displayPath,
      kind: entry.kind,
      pinned: entry.pinned,
      ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
      ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
    }))
  }, [recentEntries, studioState.recent])

  const statusNotice = studioState.notice || localNotice
  const dismissNotice = useCallback(() => {
    setLocalNotice('')
    ssisStudio.clearNotice()
  }, [ssisStudio])

  const importSsisdbHandler = useCallback(() => {
    if (onImportSsisdb) { onImportSsisdb(); return }
    ssisStudio.openImportModal()
  }, [onImportSsisdb, ssisStudio])

  const workspaceRef = useRef(studioState.workspace)
  workspaceRef.current = studioState.workspace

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
    const api = dockApiRef.current
    if (!api) return
    const panelId = 'ssis-variables-dock'
    const existing = api.getPanel(panelId)
    if (existing) {
      const currentParams = existing.params as { readonly packageId?: string } | undefined
      if (currentParams?.packageId && currentParams.packageId !== packageId) {
        const currentDocId = `ssis-vars:${currentParams.packageId}`
        void ssisStudio.confirmDirtyDocument(currentDocId).then(ok => {
          if (!ok) return
          const panelNow = dockApiRef.current?.getPanel(panelId)
          if (!panelNow) return
          panelNow.api.updateParameters({ projectId, packageId, packageName })
          panelNow.api.setTitle(`Variables — ${packageName}`)
          panelNow.api.setActive()
        })
        return
      }
      existing.api.updateParameters({ projectId, packageId, packageName })
      existing.api.setTitle(`Variables — ${packageName}`)
      existing.api.setActive()
      return
    }
    const refPanel = api.getPanel('ssis-start')
    api.addPanel({
      id: panelId,
      title: `Variables — ${packageName}`,
      component: 'ssisVariables',
      renderer: 'always',
      minimumHeight: 160,
      initialHeight: 230,
      params: { projectId, packageId, packageName },
      ...(refPanel ? { position: { referencePanel: refPanel, direction: 'below' } } : {})
    })
    syncSinglePanelHeaders(api)
  }, [ssisStudio])

  // Wire PR 2A's pluggable Expression Editor hook seam so VariablesDock, PR 2C, and PR 3C-1 open our modal cleanly.
  useEffect(() => registerExpressionEditorHook(request => new Promise<SsisExpressionEditorResult>(resolve => {
    setExprModalState(prev => {
      prev?.resolve({ accepted: false, expression: prev.request.initialExpression })
      return { request, resolve }
    })
  })), [])

  // React to Solution Explorer node selection ONLY when selectedNodeKey changes, so workspace refreshes
  // (e.g. saving Project.params or trusting a folder) never re-open or steal focus back to panels.
  const lastHandledNodeKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const key = studioState.selectedNodeKey
    if (!key) {
      lastHandledNodeKeyRef.current = null
      return
    }
    if (key === lastHandledNodeKeyRef.current) return
    lastHandledNodeKeyRef.current = key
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
          openPackageVariables(projectId, pkg.id, pkg.name)
        }
      } else if (ws.standalonePackage?.id === rest) {
        ssisStudio.openPackage({ id: rest, name: ws.standalonePackage.name })
        openPackageVariables(undefined, rest, ws.standalonePackage.name)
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
  }, [openPackageVariables, openProjectParams, ssisStudio, studioState.selectedNodeKey])

  // Remove stale project params, variables & script panels when the solution closes.
  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    if (studioState.workspace.kind === 'none') {
      lastHandledNodeKeyRef.current = null
      for (const panel of [...api.panels]) {
        if (panel.id.startsWith('ssis-params-') || panel.id.startsWith('ssis-env-matrix-') || panel.id === 'ssis-variables-dock' || panel.id === 'ssis-search-dock' || panel.id === 'ssis-script' || panel.id === 'ssis-semantic-diff') {
          api.removePanel(panel)
        }
      }
      syncSinglePanelHeaders(api)
    }
  }, [studioState.workspace.kind])

  const contextValue = useMemo<SsisShellState>(() => ({
    platform,
    workspace: studioState.workspace,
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
    closeScript: () => { void ssisStudio.closeScript() },
    openDeployModal: projectId => { ssisStudio.openDeployModal(projectId) },
    openSemanticDiff: target => { ssisStudio.openSemanticDiff(target) }
  }), [
    platform,
    studioState.workspace,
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
    ssisStudio
  ])

  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const desiredIds = new Set(studioState.openPackages.map(pkg => `ssis-pkg-${pkg.id}`))
    // Close panels whose package is no longer open
    for (const panel of [...api.panels]) {
      if (panel.id.startsWith('ssis-pkg-') && !desiredIds.has(panel.id)) {
        panel.api.close()
      }
    }
    // Open panels for newly opened packages
    for (const pkg of studioState.openPackages) {
      const panelId = `ssis-pkg-${pkg.id}`
      if (!api.getPanel(panelId)) {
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
      }
    }
    if (studioState.activePackageId) {
      api.getPanel(`ssis-pkg-${studioState.activePackageId}`)?.api.setActive()
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, studioState.openPackages, studioState.activePackageId])

  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const session = studioState.activeScriptSession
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
  }, [dockReady, studioState.activeScriptSession])

  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const existing = api.getPanel('ssis-semantic-diff')
    if (!studioState.semanticDiffOpen) {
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
        renderer: 'always',
        ...(ref ? { position: { referencePanel: ref.id, direction: 'within' } } : {})
      })
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, studioState.semanticDiffOpen, studioState.semanticDiffSeq])

  useEffect(() => {
    const api = dockApiRef.current
    if (!api) return
    const existing = api.getPanel('ssis-search-dock')
    if (!studioState.searchDockOpen) {
      if (existing) existing.api.close()
      syncSinglePanelHeaders(api)
      return
    }
    const title = studioState.searchMode === 'references' ? 'Find All References' : 'Find in Solution'
    if (existing) {
      existing.api.setTitle(title)
      existing.api.setActive()
    } else {
      const varsPanel = api.getPanel('ssis-variables-dock')
      const refPanel = api.getPanel('ssis-start')
      api.addPanel({
        id: 'ssis-search-dock',
        title,
        component: 'ssisSearch',
        renderer: 'always',
        minimumHeight: 180,
        initialHeight: 260,
        ...(varsPanel
          ? { position: { referencePanel: varsPanel, direction: 'within' } }
          : refPanel
            ? { position: { referencePanel: refPanel, direction: 'below' } }
            : {})
      })
    }
    syncSinglePanelHeaders(api)
  }, [dockReady, studioState.searchDockOpen, studioState.searchMode])

  // Jump-to-target navigation triggered from SsisSearchDock or Ctrl+Q workbench.search (PR 7C).
  const lastNavSeqRef = useRef(0)
  useEffect(() => {
    const nav = studioState.pendingNavigationTarget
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
        ssisStudio.selectNode(matchedConn ? `conn:${target.projectId}:${matchedConn.id}` : `project:${target.projectId}:connections`)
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
  }, [openPackageVariables, openProjectParams, ssisStudio, studioState.pendingNavigationTarget])

  useEffect(() => () => { subscriptionRef.current?.dispose() }, [])

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api
    dockApiRef.current = api
    subscriptionRef.current?.dispose()
    api.addPanel({ id: 'ssis-start', title: 'Start Page', component: 'ssisStart', renderer: 'always', minimumWidth: 360, minimumHeight: 200 })
    api.addPanel({
      id: 'ssis-explorer',
      title: 'Solution Explorer',
      component: 'ssisExplorer',
      renderer: 'always',
      minimumWidth: 220,
      maximumWidth: 440,
      initialWidth: 274,
      position: { referencePanel: 'ssis-start', direction: 'left' }
    })
    syncSinglePanelHeaders(api)
    const removed = api.onDidRemovePanel(panel => {
      if (panel.id.startsWith('ssis-pkg-')) {
        ssisStudio.closePackage(panel.id.slice('ssis-pkg-'.length))
      } else if (panel.id === 'ssis-script' && ssisStudio.getSnapshot().activeScriptSession) {
        void ssisStudio.closeScript()
      } else if (panel.id === 'ssis-search-dock' && ssisStudio.getSnapshot().searchDockOpen) {
        ssisStudio.closeSearchDock()
      } else if (panel.id === 'ssis-semantic-diff' && ssisStudio.getSnapshot().semanticDiffOpen) {
        ssisStudio.closeSemanticDiff()
      }
    })
    const layout = api.onDidLayoutChange(() => {
      if (!activeRef.current || api.width <= 0 || api.height <= 0) return
      syncSinglePanelHeaders(api)
      onLayoutRef.current?.()
    })
    subscriptionRef.current = { dispose: () => { removed.dispose(); layout.dispose() } }
    setDockReady(true)
  }, [ssisStudio])

  const unlockProject = studioState.unlockModalProjectId
    ? studioState.workspace.projects.find(project => project.id === studioState.unlockModalProjectId)
    : undefined
  const otherLockedCount = unlockProject
    ? studioState.workspace.projects.filter(project => project.id !== unlockProject.id && project.state === 'locked').length
    : 0

  return <SsisShellContext.Provider value={contextValue}>
    <div className="ssis-studio-shell">
      <DockviewReact
        className="dock-workbench ssis-dock"
        theme={dockThemes[themeType]}
        components={components}
        tabComponents={tabComponents}
        defaultRenderer="always"
        disableFloatingGroups
        dndStrategy="pointer"
        proportionalLayout={false}
        onReady={onReady}
      />
      {unlockProject && <UnlockModal
        project={unlockProject}
        otherLockedCount={otherLockedCount}
        vaultAvailable={studioState.workspace.vaultAvailable}
        vaultReason={studioState.workspace.vaultReason}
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
      {studioState.vaultModalOpen && <VaultModal
        vault={studioState.vault}
        busy={studioState.busy}
        onForget={entryId => ssisStudio.forgetProjectPassword(entryId)}
        onForgetAll={() => ssisStudio.clearVault()}
        onClose={() => ssisStudio.closeVaultModal()}
      />}
      {studioState.newProjectModalOpen && <NewProjectModal
        initialMode={studioState.newProjectMode}
        canAddToSolution={studioState.workspace.kind === 'solution'}
        openSolutionName={studioState.workspace.kind === 'solution' ? studioState.workspace.name : undefined}
        vaultAvailable={studioState.workspace.vaultAvailable}
        onPickFolder={() => ssisStudio.pickProjectFolder()}
        onCreate={async input => { await ssisStudio.createProject(input) }}
        onClose={() => ssisStudio.closeNewProjectModal()}
      />}
      {studioState.connectionEditor && (() => {
        const editor = studioState.connectionEditor
        const isStandalone = studioState.workspace.kind === 'standalone'
        const editorProject = studioState.workspace.projects.find(p => p.id === editor.projectId) ?? {
          id: editor.projectId,
          name: studioState.workspace.name,
          projectKey: editor.projectId,
          relativePath: studioState.workspace.standalonePackage?.relativePath ?? '',
          isExternal: false,
          trusted: studioState.workspace.trusted,
          state: 'loaded' as const,
          vaultUnlocked: false,
          startup: true,
          deploymentModel: 'Package' as const,
          targetServerVersion: 'SQLServer2022' as const,
          protectionLevel: studioState.workspace.standalonePackage?.protectionLevel ?? 'DontSaveSensitive',
          requiresPassword: false,
          hasProjectParams: false,
          projectParamCount: 0,
          sensitiveParamCount: 0,
          packages: studioState.workspace.standalonePackage ? [studioState.workspace.standalonePackage] : [],
          connectionManagers: [],
          externalScripts: [],
          variaLayouts: []
        }
        return <ConnectionManagerEditor
          mode={editor.mode}
          project={editorProject}
          isStandalone={isStandalone}
          standalonePackage={studioState.workspace.standalonePackage}
          initialScope={editor.initialScope}
          initialConnection={editor.connection}
          trusted={isStandalone ? studioState.workspace.trusted : editorProject.trusted}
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
      {studioState.winFormsSession && <WinFormsOverlay
        session={studioState.winFormsSession}
        onBringToFront={() => ssisStudio.bringWinFormsToFront()}
        onForceClose={() => ssisStudio.forceCloseWinFormsHost()}
      />}
      {studioState.deployModalOpen && <DeployModal
        projects={studioState.workspace.projects}
        initialProjectId={studioState.deployModalProjectId ?? undefined}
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
      {studioState.importModalOpen && <ImportSsisdbModal
        connections={liveConnections}
        onListCatalog={input => ssisStudio.listCatalog(input)}
        onPickIspacFile={() => ssisStudio.pickIspacFile()}
        onPickFolder={() => ssisStudio.pickProjectFolder()}
        onImport={input => ssisStudio.importProject(input)}
        onCancelRequest={reqId => ssisStudio.cancelRequest(reqId)}
        onClose={() => ssisStudio.closeImportModal()}
      />}
      {studioState.blueprintUpdateModalOpen && <BlueprintUpdateModal
        initialFilter={studioState.blueprintUpdateFilter ?? undefined}
        connectionsByProject={studioState.connectionsByProject}
        onCheckUpdates={input => ssisStudio.checkBlueprintUpdates(input)}
        onPreviewReapply={input => ssisStudio.previewBlueprintReapply(input)}
        onReapply={input => ssisStudio.reapplyBlueprint(input)}
        onClose={() => ssisStudio.closeBlueprintUpdateModal()}
      />}
      {studioState.remoteHostsModalOpen && <RemoteHostsModal
        snapshot={studioState.remoteHosts}
        busy={studioState.busy}
        onRefresh={() => ssisStudio.refreshRemoteHosts().then(() => {})}
        onPair={input => ssisStudio.pairRemoteHost(input)}
        onTest={hostId => ssisStudio.testRemoteHost(hostId)}
        onProbe={hostId => ssisStudio.probeRemoteHost(hostId)}
        onRenew={hostId => ssisStudio.renewRemoteHostCert(hostId)}
        onRemove={hostId => ssisStudio.removeRemoteHost(hostId)}
        onClose={() => ssisStudio.closeRemoteHostsModal()}
      />}
      {studioState.pluginsModalOpen && <PluginManagerModal
        snapshot={studioState.plugins}
        busy={studioState.busy}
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
      {studioState.remoteExtensionEditor && <RemoteExtensionEditorModal
        key={`${studioState.remoteExtensionEditor.data.targetId}:${studioState.remoteExtensionEditor.data.inspect.targetKind}:${studioState.remoteExtensionEditor.data.inspect.targetName}`}
        data={studioState.remoteExtensionEditor.data}
        busy={studioState.busy}
        onApply={updates => ssisStudio.applyRemoteExtensionUpdates(updates)}
        onOpenNativeWinForms={mode => { void ssisStudio.openRemoteWinFormsFromExtension(mode) }}
        onClose={() => ssisStudio.closeRemoteExtensionEditor()}
      />}
      {studioState.remoteWinFormsSession && <RemoteWinFormsModal
        session={studioState.remoteWinFormsSession}
        onSendInput={cmd => ssisStudio.sendRemoteWinFormsInput(cmd)}
        onClipboard={input => ssisStudio.remoteWinFormsClipboard(input)}
        onResize={input => ssisStudio.resizeRemoteWinForms(input)}
        onSwitchMode={mode => { void ssisStudio.switchRemoteWinFormsMode(mode) }}
        onCancel={() => ssisStudio.cancelRemoteWinFormsSession()}
        onClose={() => ssisStudio.closeRemoteWinFormsModal()}
      />}
    </div>
  </SsisShellContext.Provider>
}
