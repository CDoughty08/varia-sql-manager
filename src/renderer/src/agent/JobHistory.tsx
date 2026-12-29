// The job document's History section (AG-6d & QOL-20, docs/sql-server-agent.md › Job document › History):
// Full Run History Analytics matching SSISDB RunHistory's Calm Pro visual language:
// - 6 KPI tiles (Success Rate %, Failures, Median, P90, Trend Delta, Succeeded Streak)
// - ChartView-backed outcome-colored Duration Bar Chart (<canvas>) with dashed Median line, shaded IQR band,
//   single DOM focus/tooltip proxy, keyboard navigation, window selector (20 / 50 / 100 / All), and click-to-select run
// - Per-Step Duration Breakdown inside the selected run detail (proportional step bars, usual markers, deltas,
//   SSIS execution link, and whole step message viewer with Copy, Edit step, and Start at step).
// JobHistoryService and JobDocumentService keep every state; this only draws it.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import type { AgentJobDocumentModel } from '../../../shared/actions/agent-job.ts'
import { agentHistoryProbe, historyRunKeyText, type HistoryRunKey } from '../../../shared/agent/history.ts'
import {
  computeJobHistoryAnalytics, computeStepBreakdown, durationText, durationWords, elapsedSeconds, formatHistoryDelta, formatHistoryPercent, invokedBy,
  jobHistoryLimits, jobHistoryTrendMinimum, jobHistoryTrendRuns, jobHistoryTrendWarning, jobHistoryWindows, lastStepOf, runIsInProgress, runningSteps, runProgress,
  runSummary, sameRun, sliceHistoryWindow, usualTimeHint,
  type JobHistoryAnalytics, type JobHistoryBar, type JobHistoryOutcomeKind, type JobHistoryRun, type JobHistoryStep, type JobHistoryWindow, type JobUsual
} from '../../../shared/agent/job-history.ts'
import { stampText } from '../../../shared/agent/jobs.ts'
import type { ChartSeriesColor, ChartStatusColor } from '../../../shared/theme/charts'
import type { StatusTone } from '../../../shared/theme/tones'
import type { ExternalStore } from '../core/types'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { ChartView, chartColor, type ChartBarPattern, type ChartBarsConfig, type ChartSeries } from '../live/ChartView'
import { formatClock } from '../live/chart-format'
import type { LiveSnapshot } from '../live/LiveService'
import { MetricRing, type RingReader } from '../live/ring'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import ResizableSplit from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import Tile, { failureTone } from '../kit/Tile'
import type { JobDocumentService, JobDocumentState } from './JobDocumentService'
import { jobHistoryText } from './JobHistoryService'
import SsisExecutionLink from './SsisExecutionLink'

const runTone = (tone: string): StatusTone => tone === 'error' ? 'critical' : tone === 'running' || tone === 'accent' ? 'running' : tone === 'warning' ? 'warning' : tone === 'success' ? 'success' : 'neutral'
const runGlyph = (run: JobHistoryRun) => runIsInProgress(run) ? 'play' : run.tone === 'error' ? 'error' : run.tone === 'success' ? 'pass' : run.tone === 'warning' ? 'warning' : 'circle-outline'

export const jobHistoryCopy = {
  intro: 'The usual time is the median of the last 10 successful runs. It is a guide, not a promise.',
  running: (since?: string) => `Running${since ? ` since ${since} (server time)` : ''}. You can keep editing: saved changes apply from the next run.`,
  stopHint: 'Stop sends sp_stop_job; the current step is canceled and the run is recorded as Canceled.',
  none: 'This job has no history yet. Runs show here as SQL Server Agent records them.',
  noneFailed: 'No failed runs in the history SQL Server Agent keeps.',
  logViewer: "All jobs' history in Log File Viewer",
  runningUnknown: "The other steps' states show once History has read this run, with it selected under All.",
  disconnected: "The job's history is read once the connection is back.",
  stepsCut: (rows: number) => `Showing this run's first ${rows} rows.`
} as const

export const noLiveStore: ExternalStore<LiveSnapshot | undefined> = { subscribe: () => () => {}, getSnapshot: () => undefined }
/** Primitive key of the live handle fields `JobHistory` renders (stream failure/end only), so routine ticks do not re-render it. */
export function liveEndKey(snapshot: LiveSnapshot | undefined): string {
  if (!snapshot) return ''
  const probe = snapshot.probes[agentHistoryProbe]?.error
  const code = snapshot.status === 'ended' ? snapshot.ended?.code ?? snapshot.error?.code : probe?.code
  if (!code && snapshot.status !== 'ended') return ''
  if (snapshot.status === 'ended' && snapshot.ended && snapshot.ended.ended !== 'failed') return ''
  return `${code ?? ''}|${probe?.message ?? snapshot.ended?.message ?? snapshot.error?.message ?? ''}`
}

/** Fixed-capacity ring updated in place across history refreshes so ChartView never reallocates typed arrays per tick. */
export class HistoryBarRing implements RingReader {
  readonly capacity: number
  readonly series = 1
  private readonly times: Float64Array
  private readonly values: Float64Array
  private readonly flagsData: Uint8Array
  private lengthValue = 0
  private revisionValue = 0

  constructor(capacity: number = jobHistoryLimits.maxRuns) {
    this.capacity = MetricRing.clampCapacity(capacity)
    this.times = new Float64Array(this.capacity)
    this.values = new Float64Array(this.capacity)
    this.flagsData = new Uint8Array(this.capacity)
  }

  get length(): number { return this.lengthValue }
  get revision(): number { return this.revisionValue }
  get lastTime(): number | undefined { return this.lengthValue === 0 ? undefined : this.times[this.lengthValue - 1] }

  replace(bars: readonly JobHistoryBar[]): void {
    const start = Math.max(0, bars.length - this.capacity)
    const count = bars.length - start
    for (let i = 0; i < count; i++) {
      const bar = bars[start + i]!
      this.times[i] = i
      this.flagsData[i] = 0
      this.values[i] = bar.seconds !== undefined && Number.isFinite(bar.seconds) ? bar.seconds : 0
    }
    this.lengthValue = count
    this.revisionValue++
  }

  time(index: number): number { return this.times[index]! }
  value(index: number, _series: number): number { return this.values[index]! }
  flags(index: number): number { return this.flagsData[index]! }

  indexAt(time: number): number { return this.search(time, false) }

  range(from: number, to: number): { first: number; count: number } {
    const first = this.indexAt(from)
    const end = to < from ? first : this.search(to, true)
    return { first, count: Math.max(0, end - first) }
  }

  minMax(_series: number, first: number, count: number): [number, number] {
    let min = Number.POSITIVE_INFINITY, max = Number.NEGATIVE_INFINITY
    const end = Math.min(this.lengthValue, first + count)
    for (let index = Math.max(0, first); index < end; index++) {
      const value = this.values[index]!
      if (value < min) min = value
      if (value > max) max = value
    }
    return min > max ? [Number.NaN, Number.NaN] : [min, max]
  }

  private search(time: number, after: boolean): number {
    let low = 0, high = this.lengthValue
    while (low < high) {
      const middle = (low + high) >>> 1, at = this.times[middle]!
      if (at < time || (after && at === time)) low = middle + 1
      else high = middle
    }
    return low
  }
}

// --- Run History Analytics (KPI Tiles + ChartView Outcome-Colored Duration Bar Chart) --------------------------------------

const durationBarSeries: readonly ChartSeries[] = [{ index: 0, label: 'Duration', color: chartColor(0) }]
const outcomeLabels: Readonly<Record<JobHistoryOutcomeKind, string>> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
  retry: 'Retry',
  canceled: 'Canceled',
  running: 'Running',
  unknown: 'Unknown'
}
export const outcomeChartColor: Readonly<Record<JobHistoryOutcomeKind, ChartSeriesColor | ChartStatusColor>> = {
  succeeded: 'charts.succeeded',
  failed: 'charts.red',
  retry: 'charts.orange',
  canceled: 'charts.gray',
  running: 'charts.succeeded',
  // Drawn hollow, which tells it from Canceled: a hue would read as an outcome.
  unknown: 'charts.gray'
}
const outcomePriority: Readonly<Record<JobHistoryOutcomeKind, number>> = {
  succeeded: 0,
  canceled: 1,
  unknown: 2,
  retry: 3,
  running: 4,
  failed: 5
}
/** The bars' patterns under forced colors; the style sheet draws the same in the legend and the step bars. */
export const outcomePattern: Readonly<Record<JobHistoryOutcomeKind, ChartBarPattern>> = {
  succeeded: 'solid',
  failed: 'hatched',
  retry: 'lined',
  canceled: 'hollow',
  running: 'dashed',
  unknown: 'dotted'
}
const dayOfStamp = (stamp?: string) => stamp ? stamp.trim().slice(0, 10) : ''

/** Six Calm Pro KPI tiles matching SSISDB RunHistory: Success Rate, Failures, Median, P90, Trend Delta, Succeeded Streak. */
export function AgentHistoryTiles({ analytics }: { readonly analytics: JobHistoryAnalytics }) {
  const { rate, finished, succeeded, failed, median, p90, trend, baselineMedian, streak, lastFailed, trendRecentCount, trendBaselineCount } = analytics
  const hasTrendWindows = trendRecentCount >= jobHistoryTrendMinimum && trendBaselineCount >= jobHistoryTrendMinimum
  const trendContext = trend !== undefined
    ? `last ${trendRecentCount} against ${trendBaselineCount} before`
    : hasTrendWindows && baselineMedian === 0
      ? 'baseline median is 00:00:00'
      : `needs ${jobHistoryTrendRuns + jobHistoryTrendMinimum} succeeded runs`
  return <div className="agent-job-history-tiles" role="group" aria-label="Run history metrics">
    <Tile
      caption="Success rate"
      value={rate === undefined ? undefined : formatHistoryPercent(rate)}
      context={finished > 0 ? `${succeeded.toLocaleString('en-US')} of ${finished.toLocaleString('en-US')} finished` : 'no finished runs'}
    />
    <Tile
      caption="Failures"
      value={failed.toLocaleString('en-US')}
      context={lastFailed ? `last ${dayOfStamp(lastFailed.started)}` : 'none'}
      {...failureTone(failed)}
    />
    <Tile
      caption="Median"
      value={median === undefined ? undefined : durationText(median)}
      context="of the succeeded runs shown"
    />
    <Tile
      caption="P90"
      value={p90 === undefined ? undefined : durationText(p90)}
      context="9 in 10 succeeded runs within"
    />
    <Tile
      caption="Trend"
      value={trend === undefined ? undefined : formatHistoryDelta(trend)}
      context={trendContext}
      {...(trend !== undefined && trend > jobHistoryTrendWarning ? { tone: 'warning' as const } : {})}
    />
    <Tile
      caption="Streak"
      value={streak.toLocaleString('en-US')}
      context="succeeded in a row"
    />
  </div>
}

export function AgentHistoryLegend({ analytics }: { readonly analytics: JobHistoryAnalytics }) {
  const outcomes: JobHistoryOutcomeKind[] = ['succeeded', 'failed', 'retry', 'canceled']
  if (analytics.running > 0) outcomes.push('running')
  if (analytics.unknown > 0) outcomes.push('unknown')
  return <span className="agent-job-history-legend" aria-hidden="true">
    {outcomes.map(outcome => <span key={outcome}><i data-outcome={outcome} />{outcomeLabels[outcome]}</span>)}
    {analytics.median !== undefined && <span><i className="agent-job-history-key-median" />Median</span>}
    {analytics.band && <span><i className="agent-job-history-key-band" />IQR</span>}
  </span>
}

interface ActiveBar { readonly index: number; readonly x: number; readonly width: number }

function HistoryRunCard({ bar, at, id }: { readonly bar: JobHistoryBar; readonly at: ActiveBar; readonly id: string }) {
  const share = at.width > 0 ? at.x / at.width : 0.5
  const align = share < 0.2 ? 'start' : share > 0.8 ? 'end' : 'center'
  const rows: [string, ReactNode][] = [
    ['Started', bar.started || 'Unknown'],
    ['Duration', bar.seconds === undefined ? (bar.outcome === 'running' ? 'In progress' : '—') : <>
      {durationText(bar.seconds)}
      {bar.delta !== undefined && <span data-tone={bar.delta > jobHistoryTrendWarning ? 'warning' : undefined}> ({formatHistoryDelta(bar.delta)} vs median)</span>}
    </>],
    ...(bar.invokedBy ? [['Invoked by', bar.invokedBy] as [string, ReactNode]] : []),
    ...(bar.lastStep ? [['Last step', `Step ${bar.lastStep.id} (${bar.lastStep.name})`] as [string, ReactNode]] : [])
  ]
  return <div className="agent-job-history-card" role="tooltip" id={id} data-align={align} style={{ left: `${Math.round(at.x)}px` }}>
    <div className="agent-job-history-card-head">
      <span>{bar.started || 'Run'}</span>
      <span className="agent-job-history-card-status" data-outcome={bar.outcome}>{bar.outcomeLabel}</span>
    </div>
    <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p>Click or press Enter to inspect this run.</p>
  </div>
}

/**
 * Interactive outcome-colored duration bar chart drawn strictly through `ChartView` (canvas, max 1 draw/frame, theme
 * `charts.*` tokens, pixel-column reduction for dense windows), keeping DOM strictly to a single focus/tooltip proxy.
 */
export const AgentHistoryChart = memo(function AgentHistoryChart({ analytics, selected, height = 104, label, onSelect }: {
  readonly analytics: JobHistoryAnalytics
  readonly selected?: HistoryRunKey
  readonly height?: number
  readonly label: string
  readonly onSelect: (key: HistoryRunKey) => void
}) {
  const { theme, live } = useWorkbench()
  const { bars, top, median, band, axis } = analytics
  const cardId = `agent-history-card-${useId()}`
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewRef = useRef<ChartView | undefined>(undefined)
  const ringRef = useRef<HistoryBarRing | undefined>(undefined)
  const selectRef = useRef(onSelect)
  selectRef.current = onSelect

  const [active, setActive] = useState<ActiveBar | undefined>(undefined)
  const [keysId, setKeysId] = useState<string | undefined>(undefined)
  const shown = bars.length > 0

  const selectedKeyText = selected ? historyRunKeyText(selected) : undefined
  const selectedIdx = useMemo(
    () => selectedKeyText ? bars.findIndex(bar => bar.keyText === selectedKeyText) : -1,
    [bars, selectedKeyText]
  )

  const dataSig = useMemo(
    () => `${top}|${median ?? ''}|${band ? `${band[0]},${band[1]}` : ''}|${bars.map(b => `${b.keyText}:${b.seconds ?? ''}:${b.outcome}`).join(';')}`,
    [bars, top, median, band]
  )

  const barsConfig = useMemo<ChartBarsConfig>(() => ({
    ...(band ? { band } : {}),
    ...(median !== undefined ? { median, medianLabel: `median ${durationText(median)}` } : {}),
    ...(selectedIdx >= 0 ? { selectedIndex: selectedIdx } : {}),
    ...(active ? { activeIndex: active.index } : {}),
    xLabels: axis,
    colorAt: index => outcomeChartColor[bars[index]?.outcome ?? 'succeeded'],
    priorityAt: index => outcomePriority[bars[index]?.outcome ?? 'succeeded'],
    stripedAt: index => bars[index]?.outcome === 'running',
    hollowAt: index => bars[index]?.outcome === 'unknown',
    patternAt: index => outcomePattern[bars[index]?.outcome ?? 'succeeded'],
    revision: dataSig
  }), [bars, band, median, selectedIdx, active, axis, dataSig])

  useEffect(() => {
    setActive(undefined)
  }, [dataSig])

  useLayoutEffect(() => {
    if (!shown) return
    const view = new ChartView({
      canvas: canvasRef.current!,
      root: rootRef.current!,
      ring: () => ringRef.current,
      title: label,
      series: durationBarSeries,
      scale: { unit: 'seconds', min: 0, max: top },
      window: { spanMs: Math.max(1, bars.length - 1), end: Math.max(0, bars.length - 1) },
      colors: theme.getSnapshot().active.colors,
      current: false,
      variant: 'bars',
      bars: barsConfig,
      labels: 'axes',
      surface: 'editor.background',
      page: live.page
    })
    viewRef.current = view
    setKeysId(view.keysId)
    const themed = theme.subscribe(() => view.setTheme(theme.getSnapshot().active.colors))
    return () => { themed(); view.dispose(); viewRef.current = undefined; setKeysId(undefined) }
    // The ChartView instance stays alive while the chart shows; the effects below update ring/scale/overlays in place.
  }, [shown, theme, live])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || !shown) return
    const ring = ringRef.current ?? (ringRef.current = new HistoryBarRing(jobHistoryLimits.maxRuns))
    ring.replace(bars)
    const last = Math.max(0, bars.length - 1)
    view.setTitle(label)
    view.setSeries(durationBarSeries, { unit: 'seconds', min: 0, max: top })
    view.setWindow({ spanMs: Math.max(1, last), end: last })
    view.setBars(barsConfig)
    view.ringChanged()
  }, [dataSig, label, shown, theme, live])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || !shown) return
    view.setBars(barsConfig)
  }, [barsConfig, shown, theme, live])

  const focusBar = useCallback((index: number) => {
    const clamped = Math.max(0, Math.min(bars.length - 1, index))
    const bar = bars[clamped]
    if (!bar) return
    const pos = viewRef.current?.barCenter(clamped) ?? { x: 0, width: 0 }
    setActive({ index: clamped, x: pos.x, width: pos.width })
    viewRef.current?.announce(bar.label)
  }, [bars])

  const handlePointerMove = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    const hit = viewRef.current?.barAtClientX(event.clientX)
    if (!hit) { setActive(undefined); return }
    setActive(prev => prev && prev.index === hit.index && Math.round(prev.x) === Math.round(hit.x) ? prev : hit)
  }, [])

  const handleClick = useCallback((event: MouseEvent<HTMLCanvasElement>) => {
    const hit = viewRef.current?.barAtClientX(event.clientX)
    if (hit) {
      const bar = bars[hit.index]
      if (!bar) return
      setActive(hit)
      viewRef.current?.announce(bar.label)
      selectRef.current(bar.key)
      return
    }
    // Only fall back to active index for keyboard-synthesized clicks (detail === 0), never pointer clicks outside plot bars.
    if (event.detail === 0 && active !== undefined) {
      const bar = bars[active.index]
      if (bar) selectRef.current(bar.key)
    }
  }, [bars, active])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLCanvasElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || bars.length === 0) return
    if (event.key === 'Escape') {
      if (!active) return
      event.preventDefault()
      event.stopPropagation()
      setActive(undefined)
      return
    }
    const current = active?.index ?? (selectedIdx >= 0 ? selectedIdx : bars.length - 1)
    if (event.key === 'Enter' || event.key === ' ') {
      const bar = bars[current]
      if (!bar) return
      event.preventDefault()
      event.stopPropagation()
      selectRef.current(bar.key)
      return
    }
    const next = event.key === 'ArrowLeft' ? current - 1
      : event.key === 'ArrowRight' ? current + 1
      : event.key === 'Home' ? 0
      : event.key === 'End' ? bars.length - 1
      : undefined
    if (next === undefined) return
    // Always consume navigation keys on the focused chart even at boundary indices so they do not scroll the page.
    event.preventDefault()
    event.stopPropagation()
    if (next >= 0 && next < bars.length) focusBar(next)
  }, [bars, active, selectedIdx, focusBar])

  if (!shown) return null
  const card = active ? bars[active.index] : undefined
  const describedBy = [keysId, card ? cardId : undefined].filter(Boolean).join(' ') || undefined

  return <div className="agent-job-history-chart" role="group" aria-label={label} style={{ height: `${height}px` }}>
    <div ref={rootRef} className="live-chart agent-job-history-canvas-wrap">
      <canvas
        ref={canvasRef}
        className="live-chart-canvas agent-job-history-canvas"
        tabIndex={0}
        aria-roledescription="chart"
        aria-describedby={describedBy}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setActive(undefined)}
        onClick={handleClick}
        onFocus={() => focusBar(active?.index ?? (selectedIdx >= 0 ? selectedIdx : bars.length - 1))}
        onBlur={() => setActive(undefined)}
        onKeyDown={handleKeyDown}
      />
      {card && active && <HistoryRunCard key={card.keyText} bar={card} at={active} id={cardId} />}
    </div>
  </div>
})

export const HistoryRunRow = memo(function HistoryRunRow({ run, failedAt, selected, onSelect, onRender }: {
  readonly run: JobHistoryRun
  /** The step that failed, once the run's rows were read. */
  readonly failedAt?: number
  readonly selected: boolean
  readonly onSelect: (key: HistoryRunKey) => void
  readonly onRender?: () => void
}) {
  onRender?.()
  const by = invokedBy(run.message), last = lastStepOf(run.message), summary = runSummary(run, failedAt)
  return <li>
    <button type="button" aria-pressed={selected} onClick={() => onSelect(run.key)}
      aria-label={`${run.started}, ${summary}${run.duration ? `, ${run.duration}` : ''}`}>
      <Icon name={runGlyph(run)} /><span className="agent-job-history-run-when">{runIsInProgress(run) ? `${run.started} · in progress` : run.started}</span>
      <span className="agent-job-history-run-tag mono">{run.duration}</span>
      <span className="agent-job-history-run-note">{summary}{by ? ` · ${by}` : last && run.tone !== 'error' ? ` · last step ${last.id}` : ''}</span>
    </button>
  </li>
})

/** The running job's view: this run against the usual time, each step's state, and Stop. */
function RunningView({ state, model, rows, known, usual, service }: {
  readonly state: JobDocumentState; readonly model: AgentJobDocumentModel; readonly rows: readonly JobHistoryStep[]; readonly known: boolean; readonly usual?: JobUsual
  readonly service: JobDocumentService
}) {
  const { commands } = useWorkbench()
  const live = state.live!
  const elapsed = elapsedSeconds(live.started, live.now)
  const progress = runProgress(elapsed, usual?.job)
  const steps = runningSteps(model.steps.map(step => ({ id: step.id, name: step.name })), rows.filter(row => row.stepId > 0), live.step, !!live.retrying, usual, known)
  return <div className="agent-job-history-running" role="group" aria-label="This run">
    <p className="document-status" role="status"><Icon name="play" />{jobHistoryCopy.running(live.started ? stampText(live.started, live.now ? Math.trunc(live.now / 1_000_000) : undefined) : undefined)}</p>
    <div className="agent-job-history-progress-head"><strong>This run</strong><span>{progress.text}</span></div>
    {progress.share !== undefined && <div className="agent-job-history-progress" role="progressbar" aria-label="This run against the usual time" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.share * 100)} aria-valuetext={progress.text}>
      <i style={{ width: `${Math.round(progress.share * 100)}%` }} />
    </div>}
    <p className="field-note">{jobHistoryCopy.intro}</p>
    <table className="agent-table" aria-label="Steps of this run">
      <thead><tr><th scope="col">Step</th><th scope="col">State</th><th scope="col">This run</th><th scope="col">Usual</th></tr></thead>
      <tbody>{steps.map(step => <tr key={step.id} data-state={step.state} aria-current={step.state === 'executing' || step.state === 'retrying' ? 'step' : undefined}>
        <td>{step.id} · {step.name}</td>
        <td>{step.state === 'executing' || step.state === 'retrying' ? <StatusPill tone="running" label={step.label} size="small" /> : step.state === 'waiting' || step.state === 'unknown' ? <span className="field-note">{step.label}</span>
          : <StatusPill tone={step.state === 'failed' ? 'critical' : step.state === 'succeeded' ? 'success' : step.state === 'retry' ? 'warning' : 'neutral'} label={step.label} size="small" />}</td>
        <td className="mono">{step.seconds !== undefined ? durationText(step.seconds) : ''}</td>
        <td className="mono field-note">{step.usual !== undefined ? durationText(step.usual) : ''}</td>
      </tr>)}</tbody>
    </table>
    {!known && <p className="field-note">{jobHistoryCopy.runningUnknown}</p>}
    <p className="agent-job-history-actions">
      <button type="button" className="danger" disabled={!service.canStop(state.id)} onClick={() => void commands.execute('agentJob.stop', { tabId: state.id }, 'toolbar')}><Icon name="debug-stop" />Stop job</button>
      <span className="field-note">{jobHistoryCopy.stopHint}</span>
    </p>
  </div>
}

/** Formats a step delta in seconds (`+14 s`, `−5 s`, or `0 s`). */
function stepDeltaText(deltaSeconds: number): string {
  if (deltaSeconds === 0) return '0 s'
  const sign = deltaSeconds > 0 ? '+' : '−'
  return `${sign}${durationWords(Math.abs(deltaSeconds))}`
}

/** The selected run: summary, per-step duration breakdown bars & table, and the chosen step's whole message. */
function RunDetail({ state, model, run, service }: { readonly state: JobDocumentState; readonly model: AgentJobDocumentModel; readonly run: JobHistoryRun; readonly service: JobDocumentService }) {
  const history = service.history
  const { agentRuns, documents, commands } = useWorkbench()
  const connection = documents.get(state.id)?.connectionId
  const valid = () => history.connected(state.id) && sameRun(run.key, history.get(state.id)?.selected)
    && documents.get(state.id)?.connectionId === connection
  const open = (beside: boolean) => {
    if (!connection || !model.job || !valid() || openReason) return
    try {
      if (beside) agentRuns.openBeside(state.id, connection, run.key, model.job.name, valid, view.step)
      else { agentRuns.open(connection, run.key, model.job.name, view.step); documents.focusActive() }
    } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Could not open this run.') }
  }
  const view = history.get(state.id)!
  // Rows read for another run (the one picked before) never describe this one.
  const rows = view.stepsFor === historyRunKeyText(run.key) ? view.steps : []
  const breakdown = useMemo(() => computeStepBreakdown(rows, view.usual), [rows, view.usual])
  const outcomeRow = rows.find(step => step.stepId === 0)
  const openReason = !connection || !valid() ? 'Connect to the server first.'
    : !outcomeRow && !runIsInProgress(run) ? 'A recorded outcome or a run in progress is required.' : undefined
  const by = invokedBy(outcomeRow?.message ?? run.message)
  const usual = view.usual?.job
  const chosen = rows.find(step => step.instance === view.step)
  const text = history.messageText(state.id)
  // Edit and Start at step act on the job as it is now: the step with the name history recorded, which a reorder may have moved.
  const current = chosen ? model.steps.find(step => step.name === chosen.name) : undefined
  const hasSsisLink = breakdown.items.some(item => item.ssisExecutionId !== undefined)
  const currentRows = () => valid() && history.hasCurrentRows(state.id) && history.get(state.id)?.stepsSource === view.stepsSource
  const rowsAvailable = currentRows()

  return <div className="agent-job-history-detail" role="group" aria-label={`Run of ${run.started}`}>
    <div className="agent-job-history-detail-top">
      <div className="agent-job-history-detail-head">
        <div className="agent-job-history-detail-meta">
          <StatusPill tone={runTone(run.tone)} label={run.outcome} size="small" />
          <span className="agent-mono">{run.started || '—'}</span>
          <span className="agent-mono field-note">{run.duration || (runIsInProgress(run) ? 'In progress' : '—')}{usual !== undefined && <span title={usualTimeHint}>{` · usual ${durationText(usual)}`}</span>}</span>
          {by && <span className="field-note">· {by}</span>}
        </div>
        <div className="agent-job-history-actions">
          <button type="button" className="link-button" disabled={!!openReason} title={openReason} onClick={() => open(false)}>Open in tab</button>
          <button type="button" className="link-button" disabled={!!openReason} title={openReason} onClick={() => open(true)}>Open beside</button>
          <button type="button" className="link-button" onClick={() => service.showRunInFlow(state.id, run.key)}><Icon name="type-hierarchy" />Show in Flow</button>
          {current && <>
            <button type="button" onClick={() => service.editStep(state.id, `s${current.id}`)}><Icon name="edit" />Edit step {current.id}</button>
            <button type="button" disabled={!service.canStart(state.id)} onClick={() => void service.start(state.id, current.name)}><Icon name="play" />Start at step {current.id}</button>
          </>}
        </div>
      </div>
      <p className="agent-job-history-outcome" data-tone={run.tone || undefined}>{outcomeRow?.message || run.message || run.outcome}</p>
      {view.stepsFor === historyRunKeyText(run.key) ? breakdown.items.length > 0 && <div className="agent-job-history-steps-wrap">
        <div className="agent-step-breakdown-head">
          <strong>Per-step duration breakdown</strong>
          <span className="field-note mono">
            {breakdown.items.length} {breakdown.items.length === 1 ? 'step' : 'steps'} · total {durationText(breakdown.totalSeconds)}
            {breakdown.slowest ? ` · slowest: step ${breakdown.slowest.step.stepId} (${formatHistoryPercent(breakdown.slowest.share)})` : ''}
          </span>
        </div>
        <table className="agent-table agent-job-history-steps" aria-label="Steps of the selected run">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Outcome</th>
              <th scope="col">Breakdown</th>
              <th scope="col" className="num">Duration</th>
              <th scope="col" className="num">vs Usual</th>
              <th scope="col" className="num">Retries</th>
              {hasSsisLink && <th scope="col">Details</th>}
            </tr>
          </thead>
          <tbody>{breakdown.items.map(item => {
            const { step } = item
            const barTitle = `${step.name}: ${step.duration || '—'}${breakdown.totalSeconds > 0 ? ` (${formatHistoryPercent(item.share)} of run)` : ''}${item.usualSeconds !== undefined ? ` · usual ${durationText(item.usualSeconds)}` : ''}`
            return <tr key={step.instance} aria-selected={step.instance === view.step}>
              <td><button type="button" className="link-button" aria-pressed={step.instance === view.step} onClick={() => history.selectStep(state.id, step.instance)}>{step.stepId} · {step.name}</button></td>
              <td><StatusPill tone={runTone(step.tone)} label={step.outcome} size="small" /></td>
              <td className="agent-step-track-cell">
                <div className="agent-step-track" title={barTitle} aria-hidden="true">
                  <i data-outcome={item.outcome} style={{ width: `${Math.max(item.barWidth > 0 ? 3 : 0, item.barWidth * 100).toFixed(1)}%` }} />
                  {item.usualAt !== undefined && <b style={{ left: `${(item.usualAt * 100).toFixed(1)}%` }} />}
                </div>
              </td>
              <td className="mono num">{step.duration}</td>
              <td className="mono num agent-step-delta" data-tone={item.slower ? 'warning' : undefined}
                title={item.passes && item.deltaSeconds !== undefined ? `All ${item.passes} passes of this step together against its usual ${durationText(item.usualSeconds!)}` : undefined}>
                {item.earlier ? '' : item.deltaSeconds === undefined ? '—' : `${stepDeltaText(item.deltaSeconds)}${item.passes ? ' total' : ''}`}
              </td>
              <td className="mono num">{step.retries}</td>
              {hasSsisLink && <td>{item.ssisExecutionId !== undefined && <button type="button" className="link-button" disabled={!rowsAvailable}
                aria-label={`SSIS execution ${item.ssisExecutionId} details for step ${step.stepId}`}
                title="Select this step to look up its SSIS execution from the message" aria-pressed={step.instance === view.step}
                onClick={() => { if (currentRows()) history.selectStep(state.id, step.instance) }}><Icon name="link" />SSIS #{item.ssisExecutionId}</button>}</td>}
            </tr>
          })}</tbody>
        </table>
      </div> : history.connected(state.id) ? <Skeleton rows={2} label="Reading the run's steps" /> : <p className="field-note">{jobHistoryCopy.disconnected}</p>}
      {rows.length > 0 && view.stepsCut && <p className="field-note">{jobHistoryCopy.stepsCut(rows.length)}</p>}
    </div>
    {chosen && <section className="agent-job-history-message" aria-label={`Step ${chosen.stepId} message`}>
      <div className="agent-job-history-message-head">
        <strong>Step {chosen.stepId} message</strong>
        <span className="field-note">{chosen.name}{chosen.retries ? ` · ${chosen.retries} ${chosen.retries === 1 ? 'retry' : 'retries'}` : ''}</span>
        <button type="button" disabled={text === undefined} onClick={() => void history.copyMessage(state.id)}><Icon name="copy" />Copy</button>
      </div>
      {chosen.stepId > 0 && text && rowsAvailable && <SsisExecutionLink key={chosen.instance} sourceId={state.id}
        message={text} complete={!view.stepsCut && view.message?.state === 'ready'}
        stillSelected={() => {
          const latest = history.get(state.id)
          return currentRows() && latest?.step === chosen.instance && latest.stepsCut === view.stepsCut
            && latest.message === view.message && history.messageText(state.id) === text
        }} />}
      {view.message?.state === 'reading' && <p className="document-status" role="status"><Icon name="loading" spin />Reading the whole message…</p>}
      {view.message?.state === 'failed' && <p className="field-note"><Icon name="warning" />{jobHistoryText.messageFailed}</p>}
      <pre className="agent-job-history-message-text">{text}</pre>
      {view.notice && <p className="document-status" role="status">{view.notice}</p>}
    </section>}
  </div>
}

const windowSegments = jobHistoryWindows.map(value => ({
  value: String(value),
  label: value === 'all' ? 'All runs' : String(value)
}))
const railPageSize = 200

/** The History section: opens its live view when it first shows, then draws Run History analytics + run inspector. */
export default function JobHistory({ state, model, service, onRowRender }: {
  readonly state: JobDocumentState
  readonly model: AgentJobDocumentModel
  readonly service: JobDocumentService
  readonly onRowRender?: () => void
}) {
  const { logViewer, commands, documents: tabs } = useWorkbench()
  const history = service.history
  const view = useServiceSelector(history, snap => snap.documents[state.id])
  const jobId = model.job?.jobId
  useEffect(() => { if (jobId) history.attach(state.id, jobId) }, [history, state.id, jobId])
  const handle = history.handle(state.id)
  // Re-render on live handle updates only when the stream failure/end state changes, not on every periodic tick.
  useServiceSelector(handle ?? noLiveStore, liveEndKey)

  const windowValue: JobHistoryWindow = view?.window ?? 50
  const analyticsSource = view?.spark.length ? view.spark : (view?.runs ?? [])
  const analytics = useMemo(() => computeJobHistoryAnalytics(analyticsSource, windowValue, view?.failedSteps), [analyticsSource, windowValue, view?.failedSteps])
  const visibleRuns = useMemo(() => view ? sliceHistoryWindow(view.runs, windowValue) : [], [view, windowValue])
  const railKey = `${state.id}:${jobId ?? ''}:${windowValue}:${view?.failedOnly ? 1 : 0}`
  const [railState, setRailState] = useState<{ readonly key: string; readonly limit: number }>(() => ({ key: railKey, limit: railPageSize }))
  useEffect(() => {
    setRailState(prev => prev.key === railKey ? prev : { key: railKey, limit: railPageSize })
  }, [railKey])
  const baseRailLimit = railState.key === railKey ? railState.limit : railPageSize
  const selectedIndex = view?.selected ? visibleRuns.findIndex(run => sameRun(run.key, view.selected)) : -1
  const effectiveRailLimit = selectedIndex >= baseRailLimit ? Math.ceil((selectedIndex + 1) / railPageSize) * railPageSize : baseRailLimit
  const railRuns = useMemo(() => visibleRuns.length > effectiveRailLimit ? visibleRuns.slice(0, effectiveRailLimit) : visibleRuns, [visibleRuns, effectiveRailLimit])
  const railHasMore = visibleRuns.length > railRuns.length
  const handleSelectRun = useCallback((key: HistoryRunKey) => history.selectRun(state.id, key), [history, state.id])
  const handleSelectRunFromChart = useCallback((key: HistoryRunKey) => history.selectRunFromChart(state.id, key), [history, state.id])

  if (!jobId) return null
  if (!history.available()) return <p className="field-note">History is not available here.</p>
  const ended = history.ended(state.id)
  const running = !!state.live?.running
  const selected = visibleRuns.find(run => sameRun(run.key, view?.selected)) ?? view?.runs.find(run => sameRun(run.key, view?.selected))
  const { rows: runningRows, known: runningKnown } = history.running(state.id, state.live?.step)
  const openViewer = () => {
    const connectionId = tabs.get(state.id)?.connectionId
    try { if (connectionId) logViewer.show(connectionId, { jobs: [jobId] }) } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Log File Viewer could not open.') }
  }
  const filterLabelId = `agent-job-history-${state.id}-filter`
  const windowLabelId = `agent-job-history-${state.id}-window`
  const hiddenCount = view ? view.runs.length - visibleRuns.length : 0
  const analyticsCapped = !!(view?.sparkMore || (!view?.failedOnly && view?.more))
  const runCountLabel = analytics.totalRuns === 0
    ? 'No runs recorded'
    : windowValue === 'all'
      ? `${analyticsCapped ? 'Newest' : 'All'} ${analytics.totalRuns.toLocaleString('en-US')} ${analytics.totalRuns === 1 ? 'run' : 'runs'}`
      : `Last ${analytics.totalRuns.toLocaleString('en-US')} ${analytics.totalRuns === 1 ? 'run' : 'runs'}`
  const failedSampleNote = view?.failedOnly && view.sparkSampledAt !== undefined
    ? `from All at ${formatClock(view.sparkSampledAt)}${view.sparkHasNewerFailure ? ' (newer failure in list)' : ''}`
    : ''

  return <div className="agent-job-history agent-job-history-fill" data-agent-job-history={state.id}>
    {running && <RunningView state={state} model={model} rows={runningRows} known={runningKnown} usual={view?.usual} service={service} />}
    {ended && <InlineError message={ended.message} code={ended.code} context={`History of ${model.job!.name} on ${state.server}`} actions={ended.code === 'PERMISSION_DENIED' ? [] : [{ label: 'Retry', run: () => history.refresh(state.id) }]} />}
    {!view?.loaded ? !ended && (history.connected(state.id) ? <Skeleton rows={3} label="Reading the job's history" /> : <p className="field-note">{jobHistoryCopy.disconnected}</p>) : <>
      <section className="agent-job-history-analytics" aria-label="Run history analytics">
        <div className="agent-job-history-head">
          <div className="agent-job-history-title-group">
            <h3 className="agent-job-history-title">Run history</h3>
            <span className="agent-job-history-sub">{runCountLabel}</span>
            <AgentHistoryLegend analytics={analytics} />
            {/* After the key, which it would otherwise push aside when Failed is chosen. */}
            {failedSampleNote && <span className="agent-job-history-sub">{failedSampleNote}</span>}
          </div>
          <div className="agent-job-history-controls">
            <span id={windowLabelId} className="visually-hidden">Run history window</span>
            <Segmented
              id={`agent-job-history-${state.id}-window-seg`}
              labelledBy={windowLabelId}
              manual
              segments={windowSegments}
              value={String(windowValue)}
              onChange={next => history.setWindow(state.id, next === 'all' ? 'all' : Number(next) as 20 | 50 | 100)}
            />
            <span id={filterLabelId} className="visually-hidden">Runs to list</span>
            <Segmented
              id={`agent-job-history-${state.id}-runs`}
              labelledBy={filterLabelId}
              manual
              segments={[{ value: 'all', label: 'All' }, { value: 'failed', label: 'Failed' }]}
              value={view.failedOnly ? 'failed' : 'all'}
              onChange={next => history.setFailedOnly(state.id, next === 'failed')}
            />
            <button type="button" className="link-button" onClick={openViewer}><Icon name="history" />{jobHistoryCopy.logViewer}</button>
          </div>
        </div>
        <AgentHistoryTiles analytics={analytics} />
        <AgentHistoryChart
          analytics={analytics}
          selected={view.selected}
          height={104}
          label={`Duration of the last ${analytics.totalRuns} runs of ${model.job!.name}`}
          onSelect={handleSelectRunFromChart}
        />
      </section>
      <ResizableSplit
        className="agent-job-history-split"
        railClassName="agent-job-history-rail"
        mainClassName="agent-job-history-main"
        side="left"
        storageKey="agent.job.history"
        defaultWidth={276}
        minWidth={232}
        maxWidth={440}
        minOtherWidth={380}
        label="Resize history runs list"
        railLabel="Runs"
        rail={<>
          {visibleRuns.length === 0 ? !ended && (view.filtering ? <Skeleton rows={3} label="Reading failed runs" /> : <p className="field-note agent-job-history-empty">{view.failedOnly ? jobHistoryCopy.noneFailed : jobHistoryCopy.none}</p>)
            : <ul className="agent-job-history-runs" aria-label="Runs">{railRuns.map(run => (
              <HistoryRunRow
                key={historyRunKeyText(run.key)}
                run={run}
                failedAt={view.failedSteps?.[historyRunKeyText(run.key)]}
                selected={sameRun(run.key, view.selected)}
                onSelect={handleSelectRun}
                onRender={onRowRender}
              />
            ))}</ul>}
          {railHasMore && !view.filtering && (
            <p className="field-note agent-job-history-more">
              Showing {railRuns.length.toLocaleString('en-US')} of {visibleRuns.length.toLocaleString('en-US')} runs.{' '}
              <button type="button" className="link-button" onClick={() => setRailState({ key: railKey, limit: effectiveRailLimit + railPageSize })}>
                Show more
              </button>
            </p>
          )}
          {!railHasMore && (view.more || hiddenCount > 0) && !view.filtering && visibleRuns.length > 0 && (
            <p className="field-note agent-job-history-more">
              Showing the newest {visibleRuns.length.toLocaleString('en-US')} runs.
            </p>
          )}
        </>}
      >
        {selected ? <RunDetail state={state} model={model} run={selected} service={service} /> : <EmptyState icon="history" title="No run selected" detail="Choose a run to see its steps and message." />}
      </ResizableSplit>
    </>}
  </div>
}
