// The job document's History section and live run view (AG-6d, docs/sql-server-agent.md › Job document › History): one agent.history view
// per job document, with its one job checked and its usual durations asked for, opened when the section first shows and paused by the
// live service while the document is hidden or the section collapsed. The backend reads and groups the runs on its own schedule; this keeps
// what the section draws: the newest runs, the selected run (the newest until the person picks one) and its rows, the failed step with its
// whole message (agent.historyMessage when the grid's copy is cut), and the usual durations. Failures are values; nothing throws into React.
import type { VariaApi } from '../../../shared/contracts'
import { runStatuses } from '../../../shared/agent/catalog.ts'
import { agentHistoryProbe, agentHistorySource, historyRunKeyText, isHistoryMessageCut, parseHistoryRunDate, parseHistoryRunKey, type HistoryRunKey } from '../../../shared/agent/history.ts'
import {
  durationSeconds, failedStep, jobHistoryArgs, jobHistoryLimits, runIsInProgress, sameRun, sliceHistoryWindow, type JobHistoryRun, type JobHistoryStep, type JobHistoryWindow, type JobUsual
} from '../../../shared/agent/job-history.ts'
import { liveProbes } from '../../../shared/live/catalog.ts'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { isTransientResultError, type LiveHandle, type LiveOwner, type LiveService, type LiveTable } from '../live/LiveService'
import { freshStartEvidence } from './AgentJobStarts'

const historySpec = liveProbes[agentHistoryProbe]
const columnsOf = (table: number) => Object.fromEntries(historySpec.tables![table].columns.map((column, index) => [column.id, index])) as Record<string, number>
const runColumns = columnsOf(0), stepColumns = columnsOf(1), usualColumns = columnsOf(3)

/** The whole message of the step the detail shows: its row's instance, and the text, its read on the way, or why it failed. */
export interface JobHistoryMessage { readonly instance: number; readonly state: 'reading' | 'ready' | 'failed'; readonly text?: string }
export interface JobHistoryState {
  readonly jobId: string
  readonly failedOnly: boolean
  /** Analytics & chart window (`20`, `50`, `100`, or `'all'` up to `jobHistoryLimits.maxRuns`). */
  readonly window: JobHistoryWindow
  /** The newest runs that pass the filter, up to the current window's read cap; `more` when the probe holds more. */
  readonly runs: readonly JobHistoryRun[]
  readonly more: boolean
  /** The newest runs whatever the filter (the last read with no filter), for the analytics chart & KPIs. */
  readonly spark: readonly JobHistoryRun[]
  /** Whether the probe held more unfiltered runs than `spark` read (e.g. > 50 at window 50, or > 1,000 under All). */
  readonly sparkMore: boolean
  /** Wall-clock ms when `spark` was last read from an unfiltered All sample (used to label tiles when Failed filter is on). */
  readonly sparkSampledAt?: number
  /** True while Failed filter is active and a failed run appeared in `runs` that is not in the last All snapshot (`spark`). */
  readonly sparkHasNewerFailure?: boolean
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
  /** The step that failed (its id) in each failed run whose rows were read, by the run's key text: the runs list says it from then on. */
  readonly failedSteps?: Readonly<Record<string, number>>
  /** The row whose message the detail shows (its instance), and that message. */
  readonly step?: number
  /** The row chosen before the run changed: Flow's graph, with no step picked, stands on its step until the new run's rows choose one. */
  readonly held?: { readonly rows: readonly JobHistoryStep[]; readonly instance: number }
  readonly message?: JobHistoryMessage
  readonly usual?: JobUsual
  readonly notice?: string
}
export interface JobHistorySnapshot { readonly documents: Readonly<Record<string, JobHistoryState>> }

export interface JobHistoryServiceOptions {
  readonly completions?: (connectionId: string) => import('./AgentJobStarts').CompletedJob | undefined
  readonly api: Partial<Pick<VariaApi, 'agentHistoryMessage' | 'writeClipboardText'>>
  readonly live?: Pick<LiveService, 'open'>
  /** The document's connection while it is usable, else undefined. */
  readonly connectionOf: (id: string) => string | undefined
  /** Whether the section shows: the document is the active one and its History section is open. */
  readonly visible: (id: string) => boolean
  /** A sample came and what it held is read (or it held nothing). */
  readonly sampled?: (id: string) => void
  /** Whether the header waits for a run that did not fail, which a sample taken under Failed never lists. */
  readonly unfiltered?: (id: string) => boolean
  /** Tells when connectionOf, visible or unfiltered may have changed. */
  readonly subscribe: (listener: () => void) => () => void
  readonly newId: () => string
  /** How the run's rows and the draft's steps are matched, for Flow's Run: a row's step, a step's last row, and, while Run shows, what the
   *  person picked there (no key: a row of a step the job no longer has), which every run then keeps. */
  readonly flowSteps?: {
    readonly keyOf: (id: string, rows: readonly JobHistoryStep[], instance: number) => string | undefined
    readonly rowOf: (id: string, rows: readonly JobHistoryStep[], key: string) => JobHistoryStep | undefined
    readonly picked: (id: string) => { readonly key?: string } | undefined
  }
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
  private readonly reads = new Map<string, { readonly source: string | undefined }>()
  // Last read tables & limits per document so non-table ticks and covered window changes reuse prior cells; unchanged backend samples skip React re-renders via value equality.
  private readonly lastReads = new Map<string, LastHistoryRead>()
  // Set when sendArgs asked the backend for a new run or filter so the next sample re-reads even if a fake handle reuses its table object.
  private readonly argsDirty = new Map<string, { readonly reason: 'run' | 'filter'; readonly seq: number }>()
  private argsSeq = 0
  // Wall-clock ms of the last unfiltered All sample (updated on unchanged ticks too so Failed's "from All at HH:MM:SS" stays accurate without triggering renders under All).
  private readonly lastAllSampleAt = new Map<string, number>()
  // Samples read since All or Failed changed: one taken with the args before may still arrive, and nothing says which args a sample had.
  private readonly settling = new Map<string, number>()
  // Sections shown while their connection was not usable: each opens its view when the connection is back.
  private readonly pending = new Map<string, string>()
  // Under Failed, a second view of All's runs while `unfiltered` asks for one: the list keeps its filter, and the chart gets All as read now.
  private readonly unfilteredViews = new Map<string, { readonly handle: LiveHandle; readonly stop: () => void }>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(private readonly options: JobHistoryServiceOptions) {
    super({ documents: {} })
    this.unsubscribe = options.subscribe(() => {
      for (const [id, jobId] of [...this.pending]) if (options.connectionOf(id)) { this.pending.delete(id); this.attach(id, jobId) }
      for (const [id, state] of Object.entries(this.getSnapshot().documents)) {
        this.followUnfiltered(id)
        const source = this.source(id)
        if (this.reads.get(id)?.source !== source) {
          this.reads.delete(id)
          this.lastReads.delete(id)
        }
        if (!state.stepsSource || state.stepsSource === source) continue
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
    const state = this.get(id)
    return !!source && state?.stepsSource === source && !!state.stepsFor
  }

  get(id: string): JobHistoryState | undefined { return this.getSnapshot().documents[id] }
  handle(id: string): LiveHandle | undefined { return this.views.get(id)?.handle }
  available(): boolean { return !!this.options.live }

  /** Opens the view of `jobId` the first time the header or the section needs it (again for another job id: a re-created job). */
  attach(id: string, jobId: string): void {
    const live = this.options.live, job = jobId.toLowerCase()
    if (!live || this.disposed || this.views.get(id)?.jobId === job) return
    // Another job (a re-created one): its view and what it read go, so nothing of the old job shows while this one waits for a connection.
    if (this.views.has(id)) {
      this.views.get(id)!.stop()
      this.views.delete(id)
      this.endUnfiltered(id)
      this.reads.delete(id)
      this.lastReads.delete(id)
      this.argsDirty.delete(id)
      this.lastAllSampleAt.delete(id)
      this.settling.delete(id)
      this.put(id, fresh(job))
    }
    const connectionId = this.options.connectionOf(id)
    if (!connectionId) { this.pending.set(id, job); return }
    this.pending.delete(id)
    let ended = false
    const owner = this.owner('agent-job-history:' + id, id, () => ended)
    this.put(id, fresh(job))
    const handle = live.open({ connectionId, source: agentHistorySource, args: jobHistoryArgs(job), probes: [{ probe: agentHistoryProbe, intervalMs: historySpec.intervalMs.default }] }, owner)
    const ticks = handle.onTick(({ tick }) => {
      // While All is read beside Failed, only that view's samples can list the run.
      const sampled = () => { const all = this.unfilteredViews.get(id); if (!all || all.handle.getSnapshot().status === 'ended') this.options.sampled?.(id) }
      const sample = tick.samples.find(item => item.probe === agentHistoryProbe)
      if (!sample) { sampled(); return }
      // The live handle retains tables across restarts. Only a fresh step sample can verify the old message.
      if (this.get(id)?.loaded && !this.lastReads.has(id)
        && (sample.resorted || !sample.tables?.some(table => table.table === 1)
          || tick.errors?.some(error => error.probe === agentHistoryProbe && (!error.tables || error.tables.includes(1))))) return
      void this.read(id, sample.tables?.map(entry => entry.table), freshStartEvidence(tick, sample)).then(sampled).catch(onUnexpectedError)
    })
    this.views.set(id, { jobId: job, handle, stop: () => { ended = true; ticks.dispose(); handle.dispose() } })
    this.followUnfiltered(id)
  }
  private owner(key: string, id: string, closed: () => boolean): LiveOwner {
    return {
      key, visible: () => this.options.visible(id), connectionId: () => this.options.connectionOf(id), closed,
      connectionGeneration: () => {
        const current = this.options.connectionOf(id)
        return current ? this.options.generationOf?.(current) : undefined
      },
      subscribe: listener => this.options.subscribe(listener)
    }
  }

  /** Opens the second view while Failed hides the run the header waits for, and ends it with the wait. */
  private followUnfiltered(id: string): void {
    const state = this.get(id), connectionId = this.options.connectionOf(id), live = this.options.live
    if (this.disposed || !live || !connectionId || !state?.failedOnly || !this.views.has(id) || !this.options.unfiltered?.(id)) { this.endUnfiltered(id); return }
    if (this.unfilteredViews.has(id)) return
    let ended = false
    const handle = live.open({ connectionId, source: agentHistorySource, args: jobHistoryArgs(state.jobId), probes: [{ probe: agentHistoryProbe, intervalMs: historySpec.intervalMs.default }] },
      this.owner('agent-job-history-all:' + id, id, () => ended))
    const ticks = handle.onTick(({ tick }) => {
      const read = tick.samples.some(item => item.probe === agentHistoryProbe) ? this.readUnfiltered(id, handle) : Promise.resolve()
      void read.then(() => { if (this.unfilteredViews.get(id)?.handle === handle) this.options.sampled?.(id) }).catch(onUnexpectedError)
    })
    this.unfilteredViews.set(id, { handle, stop: () => { ended = true; ticks.dispose(); handle.dispose() } })
  }
  private endUnfiltered(id: string): void {
    const view = this.unfilteredViews.get(id)
    if (!view) return
    this.unfilteredViews.delete(id)
    view.stop()
  }
  private async readUnfiltered(id: string, handle: LiveHandle): Promise<void> {
    const before = this.get(id)
    if (!before) return
    let read: CellsRead
    try { read = await cells(handle.table(agentHistoryProbe, 0), 0, windowReadLimit(before.window)) } catch (error) {
      if (!isTransientResultError(error)) onUnexpectedError(error)
      return
    }
    const state = this.get(id)
    if (!state?.failedOnly || this.unfilteredViews.get(id)?.handle !== handle) return
    const runs = reuseRuns(read.rows.map(cell => runOf(cell)).filter((run): run is JobHistoryRun => !!run), state.runs, state.spark), now = Date.now()
    this.lastAllSampleAt.set(id, now)
    this.patch(id, { spark: sameRuns(runs, state.spark) ? state.spark : runs, sparkMore: read.total > runs.length, sparkSampledAt: now, sparkHasNewerFailure: undefined })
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
    const nextRuns = failedOnly ? state.runs.filter(run => run.tone === 'error') : sliceHistoryWindow(state.spark, state.window)
    const nextSelected = nextRuns[0]?.key
    const keepSteps = sameRun(nextSelected, state.selected)
    const filtering = failedOnly && nextRuns.length === 0 && state.more ? true : undefined
    const sparkSampledAt = failedOnly ? (this.lastAllSampleAt.get(id) ?? state.sparkSampledAt) : state.sparkSampledAt
    this.patch(id, {
      failedOnly,
      filtering,
      pinned: false,
      runs: nextRuns,
      sparkSampledAt,
      sparkHasNewerFailure: failedOnly ? state.sparkHasNewerFailure : undefined,
      selected: nextSelected,
      ...keepSteps ? {} : { steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined }
    })
    this.settling.set(id, 0)
    this.sendArgs(id, 'filter')
    this.followUnfiltered(id)
  }
  /** Switches the Run History analytics window (`20`, `50`, `100`, `'all'`) and re-slices immediately; only re-reads when the held runs do not yet cover the new window. */
  setWindow(id: string, window: JobHistoryWindow): void {
    const state = this.get(id)
    if (!state || state.window === window) return
    const targetLimit = windowReadLimit(window)
    const covered = state.failedOnly
      ? (!state.more || state.runs.length >= targetLimit)
      : (!state.sparkMore || state.spark.length >= targetLimit)
    const nextRuns = !state.failedOnly && state.spark.length > 0 ? sliceHistoryWindow(state.spark, window) : undefined
    const visibleRuns = nextRuns ?? sliceHistoryWindow(state.runs, window)
    const nextMore = nextRuns ? (state.sparkMore || state.spark.length > nextRuns.length) : state.more
    const orphaned = covered && !!state.selected && !visibleRuns.some(run => sameRun(run.key, state.selected))
    const nextSelected = orphaned ? visibleRuns[0]?.key : state.selected
    this.patch(id, {
      window,
      ...(nextRuns ? { runs: nextRuns, more: nextMore } : {}),
      ...(orphaned ? {
        selected: nextSelected,
        pinned: false,
        steps: [],
        stepsFor: undefined,
        stepsCut: undefined,
        step: undefined,
        message: undefined,
        notice: undefined
      } : {})
    })
    if (orphaned) this.sendArgs(id, 'run')
    // A local window change must not promote a retained table to a sample from a reconnected server.
    if (state.loaded && !covered && this.lastReads.has(id) && this.source(id)) void this.read(id).catch(onUnexpectedError)
  }
  /** Selects a run clicked in the Duration Bar Chart: if Failed-only is active and that run isn't listed, switches to All first. */
  selectRunFromChart(id: string, key: HistoryRunKey): void {
    const state = this.get(id)
    if (!state) return
    const inCurrent = state.runs.some(run => sameRun(run.key, key))
    if (!inCurrent && state.failedOnly) {
      this.patch(id, {
        failedOnly: false,
        filtering: undefined,
        sparkHasNewerFailure: undefined,
        runs: sliceHistoryWindow(state.spark, state.window),
        selected: key,
        pinned: true,
        steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined
      })
      this.settling.set(id, 0)
      this.sendArgs(id, 'filter')
      this.followUnfiltered(id)
      return
    }
    this.selectRun(id, key)
  }
  /** The person picks a run: it stays selected while it is listed. */
  selectRun(id: string, key: HistoryRunKey): void {
    const state = this.get(id)
    if (!state) return
    if (sameRun(state.selected, key)) { if (!state.pinned) this.patch(id, { pinned: true }); return }
    this.patch(id, { selected: key, pinned: true, steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined })
    this.sendArgs(id, 'run')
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
    this.sendArgs(id, 'run')
  }
  /** Shows a row's whole message in the detail. */
  selectStep(id: string, instance: number): void {
    const state = this.get(id)
    const row = state?.steps.find(step => step.instance === instance)
    if (!state || !row || state.step === instance) return
    this.patch(id, { step: instance, message: undefined, notice: undefined })
    void this.readMessage(id, row).catch(onUnexpectedError)
  }
  /** The step (its draft key) of the row the run chose, which Flow's Run stands on until the person picks a step. */
  flowStep(id: string): string | undefined {
    const state = this.get(id)
    if (!state?.selected) return undefined
    if (state.step !== undefined && state.stepsFor === historyRunKeyText(state.selected)) return this.options.flowSteps?.keyOf(id, state.steps, state.step)
    return state.held && this.options.flowSteps?.keyOf(id, state.held.rows, state.held.instance)
  }
  /** The list goes to the graph's step: a row of that step already chosen stays, else its last row, else none. */
  showFlowStep(id: string, key: string): void {
    const state = this.get(id)
    if (!state?.selected || state.stepsFor !== historyRunKeyText(state.selected)) return
    const row = this.rowOfStep(id, state.steps, state.step, key)
    if (row) this.selectStep(id, row.instance)
    else if (state.step !== undefined) this.patch(id, { step: undefined, message: undefined, notice: undefined })
  }
  private rowOfStep(id: string, rows: readonly JobHistoryStep[], instance: number | undefined, key: string): JobHistoryStep | undefined {
    const flow = this.options.flowSteps, same = rows.find(row => row.instance === instance)
    return same && flow?.keyOf(id, rows, same.instance) === key ? same : flow?.rowOf(id, rows, key)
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
    this.endUnfiltered(id)
    this.pending.delete(id)
    this.reads.delete(id)
    this.lastReads.delete(id)
    this.argsDirty.delete(id)
    this.lastAllSampleAt.delete(id)
    this.settling.delete(id)
    if (this.get(id)) this.publish({ documents: Object.fromEntries(Object.entries(this.getSnapshot().documents).filter(([key]) => key !== id)) })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.pending.clear()
    this.reads.clear()
    this.lastReads.clear()
    this.argsDirty.clear()
    this.lastAllSampleAt.clear()
    for (const view of [...this.views.values(), ...this.unfilteredViews.values()]) view.stop()
    this.views.clear()
    this.unfilteredViews.clear()
    this.clearListeners()
  }

  // --- Reading the samples ---------------------------------------------------------------------------------------------

  private sendArgs(id: string, reason: 'run' | 'filter' = 'run'): void {
    const state = this.get(id), view = this.views.get(id)
    if (!state || !view) return
    const prev = this.argsDirty.get(id)
    this.argsDirty.set(id, { reason: reason === 'filter' || prev?.reason === 'filter' ? 'filter' : 'run', seq: ++this.argsSeq })
    // Set while disconnected too (a reconnect subscribes with them); live views recompute/reread from setArgs, and ended/dormant ones restart.
    view.handle.setArgs(jobHistoryArgs(state.jobId, { failedOnly: state.failedOnly, ...state.selected ? { run: state.selected } : {} }))
    if (this.options.connectionOf(id)) {
      const status = view.handle.getSnapshot().status
      if (status === 'ended' || status === 'dormant') view.handle.refresh()
    }
  }

  /** After each sample: reads only tables whose snapshot/revision/limit or filter changed; skips re-rendering unchanged live ticks by preserving snapshot identity. */
  private async read(id: string, changedTableIndices?: readonly number[], fresh = false): Promise<void> {
    const handle = this.views.get(id)?.handle
    const before = this.get(id)
    if (!handle || !before) return
    const runLimit = windowReadLimit(before.window)
    const [runTable, stepTable, usualTable] = [handle.table(agentHistoryProbe, 0), handle.table(agentHistoryProbe, 1), handle.table(agentHistoryProbe, 3)]
    const last = this.lastReads.get(id)
    const dirty = this.argsDirty.get(id)
    const settlingBefore = this.settling.get(id)
    const changedTables = changedTableIndices?.length ? new Set(changedTableIndices) : undefined
    const stepsSource = this.source(id)

    const needRuns = !last || !before.loaded || runLimit > last.runLimit || !!changedTables?.has(0) || runTable !== last.runTable || runTable?.revision !== last.runRevision || dirty?.reason === 'filter' || settlingBefore !== undefined
    const needSteps = !last || !before.loaded || !!changedTables?.has(1) || stepTable !== last.stepTable || stepTable?.revision !== last.stepRevision || dirty !== undefined
    const needUsual = !last || !before.loaded || !!changedTables?.has(3) || usualTable !== last.usualTable || usualTable?.revision !== last.usualRevision

    if (!needRuns && !needSteps && !needUsual) {
      // Non-table or same-revision tick: record the All sample time so switching to Failed later reports the latest sample without re-reading or re-rendering now.
      if (!before.failedOnly && settlingBefore === undefined) this.lastAllSampleAt.set(id, Date.now())
      return
    }

    // A window change can read retained rows. Only a fresh, unfiltered list can prove a start completed.
    const connectionId = this.options.connectionOf(id)
    const args = handle.argsState?.(agentHistoryProbe)
    const unfiltered = () => !this.get(id)?.failedOnly && !this.settling.has(id)
    const completed = fresh && needRuns && runTable && !runTable.descriptor.truncated && connectionId && unfiltered() && (!args || args.seq === args.appliedSeq)
      && this.options.completions?.(connectionId)
    const read = { source: stepsSource }
    this.reads.set(id, read)

    let runCells: CellsRead, stepCells: CellsRead, usualCells: CellsRead
    try {
      [runCells, stepCells, usualCells] = await Promise.all([
        needRuns ? cells(runTable, 0, runLimit) : Promise.resolve(last!.runCells),
        needSteps ? cells(stepTable, 1, jobHistoryLimits.messageRows) : Promise.resolve(last!.stepCells),
        needUsual ? cells(usualTable, 3, historySpec.tables![3].rowCap ?? 1001) : Promise.resolve(last!.usualCells)
      ])
    } catch (error) {
      if (this.reads.get(id) !== read || this.disposed || isTransientResultError(error)) return
      onUnexpectedError(error)
      return
    }
    const state = this.get(id)
    if (this.reads.get(id) !== read || this.views.get(id)?.handle !== handle || !state || this.disposed || stepsSource !== this.source(id)) return
    if (dirty && this.argsDirty.get(id)?.seq === dirty.seq) this.argsDirty.delete(id)
    this.lastReads.set(id, {
      runTable, runRevision: runTable?.revision, runLimit, runCells,
      stepTable, stepRevision: stepTable?.revision, stepCells,
      usualTable, usualRevision: usualTable?.revision, usualCells
    })
    const parsedRuns = runCells.rows.map(cell => runOf(cell)).filter((run): run is JobHistoryRun => !!run)
    if (completed && unfiltered() && connectionId === this.options.connectionOf(id)
      && handle.argsState?.(agentHistoryProbe)?.seq === args?.seq
      && !runCells.incomplete && parsedRuns.length === runCells.rows.length) {
      const active = parsedRuns.some(run => run.key.job === state.jobId && runIsInProgress(run))
      const latest = parsedRuns.find(run => run.key.job === state.jobId)
      // A retry, an orphaned step and history while Agent XPs are off cannot prove completion.
      if (latest && terminalOutcomes.has(latest.outcome)) completed(state.jobId, latest.started, active)
    }
    // Reuse existing JobHistoryRun objects per key when fields match so a single new/changed run under All only re-renders changed HistoryRunRow items.
    const allRuns = reuseRuns(parsedRuns, state.runs, state.spark)
    const slicedRuns = sliceHistoryWindow(allRuns, state.window)
    // After a change of filter: under Failed, a run that did not fail is from a sample taken before, so it is dropped. Under All, the
    // unfiltered analytics snapshot waits for a sample with a run that did not fail, or the second one, since only failed runs may be from before.
    let sparkReady = !state.failedOnly
    const settling = this.settling.get(id)
    if (settling !== undefined) {
      const unfailed = allRuns.some(run => run.tone !== 'error')
      if (state.failedOnly && unfailed) return
      if (state.failedOnly || unfailed || settling >= 1) this.settling.delete(id)
      else { this.settling.set(id, settling + 1); sparkReady = false }
    }
    const rawSteps = stepCells.rows.map(cell => stepOf(cell))
    const rawUsual = usualOf(usualCells.rows)
    // Preserve array/object identity when a live tick brings identical rows so unchanged ticks trigger zero React re-renders.
    const runs = sameRuns(slicedRuns, state.runs) ? state.runs : slicedRuns
    const sparkChanged = sparkReady && (!sameRuns(allRuns, state.spark) || state.sparkSampledAt === undefined)
    const spark = sparkReady ? (sameRuns(allRuns, state.spark) ? state.spark : allRuns) : state.spark
    const sparkMore = sparkReady ? runCells.total > allRuns.length : state.sparkMore
    const sampledNow = sparkReady ? Date.now() : undefined
    if (sampledNow !== undefined) this.lastAllSampleAt.set(id, sampledNow)
    const sparkSampledAt = sparkReady ? (sparkChanged ? sampledNow : state.sparkSampledAt) : state.sparkSampledAt
    const sparkKeys = state.failedOnly ? new Set(spark.map(item => historyRunKeyText(item.key))) : undefined
    const newestSpark = state.failedOnly ? spark.reduce((max, item) => Math.max(max, item.key.instance), 0) : 0
    const sparkHasNewerFailure = state.failedOnly && sparkKeys
      ? runs.some(run => !sparkKeys.has(historyRunKeyText(run.key)) && (spark.length === 0 || run.key.instance > newestSpark))
      : undefined
    const steps = sameSteps(rawSteps, state.steps) ? state.steps : rawSteps
    const usual = sameUsual(rawUsual, state.usual) ? state.usual : rawUsual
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
    // A step picked in Flow's Run keeps every run on it: its row, or none until it has one. Only without a pick is it the failed step's.
    const picked = this.options.flowSteps?.picked(id)
    const chosen = picked?.key !== undefined ? this.rowOfStep(id, steps, state.step, picked.key)
      : steps.find(step => step.instance === state.step) ?? (picked ? undefined : failedStep(steps))
    const replaced = state.stepsSource !== stepsSource || previous?.instance !== chosen?.instance || previous?.stepId !== chosen?.stepId
      || previous?.started !== chosen?.started || previous?.message !== chosen?.message
    const selection = replaced ? { step: chosen?.instance, message: undefined, notice: undefined } : {}
    // A cut list may miss a later failure, so it names no step.
    const failedAt = ownRows && stepsFor && stepCells.total <= steps.length ? failedStep(steps)?.stepId : undefined
    const next: Partial<JobHistoryState> = {
      ...failedAt !== undefined && state.failedSteps?.[stepsFor!] !== failedAt ? { failedSteps: { ...state.failedSteps, [stepsFor!]: failedAt } } : {},
      runs, more: runCells.total > runs.length, loaded: true, filtering: undefined, usual, pinned: keep,
      ...sparkReady ? { spark, sparkMore, sparkSampledAt, sparkHasNewerFailure: undefined } : { sparkHasNewerFailure },
      ...changed ? { selected, steps: [], stepsFor: undefined, stepsCut: undefined, step: undefined, message: undefined, notice: undefined }
        : ownRows ? { steps, stepsFor, stepsSource, stepsCut: stepCells.total > steps.length
          || !!stepCells.incomplete || !!stepTable?.descriptor.truncated, ...selection } : {}
    }
    this.patch(id, next)
    if (changed) { this.sendArgs(id, 'run'); return }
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
      || latest.stepsFor !== state.stepsFor || latest.stepsSource !== state.stepsSource || !this.hasCurrentRows(id)) return
    if (latest.steps.some(step => step.instance === row.instance && step.stepId === row.stepId && step.started === row.started && step.message === row.message))
      this.patch(id, { message })
  }

  private put(id: string, state: JobHistoryState): void { this.publish({ documents: { ...this.getSnapshot().documents, [id]: state } }) }
  private patch(id: string, patch: Partial<JobHistoryState>): void {
    const state = this.get(id)
    if (!state) return
    let dirty = false
    for (const key of Object.keys(patch) as (keyof JobHistoryState)[]) {
      if (!Object.is(state[key], patch[key])) { dirty = true; break }
    }
    if (!dirty) return
    const next = { ...state, ...patch }
    if (sameRun(state.selected, next.selected)) { this.put(id, next.held && next.step !== undefined ? { ...next, held: undefined } : next); return }
    this.put(id, { ...next, held: state.step === undefined ? state.held : { rows: state.steps, instance: state.step } })
  }
}

/** How many runs to read from the live table for `window`: bounded to max(window, listRuns) unless All is selected. */
export const windowReadLimit = (window: JobHistoryWindow): number =>
  window === 'all' ? jobHistoryLimits.maxRuns : Math.max(window, jobHistoryLimits.listRuns)

type CellsRead = Awaited<ReturnType<typeof cells>>
interface LastHistoryRead {
  readonly runTable: LiveTable | undefined
  readonly runRevision: number | undefined
  readonly runLimit: number
  readonly runCells: CellsRead
  readonly stepTable: LiveTable | undefined
  readonly stepRevision: number | undefined
  readonly stepCells: CellsRead
  readonly usualTable: LiveTable | undefined
  readonly usualRevision: number | undefined
  readonly usualCells: CellsRead
}

function sameRunItem(x: JobHistoryRun, y: JobHistoryRun): boolean {
  return x === y || (
    x.key.instance === y.key.instance
    && x.key.job === y.key.job
    && x.started === y.started
    && x.outcome === y.outcome
    && x.seconds === y.seconds
    && x.duration === y.duration
    && x.message === y.message
    && x.tone === y.tone
  )
}

function reuseRuns(next: readonly JobHistoryRun[], runs: readonly JobHistoryRun[], spark: readonly JobHistoryRun[]): readonly JobHistoryRun[] {
  if (next.length === 0 || (runs.length === 0 && spark.length === 0)) return next
  const prevByKey = new Map<string, JobHistoryRun>()
  for (const item of spark) prevByKey.set(historyRunKeyText(item.key), item)
  for (const item of runs) prevByKey.set(historyRunKeyText(item.key), item)
  return next.map(item => {
    const prev = prevByKey.get(historyRunKeyText(item.key))
    return prev && sameRunItem(prev, item) ? prev : item
  })
}

function sameRuns(a: readonly JobHistoryRun[], b: readonly JobHistoryRun[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameRunItem(a[i]!, b[i]!)) return false
  }
  return true
}

function sameSteps(a: readonly JobHistoryStep[], b: readonly JobHistoryStep[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.instance !== y.instance || x.stepId !== y.stepId || x.name !== y.name || x.outcome !== y.outcome || x.started !== y.started || x.seconds !== y.seconds || x.duration !== y.duration || x.retries !== y.retries || x.message !== y.message || x.tone !== y.tone) {
      return false
    }
  }
  return true
}

function sameUsual(a: JobUsual | undefined, b: JobUsual | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.job !== b.job || a.runs !== b.runs) return false
  const aKeys = Object.keys(a.bySteps), bKeys = Object.keys(b.bySteps)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) if (a.bySteps[Number(key)] !== b.bySteps[Number(key)]) return false
  return true
}

const fresh = (jobId: string): JobHistoryState => ({ jobId, failedOnly: false, window: 50, runs: [], more: false, spark: [], sparkMore: false, loaded: false, pinned: false, steps: [] })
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
const terminalOutcomes = new Set(runStatuses.filter(status => [0, 1, 3].includes(status.code)).map(status => status.label))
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
