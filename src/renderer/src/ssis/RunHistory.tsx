// The run history the Integration Services document's package and run pages draw: each run's duration as a bar, oldest
// first, coloured by how it ended, over the median and the middle half of the succeeded runs. Each bar is a button (one tab
// stop, the arrow keys move between them) that opens its run; hovering or focusing one shows its card. Plain DOM like the
// strip it replaced, not ChartView: a few hundred focusable bars, each a command, with no time axis to sample.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { durationText, statusLabel } from '../../../shared/ssis/execution.ts'
import type { SsisPackageRun } from '../../../shared/ssis/schema.ts'
import { gesturesFor } from '../core/gestures'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import Icon from '../Icon'
import { useFocusNext } from '../kit/held-focus'
import Tile, { failureTone } from '../kit/Tile'
import { formatSpanShort } from '../live/chart-format'
import { freshEnterOnly } from './CatalogPanel'
import { ssisTime } from './properties-view'
import { deltaText, packageRunsTitle, runHistory, shareText, trendMinimum, trendRuns, type RunBar, type RunHistory as RunHistoryModel } from './run-page'

/** The trend past which its tile warns: the newest runs' median a tenth longer than the ones before. */
const trendWarning = 0.1
const outcomeWords = { succeeded: 'Succeeded', failed: 'Failed', canceled: 'Canceled or not started', running: 'Running' } as const
/** A value axis label; the middle of a 15 s scale keeps its half ("7.5 s"), which the short format would round. */
const axisDuration = (seconds: number) => seconds === 0 ? '0' : seconds < 60 && !Number.isInteger(seconds) ? `${seconds.toFixed(1)} s` : formatSpanShort(seconds * 1000)
/** Past this many bars they lose their gaps, rounded tops and warning dots, which would no longer fit. */
const denseBars = 120
const day = (iso?: string) => iso ? ssisTime(iso).slice(0, 10) : ''

/** The summary tiles over the package page's chart. */
export function RunHistoryTiles({ history }: { readonly history: RunHistoryModel }) {
  const { rate, finished, succeeded, failed, median, p90, trend, streak, lastFailed } = history
  return <div className="ssis-history-tiles">
    <Tile caption="Success rate" value={rate === undefined ? undefined : shareText(rate)} context={`${succeeded.toLocaleString('en-US')} of ${finished.toLocaleString('en-US')} finished`} />
    <Tile caption="Failed" value={failed.toLocaleString('en-US')} context={lastFailed ? `last ${day(lastFailed.started)}` : 'none'} {...failureTone(failed)} />
    <Tile caption="Median" value={median === undefined ? undefined : durationText(median)} context="usual duration of the succeeded runs" brief="of the succeeded runs" />
    <Tile caption="P90" value={p90 === undefined ? undefined : durationText(p90)} context="9 in 10 succeeded runs within" />
    <Tile caption="Trend" value={trend === undefined ? undefined : deltaText(trend)} context={trend === undefined ? `needs ${trendRuns + trendMinimum} succeeded runs` : `last ${trendRuns} against the ${trendRuns} before`}
      {...trend !== undefined && trend > trendWarning ? { tone: 'warning' as const } : {}} />
    <Tile caption="Streak" value={streak.toLocaleString('en-US')} context="succeeded in a row" />
  </div>
}

/** The legend: what each colour and mark means, in words, and the median's value, which has no clear space among the bars. */
export function Legend({ history }: { readonly history: RunHistoryModel }) {
  return <span className="ssis-history-legend" aria-hidden="true">
    {(['succeeded', 'failed', 'canceled', 'running'] as const).map(outcome => <span key={outcome}><i data-outcome={outcome} />{outcome === 'canceled' ? 'Canceled' : outcomeWords[outcome]}</span>)}
    {history.median !== undefined && <span><i className="ssis-history-key-median" />Median {durationText(history.median)}</span>}
    {history.band && <span><i className="ssis-history-key-band" />Middle half</span>}
    {history.bars.length <= denseBars && history.bars.some(bar => bar.warnings) && <span><i className="ssis-history-key-warnings" />Warnings</span>}
  </span>
}

/** Where a card points: its run, the bar's centre in the plot (px) and the plot's width. */
interface CardAt { readonly id: number; readonly x: number; readonly width: number }
/** Computes whether a run card placed above its plot would clip past the scrollable page's top edge. */
export function shouldPlaceRunCardBelow(
  clipTop: number,
  cardTop: number,
  cardHeight: number,
  plotRect?: Pick<DOMRect, 'top' | 'bottom' | 'height'>
): boolean {
  const hasPlotBounds = !!plotRect && (plotRect.height > 0 || plotRect.top !== 0 || plotRect.bottom !== 0)
  return hasPlotBounds
    ? (plotRect.top - clipTop) < cardHeight + 4
    : cardTop < clipTop
}

/** One run's card: what its bar stands for, over the bar, kept inside the plot near its edges, and under the plot when the
 *  page has no room for it above (a short page, or the chart near the top of a scrolled one). Keyed by run, so each card
 *  measures itself afresh. */
function RunCard({ bar, at, id, canOpen, unavailable, canCompare, compareMode }: { readonly bar: RunBar; readonly at: CardAt; readonly id: string; readonly canOpen: boolean; readonly unavailable?: string; readonly canCompare?: boolean; readonly compareMode?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [below, setBelow] = useState(false)
  useLayoutEffect(() => {
    const card = ref.current, clip = card?.closest('.ssis-page')
    if (!card || !clip) return
    let frame = 0
    const measure = () => {
      const cardRect = card.getBoundingClientRect(), clipRect = clip.getBoundingClientRect()
      if (cardRect.height === 0 || clipRect.height === 0) return
      const overflowsTop = shouldPlaceRunCardBelow(
        clipRect.top,
        cardRect.top,
        cardRect.height,
        card.parentElement?.getBoundingClientRect()
      )
      setBelow(current => (current === overflowsTop ? current : overflowsTop))
    }
    measure()
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure() }) }
    const watched = card.parentElement ? [clip, card, card.parentElement] : [clip, card]
    const resize = observeResize(watched, schedule)
    clip.addEventListener('scroll', schedule, { passive: true })
    return () => {
      if (frame) cancelAnimationFrame(frame)
      resize.dispose()
      clip.removeEventListener('scroll', schedule)
    }
  }, [at.id, at.x, at.width])
  const share = at.width > 0 ? at.x / at.width : 0.5
  const align = share < 0.2 ? 'start' : share > 0.8 ? 'end' : 'center'
  const rows: [string, ReactNode][] = [
    ['Started', bar.started ? ssisTime(bar.started) : 'Not started'],
    ['Duration', bar.seconds === undefined ? '—' : <>{durationText(bar.seconds)}{bar.outcome === 'running' ? ' so far' : ''}{bar.delta !== undefined && <span data-tone={bar.delta > trendWarning ? 'warning' : undefined}> ({deltaText(bar.delta)} against the median)</span>}</>],
    ...bar.errors !== undefined ? [['Errors', <span data-tone={bar.errors ? 'error' : undefined}>{bar.errors.toLocaleString('en-US')}</span>] as [string, ReactNode]] : [],
    ...bar.warnings !== undefined ? [['Warnings', <span data-tone={bar.warnings ? 'warning' : undefined}>{bar.warnings.toLocaleString('en-US')}</span>] as [string, ReactNode]] : [],
    ...bar.caller !== undefined ? [['Caller', displayText(bar.caller)] as [string, ReactNode]] : []
  ]
  return <div ref={ref} className="ssis-history-card" role="tooltip" id={id} data-align={align} data-place={below ? 'below' : undefined} style={{ left: `${Math.round(at.x)}px` }}>
    <div className="ssis-history-card-head">Execution {bar.id}{bar.current && ' (this run)'}<span className="ssis-history-card-status" data-outcome={bar.outcome}>{statusLabel(bar.status)}</span></div>
    <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {!bar.current && canOpen && <p>{compareMode ? 'Click to select for comparison.' : canCompare ? 'Click or press Enter to open this run (Shift+Click to select for comparison).' : 'Click or press Enter to open this run.'}</p>}
    {!bar.current && !canOpen && unavailable && <p>{unavailable}</p>}
  </div>
}

/** One bar: it renders again only when its run, its tab stop, its selection or its card changes, so moving through 1,000
 *  runs redraws two bars, not all of them. */
const Bar = memo(function Bar({ bar, stop, selected, canCompare, compareMode, compareSlot, describedBy, onActivate, onShow, onFocusRun }: {
  readonly bar: RunBar; readonly stop: boolean; readonly selected: boolean; readonly canCompare?: boolean; readonly compareMode?: boolean; readonly compareSlot?: 'left' | 'right'; readonly describedBy?: string; readonly onActivate?: (id: number, event: MouseEvent<HTMLButtonElement>) => void
  readonly onShow: (id: number, bar: HTMLElement) => void; readonly onFocusRun: (id: number) => void
}) {
  const slotSuffix = compareSlot === 'left'
    ? ' (selected as baseline for comparison)'
    : compareSlot === 'right'
      ? ' (selected as target for comparison)'
      : ''
  const pressed = canCompare && !bar.current && (compareMode || compareSlot !== undefined)
    ? compareSlot !== undefined
    : undefined
  // A failure is noticed however soon it came, so its bar is never the sliver another short run may be.
  return <button type="button" className="ssis-history-bar" data-outcome={bar.outcome} data-run={bar.id} tabIndex={stop ? 0 : -1}
    aria-label={`${bar.label}${slotSuffix}`} aria-pressed={pressed} aria-current={bar.current ? 'true' : undefined} aria-disabled={bar.current || !onActivate ? 'true' : undefined} aria-describedby={describedBy} data-selected={selected ? '' : undefined}
    data-compare-selected={compareSlot}
    data-warnings={bar.warnings ? '' : undefined} style={{ height: `max(${bar.outcome === 'failed' ? 8 : 3}px, ${(bar.height * 100).toFixed(2)}%)` }}
    onMouseMove={describedBy ? undefined : event => onShow(bar.id, event.currentTarget)}
    onMouseEnter={event => onShow(bar.id, event.currentTarget)} onFocus={event => { onShow(bar.id, event.currentTarget); onFocusRun(bar.id) }} onClick={event => { if (!bar.current) onActivate?.(bar.id, event) }}>
    {/* Named as well as outlined, in the row over the plot, which no bar reaches: a fast failure against a median of minutes
        is a sliver, and the runs picked to compare are told apart by their number. */}
    {bar.current && <span className="ssis-history-mark" aria-hidden="true">This run</span>}
    {compareSlot && <span className="ssis-history-mark" aria-hidden="true">{compareSlot === 'left' ? 1 : 2}</span>}
  </button>
})

/** The chart: the value axis, the bars over the band and the median, and the start days under them. */
export function RunHistoryChart({ history, height, label, selected, compareSelection, compareMode, onToggleCompare, onOpen, unavailable }: {
  readonly history: RunHistoryModel; readonly height: number; readonly label: string; readonly selected?: number
  readonly compareSelection?: readonly number[]; readonly compareMode?: boolean; readonly onToggleCompare?: (id: number) => void; readonly onOpen?: (id: number) => void
  /** Why no run can be opened, while `onOpen` is left out. */
  readonly unavailable?: string
}) {
  const { bars, top, median, band, axis } = history
  const cardId = `ssis-run-card-${useId()}`
  // The card and the tab stop follow a run, not a position: a refresh or another Runs choice moves the runs.
  const [shown, setShown] = useState<CardAt | undefined>(undefined)
  const [focus, setFocus] = useState<number | undefined>(undefined)
  const plot = useRef<HTMLDivElement>(null)
  const gestures = useOptionalWorkbench()?.gestures ?? gesturesFor('win32')
  const opener = useRef(onOpen)
  opener.current = onOpen
  const compareToggler = useRef(onToggleCompare)
  compareToggler.current = onToggleCompare
  const compareModeRef = useRef(compareMode)
  compareModeRef.current = compareMode
  const activate = useCallback((id: number, event: MouseEvent<HTMLButtonElement>) => {
    if (
      compareToggler.current &&
      (compareModeRef.current || gestures.matches('grid.extendSelection', event) || gestures.matches('grid.addToSelection', event))
    ) {
      compareToggler.current(id)
      return
    }
    opener.current?.(id)
  }, [gestures])
  // The card sits over its bar, measured when shown: bars keep a most width, so they need not fill the plot.
  const show = useCallback((id: number, bar: HTMLElement) => setShown({ id, x: bar.offsetLeft + bar.offsetWidth / 2, width: bar.parentElement?.clientWidth ?? 0 }), [])
  const barIds = bars.map(bar => bar.id).join(',')
  // A card measured for other bars or another width would point at the wrong place: other runs or a resize close it.
  // Keying on bar identity keeps an open card in place while the active run's live duration ticks.
  useEffect(() => setShown(undefined), [barIds])
  const drawn = bars.length > 0
  // A card placed for one scroll position would be cut off at another: scrolling the page closes a hover's card. A focused
  // bar keeps its card (focusing a bar can itself scroll it into view).
  const carded = shown !== undefined
  useEffect(() => {
    const page = carded ? plot.current?.closest('.ssis-page') : undefined
    if (!page) return
    const close = () => {
      const node = plot.current
      if (!node?.contains(node.ownerDocument.activeElement)) setShown(undefined)
    }
    page.addEventListener('scroll', close, { passive: true })
    return () => page.removeEventListener('scroll', close)
  }, [carded])
  useEffect(() => {
    const element = plot.current
    if (!element) return
    let width = element.clientWidth
    const observer = observeResize(element, () => { if (element.clientWidth !== width) { width = element.clientWidth; setShown(undefined) } })
    return () => observer.dispose()
  }, [drawn])
  const current = bars.findIndex(bar => bar.current)
  const focused = focus === undefined ? -1 : bars.findIndex(bar => bar.id === focus)
  // The tab stop: the bar last moved to, else this run, else the newest.
  const stop = focused >= 0 ? focused : current >= 0 ? current : bars.length - 1
  const at = (seconds: number) => `${(seconds / top * 100).toFixed(2)}%`
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const next = event.key === 'ArrowLeft' ? stop - 1 : event.key === 'ArrowRight' ? stop + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? bars.length - 1 : undefined
    if (next === undefined || next < 0 || next >= bars.length) return
    event.preventDefault()
    event.stopPropagation()
    setFocus(bars[next].id)
    plot.current?.querySelectorAll<HTMLElement>('.ssis-history-bar')[next]?.focus()
  }
  const card = shown !== undefined ? bars.find(bar => bar.id === shown.id) : undefined
  const dense = bars.length > denseBars ? '' : undefined
  const labels = new Map(axis.map(item => [item.index, item.text]))
  if (bars.length === 0) return null
  return <div className="ssis-history-chart" style={{ height: `${height}px`, '--ssis-history-height': `${height}px`, '--ssis-history-bars': bars.length } as CSSProperties}>
    <div className="ssis-history-y" aria-hidden="true">{[top, top / 2, 0].map(value => <span key={value} style={{ bottom: at(value) }}>{axisDuration(value)}</span>)}</div>
    <div ref={plot} className="ssis-history-plot" role="group" aria-label={label} data-dense={dense}
      onKeyDown={keyDown} onMouseLeave={() => setShown(undefined)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setShown(undefined) }}>
      <b className="ssis-history-grid" aria-hidden="true" style={{ bottom: '50%' }} />
      <b className="ssis-history-grid" aria-hidden="true" style={{ bottom: '100%' }} />
      {band && <b className="ssis-history-band" aria-hidden="true" style={{ bottom: at(band[0]), height: at(band[1] - band[0]) }} />}
      {median !== undefined && <b className="ssis-history-median" aria-hidden="true" style={{ bottom: at(median) }} />}
      {bars.map((bar, index) => {
        const orderedSelection = compareSelection && compareSelection.length === 2
          ? (compareSelection[0]! <= compareSelection[1]! ? compareSelection : [compareSelection[1]!, compareSelection[0]!])
          : compareSelection
        const slotIndex = orderedSelection ? orderedSelection.indexOf(bar.id) : -1
        const compareSlot = slotIndex === 0 ? 'left' : slotIndex === 1 ? 'right' : undefined
        return <Bar key={bar.id} bar={bar} stop={index === stop} selected={bar.id === selected} canCompare={Boolean(onToggleCompare)} compareMode={compareMode} compareSlot={compareSlot} describedBy={card?.id === bar.id ? cardId : undefined} onActivate={onOpen ? activate : undefined} onShow={show} onFocusRun={setFocus} />
      })}
      {card && <RunCard key={card.id} bar={card} at={shown!} id={cardId} canOpen={Boolean(onOpen)} unavailable={unavailable} canCompare={Boolean(onToggleCompare)} compareMode={compareMode} />}
    </div>
    {/* The day labels sit in slots laid out as the bars are, so each is under its bar whatever width the bars take. */}
    <div className="ssis-history-x" aria-hidden="true" data-dense={dense}>{bars.map((bar, index) => <span key={bar.id}>{labels.has(index) && <span>{labels.get(index)}</span>}</span>)}</div>
  </div>
}

/** The verdict a run's page shows over its chart: how this run compares with the median, and the package's record. */
export function runVerdict(history: RunHistoryModel): string {
  const bar = history.bars.find(item => item.current)
  const parts: string[] = []
  if (bar) {
    const length = bar.seconds === undefined ? undefined : durationText(bar.seconds)
    // A median of 0 (succeeded runs under a second) gives no ratio to compare with.
    const against = history.median === undefined ? 'no earlier run succeeded' : bar.seconds === undefined || history.median === 0 ? `the median is ${durationText(history.median)}`
      : `${deltaText(bar.seconds / history.median - 1)} against the median ${durationText(history.median)}`
    const outcome = length === undefined ? statusLabel(bar.status) : bar.outcome === 'running' ? `Running for ${length}` : bar.outcome === 'succeeded' ? `Succeeded in ${length}` : `${statusLabel(bar.status)} after ${length}`
    parts.push(`${outcome}, ${against}`)
  }
  if (history.rate !== undefined) parts.push(`Success rate ${shareText(history.rate)}`)
  parts.push(`${history.failed.toLocaleString('en-US')} failed of ${history.finished.toLocaleString('en-US')} finished`)
  return parts.join(' · ')
}

/** The package page's run history: the title, the Runs control, the tiles and the chart. */
export function PackageRunHistory({ runs, now, packageName, selected, onOpen, unavailable, onCompare, countControl }: {
  readonly runs: readonly SsisPackageRun[]; readonly now?: string; readonly packageName: string; readonly selected?: number
  readonly onOpen?: (id: number) => void; readonly unavailable?: string; readonly onCompare?: (leftId: number, rightId: number) => void; readonly countControl: ReactNode
}) {
  const count = runs.length
  const canCompare = Boolean(onCompare && runs.length >= 2)
  const history = useMemo(() => runHistory(runs, undefined, now), [runs, now])
  const [compareMode, setCompareMode] = useState(false)
  const pick = useRef<HTMLButtonElement>(null), focusNext = useFocusNext()
  const [compareSelection, setCompareSelection] = useState<readonly number[]>([])

  useEffect(() => {
    if (!canCompare) {
      setCompareMode(false)
      setCompareSelection([])
    }
  }, [canCompare])

  useEffect(() => {
    const validIds = new Set(runs.map(run => run.id))
    setCompareSelection(prev => {
      const next = prev.filter(id => validIds.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [runs])

  const toggleCompareRun = useCallback((id: number) => {
    setCompareSelection(prev => {
      if (prev.includes(id)) return prev.filter(item => item !== id)
      if (prev.length >= 2) return [prev[1]!, id]
      return [...prev, id]
    })
  }, [])

  if (history.bars.length === 0) return null
  const activeCompareMode = canCompare && compareMode
  const compareReady = compareSelection.length === 2
  const hasCompareSelection = compareSelection.length > 0
  const orderedPair = compareReady
    ? (compareSelection[0]! < compareSelection[1]!
      ? [compareSelection[0]!, compareSelection[1]!] as const
      : [compareSelection[1]!, compareSelection[0]!] as const)
    : undefined
  const compareHint = compareReady
    ? ''
    : compareSelection.length === 1
      ? `Selected #${compareSelection[0]} · pick 1 more`
      : compareMode
        ? 'Pick baseline & target bars'
        : ''
  return <section className="ssis-history" aria-label="Run history">
    <div className="ssis-history-head">
      <h3 className="ssis-history-title">Run history</h3>
      <span className="ssis-history-sub">{packageRunsTitle(count, packageName)}</span>
      <Legend history={history} />
      {countControl}
      {canCompare && <div className="ssis-history-compare-controls" role="toolbar" aria-label="Compare runs" {...freshEnterOnly}>
        <button
          ref={pick}
          type="button"
          className={`ssis-tool ssis-history-compare-pick${compareMode ? ' is-pressed' : ''}`}
          aria-pressed={compareMode}
          title="Pick two runs in the chart to compare side-by-side (or Shift+Click any two bars)"
          onClick={() => { setCompareMode(v => !v); if (compareMode) setCompareSelection([]) }}
        >
          <Icon name="git-compare" />{compareMode ? 'Cancel Pick' : 'Select 2 Runs'}
        </button>
        <button
          type="button"
          className={`ssis-tool ssis-history-compare-run${compareReady ? ' ssis-cmp-studio-primary' : ''}`}
          disabled={!compareReady}
          title={orderedPair ? `Compare Execution #${orderedPair[0]} vs #${orderedPair[1]}` : 'Select two runs in the chart (or Shift+Click any two bars) to compare'}
          onClick={() => {
            if (!orderedPair) return
            onCompare!(orderedPair[0], orderedPair[1])
          }}
        >
          <Icon name="git-compare" />
          <span className="ssis-history-compare-run-label">
            {orderedPair ? `Compare Executions (#${orderedPair[0]} vs #${orderedPair[1]})` : 'Compare Executions'}
          </span>
        </button>
        <button
          type="button"
          className={`ssis-tool ssis-history-compare-clear${hasCompareSelection ? '' : ' is-hidden'}`}
          disabled={!hasCompareSelection}
          tabIndex={hasCompareSelection ? 0 : -1}
          aria-hidden={!hasCompareSelection}
          title="Clear comparison selection"
          onClick={event => {
            if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) focusNext(() => pick.current)
            setCompareSelection([])
            setCompareMode(false)
          }}
        >
          Clear
        </button>
        <span
          className={`ssis-history-compare-hint${compareHint ? '' : ' is-hidden'}`}
          aria-hidden={!compareHint}
        >
          {compareHint || '\u00A0'}
        </span>
      </div>}
    </div>
    <RunHistoryTiles history={history} />
    <RunHistoryChart
      history={history}
      height={120}
      label={packageRunsTitle(count, packageName)}
      selected={selected}
      compareSelection={canCompare ? compareSelection : undefined}
      compareMode={activeCompareMode}
      onToggleCompare={canCompare ? toggleCompareRun : undefined}
      onOpen={onOpen}
      unavailable={unavailable}
    />
  </section>
}
