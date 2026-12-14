// The job document's History section and live run view (AG-6d, docs/sql-server-agent.md › Job document › History): one agent.history view
// per job document, with its one job checked and its usual durations asked for, opened when the section first shows and paused by the
// live service while the document is hidden or the section collapsed. The backend reads and groups the runs on its own schedule; this keeps
// what the section draws: the newest runs, the selected run (the newest until the person picks one) and its rows, the failed step with its
// whole message (agent.historyMessage when the grid's copy is cut), and the usual durations. Failures are values; nothing throws into React.
import type { VariaApi } from '../../../shared/contracts'
import { runStatuses } from '../../../shared/agent/catalog.ts'
import { agentHistoryProbe, agentHistorySource, historyRunKeyText, isHistoryMessageCut, parseHistoryRunDate, parseHistoryRunKey, type HistoryRunKey } from '../../../shared/agent/history.ts'
import {
  durationSeconds, failedStep, jobHistoryArgs, jobHistoryLimits, runIsInProgress, sameRun, type JobHistoryRun, type JobHistoryStep, type JobUsual
} from '../../../shared/agent/job-history.ts'
import { liveProbes } from '../../../shared/live/catalog.ts'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { isTransientResultError, type LiveHandle, type LiveOwner, type LiveService, type LiveTable } from '../live/LiveService'

const historySpec = liveProbes[agentHistoryProbe]
const columnsOf = (table: number) => Object.fromEntries(historySpec.tables![table].columns.map((column, index) => [column.id, index])) as Record<string, number>
const runColumns = columnsOf(0), stepColumns = columnsOf(1), usualColumns = columnsOf(3)

/** The whole message of the step the detail shows: its row's instance, and the text, its read on the way, or why it failed. */
export interface JobHistoryMessage { readonly instance: number; readonly state: 'reading' | 'ready' | 'failed'; readonly text?: string }
export interface JobHistoryState {
  readonly jobId: string
  readonly failedOnly: boolean
  /** The newest runs that pass the filter, at most jobHistoryLimits.listRuns; `more` when the job has more. */
  readonly runs: readonly JobHistoryRun[]
  readonly more: boolean
  /** The newest runs whatever the filter (the last read with no filter), for the sparkline. */
  readonly spark: readonly JobHistoryRun[]
  /** A sample has arrived. */
  readonly loaded: boolean
  /** Waiting for the backend to return older failed runs when none of the locally held runs failed and more exist. */
  readonly filtering?: boolean
  readonly selected?: HistoryRunKey
  /** The person picked the selected run, so it no longer follows the newest. */
  readonly pinned: boolean
  /** The selected run's rows (step 0 the job outcome row), and the run they belong to. */
  readonly steps: readonly JobHistoryStep[]
  readonly stepsFor?: string
  /** The connection and generation that supplied the selected rows, invalidated across reconnects. */
  readonly stepsSource?: string
  /** The result omitted rows or cut one of their cells. */
  readonly stepsCut?: boolean
  /** The row whose message the detail shows (its instance), and that message. */
  readonly step?: number
  readonly message?: JobHistoryMessage
  readonly usual?: JobUsual
  readonly notice?: string
}
export interface JobHistorySnapshot { readonly documents: Readonly<Record<string, JobHistoryState>> }

export interface JobHistoryServiceOptions {
  readonly api: Partial<Pick<VariaApi, 'agentHistoryMessage' | 'writeClipboardText'>>
  readonly live?: Pick<LiveService, 'open'>
  /** The document's connection while it is usable, else undefined. */
  readonly connectionOf: (id: string) => string | undefined
  /** Whether the section shows: the document is the active one and its History section is open. */
  readonly visible: (id: string) => boolean
  /** Tells when connectionOf or visible may have changed. */
  readonly subscribe: (listener: () => void) => () => void
  readonly newId: () => string
  readonly generationOf?: (connectionId: string) => number | undefined
}

export const jobHistoryText = {
  denied: "This login cannot read SQL Server Agent's job history: msdb grants it to sysadmin and to members of SQLAgentUserRole, SQLAgentReaderRole and SQLAgentOperatorRole.",
  failed: 'The job history could not be read.',
  messageFailed: 'The whole message could not be read; the start of it is shown.',
  copied: 'Copied the message.'
} as const

/** The job documents' History sections, keyed by the document's id (JobDocumentService owns this and closes each with its document). */
export class JobHistoryService extends SnapshotStore<JobHistorySnapshot> implements Disposable {
  private readonly views = new Map<string, { readonly jobId: string; readonly handle: LiveHandle; readonly stop: () => void }>()
  private readonly reads = new Map<string, number>()
  // Samples read since All or Failed changed: one taken with the args before may still arrive, and nothing says which args a sample had.
  private readonly settling = new Map<string, number>()
  // Sections shown while their connection was not usable: each opens its view when the connection is back.
  private readonly pending = new Map<string, string>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(private readonly options: JobHistoryServiceOptions) {
    super({ documents: {} })
    this.unsubscribe = options.subscribe(() => {
      for (const [id, jobId] of [...this.pending]) if (options.connectionOf(id)) { this.pending.delete(id); this.attach(id, jobId) }
      for (const [id, state] of Object.entries(this.getSnapshot().documents)) {
        if (!state.stepsSource || state.stepsSource === this.source(id)) continue
        const row = state.steps.find(step => step.instance === state.step)
        this.patch(id, { stepsSource: undefined, notice: undefined, message: !row ? undefined
          : isHistoryMessageCut(row.message) ? { instance: row.instance, state: 'failed' }
          : { instance: row.instance, state: 'ready', text: row.message } })
      }
    })
  }

  private source(id: string): string | undefined {
    const connection = this.options.connectionOf(id)
    return connection ? JSON.stringify([connection, this.options.generationOf?.(connection)]) : undefined
  }

  hasCurrentRows(id: string): boolean {
    const source = this.source(id)
    return !!source && this.get(id)?.stepsSource === source
  }

  get(id: string): JobHistoryState | undefined { return this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.views.get(id)?.handle }
  available(): boolean { return !!this.options.live }

  /** Opens the section's view of `jobId` the first time the section shows (again for another job id: a re-created job). */
  attach(id: string, jobId: string): void {
    const live = this.options.live, job = jobId.toLowerCase()
    if (!live || this.disposed || this.views.get(id)?.jobId === job) return
    // Another job (a re-created one): its view and what it read go, so nothing of the old job shows while this one waits for a connection.
    if (this.views.has(id)) { this.views.get(id)!.stop(); this.views.delete(id); this.reads.delete(id); this.settling.delete(id); this.put(id, fresh(job)) }
    const connectionId = this.options.connectionOf(id)
    if (!connectionId) { this.pending.set(id, job); return }
    this.pending.delete(id)
    let ended = false
    const owner: LiveOwner = {
      key: 'agent-job-history:' + id, visible: () => this.options.visible(id), connectionId: () => this.options.connectionOf(id), closed: () => ended,
      subscribe: listener => this.options.subscribe(listener)
    }
    this.put(id, fresh(job))
    const handle = live.open({ connectionId, source: agentHistorySource, args: jobHistoryArgs(job), probes: [{ probe: agentHistoryProbe, intervalMs: historySpec.intervalMs.default }] }, owner)
    const ticks = handle.onTick(({ tick }) => {
      if (tick.samples.some(sample => sample.probe === agentHistoryProbe)) void this.read(id).catch(onUnexpectedError)
    })
    this.views.set(id, { jobId: job, handle, stop: () => { ended = true; ticks.dispose(); handle.dispose() } })
  }

  /** How the view failed, for the section to say in place of its runs. */
  ended(id: string): { readonly code?: string; readonly message: string } | undefined {
    const snapshot = this.views.get(id)?.handle.getSnapshot()
    const probe = snapshot?.probes[agentHistoryProbe]?.error
    const code = snapshot?.status === 'ended' ? snapshot.ended?.code ?? snapshot.error?.code : probe?.code
    if (!code && snapshot?.status !== 'ended') return undefined
    if (snapshot?.status === 'ended' && snapshot.ended && snapshot.ended.ended !== 'failed') return undefined
    return { ...code ? { code } : {}, message: code === 'PERMISSION_DENIED' ? jobHistoryText.denied : probe?.message ?? snapshot?.ended?.message ?? snapshot?.error?.message ?? jobHistoryText.failed }
  }
  refresh(id: string): void { this.views.get(id)?.handle.refresh() }

  /** All or Failed runs: immediately shows matching held runs and pre-selects the newest one so the backend returns both
   *  the filtered run list and its steps in one round-trip without flashing stale Succeeded runs or a Skeleton. */
  setFailedOnly(id: string, failedOnly: boolean): void {
    const state = this.get(id)
    if (!state || state.failedOnly === failedOnly) return
    const nextRuns = failedOnly ? state.runs.filter(run => run.tone === 'error') : state.spark
    const nextSelected = nextRuns[0]?.key
    const keepSteps = sameRun(nextSelected, state.selected)
    const filtering = failedOnly && nextRuns.length === 0 && state.more ? true : undefined
    this.patch(id, {
      failedOnly,
      filtering,
      pinned: false,
      runs: nextRuns,
      selected: nextSelected,
      ...keepSteps ? {} : { steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined }
    })
    this.settling.set(id, 0)
    this.sendArgs(id)
  }
  /** The person picks a run: it stays selected while it is listed. */
  selectRun(id: string, key: HistoryRunKey): void {
    const state = this.get(id)
    if (!state) return
    if (sameRun(state.selected, key)) { if (!state.pinned) this.patch(id, { pinned: true }); return }
    this.patch(id, { selected: key, pinned: true, steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined })
    this.sendArgs(id)
  }
  /**
   * The running run's rows, for History's running view and Flow's Live run: each step's state is known only from this run's own rows, so with
   * another run selected (or Failed on) none are. A run not listed yet (msdb writes a row only when a step ends) has no rows to hold, under All
   * with the newest followed; once Agent has moved past step 1, a run with no rows read is not one with no rows, so its earlier steps are
   * unknown until History reads them.
   */
  running(id: string, liveStep: number | undefined): { readonly run?: JobHistoryRun; readonly rows: readonly JobHistoryStep[]; readonly known: boolean } {
    const view = this.get(id)
    if (!view) return { rows: [], known: false }
    const run = view.runs.find(runIsInProgress)
    const known = run
      ? sameRun(view.selected, run.key) && view.stepsFor === historyRunKeyText(run.key) && !view.stepsCut
      : !view.failedOnly && !view.pinned && (liveStep ?? 1) <= 1
    return { ...run ? { run } : {}, rows: run && known ? view.steps : [], known }
  }
  /** Flow's Live run: the selection follows the newest run (the running one) again, under All, selecting already-loaded runs[0]
   *  via in-memory recompute rather than forcing a full SQL poll. */
  followNewest(id: string): void {
    const state = this.get(id)
    if (!state) return
    if (state.failedOnly) { this.setFailedOnly(id, false); return }
    if (!state.pinned) return
    const newest = state.runs[0]?.key
    if (sameRun(newest, state.selected)) { this.patch(id, { pinned: false }); return }
    this.patch(id, { pinned: false, selected: newest, steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined })
    this.sendArgs(id)
  }
  /** Shows a row's whole message in the detail. */
  selectStep(id: string, instance: number): void {
    const state = this.get(id)
    const row = state?.steps.find(step => step.instance === instance)
    if (!state || !row || state.step === instance) return
    this.patch(id, { step: instance, message: undefined, notice: undefined })
    void this.readMessage(id, row).catch(onUnexpectedError)
  }
  /** The detail's message as the section shows it: the whole one once read, else the grid's copy. */
  messageText(id: string): string | undefined {
    const state = this.get(id)
    const row = state?.steps.find(step => step.instance === state.step)
    if (!state || !row) return undefined
    return state.message?.instance === row.instance && state.message.text !== undefined ? state.message.text : row.message
  }
  async copyMessage(id: string): Promise<void> {
    const text = this.messageText(id)
    if (text === undefined || !this.options.api.writeClipboardText) return
    const message = this.get(id)?.message
    const result = await this.options.api.writeClipboardText(text)
    // Said under the message copied only: not under another step or run picked meanwhile.
    if (message && this.get(id)?.message === message) this.patch(id, { notice: result.ok ? jobHistoryText.copied : result.error })
  }

  /** The document's connection is usable now. */
  connected(id: string): boolean { return !!this.options.connectionOf(id) }

  closed(id: string): void {
    this.views.get(id)?.stop()
    this.views.delete(id)
    this.pending.delete(id)
    this.reads.delete(id)
    this.settling.delete(id)
    if (this.get(id)) this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.pending.clear()
    for (const view of this.views.values()) view.stop()
    this.views.clear()
    this.clearListeners()
  }

  // --- Reading the samples ---------------------------------------------------------------------------------------------

  private sendArgs(id: string): void {
    const state = this.get(id), view = this.views.get(id)
    if (!state || !view) return
    // Set while disconnected too (a reconnect subscribes with them); live views recompute/reread from setArgs, and ended/dormant ones restart.
    view.handle.setArgs(jobHistoryArgs(state.jobId, { failedOnly: state.failedOnly, ...state.selected ? { run: state.selected } : {} }))
    if (this.options.connectionOf(id)) {
      const status = view.handle.getSnapshot().status
      if (status === 'ended' || status === 'dormant') view.handle.refresh()
    }
  }

  /** After each sample: the runs, the selected run's rows and the usual durations; then the selection follows the newest run unless pinned. */
  private async read(id: string): Promise<void> {
    const handle = this.views.get(id)?.handle
    if (!handle) return
    const read = (this.reads.get(id) ?? 0) + 1
    const stepsSource = this.source(id)
    this.reads.set(id, read)
    const [runTable, stepTable, usualTable] = [handle.table(agentHistoryProbe, 0), handle.table(agentHistoryProbe, 1), handle.table(agentHistoryProbe, 3)]
    let runCells: Awaited<ReturnType<typeof cells>>, stepCells: Awaited<ReturnType<typeof cells>>, usualCells: Awaited<ReturnType<typeof cells>>
    try {
      [runCells, stepCells, usualCells] = await Promise.all([
        cells(runTable, 0, jobHistoryLimits.listRuns), cells(stepTable, 1, jobHistoryLimits.messageRows), cells(usualTable, 3, historySpec.tables![3].rowCap ?? 1001)
      ])
    } catch (error) {
      if (this.reads.get(id) !== read || this.disposed || isTransientResultError(error)) return
      onUnexpectedError(error)
      return
    }
    const state = this.get(id)
    if (this.reads.get(id) !== read || !state || this.disposed || stepsSource !== this.source(id)) return
    const runs = runCells.rows.map(cell => runOf(cell)).filter((run): run is JobHistoryRun => !!run)
    // After a change of filter: under Failed, a run that did not fail is from a sample taken before, so it is dropped. Under All, the
    // sparkline waits for a sample with a run that did not fail, or the second one, since only failed runs may be a sample from before.
    let sparkReady = !state.failedOnly
    const settling = this.settling.get(id)
    if (settling !== undefined) {
      const unfailed = runs.some(run => run.tone !== 'error')
      if (state.failedOnly && unfailed) return
      if (state.failedOnly || unfailed || settling >= 1) this.settling.delete(id)
      else { this.settling.set(id, settling + 1); sparkReady = false }
    }
    const steps = stepCells.rows.map(cell => stepOf(cell))
    const usual = usualOf(usualCells.rows)
    const listed = (key: HistoryRunKey | undefined) => !!key && runs.some(run => sameRun(run.key, key))
    // Follow the newest run (the running one while the job runs) unless the person picked one that is still listed.
    const keep = state.pinned && listed(state.selected)
    const selected = keep ? state.selected : runs[0]?.key
    // No run before and none now is no change (else an empty history would ask for a new sample after every sample).
    const changed = selected || state.selected ? !sameRun(selected, state.selected) : false
    const stepsFor = state.selected ? historyRunKeyText(state.selected) : undefined
    // The rows are the selected run's only when they hold its key row: a sample taken before a change of run lists the run before.
    const ownRows = !changed && !!state.selected && steps.some(step => step.instance === state.selected!.instance)
    // A refreshed row can keep the same instance. Never publish it with an earlier row's message or copy receipt.
    const previous = state.steps.find(step => step.instance === state.step)
    const chosen = steps.find(step => step.instance === state.step) ?? failedStep(steps)
    const replaced = state.stepsSource !== stepsSource || previous?.instance !== chosen?.instance || previous?.stepId !== chosen?.stepId
      || previous?.started !== chosen?.started || previous?.message !== chosen?.message
    const selection = replaced ? { step: chosen?.instance, message: undefined, notice: undefined } : {}
    const next: Partial<JobHistoryState> = {
      runs, more: runCells.total > runs.length, loaded: true, filtering: undefined, usual, pinned: keep,
      ...sparkReady ? { spark: runs } : {},
      ...changed ? { selected, steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined }
        : ownRows ? { steps, stepsFor, stepsSource, stepsCut: stepCells.total > steps.length
          || !!stepCells.incomplete || !!stepTable?.descriptor.truncated, ...selection } : {}
    }
    this.patch(id, next)
    if (changed) { this.sendArgs(id); return }
    if (ownRows && replaced && chosen && this.get(id)?.steps === steps && this.get(id)?.step === chosen.instance)
      void this.readMessage(id, chosen).catch(onUnexpectedError)
  }

  /** The whole message, where the grid's copy was cut; the grid's copy otherwise. */
  private async readMessage(id: string, row: JobHistoryStep): Promise<void> {
    const state = this.get(id), connectionId = this.options.connectionOf(id), api = this.options.api.agentHistoryMessage
    if (!state) return
    const cut = isHistoryMessageCut(row.message)
    if (!cut) { this.patch(id, { message: { instance: row.instance, state: 'ready', text: row.message } }); return }
    // Cut, with no way to read the rest now: the start of it shows, said as such.
    const stepId = row.stepId
    const runDate = parseHistoryRunDate(row.started)
    if (!connectionId || !this.hasCurrentRows(id) || !api || !Number.isInteger(stepId) || stepId < 0 || runDate === undefined) {
      this.patch(id, { message: { instance: row.instance, state: 'failed' } })
      return
    }
    this.patch(id, { message: { instance: row.instance, state: 'reading' } })
    const reading = this.get(id)?.message
    let message: JobHistoryMessage
    try {
      const result = await api({
        connectionId, requestId: this.options.newId(), jobId: state.jobId, instanceId: row.instance, stepId, runDate
      })
      message = result.ok && !result.value.error && result.value.message?.startsWith(row.message.slice(0, -1))
        ? { instance: row.instance, state: 'ready', text: result.value.message } : { instance: row.instance, state: 'failed' }
    } catch { message = { instance: row.instance, state: 'failed' } }
    const latest = this.get(id)
    if (latest?.message !== reading || latest?.step !== row.instance || latest.jobId !== state.jobId
      || latest.stepsFor !== state.stepsFor || this.options.connectionOf(id) !== connectionId) return
    if (latest.steps.some(step => step.instance === row.instance && step.stepId === row.stepId && step.started === row.started && step.message === row.message))
      this.patch(id, { message })
  }

  private put(id: string, state: JobHistoryState): void { this.publish({ documents: { ...this.getSnapshot().documents, [id]: state } }) }
  private patch(id: string, patch: Partial<JobHistoryState>): void {
    const state = this.get(id)
    if (state) this.put(id, { ...state, ...patch })
  }
}

const fresh = (jobId: string): JobHistoryState => ({ jobId, failedOnly: false, runs: [], more: false, spark: [], loaded: false, pinned: false, steps: [] })
/** The first `limit` rows of a table as cell texts, with how many it has. */
export async function cells(table: LiveTable | undefined, index: number, limit: number): Promise<{ readonly rows: readonly ((column: string) => string)[]; readonly total: number; readonly incomplete?: boolean }> {
  if (!table) return { rows: [], total: 0 }
  const total = table.descriptor.rowsAvailable, count = Math.min(total, limit)
  const columns = historySpec.tables![index].columns.length
  const names = index === 0 ? runColumns : index === 1 ? stepColumns : usualColumns
  if (!count) return { total, rows: [] }
  const window = await table.handle.getWindow(0, count, { colStart: 0, colEnd: columns, display: false })
  // The fixed-run reader needs to distinguish complete history from a partial or over-budget result window.
  const incomplete = window.count !== count || window.text.length !== count * columns || window.flags?.some(flag => (flag & ~1) !== 0)
  return { total, incomplete, rows: Array.from({ length: window.count }, (_, row) => (column: string) => window.text[row * columns + names[column]] ?? '') }
}
// The live tables give success no tone (src/shared/live/catalog.ts liveTones), so a Succeeded run or step gets it here, for its glyph and pill.
const succeededLabel = runStatuses.find(status => status.code === 1)!.label
const toneOf = (tone: string, outcome: string) => tone || (outcome === succeededLabel ? 'success' : '')
export function runOf(cell: (column: string) => string): JobHistoryRun | undefined {
  const key = parseHistoryRunKey(cell('runKey'))
  if (!key) return undefined
  const seconds = durationSeconds(cell('runDuration'))
  return { key, started: cell('runDate'), outcome: cell('runOutcome'), ...seconds !== undefined ? { seconds } : {}, duration: cell('runDuration'), message: cell('runMessage'), tone: toneOf(cell('runTone'), cell('runOutcome')) }
}
export function stepOf(cell: (column: string) => string): JobHistoryStep {
  const seconds = durationSeconds(cell('stepDuration'))
  return {
    instance: Number(cell('stepInstance')), stepId: Number(cell('stepId')), name: cell('stepName'), outcome: cell('stepOutcome'), started: cell('stepStarted'),
    ...seconds !== undefined ? { seconds } : {}, duration: cell('stepDuration'), retries: Number(cell('stepRetries')) || 0, message: cell('stepMessage'), tone: toneOf(cell('stepTone'), cell('stepOutcome'))
  }
}
export function usualOf(rows: readonly ((column: string) => string)[]): JobUsual | undefined {
  if (!rows.length) return undefined
  const bySteps: Record<number, number> = {}
  let runs = 0
  for (const cell of rows) {
    const step = Number(cell('usualStep')), seconds = Number(cell('usualSeconds'))
    if (!Number.isInteger(step) || !Number.isFinite(seconds) || cell('usualSeconds') === '') continue
    bySteps[step] = seconds
    if (step === 0) runs = Number(cell('usualRuns')) || 0
  }
  return { bySteps, ...bySteps[0] !== undefined ? { job: bySteps[0] } : {}, runs }
}
