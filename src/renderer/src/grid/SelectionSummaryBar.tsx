import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { ResultsSelectionStatsResult } from '../../../shared/contracts'
import { useWorkbench } from '../core/WorkbenchContext'
import { formatCount } from '../results/status'

export type SelectionSummaryState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly previous?: ResultsSelectionStatsResult }
  | { readonly kind: 'ready'; readonly stats: ResultsSelectionStatsResult }
  | { readonly kind: 'windowed' }
  | { readonly kind: 'error'; readonly message: string }

interface MetricChip {
  readonly id: string
  readonly label: string
  readonly display: string
  readonly raw: string
  readonly title: string
}

/** Formats a canonical decimal string with locale integer grouping while preserving exact fractional digits. */
export function formatSelectionNumericDisplay(raw: string): string {
  const neg = raw.startsWith('-')
  const unsigned = neg ? raw.slice(1) : raw
  const dot = unsigned.indexOf('.')
  const intPart = dot < 0 ? unsigned : unsigned.slice(0, dot)
  const fracPart = dot < 0 ? '' : unsigned.slice(dot)
  const grouped = intPart.length > 3 ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : intPart
  return (neg ? '-' : '') + grouped + fracPart
}

function buildMetrics(stats: ResultsSelectionStatsResult): MetricChip[] {
  const chips: MetricChip[] = [
    { id: 'cells', label: 'Cells', display: formatCount(stats.cells), raw: String(stats.cells), title: `Cells: ${stats.cells} (click to copy)` },
    { id: 'nonNull', label: 'Non-NULL', display: formatCount(stats.nonNull), raw: String(stats.nonNull), title: `Non-NULL: ${stats.nonNull} (click to copy)` },
    {
      id: 'distinct',
      label: 'Distinct',
      display: `${stats.distinctExact ? '' : '~'}${formatCount(stats.distinct)}`,
      raw: String(stats.distinct),
      title: `${stats.distinctExact ? 'Distinct' : 'Distinct (estimated)'}: ${stats.distinct} (click to copy)`
    }
  ]
  if (stats.numericCount > 0 && stats.sum !== undefined && stats.avg !== undefined && stats.min !== undefined && stats.max !== undefined) {
    chips.push(
      { id: 'sum', label: 'Sum', display: formatSelectionNumericDisplay(stats.sum), raw: stats.sum, title: `Sum: ${stats.sum} (click to copy)` },
      { id: 'avg', label: 'Avg', display: formatSelectionNumericDisplay(stats.avg), raw: stats.avg, title: `Avg: ${stats.avg} (click to copy)` },
      { id: 'min', label: 'Min', display: formatSelectionNumericDisplay(stats.min), raw: stats.min, title: `Min: ${stats.min} (click to copy)` },
      { id: 'max', label: 'Max', display: formatSelectionNumericDisplay(stats.max), raw: stats.max, title: `Max: ${stats.max} (click to copy)` }
    )
  }
  if (stats.nonFinite && stats.nonFinite > 0) {
    chips.push({
      id: 'nonFinite',
      label: 'Non-finite',
      display: formatCount(stats.nonFinite),
      raw: String(stats.nonFinite),
      title: `Non-finite (NaN / ±Inf) excluded from Sum/Avg/Min/Max: ${stats.nonFinite} (click to copy)`
    })
  }
  return chips
}

const SelectionSummaryBar = memo(function SelectionSummaryBar({ state, label }: { readonly state: SelectionSummaryState; readonly label?: string }) {
  const { notifications } = useWorkbench()
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
  }, [])

  const copyMetric = useCallback((chip: MetricChip) => {
    const finish = (ok: boolean) => {
      if (!ok) {
        notifications.notify({ severity: 'error', message: `Could not copy ${chip.label} to the clipboard.`, key: 'selection-summary-copy' })
        return
      }
      setCopiedId(chip.id)
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedId(undefined), 1200)
      notifications.notify({ severity: 'info', message: `Copied ${chip.label}: ${chip.raw}`, key: 'selection-summary-copy' })
    }

    const variaApi = typeof window !== 'undefined' ? (window as unknown as { varia?: { writeClipboardText?: (text: string) => Promise<{ ok: boolean }> } }).varia : undefined
    if (variaApi?.writeClipboardText) {
      void variaApi.writeClipboardText(chip.raw).then(res => finish(res.ok), () => finish(false))
      return
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(chip.raw).then(() => finish(true), () => finish(false))
      return
    }
    finish(false)
  }, [notifications])

  const shownStats = state.kind === 'ready' ? state.stats : state.kind === 'loading' ? state.previous : undefined
  const metrics = shownStats ? buildMetrics(shownStats) : undefined

  return (
    <div className="rg-selection-bar" role="region" aria-label={label ? `Selection summary for ${label}` : 'Selection summary'} data-state={state.kind}>
      {state.kind === 'idle' && <span className="rg-selection-hint">Select cells for summary</span>}
      {state.kind === 'windowed' && <span className="rg-selection-badge" data-tone="windowed" title="Selection spans uncached rows in a windowed BigQuery result. Load into memory for full summary.">Windowed</span>}
      {state.kind === 'error' && <span className="rg-selection-hint" title={state.message}>Summary unavailable</span>}
      {state.kind === 'loading' && !shownStats && <span className="rg-selection-hint">Summarizing selection…</span>}
      {shownStats && (shownStats.partial || state.kind === 'loading') && (
        <span className="rg-selection-note" title={shownStats.timedOut ? 'Stopped at 500 ms summary budget' : shownStats.scannedCells < shownStats.cells ? `Scanned ${formatCount(shownStats.scannedCells)} of ${formatCount(shownStats.cells)} cells` : 'Includes truncated cell values'}>
          {state.kind === 'loading' ? 'Updating…' : shownStats.timedOut ? 'Partial (500 ms cap)' : shownStats.scannedCells < shownStats.cells ? `Partial (${formatCount(shownStats.scannedCells)}/${formatCount(shownStats.cells)})` : 'Partial'}
        </span>
      )}
      {metrics && (
        <div className="rg-selection-pills">
          {metrics.map(chip => (
            <button
              key={chip.id}
              type="button"
              className="rg-summary-pill"
              title={chip.title}
              data-metric={chip.id}
              data-copied={copiedId === chip.id ? 'true' : undefined}
              onClick={() => copyMetric(chip)}
            >
              <span className="rg-summary-label">{chip.label}</span>
              <span className="rg-summary-value">{copiedId === chip.id ? 'Copied' : chip.display}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
})

export default SelectionSummaryBar
