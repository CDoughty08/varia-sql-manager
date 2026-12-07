// Unified Calm Pro Problems Panel displaying offline Best-Practices Linter rules (SSIS001-SSIS012)
// alongside explicit on-demand live COM Validate Package diagnostics (PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useMemo, useState } from 'react'
import type {
  SsisDiagnosticItem,
  SsisDiagnosticSeverity,
  SsisDiagnosticSource
} from '../../../shared/ssis-studio/diagnostics'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'

export type ProblemSeverityFilter = 'all' | SsisDiagnosticSeverity
export type ProblemSourceFilter = 'all' | SsisDiagnosticSource

export interface ProblemsPanelProps {
  readonly packageName: string
  readonly linterDiagnostics: readonly SsisDiagnosticItem[]
  readonly validationDiagnostics: readonly SsisDiagnosticItem[]
  readonly linting: boolean
  readonly validating: boolean
  readonly lintError?: string
  readonly validationSummary?: string
  readonly validationStatus?: 'idle' | 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
  readonly validationMode?: 'package' | 'project'
  readonly validationElapsedMs?: number
  readonly validationStale?: boolean
  readonly configLoaded?: boolean
  readonly truncated?: boolean
  readonly validateDisabledReason?: string
  readonly onRefreshLint: () => void
  readonly onValidatePackage: () => void
  readonly onClearValidation?: () => void
  readonly onJumpToDiagnostic: (diagnostic: SsisDiagnosticItem) => void
}

function severityIcon(severity: SsisDiagnosticSeverity): IconId {
  if (severity === 'error') return 'error'
  if (severity === 'warning') return 'warning'
  return 'info'
}

function severityRank(severity: SsisDiagnosticSeverity): number {
  if (severity === 'error') return 0
  if (severity === 'warning') return 1
  return 2
}

export default function ProblemsPanel({
  packageName,
  linterDiagnostics,
  validationDiagnostics,
  linting,
  validating,
  lintError,
  validationSummary,
  validationStatus = 'idle',
  validationMode,
  validationElapsedMs,
  validationStale = false,
  configLoaded,
  truncated,
  validateDisabledReason,
  onRefreshLint,
  onValidatePackage,
  onClearValidation,
  onJumpToDiagnostic
}: ProblemsPanelProps) {
  const [severityFilter, setSeverityFilter] = useState<ProblemSeverityFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<ProblemSourceFilter>('all')
  const [search, setSearch] = useState('')

  const combined = useMemo(() => {
    const all = [...validationDiagnostics, ...linterDiagnostics]
    return all.sort((a, b) => {
      const rankDiff = severityRank(a.severity) - severityRank(b.severity)
      if (rankDiff !== 0) return rankDiff
      if (a.source !== b.source) return a.source === 'validate' ? -1 : 1
      return a.code.localeCompare(b.code)
    })
  }, [linterDiagnostics, validationDiagnostics])

  const counts = useMemo(() => {
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const item of combined) {
      if (item.severity === 'error') errors++
      else if (item.severity === 'warning') warnings++
      else infos++
    }
    return { total: combined.length, errors, warnings, infos }
  }, [combined])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return combined.filter(item => {
      if (severityFilter !== 'all' && item.severity !== severityFilter) return false
      if (sourceFilter !== 'all' && item.source !== sourceFilter) return false
      if (!q) return true
      return item.code.toLowerCase().includes(q)
        || item.message.toLowerCase().includes(q)
        || (item.objectName?.toLowerCase().includes(q) ?? false)
        || (item.ruleTitle?.toLowerCase().includes(q) ?? false)
        || (item.subComponent?.toLowerCase().includes(q) ?? false)
    })
  }, [combined, severityFilter, sourceFilter, search])

  return <div className="ssis-problems-panel" role="region" aria-label={`Problems for ${packageName}`}>
    <div className="ssis-problems-toolbar">
      <div className="ssis-exec-filter-group" role="tablist" aria-label="Problem severity filters">
        <button
          type="button"
          role="tab"
          aria-selected={severityFilter === 'all'}
          className={`ssis-exec-filter-btn${severityFilter === 'all' ? ' is-active' : ''}`}
          onClick={() => setSeverityFilter('all')}
        >
          All ({counts.total})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={severityFilter === 'error'}
          className={`ssis-exec-filter-btn${severityFilter === 'error' ? ' is-active' : ''}`}
          onClick={() => setSeverityFilter('error')}
        >
          Errors ({counts.errors})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={severityFilter === 'warning'}
          className={`ssis-exec-filter-btn${severityFilter === 'warning' ? ' is-active' : ''}`}
          onClick={() => setSeverityFilter('warning')}
        >
          Warnings ({counts.warnings})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={severityFilter === 'info'}
          className={`ssis-exec-filter-btn${severityFilter === 'info' ? ' is-active' : ''}`}
          onClick={() => setSeverityFilter('info')}
        >
          Info ({counts.infos})
        </button>
      </div>

      <span className="ssis-bar-sep" aria-hidden="true" />

      <div className="ssis-exec-filter-group" role="tablist" aria-label="Problem source filters">
        <button
          type="button"
          role="tab"
          aria-selected={sourceFilter === 'all'}
          className={`ssis-exec-filter-btn${sourceFilter === 'all' ? ' is-active' : ''}`}
          onClick={() => setSourceFilter('all')}
        >
          All Sources
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sourceFilter === 'linter'}
          className={`ssis-exec-filter-btn${sourceFilter === 'linter' ? ' is-active' : ''}`}
          onClick={() => setSourceFilter('linter')}
        >
          Linter ({linterDiagnostics.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sourceFilter === 'validate'}
          className={`ssis-exec-filter-btn${sourceFilter === 'validate' ? ' is-active' : ''}`}
          onClick={() => setSourceFilter('validate')}
        >
          Validate ({validationDiagnostics.length})
        </button>
      </div>

      <div className="ssis-bar-spacer" />

      {configLoaded && <span className="ssis-pill neutral ssis-problem-config-pill" title="Custom .varia/linter.json rules active">
        linter.json
      </span>}

      <div className="ssis-exec-search-box">
        <Icon name="filter" />
        <input
          type="search"
          aria-label="Filter problems"
          placeholder="Filter problems..."
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
      </div>

      <button
        type="button"
        className="ui-button ssis-run-btn"
        data-control-variant="secondary"
        disabled={linting}
        title="Re-run offline SSIS Best-Practices Linter (zero COM, safe in Restricted Mode)"
        onClick={onRefreshLint}
      >
        <Icon name={linting ? 'loading' : 'refresh'} spin={linting} />
        <span>Re-lint</span>
      </button>

      <button
        type="button"
        className="ui-button ssis-run-btn"
        data-control-variant="secondary"
        disabled={validating || !!validateDisabledReason}
        title={validateDisabledReason ?? 'Run explicit on-demand COM Executable.Validate(...) via Varia.SsisHost without executing tasks'}
        onClick={onValidatePackage}
      >
        <Icon name={validating ? 'loading' : 'verified'} spin={validating} />
        <span>{validating ? 'Validating...' : 'Validate'}</span>
      </button>

      {(validationDiagnostics.length > 0 || !!validationSummary) && onClearValidation && <button
        type="button"
        className="ui-button icon-button"
        title="Clear live validation results"
        aria-label="Clear live validation results"
        onClick={onClearValidation}
      >
        <Icon name="clear-all" />
      </button>}
    </div>

    {(lintError || validationSummary || truncated || (validationStale && (validationDiagnostics.length > 0 || !!validationSummary))) && <div className="ssis-problems-banners">
      {lintError && <div className="ssis-problem-banner is-error" role="alert">
        <Icon name="error" />
        <span>{lintError}</span>
      </div>}
      {validationStale && (validationDiagnostics.length > 0 || !!validationSummary) && <div className="ssis-problem-banner is-warning" role="status">
        <Icon name="warning" />
        <span>Package changed since last live COM validation — click Validate to refresh validation diagnostics.</span>
      </div>}
      {validationSummary && <div className={`ssis-problem-banner is-${validationStatus === 'failed' ? 'error' : validationStatus === 'succeeded' ? 'ok' : 'info'}`} role="status">
        <Icon name={validationStatus === 'failed' ? 'error' : validationStatus === 'succeeded' ? 'pass' : 'info'} />
        <span title={validationSummary}>
          {validationSummary}
          {validationMode && validationElapsedMs !== undefined ? ` (${validationMode} mode, ${validationElapsedMs} ms)` : ''}
        </span>
      </div>}
      {truncated && <div className="ssis-problem-banner is-warning" role="status">
        <Icon name="warning" />
        <span>Diagnostic output reached the 2,000-item bound and was truncated.</span>
      </div>}
    </div>}

    <div className="ssis-problems-list" role="list" aria-label="Package diagnostics">
      {filtered.length === 0 ? <div className="ssis-exec-output-empty">
        {linting
          ? 'Running offline SSIS Best-Practices Linter...'
          : combined.length === 0
            ? 'No problems detected by the offline Best-Practices Linter. Click Validate Package to run live SSIS COM validation on demand.'
            : 'No problems match the active severity, source, or text filter.'}
      </div> : filtered.map((diag, idx) => {
        const jumpable = !!(diag.nodeId || diag.refId || diag.parentTaskId || diag.surface === 'connections')
        const targetLabel = diag.objectName || diag.subComponent || diag.surface || packageName
        const rowKey = `${diag.source}:${diag.code}:${diag.nodeId ?? diag.refId ?? ''}:${idx}`
        const content = <>
          <span className={`ssis-problem-sev is-${diag.severity}`} aria-label={diag.severity}>
            <Icon name={severityIcon(diag.severity)} />
          </span>
          <span className="ssis-problem-code" title={diag.ruleTitle ?? diag.code}>
            {diag.code}
          </span>
          <span className={`ssis-problem-source is-${diag.source}`}>
            {diag.source === 'linter' ? 'Linter' : 'Validate'}
          </span>
          <span className="ssis-problem-target" title={targetLabel}>
            {targetLabel}
          </span>
          <span className="ssis-problem-msg" title={diag.message}>
            {diag.message}
          </span>
          {jumpable && <span className="ssis-problem-jump" aria-hidden="true">
            <Icon name="go-to-file" />
          </span>}
        </>
        if (!jumpable) {
          return <div
            key={rowKey}
            role="listitem"
            className={`ssis-problem-row is-${diag.severity}`}
            title={diag.message}
          >
            {content}
          </div>
        }
        return <button
          key={rowKey}
          type="button"
          role="listitem"
          className={`ssis-problem-row is-${diag.severity} is-jumpable`}
          title={`Jump to ${targetLabel}`}
          onClick={() => onJumpToDiagnostic(diag)}
        >
          {content}
        </button>
      })}
    </div>
  </div>
}
