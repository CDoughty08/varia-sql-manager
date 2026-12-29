// Unified Calm Pro Problems Panel displaying offline Best-Practices Linter rules (SSIS001-SSIS012)
// alongside explicit on-demand live COM Validate Package diagnostics (PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useId, useMemo, useState } from 'react'
import {
  countMergedDiagnostics,
  diagnosticTargetLabel,
  mergeSsisDiagnostics,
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
import StateChipPopover, { type StateChipTone } from '../kit/StateChipPopover'
import BarChoice from './BarChoice'
import ToolbarOverflow, { overflowFigure, overflowItem, overflowLabel, overflowText } from './ToolbarOverflow'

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
  const [statusPopoverOpen, setStatusPopoverOpen] = useState(false)
  const [lintErrorOpen, setLintErrorOpen] = useState(false)

  const combined = useMemo(
    () => mergeSsisDiagnostics(validationDiagnostics, linterDiagnostics, packageName),
    [linterDiagnostics, validationDiagnostics, packageName]
  )

  const counts = useMemo(() => countMergedDiagnostics(combined), [combined])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return combined.filter(entry => {
      if (severityFilter !== 'all' && entry.severity !== severityFilter) return false
      if (sourceFilter !== 'all' && !entry.sources.includes(sourceFilter)) return false
      if (!q) return true
      const { item } = entry
      return item.code.toLowerCase().includes(q)
        || item.message.toLowerCase().includes(q)
        || (item.objectName?.toLowerCase().includes(q) ?? false)
        || (item.ruleTitle?.toLowerCase().includes(q) ?? false)
        || (item.subComponent?.toLowerCase().includes(q) ?? false)
    })
  }, [combined, severityFilter, sourceFilter, search])

  const hasMergedSources = useMemo(() => filtered.some(entry => entry.sources.length > 1), [filtered])

  const counted = (value: string, name: string, count: number) => ({ value, label: `${name} (${count})`, widest: `${name} (999)` })
  const severities = [
    counted('all', 'All', counts.total),
    counted('error', 'Errors', counts.errors),
    counted('warning', 'Warnings', counts.warnings),
    counted('info', 'Info', counts.infos)
  ]
  const sources = [
    { value: 'all', label: 'All Sources' },
    counted('linter', 'Linter', counts.linterCount),
    counted('validate', 'Validate', counts.validateCount)
  ]
  const chooseSeverity = (next: string) => setSeverityFilter(next as ProblemSeverityFilter)
  const chooseSource = (next: string) => setSourceFilter(next as ProblemSourceFilter)

  const hasStaleNotice = validationStale && (validationDiagnostics.length > 0 || !!validationSummary)
  const hasValidationChip = Boolean(validationSummary || hasStaleNotice || truncated)
  const validationMeta = validationMode && validationElapsedMs !== undefined
    ? ` (${validationMode} mode, ${validationElapsedMs} ms)`
    : ''
  const validationFullText = validationSummary
    ? `${validationSummary}${validationMeta}`
    : hasStaleNotice
      ? 'Package changed since last live COM validation — click Validate to refresh validation diagnostics.'
      : 'Diagnostic output reached the 2,000-item bound and was truncated.'
  const validationChipTone: StateChipTone = validationStatus === 'failed'
    ? 'error'
    : (hasStaleNotice || truncated)
      ? 'warning'
      : validationStatus === 'succeeded'
        ? 'success'
        : 'info'
  const validationChipIcon: IconId = validationChipTone === 'error'
    ? 'error'
    : validationChipTone === 'warning'
      ? 'warning'
      : validationChipTone === 'success'
        ? 'pass'
        : 'info'
  const validationChipLabel = hasStaleNotice
    ? 'Validation stale'
    : validationSummary
      ? `${validationSummary}${validationMeta}`
      : '2,000-item limit reached'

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

      {lintError && <StateChipPopover
        open={lintErrorOpen}
        onOpenChange={setLintErrorOpen}
        tone="error"
        placement="above"
        align="end"
        triggerClassName="ssis-problem-status-chip"
        triggerTitle={lintError}
        triggerAriaLabel={`Linter error: ${lintError}`}
        triggerDataAttributes={overflowText}
        triggerContent={<>
          <Icon name="error" />
          <span className="ssis-problem-status-text">{lintError}</span>
        </>}
        popoverRole="alert"
        popoverAriaLabel="Linter error details"
      >
        <div className="ssis-problem-status-popover">
          <div className="ssis-problem-status-popover-row is-error">
            <Icon name="error" />
            <span>{lintError}</span>
          </div>
        </div>
      </StateChipPopover>}

      {hasValidationChip && <StateChipPopover
        open={statusPopoverOpen}
        onOpenChange={setStatusPopoverOpen}
        tone={validationChipTone}
        placement="above"
        align="end"
        triggerClassName="ssis-problem-status-chip"
        triggerTitle={validationSummary ?? validationFullText}
        triggerAriaLabel={`Validation result: ${validationFullText}`}
        triggerDataAttributes={overflowText}
        triggerContent={<>
          <Icon name={validationChipIcon} />
          <span className="ssis-problem-status-text" title={validationSummary ?? validationFullText}>{validationChipLabel}</span>
        </>}
        popoverRole="status"
        popoverAriaLabel="Validation result details"
      >
        <div className="ssis-problem-status-popover">
          {validationSummary && <div className={`ssis-problem-status-popover-row is-${validationStatus === 'failed' ? 'error' : validationStatus === 'succeeded' ? 'ok' : 'info'}`}>
            <Icon name={validationStatus === 'failed' ? 'error' : validationStatus === 'succeeded' ? 'pass' : 'info'} />
            <span>{validationSummary}{validationMeta}</span>
          </div>}
          {hasStaleNotice && <div className="ssis-problem-status-popover-row is-warning">
            <Icon name="warning" />
            <span>Package changed since last live COM validation — click Validate to refresh validation diagnostics.</span>
          </div>}
          {truncated && <div className="ssis-problem-status-popover-row is-warning">
            <Icon name="warning" />
            <span>Diagnostic output reached the 2,000-item bound and was truncated.</span>
          </div>}
        </div>
      </StateChipPopover>}

      {configLoaded && <span {...overflowFigure} className="ssis-pill neutral ssis-problem-config-pill" title="Custom .varia/linter.json rules active">
        linter.json
      </span>}

      <SearchField className="ssis-exec-search-box" label="Filter problems" placeholder="Filter problems…" value={search} onChange={setSearch} />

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

    <div className={`ssis-problems-list${hasMergedSources ? ' has-merged-sources' : ''}`} role="list" aria-label="Package diagnostics">
      {filtered.length === 0 ? linting
        ? <EmptyState icon="loading" title="Checking the package…" />
        : combined.length === 0
          ? <EmptyState icon="pass" title="No problems found" detail="The offline checks found nothing. Validate also checks the package with the SSIS runtime." />
          : <EmptyState icon="filter" title="No matching problems" detail="No problem matches the severity, source and text filters." /> : filtered.map((entry, idx) => {
        const diag = entry.item
        const jumpable = canJumpToDiagnostic(diag)
        const targetLabel = diagnosticTargetLabel(diag, packageName)
        const rowKey = `${entry.sources.join('+')}:${diag.code}:${diag.nodeId ?? diag.refId ?? ''}:${idx}`
        const content = <>
          <span className={`ssis-problem-sev is-${entry.severity}`} aria-label={entry.severity}>
            <Icon name={severityIcon(entry.severity)} />
          </span>
          <span className="ssis-problem-code" title={diag.ruleTitle ?? diag.code}>
            {diag.code}
          </span>
          <span className="ssis-problem-sources">
            {entry.sources.map(src => <span key={src} className={`ssis-problem-source is-${src}`}>
              {src === 'linter' ? 'Linter' : 'Validate'}
            </span>)}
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
            className={`ssis-problem-row is-${entry.severity}`}
            title={diag.message}
          >
            {content}
          </div>
        }
        return <button
          key={rowKey}
          type="button"
          role="listitem"
          className={`ssis-problem-row is-${entry.severity} is-jumpable`}
          title={`Jump to ${targetLabel}`}
          onClick={() => onJumpToDiagnostic(diag)}
        >
          {content}
        </button>
      })}
    </div>
  </div>
}
