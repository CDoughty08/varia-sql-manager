// The run history the Integration Services document's package and run pages draw: each run's duration as a bar, oldest
// first, coloured by how it ended, over the median and the middle half of the succeeded runs. Each bar is a button (one tab
// stop, the arrow keys move between them) that opens its run; hovering or focusing one shows its card. Plain DOM like the
// strip it replaced, not ChartView: a few hundred focusable bars, each a command, with no time axis to sample.
import { memo, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { durationText, statusLabel } from '../../../shared/ssis/execution.ts'
import type { SsisPackageRun } from '../../../shared/ssis/schema.ts'
import Tile from '../kit/Tile'
import { formatSpanShort } from '../live/chart-format'
import { ssisTime } from './properties-view'
import { deltaText, runHistory, shareText, trendRuns, type RunBar, type RunHistory as RunHistoryModel } from './run-page'

/** The trend past which its tile warns: the newest runs' median a tenth longer than the ones before. */
const trendWarning = 0.1
const outcomeWords = { succeeded: 'Succeeded', failed: 'Failed', canceled: 'Canceled or not started', running: 'Running' } as const
const axisDuration = (seconds: number) => seconds === 0 ? '0' : formatSpanShort(seconds * 1000)
const day = (iso?: string) => iso ? ssisTime(iso).slice(0, 10) : ''

/** The summary tiles over the package page's chart. */
export function RunHistoryTiles({ history }: { readonly history: RunHistoryModel }) {
  const { rate, finished, succeeded, failed, median, p90, trend, streak, lastFailed } = history
  return <div className="ssis-history-tiles">
    <Tile caption="Success rate" value={rate === undefined ? undefined : shareText(rate)} context={`${succeeded.toLocaleString('en-US')} of ${finished.toLocaleString('en-US')} finished`} />
    <Tile caption="Failed" value={failed.toLocaleString('en-US')} context={lastFailed ? `last ${day(lastFailed.started)}` : 'none'} />
    <Tile caption="Median" value={median === undefined ? undefined : durationText(median)} context="usual duration of the succeeded runs" />
    <Tile caption="P90" value={p90 === undefined ? undefined : durationText(p90)} context="9 in 10 succeeded runs within" />
    <Tile caption="Trend" value={trend === undefined ? undefined : deltaText(trend)} context={trend === undefined ? `needs ${trendRuns * 2} succeeded runs` : `last ${trendRuns} against the ${trendRuns} before`}
      {...trend !== undefined && trend > trendWarning ? { tone: 'warning' as const } : {}} />
    <Tile caption="Streak" value={streak.toLocaleString('en-US')} context="succeeded in a row" />
  </div>
}

/** The legend: what each colour and mark means, in words. */
export function Legend({ band }: { readonly band: boolean }) {
  return <span className="ssis-history-legend" aria-hidden="true">
    {(['succeeded', 'failed', 'canceled', 'running'] as const).map(outcome => <span key={outcome}><i data-outcome={outcome} />{outcome === 'canceled' ? 'Canceled' : outcomeWords[outcome]}</span>)}
    <span><i className="ssis-history-key-median" />Median</span>
    {band && <span><i className="ssis-history-key-band" />Middle half</span>}
  </span>
}

/** Where a card points: its bar's index, the bar's centre in the plot (px) and the plot's width. */
interface CardAt { readonly index: number; readonly x: number; readonly width: number }
/** One run's card: what its bar stands for, over the bar, kept inside the plot near its edges. */
function RunCard({ bar, at }: { readonly bar: RunBar; readonly at: CardAt }) {
  const share = at.width > 0 ? at.x / at.width : 0.5
  const align = share < 0.2 ? 'start' : share > 0.8 ? 'end' : 'center'
  const rows: [string, ReactNode][] = [
    ['Started', bar.started ? ssisTime(bar.started) : 'Not started'],
    ['Duration', bar.seconds === undefined ? '—' : <>{durationText(bar.seconds)}{bar.outcome === 'running' ? ' so far' : ''}{bar.delta !== undefined && <span data-tone={bar.delta > trendWarning ? 'warning' : undefined}> ({deltaText(bar.delta)} against the median)</span>}</>],
    ...bar.errors !== undefined ? [['Errors', <span data-tone={bar.errors ? 'error' : undefined}>{bar.errors.toLocaleString('en-US')}</span>] as [string, ReactNode]] : [],
    ...bar.warnings !== undefined ? [['Warnings', <span data-tone={bar.warnings ? 'warning' : undefined}>{bar.warnings.toLocaleString('en-US')}</span>] as [string, ReactNode]] : [],
    ...bar.caller !== undefined ? [['Caller', displayText(bar.caller)] as [string, ReactNode]] : []
  ]
  return <div className="ssis-history-card" role="tooltip" id={`ssis-run-card-${bar.id}`} data-align={align} style={{ left: `${Math.round(at.x)}px` }}>
    <div className="ssis-history-card-head">Execution {bar.id}{bar.current && ' (this run)'}<span className="ssis-history-card-status" data-outcome={bar.outcome}>{statusLabel(bar.status)}</span></div>
    <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {!bar.current && <p>Click or press Enter to open this run.</p>}
  </div>
}

/** The bars, which change only with the runs, the focus and the selection, not with the card a hover shows. */
const Bars = memo(function Bars({ bars, focus, selected, onOpen, onShow }: {
  readonly bars: readonly RunBar[]; readonly focus: number; readonly selected?: number; readonly onOpen: (id: number) => void; readonly onShow: (index: number, bar: HTMLElement) => void
}) {
  return <>{bars.map((bar, index) => <button key={bar.id} type="button" className="ssis-history-bar" data-outcome={bar.outcome} data-index={index} tabIndex={index === focus ? 0 : -1}
    aria-label={bar.label} aria-current={bar.current ? 'true' : undefined} aria-disabled={bar.current ? 'true' : undefined} data-selected={bar.id === selected ? '' : undefined}
    data-warnings={bar.warnings ? '' : undefined} style={{ height: `${Math.max(2, bar.height * 100).toFixed(2)}%` }}
    onMouseEnter={event => onShow(index, event.currentTarget)} onFocus={event => onShow(index, event.currentTarget)} onClick={() => { if (!bar.current) onOpen(bar.id) }} />)}</>
})

/** The chart: the value axis, the bars over the band and the median, and the start days under them. */
export function RunHistoryChart({ history, height, label, selected, onOpen }: {
  readonly history: RunHistoryModel; readonly height: number; readonly label: string; readonly selected?: number; readonly onOpen: (id: number) => void
}) {
  const { bars, top, median, band, axis } = history
  const [shown, setShown] = useState<CardAt | undefined>(undefined)
  const [focus, setFocus] = useState<number | undefined>(undefined)
  const plot = useRef<HTMLDivElement>(null)
  const current = bars.findIndex(bar => bar.current)
  // The tab stop: the bar last moved to, else this run, else the newest.
  const stop = focus !== undefined && focus < bars.length ? focus : current >= 0 ? current : bars.length - 1
  const at = (seconds: number) => `${(seconds / top * 100).toFixed(2)}%`
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const next = event.key === 'ArrowLeft' ? stop - 1 : event.key === 'ArrowRight' ? stop + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? bars.length - 1 : undefined
    if (next === undefined || next < 0 || next >= bars.length) return
    event.preventDefault()
    event.stopPropagation()
    setFocus(next)
    plot.current?.querySelectorAll<HTMLElement>('.ssis-history-bar')[next]?.focus()
  }
  // The card sits over its bar, measured when shown: bars keep a most width, so they need not fill the plot.
  const show = useMemo(() => (index: number, bar: HTMLElement) => setShown({ index, x: bar.offsetLeft + bar.offsetWidth / 2, width: bar.parentElement?.clientWidth ?? 0 }), [])
  const card = shown !== undefined ? bars[shown.index] : undefined
  const dense = bars.length > 120 ? '' : undefined
  const labels = new Map(axis.map(item => [item.index, item.text]))
  if (bars.length === 0) return null
  return <div className="ssis-history-chart" style={{ height: `${height}px` }}>
    <div className="ssis-history-y" aria-hidden="true">{[top, top / 2, 0].map(value => <span key={value} style={{ bottom: at(value) }}>{axisDuration(Math.round(value))}</span>)}</div>
    <div ref={plot} className="ssis-history-plot" role="group" aria-label={label} data-dense={dense} aria-describedby={card ? `ssis-run-card-${card.id}` : undefined}
      onKeyDown={keyDown} onMouseLeave={() => setShown(undefined)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setShown(undefined) }}>
      <b className="ssis-history-grid" aria-hidden="true" style={{ bottom: '50%' }} />
      <b className="ssis-history-grid" aria-hidden="true" style={{ bottom: '100%' }} />
      {band && <b className="ssis-history-band" aria-hidden="true" style={{ bottom: at(band[0]), height: at(band[1] - band[0]) }} />}
      {median !== undefined && <b className="ssis-history-median" aria-hidden="true" style={{ bottom: at(median) }}><span>median {durationText(median)}</span></b>}
      <Bars bars={bars} focus={stop} selected={selected} onOpen={onOpen} onShow={show} />
      {card && <RunCard bar={card} at={shown!} />}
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
    const length = bar.seconds === undefined ? '' : durationText(bar.seconds)
    const against = history.median === undefined ? 'no earlier run succeeded' : bar.seconds === undefined ? `the median is ${durationText(history.median)}`
      : `${deltaText(bar.seconds / history.median - 1)} against the median ${durationText(history.median)}`
    const outcome = bar.outcome === 'running' ? `Running for ${length}` : bar.outcome === 'succeeded' ? `Succeeded in ${length}` : length ? `${statusLabel(bar.status)} after ${length}` : statusLabel(bar.status)
    parts.push(`${outcome}, ${against}`)
  }
  if (history.rate !== undefined) parts.push(`Success rate ${shareText(history.rate)}`)
  parts.push(`${history.failed.toLocaleString('en-US')} failed of ${history.bars.length.toLocaleString('en-US')}`)
  return parts.join(' · ')
}

/** The package page's run history: the title, the Runs control, the tiles and the chart. */
export function PackageRunHistory({ runs, now, packageName, selected, onOpen, countControl }: {
  readonly runs: readonly SsisPackageRun[]; readonly now?: string; readonly packageName: string; readonly selected?: number; readonly onOpen: (id: number) => void; readonly countControl: ReactNode
}) {
  const count = runs.length
  const history = useMemo(() => runHistory(runs, undefined, now), [runs, now])
  if (history.bars.length === 0) return null
  return <section className="ssis-history" aria-label="Run history">
    <div className="ssis-history-head">
      <h3 className="ssis-history-title">Run history</h3>
      <span className="ssis-history-sub">The last {count.toLocaleString('en-US')} runs of {packageName}</span>
      <Legend band={!!history.band} />
      {countControl}
    </div>
    <RunHistoryTiles history={history} />
    <RunHistoryChart history={history} height={120} label={`The last ${count} runs of ${packageName}`} selected={selected} onOpen={onOpen} />
  </section>
}
