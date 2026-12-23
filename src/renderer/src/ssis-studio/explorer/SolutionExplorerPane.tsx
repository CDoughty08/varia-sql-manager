import { useMemo, useState } from 'react'
import type {
  SsisHostStatusView,
  SsisRecentView,
  SsisScriptNode,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../../shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import type { Platform } from '../../../../shared/commands/keybindings'
import type { IconId } from '../../../../shared/icons'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import PaneMenuButton from '../../PaneMenuButton'
import { allProjectsOf, solutionDisplayName } from '../services/workspace-collection'
import type { SsisSolutionAppearanceTarget } from '../services/types'
import TrustBanner from '../TrustBanner'
import SolutionFavoritesBand from './SolutionFavoritesBand'
import SolutionTree from './SolutionTree'

export interface SolutionExplorerProps {
  readonly platform: Platform
  readonly workspace: SsisWorkspaceSnapshot
  readonly workspaces?: readonly SsisWorkspaceSnapshot[]
  readonly activeSolutionId?: string | null
  readonly sharedScriptsBySolution?: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>>
  readonly blueprintsBySolution?: Readonly<Record<string, readonly SsisBlueprintSummaryView[]>>
  readonly recent: readonly SsisRecentView[]
  readonly vault: SsisVaultListResult
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly busy: boolean
  readonly restoringWorkspaceName?: string | null
  readonly error: string
  readonly onFilterChange: (value: string) => void
  readonly onSelectNode: (key: string) => void
  readonly onOpenNode?: (key: string) => void
  readonly onOpenSolution: () => void
  readonly onNewProject: (solutionId?: string) => void
  readonly onImportSsisdb: () => void
  readonly onOpenRecent: (id: string) => void
  readonly onCloseSolution: (solutionId?: string) => void
  readonly onSetActiveSolution?: (solutionId: string) => void
  readonly onOpenOverview?: (solutionId?: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onUnlockProject: (projectId: string) => void
  readonly onTrustWorkspace: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly onManageVault: () => void
  readonly onDismissError: () => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenScript?: (projectId: string, script: SsisScriptNode) => void
  readonly onDeploy?: (projectId?: string, solutionId?: string) => void
  readonly onCompareGitDiff?: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string; readonly solutionId?: string }) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly onOpenSharedScript?: (entry: SsisSharedScriptIndexEntry) => void
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly onDeleteBlueprint?: (name: string, solutionId?: string) => void
  readonly onCheckBlueprintUpdates?: (filter?: { readonly packageId?: string; readonly blueprintName?: string; readonly solutionId?: string }) => void
}

function hostFooterText(platform: Platform, hostState: SsisHostStatusView): { readonly label: string; readonly meta: string } {
  if (platform !== 'win32' || !hostState.supported) {
    return { label: 'Varia.Ssis.Core · Ready', meta: 'net11' }
  }
  const statusLabel = hostState.status === 'ready'
    ? 'Ready'
    : hostState.status === 'starting'
      ? 'Starting'
      : hostState.status === 'failed'
        ? 'Unavailable'
        : 'Standby'
  const meta = hostState.installedBands?.length
    ? `v${hostState.installedBands.join('/')}`
    : hostState.status === 'standby'
      ? '0 MB'
      : 'net48'
  return { label: `Varia.SsisHost · ${statusLabel}`, meta }
}

function recentIcon(kind: SsisRecentView['kind']): IconId {
  if (kind === 'sln' || kind === 'slnx') return 'ssis-solution'
  if (kind === 'dtproj') return 'ssis-package'
  return 'file-code'
}

/**
 * Calm Pro Multi-Root Solution Explorer for SSIS Studio aligned with SQL Workbench's `ExplorerPane`:
 * shared `.explorer-header.pane-header`, `.pane-title`, `PaneMenuButton`, collapsible Favorites pinned band,
 * filter bar, multi-root ARIA `SolutionTree`, and shared `.explorer-footer`.
 */
export default function SolutionExplorerPane({
  platform,
  workspace,
  workspaces: workspacesProp,
  activeSolutionId,
  sharedScriptsBySolution,
  blueprintsBySolution,
  recent,
  vault,
  filter,
  selectedNodeKey,
  busy,
  restoringWorkspaceName,
  error,
  onFilterChange,
  onSelectNode,
  onOpenNode,
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenRecent,
  onCloseSolution,
  onSetActiveSolution,
  onOpenOverview,
  onEditAppearance,
  onToggleFavorite,
  onLoadProject,
  onUnloadProject,
  onUnlockProject,
  onTrustWorkspace,
  onManageVault,
  onDismissError,
  onOpenPackage,
  onOpenScript,
  onDeploy,
  onCompareGitDiff,
  sharedScripts,
  onOpenSharedScript,
  blueprints,
  onInsertBlueprint,
  onDeleteBlueprint,
  onCheckBlueprintUpdates
}: SolutionExplorerProps) {
  const workbench = useOptionalWorkbench()
  const [collapseSeq, setCollapseSeq] = useState(0)

  const openWorkspaces = useMemo<readonly SsisWorkspaceSnapshot[]>(() => {
    if (workspacesProp && workspacesProp.length > 0) return workspacesProp.filter(w => w.kind !== 'none')
    return workspace.kind !== 'none' ? [workspace] : []
  }, [workspacesProp, workspace])

  const hasWorkspace = openWorkspaces.length > 0
  const allProjects = useMemo(() => allProjectsOf(openWorkspaces), [openWorkspaces])
  const lockedProjects = useMemo(() => allProjects.filter(project => project.state === 'locked'), [allProjects])
  const untrustedWorkspace = useMemo(
    () => (activeSolutionId ? openWorkspaces.find(w => w.solutionId === activeSolutionId && !w.trusted) : undefined)
      ?? openWorkspaces.find(w => !w.trusted),
    [openWorkspaces, activeSolutionId]
  )
  const footer = hostFooterText(platform, workspace.hostState)

  const secondaryTools = <div className="explorer-toolbar explorer-inline-toolbar ssis-pane-actions" role="toolbar" aria-label="Solution Explorer actions">
    <button type="button" className="icon-button" title="Import from SSISDB or .ispac…" aria-label="Import from SSISDB or .ispac" disabled={busy} onClick={onImportSsisdb}>
      <Icon name="ssis-import" />
    </button>
    {hasWorkspace && allProjects.some(p => p.state === 'loaded') && onDeploy && <button type="button" className="icon-button" title="Build & Deploy to SSISDB…" aria-label="Build and Deploy to SSISDB" disabled={busy} onClick={() => onDeploy()}>
      <Icon name="ssis-deploy" />
    </button>}
    {hasWorkspace && onCompareGitDiff && <button type="button" className="icon-button" title="Compare with Git HEAD / Branch / PR…" aria-label="Compare with Git HEAD, Branch, or PR" disabled={busy} onClick={() => onCompareGitDiff()}>
      <Icon name="git-compare" />
    </button>}
    <button
      type="button"
      className={`icon-button${vault.entries.length > 0 ? ' has-badge' : ''}`}
      title="Saved Project Passwords (OS Credential Store)"
      aria-label="Saved Project Passwords"
      onClick={onManageVault}
    >
      <Icon name="key" />
      {vault.entries.length > 0 && <span className="ssis-icon-count" aria-hidden="true">{vault.entries.length}</span>}
    </button>
  </div>

  return <aside className="ssis-explorer" aria-label="Solution Explorer" data-ssis-solution-explorer="">
    <div className="explorer-header pane-header">
      <span className="pane-title">Solution Explorer</span>
      <div className="explorer-toolbar ssis-pane-actions" role="toolbar" aria-label="Solution Explorer toolbar">
        <button type="button" className="icon-button" title="New SSIS Project…" aria-label="New SSIS Project" disabled={busy} onClick={() => onNewProject()}>
          <Icon name="add" />
        </button>
        <button
          type="button"
          className="icon-button"
          title={hasWorkspace ? 'Open Another Solution / Project…' : 'Open Solution / Project…'}
          aria-label={hasWorkspace ? 'Open Another Solution or Project' : 'Open Solution or Project'}
          disabled={busy}
          onClick={onOpenSolution}
        >
          <Icon name="folder-opened" />
        </button>
        {hasWorkspace && <button type="button" className="icon-button" title="Collapse All" aria-label="Collapse All" onClick={() => setCollapseSeq(seq => seq + 1)}>
          <Icon name="collapse-all" />
        </button>}
      </div>
      {workbench && <PaneMenuButton workspace="ssis" pane="solutionExplorer" />}
    </div>

    {error && <div className="ssis-explorer-error" role="alert">
      <Icon name="warning" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={onDismissError}>
        <Icon name="close" />
      </button>
    </div>}

    <SolutionFavoritesBand
      recent={recent}
      openWorkspaces={openWorkspaces}
      busy={busy}
      onOpenRecent={onOpenRecent}
      onSetActiveSolution={onSetActiveSolution}
      onEditAppearance={onEditAppearance}
      onToggleFavorite={onToggleFavorite}
    />

    {hasWorkspace ? <>
      <div className="ssis-search-row">
        <div className="ssis-search-box">
          <Icon name="search" />
          <input
            type="search"
            value={filter}
            aria-label="Filter solution items"
            placeholder="Filter solutions, projects, packages…"
            onChange={event => onFilterChange(event.target.value)}
          />
          {filter && <button type="button" className="ui-button icon-button ssis-search-clear" aria-label="Clear filter" onClick={() => onFilterChange('')}>
            <Icon name="close" />
          </button>}
        </div>
        {secondaryTools}
      </div>

      {untrustedWorkspace && <TrustBanner
        compact
        folderLabel={solutionDisplayName(untrustedWorkspace)}
        busy={busy}
        onTrust={() => onTrustWorkspace(untrustedWorkspace.solutionId ? { solutionId: untrustedWorkspace.solutionId } : undefined)}
      />}

      {lockedProjects.length > 0 && <div className="ssis-locked-banner" role="region" aria-label="Encrypted projects notice">
        <span className="ssis-locked-banner-icon" aria-hidden="true"><Icon name="lock" /></span>
        <span className="ssis-locked-banner-text">
          {lockedProjects.length === 1
            ? '1 encrypted project locked'
            : `${lockedProjects.length} encrypted projects locked`}
        </span>
        <button
          type="button"
          className="ssis-inline-pill is-accent"
          disabled={busy}
          onClick={() => onUnlockProject(lockedProjects[0]!.id)}
        >
          <Icon name="unlock" />
          <span>Unlock</span>
        </button>
      </div>}

      <SolutionTree
        workspace={workspace}
        workspaces={openWorkspaces}
        activeSolutionId={activeSolutionId}
        sharedScriptsBySolution={sharedScriptsBySolution}
        blueprintsBySolution={blueprintsBySolution}
        filter={filter}
        selectedNodeKey={selectedNodeKey}
        busy={busy}
        collapseSeq={collapseSeq}
        onSelectNode={onSelectNode}
        onOpenNode={onOpenNode}
        onSetActiveSolution={onSetActiveSolution}
        onOpenOverview={onOpenOverview}
        onCloseSolution={onCloseSolution}
        onEditAppearance={onEditAppearance}
        onToggleFavorite={onToggleFavorite}
        onLoadProject={onLoadProject}
        onUnloadProject={onUnloadProject}
        onUnlockProject={onUnlockProject}
        onTrustWorkspace={onTrustWorkspace}
        onOpenPackage={onOpenPackage}
        onOpenScript={onOpenScript}
        sharedScripts={sharedScripts}
        onOpenSharedScript={onOpenSharedScript}
        blueprints={blueprints}
        onInsertBlueprint={onInsertBlueprint}
        onDeleteBlueprint={onDeleteBlueprint}
        onCheckBlueprintUpdates={onCheckBlueprintUpdates}
      />
    </> : <>
      <div className="explorer-tools-bar">{secondaryTools}</div>
      <div className="ssis-explorer-body">
        {restoringWorkspaceName ? <div className="ssis-empty-card ssis-restoring-card" role="status" aria-live="polite" data-ssis-restoring="true">
          <div className="ssis-restoring-row">
            <Icon name="loading" />
            <strong className="ssis-empty-card-title">Restoring {restoringWorkspaceName}…</strong>
          </div>
          <p className="ssis-empty-card-desc">
            Loading SSIS project metadata in the background. You can switch workspaces or open another solution anytime.
          </p>
        </div> : <div className="ssis-empty-card">
          <strong className="ssis-empty-card-title">No solution or project open</strong>
          <p className="ssis-empty-card-desc">
            Open an existing <code>.sln</code> / <code>.dtproj</code>, create a new SSIS project, or pull a deployed project directly from <code>SSISDB</code>.
          </p>
          <button type="button" className="ui-button primary ssis-empty-action" disabled={busy} onClick={onOpenSolution}>
            <Icon name="folder-opened" />
            <span>Open Solution / Project…</span>
          </button>
          <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" disabled={busy} onClick={() => onNewProject()}>
            <Icon name="add" />
            <span>New SSIS Project…</span>
          </button>
          <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" disabled={busy} onClick={onImportSsisdb}>
            <Icon name="ssis-import" />
            <span>Import from SSISDB…</span>
          </button>
        </div>}
        <div className="ssis-explorer-section">Recent</div>
        {recent.length === 0
          ? <div className="ssis-explorer-recent-empty">No recent solutions or projects.</div>
          : <div className="ssis-explorer-recent-list">
            {recent.map(entry => {
              const label = entry.alias?.trim() || entry.name
              return <button
                key={entry.id}
                type="button"
                className="ssis-explorer-recent-item"
                title={entry.displayPath}
                disabled={busy}
                onClick={() => onOpenRecent(entry.id)}
              >
                <Icon name={recentIcon(entry.kind)} />
                <span className="ssis-explorer-recent-name">{label}</span>
                {(entry.favorite || entry.pinned) && <Icon name="star-full" />}
              </button>
            })}
          </div>}
      </div>
    </>}

    <div className="explorer-footer">
      <span className="ssis-pane-footer-label">{footer.label}</span>
      <span className="explorer-servers ssis-pane-footer-meta">
        {openWorkspaces.length > 1 ? `${openWorkspaces.length} solutions · ${footer.meta}` : footer.meta}
      </span>
    </div>
  </aside>
}
