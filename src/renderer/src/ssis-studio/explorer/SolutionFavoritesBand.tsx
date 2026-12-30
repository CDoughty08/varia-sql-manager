import { useMemo, useState } from 'react'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { IconId } from '../../../../shared/icons'
import Icon from '../../Icon'
import { useMenuTarget } from '../../menus/useMenuTarget'
import type { SsisSolutionAppearanceTarget } from '../services/types'
import { useOptionalConnectionAccent } from './solution-accent'

function recentIcon(kind: SsisRecentView['kind']): IconId {
  if (kind === 'sln' || kind === 'slnx') return 'ssis-solution'
  if (kind === 'dtproj') return 'ssis-package'
  return 'file-code'
}

function FavoriteRow({
  entry,
  openWorkspace,
  busy,
  onOpenRecent,
  onSetActiveSolution,
  onEditAppearance,
  onToggleFavorite
}: {
  readonly entry: SsisRecentView
  readonly openWorkspace?: SsisWorkspaceSnapshot
  readonly busy: boolean
  readonly onOpenRecent: (id: string) => void
  readonly onSetActiveSolution?: (solutionId: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
}) {
  const effectiveColor = openWorkspace?.color ?? entry.color
  const effectiveAlias = openWorkspace?.alias ?? entry.alias
  const displayName = effectiveAlias?.trim() || entry.name
  const accent = useOptionalConnectionAccent(effectiveColor)
  const isOpen = Boolean(openWorkspace?.solutionId)

  const menuRef = useMenuTarget<HTMLDivElement>(() => ({
    kind: 'ssisExplorer',
    nodeKind: 'favorite',
    rootId: openWorkspace?.solutionId ?? entry.id,
    recentId: entry.id,
    favorite: true,
    trusted: openWorkspace?.trusted ?? false
  }))

  return <div
    ref={menuRef}
    className={`ssis-favorite-row${isOpen ? ' is-open' : ''}`}
    style={accent ? ({ '--ssis-sol-accent': accent } as React.CSSProperties) : undefined}
    data-ssis-node-kind="favorite"
    data-ssis-recent-id={entry.id}
    data-ssis-favorite="true"
    {...(openWorkspace?.solutionId ? { 'data-ssis-root-id': openWorkspace.solutionId } : {})}
  >
    <button
      type="button"
      className="ssis-favorite-main"
      aria-label={isOpen ? `${displayName} (open)` : undefined}
      disabled={busy}
      title={effectiveAlias?.trim() && effectiveAlias.trim() !== entry.name
        ? `${effectiveAlias.trim()} (${entry.name})\n${entry.displayPath}`
        : `${entry.name}\n${entry.displayPath}`}
      onClick={() => {
        if (openWorkspace?.solutionId && onSetActiveSolution) {
          onSetActiveSolution(openWorkspace.solutionId)
        }
        onOpenRecent(entry.id)
      }}
    >
      {accent
        ? <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />
        : <span className="ssis-favorite-ico" aria-hidden="true"><Icon name={recentIcon(entry.kind)} /></span>}
      <span className="ssis-favorite-name">{displayName}</span>
      {isOpen && <span className="ssis-favorite-open-dot" title="Currently open" aria-hidden="true" />}
    </button>
    <div className="ssis-favorite-actions">
      {onEditAppearance && <button
        type="button"
        className="ui-button icon-button ssis-favorite-act"
        title="Set Color & Alias…"
        aria-label={`Set Color and Alias for ${displayName}`}
        disabled={busy}
        onClick={event => {
          event.stopPropagation()
          onEditAppearance({
            ...(openWorkspace?.solutionId ? { solutionId: openWorkspace.solutionId } : {}),
            recentId: entry.id,
            name: entry.name,
            displayLocation: entry.displayPath,
            alias: effectiveAlias,
            color: effectiveColor,
            favorite: true
          })
        }}
      >
        <Icon name="symbol-color" />
      </button>}
      {onToggleFavorite && <button
        type="button"
        className="ui-button icon-button ssis-favorite-act is-starred"
        title="Remove from Favorites"
        aria-label={`Remove ${displayName} from Favorites`}
        disabled={busy}
        onClick={event => {
          event.stopPropagation()
          onToggleFavorite({
            ...(openWorkspace?.solutionId ? { solutionId: openWorkspace.solutionId } : {}),
            recentId: entry.id,
            favorite: false
          })
        }}
      >
        <Icon name="star-full" />
      </button>}
    </div>
  </div>
}

export interface SolutionFavoritesBandProps {
  readonly recent: readonly SsisRecentView[]
  readonly openWorkspaces: readonly SsisWorkspaceSnapshot[]
  readonly busy: boolean
  readonly onOpenRecent: (id: string) => void
  readonly onSetActiveSolution?: (solutionId: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
}

/**
 * Collapsible Favorites pinned band at the top of SSIS Solution Explorer, showing favorited solutions
 * with their color accent, alias, one-click open/focus, and appearance/unstar actions.
 */
function normalizeLocation(value: string | undefined): string {
  return (value ?? '').trim().replace(/\\/g, '/').toLowerCase()
}

export default function SolutionFavoritesBand({
  recent,
  openWorkspaces,
  busy,
  onOpenRecent,
  onSetActiveSolution,
  onEditAppearance,
  onToggleFavorite
}: SolutionFavoritesBandProps) {
  const [collapsed, setCollapsed] = useState(false)

  const favorites = useMemo(
    () => recent.filter(entry => Boolean(entry.favorite || entry.pinned)),
    [recent]
  )

  const { openByLocation, openByBareName } = useMemo(() => {
    const byLocation = new Map<string, SsisWorkspaceSnapshot>()
    const byBareName = new Map<string, SsisWorkspaceSnapshot>()
    for (const ws of openWorkspaces) {
      const loc = normalizeLocation(ws.displayLocation)
      if (loc) byLocation.set(loc, ws)
      else if (ws.name) byBareName.set(ws.name.trim().toLowerCase(), ws)
    }
    return { openByLocation: byLocation, openByBareName: byBareName }
  }, [openWorkspaces])

  if (favorites.length === 0) return null

  return <section className="ssis-favorites-band" aria-label="Favorite Solutions" data-ssis-favorites-band="">
    <button
      type="button"
      className="ssis-favorites-header"
      aria-expanded={!collapsed}
      onClick={() => setCollapsed(prev => !prev)}
    >
      <span className="ssis-tree-tw" aria-hidden="true">
        <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
      </span>
      <span className="ssis-favorites-star-ico" aria-hidden="true"><Icon name="star-full" /></span>
      <span className="ssis-favorites-title">Favorites</span>
      <span className="ssis-favorites-count">{favorites.length}</span>
    </button>
    {!collapsed && <div className="ssis-favorites-list" role="list">
      {favorites.map(entry => {
        const normPath = normalizeLocation(entry.displayPath)
        const openMatch = normPath
          ? openByLocation.get(normPath)
          : openByBareName.get(entry.name.trim().toLowerCase())
        return <div key={entry.id} role="listitem">
          <FavoriteRow
            entry={entry}
            openWorkspace={openMatch}
            busy={busy}
            onOpenRecent={onOpenRecent}
            onSetActiveSolution={onSetActiveSolution}
            onEditAppearance={onEditAppearance}
            onToggleFavorite={onToggleFavorite}
          />
        </div>
      })}
    </div>}
  </section>
}
