import { useEffect, useState, type PointerEvent, type ReactNode } from 'react'
import { gibibytes, incompleteText, pricedBytes } from '../../shared/bigquery/dry-run'
import type { CostHygieneHint } from '../../shared/googlesql/cost-hygiene'
import type { TabCostHygieneState } from './bigquery/BigQueryCostHygieneService'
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
 *  when it sets one, else Options'. Over the threshold without asking, the icon is a muted bell. `figure` is the last
 *  estimate, drawn dimmed while a new one is on its way. */
export function costChip(state: EstimateState, settings: Pick<SettingsValues, 'queryExecution.bigQuery.costPrompt' | 'queryExecution.bigQuery.costThreshold' | 'queryExecution.bigQuery.showCost'>, asks: boolean | 'tab' = settings['queryExecution.bigQuery.costPrompt'], thresholdGiB = settings['queryExecution.bigQuery.costThreshold']): { tone: StatusTone; label: string; title: string; icon?: IconId; figure?: string } {
  const prices = settings['queryExecution.bigQuery.showCost'] !== 'bytes'
  const rate = prices ? ' Prices are on-demand estimates; projects that use reserved capacity are not billed per byte.' : ''
  switch (state.phase) {
    case 'checking': {
      const title = 'A free dry run is estimating what this query will process.'
      return state.last
        ? { tone: 'neutral', label: 'Estimating…', figure: costChip(state.last, settings, asks, thresholdGiB).label, icon: 'loading', title: `${title} The figure is the last one.` }
        : { tone: 'running', label: 'Estimating…', title }
    }
    case 'ran': return { tone: 'success', label: `${pricedBytes(state.bytes, prices)} processed`, title: `What the last run processed.${rate}` }
    case 'refused': return { tone: 'critical', label: 'Query error', title: `${state.message} (from a free dry run)` }
    case 'parameters': return state.unset
      ? { tone: 'neutral', label: 'Set parameters', title: state.message }
      : { tone: 'neutral', label: 'Check parameters', title: state.message }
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

/** Why the check leaves tables out: only their full name says for certain which table they are. */
const limitedNote = 'Tables written without their project are not checked: what ran in this query\'s session may have changed its default project or dataset, or made a temporary table of the same name. Write project.dataset.table to check them, or use a new query.'

function hintBadgeTitle(totalHints: number, limited: boolean): string {
  const found = `${totalHints} free cost-hygiene ${totalHints === 1 ? 'hint' : 'hints'} (0 bytes billed). Click to inspect.`
  return limited ? totalHints ? `${found} ${limitedNote}` : limitedNote : found
}

/** A missing partition filter reads the whole table, so it warns; the other hints are advice. */
const hintTone = (hint: CostHygieneHint): 'warning' | 'info' => hint.severity === 'info' ? 'warning' : 'info'

/** A hint's text with the names it writes in backticks drawn as code. */
function withCode(text: string): ReactNode {
  const parts = text.split('`')
  return parts.length % 2 ? parts.map((part, index) => index % 2 ? <code key={index}>{part}</code> : part) : text
}

const EMPTY_HYGIENE_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, TabCostHygieneState>()
}

/** The estimate beside Execute on a BigQuery query tab: neutral, amber above the cost-prompt threshold, and after a run
 *  what the job processed and cost. When free cost-hygiene hints are active, adds a calm summary badge opening a
 *  zero-shift `.state-chip-popover` listing each hint with jump-to-line and one-click `Expand SELECT *`. The group is as
 *  wide with neither, so the buttons after it stay where they are. */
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
  const tabHygiene = tabId && values['textEditor.googleSql.costHygieneHints'] !== false
    ? hygieneMap.get(tabId)
    : undefined
  const hints: readonly CostHygieneHint[] = tabHygiene?.hints ?? []
  const totalHints = tabHygiene?.totalHints ?? hints.length

  const chip = state
    ? costChip(state, values, bigQueryCost.asksAboveThreshold(tabId!), bigQueryCost.thresholdFor(tabId!))
    : undefined

  const estimateNode = chip ? (
    <span className="bigquery-cost-chip" role="status" aria-label={`Estimate: ${chip.label}`} title={chip.title} data-stale={chip.figure ? '' : undefined}>
      <StatusPill tone={chip.tone} label={chip.figure ?? chip.label} size="small" title={chip.title} {...chip.icon ? { icon: chip.icon } : {}} />
    </span>
  ) : null

  const limited = !!tabHygiene?.limited
  if (hints.length === 0 && !limited) return <span className="bigquery-cost-group">{estimateNode}</span>

  const popoverTone: StateChipTone = hints.some(hint => hintTone(hint) === 'warning') ? 'warning' : 'info'
  const triggerAria = 'Cost hygiene: ' + [...hints.length ? [`${totalHints} ${totalHints === 1 ? 'hint' : 'hints'}`] : [], ...limited ? ['some tables not checked'] : []].join(', ')

  return (
    <span className="bigquery-cost-group"><span className="bigquery-cost-pair">
      {estimateNode}
      <StateChipPopover
        open={open}
        onOpenChange={setOpen}
        tone={popoverTone}
        placement="below"
        align="start"
        dismissOnOutsideClick
        dismissOnModal
        autoFocusOnKeyboard
        triggerClassName="bigquery-hygiene-trigger"
        triggerTitle={hintBadgeTitle(totalHints, limited)}
        triggerAriaLabel={triggerAria}
        triggerDataAttributes={{ 'data-hygiene-count': String(totalHints) }}
        triggerOnPointerDown={keepFocus}
        triggerContent={
          <span className="bigquery-hygiene-badge" aria-hidden="true">
            <Icon name={popoverTone} />
            {hints.length > 0 && <span>{totalHints}</span>}
          </span>
        }
        popoverClassName="bigquery-hygiene-popover"
        popoverRole="dialog"
        popoverAriaLabel="BigQuery Cost Hygiene Hints"
      >
        <div className="bigquery-hygiene-head">
          <strong>Cost Hygiene{hints.length > 0 ? ` (${totalHints})` : ''}</strong>
          <span>Free metadata check · 0 B billed</span>
        </div>
        {limited && <div className="bigquery-hygiene-truncated-note">{limitedNote}</div>}
        {totalHints > hints.length && (
          <div className="bigquery-hygiene-truncated-note">
            Showing first {hints.length} of {totalHints} hints.
          </div>
        )}
        {chip && (
          <div className="bigquery-hygiene-estimate">
            <StatusPill tone={chip.tone} label={chip.label} size="small" />
          </div>
        )}
        {hints.length > 0 && <div className="bigquery-hygiene-list">
          {hints.map((hint, idx) => (
            <div key={`${hint.code}-${hint.span.start}-${idx}`} className="bigquery-hygiene-item" data-code={hint.code} data-tone={hintTone(hint)}>
              <div className="bigquery-hygiene-item-main">
                <Icon name={hintTone(hint)} className="bigquery-hygiene-item-icon" />
                <div className="bigquery-hygiene-item-copy">
                  <div className="bigquery-hygiene-item-msg">{withCode(hint.message)}</div>
                  <div className="bigquery-hygiene-item-detail">{withCode(hint.detail)}</div>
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
        </div>}
        <div className="bigquery-hygiene-foot">
          <button type="button" className="ui-button" onClick={() => setOpen(false)}>Close</button>
        </div>
      </StateChipPopover>
    </span></span>
  )
}
