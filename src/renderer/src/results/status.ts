// The output pane's sentences: the status line, the live region at completion, and byte and row counts.
import type { MessageEntry, MultiQueryTargetPhase, QueryStatus, ResultColumn } from '../../../shared/contracts'
import { processedFact } from '../../../shared/bigquery/cost'
import { limits as wire } from '../../../shared/ipc/wire/protocol'

/** Counts in en-US grouping, as SSMS shows them. */
export const formatCount = (value: number): string => Math.max(0, Math.floor(value)).toLocaleString('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', roundingMode: 'floor' })
/** A count for a narrow place whose tooltip has it whole: from 10,000 on as "103K". */
export const compactCount = (value: number): string => value < 10_000 ? formatCount(value) : compact.format(value)
export const plural = (count: number, noun: string): string => count === 1 ? noun : noun + 's'
/** A multi-server run's rows, wherever they are said (its summary, the output toolbar, the status bar): those it returned, else those its statements changed. */
export function multiRowsText(run: { readonly rowsRead: number; readonly multi?: { readonly targets: readonly { readonly rowsAffected: number }[] } }): string {
  const affected = run.rowsRead > 0 ? 0 : (run.multi?.targets ?? []).reduce((sum, target) => sum + Math.max(0, target.rowsAffected), 0)
  return affected > 0 ? `${formatCount(affected)} ${plural(affected, 'row')} affected` : `${formatCount(run.rowsRead)} ${plural(run.rowsRead, 'row')}`
}
/** A result caption's row count. A filtered grid counts its view's rows of the base rows the view was built from, not the
 *  set's current count: a view built while the set streamed covers only the rows sealed then, "so far" while more arrive
 *  (it is built again once they are all in). A rebuild that failed, or a set lost mid-stream, keeps the count, not "so far".
 *  A windowed BigQuery result says so, and when it came from BigQuery's cache (`cached`), that its table may expire early:
 *  a cached result's table is an older one, nearer the end of its life. */
export function rowsFact(set: { readonly rowsAvailable: number; readonly state: string; readonly residence?: string }, sort?: { readonly applied: readonly unknown[]; readonly view?: { readonly rows: number; readonly baseRows: number; readonly complete: boolean } }, cached = false): string {
  const view = sort?.view && sort.applied.length > 0 ? sort.view : undefined
  // A windowed BigQuery result's rows stay in BigQuery and are read as the grid scrolls (docs/bigquery.md, Residence).
  if (!view) return `${formatCount(set.rowsAvailable)} ${plural(set.rowsAvailable, 'row')}${set.residence === 'remote' ? ` · windowed in BigQuery${cached ? ' · cached result: may expire early' : ''}` : ''}`
  return `${formatCount(view.rows)} of ${formatCount(view.baseRows)} ${plural(view.baseRows, 'row')}${!view.complete && set.state === 'open' ? ' so far' : ''}`
}
const pad = (value: number) => String(value).padStart(2, '0')

/** Elapsed time as hh:mm:ss (hours keep counting past 99). */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
}

/** Memory as the status bar shows it: "<1 MB", whole megabytes up to 9,999 MB, then gigabytes with one decimal. */
export function formatBytes(bytes: number): string {
  const mb = bytes / 1048576
  if (mb < 1) return '<1 MB'
  if (mb < 9999.5) return formatCount(Math.round(mb)) + ' MB'
  return (bytes / 1073741824).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' GB'
}

export type StatusKind = 'running' | QueryStatus | 'lost' | 'closed'
/** SSMS's sentence for each state of a run; 'completedWithErrors' is a run whose batches all ran though some raised errors,
 *  'failed' one an error stopped. The output pane's status line and the query status bar start with it. */
export const statusLeads: Readonly<Record<Exclude<StatusKind, 'lost'>, string>> = {
  running: 'Executing query…', completed: 'Query executed successfully.', completedWithErrors: 'Query completed with errors.', failed: 'Query failed.',
  cancelled: 'Query was canceled.', timedOut: 'Query timed out.', closed: 'Query executed successfully.',
  // BigQuery (docs/bigquery.md, Re-attaching to jobs): Leave it running, and a later re-attach taking the job over.
  detached: 'Query left running in BigQuery.', superseded: 'Query was re-attached elsewhere.'
}
/** Parse-only wording (`query.parse`, SET PARSEONLY ON): never claims SQL was executed. */
export const parseStatusLeads: Readonly<Record<Exclude<StatusKind, 'lost'>, string>> = {
  running: 'Parsing query…', completed: 'Query parsed successfully.', completedWithErrors: 'Parse completed with errors.', failed: 'Parse failed.',
  cancelled: 'Parse was canceled.', timedOut: 'Parse timed out.', closed: 'Query parsed successfully.',
  detached: 'Parse was canceled.', superseded: 'Parse was canceled.'
}
/** A running query's sentence once Cancel was pressed, until the server has stopped it. */
export const cancelingLead = (parseOnly = false): string => parseOnly ? 'Canceling parse…' : 'Canceling query…'
const lostSentence = (parseOnly = false): string => `The SQL backend stopped while this query was ${parseOnly ? 'parsing' : 'running'}.`

/** What the live region says when a run ends. */
export function completionSentence(status: StatusKind, sets: number, rows: number, parseOnly = false): string {
  if (parseOnly) {
    if (status === 'lost') return lostSentence(true)
    return parseStatusLeads[status === 'running' ? 'failed' : status]
  }
  if (status === 'completed' || status === 'completedWithErrors') return `${statusLeads[status]} ${formatCount(sets)} result ${plural(sets, 'set')}, ${formatCount(rows)} ${plural(rows, 'row')}.`
  if (status === 'lost') return lostSentence()
  return statusLeads[status === 'running' ? 'failed' : status]
}

/** A run's duration in the results head: seconds to the millisecond under a minute ("0.184 s"), then hh:mm:ss. */
export function formatDuration(ms: number): string {
  const value = Math.max(0, Math.floor(ms))
  return value < 60_000 ? (value / 1000).toFixed(3) + ' s' : formatElapsed(value)
}

/** "22:44:51" from the backend's completion time (yyyy-MM-ddTHH:mm:ss.fffffffzzz, its local time); '' without one. */
export function timeOfDay(completedAt: string | undefined): string {
  return completedAt ? /T(\d\d:\d\d:\d\d)/.exec(completedAt)?.[1] ?? '' : ''
}

/** When a run ended, for the results head: "at 22:44:51", so it does not read as the hh:mm:ss a running query shows there; '' without a time. */
export function endedAt(completedAt: string | undefined): string {
  const time = timeOfDay(completedAt)
  return time && `at ${time}`
}

const outcomes: Readonly<Record<Exclude<StatusKind, 'lost' | 'closed'>, string>> = {
  running: 'Executing', completed: 'Completed', completedWithErrors: 'Completed with errors', failed: 'Failed', cancelled: 'Canceled', timedOut: 'Timed out', detached: 'Left running', superseded: 'Re-attached elsewhere'
}
const parseOutcomes: Readonly<Record<Exclude<StatusKind, 'lost' | 'closed'>, string>> = {
  running: 'Parsing', completed: 'Parsed', completedWithErrors: 'Parsed with errors', failed: 'Parse failed', cancelled: 'Canceled', timedOut: 'Timed out', detached: 'Canceled', superseded: 'Canceled'
}
/** `outcomes.running` once Cancel was pressed; the Cancel button and a multi-server run's summary say the same. */
export const cancelingLabel = 'Canceling…'
/** The tooltip of a button that says so: it stays where it was, but a press does nothing more. */
export const cancelingTitle = 'Canceling: waiting for the server to stop the query'
/** A run's status as words inside a line of facts ("Run 3: completed with errors"). The status itself is a code. */
export const runStatusWords: Readonly<Record<QueryStatus | 'lost', string>> = {
  completed: 'completed', completedWithErrors: 'completed with errors', failed: 'failed', cancelled: 'canceled', timedOut: 'timed out', detached: 'left running', superseded: 're-attached elsewhere', lost: 'connection lost'
}
export type RunTone = 'running' | 'success' | 'warning' | 'error'
export type RunIcon = 'loading' | 'pass' | 'warning' | 'error' | 'debug-stop' | 'watch'
const tones: Readonly<Record<Exclude<StatusKind, 'lost' | 'closed'>, readonly [RunTone, RunIcon]>> = {
  running: ['running', 'loading'], completed: ['success', 'pass'], completedWithErrors: ['warning', 'warning'], failed: ['error', 'error'], cancelled: ['warning', 'debug-stop'], timedOut: ['error', 'watch'], detached: ['warning', 'watch'], superseded: ['warning', 'debug-stop']
}
/** The results head's one run summary: an outcome, its facts, and its tooltip: SSMS's sentence with every fact, as a narrow pane drops them. */
export interface RunSummary { readonly tone: RunTone; readonly icon: RunIcon; readonly outcome: string; readonly facts: readonly string[]; readonly sentence: string }

/** How a run ended, for a run whose results were closed: what it was before (`closedFrom`), completed when unknown. */
export const endedStatus = (status: StatusKind, closedFrom?: Exclude<StatusKind, 'running' | 'closed'>): Exclude<StatusKind, 'closed'> => status === 'closed' ? closedFrom ?? 'completed' : status

/**
 * "Completed · 204 rows · 0.184 s · at 22:44:51" (and "· 2/3 batches" for a script of several): how the run went, its rows,
 * how long it took (hh:mm:ss, ticking, while it runs) and when it ended. Results closed to free memory keep how the run
 * ended (`closedFrom`); a run the backend lost says only that, closed or not.
 */
export function runSummary(o: { status: StatusKind; closedFrom?: Exclude<StatusKind, 'running' | 'closed'>; elapsedMs: number; rows?: number; completedBatches: number; totalBatches: number; completedAt?: string; bytesProcessed?: number; prices?: boolean; parseOnly?: boolean; canceling?: boolean }): RunSummary {
  const status = endedStatus(o.status, o.closedFrom)
  if (status === 'lost') { const lost = lostSentence(o.parseOnly); return { tone: 'error', icon: 'error', outcome: lost, facts: [], sentence: lost } }
  const running = status === 'running', canceling = running && !!o.canceling, [tone, icon] = tones[status]
  const facts = o.parseOnly
    ? [running ? formatElapsed(o.elapsedMs) : formatDuration(o.elapsedMs)]
    : [...o.rows === undefined ? [] : [`${formatCount(o.rows)} ${plural(o.rows, 'row')}`], running ? formatElapsed(o.elapsedMs) : formatDuration(o.elapsedMs)]
  // A BigQuery job's bytes processed and their on-demand price, beside the row count (docs/bigquery.md, Cost).
  if (!o.parseOnly && o.bytesProcessed !== undefined) facts.splice(1, 0, processedFact(o.bytesProcessed, o.prices !== false))
  const time = running ? '' : endedAt(o.completedAt)
  if (time) facts.push(time)
  if (o.totalBatches > 1) facts.push(`${o.completedBatches}/${o.totalBatches} batches`)
  const sentence = [canceling ? cancelingLead(o.parseOnly) : (o.parseOnly ? parseStatusLeads : statusLeads)[status], ...facts.map(fact => time && fact === time ? `ended ${time}` : fact)].join(' · ')
  return { tone, icon, outcome: canceling ? cancelingLabel : o.parseOnly ? parseOutcomes[status] : outcomes[status], facts, sentence }
}

/** The backend's line in Messages for a run the user canceled (`CancelledSentence`). It is red there, as in SSMS. */
export const cancelledSentence = 'The script was canceled. Remaining batches were not executed.'
/** Every such line: the one above, then those of a multi-server run, said once for each server or once for them all
 *  (MultiQueryCoordinator.cs). */
export const cancelSentences: ReadonlySet<string> = new Set([
  cancelledSentence, 'The query was canceled.', 'The query was canceled during pre-flight.', 'The transaction commit was canceled during preparation; all targets were rolled back.',
  'The transaction commit was canceled before it was sent.'
])
const isCancel = (entry: MessageEntry): boolean => entry.kind === 'error' && cancelSentences.has(entry.text)
/** An error to count and point out: not the user's own cancel, which the run's status says. */
export const isRunError = (entry: MessageEntry): boolean => entry.kind === 'error' && !cancelSentences.has(entry.text)

/** The other ends of a run, or of a server's part of one, that leave only an error to have stopped a result. */
const endedByError: ReadonlySet<StatusKind | MultiQueryTargetPhase> = new Set(['failed', 'completedWithErrors', 'succeeded', 'committed', 'commitInDoubt'])

/** Why a result stopped before its last row, from how its run (or its server's part of one) ended. A run that also raised
 *  errors names both, since either may have stopped this result. */
export function incompleteText(status: StatusKind | MultiQueryTargetPhase, messages: readonly MessageEntry[]): string {
  const errors = messages.filter(isRunError).length
  // A Combined result goes by the whole run, which "had errors" when one of its servers was canceled.
  if (status === 'cancelled' || status === 'completedWithErrors' && messages.some(isCancel)) {
    if (errors === 0) return 'Canceled. These are the rows read before that.'
    // A BigQuery job canceled from elsewhere says so in an error of its own.
    if (errors === 1 && !messages.some(isCancel)) return 'The query was canceled. These are the rows read before that. See Messages.'
    return 'An error or the cancel stopped this result before its last row. See Messages.'
  }
  // The timeout's own line in Messages is one of the errors.
  if (status === 'timedOut') return errors <= 1 ? 'The query timed out. These are the rows read before that. See Messages.' : 'An error or the timeout stopped this result before its last row. See Messages.'
  if (status === 'rolledBack') return 'A failure on another server stopped this result. These are the rows read before that.'
  // A server's part that ran to its end can hold a result whose own statement failed.
  if (endedByError.has(status)) return 'An error stopped this result before its last row. See Messages.'
  if (status === 'detached' || status === 'superseded') return 'Varia stopped following the query. These are the rows read before that. See Messages.'
  return 'This result is incomplete because an error, cancellation, or timeout stopped it. See Messages.'
}

/**
 * The Messages strip's line: "Messages · 2 · no errors", or "· 1 error", with its spoken name ("Messages, 2 messages, no
 * errors", as the Messages view's tab names its count), the first error's message (its second line, after SSMS's "Msg …"
 * line) for a closed strip, and whether there is anything but Varia's own row counts and notes, and the user's own cancel,
 * to read (`readable`).
 */
export function messagesSummary(messages: readonly MessageEntry[]): { readonly count: number; readonly errors: number; readonly errorText: string; readonly label: string; readonly firstError?: string; readonly readable: boolean } {
  let errors = 0, firstError: string | undefined, readable = false
  for (const entry of messages) {
    if (isCancel(entry)) continue
    if (entry.kind !== 'info') readable = true
    if (entry.kind !== 'error') continue
    errors++
    if (firstError === undefined) {
      const lines = entry.text.split(/\r?\n/)
      firstError = (/^Msg \d+, Level \d+/.test(lines[0]) && lines.length > 1 ? lines.slice(1) : lines).join(' ').trim().slice(0, 500)
    }
  }
  const errorText = errors === 0 ? 'no errors' : `${formatCount(errors)} ${plural(errors, 'error')}`
  return {
    count: messages.length, errors, errorText, label: `Messages, ${formatCount(messages.length)} ${plural(messages.length, 'message')}, ${errorText}`,
    ...firstError ? { firstError } : {}, readable
  }
}

/** A result's rows as panels count them: a windowed BigQuery result stores none here, so it counts the rows its grid can read. */
export const resultRows = (snapshot: { residence?: string; rowsStored: number; rowsAvailable: number }): number =>
  snapshot.residence === 'remote' ? snapshot.rowsAvailable : snapshot.rowsStored

/** Per-cell storage caps active for a query execution (defaults match `wire.cell`). */
export interface CellCapLimits {
  readonly text: number
  readonly document: number
  readonly binary: number
}

/** Formats the truncation cap label shown in cell tooltips, Cell Preview banners and Open Value notices. */
export function truncationLimitFor(column: Pick<ResultColumn, 'wire' | 'role'> | undefined, caps?: CellCapLimits): string {
  const text = caps?.text ?? wire.cell.text
  const document = caps?.document ?? wire.cell.document
  const binary = caps?.binary ?? wire.cell.binary
  if (column?.wire === 'binary') return `${formatCount(binary)} ${plural(binary, 'byte')}`
  if (column?.role === 'plan') {
    const cap = Math.max(wire.cell.document, document)
    return `${formatCount(cap)} ${plural(cap, 'character')}`
  }
  if (column?.role === 'xml' || column?.role === 'json') return `${formatCount(document)} ${plural(document, 'character')}`
  return `${formatCount(text)} ${plural(text, 'character')}`
}
