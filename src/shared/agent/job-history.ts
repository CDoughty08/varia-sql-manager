// The job document's History section and its live run view (AG-6d & QOL-20, docs/sql-server-agent.md › Job document › History):
// the args its agent.history view sends, and the pure rules it draws by: durations, the usual time, run history analytics, what a
// run's outcome message says (who invoked it, its last step), an SSIS step's catalog execution, and each step's state while the
// job runs. The backend reads and groups the runs and works out the usual durations (Agent/AgentHistoryReader.cs); nothing here
// reads a server. No React here.
import { historyRunKeyText, isHistoryMessageCut, type AgentHistoryArgs, type HistoryRunKey } from './history.ts'

/** How many runs the list shows by default, the bounded analytics cap, and the step message row cap. */
export const jobHistoryLimits = { listRuns: 50, maxRuns: 1000, messageRows: 200 } as const

/** The analytics window selector choices in Job History. */
export const jobHistoryWindows = [20, 50, 100, 'all'] as const
export type JobHistoryWindow = typeof jobHistoryWindows[number]

/** The History section's args: its one job, its usual durations, the Failed filter and the selected run. */
export function jobHistoryArgs(jobId: string, options: { readonly failedOnly?: boolean; readonly run?: HistoryRunKey } = {}): AgentHistoryArgs {
  return {
    jobs: [jobId.toLowerCase()], usual: true, ...options.failedOnly ? { outcome: 'failed' } : {},
    ...options.run ? { run: { job: options.run.job.toLowerCase(), instance: options.run.instance } } : {}
  }
}

/** Request one exact run, including the outcome that owns a step observed while it was running. */
export function fixedJobHistoryArgs(run: HistoryRunKey): AgentHistoryArgs {
  return { ...jobHistoryArgs(run.job, { run }), fixed: true }
}

/** SSMS's duration text (HH:MM:SS, hours past 99 as they come) as seconds; undefined for anything else. */
export function durationSeconds(text: string | undefined): number | undefined {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)$/.exec(text?.trim() ?? '')
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : undefined
}
/** Seconds as HH:MM:SS. */
export function durationText(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds))
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(Math.floor(whole / 3600))}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}`
}
/** What "usual" means wherever a job's usual time is said; the run history's Median tile is of the runs shown instead. */
export const usualTimeHint = 'Median duration of the last 10 successful runs'
/** A duration in words, for how far a step was from its usual time ("+14 s", "−5 min"): seconds under a minute, minutes under an hour, else hours and minutes. */
export function durationWords(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds))
  if (whole < 60) return `${whole} s`
  const minutes = Math.round(whole / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return rest ? `${hours} h ${rest} min` : `${hours} h`
}

/** A run as the History list shows it, from the runs table's cells. */
export interface JobHistoryRun {
  readonly key: HistoryRunKey
  readonly started: string
  readonly outcome: string
  readonly seconds?: number
  readonly duration: string
  readonly message: string
  readonly tone: string
}
/** The selected run's rows, from the steps table's cells (the job outcome row is step 0). */
export interface JobHistoryStep {
  readonly instance: number
  readonly stepId: number
  readonly name: string
  readonly outcome: string
  readonly started: string
  readonly seconds?: number
  readonly duration: string
  readonly retries: number
  readonly message: string
  readonly tone: string
}
/** The job's usual durations by step id (0: the job), from the fourth table. */
export interface JobUsual { readonly bySteps: Readonly<Record<number, number>>; readonly job?: number; readonly runs: number }

export const inProgressTone = 'running'
export const runIsInProgress = (run: JobHistoryRun): boolean => run.tone === inProgressTone
export const sameRun = (a: HistoryRunKey | undefined, b: HistoryRunKey | undefined): boolean => !!a && !!b && historyRunKeyText(a) === historyRunKeyText(b)

/** Who started a run, from its job outcome message ("The Job was invoked by Schedule 4 (Nightly 02:30).  The last step to run was …"). */
export function invokedBy(message: string): string | undefined {
  const match = /invoked by (.+?)\.\s+The last step/i.exec(message) ?? /invoked by (.+?)\.(?:\s|$)/i.exec(message)
  return match?.[1].trim() || undefined
}
/** The last step a run ran, from its job outcome message ("The last step to run was step 3 (Merge facts)."). */
export function lastStepOf(message: string): { readonly id: number; readonly name: string } | undefined {
  const match = /last step to run was step (\d+) \((.*)\)\.?/i.exec(message)
  return match ? { id: Number(match[1]), name: match[2] } : undefined
}
/**
 * The list's words for a run: "Failed at step 3" once its rows name the step that failed, or the outcome as msdb names it. Agent's own message
 * only names the last step that ran, which after an "on failure go to step" is not the one that failed.
 */
export function runSummary(run: JobHistoryRun, failedAt?: number): string {
  if (run.tone !== 'error') return run.outcome
  if (failedAt !== undefined) return `${run.outcome} at step ${failedAt}`
  const last = lastStepOf(run.message)
  return last ? `${run.outcome}, last ran step ${last.id}` : run.outcome
}

/** The SSIS Catalog execution an SSIS step's message names ("Execution ID: 48213"); a failed catalog step names it, a successful one may not. */
export function ssisExecutionId(message: string): number | undefined {
  if (message.match(/\bexecution\s+id\b/gi)?.length !== 1) return
  const match = /\bPackage execution on IS Server (?:failed|succeeded|canceled|cancelled)\.\s+Execution ID:[ \t]*([1-9]\d{0,15}),\s*Execution Status:\s*\d+\b/i.exec(message)
  const id = match ? Number(match[1]) : NaN
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}
/** The step a run's detail opens with its message: the last step that failed, else none. */
export function failedStep(steps: readonly JobHistoryStep[]): JobHistoryStep | undefined {
  return [...steps].reverse().find(step => step.stepId > 0 && step.tone === 'error')
}

/** A step of the job as the running view lists it: its state in this run, this run's time and its usual time. */
export interface RunningStep {
  readonly id: number
  readonly name: string
  readonly state: 'succeeded' | 'failed' | 'retry' | 'canceled' | 'executing' | 'retrying' | 'waiting' | 'unknown'
  readonly label: string
  readonly seconds?: number
  readonly usual?: number
}
const finishedState = (step: JobHistoryStep): RunningStep['state'] =>
  step.tone === 'error' ? 'failed' : step.outcome === 'Retry' ? 'retry' : step.outcome === 'Canceled' ? 'canceled' : 'succeeded'
/**
 * Each step of the job while it runs: the step Agent reports as current is Executing (Between retries while retrying), a step with rows in this
 * run has finished as its last row says, and the rest are Waiting. This run's time adds a step's rows up (its retries); the current step has
 * none yet, since msdb writes a step's row only when it ends. Without this run's rows (`known` false: another run is selected or filtered in)
 * only the current step is known; the rest are Unknown, never Waiting.
 */
export function runningSteps(steps: readonly { readonly id: number; readonly name: string }[], rows: readonly JobHistoryStep[], current: number | undefined, retrying: boolean, usual?: JobUsual, known = true): RunningStep[] {
  return steps.map(step => {
    const own = rows.filter(row => row.stepId === step.id)
    const seconds = own.length && own.every(row => row.seconds !== undefined) ? own.reduce((sum, row) => sum + row.seconds!, 0) : undefined
    const usualSeconds = usual?.bySteps[step.id]
    const base = { id: step.id, name: step.name, ...usualSeconds !== undefined ? { usual: usualSeconds } : {} }
    if (step.id === current) return { ...base, state: retrying ? 'retrying' : 'executing', label: retrying ? 'Between retries' : 'Executing' }
    if (own.length) { const last = own[own.length - 1]; return { ...base, state: finishedState(last), label: last.outcome, ...seconds !== undefined ? { seconds } : {} } }
    return known ? { ...base, state: 'waiting', label: 'Waiting' } : { ...base, state: 'unknown', label: '—' }
  })
}

/** yyyymmddhhmmss (server local time) to seconds since an epoch, for elapsed times between two server stamps. */
export function stampSeconds(stamp: number): number | undefined {
  const text = String(Math.trunc(stamp)).padStart(14, '0')
  const time = Date.UTC(Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)), Number(text.slice(8, 10)), Number(text.slice(10, 12)), Number(text.slice(12, 14)))
  return Number.isFinite(time) ? time / 1000 : undefined
}
/** How long a run has run: the server's clock less its start, both server stamps; undefined where either is unknown or the clock is behind. */
export function elapsedSeconds(started: number | undefined, now: number | undefined): number | undefined {
  if (!started || !now) return undefined
  const from = stampSeconds(started), to = stampSeconds(now)
  return from === undefined || to === undefined || to < from ? undefined : to - from
}
/** This run against the usual time: the progress bar's share (capped at 1) and the words beside it. */
export function runProgress(elapsed: number | undefined, usual: number | undefined): { readonly share?: number; readonly text: string } {
  if (elapsed === undefined) return { text: usual !== undefined ? `usual ${durationText(usual)}` : 'No elapsed time: the start is not readable.' }
  const head = `${durationText(elapsed)} elapsed`
  if (usual === undefined || usual <= 0) return { text: `${head} · no usual time yet` }
  return { share: Math.min(1, elapsed / usual), text: `${head} · usual ${durationText(usual)}${elapsed > usual ? ' · longer than usual' : ''}` }
}

// --- Run history analytics (QOL-20, parity with SSISDB RunHistory) ---------------------------------------------------------

/** Normalized run/step outcome category for outcome-colored analytics bars and KPI aggregations. */
export type JobHistoryOutcomeKind = 'succeeded' | 'failed' | 'retry' | 'canceled' | 'running' | 'unknown'

export function jobRunOutcomeKind(run: Pick<JobHistoryRun, 'outcome' | 'tone'>): JobHistoryOutcomeKind {
  const label = run.outcome.trim().toLowerCase()
  if (label === 'in progress' || label === 'running' || run.tone === inProgressTone) return 'running'
  if (label === 'failed') return 'failed'
  if (label === 'succeeded') return 'succeeded'
  if (label === 'retry') return 'retry'
  if (label === 'canceled' || label === 'cancelled') return 'canceled'
  if (label.length > 0) return 'unknown'
  if (run.tone === 'error') return 'failed'
  if (run.tone === 'warning') return 'retry'
  if (run.tone === 'success') return 'succeeded'
  return 'unknown'
}

/** Runs on each side of the trend delta comparison, minimum runs per side, and warning threshold (+10% slower). */
export const jobHistoryTrendRuns = 10
export const jobHistoryTrendMinimum = 5
export const jobHistoryTrendWarning = 0.1
export const jobHistoryAxisLabels = 6

const analyticsDurationSteps = [10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400] as const
const analyticsMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** Clean round axis ceiling in seconds (mirrors SSISDB RunHistory). */
export function jobHistoryDurationCeiling(seconds: number): number {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 1
  return analyticsDurationSteps.find(step => step >= safe) ?? Math.ceil(safe / 86_400) * 86_400
}

/** Linearly interpolated percentile on a sorted ascending array, rounded to nearest integer second. */
export function jobHistoryPercentile(sorted: readonly number[], fraction: number): number | undefined {
  if (sorted.length === 0) return undefined
  const clamped = Math.max(0, Math.min(1, fraction))
  const at = (sorted.length - 1) * clamped
  const low = Math.floor(at)
  const high = Math.min(low + 1, sorted.length - 1)
  return Math.round(sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low))
}

/** Formats a share (0..1) to one decimal place without trailing `.0` (e.g. `93.3%`, `100%`). */
export const formatHistoryPercent = (fraction: number): string => `${Number((fraction * 100).toFixed(1))}%`

/** Formats a relative duration delta fraction as `+18%`, `−7%`, or `0%`. */
export const formatHistoryDelta = (fraction: number): string => {
  const percent = Math.round(fraction * 100)
  return percent > 0 ? `+${percent}%` : percent < 0 ? `−${-percent}%` : '0%'
}

/** Slices newest-first runs to the chosen analytics window (`20`, `50`, `100`, or `'all'`). */
export function sliceHistoryWindow<T>(runs: readonly T[], window: JobHistoryWindow): readonly T[] {
  return window === 'all' ? runs : runs.slice(0, window)
}

export interface JobHistoryBar {
  readonly key: HistoryRunKey
  readonly keyText: string
  readonly started: string
  readonly outcome: JobHistoryOutcomeKind
  readonly outcomeLabel: string
  readonly seconds?: number
  readonly duration: string
  /** Normalized bar height against the scale ceiling (0..1). */
  readonly height: number
  /** Relative difference vs median for succeeded/running runs when median > 0. */
  readonly delta?: number
  readonly invokedBy?: string
  readonly lastStep?: { readonly id: number; readonly name: string }
  readonly message: string
  readonly label: string
}

export interface JobHistoryAxisLabel {
  readonly index: number
  readonly text: string
}

export interface JobHistoryAnalytics {
  readonly window: JobHistoryWindow
  readonly totalRuns: number
  readonly bars: readonly JobHistoryBar[]
  readonly top: number
  readonly median?: number
  readonly band?: readonly [number, number]
  readonly p90?: number
  readonly finished: number
  readonly succeeded: number
  readonly failed: number
  readonly retried: number
  readonly canceled: number
  readonly running: number
  readonly unknown: number
  readonly rate?: number
  readonly trend?: number
  readonly baselineMedian?: number
  readonly trendRecentCount: number
  readonly trendBaselineCount: number
  readonly streak: number
  readonly lastFailed?: { readonly key: HistoryRunKey; readonly started: string }
  readonly axis: readonly JobHistoryAxisLabel[]
}

function historyAxisText(stamp: string, sameDay: boolean): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(stamp.trim())
  if (!match) return stamp.slice(0, 10)
  if (sameDay && match[4] && match[5]) return `${match[4]}:${match[5]}`
  const month = analyticsMonths[Number(match[2]) - 1] ?? match[2]
  return `${month} ${Number(match[3])}`
}

/**
 * Computes full Run History analytics (KPI tiles + interactive duration bar chart model) for a job's runs.
 * `runs` are newest-first (as `agent.history.list` emits them); `bars` are returned oldest-first for left-to-right plotting.
 * Edge cases:
 * - 0 runs: empty bars, undefined rate/median/p90/band/trend, streak 0.
 * - 1 succeeded run: median is set, p90/band/trend are undefined.
 * - `00:00:00` durations (`seconds === 0`): preserved as 0 s for median/p90/IQR; never divides by zero for trend or bar delta.
 * - In-progress and Unknown (including Agent XPs off) runs: excluded from finished counts, rate, streak, and succeeded duration statistics.
 * - Retry and Canceled runs: counted in finished (affecting success rate and breaking succeeded streak), distinct from Failed.
 */
export function computeJobHistoryAnalytics(
  runs: readonly JobHistoryRun[],
  window: JobHistoryWindow = 50,
  failedSteps: Readonly<Record<string, number>> = {}
): JobHistoryAnalytics {
  const windowed = sliceHistoryWindow(runs, window)
  let finished = 0
  let succeeded = 0
  let failed = 0
  let retried = 0
  let canceled = 0
  let running = 0
  let unknown = 0
  let lastFailed: { readonly key: HistoryRunKey; readonly started: string } | undefined
  const succeededDurations: number[] = []

  for (const run of windowed) {
    const kind = jobRunOutcomeKind(run)
    if (kind === 'running') {
      running++
      continue
    }
    if (kind === 'unknown') {
      unknown++
      continue
    }
    finished++
    if (kind === 'succeeded') {
      succeeded++
      if (run.seconds !== undefined && Number.isFinite(run.seconds) && run.seconds >= 0) {
        succeededDurations.push(run.seconds)
      }
    } else if (kind === 'failed') {
      failed++
      if (!lastFailed) lastFailed = { key: run.key, started: run.started }
    } else if (kind === 'retry') {
      retried++
    } else {
      canceled++
    }
  }

  // Consecutive succeeded runs among finished runs, newest first (in-progress and unknown runs do not affect streak).
  let streak = 0
  for (const run of windowed) {
    const kind = jobRunOutcomeKind(run)
    if (kind === 'running' || kind === 'unknown') continue
    if (kind === 'succeeded') streak++
    else break
  }

  const sorted = succeededDurations.slice().sort((a, b) => a - b)
  const median = jobHistoryPercentile(sorted, 0.5)
  const p90 = sorted.length >= 2 ? jobHistoryPercentile(sorted, 0.9) : undefined
  const band = sorted.length >= 4 ? [jobHistoryPercentile(sorted, 0.25)!, jobHistoryPercentile(sorted, 0.75)!] as const : undefined

  // Trend delta: recent up to 10 succeeded durations vs baseline up to 10 preceding succeeded durations.
  const recentSlice = succeededDurations.slice(0, jobHistoryTrendRuns).sort((a, b) => a - b)
  const baselineSlice = succeededDurations.slice(jobHistoryTrendRuns, jobHistoryTrendRuns * 2).sort((a, b) => a - b)
  const recentMedian = recentSlice.length >= jobHistoryTrendMinimum ? jobHistoryPercentile(recentSlice, 0.5) : undefined
  const baselineMedian = baselineSlice.length >= jobHistoryTrendMinimum ? jobHistoryPercentile(baselineSlice, 0.5) : undefined
  const trend = recentMedian !== undefined && baselineMedian !== undefined && baselineMedian > 0
    ? (recentMedian - baselineMedian) / baselineMedian
    : undefined

  const maxObserved = Math.max(
    1,
    ...windowed.map(run => (run.seconds !== undefined && Number.isFinite(run.seconds) ? run.seconds : 0)),
    band?.[1] ?? 0,
    median ?? 0
  )
  const top = jobHistoryDurationCeiling(maxObserved)

  const oldestFirst = windowed.slice().reverse()
  const bars: JobHistoryBar[] = oldestFirst.map(run => {
    const outcome = jobRunOutcomeKind(run)
    const seconds = run.seconds !== undefined && Number.isFinite(run.seconds) && run.seconds >= 0 ? run.seconds : undefined
    const delta = median !== undefined && median > 0 && seconds !== undefined && (outcome === 'succeeded' || outcome === 'running')
      ? (seconds - median) / median
      : undefined
    const by = invokedBy(run.message)
    const last = lastStepOf(run.message)
    const keyText = historyRunKeyText(run.key)
    const summary = runSummary(run, failedSteps[keyText])
    const label = `${run.started || 'Unknown time'}: ${summary}${seconds !== undefined ? `, ${durationText(seconds)}` : ''}${by ? `, ${by}` : ''}`
    return {
      key: run.key,
      keyText,
      started: run.started,
      outcome,
      outcomeLabel: run.outcome || summary,
      ...(seconds !== undefined ? { seconds } : {}),
      duration: run.duration,
      height: Math.min(1, Math.max(0, (seconds ?? 0) / top)),
      ...(delta !== undefined ? { delta } : {}),
      ...(by ? { invokedBy: by } : {}),
      ...(last ? { lastStep: last } : {}),
      message: run.message,
      label
    }
  })

  const starts = oldestFirst.map(run => run.started)
  const knownDays = starts.map(start => start.trim().slice(0, 10)).filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day))
  const sameDay = knownDays.length > 0 && knownDays.every(day => day === knownDays[0])
  const every = Math.max(1, Math.ceil(oldestFirst.length / jobHistoryAxisLabels))
  const axis: JobHistoryAxisLabel[] = starts.flatMap((start, index) => (index % every === 0 && start.trim() ? [{ index, text: historyAxisText(start, sameDay) }] : []))

  return {
    window,
    totalRuns: windowed.length,
    bars,
    top,
    ...(median !== undefined ? { median } : {}),
    ...(band ? { band } : {}),
    ...(p90 !== undefined ? { p90 } : {}),
    finished,
    succeeded,
    failed,
    retried,
    canceled,
    running,
    unknown,
    ...(finished > 0 ? { rate: succeeded / finished } : {}),
    ...(trend !== undefined ? { trend } : {}),
    ...(baselineMedian !== undefined ? { baselineMedian } : {}),
    trendRecentCount: recentSlice.length,
    trendBaselineCount: baselineSlice.length,
    streak,
    ...(lastFailed ? { lastFailed } : {}),
    axis
  }
}

export interface JobStepBreakdownItem {
  readonly step: JobHistoryStep
  readonly outcome: JobHistoryOutcomeKind
  /** Fraction of total step duration in this run (0..1). */
  readonly share: number
  /** Proportional width on the visual track bar (0..1), scaled to the max step/usual duration. */
  readonly barWidth: number
  readonly usualSeconds?: number
  /** Normalized position of the dashed usual marker on the track bar (0..1). */
  readonly usualAt?: number
  /** The step's whole time in this run against its usual time; on its last pass only. */
  readonly deltaSeconds?: number
  readonly slower: boolean
  /** How many times the step ran, on the last pass of one that ran more than once: `deltaSeconds` is of them all. */
  readonly passes?: number
  /** A pass before the step's last one. */
  readonly earlier?: true
  readonly ssisExecutionId?: number
}

export interface JobStepBreakdown {
  readonly items: readonly JobStepBreakdownItem[]
  readonly totalSeconds: number
  readonly trackMaxSeconds: number
  readonly slowest?: JobStepBreakdownItem
}

/** Computes per-step duration breakdown bars and usual-time comparisons for the selected job run. */
export function computeStepBreakdown(steps: readonly JobHistoryStep[], usual?: JobUsual): JobStepBreakdown {
  const stepRows = steps.filter(step => step.stepId > 0)
  const sanitized = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined

  let totalSeconds = 0
  let maxDuration = 0
  // The usual time adds a step's passes up in each run (AgentHistoryReader.UsualRows), so only a step's total compares with it.
  const stepTotals = new Map<number, number>()
  const stepLast = new Map<number, JobHistoryStep>()
  const stepCounts = new Map<number, number>()
  for (const step of stepRows) {
    const secs = sanitized(step.seconds)
    stepCounts.set(step.stepId, (stepCounts.get(step.stepId) ?? 0) + 1)
    stepLast.set(step.stepId, step)
    if (secs !== undefined) {
      totalSeconds += secs
      if (secs > maxDuration) maxDuration = secs
      stepTotals.set(step.stepId, (stepTotals.get(step.stepId) ?? 0) + secs)
    }
    const u = sanitized(usual?.bySteps[step.stepId])
    if (u !== undefined && u > maxDuration) maxDuration = u
  }
  const trackMaxSeconds = Math.max(1, maxDuration)
  const items: JobStepBreakdownItem[] = stepRows.map(step => {
    const secs = sanitized(step.seconds)
    const usualSeconds = sanitized(usual?.bySteps[step.stepId])
    const last = stepLast.get(step.stepId) === step, passes = stepCounts.get(step.stepId)!
    const compareSeconds = last ? stepTotals.get(step.stepId) : undefined
    const deltaSeconds = compareSeconds !== undefined && usualSeconds !== undefined ? compareSeconds - usualSeconds : undefined
    const slower = deltaSeconds !== undefined && usualSeconds !== undefined && usualSeconds > 0 && deltaSeconds / usualSeconds > jobHistoryTrendWarning
    const executionId = isHistoryMessageCut(step.message) ? undefined : ssisExecutionId(step.message)
    return {
      step,
      outcome: jobRunOutcomeKind(step),
      share: totalSeconds > 0 && secs !== undefined ? secs / totalSeconds : 0,
      barWidth: secs !== undefined ? Math.min(1, secs / trackMaxSeconds) : 0,
      ...(usualSeconds !== undefined ? { usualSeconds, usualAt: Math.min(1, Math.max(0, usualSeconds / trackMaxSeconds)) } : {}),
      ...(deltaSeconds !== undefined ? { deltaSeconds } : {}),
      slower,
      ...(!last ? { earlier: true as const } : passes > 1 ? { passes } : {}),
      ...(executionId !== undefined ? { ssisExecutionId: executionId } : {})
    }
  })
  let slowest: JobStepBreakdownItem | undefined
  let slowestSeconds = 0
  for (const item of items) {
    const secs = sanitized(item.step.seconds)
    if (secs === undefined || secs <= 0) continue
    if (!slowest || secs > slowestSeconds) {
      slowest = item
      slowestSeconds = secs
    }
  }
  return { items, totalSeconds, trackMaxSeconds, ...(slowest ? { slowest } : {}) }
}
