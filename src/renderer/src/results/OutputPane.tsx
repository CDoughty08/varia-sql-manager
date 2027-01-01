import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { dismissOutput, focusedOutputOwner, focusOutput, focusQuery } from '../contributions/output-focus'
import { lostHint } from '../query-context'
import { successfulTargetCount } from './multi-results-contract'
import { hasBigQueryPlan, hasResultsView, plansOf } from './output-view'
export { hasResultsView, outputViewOf } from './output-view'
import BigQueryPlanViewer from '../bigquery/BigQueryPlanViewer'
import { useQueryCommands } from '../QueryBar'
import Icon from '../Icon'
import type { IconId } from '../../../shared/icons'
import { useTicker } from '../core/useTicker'
import { observeResize, watchCovered, windowOf } from '../core/windows'
import { waitingQueryOf } from '../core/focus'
import { useBackendStatus, useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { useCanceling } from './use-canceling'
import { useOutputStarting, useSaidBefore } from './use-running-look'
import { useGridSetting } from './useGridSetting'
import { gridLimits as g } from '../grid/constants'
import ResultsStack, { scrollbarSize, stackRoom, useComparisonNotices } from '../grid/ResultsStack'
import ResultsTabs, { selectedEntry, tabsLeast, tabsNeed } from '../grid/ResultsTabs'
import { minGridHeight } from '../grid/stack'
import ResultPlans from '../plans/ResultPlans'
import EstimatedPlans, { EstimatedPlanChip } from '../plans/EstimatedPlans'
import ClientStatisticsPane from '../statistics/ClientStatisticsPane'
import EmptyState from '../kit/EmptyState'
import { useFocusLost } from '../kit/focus-lost'
import { SplitSash } from '../kit/ResizableSplit'
import CellPreviewPanel from './CellPreviewPanel'
import ColumnProfilePanel, { profiledEntry, profileTarget, profileWidthBounds } from './ColumnProfilePanel'
import { cellPreviewWidthBounds } from './cell-preview'
import FoldedPanels from './FoldedPanels'
import PivotPanel, { pivotPanelWidth } from './PivotPanel'
import ComparePopover from './ComparePopover'
import CompareNotice from './CompareNotice'
import MessagesView from './MessagesView'
import ResultsToolbar from './ResultsToolbar'
import OperationStrip from './OperationStrip'
import { usePulse } from './usePulse'
import type { EndedRun, OutputViewName, PanelRequest, ResultJob, TabResults } from './ResultsService'
import { hasMultiSummary, isSummaryActive } from './ResultsService'
import { aggregateBytesProcessed, multiOutcomeInfo } from './MultiRunSummary'
import { cancelingLabel, formatCount, formatDuration, formatElapsed, isRunError, messagesSummary, multiRowsText, plural, runSummary, endedAt, type RunSummary } from './status'
import { processedFact } from '../../../shared/bigquery/cost'

interface Props { tabId: string; name: string; axis: 'below' | 'right'; cross: boolean; activate(): void }

/** A job strip's two parts: what it does, which a long name cuts short, and how far it has got, which always shows. */
export function jobText(job: ResultJob): { readonly what: string; readonly done: string } {
  const percent = job.rowsTotal > 0 ? Math.min(100, Math.floor(job.rowsDone / job.rowsTotal * 100)) : 0
  const done = `${percent}% (${formatCount(job.rowsDone)} of ${formatCount(job.rowsTotal)} ${job.columns ? 'columns' : 'rows'})`
  // A save names its file, which carries the view's name (save-names.ts); a copy names the view the same way.
  return { what: job.kind === 'save' ? `Saving${job.fileName ? ' ' + job.fileName : ''}…` : `Copying ${job.label}…`, done }
}

type SummaryRoom = readonly [outcome: string, rows: string]
const noSets: TabResults['sets'] = []
const usualRoom: SummaryRoom = ['Completed with errors', ' · 999,999 rows']
const roomOf = (outcome: string, facts: readonly string[]): SummaryRoom => [outcome, facts.map(fact => ' · ' + fact).join('')]
/** How a run's summary starts, on several servers or on one: the outcome, and the facts up to its rows. */
function summaryStart(run: EndedRun): SummaryRoom {
  if (hasMultiSummary(run)) return roomOf(multiOutcomeInfo(run).label, multiCounts(run))
  const { outcome, facts } = runSummary({ status: run.status, closedFrom: run.closedFrom, elapsedMs: 0, rows: run.rowsRead, completedBatches: 0, totalBatches: 0, parseOnly: run.parseOnly })
  return roomOf(outcome, facts.slice(0, 1))
}
function multiCounts(run: EndedRun): string[] {
  const targets = run.multi!.targets, okCount = successfulTargetCount(targets)
  return [`${formatCount(okCount)}/${formatCount(targets.length)} ${plural(targets.length, 'server')}`, multiRowsText(run)]
}
/** The room a run's summary asks for beside the results tools: that of the longest usual outcome and its rows, so no tool
 *  moves as a run counts its rows or ends with errors. A longer one asks for its own, and keeps it while the query runs
 *  again (`heldRun`), so the tools do not unfold only to fold again when that run ends the same way. */
export function summaryRoom(tab: EndedRun & Pick<TabResults, 'heldRun'>): SummaryRoom {
  const rooms = [summaryStart(tab), ...tab.heldRun ? [summaryStart(tab.heldRun)] : []].filter(([, rows]) => rows !== '')
  return rooms.reduce((most, room) => room.join('').length > most.join('').length ? room : most, usualRoom)
}
/** The run summary in its room, drawn unseen (styles.css). */
function RunStatus({ tab, starting, statusOverride, words }: { tab: TabResults; starting: boolean; statusOverride?: TabResults['status']; words?: RunWords }) {
  const [room, rows] = summaryRoom(tab)
  return <span className="output-status run-status" data-status={statusOverride ?? tab.status} data-run-starting={starting ? '' : undefined} data-tone={words?.tone} title={words?.sentence} data-room={room} data-room-rows={rows}>
    <span className="run-summary">
      {words && <><span className="run-outcome"><Icon name={words.icon} spin={words.icon === 'loading'} /><strong>{words.outcome}</strong></span>{words.facts.map((fact, index) => <span key={index} className="run-fact"> · {fact}</span>)}</>}
    </span>
  </span>
}
type RunWords = Omit<RunSummary, 'icon'> & { readonly icon: IconId }

/** The run summary, from the run's state; elapsed time ticks inside this leaf while it runs. SSMS's sentence with every fact is its tooltip.
 *  A run that ended without a summary took until it ended, not until now. One that only just started leaves what the line
 *  said before it. */
function RunSummaryView({ tabId, tab }: { tabId: string; tab: TabResults }) {
  const { settings } = useWorkbench()
  const prices = useServiceSelector(settings, snapshot => snapshot.values['queryExecution.bigQuery.showCost'] !== 'bytes')
  const canceling = useCanceling(tabId, tab.queryId)
  const rerunning = tab.status !== 'running' && tab.loads ? [...tab.loads.values()].find(load => load.kind === 'rerun' && !load.pending) : undefined
  const isRunning = tab.status === 'running' || !!rerunning
  const starting = useOutputStarting(tabId) && tab.status === 'running'
  const startedAt = rerunning?.startedAt ?? tab.startedAt
  const now = useTicker(isRunning, 1000, startedAt)
  const elapsedMs = isRunning ? now - startedAt : tab.summary?.elapsedMs ?? tab.multiSummary?.elapsedMs ?? tab.parseSummary?.elapsedMs ?? Math.max(0, (tab.endedAt ?? tab.startedAt) - tab.startedAt)
  const say = (): RunWords => {
    // A result's query running again: the rows, batches, bytes and cost at hand are the run's before it.
    if (rerunning && !hasMultiSummary(tab)) return runSummary({ status: 'running', elapsedMs, completedBatches: 0, totalBatches: 0, canceling: rerunning.stopping })
    if (!hasMultiSummary(tab)) return runSummary({
      status: tab.status, closedFrom: tab.closedFrom, elapsedMs, rows: tab.rowsRead, completedBatches: tab.completedBatches, totalBatches: tab.totalBatches, completedAt: tab.summary?.completedAt ?? tab.parseSummary?.completedAt,
      bytesProcessed: tab.summary?.job?.bytesProcessed, prices, parseOnly: tab.parseOnly, canceling
    })
    const outcome = rerunning
      ? { label: rerunning.stopping ? cancelingLabel : 'Executing', tone: 'running' as const, icon: 'loading' as IconId }
      : multiOutcomeInfo(tab, canceling)
    const tone = outcome.tone === 'ok' ? 'success' : outcome.tone === 'warn' ? 'warning' : outcome.tone === 'err' ? 'error' : 'running'
    const bytes = rerunning ? undefined : aggregateBytesProcessed(tab.multi!.targets)
    const facts = rerunning ? [] : multiCounts(tab)
    if (bytes !== undefined) facts.push(processedFact(bytes, prices))
    facts.push(isRunning ? formatElapsed(elapsedMs) : formatDuration(elapsedMs))
    const time = isRunning ? '' : endedAt(tab.multiSummary?.completedAt)
    if (time) facts.push(time)
    return { tone, sentence: [outcome.label, ...facts].join(' · '), icon: outcome.icon, outcome: outcome.label, facts }
  }
  const words = useSaidBefore(tabId, starting, say())
  return <RunStatus tab={tab} starting={starting} statusOverride={rerunning ? 'running' : undefined} words={words} />
}

/** Subscribe at the document, so a virtualized comparison and a collapsed output can still speak.
 * Remounting starts at the current sequence. Prefix only on emission, never on rename or activation. */
export function OutputAnnouncer({ tabId, name }: { tabId: string; name: string }) {
  const { results, compare, documents } = useWorkbench()
  const label = useRef(name)
  label.current = name
  const [spoken, setSpoken] = useState('')
  useLayoutEffect(() => {
    let run = results.getSnapshot()[tabId]?.queryId
    let resultAt = results.getSnapshot()[tabId]?.announced ?? 0
    let operationAt = results.operations.getSnapshot()[tabId]?.announced ?? 0
    let comparisonAt = 0
    const say = (text: string) => {
      const prefix = documents.getSnapshot().activeId === tabId ? '' : label.current + '. '
      if (text) setSpoken(before => before === prefix + text ? prefix + text + '\u00a0' : prefix + text)
    }
    const takeComparisons = (current: TabResults | undefined) => {
      if (!current?.comparisons.length) return ''
      const announcements = compare.getSnapshot().announcements
      if (!announcements.size) return ''
      const fresh = current.sets.flatMap(entry => {
        const item = announcements.get(entry.key)
        return item && item.at > comparisonAt ? [item] : []
      }).sort((a, b) => a.at - b.at)
      if (!fresh.length) return ''
      comparisonAt = fresh[fresh.length - 1].at
      return fresh.map(item => item.text).join(' ')
    }
    takeComparisons(results.getSnapshot()[tabId])
    // A debounced completion can publish a new comparison before its scheduled frame.
    // Read both sentences in one update so React cannot replace one with the other.
    const changed = () => {
      const current = results.getSnapshot()[tabId]
      if (run !== current?.queryId) { run = current?.queryId; resultAt = 0; setSpoken('') }
      const comparison = takeComparisons(current)
      if (current && current.announced > resultAt) {
        resultAt = current.announced
        say(comparison ? current.announcement + ' ' + comparison : current.announcement)
      } else if (comparison) say(comparison)
    }
    const stopResults = results.subscribe(changed)
    const stopOperations = results.operations.subscribe(() => {
      const current = results.operations.getSnapshot()[tabId]
      if (current && current.announced > operationAt) {
        operationAt = current.announced
        say(current.announcement)
      }
    })
    const stopCompare = compare.subscribe(changed)
    return () => { stopResults(); stopOperations(); stopCompare() }
  }, [tabId, results, compare, documents])
  return <div role="status" aria-live="polite" className="visually-hidden" data-output-announcer="" data-tab-id={tabId}>{spoken}</div>
}

export const discardSetting = 'queryResults.grid.discardResults'
/** What the Results view shows in place of grids for a run made with Discard results after execution, which kept none:
 *  why, and the one step that follows (`on` is the setting now). While it is on, that step turns it off; once it is off, a
 *  finished run's step executes the query again, now keeping its rows. Undefined for any other run. */
export function discardNotice(tab: Pick<TabResults, 'discard' | 'status' | 'sets' | 'summary' | 'emptied'> & Partial<Pick<TabResults, 'multiSummary'>>, on: boolean): { title: string; detail: string; action?: 'turnOff' | 'execute' } | undefined {
  // Results the user closed (all at once, or a kept plan set one at a time) say so instead.
  if (!tab.discard || tab.status === 'closed' || tab.emptied || tab.sets.length > 0) return undefined
  const read = tab.summary?.discardedResultSets ?? tab.multiSummary?.discardedResultSets ?? 0
  // A finished run that returned no sets kept nothing it would have kept: there is nothing to explain.
  if (tab.status !== 'running' && read === 0) return undefined
  const title = tab.status === 'running' ? 'Results are not being kept' : 'Results were not kept'
  const sets = read > 0 ? `${formatCount(read)} ${plural(read, 'result set')} ${read === 1 ? 'was' : 'were'} read and not kept. ` : tab.status === 'running' ? 'Rows are read and not kept. ' : ''
  if (!on) return { title, detail: `${sets}Discard results after execution was on for this run and is now off.${tab.status === 'running' ? '' : ' Execute the query again to see its results.'}`, ...tab.status === 'running' ? {} : { action: 'execute' as const } }
  return { title, detail: `${sets}Discard results after execution is on, so queries in every tab keep no rows.`, action: 'turnOff' }
}
const discardLabels = { turnOff: 'Turn off Discard results', execute: 'Execute again' } as const

/** The Results view of a run that discarded its sets: what happened, and the step that brings rows back. When the setting
 *  changes (here, from Options or from the palette) while the button has focus, focus moves to the button that replaces it,
 *  so the keyboard stays in the notice; while the run still runs there is none, and the run's end brings Execute again,
 *  which takes the focus only if nothing else took it meanwhile. */
export function DiscardNotice({ tabId, tab }: { tabId: string; tab: TabResults }) {
  const { settings, commands, results } = useWorkbench()
  const { commandArgs, canExecute } = useQueryCommands(tabId)
  const on = useServiceSelector(settings, snapshot => snapshot.values[discardSetting])
  const notice = discardNotice(tab, on)!
  const button = useRef<HTMLButtonElement>(null), refocus = useRef(false)
  // Read while rendering, before the commit replaces the button that has the focus.
  if (button.current && button.current === button.current.ownerDocument.activeElement) refocus.current = true
  useEffect(() => {
    const target = button.current, focused = target?.ownerDocument.activeElement
    if (!refocus.current || !target) return
    // The results can finish before the command becomes enabled. Keep the request only while focus is vacant.
    const vacant = !focused || focused === target.ownerDocument.body
    if (vacant && target.disabled) return
    refocus.current = false
    if (vacant) target.focus()
  }, [notice.action, canExecute])
  const run = notice.action === 'turnOff'
    ? () => { void settings.choose(discardSetting, false) }
    : () => {
      if (canExecute && results.getSnapshot()[tabId]?.queryId === tab.queryId && !settings.getSnapshot().values[discardSetting]) {
        void commands.execute('query.execute', commandArgs, 'toolbar')
      }
    }
  return <EmptyState className="output-empty output-discarded" icon="circle-slash" title={notice.title} detail={notice.detail}
    actions={notice.action ? [{ label: discardLabels[notice.action], run, disabled: notice.action === 'execute' && !canExecute, primary: true, buttonRef: button }] : []} />
}
/** What the Results view says in place of grids, when it shows none. */
export function emptyResultsText(tab: Pick<TabResults, 'status' | 'emptied'>): string {
  return tab.status === 'closed' ? 'Results were closed to free memory. Execute the query again to see them.'
    : tab.emptied ? 'Results were closed. Execute the query again to see them.'
    : tab.status === 'running' ? 'Result sets appear here as the query returns them.' : 'The query returned no result sets.'
}
/** The heights an open Messages strip may take in a view `view` px tall. `auto` is the most it takes by itself: what every grid
 *  at its floor (`need`) leaves, and 40 % of the view. `most` is the most the user can give it: what the least usable grid
 *  (`least`) leaves. Neither is under a few lines. Undefined until the view is measured. */
export function stripRoom(view: number, need: number, least: number): { readonly auto: number; readonly most: number } | undefined {
  if (view <= 0) return undefined
  const auto = Math.max(g.messagesStripOpen, Math.min(Math.floor(view * 0.4), view - need))
  return { auto, most: Math.max(auto, Math.floor(view - least)) }
}

// Dragging the divider redraws the strip each frame; its messages follow their host's size by themselves.
const StripMessages = memo(MessagesView)

/**
 * The Messages strip under the results: one line ("Messages · 2 · no errors", and the first error while it is closed) that
 * opens to the messages themselves, showing the first error. It opens itself when an error, PRINT or RAISERROR output
 * arrives, so results and messages show together, but only where the pane has room for the stack's sets at their floors and
 * a few lines of messages (`fits`); the user's open or close holds for the run. Open, it sizes itself within `room.auto`
 * until the user drags its divider. That height stays with the query (`OutputSnapshot.stripHeight`), held to `room.most`.
 */
function MessagesStrip({ tabId, tab, fits, room, visible, name }: { name: string; tabId: string; tab: TabResults; fits: boolean; room?: ReturnType<typeof stripRoom>; visible: boolean }) {
  const { results, output } = useWorkbench()
  const id = useId(), errorId = id + 'error'
  const summary = messagesSummary(tab.messages)
  const holding = !!tab.heldStrip && tab.status === 'running' && !summary.readable
  // In high contrast an unusable toggle is gray, which a quick run must not flash (`data-run-starting`, styles.css).
  const starting = useOutputStarting(tabId) && holding
  const open = !holding && tab.strip && (tab.stripChosen || fits)
  const chosen = useServiceSelector(output, () => output.get(tabId).stripHeight)
  const [dragged, setDragged] = useState<number>()
  const wanted = dragged ?? chosen
  const height = wanted === undefined ? undefined : Math.max(g.messagesStripOpen, Math.min(wanted, room?.most ?? wanted))
  const strip = useRef<HTMLDivElement>(null), toggle = useRef<HTMLButtonElement>(null)
  // The divider starts from the height drawn: an automatic strip is taller with a server filter or a BigQuery job in it.
  const [drawn, setDrawn] = useState<number>(g.messagesStripOpen)
  const automatic = open && height === undefined
  useLayoutEffect(() => {
    const element = strip.current
    if (!automatic || !element) return
    const measure = () => { if (element.offsetHeight > 0) setDrawn(element.offsetHeight) }
    measure()
    const watch = observeResize(element, measure)
    return () => watch.dispose()
  }, [automatic])
  // A pane that gets too short closes a strip that opened itself. The focus on its divider moves to its line.
  const refocus = useRef(false)
  if (!open) {
    const active = strip.current?.ownerDocument.activeElement
    refocus.current = !!active && active.parentElement === strip.current && active.getAttribute('role') === 'separator'
  }
  useLayoutEffect(() => { if (!open && refocus.current) toggle.current?.focus({ preventScroll: true }) }, [open])
  const style: CSSProperties | undefined = !open ? undefined
    : height !== undefined ? { height, minHeight: g.messagesStripOpen, ...room ? { maxHeight: height } : {} }
    : room ? { maxHeight: room.auto, minHeight: g.messagesStripOpen } : undefined
  // `data-messages-strip`: the focus here (its toggle too) takes the query keys, not the results' (`resultsFocus`).
  return <div ref={strip} className="messages-strip" data-messages-strip="" data-open={open || undefined} data-run-starting={starting ? '' : undefined} style={style}>
    {open && <SplitSash className="messages-strip-sash" side="bottom" label="Resize messages" value={height ?? drawn}
      bounds={{ defaultSize: g.messagesStripOpen, minSize: g.messagesStripOpen, maxSize: room?.most ?? height ?? drawn, minOtherSize: 0 }}
      disabled={!room || room.most <= g.messagesStripOpen} step={16} shiftStep={48} endToMax revertOnCancel
      title="Drag to resize · Double-click to size automatically"
      onDragPreview={setDragged} onCommit={next => output.setStripHeight(tabId, next)} onReset={() => output.setStripHeight(tabId, undefined)} />}
    <button ref={toggle} type="button" className="messages-strip-toggle" aria-label={holding ? 'Messages, running' : summary.label} aria-describedby={!open && summary.firstError ? errorId : undefined} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-disabled={holding || undefined} title={!open && summary.firstError ? summary.firstError : undefined} onClick={() => { if (!holding) results.setStrip(tabId, !open) }}>
      <Icon name={open ? 'chevron-down' : 'chevron-right'} /><span className="messages-strip-name">Messages</span>
      {holding ? <span className="messages-strip-facts"> · running</span>
        : <span className="messages-strip-facts"> · {formatCount(summary.count)} · <span className={summary.errors > 0 ? 'messages-strip-errors' : undefined}>{summary.errorText}</span></span>}
      {!open && summary.firstError && <span id={errorId} className="messages-strip-error">{summary.firstError}</span>}
    </button>
    {open && <StripMessages id={id} tabId={tabId} tab={tab} firstError visible={visible} name={name} />}
  </div>
}

/**
 * Switching the layout while a grid had the focus (the palette and the menus give it back to the grid before the command
 * runs) unmounts that grid: the focus would fall to the page. Once the other layout is drawn, the focused view's grid
 * takes it instead, as soon as it is mounted (the stack mounts its grids over a few frames), unless the focus has gone
 * somewhere else meanwhile. Whether a grid of this pane had it is read in the render that switches, while the old grid is
 * still drawn: a mark kept from focus events would outlive a grid removed some other way (a re-run, Close Results).
 */
export function useLayoutFocus(tabs: boolean, focused: () => string | undefined) {
  const mainRef = useRef<HTMLDivElement>(null)
  const layout = useRef(tabs)
  const held = useRef<{ readonly tabs: boolean; readonly grid: boolean } | undefined>(undefined)
  if (layout.current === tabs) held.current = undefined
  else if (held.current?.tabs !== tabs) {
    const main = mainRef.current, active = main?.ownerDocument.activeElement
    held.current = { tabs, grid: !!main && !!active && main.contains(active) && !!active.closest('[data-result-grid], [data-multi-summary]') }
  }
  // Drawn now in place of the other layout while a grid had the focus: the stack brings the focused view into view.
  const switching = layout.current !== tabs && !!held.current?.grid
  useLayoutEffect(() => {
    if (layout.current === tabs) return
    layout.current = tabs
    const main = mainRef.current, hadGrid = held.current?.grid
    held.current = undefined
    if (!hadGrid || !main) return
    const place = () => {
      const doc = main.ownerDocument, active = doc.activeElement
      if (active && active !== doc.body) return true
      const key = focused()
      const grid = [...main.querySelectorAll<HTMLElement>('[data-result-grid]')].find(element => key === undefined || element.getAttribute('data-result-entry') === key)
        ?? main.querySelector<HTMLElement>('[data-multi-summary]')
      grid?.focus({ preventScroll: true })
      return !!grid && doc.activeElement === grid
    }
    if (place()) return
    // Until the grid is mounted, or the user does something else: a click, the wheel or the focus moving.
    const doc = main.ownerDocument, observer = new (windowOf(main).MutationObserver)(() => { if (place()) stop() })
    const stop = () => {
      observer.disconnect()
      for (const type of ['pointerdown', 'wheel', 'focusin'] as const) doc.removeEventListener(type, stop, true)
    }
    observer.observe(main, { childList: true, subtree: true })
    for (const type of ['pointerdown', 'wheel', 'focusin'] as const) doc.addEventListener(type, stop, true)
    return stop
  }, [tabs])
  return { mainRef, switching }
}

/**
 * A new run or estimate, or the view it opens, replaces what had the focus (F5 in a grid, in Messages or on a plan), which would leave
 * the focus on the page and the next F5 to nobody. So does a popover of the output (a column's filter, Compare), which is
 * drawn outside the pane and closes with the old run. The shown view's tab takes the focus, unless something else has by then.
 * Read while rendering, before the commit removes the focused element.
 */
export function useRunFocus(root: RefObject<HTMLElement | null>, shown: string) {
  const drawn = useRef(shown), held = useRef(false)
  if (drawn.current !== shown && root.current) {
    const active = root.current.ownerDocument.activeElement, owner = root.current.getAttribute('data-output-owner')
    held.current ||= root.current.contains(active) || !!owner && focusedOutputOwner(active) === owner
  }
  useLayoutEffect(() => {
    const had = held.current, element = root.current
    drawn.current = shown
    held.current = false
    if (!had || !element) return
    // After the results tools, which keep the focus of a tool or its menu among themselves (useDisabledFocus).
    queueMicrotask(() => {
      const active = element.ownerDocument.activeElement
      // A tab that held it follows the view: a run can show Messages first and then its results.
      if (!active || active === element.ownerDocument.body || element.contains(active) && active.matches('[data-output-tab]')) element.querySelector<HTMLElement>('[data-output-tab][aria-selected="true"]')?.focus({ preventScroll: true })
    })
  }, [root, shown])
}

/**
 * A side panel that closes, folds away or docks again takes the focus in it off the page. The grid it was about gets the
 * focus, unless a button of the rail or another control has it by then. Read while rendering, as useRunFocus does.
 */
function usePanelFocus(root: RefObject<HTMLElement | null>, panels: string, focus: (unclaimed: () => boolean) => void) {
  const drawn = useRef(panels), held = useRef(false)
  if (drawn.current !== panels && root.current) {
    const active = root.current.ownerDocument.activeElement
    held.current ||= root.current.contains(active) && !!active?.closest('.profile-panel, .results-folded')
  }
  useLayoutEffect(() => {
    const had = held.current, element = root.current
    drawn.current = panels
    held.current = false
    if (!had || !element) return
    const unclaimed = () => {
      const active = element.ownerDocument.activeElement
      return element.isConnected && (!active || active === element.ownerDocument.body)
    }
    queueMicrotask(() => { if (unclaimed()) focus(unclaimed) })
  }, [root, panels])
}

/** Measure the local split or popout, including after moving a query to another window. */
function useOutputSize(foldBelow: number) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  // Read the new threshold synchronously when a command adds a drawer. An intermediate docked
  // render could consume the request before the rail mounts. During a drag publish only crossings.
  const size = useMemo(() => {
    const read = () => ({
      height: element?.clientHeight ?? 0,
      folded: foldBelow > 0 && (element?.clientWidth ?? 0) < foldBelow
    })
    let current = read()
    return {
      getSnapshot: () => current,
      subscribe(notify: () => void) {
        if (!element) return () => {}
        const measure = () => {
          const next = read()
          if (next.height === current.height && next.folded === current.folded) return
          current = next
          notify()
        }
        const observer = observeResize(element, measure)
        measure()
        return () => observer.dispose()
      }
    }
  }, [element, foldBelow])
  const { height, folded } = useSyncExternalStore(size.subscribe, size.getSnapshot)
  return { viewRef: setElement, viewHeight: height, folded }
}

const viewNames: Record<OutputViewName, string> = { results: 'Results', messages: 'Messages', plan: 'Execution plan', statistics: 'Client Statistics' }

/** Align to the trigger unless the progress box would cross an edge of its window. */
export function progressPosition(anchor: Pick<DOMRect, 'right' | 'bottom'>, box: Pick<DOMRect, 'width' | 'height'>, view: Pick<Window, 'innerWidth' | 'innerHeight'>) {
  const inset = 4
  return {
    left: Math.max(inset, Math.min(anchor.right - box.width, view.innerWidth - box.width - inset)),
    top: Math.max(inset, Math.min(anchor.bottom + 2, view.innerHeight - box.height - inset))
  }
}

function OutputTools({ tabId, name, tab, axis, cross, pane }: Props & { tab?: TabResults; pane: OutputViewName }) {
  const workbench = useWorkbench()
  const { results, compare, output } = workbench
  const operation = useServiceSelector(results.operations, snapshot => snapshot[tabId])
  const comparison = useServiceSelector(compare, snapshot => snapshot.actionable[tabId])
  const preference = output.get(tabId).position
  const position = preference === 'right' ? axis === 'right' ? 'Right' : 'Right, temporarily below until the editor is wider' : 'Below'
  const positionTitle = 'Toggle output position. ' + position + ' for ' + name
  const jobs = tab?.jobs.filter(job => job.visible) ?? []
  const busy = jobs.length || operation?.items.some(item => item.shown)
  // A click on a control an operation holds off pulses the progress button: the operation's own strip is in its popover.
  const pulse = usePulse(operation?.refused ?? 0)
  const trigger = useRef<HTMLButtonElement>(null)
  const tools = useRef<HTMLDivElement>(null)
  // Only move feedback into the popover when the toolbar's container query hides its inline slot.
  const hasFeedback = !!tab?.jobNotice
  const [folded, setFolded] = useState(false)
  useLayoutEffect(() => {
    const inline = hasFeedback && tools.current?.parentElement?.querySelector<HTMLElement>('.job-notice')
    if (!inline) return
    const update = () => setFolded(!inline.getClientRects().length)
    update()
    const watch = observeResize([inline], update)
    return () => watch.dispose()
  }, [hasFeedback])
  const notice = !!(busy || (folded && hasFeedback) || comparison || operation?.notice)
  const [opened, setOpened] = useState(false)
  const open = opened && notice
  const popup = useRef<HTMLDivElement>(null)
  // If the progress button or its popover unmounts while holding keyboard focus (e.g. a sort finishes),
  // move focus back to the shown output instead of letting it fall to the page body.
  const hadNoticeFocus = useRef(false)
  if (!notice) {
    const active = tools.current?.ownerDocument.activeElement
    if (active && (active === trigger.current || popup.current?.contains(active))) hadNoticeFocus.current = true
  } else {
    hadNoticeFocus.current = false
  }
  useLayoutEffect(() => {
    if (notice || !hadNoticeFocus.current) return
    hadNoticeFocus.current = false
    const doc = tools.current?.ownerDocument, active = doc?.activeElement
    if (doc && (!active || active === doc.body)) focusOutput(workbench, tabId)
  }, [notice, workbench, tabId])
  const id = useId()
  useLayoutEffect(() => {
    const root = tools.current?.closest('[data-output-panel]')
    const close = () => setOpened(false)
    root?.addEventListener('varia-dismiss-output', close)
    return () => { close(); root?.removeEventListener('varia-dismiss-output', close) }
  }, [pane, tab?.queryId])
  useLayoutEffect(() => {
    const box = popup.current, source = trigger.current
    if (!open || !source || !box) { setOpened(false); return }
    // The top layer escapes the split's clipping while retaining the toolbar's
    // owner document, event path and tab order, even in a very short group.
    box.showPopover?.()
    const page = source.ownerDocument, win = windowOf(source)
    const place = () => {
      const { left, top } = progressPosition(source.getBoundingClientRect(), box.getBoundingClientRect(), win)
      box.style.left = left + 'px'
      box.style.top = top + 'px'
    }
    const outside = (event: Event) => {
      // Set aside while its query waits at its cost prompt (taking focus, pressed): it comes back after the answer.
      if (waitingQueryOf(source)) return
      if (!event.composedPath().includes(source) && !event.composedPath().includes(box)) setOpened(false)
    }
    place()
    const watch = observeResize([box, source.closest<HTMLElement>('.output-toolbar') ?? source], place)
    page.addEventListener('pointerdown', outside, true)
    page.addEventListener('focusin', outside, true)
    const covered = watchCovered(source, () => setOpened(false))
    win.addEventListener('resize', place)
    return () => {
      watch.dispose()
      covered.dispose()
      page.removeEventListener('pointerdown', outside, true)
      page.removeEventListener('focusin', outside, true)
      win.removeEventListener('resize', place)
    }
  }, [open])
  return <div className="output-tools" ref={tools} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.stopPropagation(); setOpened(false); trigger.current?.focus() }
  }}>
    {notice && <button className="icon-button" title="Output Progress" aria-label="Output Progress" ref={trigger} data-output-progress="" {...pulse}
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpened(!open)}>
      <Icon name={busy ? 'loading' : comparison ? 'warning' : 'info'} spin={!!busy} />
    </button>}
    {open && <div popover="manual" role="group" aria-label="Output Progress" ref={popup} id={id} className="output-progress">
      {jobs.map(job => {
        const text = jobText(job)
        return <div key={job.jobId} className="job-strip"><span>{text.what}</span>{' '}<span className="job-done">{text.done}</span>
          <button aria-label={'Cancel ' + text.what} onClick={() => results.cancelJob(job.jobId)}>Cancel</button></div>
      })}
      {folded && tab?.jobNotice && <div className="job-strip">{tab.jobNotice}</div>}
      <CompareNotice tabId={tabId} />
      <OperationStrip tabId={tabId} />
    </div>}
    {!cross && <button className="icon-button output-position" data-axis={axis} aria-label={positionTitle} title={positionTitle}
      onClick={() => output.togglePosition(tabId)}><Icon name="split-horizontal" /></button>}
    <button className="icon-button" data-output-hide="" aria-label={'Hide Output for ' + name} title="Hide Output"
      onClick={() => { output.hide(tabId); focusQuery(workbench, tabId) }}><Icon name={axis === 'right' ? 'chevron-right' : 'chevron-down'} /></button>
  </div>
}

function ViewTab({ onFocusLost, ...props }: ComponentProps<'button'> & { onFocusLost(): void }) {
  return <button {...props} ref={useFocusLost<HTMLButtonElement>(onFocusLost)} />
}

function OutputPane(props: Props) {
  const { tabId, name, activate } = props
  const workbench = useWorkbench()
  const { results, panes, queries, queryPlans, settings, pivot, compare, output, documents, connections, resultVisibility } = workbench
  // Panel width changes should only redraw the panel, even with many results mounted.
  const pane = useServiceSelector(output, () => output.get(tabId).view ?? 'results')
  const paneVisible = useServiceSelector(output, () => output.get(tabId).visible)
  const views = useServiceSelector(output, () => output.get(tabId).available)
  const root = useRef<HTMLElement>(null)
  const target = useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === tabId))
  const backendStatus = useBackendStatus()
  const hint = useServiceSelector(connections, list => {
    const targets = target?.multiTargets?.filter(item => item.enabled && item.connectionId && connections.isLive(item.connectionId))
    const connected = target?.multiMode === 'cross' ? targets?.some(item => item.provider === 'bigquery') && targets.some(item => item.provider === 'sqlserver')
      : target?.multiMode ? targets?.length : target?.connectionId && connections.isLive(target.connectionId)
    return connected ? 'Execute a query to view results and messages.' : list.some(item => item.id === target?.connectionId && item.lost) ? lostHint(backendStatus) : 'Connect this query to a server to execute it.'
  })
  useLayoutEffect(() => root.current ? output.register(tabId, root.current) : undefined, [output, tabId])
  useLayoutEffect(() => {
    const element = root.current
    const dismiss = () => {
      if (compare.getSnapshot().pickers[tabId]) compare.close(tabId)
      if (compare.getSnapshot().pinPicker?.tabId === tabId) compare.closePinPicker()
      if (compare.getSnapshot().matchMenu?.tabId === tabId) compare.closeMatchMenu()
    }
    element?.addEventListener('varia-dismiss-output', dismiss)
    return () => {
      // A hidden grid stays mounted. Its popovers in the document body must close with the output view.
      dismissOutput(element ?? undefined)
      element?.removeEventListener('varia-dismiss-output', dismiss)
    }
  }, [tabId, pane, compare, paneVisible])
  const previewOpen = useGridSetting(tabId, 'cellPreview')
  const previewLeft = useServiceSelector(settings, snapshot => snapshot.values['queryResults.grid.cellPreviewPosition'] === 'left')
  const profileOpen = useGridSetting(tabId, 'columnProfile')
  const profileLeft = useServiceSelector(settings, snapshot => snapshot.values['queryResults.grid.columnProfilePosition'] === 'left')
  const layoutTabs = useGridSetting(tabId, 'layout') === 'tabs'
  const pivotOpen = useServiceSelector(pivot, snapshot => !!snapshot.tabs[tabId]?.open)
  const compareOpen = useServiceSelector(compare, snapshot => !!snapshot.pickers[tabId] || snapshot.pinPicker?.tabId === tabId)
  // The set the profile describes: the grid that last had focus in this tab.
  const [, profileChanged] = useReducer((n: number) => n + 1, 0)
  const livePlan = useServiceSelector(queryPlans, snapshot => snapshot[tabId])
  const tab = useServiceSelector(results, snapshot => tabId ? snapshot[tabId] : undefined)
  const provenanceConnectionId = useServiceSelector(queries, snapshot => {
    const run = tabId ? snapshot[tabId]?.provenance : undefined
    return run && tab && run.queryId === tab.queryId ? run.connectionId : undefined
  })
  const bigQueryConnectionId = useServiceSelector(connections, list => {
    const isLiveBigQuery = (id: string | undefined) => {
      if (!id) return false
      const conn = list.find(item => item.id === id)
      return !!conn && !conn.lost && (!conn.lifecycle || conn.lifecycle.state === 'connected') && conn.providerId === 'bigquery'
    }
    return (isLiveBigQuery(provenanceConnectionId) ? provenanceConnectionId : undefined)
      ?? (isLiveBigQuery(target?.connectionId) ? target?.connectionId : undefined)
      ?? provenanceConnectionId
      ?? target?.connectionId
  })
  const estimated = useServiceSelector(queries, snapshot => snapshot[tabId]?.estimated)
  const statisticsCount = useServiceSelector(queries.statistics, snapshot => snapshot[tabId]?.length ?? 0)
  // The dock stays selected behind SSIS even though the expensive viewer unmounts.
  const sampling = pane === 'plan' && !estimated && livePlan?.running && !livePlan.released &&
    livePlan.queryId === tab?.queryId ? livePlan.queryId : undefined
  useLayoutEffect(() => sampling ? panes.selectLivePlan(tabId, sampling) : undefined, [panes, tabId, sampling])
  const resultsVisible = paneVisible && pane === 'results'
  // Switching views keeps the grid mounted at the same size. Its ResizeObserver won't see the change.
  useLayoutEffect(() => resultVisibility.outputChanged(), [resultVisibility, resultsVisible])
  const hasSets = hasResultsView(tab)
  const multiSummary = hasMultiSummary(tab)
  // Grids or multi-server Summary to show: not when the results were closed, all at once or down to the last.
  const shown = !!tab && tab.status !== 'closed' && (tab.sets.length > 0 || multiSummary)
  // One view at a time under tabs, or every view stacked (queryResults.grid.layout). Peek's bare runs are never drawn here.
  const tabs = layoutTabs && !tab?.bare
  const [pickerHost, setPickerHost] = useState<HTMLDivElement | null>(null)
  const summaryActive = isSummaryActive(tab)
  const layoutFocus = useLayoutFocus(tabs, () => tabId ? results.focusedEntry(tabId)?.key : undefined)
  const plans = plansOf(tab)
  const planCount = estimated ? estimated.result?.plans.length ?? 0 : plans.length
  const errors = !!tab?.messages.some(isRunError)
  // Closed results keep the tab, without a count of sets that are gone. The count is of the query's own results (groups):
  // a Pivot or a comparison is a view of them, not one more, so with only comparisons left the badge hides.
  const sets = tab && tab.status !== 'closed' ? tab.groups.length : 0, messages = tab?.messages.length ?? 0
  const id = useId(), panelId = id + 'panel', tabIds: Record<OutputViewName, string> = { results: id + 'results', messages: id + 'messages', plan: id + 'plan', statistics: id + 'statistics' }
  const drawersAllowed = !!tab && shown && tab.sets.length > 0 && (!tabs || !summaryActive)
  const panelWidth = (profileOpen ? profileWidthBounds.minWidth : 0) + (previewOpen ? cellPreviewWidthBounds.minWidth : 0)
    + (pivotOpen ? pivotPanelWidth : 0)
  const { viewRef, viewHeight, folded } = useOutputSize(drawersAllowed && panelWidth ? panelWidth + profileWidthBounds.minOtherWidth : 0)
  usePanelFocus(root, drawersAllowed ? `${folded}|${profileOpen}|${previewOpen}|${pivotOpen}` : '', unclaimed => { if (output.onScreen(tabId, 'results')) focusOutput(workbench, tabId, 'content', unclaimed) })
  const onFold = useCallback((open: PanelRequest['panel'] | undefined) => output.foldPanels(tabId, open), [output, tabId])
  // Listen before the first fold. A command can both create the rail and open a panel on it.
  const [request, setRequest] = useState<PanelRequest>()
  useLayoutEffect(() => {
    const listener = results.panelRequests.subscribe(next => {
      if (next.tabId === tabId && next.queryId === tab?.queryId) setRequest(next)
    })
    return () => listener.dispose()
  }, [results, tabId, tab?.queryId])
  // A later resize, view switch or rerun must never replay an old command.
  useLayoutEffect(() => { if (request) setRequest(undefined) }, [request])
  // The strip line shows once there is something to read beyond row counts (or the user opened the strip); it opens itself
  // only when the stack keeps room for its sets at their floors.
  const stripSummary = tab ? messagesSummary(tab.messages) : undefined
  const stripHeld = !!tab?.heldStrip && tab.status === 'running'
  const showStrip = !!tab && hasSets && (messages > 0 && (stripSummary!.readable || tab.strip) || stripHeld)
  // The strip's line can go with the focus on it: closed by hand, or held through a run that left nothing to read.
  useRunFocus(root, `${tab?.queryId ?? ''}|${estimated?.requestId ?? ''}|${estimated?.released ?? ''}|${pane}|${showStrip}`)
  const [summaryOpen, setSummaryOpen] = useState(false)
  const comparisonNotices = useComparisonNotices(tab?.sets ?? noSets)
  let need = 0, least = 0
  if (tab && showStrip) {
    const { grids, collapsed } = results.viewState(tabId), sized = { ...tab, comparisonNotices }
    // In place of closed results is a notice, which keeps the room of a grid.
    if (!shown) least = minGridHeight(scrollbarSize())
    else if (tabs) { need = tabsNeed(sized, grids); least = tabsLeast(sized) }
    else ({ need, least } = stackRoom(sized, collapsed, grids, summaryOpen))
  }
  const stripFits = viewHeight > 0 && viewHeight >= need + g.messagesStripOpen
  // The results tools share the views' row until the pane needs a second row to keep the controls available.
  // A query that runs again keeps them, disabled, until its first result arrives.
  const waiting = !!tab?.heldViews && tab.sets.length === 0
  const showTools = pane === 'results' && paneVisible && (shown || waiting)
  const select = (view: OutputViewName) => {
    output.show(tabId, view)
    root.current?.querySelector<HTMLElement>('[data-output-tab="' + view + '"]')?.focus({ preventScroll: true })
  }
  // A run that ends without a result set takes the held Results tab and its tools away: the focus goes to the view shown
  // instead. Not when the whole pane goes, as to another window: whoever moves it places the focus.
  const focusLost = () => { if (root.current) focusOutput(workbench, tabId, 'fallback') }
  // Tools that only wait behind another view were left by a command, which places the focus itself.
  const hasTools = useRef(false)
  hasTools.current = shown || waiting
  const toolsFocusLost = () => { if (!hasTools.current) focusLost() }
  const tabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!views.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const at = Math.max(0, views.indexOf(pane))
    const next = event.key === 'ArrowRight' ? views[(at + 1) % views.length] : event.key === 'ArrowLeft' ? views[(at + views.length - 1) % views.length]
      : event.key === 'Home' ? views[0] : event.key === 'End' ? views[views.length - 1] : undefined
    if (!next) return
    event.preventDefault()
    select(next)
  }
  const tabProps = (name: OutputViewName) => ({
    id: tabIds[name], role: 'tab', 'data-output-tab': name, 'aria-selected': name === pane, ...name === pane ? { 'aria-controls': panelId } : {},
    tabIndex: name === pane ? 0 : -1, className: name === pane ? 'active' : '', onClick: () => select(name)
  })
  const labels: Record<OutputViewName, string> = {
    results: sets > 0 ? `Results, ${formatCount(sets)} ${plural(sets, 'result set')}` : tab && discardNotice(tab, true) ? 'Results, not kept' : 'Results',
    messages: errors ? 'Messages, contains errors' : messages > 0 ? `Messages, ${formatCount(messages)} ${plural(messages, 'message')}` : 'Messages',
    plan: estimated ? 'Execution plan, Estimated' : plans.length > 0 ? `Execution plan, ${formatCount(plans.length)} ${plural(plans.length, 'plan')}` : 'Execution plan',
    statistics: 'Client Statistics'
  }
  // Beside the results tools a badge keeps its room while it has no count, so a run's counts do not move them.
  const count = (value: number) => value > 0 ? <span className="badge">{value}</span> : (shown || waiting) && <span className="badge" data-empty="" />
  const badges: Record<OutputViewName, ReactNode> = {
    results: count(sets),
    messages: errors ? <span className="badge error-count">!</span> : count(messages),
    plan: planCount > 0 && <span className="badge">{planCount}</span>,
    statistics: statisticsCount > 0 && <span className="badge">{statisticsCount}</span>
  }
  // The plan tab the run before had keeps its room until this run ends, with a plan of its own or without.
  const planBadge = useRef(false)
  if (views.includes('plan')) planBadge.current = planCount > 0
  const planRoom = !views.includes('plan') && !!tab?.heldViews?.includes('plan')
  const viewTab = (view: OutputViewName) => <ViewTab key={view} {...tabProps(view)} onFocusLost={focusLost} aria-label={labels[view]}><span className="output-tab-label tab-label" data-label={viewNames[view]}>{viewNames[view]}</span>{badges[view]}</ViewTab>
  // Column Profile and Cell Preview each dock left or right (queryResults.grid.columnProfilePosition, cellPreviewPosition).
  // When both share a side, Column Profile stays closest to the grid; Pivot stays on the right.
  const view = tab ? results.viewState(tabId) : undefined
  const shownKey = tab && (tabs ? selectedEntry(tab)?.key : profiledEntry(tab.sets, view?.profiled)?.key)
  const pivotPanel = drawersAllowed && pivotOpen ? <PivotPanel key={'pivot:' + tab.queryId} tabId={tabId} tab={tab} /> : null
  const profilePanel = drawersAllowed && profileOpen ? <ColumnProfilePanel key={'profile:' + tab.queryId} tabId={tabId} tab={tab}
    shown={shownKey} pivotOpen={pivotOpen} previewOpen={previewOpen} paneVisible={resultsVisible} /> : null
  const previewPanel = drawersAllowed && previewOpen ? <CellPreviewPanel key={'preview:' + tab.queryId} tabId={tabId} tab={tab}
    shown={shownKey} profileOpen={profileOpen} pivotOpen={pivotOpen} paneVisible={resultsVisible} /> : null
  const grids = !tab ? null : shown ? tabs ? <ResultsTabs visible={resultsVisible} key={'tabs:' + tab.queryId} tabId={tabId} tab={tab} pickerHost={pickerHost} /> : <ResultsStack visible={resultsVisible} key={'stack:' + tab.queryId} tabId={tabId} tab={tab} revealFocused={layoutFocus.switching} onSummaryOpen={setSummaryOpen} />
    : discardNotice(tab, true) ? <DiscardNotice key={tab.queryId} tabId={tabId} tab={tab} />
    : <EmptyState className={waiting ? 'output-empty output-waiting' : 'output-empty'} {...hasSets ? {} : { icon: 'table' as const }} detail={emptyResultsText(tab)} />
  const title = 'Query output — ' + name
  // tabIndex: a press on its text or a blank part keeps the focus in the output, so F5 there runs the query.
  return <section className="output-panel" ref={root} tabIndex={-1} aria-label={title} data-output-panel={pane} data-output-owner={tabId}
    data-tab-id={tabId} data-query-id={tab?.queryId} onFocusCapture={activate} onPointerDownCapture={activate}>
    <div className="output-toolbar" role="toolbar" aria-label={title}>
      {views.length > 0 && <div className="output-views" ref={setPickerHost}>
        <div role="tablist" aria-label={'Query output views — ' + name} onKeyDown={tabKey}>
          {/* The badges are drawn; the names say what they mean ("!" alone is not spoken). */}
          {views.filter(view => view !== 'statistics').map(viewTab)}
          {planRoom && <button type="button" className="output-tab-room" disabled aria-hidden="true"><span className="output-tab-label tab-label" data-label={viewNames.plan}>{viewNames.plan}</span>{planBadge.current && <span className="badge" />}</button>}
          {views.includes('statistics') && viewTab('statistics')}
        </div>
      </div>}
      {showTools && <ResultsToolbar tabId={tabId} onFocusLost={toolsFocusLost} />}
      {pane === 'plan' && estimated ? <EstimatedPlanChip state={estimated} tabId={tabId} />
        : tab && !tab.messagesOnly ? <RunSummaryView tabId={tabId} tab={tab} /> : <span className="output-spacer" />}
      {tab?.jobNotice && <div className="job-strip job-notice" title={tab.jobNotice}>{tab.jobNotice}</div>}
      <OutputTools {...props} tab={tab} pane={pane} />
    </div>
    <div ref={viewRef} className="output-view output-content" role={views.length ? 'tabpanel' : undefined} id={panelId} aria-labelledby={views.length ? tabIds[pane] : undefined}>
      {tab && hasSets && <div className="output-view output-results" inert={pane !== 'results'}>
          {/* Siblings keyed by run: their keys must differ, or React keeps a superseded run's grids beside the new ones. */}
          <div className="results-main" ref={layoutFocus.mainRef} onFocus={(event: FocusEvent<HTMLDivElement>) => {
            const grid = (event.target as Element).closest('[data-result-grid]')
            const entry = grid?.getAttribute('data-result-entry')
            if (entry && view && view.profiled?.entry !== entry) {
              view.profiled = profileTarget(tab.sets, entry)
              profileChanged()
            }
          }}>
            {/* One keyed list so flipping either drawer's side moves its DOM node in place; Column Profile stays closest to the grid. */}
            {[!folded && previewLeft && previewPanel, !folded && profileLeft && profilePanel, <Fragment key="grids">{grids}</Fragment>,
              !folded && !profileLeft && profilePanel, !folded && !previewLeft && previewPanel, !folded && pivotPanel]}
            {folded && resultsVisible && <FoldedPanels key={tab.queryId} tabId={tabId} onFold={onFold} request={request?.queryId === tab.queryId ? request : undefined} profile={profilePanel} preview={previewPanel} pivot={pivotPanel} />}
            {compareOpen && shown && tab.sets.length > 0 && resultsVisible && <ComparePopover key={'compare:' + tab.queryId} tabId={tabId} tab={tab} />}
          </div>
          {showStrip && <MessagesStrip name={name} tabId={tabId} tab={tab} fits={stripFits} room={stripRoom(viewHeight, need, least)} visible={resultsVisible} />}
      </div>}
      {!views.length && <EmptyState className="output-empty" icon="table" title="Query results" detail={hint} />}
      {pane === 'plan' && paneVisible && (estimated
        ? <EstimatedPlans state={estimated} tabId={tabId} visible />
        : hasBigQueryPlan(tab) && plans.length === 0
          ? <BigQueryPlanViewer
              key={`${tab!.summary!.job!.jobId}|${tab!.summary!.job!.location ?? ''}`}
              connectionId={bigQueryConnectionId}
              jobId={tab!.summary!.job!.jobId}
              location={tab!.summary!.job!.location}
            />
          : tab && <ResultPlans tabId={tabId} queryId={tab.queryId} plans={plans} visible order={tab.summary?.planOrder} live={livePlan} />)}
      {pane === 'statistics' && <ClientStatisticsPane tabId={tabId} />}
      {pane === 'messages' && tab && <MessagesView tabId={tabId} tab={tab} visible={paneVisible} name={name} />}
    </div>
  </section>
}

export default memo(OutputPane)
