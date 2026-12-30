// Unified Calm Pro Problems Panel displaying offline Best-Practices Linter rules (SSIS001-SSIS012)
// alongside explicit on-demand live COM Validate Package diagnostics (PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useId, useMemo, useState } from 'react'
import {
  countMergedDiagnostics,
  diagnosticTargetLabel,
  mergeSsisDiagnostics,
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
import StateChipPopover, { type StateChipTone } from '../kit/StateChipPopover'
import BarChoice from './BarChoice'
import ToolbarOverflow, { overflowFigure, overflowItem, overflowLabel, overflowLastLabel } from './ToolbarOverflow'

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

const toneIcon: Readonly<Record<StateChipTone, IconId>> = { error: 'error', warning: 'warning', success: 'pass', info: 'info' }

/** The widest texts of the chip, which hold its room. */
const widestChipTexts = ['Failed · 99+ errors', 'Valid · 99+ warnings', 'Not available']

/** A validation result in a few words: its full sentence is in the chip's tooltip and popover. */
export function validationChipText(status: ProblemsPanelProps['validationStatus'], diagnostics: readonly SsisDiagnosticItem[]): string {
  const counted = (severity: SsisDiagnosticSeverity) => {
    const count = diagnostics.filter(item => item.severity === severity).length
    return count === 0 ? '' : ` · ${count > 99 ? '99+' : count} ${severity}${count === 1 ? '' : 's'}`
  }
  if (status === 'failed') return `Failed${counted('error')}`
  if (status === 'succeeded') return `Valid${counted('warning')}`
  if (status === 'cancelled') return 'Canceled'
  return status === 'unsupported' ? 'Not available' : 'Validated'
}

function StatusNotes({ notes }: { readonly notes: readonly { readonly text: string; readonly tone: StateChipTone }[] }) {
  return <div className="ssis-problem-status-popover">
    {notes.map(note => <div key={note.text} className={`ssis-problem-status-popover-row is-${note.tone}`}>
      <Icon name={toneIcon[note.tone]} />
      <span>{note.text}</span>
    </div>)}
  </div>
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

  const hasMergedSources = useMemo(() => combined.some(entry => entry.sources.length > 1), [combined])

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
    counted('linter', 'Linter', counts.linterCount),
    counted('validate', 'Validate', counts.validateCount)
  ]
  const chooseSeverity = (next: string) => setSeverityFilter(next as ProblemSeverityFilter)
  const chooseSource = (next: string) => setSourceFilter(next as ProblemSourceFilter)

  const staleText = validationStale && (validationDiagnostics.length > 0 || !!validationSummary)
    ? 'Package changed since last live COM validation — click Validate to refresh validation diagnostics.'
    : ''
  const truncatedText = truncated ? 'Diagnostic output reached the 2,000-item bound and was truncated.' : ''
  const resultText = validationSummary
    ? `${validationSummary}${validationMode && validationElapsedMs !== undefined ? ` (${validationMode} mode, ${validationElapsedMs} ms)` : ''}`
    : ''
  const lintText = lintError ?? ''
  const resultTone: StateChipTone = validationStatus === 'failed' ? 'error' : validationStatus === 'succeeded' ? 'success' : 'info'
  const notices: readonly { readonly text: string; readonly tone: StateChipTone }[] = [
    { text: resultText, tone: resultTone },
    { text: staleText, tone: 'warning' as const },
    { text: truncatedText, tone: 'warning' as const }
  ].filter(notice => notice.text !== '')
  const chipTone: StateChipTone = staleText ? 'warning' : resultText && (resultTone === 'error' || !truncated) ? resultTone : 'warning'
  const chipLabel = staleText
    ? 'Out of date'
    : resultText
      ? validationChipText(validationStatus, validationDiagnostics)
      : 'List cut short'

  return <div className="ssis-problems-panel" role="region" aria-label={`Problems for ${packageName}`}>
    {/* The chips only show these. One region each, so that a new one does not read out the others again. */}
    <span className="visually-hidden" role="status">{resultText}</span>
    <span className="visually-hidden" role="status">{staleText}</span>
    <span className="visually-hidden" role="status">{truncatedText}</span>
    <span className="visually-hidden" role="alert">{lintText}</span>
    <div className="ssis-problems-toolbar" role="toolbar" aria-label="Problems controls">
      <BarChoice label="Problem severity" value={severityFilter} options={severities} onChange={chooseSeverity}>
        <Segmented id={`${filterId}-severity`} label="Problem severity" value={severityFilter} onChange={chooseSeverity} segments={severities} />
      </BarChoice>

      <span {...overflowLabel(1)} className="ssis-bar-sep" aria-hidden="true" />

      <BarChoice label="Problem source" value={sourceFilter} options={sources} onChange={chooseSource}>
        <Segmented id={`${filterId}-source`} label="Problem source" value={sourceFilter} onChange={chooseSource} segments={sources} />
      </BarChoice>

      <div className="ssis-bar-spacer" />

      {/* As wide with a result as without one, so nothing beside it moves when one comes. */}
      <span className="ssis-problem-status">
        <span className="ssis-problem-status-reserve" aria-hidden="true">
          <span className="ssis-problem-status-room"><Icon name="error" /></span>
          <span className="ssis-problem-status-room"><Icon name="pass" /><span {...overflowLastLabel}><ReservedLabel text="" options={widestChipTexts} /></span></span>
        </span>
        <span className="ssis-problem-status-chips">
          {lintError && <StateChipPopover
            open={lintErrorOpen}
            onOpenChange={setLintErrorOpen}
            tone="error"
            placement="above"
            align="end"
            triggerClassName="ssis-problem-status-chip"
            triggerTitle={lintError}
            triggerAriaLabel={`Linter error: ${lintError}`}
            triggerContent={<>
              <Icon name="error" />
              {notices.length === 0 && <span {...overflowLastLabel} className="ssis-problem-status-text">Linter error</span>}
            </>}
            popoverRole="region"
            popoverAriaLabel="Linter error details"
          >
            <StatusNotes notes={[{ text: lintError, tone: 'error' }]} />
          </StateChipPopover>}
          {notices.length > 0 && <StateChipPopover
            open={statusPopoverOpen}
            onOpenChange={setStatusPopoverOpen}
            tone={chipTone}
            placement="above"
            align="end"
            triggerClassName="ssis-problem-status-chip"
            triggerTitle={notices.map(notice => notice.text).join('\n')}
            triggerAriaLabel={`Validation result: ${notices.map(notice => notice.text).join(' ')}`}
            triggerContent={<>
              <Icon name={toneIcon[chipTone]} />
              <span {...overflowLastLabel} className="ssis-problem-status-text">{chipLabel}</span>
            </>}
            popoverRole="region"
            popoverAriaLabel="Validation result details"
          >
            <StatusNotes notes={notices} />
          </StateChipPopover>}
        </span>
      </span>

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

      {onClearValidation && <button
        type="button"
        {...overflowItem}
        className="ui-button icon-button"
        disabled={validationDiagnostics.length === 0 && !validationSummary}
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
