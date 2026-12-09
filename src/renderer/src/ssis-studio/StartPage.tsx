import type { IconId } from '../../../shared/icons'
import type { Platform } from '../../../shared/commands/keybindings'
import Icon from '../Icon'
import { useOptionalConnectionAccent } from './explorer/solution-accent'
import type { SsisSolutionAppearanceTarget } from './services/types'

export interface SsisStartRecentEntry {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: 'sln' | 'slnx' | 'dtproj' | 'dtsx'
  readonly pinned?: boolean
  readonly favorite?: boolean
  readonly alias?: string
  readonly color?: string
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface SsisStartPageProps {
  readonly platform: Platform
  readonly recentEntries?: readonly SsisStartRecentEntry[]
  readonly liveConnectionCount?: number
  readonly openSolutionCount?: number
  readonly onOpenSolution?: () => void
  readonly onNewProject?: () => void
  readonly onImportSsisdb?: () => void
  readonly onOpenStandalone?: () => void
  readonly onOpenRecent?: (id: string) => void
  readonly onPinRecent?: (id: string, pinned: boolean) => void
  readonly onRemoveRecent?: (id: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly onManageVault?: () => void
  readonly statusNotice?: string
  readonly onDismissNotice?: () => void
  readonly restoringWorkspaceName?: string | null
}

interface ReadinessCard {
  readonly id: string
  readonly title: string
  readonly state: 'ready' | 'standby' | 'info'
  readonly detail: string
}

function readinessCards(platform: Platform): readonly ReadinessCard[] {
  const isWindows = platform === 'win32'
  return [
    {
      id: 'dotnet-sdk',
      title: '.NET 11 SDK (MSBuild)',
      state: 'ready',
      detail: 'Clean-Git .ispac packaging and compiling C# script projects work cross-platform without Visual Studio or VSTA.'
    },
    {
      id: 'ssis-host',
      title: isWindows ? 'Varia.SsisHost (net48 x64)' : 'Cross-Platform Core (net11)',
      state: isWindows ? 'standby' : 'info',
      detail: isWindows
        ? 'Standby (0 MB until a project opens). Isolated process for local runs, COM metadata refresh, and classic WinForms editors.'
        : 'Authoring, canonical XML editing, .ispac packaging, and SSISDB deployment run natively; Windows COM execution runs on Windows.'
    },
    {
      id: 'ssis-runtime',
      title: 'SQL 2019–2025 SSIS Runtime',
      state: isWindows ? 'ready' : 'info',
      detail: isWindows
        ? 'ManagedDTS v15.0–v17.0 is auto-detected when a project opens for full COM validation and local package execution.'
        : 'Configure an SSIS reference assembly folder to compile C# Script Tasks and Script Components off Windows.'
    }
  ]
}

function recentIcon(kind: SsisStartRecentEntry['kind']): IconId {
  if (kind === 'sln' || kind === 'slnx') return 'ssis-solution'
  if (kind === 'dtproj') return 'ssis-package'
  return 'file-code'
}

function StartRecentEntryRow({
  entry,
  onOpenRecent,
  onPinRecent,
  onRemoveRecent,
  onEditAppearance,
  onToggleFavorite
}: {
  readonly entry: SsisStartRecentEntry
  readonly onOpenRecent?: (id: string) => void
  readonly onPinRecent?: (id: string, pinned: boolean) => void
  readonly onRemoveRecent?: (id: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
}) {
  const accent = useOptionalConnectionAccent(entry.color)
  const isFav = Boolean(entry.favorite || entry.pinned)
  const label = entry.alias?.trim() || entry.name
  const hasAlias = Boolean(entry.alias?.trim() && entry.alias.trim() !== entry.name)

  const handleToggleFav = () => {
    if (onToggleFavorite) onToggleFavorite({ recentId: entry.id, favorite: !isFav })
    else if (onPinRecent) onPinRecent(entry.id, !isFav)
  }

  return <div
    className={`ssis-recent-row-wrap${accent ? ' has-accent' : ''}`}
    style={accent ? ({ '--ssis-sol-accent': accent } as React.CSSProperties) : undefined}
  >
    <button type="button" className="ssis-recent-row" onClick={() => onOpenRecent?.(entry.id)}>
      {accent && <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />}
      <span className="ssis-recent-icon" aria-hidden="true"><Icon name={recentIcon(entry.kind)} /></span>
      <span className="ssis-recent-body">
        <span className="ssis-recent-name">
          {label}
          {hasAlias && <span className="ssis-recent-orig-name">{entry.name}</span>}
        </span>
        <span className="ssis-recent-path">{entry.path}</span>
      </span>
      {isFav && <span className="ssis-pill neutral"><Icon name="star-full" />Favorite</span>}
      {entry.targetSqlVersion && <span className="ssis-pill info">{entry.targetSqlVersion}</span>}
      {entry.projectCount !== undefined && entry.projectCount > 0 && <span className="ssis-pill neutral">{entry.projectCount} {entry.projectCount === 1 ? 'project' : 'projects'}</span>}
    </button>
    {(onToggleFavorite || onPinRecent || onEditAppearance || onRemoveRecent) && <div className="ssis-recent-actions">
      {onEditAppearance && <button
        type="button"
        className="ui-button icon-button"
        title="Set Color & Alias…"
        aria-label={`Set Color and Alias for ${label}`}
        onClick={() => onEditAppearance({
          recentId: entry.id,
          name: entry.name,
          displayLocation: entry.path,
          alias: entry.alias,
          color: entry.color,
          favorite: isFav
        })}
      >
        <Icon name="symbol-color" />
      </button>}
      {(onToggleFavorite || onPinRecent) && <button
        type="button"
        className={`ui-button icon-button${isFav ? ' is-starred' : ''}`}
        title={isFav ? 'Remove from Favorites' : 'Add to Favorites'}
        aria-label={isFav ? `Remove ${label} from Favorites` : `Add ${label} to Favorites`}
        onClick={handleToggleFav}
      >
        <Icon name={isFav ? 'star-full' : 'star-empty'} />
      </button>}
      {onRemoveRecent && !isFav && <button
        type="button"
        className="ui-button icon-button"
        title="Remove from Recent"
        aria-label={`Remove ${label} from Recent`}
        onClick={() => onRemoveRecent(entry.id)}
      >
        <Icon name="close" />
      </button>}
    </div>}
  </div>
}

function StartFavoriteCard({
  entry,
  onOpenRecent,
  onEditAppearance,
  onToggleFavorite,
  onPinRecent
}: {
  readonly entry: SsisStartRecentEntry
  readonly onOpenRecent?: (id: string) => void
  readonly onEditAppearance?: (target: SsisSolutionAppearanceTarget) => void
  readonly onToggleFavorite?: (input: { readonly solutionId?: string; readonly recentId?: string; readonly favorite: boolean }) => void
  readonly onPinRecent?: (id: string, pinned: boolean) => void
}) {
  const accent = useOptionalConnectionAccent(entry.color)
  const label = entry.alias?.trim() || entry.name
  const hasAlias = Boolean(entry.alias?.trim() && entry.alias.trim() !== entry.name)
  const handleUnstar = () => {
    if (onToggleFavorite) onToggleFavorite({ recentId: entry.id, favorite: false })
    else if (onPinRecent) onPinRecent(entry.id, false)
  }

  return <article
    className={`ssis-favorite-card${accent ? ' has-accent' : ''}`}
    style={accent ? ({ '--ssis-sol-accent': accent } as React.CSSProperties) : undefined}
    data-ssis-start-favorite={entry.id}
  >
    <button type="button" className="ssis-favorite-card-main" onClick={() => onOpenRecent?.(entry.id)}>
      <div className="ssis-favorite-card-top">
        {accent && <span className="ssis-sol-color-dot" style={{ background: accent }} aria-hidden="true" />}
        <Icon name={recentIcon(entry.kind)} />
        <strong className="ssis-favorite-card-title">{label}</strong>
      </div>
      {hasAlias && <span className="ssis-favorite-card-orig">{entry.name}</span>}
      <span className="ssis-favorite-card-path">{entry.path}</span>
    </button>
    <div className="ssis-favorite-card-actions">
      {onEditAppearance && <button
        type="button"
        className="ui-button icon-button"
        title="Set Color & Alias…"
        aria-label={`Set Color and Alias for ${label}`}
        onClick={() => onEditAppearance({
          recentId: entry.id,
          name: entry.name,
          displayLocation: entry.path,
          alias: entry.alias,
          color: entry.color,
          favorite: true
        })}
      >
        <Icon name="symbol-color" />
      </button>}
      {(onToggleFavorite || onPinRecent) && <button
        type="button"
        className="ui-button icon-button is-starred"
        title="Remove from Favorites"
        aria-label={`Remove ${label} from Favorites`}
        onClick={handleUnstar}
      >
        <Icon name="star-full" />
      </button>}
    </div>
  </article>
}

/**
 * Calm Pro empty Start Surface for SSIS Studio: entry actions (Open Solution/Project, New SSIS Project, Import from
 * SSISDB/.ispac, Open Standalone .dtsx), Favorites cards, Recent Solutions & Projects list, and Runtime Readiness cards.
 */
export default function StartPage({
  platform,
  recentEntries = [],
  liveConnectionCount = 0,
  openSolutionCount = 0,
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenStandalone,
  onOpenRecent,
  onPinRecent,
  onRemoveRecent,
  onEditAppearance,
  onToggleFavorite,
  onManageVault,
  statusNotice,
  onDismissNotice,
  restoringWorkspaceName
}: SsisStartPageProps) {
  const cards = readinessCards(platform)
  const favorites = recentEntries.filter(entry => Boolean(entry.favorite || entry.pinned))
  const addMode = openSolutionCount > 0

  return <main className="ssis-start-page" aria-label="SSIS Studio Start Page">
    <div className="ssis-start-inner">
      <header className="ssis-start-hero">
        <div className="ssis-start-hero-icon" aria-hidden="true">
          <Icon name="ssis-package" />
        </div>
        <div className="ssis-start-hero-copy">
          <h1>SSIS Studio</h1>
          <p>
            Design, script, build, and deploy SQL Server Integration Services solutions without Visual Studio or VSTA.
            Open multiple solutions side by side while your SQL Workbench connections and query tabs stay live.
          </p>
        </div>
      </header>

      {restoringWorkspaceName && <div className="ssis-start-notice ssis-restoring-banner" role="status" aria-live="polite" data-ssis-restoring="true">
        <Icon name="loading" />
        <span>Restoring <strong>{restoringWorkspaceName}</strong>…</span>
      </div>}

      {statusNotice && <div className="ssis-start-notice" role="status">
        <Icon name="info" />
        <span>{statusNotice}</span>
        {onDismissNotice && <button type="button" className="ui-button icon-button ssis-notice-dismiss" aria-label="Dismiss notice" onClick={onDismissNotice}>
          <Icon name="close" />
        </button>}
      </div>}

      <section className="ssis-start-actions" aria-label="Get started actions">
        <button type="button" className="ssis-start-card" onClick={onOpenSolution}>
          <span className="ssis-start-card-icon tone-accent" aria-hidden="true"><Icon name="folder-opened" /></span>
          <span className="ssis-start-card-title">{addMode ? 'Open Another Solution' : 'Open Solution / Project'}</span>
          <span className="ssis-start-card-desc">Open a Visual Studio <code>.sln</code>, <code>.slnx</code>, or <code>.dtproj</code>. Encrypted projects auto-unlock via your OS credential store.</span>
          <span className="ssis-start-card-foot"><span>{addMode ? 'Add to workspace' : 'Open workspace'}</span><Icon name="arrow-right" /></span>
        </button>

        <button type="button" className="ssis-start-card" onClick={onNewProject}>
          <span className="ssis-start-card-icon tone-success" aria-hidden="true"><Icon name="add" /></span>
          <span className="ssis-start-card-title">New SSIS Project</span>
          <span className="ssis-start-card-desc">Scaffold a Clean-Git <code>.dtproj</code> (Project or Package model) with externalized C# scripts and <code>.varia.json</code> layouts.</span>
          <span className="ssis-start-card-foot"><span>Create project</span><Icon name="arrow-right" /></span>
        </button>

        <button type="button" className="ssis-start-card" onClick={onImportSsisdb}>
          <span className="ssis-start-card-icon tone-info" aria-hidden="true"><Icon name="ssis-import" /></span>
          <span className="ssis-start-card-title">Import from SSISDB / .ispac</span>
          <span className="ssis-start-card-desc">Pull a deployed catalog project directly from a live Varia SQL connection or unpack a local <code>.ispac</code> archive.</span>
          <span className="ssis-start-card-foot">
            <span>{liveConnectionCount > 0 ? `${liveConnectionCount} live connection${liveConnectionCount === 1 ? '' : 's'} ready` : 'Uses live connections'}</span>
            <Icon name="arrow-right" />
          </span>
        </button>

        <button type="button" className="ssis-start-card" onClick={onOpenStandalone}>
          <span className="ssis-start-card-icon tone-purple" aria-hidden="true"><Icon name="file-code" /></span>
          <span className="ssis-start-card-title">Open Standalone .dtsx</span>
          <span className="ssis-start-card-desc">Inspect, edit, trace column lineage, or run a single <code>.dtsx</code> package immediately without creating a solution.</span>
          <span className="ssis-start-card-foot"><span>Quick inspect</span><Icon name="arrow-right" /></span>
        </button>
      </section>

      {favorites.length > 0 && <section className="ssis-start-section" aria-labelledby="ssis-favorites-heading">
        <div className="ssis-section-header">
          <h2 id="ssis-favorites-heading">Favorite Solutions</h2>
          <span className="ssis-pill neutral"><Icon name="star-full" />{favorites.length}</span>
        </div>
        <div className="ssis-start-favorites-grid">
          {favorites.map(entry => <StartFavoriteCard
            key={entry.id}
            entry={entry}
            onOpenRecent={onOpenRecent}
            onEditAppearance={onEditAppearance}
            onToggleFavorite={onToggleFavorite}
            onPinRecent={onPinRecent}
          />)}
        </div>
      </section>}

      <section className="ssis-start-section" aria-labelledby="ssis-recent-heading">
        <div className="ssis-section-header">
          <h2 id="ssis-recent-heading">Recent Solutions &amp; Projects</h2>
          <button type="button" className="ui-button ssis-section-action" data-control-variant="secondary" onClick={onManageVault}>
            <Icon name="key" />
            <span>Manage Saved Passwords</span>
          </button>
        </div>
        <div className="ssis-recent-list">
          {recentEntries.length === 0 ? <div className="ssis-recent-empty">
            <span className="ssis-recent-empty-icon" aria-hidden="true"><Icon name="history" /></span>
            <div className="ssis-recent-empty-copy">
              <strong>No recent solutions or projects yet</strong>
              <span>Open an existing <code>.sln</code>, <code>.slnx</code>, <code>.dtproj</code>, or standalone <code>.dtsx</code> to favorite and revisit it here.</span>
            </div>
          </div> : recentEntries.map(entry => <StartRecentEntryRow
            key={entry.id}
            entry={entry}
            onOpenRecent={onOpenRecent}
            onPinRecent={onPinRecent}
            onRemoveRecent={onRemoveRecent}
            onEditAppearance={onEditAppearance}
            onToggleFavorite={onToggleFavorite}
          />)}
        </div>
      </section>

      <section className="ssis-start-section" aria-labelledby="ssis-toolchain-heading">
        <div className="ssis-section-header">
          <h2 id="ssis-toolchain-heading">Local Toolchain &amp; Runtime Readiness</h2>
          <span className="ssis-pill ok"><Icon name="check" />No Visual Studio or VSTA required</span>
        </div>
        <div className="ssis-env-strip">
          {cards.map(card => <article key={card.id} className="ssis-env-card">
            <div className="ssis-env-card-top">
              <span className={`ssis-env-dot state-${card.state}`} aria-hidden="true" />
              <h3>{card.title}</h3>
            </div>
            <p className="ssis-env-card-sub">{card.detail}</p>
          </article>)}
        </div>
      </section>
    </div>
  </main>
}
