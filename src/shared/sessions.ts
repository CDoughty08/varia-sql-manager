import { z } from 'zod'
import { formatBytes, formatDollars } from './bigquery/cost'
import { jobIdSchema } from './bigquery/jobs'

/**
 * What ends query sessions, and so asks first about their open transactions and running queries: closing a query (or
 * several), moving it to another server, disconnecting it (Disconnect, or Change Connection to Disconnected), disconnecting
 * a server or every query, closing the window or quitting, and switching a BigQuery query to a dataset in another location,
 * whose session lives in one location, or switching a BigQuery query to Fresh each run, which runs outside any session.
 */
export const sessionActions = ['close', 'closeAll', 'changeConnection', 'disconnectQuery', 'disconnect', 'disconnectAll', 'exit', 'switchLocation', 'freshMode'] as const
export type SessionAction = typeof sessionActions[number]
/** A query whose session ends: its open-transaction count (@@TRANCOUNT, read from its idle session just before the
 *  prompt), whether that read could not tell (`unchecked`: SET SHOWPLAN_*, NOEXEC, PARSEONLY or FMTONLY ON, or a session
 *  that did not answer), and whether a query is still executing in it. Only queries with one of these are sent.
 *  A Read-Only tab with a possible open transaction can only roll back or cancel. */
export interface SessionTab { readonly name: string; readonly transactions: number; readonly running: boolean; readonly unchecked?: true; readonly readOnlyLock?: true; readonly provider?: SessionProvider; readonly job?: SessionJob }
/** A BigQuery query holding a job (docs/bigquery.md, The prompt): how long it has run, its estimate, whether it is detached
 *  (left running, or not yet re-attached) rather than followed, and its job ids, which a quit lists since no tab keeps them. */
export interface SessionJob { readonly elapsedMs: number; readonly estimateBytes?: number; /** `detached`: left running (or held in its session after a failed run); `unattached`: a restored job not re-attached yet. */ readonly detached?: true; readonly unattached?: true; readonly jobIds?: readonly string[]; /** Running job ids beyond the `jobIds` sent. */ readonly moreJobIds?: number }
/** queryExecution.bigQuery.closeRunningJob: what a BigQuery-only job prompt answers without asking ("Remember my choice"). */
export type CloseRunningJob = 'ask' | 'cancel' | 'leave'
/** The engine a query's session is on, which picks the "not checked" note's causes. */
export type SessionProvider = 'sqlserver' | 'bigquery'
/** A BigQuery query switching to `dataset` in location `to`, while its session is in `from`. */
export interface SessionLocationSwitch { readonly dataset: string; readonly from: string; readonly to: string }
/** `location` asks the location question of a `switchLocation` (one query, before any transaction is asked about). */
export interface SessionPromptRequest { readonly action: SessionAction; readonly tabs: readonly SessionTab[]; readonly location?: SessionLocationSwitch }
/** `commit` and `rollback` end the listed transactions that way; `proceed` cancels the executing queries and BigQuery jobs
 *  (the prompt had no transactions to ask about); `leave` cancels the executing SQL Server queries and leaves the BigQuery
 *  jobs running (Leave it running, or a mixed box's "Leave BigQuery jobs running"); `cancel` keeps everything as it is. */
export type SessionAnswer = 'commit' | 'rollback' | 'proceed' | 'leave' | 'cancel'
/** How a session ends when its query closes: its transaction committed or rolled back first. */
export type SessionEnd = 'commit' | 'rollback'
/** How each query's session ends once the user answered: a transaction committed or rolled back, or a BigQuery job left
 *  running (`leave`: the session is not aborted) or cancelled (`cancelJob`: waited for, then the session ends).
 *  `leaveCommit` and `leaveRollback` leave jobs the tab holds outside its session running, and end the session (which
 *  holds no job to keep a transaction for) with the user's commit or rollback. */
export type SessionPlanEntry = SessionEnd | 'leave' | 'cancelJob' | 'leaveCommit' | 'leaveRollback'
/** query.session.close's options: `abortOnRefusedCommit` (default true) lets a BigQuery commit refused on an unchecked
 *  session end the session anyway; quitting sets it false, since the closing app could show nothing. */
export interface SessionCloseOptions {
  readonly transaction?: SessionEnd; readonly abortOnRefusedCommit?: boolean
  /** BigQuery: Leave it running (the job carries on and the session is not aborted) or Cancel the job (it is cancelled and
   *  waited for, then the session ends); a tab holding a job gets one of these, never a transaction. */
  readonly keepJob?: true; readonly cancelJob?: true
}
/** What became of a BigQuery commit or session end (docs/bigquery.md, Sessions), with BigQuery's message or the job it names. */
export interface SessionCloseNote { readonly code: SessionCloseNoteCode; readonly message?: string; readonly jobId?: string }
export type SessionCloseNoteCode = 'commitNotApplied' | 'committedBeforeCancel' | 'outcomeUnknown' | 'abortFailed' | 'sessionExpired'
export interface SessionCloseResult { readonly closed: boolean; readonly note?: SessionCloseNote }
export interface SessionPrompt {
  readonly title: string
  readonly message: string
  readonly detail: string
  readonly buttons: readonly { readonly label: string; readonly answer: SessionAnswer }[]
  readonly defaultId: number
  readonly cancelId: number
  /** The box's checkbox: "Remember my choice" (`remembers`, a BigQuery-only job box) or a mixed box's "Leave BigQuery jobs running". */
  readonly checkbox?: { readonly label: string; readonly checked: boolean; readonly remembers: boolean }
}

/** At most this many queries per prompt; the dialog names the first `listed` of each kind and counts the rest. */
export const sessionPromptLimits = { tabs: 1024, name: 512, listed: 10, jobIds: 8 } as const
const jobSchema = z.object({
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), estimateBytes: z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional(), detached: z.literal(true).optional(),
  unattached: z.literal(true).optional(), jobIds: z.array(jobIdSchema).max(sessionPromptLimits.jobIds).optional(), moreJobIds: z.number().int().min(1).max(2 ** 31 - 1).optional()
}).strict()
const tabSchema = z.object({
  name: z.string().min(1).max(sessionPromptLimits.name), transactions: z.number().int().min(0).max(2 ** 31 - 1), running: z.boolean(), unchecked: z.literal(true).optional(),
  readOnlyLock: z.literal(true).optional(), provider: z.enum(['sqlserver', 'bigquery']).optional(), job: jobSchema.optional()
}).strict().refine(tab => !tab.job || tab.provider === 'bigquery', 'Only a BigQuery query holds a job.')
const locationId = z.string().min(1).max(64).regex(/^[A-Za-z\d-]+$/)
/** varia:confirm-sessions, from the renderer: main composes the dialog's text itself. Only queries with an open (or
 *  unchecked) transaction or a running query are asked about, except the one query a location switch asks about. */
export const sessionPromptRequestSchema = z.object({
  action: z.enum(sessionActions), tabs: z.array(tabSchema).min(1).max(sessionPromptLimits.tabs),
  location: z.object({ dataset: z.string().min(1).max(1024).regex(/^\w+$/), from: locationId, to: locationId }).strict().optional()
}).strict().refine(request => request.location
  ? request.action === 'switchLocation' && request.tabs.length === 1
  : request.tabs.every(tab => tab.running || tab.job || tab.transactions > 0 || tab.unchecked), 'Only queries with an open (or unchecked) transaction, a running query or a BigQuery job are asked about.')

/** Whether ending these sessions needs the user's answer first. */
export const needsSessionPrompt = (tabs: readonly SessionTab[]): boolean => tabs.some(tab => tab.running || !!tab.job || tab.transactions > 0 || !!tab.unchecked)
/** Whether a session may hold a transaction to commit or roll back. */
const mayBeOpen = (tab: SessionTab): boolean => tab.transactions > 0 || !!tab.unchecked

// What happens, as the end of SSMS's "… before <phrase>?": one query, or several.
const phrases: Readonly<Record<SessionAction, readonly [one: string, many: string]>> = {
  close: ['closing the window', 'closing the windows'],
  closeAll: ['closing the window', 'closing the windows'],
  changeConnection: ['changing the connection', 'changing the connections'],
  disconnectQuery: ['disconnecting', 'disconnecting'],
  disconnect: ['disconnecting the server', 'disconnecting the server'],
  disconnectAll: ['disconnecting', 'disconnecting'],
  exit: ['closing Varia SQL Manager', 'closing Varia SQL Manager'],
  switchLocation: ['switching the location', 'switching the location'],
  freshMode: ['switching to Fresh each run', 'switching to Fresh each run']
}
/** The actions whose buttons say Switch rather than Close: the tab stays open. */
const switches = (action: SessionAction) => action === 'switchLocation' || action === 'freshMode'
const closes = (action: SessionAction) => action === 'exit' ? 'close Varia SQL Manager' : action === 'freshMode' ? 'switch to Fresh each run' : action === 'switchLocation' ? 'switch the location' : 'close the query'

function listed(tabs: readonly SessionTab[], note: (tab: SessionTab) => string): string {
  const shown = tabs.slice(0, sessionPromptLimits.listed).map(tab => `• ${tab.name}${note(tab)}`)
  if (tabs.length > shown.length) shown.push(`… and ${tabs.length - shown.length} more`)
  return shown.join('\n')
}
const nested = (tab: SessionTab) => tab.unchecked ? ' (not checked)' : tab.transactions > 1 ? ` (${tab.transactions} nested levels)` : ''
const notChecked = 'A query marked "not checked" could not be checked: SET SHOWPLAN, NOEXEC, PARSEONLY or FMTONLY may be ON in its session, or it did not answer.'
const notCheckedBigQuery = 'For a BigQuery query marked "not checked", Varia could not tell whether its transaction is still open (a statement inside it failed, or the session did not answer).'
/** The "not checked" note for these queries: SQL Server's causes, BigQuery's, or both for a mixed box. */
const notCheckedNote = (tabs: readonly SessionTab[]): string => {
  const unsure = tabs.filter(tab => tab.unchecked)
  const bigQuery = unsure.some(tab => tab.provider === 'bigquery'), sqlServer = unsure.some(tab => tab.provider !== 'bigquery')
  return [sqlServer ? notChecked : '', bigQuery ? notCheckedBigQuery : ''].filter(Boolean).join(' ')
}
const queries = (count: number) => count === 1 ? '1 query' : `${count} queries`
const rollbackOnClose = (running: readonly SessionTab[]) => running.some(tab => tab.provider !== 'bigquery')
  ? 'SQL Server may still be rolling back after you close. Ending the session loses any open transaction, temporary tables and SET options. Work already committed is kept.'
  : 'Work already committed is kept.'

/**
 * The prompt for ending these sessions, or undefined when nothing needs asking. Open transactions ask SSMS's question,
 * "There are uncommitted transactions. Do you wish to commit these transactions before closing the window?", with Yes
 * (commit), No (roll back) and Cancel, and Yes as the default, as in SSMS; Escape is Cancel. Several queries are asked
 * about together, except Read-Only tabs which get a separate Roll Back or Cancel prompt with Cancel as the default.
 * A query still executing is cancelled, never committed: what it left uncommitted
 * rolls back when its session closes, so a query that is only executing asks to cancel it or keep it running, and Keep
 * Running is the default. The renderer asks about executing queries and open transactions in separate prompts, as SSMS
 * asks each window; a request that mixes them defaults to Cancel, so Enter never cancels a running query.
 */
export function sessionPrompt({ action, tabs, location }: SessionPromptRequest, closeRunningJob: CloseRunningJob = 'ask', prices = true): SessionPrompt | undefined {
  if (location) return locationPrompt(tabs[0], location)
  const jobs = tabs.filter(tab => tab.job)
  if (jobs.length && !tabs.some(tab => !tab.job && !tab.running && mayBeOpen(tab))) return jobPrompt(action, jobs, tabs.filter(tab => tab.running && !tab.job), closeRunningJob, prices)
  const open = tabs.filter(tab => !tab.running && !tab.job && mayBeOpen(tab)), running = tabs.filter(tab => tab.running)
  if (!open.length && !running.length) return undefined
  if (open.length) {
    const one = open.length === 1, phrase = phrases[action][one ? 0 : 1]
    // A session that could not be checked may have one: asking costs a click, not asking could lose work.
    const unsure = open.some(tab => tab.unchecked), locked = open.some(tab => tab.readOnlyLock)
    const anySqlServer = open.some(tab => tab.provider !== 'bigquery')
    const message = `There ${unsure ? 'may be' : 'are'} uncommitted transactions${one ? '' : ` in ${open.length} queries`}. Do you wish to ${locked ? 'roll back' : 'commit'} these transactions before ${phrase}?`
    const detail = [
      listed(open, nested),
      unsure ? notCheckedNote(open) : '',
      locked ? 'Read-Only tabs cannot commit. To commit, choose Cancel and unlock the affected tabs.' : anySqlServer ? 'Yes commits every nesting level; No rolls back.' : 'Yes commits; No rolls back.',
      running.length ? `Still executing:\n${listed(running, () => '')}\nVaria will request cancellation. ${rollbackOnClose(running)}` : ''
    ].filter(Boolean).join('\n\n')
    if (locked) return {
      title: 'Uncommitted transactions', message, detail, defaultId: 1, cancelId: 1,
      buttons: [{ label: 'Roll Back', answer: 'rollback' }, { label: 'Cancel', answer: 'cancel' }]
    }
    return {
      title: 'Uncommitted transactions', message, detail, defaultId: running.length || action === 'disconnect' ? 2 : 0, cancelId: 2,
      buttons: [{ label: 'Yes', answer: 'commit' }, { label: 'No', answer: 'rollback' }, { label: 'Cancel', answer: 'cancel' }]
    }
  }
  const one = running.length === 1
  return {
    title: 'Query executing',
    message: one ? `${running[0].name} is still executing.` : `${queries(running.length)} are still executing.`,
    detail: [one ? '' : listed(running, () => ''), action === 'disconnect'
      ? `Cancel ${one ? 'it' : 'them'} and disconnect the server? Cancellation does not undo work already committed. If completion cannot be confirmed, the outcome may be unknown and disconnect stops with every tab open.`
      : `Cancel ${one ? 'it' : 'them'} and ${closes(action)}? ${rollbackOnClose(running)}`].filter(Boolean).join('\n\n'),
    defaultId: 1, cancelId: 1,
    buttons: [{ label: action === 'disconnect' ? one ? 'Cancel Query and Disconnect' : 'Cancel Queries and Disconnect' : switches(action) ? one ? 'Cancel Query and Switch' : 'Cancel Queries and Switch' : one ? 'Cancel Query and Close' : 'Cancel Queries and Close', answer: 'proceed' },
      { label: switches(action) ? "Don't Switch" : 'Keep Running', answer: 'cancel' }]
  }
}

/** What each action's "Don't" button says in a job prompt. */
const dont: Readonly<Record<SessionAction, string>> = {
  close: "Don't Close", closeAll: "Don't Close", changeConnection: "Don't Change", disconnectQuery: "Don't Disconnect", disconnect: "Don't Disconnect",
  disconnectAll: "Don't Disconnect", exit: "Don't Quit", switchLocation: "Don't Switch", freshMode: "Don't Switch"
}
const minutes = (ms: number) => { const total = Math.floor(ms / 60_000); return total < 1 ? 'under a minute' : total === 1 ? '1 minute' : total < 120 ? `${total} minutes` : `${Math.floor(total / 60)} hours` }
/** How a job tab is named in the box: how long it ran and its estimate (with its dollars unless Show cost as is Bytes
 *  only), or that it is detached; a quit adds its job ids. */
const jobNote = (action: SessionAction, prices: boolean) => (tab: SessionTab) => {
  const job = tab.job!, parts = [job.detached ? 'left running' : job.unattached ? 'not re-attached' : `running ${minutes(job.elapsedMs)}`,
    ...job.estimateBytes !== undefined ? [`estimated ${formatBytes(job.estimateBytes)}${prices ? ` · ${formatDollars(job.estimateBytes)}` : ''}`] : []]
  return ` (${parts.join(', ')})${action !== 'exit' ? '' : job.jobIds?.length ? `: ${job.jobIds.join(', ')}${job.moreJobIds ? ` and ${job.moreJobIds} more` : ''}` : ': no job id reported yet'}`
}
// A job's cancel goes through its session's end, which reports an unconfirmed stop as a note rather than failing.
const disconnectNote = 'If Varia cannot confirm a canceled job stopped, the disconnect goes on and says the outcome is unknown.'
const leaveNote = 'Leave it running lets the job finish in BigQuery, where its job history lists it; Varia stops following it. If a transaction is open in its session, it stays open until the session ends, and other transactions that modify its tables fail meanwhile (reads, appends and DML outside transactions still run). The session ends after 24 hours idle, and its temporary tables are billed as storage until then.'
/** A remembered answer (queryExecution.bigQuery.closeRunningJob) for a box that would ask only about BigQuery jobs. */
export function rememberedJobAnswer({ action, tabs, location }: SessionPromptRequest, closeRunningJob: CloseRunningJob): SessionAnswer | undefined {
  // A quit always asks: its box lists the job ids, which no tab or record holds afterwards.
  if (action === 'exit' || location || closeRunningJob === 'ask' || !tabs.length || !tabs.every(tab => tab.job)) return undefined
  return closeRunningJob === 'cancel' ? 'proceed' : 'leave'
}
/**
 * The first box for BigQuery queries holding a job: Cancel the job, Leave it running, or Don't close (the
 * default, and Escape), with "Remember my choice". Beside executing SQL Server queries (a mixed box), the box keeps SQL
 * Server's buttons and the BigQuery choice is its checkbox, "Leave BigQuery jobs running", which remembers nothing.
 */
function jobPrompt(action: SessionAction, jobs: readonly SessionTab[], running: readonly SessionTab[], closeRunningJob: CloseRunningJob, prices: boolean): SessionPrompt {
  const cancelNote = 'Cancel the job stops it in BigQuery and rolls back any transaction in its session; canceling does not undo work already committed.'
  const quitNote = action === 'exit' ? 'No tab keeps a job left running after Varia SQL Manager closes: note its job id to find it later.' : ''
  if (running.length) {
    // Job tabs first: a quit's box names their job ids, which a long list must not push into "… and N more".
    const all = [...jobs, ...running], one = all.length === 1
    // A job left running or not re-attached runs in BigQuery but not in its tab.
    const executing = all.every(tab => !tab.job?.detached && !tab.job?.unattached)
    return {
      title: 'Query executing', message: executing ? `${queries(all.length)} are still executing.` : `${queries(all.length)} are still executing or hold running BigQuery jobs.`,
      detail: [listed(all, tab => tab.job ? jobNote(action, prices)(tab) : ''), action === 'disconnect'
        ? `Cancel them and disconnect the server? Cancellation does not undo work already committed. If a query's completion cannot be confirmed, the outcome may be unknown and disconnect stops with every tab open. ${disconnectNote}`
        : `Cancel them and ${closes(action)}? ${rollbackOnClose(running)}`,
      `With "Leave BigQuery jobs running" checked, the BigQuery jobs carry on instead. ${leaveNote.replace(/^Leave it running lets the job/, 'Each job can then')}`, quitNote].filter(Boolean).join('\n\n'),
      defaultId: 1, cancelId: 1,
      buttons: [{ label: action === 'disconnect' ? 'Cancel Queries and Disconnect' : switches(action) ? 'Cancel Queries and Switch' : one ? 'Cancel Query and Close' : 'Cancel Queries and Close', answer: 'proceed' },
        { label: switches(action) ? "Don't Switch" : 'Keep Running', answer: 'cancel' }],
      checkbox: { label: 'Leave BigQuery jobs running', checked: closeRunningJob === 'leave', remembers: false }
    }
  }
  // One tab can hold several running jobs (the newest, and older ones not re-attached).
  const one = jobs.length === 1 && (jobs[0].job!.jobIds?.length ?? 0) + (jobs[0].job!.moreJobIds ?? 0) <= 1
  return {
    title: one ? 'BigQuery job running' : 'BigQuery jobs running',
    message: one ? `${jobs[0].name} holds a BigQuery job that is still running.` : jobs.length === 1 ? `${jobs[0].name} holds BigQuery jobs that are still running.` : `${queries(jobs.length)} hold BigQuery jobs that are still running.`,
    detail: [listed(jobs, jobNote(action, prices)), one ? cancelNote : cancelNote.replace('Cancel the job stops it', 'Cancel the jobs stops them').replace('in its session', 'in their sessions'),
      action === 'disconnect' ? disconnectNote : '', one ? leaveNote : leaveNote.replace('Leave it running lets the job finish', 'Leave it running lets the jobs finish'), quitNote].filter(Boolean).join('\n\n'),
    defaultId: 2, cancelId: 2,
    buttons: [{ label: one ? 'Cancel the Job' : 'Cancel the Jobs', answer: 'proceed' }, { label: 'Leave It Running', answer: 'leave' }, { label: dont[action], answer: 'cancel' }],
    // A quit always asks (rememberedJobAnswer), so its box remembers nothing.
    ...action === 'exit' ? {} : { checkbox: { label: 'Remember my choice', checked: false, remembers: true } }
  }
}

/**
 * What main does with a session or Close Results box's answer (`response`, the button) and its checkbox: "Remember my
 * choice" checked with Cancel the job or Leave it running sets queryExecution.bigQuery.closeRunningJob (`remember`); a mixed
 * box's "Leave BigQuery jobs running" checked turns its Cancel into `leave`, which still cancels the SQL Server queries.
 */
export function jobPromptAnswer(prompt: SessionPrompt, response: number, checked: boolean): { readonly answer: SessionAnswer; readonly remember?: Exclude<CloseRunningJob, 'ask'> } {
  const answer = prompt.buttons[response]?.answer ?? 'cancel'
  if (!prompt.checkbox || !checked || (answer !== 'proceed' && answer !== 'leave')) return { answer }
  if (prompt.checkbox.remembers) return { answer, remember: answer === 'proceed' ? 'cancel' : 'leave' }
  return { answer: 'leave' }
}
/** varia:confirm-running-job, from the renderer: Close Results on a BigQuery tab whose job runs (not a session action: the
 *  tab and its session stay). */
export const runningJobRequestSchema = z.object({ name: z.string().min(1).max(sessionPromptLimits.name), job: jobSchema }).strict()
export type RunningJobRequest = z.infer<typeof runningJobRequestSchema>
/**
 * Close Results while a BigQuery job runs: Cancel the job (`proceed`: stopped as Stop does), Leave it running
 * (`leave`: the job carries on in the tab's session, which the next Execute waits for), or Don't Close (`cancel`, the
 * default and Escape), with "Remember my choice".
 */
export function runningJobPrompt({ name, job }: RunningJobRequest, prices = true): SessionPrompt {
  return {
    title: 'BigQuery job running',
    message: `The BigQuery job of ${name} is still running.`,
    detail: [`${name}${jobNote('close', prices)({ name, transactions: 0, running: true, provider: 'bigquery', job })}`,
      'Cancel the job stops it in BigQuery, as Stop does, and closes the results.',
      "Leave it running closes the results and lets the job finish in BigQuery; Varia reads none of its rows. It still holds the tab's BigQuery session, which runs one query at a time, so the next Execute in this tab waits for it (Stop cancels it), and closing the tab asks about it again while it runs (unless a choice is remembered)."].join('\n\n'),
    defaultId: 2, cancelId: 2,
    buttons: [{ label: 'Cancel the Job', answer: 'proceed' }, { label: 'Leave It Running', answer: 'leave' }, { label: "Don't Close", answer: 'cancel' }],
    checkbox: { label: 'Remember my choice', checked: false, remembers: true }
  }
}

/** The location switch question: a BigQuery session lives in one location, so a dataset in another ends it. Switch proceeds;
 *  Don't Switch (and Escape) keeps the tab's dataset and session. */
function locationPrompt(tab: SessionTab, { dataset, from, to }: SessionLocationSwitch): SessionPrompt {
  return {
    title: `Switch this tab to ${to}?`,
    message: `${dataset} is in ${to}; the BigQuery session of ${tab.name} is in ${from}.`,
    detail: `Switching ends the tab's session: its temp tables, variables and any open transaction are lost. If a BigQuery job still runs in it, the job is asked about next (or handled as Remember my choice set it), and leaving it running keeps the job's session open. The next Execute starts a session in ${to}.`,
    defaultId: 0, cancelId: 1,
    buttons: [{ label: 'Switch', answer: 'proceed' }, { label: "Don't Switch", answer: 'cancel' }]
  }
}

/** The text a BigQuery close's note becomes, naming the query: a Messages line when the tab stays, a notification when it
 *  closed (docs/bigquery.md, Sessions), so a commit that did not happen is never unseen. */
export function sessionCloseNoteText(name: string, note: SessionCloseNote): string {
  const job = note.jobId ? ` ${note.jobId}` : ''
  switch (note.code) {
    case 'commitNotApplied': return `${name}: the commit was not applied. BigQuery refused it${note.message ? ` (${note.message})` : ''}, so the session was ended and any open transaction was rolled back.`
    case 'committedBeforeCancel': return `${name}: the stopped job${job} committed a transaction before it stopped. Stopping does not undo work already committed.`
    case 'outcomeUnknown': return `${name}: ${note.message ? `${note.message} ` : ''}Varia could not learn whether ${job ? `job${job}` : 'the stopped job'} committed. Check the job in BigQuery's job history.`
    case 'abortFailed': return `${name}: Varia could not end the BigQuery session${note.message ? ` (${note.message})` : ''}. Any transaction in it stays open until the session expires, other transactions on its tables fail meanwhile, and its temp tables are billed as storage.`
    case 'sessionExpired': return `${name}: the BigQuery session had expired (24 hours idle or 7 days), so BigQuery rolled back its open transaction.`
  }
}
/** What became of jobs cancelled without a connection (bigquery.cancelJobs): a commit that happened before the cancel, an
 *  outcome not learnt, or a session that could not be ended, as the close notes say them. */
export function cancelNotesText(name: string, jobs: readonly { readonly jobId: string; readonly note?: SessionCloseNote }[]): string[] {
  // A note that names no job (a session not ended) reads the same for each: said once.
  return [...new Set(jobs.flatMap(job => job.note ? [sessionCloseNoteText(name, { ...job.note, jobId: job.note.jobId ?? job.jobId })] : []))]
}
/** Notes a quit stops for, since it could not show them once the window closes; quitting again proceeds. */
export const quitStoppingNotes: ReadonlySet<SessionCloseNoteCode> = new Set(['outcomeUnknown', 'committedBeforeCancel', 'abortFailed'])
/** Main's commit deadline won for a BigQuery query: the COMMIT may still run, and the session ends once it finishes. */
export const bigQueryCommitTimeout = "Varia could not learn whether the commit took effect: BigQuery did not answer in time. Check the COMMIT job in BigQuery's job history; the session ends once it finishes."
