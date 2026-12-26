// BigQuery's Job History (docs/bigquery.md, Job History): the `bigquery.jobs` live source's args, bigquery.jobs.get and
// bigquery.jobs.cancel with their bounds (zod here, C# in BigQueryJobHistory.Check), and the pure rules the document follows:
// the qualified job id, the console link, and what each row action may do. The backend lists and
// derives the jobs (BigQuery/BigQueryService.History.cs); this decides only what the renderer sends and shows. No React here.
import { z } from 'zod'
import { jobIdSchema, jobLimits, jobLocationSchema, jobProjectSchema } from './jobs'
import {
  jobHistoryDefaultHours, jobHistoryLimits, jobHistoryRanges, jobHistoryStates, jobHistoryTypes, type JobHistoryHours, type JobHistoryState, type JobHistoryType
} from './history-catalog'

export * from './history-catalog'

const pad = (value: number) => String(value).padStart(2, '0')
/** A job's time as the grid's Created column writes it, in local time: "2026-12-23 00:02:24". */
export function jobTimeText(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** A job a view names: its id and, when known, its location (jobs.get outside the US and EU multi-regions needs it). */
export const historyJobRefSchema = z.object({ jobId: jobIdSchema, location: jobLocationSchema.optional() }).strict()
export type HistoryJobRef = z.infer<typeof historyJobRefSchema>
const statementSchema = z.string().min(1).max(jobHistoryLimits.statementChars).regex(/^[A-Z_]+$/)
const epochMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const unique = <T>(key: (item: T) => string) => (items: readonly T[]) => new Set(items.map(key)).size === items.length
const retentionMs = jobHistoryLimits.retentionDays * 24 * 60 * 60 * 1000
const rangeMs = jobHistoryLimits.rangeDays * 24 * 60 * 60 * 1000

/**
 * `bigquery.jobs`'s args, the document's scope and filters. `scope` mine lists the principal's jobs; all lists the project's
 * (`allUsers`). The time range is `hours` back from now or a custom `from`/`to` (epoch ms, at most 14 days apart; the backend
 * also keeps `from` within BigQuery's 180-day retention). `states`, `types` and `statements` keep only those (absent: all), applied to
 * the jobs the backend holds, so changing them never lists again;
 * `varia` keeps jobs Varia started; `jobs` pins the view to named jobs (a Messages link, records without a tab), read whatever
 * their age; `expand` lists the scripts whose children the grid shows under them; `prices` writes the Cost column (Show cost
 * as Bytes only leaves it empty). Each args replaces the last whole; a change of scope or range lists again (a wider live range lists only the part it adds).
 */
export const jobHistoryArgsSchema = z.object({
  scope: z.enum(['mine', 'all']),
  hours: z.literal(jobHistoryRanges.map(range => range.hours)).optional(),
  from: epochMs.optional(), to: epochMs.optional(),
  states: z.array(z.enum(jobHistoryStates)).min(1).max(jobHistoryStates.length).refine(unique<string>(state => state), 'A state is named once.').optional(),
  types: z.array(z.enum(jobHistoryTypes)).min(1).max(jobHistoryTypes.length).refine(unique<string>(type => type), 'A type is named once.').optional(),
  statements: z.array(statementSchema).min(1).max(jobHistoryLimits.statements).refine(unique<string>(statement => statement), 'A statement type is named once.').optional(),
  varia: z.literal(true).optional(),
  jobs: z.array(historyJobRefSchema).min(1).max(jobHistoryLimits.pinned).refine(unique<HistoryJobRef>(job => job.jobId), 'A job is named once.').optional(),
  expand: z.array(historyJobRefSchema).min(1).max(jobHistoryLimits.expanded).refine(unique<HistoryJobRef>(job => job.jobId), 'A script is expanded once.').optional(),
  prices: z.boolean().optional()
}).strict()
  .refine(args => !(args.hours !== undefined && (args.from !== undefined || args.to !== undefined)), 'A range is hours or from and to, not both.')
  .refine(args => (args.from === undefined) === (args.to === undefined), 'A custom range names from and to.')
  .refine(args => args.from === undefined || args.to === undefined || args.from < args.to && args.to - args.from <= rangeMs, 'A custom range is at most 14 days.')
export type JobHistoryArgs = z.infer<typeof jobHistoryArgsSchema>

/** bigquery.jobs.get and bigquery.jobs.cancel: one job of the connection's billing project. */
export const jobHistoryJobParamsSchema = z.object({ connectionId: z.uuid(), jobId: jobIdSchema, location: jobLocationSchema.optional() }).strict()
export type JobHistoryJobParams = z.infer<typeof jobHistoryJobParamsSchema>
/** bigquery.jobs.get's parameters: `allUsers` lists another user's script's children with allUsers. */
export const jobHistoryGetParamsSchema = jobHistoryJobParamsSchema.extend({ allUsers: z.boolean().optional() }).strict()
export type JobHistoryGetParams = z.infer<typeof jobHistoryGetParamsSchema>

const line = (max: number) => z.string().max(max)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
/** The details pane's full SQL: the Search Objects pane's shownChars, BigQuery's own 1 MB query limit. */
export const jobHistoryDetailsChars = 1_000_000
/** A job's error: BigQuery's reason, its message and where it points (a [line:column] in the message, or a location field). */
export const jobHistoryErrorSchema = z.object({ reason: line(64).optional(), message: line(16_384), location: line(1024).optional() }).strict()
const stateSchema = z.enum(jobHistoryStates)
const typeSchema = z.enum([...jobHistoryTypes, 'other'])
/** A script's child as the details pane lists it, in statement order. */
export const jobHistoryChildSchema = z.object({
  jobId: jobIdSchema, location: jobLocationSchema.optional(), state: stateSchema, statement: statementSchema.optional(), created: epochMs.optional(),
  durationMs: count.optional(), processed: count.optional(), billed: count.optional(), slotMs: count.optional(), cacheHit: z.boolean().optional(),
  sql: line(jobHistoryLimits.previewChars).optional(), error: line(jobHistoryLimits.errorChars).optional(), hidden: z.boolean()
}).strict()
export type JobHistoryChild = z.infer<typeof jobHistoryChildSchema>
/**
 * bigquery.jobs.get's answer: the job as jobs.get reads it, and a script's children (jobs.list?parentJobId, at most
 * jobHistoryLimits.children; `childrenMore` says more exist). `hidden`: BigQuery left out the job's configuration, as it does
 * for another user's job without bigquery.jobs.listAll; the pane then shows only what came back.
 */
export const jobHistoryDetailsSchema = z.object({
  job: z.object({
    referenceVerified: z.literal(true).optional(),
    jobId: jobIdSchema, project: jobProjectSchema, location: jobLocationSchema.optional(), state: stateSchema, type: typeSchema, statement: statementSchema.optional(),
    user: line(320).optional(), created: epochMs.optional(), started: epochMs.optional(), ended: epochMs.optional(),
    sql: line(jobHistoryDetailsChars).optional(), sqlTruncated: z.boolean().optional(),
    dataset: line(2048).optional(), destination: line(2048).optional(), maximumBytesBilled: count.optional(), session: z.boolean().optional(),
    labels: z.array(z.object({ key: line(63), value: line(63) }).strict()).max(64),
    processed: count.optional(), billed: count.optional(), slotMs: count.optional(), cacheHit: z.boolean().optional(), rowsAffected: count.optional(),
    error: jobHistoryErrorSchema.optional(), parentJobId: jobIdSchema.optional(), childCount: count.optional(), varia: z.boolean(), hidden: z.boolean()
  }).strict(),
  children: z.array(jobHistoryChildSchema).max(jobHistoryLimits.children),
  childrenMore: z.boolean().optional(),
  /** The children could not be read (a refusal or a failure); the job itself was. */
  childrenError: line(2000).optional()
}).strict()
export type JobHistoryDetails = z.infer<typeof jobHistoryDetailsSchema>
/** bigquery.jobs.cancel's answer: BigQuery accepted the request (it answers at once; the job ends shortly) and the state it
 *  reported then. */
export const jobHistoryCancelResultSchema = z.object({ cancelled: z.boolean(), state: stateSchema.optional() }).strict()
export type JobHistoryCancelResult = z.infer<typeof jobHistoryCancelResultSchema>

/** The fully qualified job id BigQuery's tools and Varia's Messages use: `project:LOCATION.job_id` (SqlService.JobName). */
export function qualifiedJobId(project: string, jobId: string, location?: string): string { return `${project}:${location ? location + '.' : ''}${jobId}` }

/**
 * The job's address in the BigQuery console, which Varia copies as text and never opens. Google does not document the
 * console's URL format: this is the form the console itself links jobs with (tests pin it), so Copy Job ID is always
 * offered beside it.
 */
export function consoleJobLink(project: string, jobId: string, location?: string): string {
  const query = new URLSearchParams({ project, j: `bq:${location ?? 'US'}:${jobId}`, page: 'queryresults' })
  return `https://console.cloud.google.com/bigquery?${query.toString()}`
}

/**
 * A BigQuery table's (or anonymous temporary result table's) address in the BigQuery console, copied as text.
 * `billingProject` is the console's active project parameter (`project`); `project`/`dataset`/`table` identify the table.
 */
export function consoleTableLink(billingProject: string, project: string, dataset: string, table: string): string {
  const query = new URLSearchParams({ project: billingProject, p: project, d: dataset, t: table, page: 'table' })
  return `https://console.cloud.google.com/bigquery?${query.toString()}`
}

/** The document's filters as it holds them, and the args they send. */
export interface JobHistoryFilters {
  readonly scope: 'mine' | 'all'
  readonly hours?: JobHistoryHours
  readonly custom?: { readonly from: number; readonly to: number }
  readonly states: readonly JobHistoryState[]
  readonly types: readonly JobHistoryType[]
  readonly statements: readonly string[]
  readonly varia: boolean
  readonly jobs?: readonly HistoryJobRef[]
}
export const defaultJobHistoryFilters: JobHistoryFilters = { scope: 'mine', hours: jobHistoryDefaultHours, states: [], types: [], statements: [], varia: false }

/** The args a document's filters, expanded scripts and price setting send: only what applies, each within the schema's bounds. */
export function jobHistoryArgs(filters: JobHistoryFilters, expanded: readonly HistoryJobRef[], prices: boolean): JobHistoryArgs {
  const range = filters.custom ? { from: filters.custom.from, to: filters.custom.to } : { hours: filters.hours ?? jobHistoryDefaultHours }
  return {
    scope: filters.scope, ...range,
    ...filters.states.length && filters.states.length < jobHistoryStates.length ? { states: [...new Set(filters.states)] } : {},
    ...filters.types.length && filters.types.length < jobHistoryTypes.length ? { types: [...new Set(filters.types)] } : {},
    ...filters.statements.length ? { statements: [...new Set(filters.statements)].slice(0, jobHistoryLimits.statements) } : {},
    ...filters.varia ? { varia: true as const } : {},
    ...filters.jobs?.length ? { jobs: dedupe(filters.jobs).slice(0, jobHistoryLimits.pinned) } : {},
    ...expanded.length ? { expand: dedupe(expanded).slice(-jobHistoryLimits.expanded) } : {},
    prices
  }
}
const dedupe = (jobs: readonly HistoryJobRef[]): HistoryJobRef[] => [...new Map(jobs.map(job => [job.jobId, job])).values()]

/** The statement filter's text ("select, merge") as statement types: upper-cased, those BigQuery could name, each once, at
 *  most jobHistoryLimits.statements. */
export function parseStatements(text: string): string[] {
  const kept = new Set<string>()
  for (const word of text.slice(0, 2048).split(/[\s,;]+/)) {
    const statement = word.toUpperCase()
    if (statementSchema.safeParse(statement).success) kept.add(statement)
    if (kept.size === jobHistoryLimits.statements) break
  }
  return [...kept]
}

/** A custom range as the schema takes it: from before to, at most 14 days long and starting no earlier than BigQuery's
 *  retention; undefined when it cannot be one (the field keeps the range that applies). */
export function customRange(from: number, to: number, now: number): { from: number; to: number } | undefined {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined
  const start = Math.max(Math.round(from), now - retentionMs, 0), end = Math.min(Math.round(to), Number.MAX_SAFE_INTEGER)
  return start < end && end - start <= rangeMs ? { from: start, to: end } : undefined
}

/** A custom range with a new start (`edge` from) or end (to): the other edge moves too when the range would pass 14 days, so a
 *  start chosen months back keeps a 14-day window rather than being refused. Undefined when no range fits. */
export function moveCustomRange(range: { readonly from: number; readonly to: number }, edge: 'from' | 'to', at: number, now: number): { from: number; to: number } | undefined {
  if (!Number.isFinite(at)) return undefined
  // A start before the retention starts at its edge; an edge moved past the other keeps the range's length.
  const span = Math.min(rangeMs, Math.max(1, range.to - range.from))
  if (edge === 'from') {
    const start = Math.max(at, now - retentionMs)
    return customRange(start, range.to > start ? Math.min(range.to, start + rangeMs) : start + span, now)
  }
  return customRange(range.from < at ? Math.max(range.from, at - rangeMs) : at - span, at, now)
}

/** What the probe's status says (the counts and how far the range has loaded), as the document holds it. */
export interface JobHistoryStatus {
  readonly held: number
  readonly more: boolean
  readonly loading: boolean
  readonly unreachable: string
  readonly open: number
  /** How much of the range is loaded, 0 to 100. */
  readonly progress: number
  /** The creation time (epoch ms) back to which every job of the range is loaded; 0 before any is. */
  readonly reached: number
}

/** The status line's parts: how many jobs, how many are open, that the range holds more than the view keeps, how far a range
 *  still loading has come (back to when, and its share), and the locations BigQuery could not read. */
export function jobHistoryStatusParts(status: JobHistoryStatus, time: (ms: number) => string): string[] {
  const parts = [`${status.held.toLocaleString('en-US')} ${status.held === 1 ? 'job' : 'jobs'}`]
  if (status.open) parts.push(`${status.open} running or pending`)
  if (status.more) parts.push(`the range holds more than ${jobHistoryLimits.jobs.toLocaleString('en-US')} jobs: choose a shorter one`)
  if (status.loading) parts.push(status.progress < 100 && status.reached > 0 ? `loading, back to ${time(status.reached)} (${status.progress}% of the range)` : 'still loading')
  if (status.unreachable) parts.push(`not read from ${status.unreachable}`)
  return parts
}

/** How many filters Clear Filters resets: the range (from its default), states, types, statements, Varia only, pinned jobs, and search text. */
export const jobHistoryActiveFilters = (filters: JobHistoryFilters, text = ''): number =>
  (filters.custom || (filters.hours ?? jobHistoryDefaultHours) !== jobHistoryDefaultHours ? 1 : 0) + (filters.states.length ? 1 : 0) + (filters.types.length ? 1 : 0)
  + (filters.statements.length ? 1 : 0) + (filters.varia ? 1 : 0) + (filters.jobs?.length ? 1 : 0) + (text.trim() ? 1 : 0)

/** A grid row as the document's actions read it (the probe's identity columns). */
export interface JobHistoryRow {
  readonly jobId: string
  readonly location?: string
  readonly state: JobHistoryState
  readonly type: JobHistoryType | 'other'
  readonly statement?: string
  readonly user?: string
  readonly created?: string
  readonly parentJobId?: string
  readonly mine: boolean
  readonly hidden: boolean
  readonly children: number
}
export type JobHistoryAction = 'openResults' | 'reattach' | 'viewPlan' | 'openSql' | 'rerun' | 'cancel' | 'copyId' | 'copyLink' | 'details'
/** Whether an action applies to a row, and if not, why (the menu's tooltip). Open Results and Re-attach read the job's
 *  anonymous result table, which only its creator may; Cancel needs a running or pending job and, for another user's, the
 *  permission the connection has not been refused; Open SQL and Re-run need the SQL BigQuery may hide. */
export function jobHistoryActionState(action: JobHistoryAction, row: JobHistoryRow, refused: { readonly cancel?: string; readonly get?: string }): { enabled: boolean; reason?: string } {
  const open = row.state === 'running' || row.state === 'pending'
  const others = 'Only the job\'s creator can read its result table.'
  switch (action) {
    case 'openResults':
      if (!row.mine) return { enabled: false, reason: others }
      if (row.type !== 'query') return { enabled: false, reason: 'Only a query job has results to open.' }
      if (open) return { enabled: false, reason: 'The job is still running: Re-attach to follow it.' }
      if (row.state !== 'done') return { enabled: false, reason: 'The job did not finish, so it has no results.' }
      return { enabled: true }
    case 'reattach':
      if (!row.mine) return { enabled: false, reason: others }
      if (row.type !== 'query') return { enabled: false, reason: 'Only a query job can be re-attached.' }
      if (!open) return { enabled: false, reason: 'The job has finished: Open Results instead.' }
      if (row.parentJobId) return { enabled: false, reason: 'Re-attach to the script, not one of its statements.' }
      return { enabled: true }
    case 'viewPlan':
      if (row.type !== 'query') return { enabled: false, reason: 'Only a query job has an execution plan.' }
      if (open) return { enabled: false, reason: 'Wait for the query job to finish before viewing its execution plan.' }
      if (row.state !== 'done') return { enabled: false, reason: 'Only completed query jobs have an execution plan.' }
      if (row.hidden) return { enabled: false, reason: 'BigQuery hides this job\'s details.' }
      if (!row.mine && refused.get) return { enabled: false, reason: refused.get }
      return { enabled: true }
    case 'openSql':
    case 'rerun':
      if (row.type !== 'query') return { enabled: false, reason: 'Only a query job has SQL.' }
      if (row.hidden) return { enabled: false, reason: 'BigQuery hides this job\'s details.' }
      if (!row.mine && refused.get) return { enabled: false, reason: refused.get }
      if (row.parentJobId && action === 'rerun') return { enabled: false, reason: 'Re-run the script, not one of its statements.' }
      return { enabled: true }
    case 'cancel':
      if (!open) return { enabled: false, reason: 'Only a running or pending job can be canceled.' }
      if (!row.mine && refused.cancel) return { enabled: false, reason: refused.cancel }
      return { enabled: true }
    default:
      return { enabled: true }
  }
}

/** Who started a job, and when, after its id in a question: " started by ana@example.com 12 minutes ago", or ", started 12 minutes ago" for one's own. */
function startedText(row: Pick<JobHistoryRow, 'user' | 'mine'>, startedAgo?: string): string {
  if (row.mine) return startedAgo ? `, started ${startedAgo}` : ''
  return ` started by ${row.user ?? 'another user'}${startedAgo ? ` ${startedAgo}` : ''}`
}

/** "Cancel job varia_1f2e… started by ana@example.com 12 minutes ago?": the cancel prompt's question. */
export function cancelQuestion(row: Pick<JobHistoryRow, 'jobId' | 'user' | 'mine'>, startedAgo?: string): string {
  const id = row.jobId.length > 40 ? row.jobId.slice(0, 39) + '…' : row.jobId
  return `Cancel job ${id}${startedText(row, startedAgo)}?`
}

/** Statement types that change table data: Re-run asks before running one again. A script may hold any of them. */
const changesData: ReadonlySet<string> = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE_TABLE'])
/** Whether Re-run asks first: anything but a SELECT may change data or tables (DML, DDL such as DROP TABLE or CREATE OR
 *  REPLACE TABLE, a script, or a statement BigQuery did not name), and another user's job runs again as the current user. */
export function rerunAsks(row: Pick<JobHistoryRow, 'mine' | 'statement'>): boolean { return !row.mine || row.statement !== 'SELECT' }
/** "Re-run job varia_1f2e… started by ana@example.com 2 hours ago? Its MERGE changes table data again.": Re-run's question. */
export function rerunQuestion(row: Pick<JobHistoryRow, 'jobId' | 'user' | 'mine' | 'statement'>, startedAgo?: string): string {
  const id = row.jobId.length > 40 ? row.jobId.slice(0, 39) + '…' : row.jobId
  const statement = row.statement ?? ''
  const data = statement === 'SELECT' ? '' : changesData.has(statement) ? ` Its ${statement} changes table data again.`
    : statement === 'SCRIPT' ? ' It is a script, which may change table data.' : statement ? ` Its ${statement} may change tables or data again.`
      : ' BigQuery did not say what kind of statement it is.'
  const as = row.mine ? '' : ' It runs as you.'
  return `Re-run job ${id}${startedText(row, startedAgo)}?${data}${as}`
}

/** "12 minutes ago": how long ago a job was created, for the cancel prompt. */
export function agoText(createdMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.round((nowMs - createdMs) / 1000))
  if (seconds < 60) return seconds <= 1 ? 'just now' : `${seconds} seconds ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return hours === 1 ? '1 hour ago' : `${hours} hours ago`
  return `${Math.round(hours / 24)} days ago`
}

/** Main's and the backend's bounds on the job reference (jobLimits), repeated here for the docs. */
export const jobHistoryReferenceLimits = { jobId: jobLimits.jobId, location: jobLimits.location } as const
