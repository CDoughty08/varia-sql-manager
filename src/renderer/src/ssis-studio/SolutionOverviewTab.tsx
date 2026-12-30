import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { IconId } from '../../../shared/icons'
import { gitDiffTitle } from '../../../shared/page-title'
import type { SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import { useConnectionAccent, useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import Tile from '../kit/Tile'
import ConnectionManagersTray from './ConnectionManagersTray'
import { activeWorkspacesFromSnapshot, solutionById, solutionDisplayName } from './services/workspace-collection'
import type { SsisSolutionAppearanceTarget } from './services/types'
import { sortSsisByName } from './sort'
import { solutionIcon } from './solution-icon'

export interface SolutionOverviewTabProps {
  readonly solutionId?: string
  readonly onCloseSolution: (solutionId?: string) => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onOpenUnlockModal: (projectId: string) => void
  readonly onSetStartupProject: (projectId: string) => void
  readonly onTrustWorkspace: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly onManageVault: () => void
  readonly onOpenProjectParams: (projectId: string) => void
  readonly onOpenEnvMatrix: (projectId: string) => void
  readonly onOpenConnections: (projectId?: string, solutionId?: string) => void
  readonly onOpenPackageVariables: (projectId: string | undefined, packageId: string, packageName: string) => void
  readonly onOpenPackage: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenDeployModal: (projectId?: string, solutionId?: string) => void
  readonly onOpenSemanticDiff: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string; readonly solutionId?: string }) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
}

const hostStatusText = (status: string) => status.charAt(0).toUpperCase() + status.slice(1)

function formatTargetVersion(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

/**
 * One project of the solution. Every state draws the same buttons, disabled with the reason where they do not apply, so
 * loading, unlocking or unloading a project neither adds nor removes one.
 */
function ProjectCard({
  project,
  busy,
  onFocusLost,
  onLoadProject,
  onUnloadProject,
  onOpenUnlockModal,
  onSetStartupProject,
  onTrustWorkspace,
  onOpenProjectParams,
  onOpenEnvMatrix,
  onOpenConnections,
  onOpenPackageVariables,
  onOpenPackage,
  onOpenDeployModal
}: {
  readonly project: SsisProjectSummary
  readonly busy: boolean
  /** Called with a pressed button that its own action disables or removes. */
  readonly onFocusLost: (pressed: HTMLElement) => void
} & Pick<SolutionOverviewTabProps, 'onLoadProject' | 'onUnloadProject' | 'onOpenUnlockModal' | 'onSetStartupProject' | 'onTrustWorkspace'
  | 'onOpenProjectParams' | 'onOpenEnvMatrix' | 'onOpenConnections' | 'onOpenPackageVariables' | 'onOpenPackage' | 'onOpenDeployModal'>) {
  const loaded = project.state === 'loaded'
  const locked = project.state === 'locked'
  const failed = project.state === 'error'
  const unavailable = loaded ? undefined
    : locked ? 'Unlock this project first.'
      : project.state === 'unloaded' ? 'Load this project first.' : 'This project could not be loaded.'
  const packages = sortSsisByName(project.packages)
  const entry = packages.find(p => p.entryPoint) ?? packages[0]
  const entryUnavailable = unavailable ?? (entry ? undefined : 'This project has no packages.')
  const meta = `${project.deploymentModel} model · ${project.protectionLevel}${loaded
    ? ` · ${project.packages.length} ${project.packages.length === 1 ? 'package' : 'packages'} · ${project.connectionManagers.length} ${project.connectionManagers.length === 1 ? 'connection' : 'connections'} · ${project.projectParamCount} ${project.projectParamCount === 1 ? 'param' : 'params'}`
    : ''}`
  const action = (icon: IconId, label: string, reason: string | undefined, run: () => void) => <button
    type="button"
    className="ui-button"
    data-control-variant="secondary"
    disabled={busy || reason !== undefined}
    title={reason}
    onClick={run}
  >
    <Icon name={icon} />
    <span>{label}</span>
  </button>

  return <article className={`ssis-project-card state-${project.state}`}>
    <div className="ssis-project-card-top">
      <div className="ssis-project-card-name">
        <span className={`ssis-tree-ico state-${project.state}`} aria-hidden="true">
          <Icon name={locked ? 'lock' : project.state === 'unloaded' ? 'circle-slash' : project.state === 'error' ? 'warning' : 'ssis-project'} />
        </span>
        <strong title={project.name}>{project.name}</strong>
        {project.startup && <span className="ssis-pill accent">Startup</span>}
        {project.vaultUnlocked && loaded && <span className="ssis-pill ok"><Icon name="key" />Vault</span>}
        {locked && <span className="ssis-pill warn"><Icon name="lock" />Locked</span>}
        {project.state === 'unloaded' && <span className="ssis-pill neutral">Unloaded</span>}
        {loaded && !project.vaultUnlocked && <span className="ssis-pill info">Loaded</span>}
      </div>
      <span className="ssis-pill neutral">{formatTargetVersion(project.targetServerVersion)}</span>
    </div>
    <p className="ssis-project-card-meta" title={meta}>{meta}</p>
    {project.error && <p className="ssis-project-card-error">{project.error}</p>}
    <div className="ssis-project-card-actions">
      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={busy || loaded || failed}
        title={loaded ? 'This project is loaded.' : failed ? unavailable : undefined}
        onClick={event => {
          onFocusLost(event.currentTarget)
          if (locked) onOpenUnlockModal(project.id)
          else onLoadProject(project.id)
        }}
      >
        <Icon name={locked ? 'unlock' : 'refresh'} />
        <span>{locked ? 'Unlock Project…' : 'Load Project'}</span>
      </button>
      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={busy || !(loaded || locked)}
        title={loaded || locked ? undefined : failed ? unavailable : 'This project is not loaded.'}
        onClick={event => { onFocusLost(event.currentTarget); onUnloadProject(project.id) }}
      >
        <Icon name="circle-slash" />
        <span>Unload</span>
      </button>
      {action('ssis-controlflow', loaded && entry ? `Open ${entry.name}` : 'Open Package', entryUnavailable, () => {
        if (entry) onOpenPackage({ id: entry.id, name: entry.name, projectId: project.id })
      })}
      {action('ssis-parameters', 'Project.params', unavailable ?? (project.hasProjectParams ? undefined : 'This project has no Project.params file.'), () => onOpenProjectParams(project.id))}
      {action('ssis-environment', 'Env Matrix', unavailable, () => onOpenEnvMatrix(project.id))}
      {action('plug', 'Connections', unavailable, () => onOpenConnections(project.id))}
      {action('ssis-expression', 'Variables', entryUnavailable, () => {
        if (entry) onOpenPackageVariables(project.id, entry.id, entry.name)
      })}
      {action('ssis-deploy', 'Build & Deploy…', unavailable, () => onOpenDeployModal(project.id))}
      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={busy || !loaded || project.startup}
        title={unavailable ?? (project.startup ? 'This is the startup project.' : undefined)}
        onClick={event => { onFocusLost(event.currentTarget); onSetStartupProject(project.id) }}
      >
        <Icon name="target" />
        <span>Set as Startup</span>
      </button>
      {project.isExternal && !project.trusted && <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => onTrustWorkspace(project.id)}>
        <Icon name="workspace-trusted" />
        <span>Trust External Folder</span>
      </button>}
    </div>
  </article>
}

/**
 * Normal closeable Solution Overview document tab inside `WorkbenchEditorArea`,
 * pairing solution summary & project cards with a collapsible `ConnectionManagersTray`.
 */
export default function SolutionOverviewTab({
  solutionId,
  onCloseSolution,
  onLoadProject,
  onUnloadProject,
  onOpenUnlockModal,
  onSetStartupProject,
  onTrustWorkspace,
  onManageVault,
  onOpenProjectParams,
  onOpenEnvMatrix,
  onOpenConnections,
  onOpenPackageVariables,
  onOpenPackage,
  onOpenDeployModal,
  onOpenSemanticDiff,
  onEditAppearance,
  onToggleFavorite
}: SolutionOverviewTabProps) {
  const { platform, ssisStudio, ssisDocuments } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => {
    const activeList = activeWorkspacesFromSnapshot(s)
    return (solutionId ? solutionById(activeList, solutionId) : undefined) ?? s.workspace
  })
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const connectionsLoading = useServiceSelector(ssisStudio, s => s.connectionsLoading)
  const testResults = useServiceSelector(ssisStudio, s => s.testResults)
  const testingConnectionIds = useServiceSelector(ssisStudio, s => s.testingConnectionIds)
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const [trayCollapsed, setTrayCollapsed] = useState(false)
  const accent = useConnectionAccent(workspace.color)
  const displayName = solutionDisplayName(workspace)
  const solId = workspace.solutionId

  const lockedCount = workspace.projects.filter(p => p.state === 'locked').length
  const loadedCount = workspace.projects.filter(p => p.state === 'loaded').length
  const vaultedCount = workspace.projects.filter(p => p.vaultUnlocked).length

  const activeProjId = ssisStudio.activeProjectId()
  const shownProjectId = useRef<string | undefined>(undefined)
  // With no project loaded, the tray stays on the one it showed instead of jumping to another.
  const activeProject = workspace.projects.find(p => p.id === activeProjId)
    ?? workspace.projects.find(p => p.state === 'loaded')
    ?? workspace.projects.find(p => p.id === shownProjectId.current)
    ?? workspace.projects[0]
  useEffect(() => { shownProjectId.current = activeProject?.id })

  // A pressed button is disabled while its action runs, and may stay so after it: focus then returns to it, else to its card.
  const pressedRef = useRef<{ readonly button: HTMLElement; readonly card: Element | null } | null>(null)
  const rememberPressed = useCallback((button: HTMLElement) => { pressedRef.current = { button, card: button.closest('.ssis-project-card') } }, [])
  useEffect(() => {
    const pressed = pressedRef.current
    if (busy || !pressed) return
    pressedRef.current = null
    const active = pressed.button.ownerDocument.activeElement
    if (active && active !== pressed.button.ownerDocument.body && active !== pressed.button) return
    const target = pressed.button.isConnected && !pressed.button.matches(':disabled')
      ? pressed.button
      : pressed.card?.querySelector<HTMLElement>('button:not(:disabled)')
    target?.focus()
  }, [busy, workspace.projects])
  const isStandalone = workspace.kind === 'standalone'
  const showActiveProjectLabel = !isStandalone && workspace.projects.length > 1 ? activeProject?.name : undefined
  const connectionProjectId = isStandalone
    ? (workspace.standalonePackage?.id ?? workspace.solutionId ?? '')
    : (activeProject?.id ?? '')
  const connectionsPending = connectionsLoading && connectionsByProject[connectionProjectId] === undefined
  const connections = connectionProjectId && (isStandalone || activeProject?.state === 'loaded') ? (connectionsByProject[connectionProjectId] ?? []) : []
  const testingSet = useMemo(() => new Set(testingConnectionIds), [testingConnectionIds])
  const trayUnavailable = !isStandalone && activeProject && activeProject.state !== 'loaded'
    ? activeProject.state === 'error'
      ? `${activeProject.name} could not be loaded.`
      : `${activeProject.state === 'locked' ? 'Unlock' : 'Load'} ${activeProject.name} to see its connection managers.`
    : undefined
  const needsLoadedProject = loadedCount > 0 ? undefined : 'Load a project first.'
  const projectTrusted = isStandalone ? workspace.trusted : (activeProject?.trusted ?? workspace.trusted)

  return <div className="ssis-center-stack">
    <div className="ssis-center-main">
      <main className="ssis-start-page ssis-workspace-overview" aria-label="SSIS Solution Overview">
        <div className="ssis-start-inner">
          <header className="ssis-overview-header">
            {accent && <span className="ssis-overview-stripe" aria-hidden="true" style={{ background: accent }} />}
            <div className="ssis-start-hero">
              <div className="ssis-start-hero-icon" aria-hidden="true">
                <Icon name={solutionIcon(workspace.kind)} />
              </div>
              <div className="ssis-start-hero-copy">
                <div className="ssis-overview-title-row">
                  {accent && <span className="ssis-sol-color-dot lg" style={{ background: accent }} aria-hidden="true" />}
                  <h1>{displayName}</h1>
                  {workspace.alias && workspace.alias.trim() && workspace.alias.trim() !== workspace.name && (
                    <span className="ssis-pill neutral" title={`Original file: ${workspace.name}`}>{workspace.name}</span>
                  )}
                  {workspace.format && <span className="ssis-pill neutral">.{workspace.format}</span>}
                </div>
                <p className="ssis-overview-location">{workspace.displayLocation}</p>
              </div>
            </div>
            <div className="ssis-overview-actions">
              {solId && onToggleFavorite && <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={busy}
                aria-pressed={Boolean(workspace.favorite)}
                title={workspace.favorite ? 'Remove from Favorites' : 'Add to Favorites'}
                onClick={event => {
                  rememberPressed(event.currentTarget)
                  onToggleFavorite({ solutionId: solId, favorite: !workspace.favorite })
                }}
              >
                <Icon name={workspace.favorite ? 'star-full' : 'star-empty'} />
                <span>Favorite</span>
              </button>}
              {solId && onEditAppearance && <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={busy}
                onClick={() => onEditAppearance({
                  solutionId: solId,
                  name: workspace.name,
                  displayLocation: workspace.displayLocation,
                  alias: workspace.alias,
                  color: workspace.color,
                  favorite: workspace.favorite
                })}
              >
                <Icon name="symbol-color" />
                <span>Color &amp; Alias…</span>
              </button>}
              {workspace.kind === 'solution' && <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => ssisStudio.openNewProjectModal('addToSolution', solId)}>
                <Icon name="add" />
                <span>Add Project…</span>
              </button>}
              {!isStandalone && <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy || loadedCount === 0} title={needsLoadedProject} onClick={() => ssisStudio.openSearchDock({ mode: 'search', solutionId: solId })}>
                <Icon name="search" />
                <span>Find in Solution</span>
              </button>}
              <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => onOpenSemanticDiff(solId ? { solutionId: solId } : undefined)}>
                <Icon name="git-compare" />
                <span>{gitDiffTitle}…</span>
              </button>
              {!isStandalone && <button
                type="button"
                className={`ui-button${workspace.trusted ? ' primary' : ''}`}
                {...(workspace.trusted ? {} : { 'data-control-variant': 'secondary' })}
                disabled={busy || loadedCount === 0}
                title={needsLoadedProject}
                onClick={() => onOpenDeployModal(undefined, solId)}
              >
                <Icon name="ssis-deploy" />
                <span>Build &amp; Deploy…</span>
              </button>}
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={onManageVault}>
                <Icon name="key" />
                <span>Saved Passwords</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openRemoteHostsModal()}>
                <Icon name="remote" />
                <span>Remote Execution Hosts…</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => ssisStudio.openPluginsModal(solId)}>
                <Icon name="package" />
                <span>Plugins…</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => onCloseSolution(solId)}>
                <Icon name="close" />
                <span>Close Solution</span>
              </button>
            </div>
          </header>

          <section className="ssis-overview-metrics" aria-label="Solution summary">
            <Tile caption="Projects" value={String(workspace.projects.length)} context={workspace.projects.length === 0 ? 'No projects' : `${loadedCount} of ${workspace.projects.length} loaded${lockedCount > 0 ? ` · ${lockedCount} locked` : ''}`} />
            <Tile caption="Vault auto-unlock" value={String(vaultedCount)} context={workspace.vaultAvailable ? 'OS credential store active' : 'Session memory only'} />
            <Tile
              caption="Workspace trust"
              value={workspace.trusted ? 'Trusted' : 'Restricted'}
              context={workspace.trusted ? 'Build, scripts & runs allowed' : 'Metadata-only inspection'}
              tone={workspace.trusted ? undefined : 'warning'}
              toneText={workspace.trusted ? undefined : 'Restricted Mode'}
            >
              {!workspace.trusted && <div className="ssis-trust-tile-actions">
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  data-control-size="dense"
                  disabled={busy}
                  onClick={() => onTrustWorkspace(solId ? { solutionId: solId } : undefined)}
                >
                  <Icon name="workspace-trusted" />
                  <span>Trust Folder</span>
                </button>
              </div>}
            </Tile>
            <Tile caption="Runtime host" value={platform === 'win32' ? hostStatusText(workspace.hostState.status) : 'Core'} context={platform === 'win32' ? 'Varia.SsisHost (net48 x64)' : 'Varia.Ssis.Core (net11)'} />
          </section>

          {workspace.kind === 'standalone' && workspace.standalonePackage ? <section className="ssis-start-section" aria-label="Standalone package">
            <div className="ssis-section-header">
              <h2>Standalone Package</h2>
            </div>
            <div className="ssis-project-cards">
              <article className="ssis-project-card">
                <div className="ssis-project-card-top">
                  <div className="ssis-project-card-name">
                    <Icon name="ssis-package" />
                    <strong title={workspace.standalonePackage.name}>{workspace.standalonePackage.name}</strong>
                    <span className="ssis-pill info">{workspace.standalonePackage.protectionLevel}</span>
                  </div>
                </div>
                <p className="ssis-project-card-meta">
                  {workspace.standalonePackage.executableCount} control flow executables · {workspace.standalonePackage.hasLayoutSidecar ? 'Has .varia.json sidecar' : 'Canonical XML layout'}
                </p>
                <div className="ssis-project-card-actions">
                  <button type="button" className="ui-button primary" onClick={() => onOpenPackage({ id: workspace.standalonePackage!.id, name: workspace.standalonePackage!.name })}>
                    <Icon name="ssis-controlflow" />
                    <span>Open Control Flow Designer</span>
                  </button>
                  <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onOpenPackageVariables(undefined, workspace.standalonePackage!.id, workspace.standalonePackage!.name)}>
                    <Icon name="ssis-expression" />
                    <span>Variables</span>
                  </button>
                  <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onOpenConnections(connectionProjectId || undefined)}>
                    <Icon name="plug" />
                    <span>Connection Managers</span>
                  </button>
                </div>
              </article>
            </div>
          </section> : <section className="ssis-start-section" aria-label="Projects in solution">
            <div className="ssis-section-header">
              <h2>Solution Projects</h2>
            </div>
            <div className="ssis-project-cards">
              {sortSsisByName(workspace.projects).map(project => <ProjectCard
                key={project.id}
                project={project}
                busy={busy}
                onFocusLost={rememberPressed}
                onLoadProject={onLoadProject}
                onUnloadProject={onUnloadProject}
                onOpenUnlockModal={onOpenUnlockModal}
                onSetStartupProject={onSetStartupProject}
                onTrustWorkspace={onTrustWorkspace}
                onOpenProjectParams={onOpenProjectParams}
                onOpenEnvMatrix={onOpenEnvMatrix}
                onOpenConnections={onOpenConnections}
                onOpenPackageVariables={onOpenPackageVariables}
                onOpenPackage={onOpenPackage}
                onOpenDeployModal={onOpenDeployModal}
              />)}
            </div>
          </section>}
        </div>
      </main>
    </div>

    <ConnectionManagersTray
      projectName={showActiveProjectLabel}
      connections={connections}
      extensions={extensions}
      testResults={testResults}
      testingIds={testingSet}
      trusted={projectTrusted}
      loading={connectionsPending && !trayUnavailable}
      unavailable={trayUnavailable}
      collapsed={trayCollapsed}
      onToggleCollapse={() => setTrayCollapsed(prev => !prev)}
      onOpenStudioTab={() => onOpenConnections(connectionProjectId || undefined)}
      onNewConnection={() => {
        if (connectionProjectId) {
          ssisStudio.openConnectionEditor({
            mode: 'create',
            projectId: connectionProjectId,
            initialScope: isStandalone ? 'package' : 'project'
          })
        }
      }}
      onSelectConnection={conn => ssisDocuments.properties.select({
        kind: 'connection',
        projectId: conn.projectId,
        connectionId: conn.id,
        connectionName: conn.name,
        ...(conn.packageId ? { packageId: conn.packageId } : {})
      })}
      onInspectConnection={conn => ssisDocuments.properties.open({
        kind: 'connection',
        projectId: conn.projectId,
        connectionId: conn.id,
        connectionName: conn.name,
        ...(conn.packageId ? { packageId: conn.packageId } : {})
      })}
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
