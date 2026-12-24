import { useMemo, useRef, useState, type MouseEvent } from 'react'
import type {
  SsisProjectSummary,
  SsisRecentView,
  SsisScriptNode,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../../shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../../shared/ssis-studio/blueprints'
import type { IconId } from '../../../../shared/icons'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import PaneMenuButton from '../../PaneMenuButton'
import { allProjectsOf, solutionDisplayName } from '../services/workspace-collection'
import type { SsisSolutionAppearanceTarget } from '../services/types'
import { clearSearchBox } from '../search-box'
import TrustBanner from '../TrustBanner'
import SolutionFavoritesBand from './SolutionFavoritesBand'
import SolutionTree from './SolutionTree'

export interface SolutionExplorerProps {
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

/** What the tree holds. The SSIS host's state is the status bar's to tell. */
function footerText(workspaces: readonly SsisWorkspaceSnapshot[], projects: readonly SsisProjectSummary[]): string {
  if (workspaces.length === 0) return 'No solution open'
  if (projects.length === 0) return workspaces.every(w => w.kind === 'standalone') ? 'Standalone package' : 'No projects'
  return `${projects.filter(p => p.state === 'loaded').length} of ${projects.length} ${projects.length === 1 ? 'project' : 'projects'} loaded`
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

  const anyLoaded = allProjects.some(p => p.state === 'loaded')
  const secondaryTools = <div className="explorer-toolbar explorer-inline-toolbar ssis-pane-actions" role="toolbar" aria-label="Solution Explorer actions">
    <button type="button" className="icon-button" title="Import from SSISDB or .ispac…" aria-label="Import from SSISDB or .ispac" disabled={busy} onClick={onImportSsisdb}>
      <Icon name="ssis-import" />
    </button>
    {hasWorkspace && allProjects.length > 0 && onDeploy && <button type="button" className="icon-button" title={anyLoaded ? 'Build & Deploy to SSISDB…' : 'Load a project first.'} aria-label="Build and Deploy to SSISDB" disabled={busy || !anyLoaded} onClick={() => onDeploy()}>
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

  // The first click of a double-click can move the pane's contents, as the Favorites band does when it appears. The
  // second then lands on another button or row, which nobody meant to press.
  const pressed = useRef<Element | null>(null)
  const ignoreStrayClick = (event: MouseEvent) => {
    const hit = (event.target as Element).closest('button, [role="treeitem"]')
    if (event.detail <= 1) pressed.current = hit
    else if (hit !== pressed.current) event.stopPropagation()
  }

  return <aside className="ssis-explorer" aria-label="Solution Explorer" data-ssis-solution-explorer="" onClickCapture={ignoreStrayClick} onDoubleClickCapture={ignoreStrayClick}>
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
      <div className="ssis-explorer-filter-row">
        <div className="ssis-search-box">
          <Icon name="search" />
          <input
            type="search"
            value={filter}
            aria-label="Filter solution items"
            placeholder="Filter solutions, projects, packages…"
            onChange={event => onFilterChange(event.target.value)}
          />
          {filter && <button type="button" className="ui-button icon-button ssis-search-clear" aria-label="Clear filter" onClick={event => clearSearchBox(event.currentTarget, () => onFilterChange(''))}>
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
      <span className="ssis-pane-footer-label">{restoringWorkspaceName && !hasWorkspace ? 'Restoring…' : footerText(openWorkspaces, allProjects)}</span>
      {openWorkspaces.length > 1 && <span className="explorer-servers ssis-pane-footer-meta">{openWorkspaces.length} solutions</span>}
    </div>
  </aside>
}
