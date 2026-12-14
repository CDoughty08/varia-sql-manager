// The job document's History section (AG-6d, docs/sql-server-agent.md › Job document › History; mocks rx-job-history and rx-job-running):
// the run durations' sparkline with the usual time, the runs (All or Failed), and the selected run's detail: who started it, its outcome,
// its steps with an SSIS execution link, and the failed step's whole message with Copy, Edit step and Start at step. While the job runs,
// the run view comes first: this run against the usual time and each step's state, with Stop. JobHistoryService and JobDocumentService
// keep every state; this only draws it.
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { AgentJobDocumentModel } from '../../../shared/actions/agent-job.ts'
import { agentHistoryProbe, historyRunKeyText } from '../../../shared/agent/history.ts'
import {
  durationText, durationWords, elapsedSeconds, invokedBy, jobHistoryLimits, lastStepOf, runIsInProgress, runningSteps, runProgress, runSummary, sameRun, sparkSamples, ssisExecutionId,
  type JobHistoryRun, type JobHistoryStep, type JobUsual
} from '../../../shared/agent/job-history.ts'
import { stampText } from '../../../shared/agent/jobs.ts'
import type { StatusTone } from '../../../shared/theme/tones'
import type { ExternalStore } from '../core/types'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { ChartView, type ChartSeries } from '../live/ChartView'
import type { LiveSnapshot } from '../live/LiveService'
import { MetricRing, type RingReader } from '../live/ring'
import { chartCategorical, chartSeriesColors } from '../../../shared/theme/charts'
import InlineError from '../kit/InlineError'
import ResizableSplit from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import type { JobDocumentService, JobDocumentState } from './JobDocumentService'
import { jobHistoryText } from './JobHistoryService'

const runTone = (tone: string): StatusTone => tone === 'error' ? 'critical' : tone === 'running' || tone === 'accent' ? 'running' : tone === 'warning' ? 'warning' : tone === 'success' ? 'success' : 'neutral'
const runGlyph = (run: JobHistoryRun) => runIsInProgress(run) ? 'play' : run.tone === 'error' ? 'error' : run.tone === 'success' ? 'pass' : run.tone === 'warning' ? 'warning' : 'circle-outline'

export const jobHistoryCopy = {
  intro: 'The usual time is the median of the last 10 successful runs. It is a guide, not a promise.',
  running: (since?: string) => `Running${since ? ` since ${since} (server time)` : ''}. You can keep editing: saved changes apply from the next run.`,
  stopHint: 'Stop sends sp_stop_job; the current step is cancelled and the run is recorded as Canceled.',
  ssisHint: 'For an SSIS step, its execution link opens that execution\'s overview and catalog messages, where the real error usually is. It reads the SSIS Catalog of this job\'s server.',
  none: 'This job has no history yet. Runs show here as SQL Server Agent records them.',
  noneFailed: 'No failed runs in the history SQL Server Agent keeps.',
  logViewer: "All jobs' history in Log File Viewer",
  runningUnknown: "The other steps' states show once History has read this run, with it selected under All.",
  disconnected: "The job's history is read once the connection is back.",
  stepsCut: (rows: number) => `Showing this run's first ${rows} rows.`
} as const

/** The sparkline's series (AG-10): each run's duration over a faint fill, and the usual time as a gray line. */
const sparkSeries: readonly ChartSeries[] = [{ index: 0, label: 'Duration', color: chartCategorical[0], style: 'area' }, { index: 1, label: 'Usual', color: chartSeriesColors.at(-1)! }]

const noLiveStore: ExternalStore<LiveSnapshot | undefined> = { subscribe: () => () => {}, getSnapshot: () => undefined }
/** Primitive key of the live handle fields `JobHistory` renders (stream failure/end only), so routine ticks do not re-render it. */
function liveEndKey(snapshot: LiveSnapshot | undefined): string {
  if (!snapshot) return ''
  const probe = snapshot.probes[agentHistoryProbe]?.error
  const code = snapshot.status === 'ended' ? snapshot.ended?.code ?? snapshot.error?.code : probe?.code
  if (!code && snapshot.status !== 'ended') return ''
  if (snapshot.status === 'ended' && snapshot.ended && snapshot.ended.ended !== 'failed') return ''
  return `${code ?? ''}|${probe?.message ?? snapshot.ended?.message ?? snapshot.error?.message ?? ''}`
}

/** Fixed-capacity ring updated in place across sparkline refreshes so ChartView never reallocates typed arrays per tick. */
export class SparkRing implements RingReader {
  readonly capacity: number
  readonly series: number
  private readonly times: Float64Array
  private readonly values: Float64Array
  private readonly flagsData: Uint8Array
  private lengthValue = 0
  private revisionValue = 0

  constructor(capacity: number, series: number) {
    this.capacity = MetricRing.clampCapacity(capacity)
    this.series = series
    this.times = new Float64Array(this.capacity)
    this.values = new Float64Array(this.capacity * series)
    this.flagsData = new Uint8Array(this.capacity)
  }

  get length(): number { return this.lengthValue }
  get revision(): number { return this.revisionValue }
  get lastTime(): number | undefined { return this.lengthValue === 0 ? undefined : this.times[this.lengthValue - 1] }

  replace(samples: readonly { readonly time: number; readonly values: readonly (number | null)[] }[]): void {
    const start = Math.max(0, samples.length - this.capacity)
    const count = samples.length - start
    let last = Number.NEGATIVE_INFINITY
    for (let i = 0; i < count; i++) {
      const sample = samples[start + i]!
      const time = sample.time >= last ? sample.time : last
      last = time
      this.times[i] = time
      this.flagsData[i] = 0
      const base = i * this.series
      for (let s = 0; s < this.series; s++) {
        const value = sample.values[s]
        this.values[base + s] = typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN
      }
    }
    this.lengthValue = count
    this.revisionValue++
  }

  time(index: number): number { return this.times[index]! }
  value(index: number, series: number): number { return this.values[index * this.series + series]! }
  flags(index: number): number { return this.flagsData[index]! }

  indexAt(time: number): number { return this.search(time, false) }

  range(from: number, to: number): { first: number; count: number } {
    const first = this.indexAt(from)
    const end = to < from ? first : this.search(to, true)
    return { first, count: Math.max(0, end - first) }
  }

  minMax(series: number, first: number, count: number): [number, number] {
    let min = Number.POSITIVE_INFINITY, max = Number.NEGATIVE_INFINITY
    const end = Math.min(this.lengthValue, first + count)
    for (let index = Math.max(0, first); index < end; index++) {
      const value = this.values[index * this.series + series]!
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

/** The run durations, newest last, with the usual time as a line, drawn through ChartView like every chart (AG-10), from a ring of the runs
 *  the view read; it redraws when they change, with no timer of its own. */
function Sparkline({ runs, usual }: { readonly runs: readonly JobHistoryRun[]; readonly usual?: number }) {
  const { theme, live } = useWorkbench()
  const rootRef = useRef<HTMLDivElement>(null), canvasRef = useRef<HTMLCanvasElement>(null), viewRef = useRef<ChartView | undefined>(undefined)
  const ringRef = useRef<SparkRing | undefined>(undefined)
  const { samples, top, label } = sparkSamples(runs, usual)
  const shown = samples.length > 0
  useLayoutEffect(() => {
    if (!shown) return
    const view = new ChartView({
      canvas: canvasRef.current!, root: rootRef.current!, ring: () => ringRef.current, title: label, series: sparkSeries,
      scale: { unit: 'seconds', min: 0, max: top }, window: { spanMs: 1, end: 0 }, colors: theme.getSnapshot().active.colors, current: false,
      variant: 'sparkline', labels: 'none', surface: 'editor.background', page: live.page
    })
    viewRef.current = view
    const themed = theme.subscribe(() => view.setTheme(theme.getSnapshot().active.colors))
    return () => { themed(); view.dispose(); viewRef.current = undefined }
    // The view is made once while the sparkline shows (its first title and scale); the effect below hands it each change.
  }, [shown, theme, live])
  // What the runs draw, so a render that changed none of it leaves the chart alone.
  const drawn = `${label}|${top}|${samples.map(sample => sample.values.join(',')).join(';')}`
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const ring = ringRef.current ?? (ringRef.current = new SparkRing(jobHistoryLimits.sparkRuns, sparkSeries.length))
    ring.replace(samples)
    const last = samples.at(-1)?.time ?? 0
    view.setTitle(label)
    view.setSeries(sparkSeries, { unit: 'seconds', min: 0, max: top })
    view.setWindow({ spanMs: Math.max(1, last), end: last })
    view.ringChanged()
  }, [drawn, shown])
  if (!shown) return null
  // One image named by the summary (its children, ChartView's canvas among them, are presentational), which the pointer shows too: a
  // sparkline has no crosshair, and each run's start, outcome and duration are in the list beside it.
  return <div ref={rootRef} className="live-chart agent-job-history-spark" data-variant="sparkline" role="img" aria-label={label} title={label}><canvas ref={canvasRef} className="live-chart-canvas" /></div>
}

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

/** The selected run: when and how long, who started it, its outcome, its steps, and the chosen step's whole message. */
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
      else agentRuns.open(connection, run.key, model.job.name, view.step)
    } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Could not open this run.') }
  }
  const view = history.get(state.id)!
  // Rows read for another run (the one picked before) never describe this one.
  const rows = view.stepsFor === historyRunKeyText(run.key) ? view.steps : []
  const steps = rows.filter(step => step.stepId > 0)
  const outcomeRow = rows.find(step => step.stepId === 0)
  const openReason = !connection || !valid() ? 'Connect to the server first.'
    : !outcomeRow && !runIsInProgress(run) ? 'A recorded outcome or a run in progress is required.' : undefined
  const by = invokedBy(outcomeRow?.message ?? run.message)
  const usual = view.usual?.job
  const chosen = rows.find(step => step.instance === view.step)
  const text = history.messageText(state.id)
  // Edit and Start at step act on the job as it is now: the step with the name history recorded, which a reorder may have moved.
  const current = chosen ? model.steps.find(step => step.name === chosen.name) : undefined
  return <div className="agent-job-history-detail" role="group" aria-label={`Run of ${run.started}`}>
    <div className="agent-job-history-detail-top">
      <div className="agent-job-history-detail-head">
        <div className="agent-job-history-detail-meta">
          <StatusPill tone={runTone(run.tone)} label={run.outcome} size="small" />
          <span className="agent-mono">{run.started || '—'}</span>
          <span className="agent-mono field-note">{run.duration || (runIsInProgress(run) ? 'In progress' : '—')}{usual !== undefined ? ` · usual ${durationText(usual)}` : ''}</span>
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
      {view.stepsFor === historyRunKeyText(run.key) ? steps.length > 0 && <div className="agent-job-history-steps-wrap"><table className="agent-table agent-job-history-steps" aria-label="Steps of the selected run">
        <thead><tr><th scope="col">Step</th><th scope="col">Outcome</th><th scope="col" className="num">Duration</th><th scope="col" className="num">Retries</th><th scope="col">Details</th></tr></thead>
        <tbody>{steps.map(step => {
          const execution = ssisExecutionId(step.message)
          return <tr key={step.instance} aria-selected={step.instance === view.step}>
            <td><button type="button" className="link-button" aria-pressed={step.instance === view.step} onClick={() => history.selectStep(state.id, step.instance)}>{step.stepId} · {step.name}</button></td>
            <td><StatusPill tone={runTone(step.tone)} label={step.outcome} size="small" /></td>
            <td className="mono num">{step.duration}</td>
            <td className="mono num">{step.retries}</td>
            <td>{execution !== undefined && <button type="button" className="link-button" disabled={!history.canOpenSsisExecution(state.id)} title={jobHistoryCopy.ssisHint}
              onClick={() => history.openSsisExecution(state.id, execution)}><Icon name="link" />SSIS execution {execution}</button>}</td>
          </tr>
        })}</tbody>
      </table></div> : <Skeleton rows={2} label="Reading the run's steps" />}
      {rows.length > 0 && view.stepsCut && <p className="field-note">{jobHistoryCopy.stepsCut(rows.length)}</p>}
      {steps.some(step => ssisExecutionId(step.message) !== undefined) && <p className="field-note">{jobHistoryCopy.ssisHint}</p>}
    </div>
    {chosen && <section className="agent-job-history-message" aria-label={`Step ${chosen.stepId} message`}>
      <div className="agent-job-history-message-head">
        <strong>Step {chosen.stepId} message</strong>
        <span className="field-note">{chosen.name}{chosen.retries ? ` · ${chosen.retries} ${chosen.retries === 1 ? 'retry' : 'retries'}` : ''}</span>
        <button type="button" disabled={text === undefined} onClick={() => void history.copyMessage(state.id)}><Icon name="copy" />Copy</button>
      </div>
      {view.message?.state === 'reading' && <p className="document-status" role="status"><Icon name="loading" spin />Reading the whole message…</p>}
      {view.message?.state === 'failed' && <p className="field-note"><Icon name="warning" />{jobHistoryText.messageFailed}</p>}
      <pre className="agent-job-history-message-text">{text}</pre>
      {view.notice && <p className="document-status" role="status">{view.notice}</p>}
    </section>}
  </div>
}

/** The History section: opens its live view when it first shows, then draws what the view read. */
export default function JobHistory({ state, model, service }: { readonly state: JobDocumentState; readonly model: AgentJobDocumentModel; readonly service: JobDocumentService }) {
  const { logViewer, commands, documents: tabs } = useWorkbench()
  const history = service.history
  const view = useServiceSelector(history, snap => snap.documents[state.id])
  const jobId = model.job?.jobId
  useEffect(() => { if (jobId) history.attach(state.id, jobId) }, [history, state.id, jobId])
  const handle = history.handle(state.id)
  // Re-render on live handle updates only when the stream failure/end state changes, not on every periodic tick.
  useServiceSelector(handle ?? noLiveStore, liveEndKey)
  if (!jobId) return null
  if (!history.available()) return <p className="field-note">History is not available here.</p>
  const ended = history.ended(state.id)
  const running = !!state.live?.running
  const selected = view?.runs.find(run => sameRun(run.key, view.selected))
  const spanned = view ? Math.min(jobHistoryLimits.sparkRuns, view.spark.filter(run => run.seconds !== undefined && !runIsInProgress(run)).length) : 0
  const { rows: runningRows, known: runningKnown } = history.running(state.id, state.live?.step)
  const openViewer = () => {
    const connectionId = tabs.get(state.id)?.connectionId
    try { if (connectionId) logViewer.open(connectionId, { jobs: [jobId] }) } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Log File Viewer could not open.') }
  }
  const filterLabelId = `agent-job-history-${state.id}-filter`
  return <div className="agent-job-history agent-job-history-fill" data-agent-job-history={state.id}>
    {running && <RunningView state={state} model={model} rows={runningRows} known={runningKnown} usual={view?.usual} service={service} />}
    {ended && <InlineError message={ended.message} code={ended.code} context={`History of ${model.job!.name} on ${state.server}`} actions={ended.code === 'PERMISSION_DENIED' ? [] : [{ label: 'Retry', run: () => history.refresh(state.id) }]} />}
    {!view?.loaded ? !ended && (history.connected(state.id) ? <Skeleton rows={3} label="Reading the job's history" /> : <p className="field-note">{jobHistoryCopy.disconnected}</p>) : <>
      <div className="agent-job-history-topbar">
        <div className="agent-job-history-summary">
          <Sparkline runs={view.spark} usual={view.usual?.job} />
          <div className="agent-job-history-summary-text">
            <strong>{spanned ? `Duration · last ${spanned} ${spanned === 1 ? 'run' : 'runs'}` : 'Duration'}</strong>
            <span className="field-note">{view.usual?.job !== undefined ? `usual ${durationWords(view.usual.job)}` : 'no usual time yet: no successful run'}</span>
          </div>
        </div>
        <div className="agent-job-history-controls">
          <span id={filterLabelId} className="visually-hidden">Runs to list</span>
          <Segmented id={`agent-job-history-${state.id}-runs`} labelledBy={filterLabelId}
            segments={[{ value: 'all', label: 'All' }, { value: 'failed', label: 'Failed' }]}
            value={view.failedOnly ? 'failed' : 'all'} onChange={next => history.setFailedOnly(state.id, next === 'failed')} />
          <button type="button" className="link-button" onClick={openViewer}><Icon name="history" />{jobHistoryCopy.logViewer}</button>
        </div>
      </div>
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
          {view.runs.length === 0 ? !ended && (view.filtering ? <Skeleton rows={3} label="Reading failed runs" /> : <p className="field-note agent-job-history-empty">{view.failedOnly ? jobHistoryCopy.noneFailed : jobHistoryCopy.none}</p>)
            : <ul className="agent-job-history-runs" aria-label="Runs">{view.runs.map(run => {
              const by = invokedBy(run.message), last = lastStepOf(run.message)
              return <li key={historyRunKeyText(run.key)}>
                <button type="button" aria-pressed={sameRun(run.key, view.selected)} onClick={() => history.selectRun(state.id, run.key)}
                  aria-label={`${run.started}, ${runSummary(run)}${run.duration ? `, ${run.duration}` : ''}`}>
                  <Icon name={runGlyph(run)} /><span className="agent-job-history-run-when">{runIsInProgress(run) ? `${run.started} · in progress` : run.started}</span>
                  <span className="agent-job-history-run-tag mono">{run.duration}</span>
                  <span className="agent-job-history-run-note">{runSummary(run)}{by ? ` · ${by}` : last && run.tone !== 'error' ? ` · last step ${last.id}` : ''}</span>
                </button>
              </li>
            })}</ul>}
          {view.more && !view.filtering && view.runs.length > 0 && <p className="field-note agent-job-history-more">Showing the newest {view.runs.length} runs.</p>}
        </>}
      >
        {selected ? <RunDetail state={state} model={model} run={selected} service={service} /> : <p className="field-note agent-job-history-empty">Choose a run to inspect its steps and message.</p>}
      </ResizableSplit>
    </>}
  </div>
}
