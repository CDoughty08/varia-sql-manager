import type { IconId } from '../../../shared/icons'
import type { Platform } from '../../../shared/commands/keybindings'
import Icon from '../Icon'

export interface SsisStartRecentEntry {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: 'sln' | 'slnx' | 'dtproj' | 'dtsx'
  readonly pinned?: boolean
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface SsisStartPageProps {
  readonly platform: Platform
  readonly recentEntries?: readonly SsisStartRecentEntry[]
  readonly liveConnectionCount?: number
  readonly onOpenSolution?: () => void
  readonly onNewProject?: () => void
  readonly onImportSsisdb?: () => void
  readonly onOpenStandalone?: () => void
  readonly onOpenRecent?: (id: string) => void
  readonly onPinRecent?: (id: string, pinned: boolean) => void
  readonly onRemoveRecent?: (id: string) => void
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

/**
 * Calm Pro empty Start Surface for SSIS Studio: entry actions (Open Solution/Project, New SSIS Project, Import from
 * SSISDB/.ispac, Open Standalone .dtsx), Recent Solutions & Projects empty state (or list once wired), and Local
 * Toolchain & Runtime Readiness cards.
 */
export default function StartPage({
  platform,
  recentEntries = [],
  liveConnectionCount = 0,
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenStandalone,
  onOpenRecent,
  onPinRecent,
  onRemoveRecent,
  onManageVault,
  statusNotice,
  onDismissNotice,
  restoringWorkspaceName
}: SsisStartPageProps) {
  const cards = readinessCards(platform)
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
            Your SQL Workbench connections and query tabs stay live while you work here.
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
          <span className="ssis-start-card-title">Open Solution / Project</span>
          <span className="ssis-start-card-desc">Open a Visual Studio <code>.sln</code>, <code>.slnx</code>, or <code>.dtproj</code>. Encrypted projects auto-unlock via your OS credential store.</span>
          <span className="ssis-start-card-foot"><span>Open workspace</span><Icon name="arrow-right" /></span>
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
              <span>Open an existing <code>.sln</code>, <code>.slnx</code>, <code>.dtproj</code>, or standalone <code>.dtsx</code> to pin and revisit it here.</span>
            </div>
          </div> : recentEntries.map(entry => <div key={entry.id} className="ssis-recent-row-wrap">
            <button type="button" className="ssis-recent-row" onClick={() => onOpenRecent?.(entry.id)}>
              <span className="ssis-recent-icon" aria-hidden="true"><Icon name={recentIcon(entry.kind)} /></span>
              <span className="ssis-recent-body">
                <span className="ssis-recent-name">{entry.name}</span>
                <span className="ssis-recent-path">{entry.path}</span>
              </span>
              {entry.pinned && <span className="ssis-pill neutral"><Icon name="pinned" />Pinned</span>}
              {entry.targetSqlVersion && <span className="ssis-pill info">{entry.targetSqlVersion}</span>}
              {entry.projectCount !== undefined && entry.projectCount > 0 && <span className="ssis-pill neutral">{entry.projectCount} {entry.projectCount === 1 ? 'project' : 'projects'}</span>}
            </button>
            {(onPinRecent || onRemoveRecent) && <div className="ssis-recent-actions">
              {onPinRecent && <button
                type="button"
                className="ui-button icon-button"
                title={entry.pinned ? 'Unpin from Recent' : 'Pin to Top'}
                aria-label={entry.pinned ? `Unpin ${entry.name}` : `Pin ${entry.name}`}
                onClick={() => onPinRecent(entry.id, !entry.pinned)}
              >
                <Icon name={entry.pinned ? 'pinned' : 'pin'} />
              </button>}
              {onRemoveRecent && <button
                type="button"
                className="ui-button icon-button"
                title="Remove from Recent"
                aria-label={`Remove ${entry.name} from Recent`}
                onClick={() => onRemoveRecent(entry.id)}
              >
                <Icon name="close" />
              </button>}
            </div>}
          </div>)}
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
