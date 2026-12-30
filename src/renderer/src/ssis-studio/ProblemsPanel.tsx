// Unified Calm Pro Problems Panel displaying offline Best-Practices Linter rules (SSIS001-SSIS012)
// alongside explicit on-demand live COM Validate Package diagnostics (PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useId, useMemo, useState } from 'react'
import {
  ssisDiagnosticsLimits,
  ssisDiagnosticSources,
  type SsisDiagnosticItem,
  type SsisDiagnosticSeverity,
  type SsisDiagnosticSource
} from '../../../shared/ssis-studio/diagnostics'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import ReservedLabel from '../kit/ReservedLabel'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import BarChoice from './BarChoice'
import ToolbarOverflow, { overflowFigure, overflowItem, overflowLabel } from './ToolbarOverflow'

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
  /** Whether a problem has a place to go to; without one its row has no arrow. */
  readonly canJumpToDiagnostic: (diagnostic: SsisDiagnosticItem) => boolean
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
  canJumpToDiagnostic,
  onJumpToDiagnostic
}: ProblemsPanelProps) {
  const filterId = useId()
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

  const maxProblems = ssisDiagnosticsLimits.maxDiagnostics * ssisDiagnosticSources.length
  const counted = (value: string, name: string, count: number) => ({ value, label: `${name} ${count}`, widest: `${name} ${maxProblems}` })
  const severities = [
    counted('all', 'All', counts.total),
    counted('error', 'Errors', counts.errors),
    counted('warning', 'Warnings', counts.warnings),
    counted('info', 'Info', counts.infos)
  ]
  const sources = [
    { value: 'all', label: 'All Sources' },
    counted('linter', 'Linter', linterDiagnostics.length),
    counted('validate', 'Validate', validationDiagnostics.length)
  ]
  const chooseSeverity = (next: string) => setSeverityFilter(next as ProblemSeverityFilter)
  const chooseSource = (next: string) => setSourceFilter(next as ProblemSourceFilter)

  return <div className="ssis-problems-panel" role="region" aria-label={`Problems for ${packageName}`}>
    <div className="ssis-problems-toolbar" role="toolbar" aria-label="Problems controls">
      <BarChoice label="Problem severity" value={severityFilter} options={severities} onChange={chooseSeverity}>
        <Segmented id={`${filterId}-severity`} label="Problem severity" value={severityFilter} onChange={chooseSeverity} segments={severities} />
      </BarChoice>

      <span {...overflowLabel(1)} className="ssis-bar-sep" aria-hidden="true" />

      <BarChoice label="Problem source" value={sourceFilter} options={sources} onChange={chooseSource}>
        <Segmented id={`${filterId}-source`} label="Problem source" value={sourceFilter} onChange={chooseSource} segments={sources} />
      </BarChoice>

      <div className="ssis-bar-spacer" />

      {configLoaded && <span {...overflowFigure} className="ssis-pill neutral ssis-problem-config-pill" title="Custom .varia/linter.json rules active">
        linter.json
      </span>}

      <SearchField className="ssis-exec-search-box" label="Filter problems" placeholder="Filter problems" value={search} onChange={setSearch} />

      <button
        type="button"
        {...overflowItem}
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
        {...overflowItem}
        className="ui-button ssis-run-btn"
        data-control-variant="secondary"
        disabled={validating || !!validateDisabledReason}
        title={validateDisabledReason ?? 'Run explicit on-demand COM Executable.Validate(...) via Varia.SsisHost without executing tasks'}
        onClick={onValidatePackage}
      >
        <Icon name={validating ? 'loading' : 'verified'} spin={validating} />
        <ReservedLabel text={validating ? 'Validating…' : 'Validate'} options={['Validating…', 'Validate']} />
      </button>

      {(validationDiagnostics.length > 0 || !!validationSummary) && onClearValidation && <button
        type="button"
        {...overflowItem}
        className="ui-button icon-button"
        title="Clear live validation results"
        aria-label="Clear live validation results"
        onClick={onClearValidation}
      >
        <Icon name="clear-all" />
      </button>}
      <ToolbarOverflow />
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
      {filtered.length === 0 ? linting
        ? <EmptyState icon="loading" title="Checking the package…" />
        : combined.length === 0
          ? <EmptyState icon="pass" title="No problems found" detail="The offline checks found nothing. Validate also checks the package with the SSIS runtime." />
          : <EmptyState icon="filter" title="No matching problems" detail="No problem matches the severity, source and text filters." /> : filtered.map((diag, idx) => {
        const jumpable = canJumpToDiagnostic(diag)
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
