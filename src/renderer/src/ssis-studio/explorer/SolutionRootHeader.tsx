import type { SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import Icon from '../../Icon'
import { solutionDisplayName } from '../services/workspace-collection'
import type { SsisSolutionAppearanceTarget } from '../services/types'
import { solutionIcon } from '../solution-icon'
import { useRowMenuTarget } from './row-menu-target'
import { UnsavedDot } from './SolutionTreeRows'
import { useOptionalConnectionAccent } from './solution-accent'

export interface SolutionRootHeaderProps {
  readonly workspace: SsisWorkspaceSnapshot
  readonly rootId: string
  readonly nodeKey: string
  readonly expanded: boolean
  readonly selected: boolean
  readonly active: boolean
  /** The tree hides an unsaved change under this row. */
  readonly hidesChanges?: boolean
  readonly multiRoot: boolean
  readonly busy: boolean
  readonly tabIndex: number
  readonly onSelect: () => void
  readonly onToggle: () => void
  readonly onOpenOverview?: (solutionId?: string) => void
  readonly onCloseSolution?: (solutionId?: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly onTrustSolution?: (solutionId?: string) => void
  readonly onUnlockFirstLocked?: (projectId: string) => void
}

/**
 * Multi-root Solution Explorer header row representing one open SSIS solution, project, or standalone package.
 * Carries its 3 px left color stripe, color dot, alias/name, trust badge, favorite toggle, appearance picker, and close action.
 */
export default function SolutionRootHeader({
  workspace,
  rootId,
  nodeKey,
  expanded,
  selected,
  active,
  hidesChanges = false,
  multiRoot,
  busy,
  tabIndex,
  onSelect,
  onToggle,
  onOpenOverview,
  onCloseSolution,
  onEditAppearance,
  onToggleFavorite,
  onTrustSolution,
  onUnlockFirstLocked
}: SolutionRootHeaderProps) {
  const rowMenuRef = useRowMenuTarget()
  const accent = useOptionalConnectionAccent(workspace.color)
  const displayName = solutionDisplayName(workspace)
  const lockedProjects = workspace.projects.filter(p => p.state === 'locked')
  const titleText = workspace.alias?.trim() && workspace.alias.trim() !== workspace.name
    ? `${displayName} (${workspace.name})\n${workspace.displayLocation}`
    : `${displayName}\n${workspace.displayLocation}`
  const iconName = solutionIcon(workspace.kind)
  const solId = workspace.solutionId

  // One place in the row, on or off: a second click must not land on what moved under the pointer.
  const favoriteButton = solId && onToggleFavorite ? <button
    type="button"
    className={`ui-button icon-button ssis-sol-root-act ssis-sol-favorite${workspace.favorite ? ' is-starred' : ''}`}
    title={workspace.favorite ? 'Remove from Favorites' : 'Add to Favorites'}
    aria-label={workspace.favorite ? `Remove ${displayName} from Favorites` : `Add ${displayName} to Favorites`}
    disabled={busy}
    onClick={event => {
      event.stopPropagation()
      onToggleFavorite({ solutionId: solId, favorite: !workspace.favorite })
    }}
  >
    <Icon name={workspace.favorite ? 'star-full' : 'star-empty'} />
  </button> : null

  return <div
    className={`ssis-tree-row ssis-sol-root-row${selected ? ' is-selected' : ''}${active && multiRoot ? ' is-active-solution' : ''}${accent ? ' has-accent' : ''}`}
    style={accent ? ({ '--ssis-sol-accent': accent } as React.CSSProperties) : undefined}
    ref={rowMenuRef}
    role="treeitem"
    tabIndex={tabIndex}
    data-ssis-node-key={nodeKey}
    aria-expanded={expanded}
    aria-selected={selected}
    data-ssis-node-kind="solution"
    data-ssis-root-id={rootId}
    data-ssis-favorite={workspace.favorite ? 'true' : 'false'}
    data-ssis-trusted={workspace.trusted ? 'true' : 'false'}
    title={titleText}
    onClick={() => {
      onSelect()
      onToggle()
    }}
    onDoubleClick={() => { onOpenOverview?.(solId) }}
  >
    <span className="ssis-tree-tw" aria-hidden="true">
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
    </span>
    {accent && <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />}
    <span className="ssis-sol-icon" aria-hidden="true"><Icon name={iconName} /></span>
    <span className="ssis-tree-lbl ssis-sol-name">{displayName}</span>

    <span className="ssis-tree-badges ssis-sol-root-badges" onDoubleClick={event => { event.stopPropagation() }}>
      {hidesChanges && <UnsavedDot inside />}
      <span className="ssis-tree-acts">
        {solId && onEditAppearance && <button
          type="button"
          className="ui-button icon-button"
          title="Set Color & Alias…"
          aria-label={`Set Color and Alias for ${displayName}`}
          disabled={busy}
          onClick={event => {
            event.stopPropagation()
            onEditAppearance({
              solutionId: solId,
              name: workspace.name,
              displayLocation: workspace.displayLocation,
              alias: workspace.alias,
              color: workspace.color,
              favorite: workspace.favorite
            })
          }}
        >
          <Icon name="symbol-color" />
        </button>}
        {onCloseSolution && <button
          type="button"
          className="ui-button icon-button"
          title="Close Solution"
          aria-label={multiRoot ? `Close ${displayName}` : 'Close Solution'}
          disabled={busy}
          onClick={event => {
            event.stopPropagation()
            onCloseSolution(solId)
          }}
        >
          <Icon name="close" />
        </button>}
      </span>
      {/* With one solution open, the notices above the tree already say this and carry the buttons. */}
      {multiRoot && !workspace.trusted && onTrustSolution && <button
        type="button"
        className="ui-button icon-button ssis-sol-root-act ssis-sol-untrusted-act"
        title="Restricted Mode — Trust Folder…"
        aria-label={`Trust ${displayName}`}
        disabled={busy}
        onClick={event => { event.stopPropagation(); onTrustSolution(solId) }}
      >
        <Icon name="warning" />
      </button>}
      {workspace.trusted && <span className="ssis-sol-trust-ico" title="Trusted workspace folder" aria-hidden="true">
        <Icon name="workspace-trusted" />
      </span>}
      {multiRoot && lockedProjects.length > 0 && onUnlockFirstLocked && <button
        type="button"
        className="ssis-inline-pill is-neutral"
        title={`${lockedProjects.length} locked ${lockedProjects.length === 1 ? 'project' : 'projects'} — click to unlock`}
        disabled={busy}
        onClick={event => { event.stopPropagation(); onUnlockFirstLocked(lockedProjects[0]!.id) }}
      >
        <Icon name="lock" />
        <span>{lockedProjects.length}</span>
      </button>}
      {favoriteButton}
    </span>
  </div>
}
