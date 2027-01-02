// What the Integration Services document's package and run pages draw, as pure data its view and tests share: the core grids'
// tables (messages, runs, parameters), the run's details, the run history's bars and summary and the task timeline's rows. Display text only;
// Copy and Save write the tables as shown.
import { displayText } from '../../../shared/explorer/refs.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import { operationStatuses, parameterObjectTypes, succeededStatus } from '../../../shared/ssis/catalog.ts'
import { durationText, executionRunning, executionSeconds, messageColumns, messageTone, secondsBetween, statusLabel, statusTone, usualSeconds } from '../../../shared/ssis/execution.ts'
import type { SsisExecutionDataFlow, SsisExecutionMessage, SsisExecutionModel, SsisExecutionOverview, SsisExecutionParameter, SsisExecutionTask, SsisPackageRun } from '../../../shared/ssis/schema.ts'
import { ssisTime } from './properties-view'

/** A message's text as a cell shows and copies it: line breaks and tabs kept (a package's error spans lines), other control
 *  characters named, as every local table names them. */
export const messageCell = (text: string): string => text.split(/(\r\n|\r|\n|\t)/).map((part, index) => index % 2 ? part : displayText(part)).join('')

/** The last column of the runs and the messages: a failed run or an error is tinted as the live lists tint it. */
const toneColumn = { name: 'Tone', role: 'tone' as const }
const rowTone = (type: number) => { const tone = messageTone(type); return tone === 'info' ? null : tone }
/** The messages as the grid shows them, newest first (the read's order). */
export function messagesTable(messages: readonly SsisExecutionMessage[]): LocalTableData {
  return {
    columns: [...messageColumns.map(column => ({ name: column.title })), toneColumn],
    rows: messages.map(message => [...messageColumns.map(column => messageCell(column.value(message))), rowTone(message.type)])
  }
}
/** The messages' first Source width: a long task name leaves the message in view, in a preview's narrow grid too, and the pane
 *  beside the grid names the task whole. */
const sourceMost = { most: 200, least: 96, leave: 160 }
/** By name for the page's grid, by the catalogue's id for the live one. */
export const messagesMost = { source: sourceMost, Source: sourceMost }
/** Every event a run usually logs fits, whichever its first messages are. Named as `messagesMost` is. */
export const messagesWidest = { event: 'PostValidate', Event: 'PostValidate' }

const count = (value: number | undefined) => value === undefined ? null : String(value)
/** The longest of a column's fixed words, and a whole time: a list's first rows may hold neither. */
export const longestStatus = operationStatuses.reduce((most, { label }) => label.length > most.length ? label : most, '')
export const wholeTime = '2026-01-01 00:00:00 +00:00'
export const runsWidest = { Status: longestStatus, Started: wholeTime, Duration: '00:00:00' }
/** A package's runs as the package page's grid shows them, newest first. */
export function runsTable(runs: readonly SsisPackageRun[]): LocalTableData {
  return {
    columns: [{ name: 'ID', kind: 'number' }, { name: 'Status' }, { name: 'Started' }, { name: 'Duration' }, { name: 'Errors', kind: 'number' }, { name: 'Warnings', kind: 'number' }, { name: 'Caller' }, toneColumn],
    rows: runs.map(run => [String(run.id), statusLabel(run.status), ssisTime(run.started ?? run.created), durationText(secondsBetween(run.started, run.ended)), count(run.errors), count(run.warnings), run.caller === undefined ? null : displayText(run.caller), statusTone(run.status) ?? null])
  }
}

/** What a package's run history covers: "The last 50 runs of Daily.dtsx", "The only run of Daily.dtsx". */
export const packageRunsTitle = (count: number, name: string): string => count === 1 ? `The only run of ${name}` : `The last ${count.toLocaleString('en-US')} runs of ${name}`
/** What a run's own history covers: the run and those of its package before it. `newer`: the package ran again since. */
export function runHistoryTitle(before: number, newer: boolean, name?: string): string {
  const of = name === undefined ? '' : ` of ${name}`
  if (before === 0) return newer ? `This run${of}, with none before it` : `The only run${of}`
  return `This run${of} and the ${before === 1 ? 'one' : before.toLocaleString('en-US')} before it`
}

/** Task rows the run page's timeline shows before Show all (failed tasks and the chosen one always show). */
export const timelineRows = 8
/** The most task names the run's callout lists before "and N more" (a looping package can skip a hundred). */
export const calloutNames = 3

/** Names for a sentence: the first `max`, then how many more. */
export function nameList(names: readonly string[], max = calloutNames): string {
  if (names.length <= max) return names.join(', ')
  return `${names.slice(0, max).join(', ')} and ${(names.length - max).toLocaleString('en-US')} more`
}

/** Where a parameter's value came from, in SSMS's words. */
export const parameterSource = (parameter: SsisExecutionParameter): string =>
  parameter.runtimeOverride ? 'Set for this run' : parameter.valueSet ? 'Configured' : 'Default'
/** The value a parameter shows: a sensitive one's is never read, so it says so. */
export const parameterValue = (parameter: SsisExecutionParameter): string | null =>
  parameter.sensitive ? 'Sensitive (not shown)' : parameter.value === undefined ? null : displayText(parameter.value)
/** The parameters the run used, as the details' grid shows them. */
export function parametersTable(parameters: readonly SsisExecutionParameter[]): LocalTableData {
  return {
    columns: [{ name: 'Parameter' }, { name: 'Value' }, { name: 'Type' }, { name: 'Scope' }, { name: 'From' }, { name: 'Required' }],
    rows: parameters.map(parameter => [displayText(parameter.name), parameterValue(parameter), parameter.dataType, parameterObjectTypes.find(type => type.code === parameter.objectType)?.label ?? `Type ${parameter.objectType}`,
      parameterSource(parameter), parameter.required ? 'Yes' : 'No'])
  }
}

/** Data flow row-count statistics from catalog.execution_data_statistics. */
export function dataFlowsTable(dataFlows: readonly SsisExecutionDataFlow[]): LocalTableData {
  return {
    columns: [
      { name: 'Task' },
      { name: 'Data flow path' },
      { name: 'Source' },
      { name: 'Destination' },
      { name: 'Rows written', kind: 'number' },
      { name: 'Buffers', kind: 'number' }
    ],
    rows: dataFlows.map(flow => [
      displayText(flow.task),
      displayText(flow.path),
      displayText(flow.sourceComponent),
      displayText(flow.destinationComponent),
      String(flow.rowsSent),
      String(flow.buffers)
    ])
  }
}

/** The run's details: what SSMS's Overview report lists about it, beyond the facts in the header. */
export function overviewRows(overview: SsisExecutionOverview, usual?: number): readonly (readonly [string, string])[] {
  const environment = overview.environment ? `${overview.environmentFolder ? `${overview.environmentFolder}\\` : '.\\'}${overview.environment}` : ''
  const duration = durationText(executionSeconds(overview))
  return [
    ['Execution', String(overview.id)], ['Status', statusLabel(overview.status)], ['Folder', overview.folder], ['Project', overview.project], ['Package', overview.package],
    ['Environment', environment], ['Created', ssisTime(overview.created)], ['Started', ssisTime(overview.started)], ['Ended', ssisTime(overview.ended)],
    ['Duration', duration && usual !== undefined ? `${duration} (usual ${durationText(usual)})` : duration], ['Executed As', overview.executedAs], ['Caller', overview.caller],
    ['Stopped By', overview.stoppedBy ?? ''], ['32-bit Runtime', overview.use32bit ? 'Yes' : 'No'], ['Server', overview.server ?? ''], ['Machine', overview.machine ?? '']
  ]
}

/** How a run ended, as its bar's colour says (and its label, so not by colour alone): created runs read as canceled ones. */
export type RunOutcome = 'succeeded' | 'failed' | 'canceled' | 'running'
export const runOutcome = (status: number): RunOutcome =>
  status === succeededStatus || status === 9 ? 'succeeded' : status === 4 || status === 6 ? 'failed' : executionRunning(status) && status !== 1 ? 'running' : 'canceled'
/** One bar of the run history, oldest first: its height against the scale's top, and whether it is this run. */
export interface RunBar {
  readonly id: number
  readonly height: number
  readonly outcome: RunOutcome
  readonly current: boolean
  readonly status: number
  /** Start to end, or to the server's clock while it runs; undefined for a run that never started. */
  readonly seconds?: number
  readonly started?: string
  readonly errors?: number
  readonly warnings?: number
  readonly caller?: string
  /** Against the median, as a fraction (0.25 is a quarter longer); only for a succeeded or running run with a median. */
  readonly delta?: number
  readonly label: string
}
/** A label under the bars: the bar it sits under and its text. */
export interface RunAxisLabel { readonly index: number; readonly text: string }
/** The run history: the bars, the scale, the usual durations (of the succeeded runs, this run left out) and the summary. */
export interface RunHistory {
  readonly bars: readonly RunBar[]
  /** The value axis' top in seconds, a round duration above the longest run. */
  readonly top: number
  /** The median of the succeeded runs: the usual duration and the dashed line. */
  readonly median?: number
  /** The middle half of the succeeded runs (25th to 75th percentile): the band. */
  readonly band?: readonly [number, number]
  readonly p90?: number
  readonly finished: number
  readonly succeeded: number
  readonly failed: number
  /** Succeeded among the finished runs, 0 to 1. */
  readonly rate?: number
  /** The median of the newest succeeded runs against the ones before them, as a fraction; undefined with too few of either. */
  readonly trend?: number
  /** Finished runs that succeeded in a row, newest first. */
  readonly streak: number
  readonly lastFailed?: { readonly id: number; readonly started?: string }
  readonly axis: readonly RunAxisLabel[]
}
/** catalog.executions.status of a run created and not started. */
const createdStatus = 1
/** The runs on each side of the trend's comparison, and the fewest of each it is drawn from. */
export const trendRuns = 10
export const trendMinimum = 5
/** The value axis' round tops, in seconds; past a day, whole days. */
const durationSteps = [10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400]
export const durationCeiling = (seconds: number): number => durationSteps.find(step => step >= seconds) ?? Math.ceil(seconds / 86_400) * 86_400
/** A percentile of sorted values, interpolated between the two nearest. */
export function percentile(sorted: readonly number[], fraction: number): number | undefined {
  if (sorted.length === 0) return undefined
  const at = (sorted.length - 1) * fraction, low = Math.floor(at), high = Math.min(low + 1, sorted.length - 1)
  return Math.round(sorted[low] + (sorted[high] - sorted[low]) * (at - low))
}
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** A start's day ("Nov 29") or, when every run started the same day, its time ("02:01"), in the catalog's own offset. */
const axisText = (iso: string, sameDay: boolean): string => sameDay ? iso.slice(11, 16) : `${months[Number(iso.slice(5, 7)) - 1] ?? iso.slice(5, 7)} ${Number(iso.slice(8, 10))}`
/** Labels under the bars: at most this many, evenly spaced. */
export const runAxisLabels = 6

/**
 * The run history the package page and the run page draw: the package's runs (newest first, as read) as bars oldest first,
 * the usual durations of the succeeded ones (`current`, this run, left out, so it is measured against the others), and the
 * summary tiles' numbers. `now` is the server's clock, for a run still running.
 */
export function runHistory(runs: readonly SsisPackageRun[], current?: number, now?: string): RunHistory {
  const seconds = (run: SsisPackageRun) => secondsBetween(run.started, run.ended ?? (executionRunning(run.status) ? now : undefined))
  const usual = runs.filter(run => run.id !== current && runOutcome(run.status) === 'succeeded').map(seconds).filter((value): value is number => value !== undefined)
  const sorted = usual.slice().sort((a, b) => a - b)
  const median = usualSeconds(runs, current)
  const band = sorted.length >= 4 ? [percentile(sorted, 0.25)!, percentile(sorted, 0.75)!] as const : undefined
  const top = durationCeiling(Math.max(1, ...runs.map(run => seconds(run) ?? 0), band?.[1] ?? 0, median ?? 0))
  const oldestFirst = runs.slice().reverse()
  const bars = oldestFirst.map((run): RunBar => {
    const length = seconds(run), outcome = runOutcome(run.status)
    const delta = median && length !== undefined && (outcome === 'succeeded' || outcome === 'running') ? length / median - 1 : undefined
    return {
      id: run.id, height: (length ?? 0) / top, outcome, current: run.id === current, status: run.status,
      ...length !== undefined ? { seconds: length } : {}, ...run.started ? { started: run.started } : {}, ...run.errors !== undefined ? { errors: run.errors } : {},
      ...run.warnings !== undefined ? { warnings: run.warnings } : {}, ...run.caller !== undefined ? { caller: run.caller } : {}, ...delta !== undefined ? { delta } : {},
      label: `Execution ${run.id}${run.id === current ? ' (this run)' : ''}: ${statusLabel(run.status)}${length === undefined ? '' : `, ${durationText(length)}`}${run.started ? `, started ${ssisTime(run.started)}` : ''}`
    }
  })
  // A created run that never started (status 1, often abandoned) is not finished: it neither lowers the rate nor ends the streak.
  const finished = runs.filter(run => runOutcome(run.status) !== 'running' && run.status !== createdStatus)
  const succeeded = finished.filter(run => runOutcome(run.status) === 'succeeded').length
  const failed = finished.filter(run => runOutcome(run.status) === 'failed').length
  const succeededTimes = runs.filter(run => runOutcome(run.status) === 'succeeded').map(seconds).filter((value): value is number => value !== undefined)
  const newer = succeededTimes.slice(0, trendRuns).sort((a, b) => a - b), older = succeededTimes.slice(trendRuns, trendRuns * 2).sort((a, b) => a - b)
  const trend = newer.length >= trendMinimum && older.length >= trendMinimum && percentile(older, 0.5)! > 0 ? percentile(newer, 0.5)! / percentile(older, 0.5)! - 1 : undefined
  const streak = finished.findIndex(run => runOutcome(run.status) !== 'succeeded')
  const lastFailed = finished.find(run => runOutcome(run.status) === 'failed')
  const starts = oldestFirst.map(run => run.started ?? run.created)
  const known = starts.filter((start): start is string => !!start)
  const sameDay = known.length > 0 && known.every(start => start.slice(0, 10) === known[0].slice(0, 10))
  const every = Math.max(1, Math.ceil(oldestFirst.length / runAxisLabels))
  const axis = starts.flatMap((start, index) => index % every === 0 && start ? [{ index, text: axisText(start, sameDay) }] : [])
  return {
    bars, top, ...median !== undefined ? { median } : {}, ...band ? { band } : {}, ...sorted.length >= 2 ? { p90: percentile(sorted, 0.9)! } : {},
    finished: finished.length, succeeded, failed, ...finished.length ? { rate: succeeded / finished.length } : {}, ...trend !== undefined ? { trend } : {},
    streak: streak < 0 ? finished.length : streak, ...lastFailed ? { lastFailed: { id: lastFailed.id, ...(lastFailed.started ?? lastFailed.created) ? { started: lastFailed.started ?? lastFailed.created } : {} } } : {}, axis
  }
}
/** "+18%", "−7%" or "0%": a fraction against the median. */
export const deltaText = (fraction: number): string => { const percent = Math.round(fraction * 100); return percent > 0 ? `+${percent}%` : percent < 0 ? `−${-percent}%` : '0%' }
/** "93.3%": a share to one decimal place, without a trailing ".0". */
export const shareText = (fraction: number): string => `${Number((fraction * 100).toFixed(1))}%`

/** One row of the task timeline: where its bar starts and how wide it is (fractions of the run), where the usual end falls,
 *  and its duration against its usual one. A task the run never reached has no bar. */
export interface TimelineRow {
  readonly path: string
  readonly name: string
  /** Containers' depth under the package (the package itself is 0). */
  readonly depth: number
  readonly left?: number
  readonly width?: number
  readonly usualEnd?: number
  readonly duration: string
  /** "+40 s", "−12 s", "failed", "64 %", "running", or nothing. */
  readonly delta: string
  readonly slower: boolean
  readonly failed: boolean
  readonly running: boolean
  readonly percentComplete?: number
  readonly runs: number
  readonly executableGuid?: string
}
const instant = (iso?: string) => { const ms = iso ? Date.parse(iso) : NaN; return Number.isFinite(ms) ? ms : undefined }
/** Show elapsed tenths under one minute. Preserve milliseconds for tasks shorter than a tenth. */
function taskDuration(ms: number | undefined): string {
  if (ms === undefined) return ''
  const whole = durationText(Math.floor(ms / 1000))
  if (ms > 0 && ms < 100) return `${whole}.${String(Math.floor(ms)).padStart(3, '0')}`
  const tenth = Math.floor(ms / 100) % 10
  return ms < 60_000 && tenth ? `${whole}.${tenth}` : whole
}

/** The task timeline over the run: from its start to the last end among its tasks, its own end (or server now while running) and the usual ends. */
export function timeline(model: Pick<SsisExecutionModel, 'overview' | 'tasks'>): readonly TimelineRow[] {
  const starts = model.tasks.map(task => instant(task.started)).filter((value): value is number => value !== undefined)
  const origin = instant(model.overview.started) ?? (starts.length ? Math.min(...starts) : undefined)
  const serverNow = instant(model.overview.now)
  const runOpen = executionRunning(model.overview.status)
  const ends = model.tasks.flatMap(task => {
    const start = instant(task.started)
    return [instant(task.ended), task.running ? serverNow : undefined, start !== undefined && task.usualMs !== undefined ? start + task.usualMs : undefined]
  }).filter((value): value is number => value !== undefined)
  const finish = Math.max(origin ?? 0, instant(model.overview.ended) ?? (runOpen ? (serverNow ?? 0) : 0), ...ends)
  const span = origin === undefined ? 0 : Math.max(1, finish - origin)
  const at = (ms: number) => Math.min(1, Math.max(0, (ms - origin!) / span))
  return model.tasks.map((task: SsisExecutionTask) => {
    const start = instant(task.started), end = instant(task.ended)
    const running = !!task.running && runOpen
    const depth = Math.max(0, task.path.split('\\').filter(Boolean).length - 1)
    const placed = origin !== undefined && start !== undefined
    const effectiveEnd = running ? (serverNow ?? start) : (end ?? (start !== undefined ? start + (task.durationMs ?? 0) : undefined))
    const liveMs = running && start !== undefined && serverNow !== undefined ? Math.max(0, serverNow - start) : task.durationMs
    // PreExecute and PostExecute can be the only timings. Their span can include gaps between iterations,
    // so compare against the usual sum only when the catalog supplied execution statistics.
    const elapsed = liveMs ?? (start !== undefined && end !== undefined && end >= start ? end - start : undefined)
    const delta = !running && task.durationMs !== undefined && task.usualMs !== undefined ? Math.round((task.durationMs - task.usualMs) / 1000) : undefined
    return {
      path: task.path, name: task.name, depth, runs: task.runs, failed: task.failed, running,
      ...task.executableGuid ? { executableGuid: task.executableGuid } : {},
      ...task.percentComplete !== undefined ? { percentComplete: task.percentComplete } : {},
      ...placed ? { left: at(start), width: Math.max(0, at(effectiveEnd ?? start) - at(start)) } : {},
      ...placed && task.usualMs !== undefined ? { usualEnd: at(start + task.usualMs) } : {},
      duration: taskDuration(elapsed),
      delta: task.failed ? 'failed' : running ? (task.percentComplete !== undefined ? `${task.percentComplete} %` : 'running') : delta === undefined || delta === 0 ? '' : `${delta > 0 ? '+' : '−'}${Math.abs(delta)} s`,
      slower: delta !== undefined && delta > 0
    }
  })
}
