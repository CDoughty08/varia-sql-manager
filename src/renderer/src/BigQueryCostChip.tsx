import { useEffect, useState, type PointerEvent } from 'react'
import { gibibytes, incompleteText, pricedBytes } from '../../shared/bigquery/dry-run'
import type { CostHygieneHint } from '../../shared/googlesql/cost-hygiene'
import type { IconId } from '../../shared/icons'
import type { SettingsValues } from '../../shared/settings/catalog'
import type { StatusTone } from '../../shared/theme/tones'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import Icon from './Icon'
import StateChipPopover, { type StateChipTone } from './kit/StateChipPopover'
import StatusPill from './kit/StatusPill'
import type { EstimateState } from './services/bigquery-cost'

const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }

/** The chip's tone, words, tooltip and icon for a tab's estimate (docs/bigquery.md, Cost). `asks` is whether Execute asks
 *  above the threshold (`'tab'`: not, by Don't ask again in this tab); `thresholdGiB` is the connection's own threshold
 *  when it sets one, else Options'. Over the threshold without asking, the icon is a muted bell. */
export function costChip(state: EstimateState, settings: Pick<SettingsValues, 'queryExecution.bigQuery.costPrompt' | 'queryExecution.bigQuery.costThreshold' | 'queryExecution.bigQuery.showCost'>, asks: boolean | 'tab' = settings['queryExecution.bigQuery.costPrompt'], thresholdGiB = settings['queryExecution.bigQuery.costThreshold']): { tone: StatusTone; label: string; title: string; icon?: IconId } {
  const prices = settings['queryExecution.bigQuery.showCost'] !== 'bytes'
  const rate = prices ? ' Prices are on-demand estimates; projects that use reserved capacity are not billed per byte.' : ''
  switch (state.phase) {
    case 'checking': return { tone: 'running', label: 'Estimating…', title: 'A free dry run is estimating what this query will process.' }
    case 'ran': return { tone: 'success', label: `${pricedBytes(state.bytes, prices)} processed`, title: `What the last run processed.${rate}` }
    case 'refused': return { tone: 'critical', label: 'Query error', title: `${state.message} (from a free dry run)` }
    case 'unavailable': return { tone: 'neutral', label: 'No estimate', title: state.message }
    case 'estimate': {
      if (state.faked) return { tone: 'neutral', label: 'No estimate', title: 'The BigQuery emulator does not estimate queries.' }
      const threshold = gibibytes(thresholdGiB) ?? 0
      const over = settings['queryExecution.bigQuery.costPrompt'] && state.bytes > threshold
      const note = state.incomplete ? ` ${incompleteText[state.incomplete]}` : ''
      const asking = asks === true
      const why = asks === 'tab'
        ? " Over the threshold; Execute does not ask in this tab (Don't ask again in this tab). Query › Ask Before Costly Queries in This Tab turns it back on."
        : ' Over the threshold; Execute does not ask on this connection.'
      return { tone: over ? 'warning' : 'neutral', label: `≈ ${pricedBytes(state.bytes, prices)}`, ...over && !asking ? { icon: 'bell-slash' as const } : {},
        title: `Free dry-run estimate: this query will process about ${pricedBytes(state.bytes, prices)}.${over ? asking ? ' Over the threshold: Execute asks first.' : why : ''}${note}${rate}` }
    }
  }
}

function mapChipTone(tone: StatusTone): StateChipTone {
  if (tone === 'critical') return 'error'
  if (tone === 'warning') return 'warning'
  if (tone === 'success') return 'success'
  return 'info'
}

function hintBadgeTitle(hints: readonly CostHygieneHint[]): string {
  return `${hints.length} free cost-hygiene ${hints.length === 1 ? 'hint' : 'hints'} (0 bytes billed). Click to inspect.`
}

const EMPTY_HYGIENE_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, readonly CostHygieneHint[]>()
}

/** The estimate beside Execute on a BigQuery query tab: neutral, amber above the cost-prompt threshold, and after a run
 *  what the job processed and cost. When free cost-hygiene hints are active, adds a calm summary badge opening a
 *  zero-shift `.state-chip-popover` listing each hint with jump-to-line and one-click `Expand SELECT *`. */
export default function BigQueryCostChip({ tabId }: { tabId: string | undefined }) {
  const { bigQueryCost, bigQueryCostHygiene, settings } = useWorkbench()
  const estimates = useServiceSnapshot(bigQueryCost)
  const hygieneMap = useServiceSnapshot(bigQueryCostHygiene ?? EMPTY_HYGIENE_STORE)
  const values = useServiceSnapshot(settings).values
  const [open, setOpen] = useState(false)

  useEffect(() => {
    setOpen(false)
  }, [tabId])

  const state = tabId ? estimates.get(tabId) : undefined
  const hints: readonly CostHygieneHint[] = tabId && values['textEditor.googleSql.costHygieneHints'] !== false
    ? (hygieneMap.get(tabId) ?? [])
    : []

  if (!state && hints.length === 0) return null

  const chip = state
    ? costChip(state, values, bigQueryCost.asksAboveThreshold(tabId!), bigQueryCost.thresholdFor(tabId!))
    : { tone: 'neutral' as StatusTone, label: `${hints.length} ${hints.length === 1 ? 'hint' : 'hints'}`, title: hintBadgeTitle(hints) }

  if (hints.length === 0) {
    return (
      <span className="bigquery-cost-chip" role="status" aria-label={`Estimate: ${chip.label}`} title={chip.title}>
        <StatusPill tone={chip.tone} label={chip.label} size="small" title={chip.title} {...chip.icon ? { icon: chip.icon } : {}} />
      </span>
    )
  }

  const popoverTone = state ? mapChipTone(chip.tone) : 'info'
  const triggerAria = state
    ? `Estimate: ${chip.label} · ${hints.length} cost-hygiene ${hints.length === 1 ? 'hint' : 'hints'}`
    : `Cost hygiene: ${hints.length} ${hints.length === 1 ? 'hint' : 'hints'}`
  const combinedTitle = state ? `${chip.title}\n${hintBadgeTitle(hints)}` : hintBadgeTitle(hints)

  return (
    <StateChipPopover
      open={open}
      onOpenChange={setOpen}
      tone={popoverTone}
      placement="below"
      align="start"
      dismissOnOutsideClick
      dismissOnModal
      autoFocusOnKeyboard
      triggerClassName="bigquery-cost-chip bigquery-cost-chip-button"
      triggerTitle={combinedTitle}
      triggerAriaLabel={triggerAria}
      triggerDataAttributes={{ 'data-hygiene-count': String(hints.length) }}
      triggerOnPointerDown={keepFocus}
      triggerContent={
        <>
          {state && <StatusPill tone={chip.tone} label={chip.label} size="small" {...chip.icon ? { icon: chip.icon } : {}} />}
          <span className="bigquery-hygiene-badge" aria-hidden="true">
            <Icon name="info" />
            <span>{hints.length}</span>
          </span>
        </>
      }
      popoverClassName="bigquery-hygiene-popover"
      popoverRole="dialog"
      popoverAriaLabel="BigQuery Cost Hygiene Hints"
    >
      <div className="bigquery-hygiene-head">
        <strong>Cost Hygiene ({hints.length})</strong>
        <span>Free metadata check · 0 B billed</span>
      </div>
      {state && (
        <div className="bigquery-hygiene-estimate">
          <StatusPill tone={chip.tone} label={chip.label} size="small" />
        </div>
      )}
      <div className="bigquery-hygiene-list">
        {hints.map((hint, idx) => (
          <div key={`${hint.code}-${hint.span.start}-${idx}`} className="bigquery-hygiene-item" data-code={hint.code}>
            <div className="bigquery-hygiene-item-main">
              <Icon name={hint.severity === 'info' ? 'warning' : 'info'} className="bigquery-hygiene-item-icon" />
              <div className="bigquery-hygiene-item-copy">
                <div className="bigquery-hygiene-item-msg">{hint.message}</div>
                <div className="bigquery-hygiene-item-detail">{hint.detail}</div>
              </div>
            </div>
            <div className="bigquery-hygiene-item-actions">
              <button
                type="button"
                className="ui-button"
                onClick={() => {
                  if (tabId) bigQueryCostHygiene.revealHint(tabId, hint)
                  setOpen(false)
                }}
              >
                Show in editor
              </button>
              {hint.code === 'select-star-wide' && (
                <button
                  type="button"
                  className="ui-button primary"
                  onClick={() => {
                    if (tabId) void bigQueryCostHygiene.expandStarHint(tabId, hint).then(ok => { if (ok) setOpen(false) })
                  }}
                >
                  Expand SELECT *
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="bigquery-hygiene-foot">
        <button type="button" className="ui-button" onClick={() => setOpen(false)}>Close</button>
      </div>
    </StateChipPopover>
  )
}
