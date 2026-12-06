// Calm Pro SSIS Portability Report Drawer & 1-click Tier A -> Tier B Roslyn Migration Preview (PR 8A-2).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useMemo, useState } from 'react'
import {
  SSIS_TARGET_LOCAL_WINDOWS_ID,
  portabilityTierLabel,
  portabilityTierShortLabel,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityFinding,
  type SsisPortabilityRemediation,
  type SsisPortabilityReport,
  type SsisPortabilityTier,
  type SsisTierBMigrationApplyResult,
  type SsisTierBMigrationPreview
} from '../../../shared/ssis-studio/portability'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import MonacoDiffField from './MonacoDiffField'

export interface PortabilityDrawerProps {
  readonly open: boolean
  readonly report: SsisPortabilityReport | null
  readonly loading: boolean
  readonly error?: string
  readonly projectId?: string
  readonly packageId: string
  readonly targets?: SsisExecutionTargetsSnapshot | null
  readonly onReanalyze: () => void
  readonly onSelectTarget?: (targetId: string) => void
  readonly onJumpToNode: (finding: SsisPortabilityFinding) => void
  readonly onPreviewTierBMigration?: (sourcePath: string, finding?: SsisPortabilityFinding) => Promise<SsisTierBMigrationPreview>
  readonly onApplyTierBMigration?: (preview: SsisTierBMigrationPreview) => Promise<SsisTierBMigrationApplyResult>
  readonly onClose: () => void
}

type TierFilter = 'all' | SsisPortabilityTier

function tierToneClass(tier: SsisPortabilityTier): string {
  switch (tier) {
    case 'nativeCrossPlatform': return 'is-native'
    case 'translatedCrossPlatform': return 'is-translated'
    case 'windowsRequired': return 'is-windows'
    case 'missingDependency': return 'is-blocker'
  }
}

function tierIcon(tier: SsisPortabilityTier): IconId {
  switch (tier) {
    case 'nativeCrossPlatform': return 'pass'
    case 'translatedCrossPlatform': return 'arrow-swap'
    case 'windowsRequired': return 'ssis-host'
    case 'missingDependency': return 'error'
  }
}

function surfaceLabel(surface: string): string {
  switch (surface) {
    case 'controlFlow': return 'Control Flow'
    case 'dataFlow': return 'Data Flow'
    case 'connections': return 'Connection Managers'
    case 'script': return 'Script'
    case 'package': return 'Package'
    default: return surface
  }
}

export default function PortabilityDrawer({
  open,
  report,
  loading,
  error,
  projectId,
  packageId,
  targets,
  onReanalyze,
  onSelectTarget,
  onJumpToNode,
  onPreviewTierBMigration,
  onApplyTierBMigration,
  onClose
}: PortabilityDrawerProps) {
  const [tierFilter, setTierFilter] = useState<TierFilter>('all')
  const [categoryFilter, setCategoryFilter] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [migrationLoadingPath, setMigrationLoadingPath] = useState<string | null>(null)
  const [migrationPreview, setMigrationPreview] = useState<SsisTierBMigrationPreview | null>(null)
  const [migrationFileIdx, setMigrationFileIdx] = useState(0)
  const [migrationApplying, setMigrationApplying] = useState(false)
  const [migrationError, setMigrationError] = useState('')
  const [migrationNotice, setMigrationNotice] = useState('')

  useEffect(() => {
    if (!open) {
      setMigrationPreview(null)
      setMigrationError('')
    }
  }, [open, packageId])

  const allFindings = useMemo<readonly SsisPortabilityFinding[]>(() => {
    if (!report) return []
    const byId = new Map<string, SsisPortabilityFinding>()
    if (report.targetVerdict) {
      for (const f of report.targetVerdict.blockers) byId.set(f.id, f)
      for (const f of report.targetVerdict.warnings) if (!byId.has(f.id)) byId.set(f.id, f)
      for (const f of report.targetVerdict.infoNotes) if (!byId.has(f.id)) byId.set(f.id, f)
    }
    for (const f of report.findings) {
      if (!byId.has(f.id)) byId.set(f.id, f)
    }
    return [...byId.values()]
  }, [report])

  const categories = useMemo(() => {
    const set = new Set<string>()
    for (const f of allFindings) {
      if (f.category) set.add(f.category)
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [allFindings])

  const filteredFindings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return allFindings.filter(f => {
      if (tierFilter !== 'all' && f.tier !== tierFilter) return false
      if (categoryFilter !== 'all' && f.category !== categoryFilter) return false
      if (!q) return true
      return f.ruleCode.toLowerCase().includes(q)
        || f.title.toLowerCase().includes(q)
        || f.message.toLowerCase().includes(q)
        || f.nodeName.toLowerCase().includes(q)
        || (f.providerOrComponent?.toLowerCase().includes(q) ?? false)
        || f.category.toLowerCase().includes(q)
    })
  }, [allFindings, tierFilter, categoryFilter, searchQuery])

  const handleOpenMigration = async (sourcePath: string, finding?: SsisPortabilityFinding) => {
    if (!onPreviewTierBMigration) return
    setMigrationError('')
    setMigrationNotice('')
    setMigrationLoadingPath(sourcePath)
    try {
      const preview = await onPreviewTierBMigration(sourcePath, finding)
      setMigrationPreview(preview)
      const firstChanged = preview.files.findIndex(f => f.changed)
      setMigrationFileIdx(firstChanged >= 0 ? firstChanged : 0)
    } catch (err) {
      setMigrationError(err instanceof Error ? err.message : 'Could not generate Tier A to Tier B migration preview.')
    } finally {
      setMigrationLoadingPath(null)
    }
  }

  const handleApplyMigration = async () => {
    if (!migrationPreview || !onApplyTierBMigration || !migrationPreview.canMigrate) return
    setMigrationApplying(true)
    setMigrationError('')
    try {
      const result = await onApplyTierBMigration(migrationPreview)
      setMigrationPreview(null)
      setMigrationNotice(`Migrated ${result.sourcePath} to Tier B (${result.targetFramework}; updated ${result.updatedFiles.length} file${result.updatedFiles.length === 1 ? '' : 's'}).`)
      onReanalyze()
    } catch (err) {
      setMigrationError(err instanceof Error ? err.message : 'Could not apply Tier B script migration.')
    } finally {
      setMigrationApplying(false)
    }
  }

  const resolveSwitchTargetId = (rem: SsisPortabilityRemediation): string | undefined => {
    if (rem.targetId) return rem.targetId
    const winTarget = targets?.targets.find(t => t.kind === 'localWindows' && t.available)
      ?? targets?.targets.find(t => t.kind === 'remoteWindows' && t.available)
      ?? targets?.targets.find(t => t.kind === 'localWindows')
    return winTarget?.targetId ?? SSIS_TARGET_LOCAL_WINDOWS_ID
  }

  const handleRemediationClick = (rem: SsisPortabilityRemediation, finding?: SsisPortabilityFinding) => {
    if (rem.kind === 'switchTarget' && onSelectTarget) {
      const targetId = resolveSwitchTargetId(rem)
      if (targetId) onSelectTarget(targetId)
      return
    }
    if (rem.kind === 'migrateTierB' && rem.scriptSourcePath && onPreviewTierBMigration) {
      void handleOpenMigration(rem.scriptSourcePath, finding)
      return
    }
    if (finding) {
      onJumpToNode(finding)
    } else if (rem.nodeId) {
      const matched = allFindings.find(f => f.nodeId === rem.nodeId)
      if (matched) onJumpToNode(matched)
    }
  }

  if (!open) return null

  const activeTargetLabel = report?.resolvedTargetLabel
    ?? targets?.targets.find(t => t.targetId === targets.resolvedTargetId)?.label
    ?? 'Auto'
  const summary = report?.summary
  const verdict = report?.targetVerdict
  const activeMigrationFile = migrationPreview?.files[migrationFileIdx] ?? migrationPreview?.files[0]

  return <>
    <aside
      className="ssis-port-drawer"
      role="region"
      aria-label={`Portability Report${report ? ` for ${report.packageName}` : ''}`}
      data-testid="ssis-portability-drawer"
    >
      <div className="ssis-port-drawer-hdr">
        <div className="ssis-port-drawer-title">
          <Icon name="shield" />
          <strong>Portability Report</strong>
          <span className="ssis-port-target-chip" title={`Evaluated against ${activeTargetLabel}`}>
            <Icon name="server" />
            <span>{activeTargetLabel}</span>
          </span>
          {report && <span className="ssis-port-elapsed">{report.elapsedMs} ms</span>}
        </div>
        <div className="ssis-port-drawer-actions">
          <button
            type="button"
            className="ui-button icon-button"
            disabled={loading}
            title="Re-analyze package portability"
            aria-label="Re-analyze portability"
            onClick={onReanalyze}
          >
            <Icon name={loading ? 'loading' : 'refresh'} spin={loading} />
          </button>
          <button
            type="button"
            className="ui-button icon-button"
            title="Close Portability Report"
            aria-label="Close Portability Report"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      {error && <div className="ssis-port-banner is-error" role="alert">
        <Icon name="error" />
        <span>{error}</span>
      </div>}

      {migrationError && <div className="ssis-port-banner is-error" role="alert">
        <Icon name="error" />
        <span>{migrationError}</span>
        <button type="button" className="ui-button icon-button" aria-label="Dismiss migration error" onClick={() => setMigrationError('')}>
          <Icon name="close" />
        </button>
      </div>}

      {migrationNotice && <div className="ssis-port-banner is-ok" role="status">
        <Icon name="pass" />
        <span>{migrationNotice}</span>
        <button type="button" className="ui-button icon-button" aria-label="Dismiss migration notice" onClick={() => setMigrationNotice('')}>
          <Icon name="close" />
        </button>
      </div>}

      {loading && !report && <div className="ssis-port-empty" role="status">
        <Icon name="loading" spin />
        <span>Analyzing tasks, connections, expressions, and script binaries...</span>
      </div>}

      {report && summary && <>
        <div className="ssis-port-summary-strip">
          <div className="ssis-port-overall-row">
            <span className={`ssis-port-tier-pill ${tierToneClass(report.overallTier)}`}>
              <Icon name={tierIcon(report.overallTier)} />
              <span>{portabilityTierLabel(report.overallTier)}</span>
            </span>
            <span
              className={`ssis-port-hybrid-pill ${summary.hybridEligible ? 'is-eligible' : 'is-blocked'}`}
              title={summary.hybridEligible
                ? 'Eligible for Phase 8F Task-Level Hybrid Split execution (cross-platform .NET + remote Windows leaf tasks).'
                : (summary.hybridBlockedReasons.join(' | ') || 'Hybrid split execution is not applicable for this package.')}
            >
              <Icon name={summary.hybridEligible ? 'zap' : 'info'} />
              <span>{summary.hybridEligible ? 'Hybrid Split Eligible' : 'Hybrid Split N/A'}</span>
            </span>
          </div>

          {!summary.hybridEligible && summary.hybridBlockedReasons.length > 0 && <ul className="ssis-port-hybrid-reasons" aria-label="Hybrid split reasons">
            {summary.hybridBlockedReasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>}

          <div className="ssis-port-counts" role="tablist" aria-label="Filter findings by portability tier">
            <button
              type="button"
              role="tab"
              aria-selected={tierFilter === 'all'}
              className={`ssis-port-count-chip${tierFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => setTierFilter('all')}
            >
              <span>All</span>
              <strong>{allFindings.length}</strong>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tierFilter === 'missingDependency'}
              className={`ssis-port-count-chip is-blocker${tierFilter === 'missingDependency' ? ' is-active' : ''}`}
              onClick={() => setTierFilter('missingDependency')}
            >
              <span>Blockers</span>
              <strong>{summary.missingDependencyCount}</strong>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tierFilter === 'windowsRequired'}
              className={`ssis-port-count-chip is-windows${tierFilter === 'windowsRequired' ? ' is-active' : ''}`}
              onClick={() => setTierFilter('windowsRequired')}
            >
              <span>Windows</span>
              <strong>{summary.windowsRequiredCount}</strong>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tierFilter === 'translatedCrossPlatform'}
              className={`ssis-port-count-chip is-translated${tierFilter === 'translatedCrossPlatform' ? ' is-active' : ''}`}
              onClick={() => setTierFilter('translatedCrossPlatform')}
            >
              <span>Translated</span>
              <strong>{summary.translatedCount}</strong>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tierFilter === 'nativeCrossPlatform'}
              className={`ssis-port-count-chip is-native${tierFilter === 'nativeCrossPlatform' ? ' is-active' : ''}`}
              onClick={() => setTierFilter('nativeCrossPlatform')}
            >
              <span>Native</span>
              <strong>{summary.nativeCount}</strong>
            </button>
          </div>
        </div>

        {verdict && <div className={`ssis-port-verdict ${verdict.canExecute ? 'is-ready' : 'is-blocked'}`} data-testid="ssis-port-verdict">
          <div className="ssis-port-verdict-top">
            <Icon name={verdict.canExecute ? 'pass' : 'error'} />
            <div className="ssis-port-verdict-text">
              <strong>{verdict.canExecute ? 'Ready on Selected Target' : 'Blocked on Selected Target'}</strong>
              <p>{verdict.summary}</p>
            </div>
          </div>
          <div className="ssis-port-verdict-meta">
            <span>{verdict.blockers.length} blocker{verdict.blockers.length === 1 ? '' : 's'}</span>
            <span>{verdict.warnings.length} warning{verdict.warnings.length === 1 ? '' : 's'}</span>
            <span>{verdict.infoNotes.length} info</span>
          </div>
          {verdict.recommendedActions.length > 0 && <div className="ssis-port-verdict-actions">
            {verdict.recommendedActions.map((action, idx) => {
              const isMigrate = action.kind === 'migrateTierB'
              const isBusy = isMigrate && !!action.scriptSourcePath && migrationLoadingPath === action.scriptSourcePath
              const disabled = (isMigrate && (!onPreviewTierBMigration || !projectId || !action.scriptSourcePath))
                || (action.kind === 'switchTarget' && !onSelectTarget)
                || isBusy
              return <button
                key={`${action.kind}-${idx}`}
                type="button"
                className={`ui-button ssis-port-action-btn${idx === 0 ? ' primary' : ''}`}
                data-control-variant={idx === 0 ? undefined : 'secondary'}
                disabled={disabled}
                onClick={() => handleRemediationClick(action)}
              >
                <Icon name={isBusy ? 'loading' : isMigrate ? 'ssis-script' : action.kind === 'switchTarget' ? 'arrow-swap' : 'tools'} spin={isBusy} />
                <span>{action.label}</span>
              </button>
            })}
          </div>}
        </div>}

        <div className="ssis-port-filters">
          <label className="ssis-port-search-wrap">
            <Icon name="search" />
            <input
              type="search"
              className="ssis-port-search-input"
              placeholder="Filter rule, node, or component..."
              aria-label="Filter portability findings"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </label>
          <select
            className="ssis-port-category-select"
            aria-label="Filter by portability category"
            value={categoryFilter}
            onChange={e => setCategoryFilter(e.target.value)}
          >
            <option value="all">All Categories</option>
            {categories.map(cat => (
              <option key={cat} value={cat}>{cat}</option>
            ))}
          </select>
        </div>

        <div className="ssis-port-list" role="list" aria-label="Portability findings">
          {filteredFindings.length === 0 && <div className="ssis-port-empty">
            <Icon name="pass" />
            <span>
              {allFindings.length === 0
                ? 'No portability blockers or translation notes found. Package is 100% native cross-platform.'
                : 'No portability findings match the current filter.'}
            </span>
          </div>}

          {filteredFindings.map(finding => {
            const rem = finding.remediation
            const canMigrate = rem?.kind === 'migrateTierB' && !!rem.scriptSourcePath && !!onPreviewTierBMigration && !!projectId
            const canSwitch = rem?.kind === 'switchTarget' && !!onSelectTarget
            const isMigratingThis = canMigrate && migrationLoadingPath === rem?.scriptSourcePath
            const canJump = !!(finding.nodeId || finding.dataFlowTaskId || finding.surface === 'connections' || finding.nodeName)

            return <article
              key={finding.id}
              role="listitem"
              className={`ssis-port-card ${tierToneClass(finding.tier)}`}
              data-testid={`ssis-port-finding-${finding.ruleCode}`}
            >
              <div className="ssis-port-card-hdr">
                <span className={`ssis-port-tier-dot ${tierToneClass(finding.tier)}`} aria-hidden="true" />
                <span className="ssis-port-rule-code">{finding.ruleCode}</span>
                <span className={`ssis-port-card-tier ${tierToneClass(finding.tier)}`}>{portabilityTierShortLabel(finding.tier)}</span>
                <span className="ssis-port-card-cat">{finding.category}</span>
                <span className="ssis-port-card-surface">{surfaceLabel(finding.surface)}</span>
              </div>

              <div className="ssis-port-card-title">{finding.title}</div>

              <div className="ssis-port-card-node">
                <strong>{finding.nodeName}</strong>
                {finding.providerOrComponent && <code className="ssis-port-mono-tag">{finding.providerOrComponent}</code>}
              </div>

              <p className="ssis-port-card-msg">{finding.message}</p>

              <div className="ssis-port-card-actions">
                {canJump && <button
                  type="button"
                  className="ui-button ssis-port-mini-btn"
                  data-control-variant="secondary"
                  title={`Jump to ${finding.nodeName}`}
                  onClick={() => onJumpToNode(finding)}
                >
                  <Icon name="go-to-file" />
                  <span>Jump to Node</span>
                </button>}

                {canMigrate && rem && <button
                  type="button"
                  className="ui-button primary ssis-port-mini-btn"
                  disabled={isMigratingThis}
                  data-testid="ssis-port-migrate-tierb-btn"
                  onClick={() => handleRemediationClick(rem, finding)}
                >
                  <Icon name={isMigratingThis ? 'loading' : 'ssis-script'} spin={isMigratingThis} />
                  <span>{isMigratingThis ? 'Analyzing C#...' : rem.label}</span>
                </button>}

                {canSwitch && rem && <button
                  type="button"
                  className="ui-button ssis-port-mini-btn"
                  data-control-variant="secondary"
                  onClick={() => handleRemediationClick(rem, finding)}
                >
                  <Icon name="arrow-swap" />
                  <span>{rem.label}</span>
                </button>}
              </div>
            </article>
          })}
        </div>
      </>}
    </aside>

    {migrationPreview && <div
      className="ssis-port-migration-backdrop"
      role="presentation"
      onClick={e => { if (e.target === e.currentTarget && !migrationApplying) setMigrationPreview(null) }}
      onKeyDown={e => { if (e.key === 'Escape' && !migrationApplying) setMigrationPreview(null) }}
    >
      <div
        className="ssis-port-migration-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Tier A to Tier B Script Migration Preview"
        data-testid="ssis-tierb-migration-modal"
      >
        <div className="ssis-port-mig-hdr">
          <div className="ssis-port-mig-title">
            <Icon name="ssis-script" />
            <div>
              <h3>Migrate Script to Tier B (.NET Cross-Platform)</h3>
              <span className="ssis-port-mig-sub">{migrationPreview.sourcePath}</span>
            </div>
          </div>
          <div className="ssis-port-mig-hdr-right">
            <span className={`ssis-port-tier-pill ${migrationPreview.canMigrate ? 'is-native' : 'is-blocker'}`}>
              <Icon name={migrationPreview.canMigrate ? 'pass' : 'error'} />
              <span>{migrationPreview.canMigrate ? 'Ready to Migrate' : 'Migration Blocked'}</span>
            </span>
            <button
              type="button"
              className="ui-button icon-button"
              disabled={migrationApplying}
              aria-label="Close migration preview"
              onClick={() => setMigrationPreview(null)}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        <div className="ssis-port-mig-body">
          {migrationPreview.blockers.length > 0 && <div className="ssis-port-mig-callout is-blocker" role="alert">
            <div className="ssis-port-mig-callout-hdr">
              <Icon name="error" />
              <strong>{migrationPreview.blockers.length} Windows-Only API Blocker{migrationPreview.blockers.length === 1 ? '' : 's'}</strong>
            </div>
            <ul>
              {migrationPreview.blockers.map((b, idx) => (
                <li key={idx}><code>{b.relativePath}:{b.line}</code> <strong>{b.symbol}</strong> - {b.message}</li>
              ))}
            </ul>
          </div>}

          {migrationPreview.warnings.length > 0 && <div className="ssis-port-mig-callout is-warn">
            <div className="ssis-port-mig-callout-hdr">
              <Icon name="warning" />
              <strong>{migrationPreview.warnings.length} Review Note{migrationPreview.warnings.length === 1 ? '' : 's'}</strong>
            </div>
            <ul>
              {migrationPreview.warnings.map((w, idx) => (
                <li key={idx}><code>{w.relativePath}:{w.line}</code> <strong>{w.symbol}</strong> - {w.message}</li>
              ))}
            </ul>
          </div>}

          {migrationPreview.changes.length > 0 && <div className="ssis-port-mig-changes">
            <strong>Roslyn Rewrites:</strong>
            <ul>
              {migrationPreview.changes.map((ch, idx) => (
                <li key={idx}>{ch}</li>
              ))}
            </ul>
          </div>}

          {migrationPreview.files.length > 1 && <div className="ssis-port-mig-files" role="tablist" aria-label="Migrated C# files">
            {migrationPreview.files.map((file, idx) => (
              <button
                key={file.relativePath}
                type="button"
                role="tab"
                aria-selected={idx === migrationFileIdx}
                className={`ssis-port-mig-file-tab${idx === migrationFileIdx ? ' is-active' : ''}`}
                onClick={() => setMigrationFileIdx(idx)}
              >
                <Icon name="file-code" />
                <span>{file.relativePath}</span>
                {file.changed && <span className="ssis-port-mig-changed-dot" title="Modified by Roslyn migrator" />}
              </button>
            ))}
          </div>}

          {activeMigrationFile && <div className="ssis-port-mig-diff-wrap">
            <MonacoDiffField
              original={activeMigrationFile.originalContent}
              modified={activeMigrationFile.migratedContent}
              detectedLanguage="csharp"
              title={activeMigrationFile.relativePath}
              beforeLabel="Tier A (net472)"
              afterLabel="Tier B (.NET)"
              height={320}
              ariaLabel={`Tier A to Tier B C# migration diff for ${activeMigrationFile.relativePath}`}
            />
          </div>}
        </div>

        <div className="ssis-port-mig-ftr">
          <span className="ssis-port-mig-hint">
            Updates C# files and <code>varia.script.json</code> only when you confirm.
          </span>
          <div className="ssis-port-mig-ftr-actions">
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={migrationApplying}
              onClick={() => setMigrationPreview(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="ui-button primary"
              disabled={migrationApplying || !migrationPreview.canMigrate || !onApplyTierBMigration}
              data-testid="ssis-tierb-migration-apply-btn"
              onClick={() => { void handleApplyMigration() }}
            >
              <Icon name={migrationApplying ? 'loading' : 'check'} spin={migrationApplying} />
              <span>{migrationApplying ? 'Applying Migration...' : 'Apply Tier B Migration'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>}
  </>
}
