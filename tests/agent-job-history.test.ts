import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { uncategorizedCategory } from '../src/shared/actions/agent-job'
import { agentLimits } from '../src/shared/agent/catalog'
import { agentHistoryArgsSchema } from '../src/shared/agent/history'
import {
  computeJobHistoryAnalytics, durationSeconds, durationText, durationWords, elapsedSeconds, failedStep, invokedBy, jobHistoryArgs, lastStepOf, runningSteps, runProgress, runSummary, ssisExecutionId,
  type JobHistoryRun, type JobHistoryStep
} from '../src/shared/agent/job-history'
import { liveProbes } from '../src/shared/live/catalog'
import { jobLastRun, jobLastRunDuration, jobLive } from '../src/renderer/src/agent/JobDocumentService'
import { JobHistoryService, jobHistoryText } from '../src/renderer/src/agent/JobHistoryService'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import { fakeLive, type FakeLiveHandle } from './fixtures/live-handle'

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const job = '11111111-1111-1111-1111-111111111111'
const run = (instance: number, patch: Partial<JobHistoryRun> = {}): JobHistoryRun =>
  ({ key: { job, instance }, started: `2026-11-${String(instance).padStart(2, '0')} 02:30:00`, outcome: 'Succeeded', seconds: 60, duration: '00:01:00', message: 'The job succeeded.', tone: 'success', ...patch })
const step = (instance: number, stepId: number, patch: Partial<JobHistoryStep> = {}): JobHistoryStep =>
  ({ instance, stepId, name: `Step ${stepId}`, outcome: 'Succeeded', started: '2026-11-15 02:30:00', seconds: 10, duration: '00:00:10', retries: 0, message: 'ok', tone: 'success', ...patch })

describe("the job document's History rules", () => {
  it('asks agent.history for one job with its usual durations, which main and the backend both refuse for several jobs', () => {
    expect(jobHistoryArgs(job.toUpperCase())).toEqual({ jobs: [job], usual: true })
    expect(jobHistoryArgs(job, { failedOnly: true, run: { job: job.toUpperCase(), instance: 7 } })).toEqual({ jobs: [job], usual: true, outcome: 'failed', run: { job, instance: 7 } })
    expect(agentHistoryArgsSchema.safeParse(jobHistoryArgs(job)).success).toBe(true)
    for (const refused of [{ usual: true }, { jobs: [], usual: true }, { jobs: [job, '22222222-2222-2222-2222-222222222222'], usual: true }, { jobs: [job], usual: false }])
      expect(agentHistoryArgsSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(false)
    const usual = liveProbes['agent.history.list'].tables![3]
    expect(usual.id).toBe('usual')
    expect(usual.columns.map(column => column.id)).toEqual(['usualStep', 'usualSeconds', 'usualRuns'])
  })
  it('reads durations as SSMS writes them and says the usual time in words', () => {
    expect(durationSeconds('00:18:42')).toBe(1122)
    expect(durationSeconds('123:00:01')).toBe(442801)
    for (const text of ['', '1:00:00', '00:60:00', 'x', undefined]) expect(durationSeconds(text), String(text)).toBeUndefined()
    expect(durationText(1122)).toBe('00:18:42')
    expect(durationText(442801)).toBe('123:00:01')
    expect([durationWords(42), durationWords(1080), durationWords(3600), durationWords(3900)]).toEqual(['42 s', '18 min', '1 h', '1 h 5 min'])
  })
  it("reads who invoked a run and its last step from msdb's outcome message, and the SSIS execution a step's message names", () => {
    const message = 'The job failed.  The Job was invoked by Schedule 4 (Nightly 02:30).  The last step to run was step 3 (Merge facts).'
    expect(invokedBy(message)).toBe('Schedule 4 (Nightly 02:30)')
    expect(invokedBy('The job succeeded.  The Job was invoked by User CONTOSO\\dana.  The last step to run was step 1 (a.b).')).toBe('User CONTOSO\\dana')
    expect(invokedBy('ok')).toBeUndefined()
    expect(lastStepOf(message)).toEqual({ id: 3, name: 'Merge facts' })
    // Agent names the last step that ran, which a jump on failure makes another step than the one that failed.
    const failed = run(1, { outcome: 'Failed', tone: 'error', message })
    expect(runSummary(failed)).toBe('Failed, last ran step 3')
    expect(runSummary(failed, 2)).toBe('Failed at step 2')
    expect(computeJobHistoryAnalytics([failed], 20, { [`${job}:1`]: 2 }).bars[0]!.label).toContain('Failed at step 2')
    expect(runSummary(run(1))).toBe('Succeeded')
    const ssis = 'Executed as user: NT SERVICE\\SQLSERVERAGENT. Package execution on IS Server failed. Execution ID: 48213, Execution Status:4.  To view the details…'
    expect(ssisExecutionId(ssis)).toBe(48213)
    for (const unrelated of [
      'Arbitrary output. Execution ID: 48213',
      ssis + ' Execution ID: 48213', ssis + ' Execution ID: 1',
      ...['1.2', '-1', '2e3', '0', '9007199254740992', '1abc', '0003'].map(id => ssis.replace('48213', id))
    ]) expect(ssisExecutionId(unrelated)).toBeUndefined()
    expect(ssisExecutionId('Execution ID: 0')).toBeUndefined()
    expect(ssisExecutionId('The step succeeded.')).toBeUndefined()
  })
  it('computes oldest-first duration bars and outcome counts for ChartView (AG-10 & QOL-20)', () => {
    const runs = [run(5, { tone: 'running', outcome: 'In progress', seconds: undefined, duration: '' }), run(4, { seconds: 120, outcome: 'Failed', tone: 'error' }), run(3, { seconds: 60 }), run(2, { seconds: undefined })]
    const analytics = computeJobHistoryAnalytics(runs, 50)
    expect(analytics.bars.map(bar => [bar.key.instance, bar.seconds, bar.outcome])).toEqual([
      [2, undefined, 'succeeded'],
      [3, 60, 'succeeded'],
      [4, 120, 'failed'],
      [5, undefined, 'running']
    ])
    expect(analytics.top).toBe(120)
    expect(analytics.failed).toBe(1)
    expect(analytics.running).toBe(1)
    expect(computeJobHistoryAnalytics([], 50).bars).toEqual([])
  })
  it("opens a run's detail on its last failed step", () => {
    expect(failedStep([step(1, 0, { tone: 'error' }), step(2, 1, { tone: 'error' }), step(3, 2, { tone: 'error' }), step(4, 3)])?.instance).toBe(3)
    expect(failedStep([step(1, 0, { tone: 'error' }), step(2, 1)])).toBeUndefined()
  })
  it("lists each step's state while the job runs: done as its rows say, the current one executing, the rest waiting", () => {
    const steps = [{ id: 1, name: 'Check' }, { id: 2, name: 'Rebuild' }, { id: 3, name: 'Stats' }]
    const rows = [step(10, 1, { seconds: 120 }), step(11, 1, { outcome: 'Retry', tone: 'warning', seconds: 10 })]
    expect(runningSteps(steps, rows, 2, false, { bySteps: { 1: 125, 2: 690 }, job: 960, runs: 10 })).toEqual([
      { id: 1, name: 'Check', state: 'retry', label: 'Retry', seconds: 130, usual: 125 },
      { id: 2, name: 'Rebuild', state: 'executing', label: 'Executing', usual: 690 },
      { id: 3, name: 'Stats', state: 'waiting', label: 'Waiting' }
    ])
    expect(runningSteps(steps, [], 1, true)[0]).toMatchObject({ state: 'retrying', label: 'Between retries' })
    // Without this run's rows (another run selected, or Failed on) only the current step is known: the rest are never called Waiting.
    expect(runningSteps(steps, [], 2, false, undefined, false).map(item => item.state)).toEqual(['unknown', 'executing', 'unknown'])
  })
  it('times this run from the server clock against the usual time, never a guess', () => {
    expect(elapsedSeconds(20261122140900, 20261122142104)).toBe(724)
    expect(elapsedSeconds(20261122235959, 20261123000001)).toBe(2)
    expect(elapsedSeconds(undefined, 20261122142104)).toBeUndefined()
    expect(elapsedSeconds(20261122142104, 20261122140900)).toBeUndefined()
    expect(runProgress(724, 960)).toEqual({ share: 724 / 960, text: '00:12:04 elapsed · usual 00:16:00' })
    expect(runProgress(1200, 960)).toMatchObject({ share: 1, text: expect.stringContaining('longer than usual') })
    expect(runProgress(undefined, 960).share).toBeUndefined()
    expect(runProgress(30, undefined).text).toContain('no usual time')
  })
  it("takes the last run's outcome, start and duration from one run, never another one's duration", () => {
    const read = { model: { ...model, job: { ...model.job!, lastRun: '2026-11-20T02:30:00', lastOutcome: 0 } } }
    const history = { runs: [run(20, { duration: '00:07:00' })], spark: [] }
    expect(jobLastRun(read)).toEqual({ outcome: 0, started: 20261120023000 })
    expect(jobLastRunDuration(jobLastRun(read), history)).toBe('00:07:00')
    const live = { ...read, live: { running: false, lastOutcome: 1, lastRun: 20261121023000 } }
    expect(jobLastRun(live)).toEqual({ outcome: 1, started: 20261121023000 })
    expect(jobLastRunDuration(jobLastRun(live), history)).toBeUndefined()
    // Disconnected, the run last seen stays rather than the older one the job was read with.
    expect(jobLastRun({ ...read, lastSeen: { outcome: 1, started: 20261121023000 } })).toEqual({ outcome: 1, started: 20261121023000 })
  })
  it("keeps the run's start and the server's clock in the header's live state only while the job runs", () => {
    expect(jobLive({ status: 1, step: 2, steps: 4, started: 20261122140900 }, 20261122142104)).toEqual({ running: true, step: 2, steps: 4, retrying: false, started: 20261122140900, now: 20261122142104 })
    expect(jobLive({ status: 4, started: 20261122140900, lastOutcome: 1 }, 20261122142104)).toEqual({ running: false, lastOutcome: 1 })
    expect(jobLive({ status: 1 }, 20261122142104)).toEqual({ running: true, retrying: false })
  })
})

// --- The section's service against a fake live view ---------------------------------------------------------------------------

const model: AgentJobDocumentModel = {
  job: {
    jobId: job, name: 'Nightly load', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0,
    netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastRun: '2026-11-20T02:00:00', lastOutcome: 0
  },
  login: 'sa', sysadmin: true, platform: 'windows', categories: [uncategorizedCategory], owners: ['sa'], steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL' }, { id: 2, name: 'Load', subsystem: 'SSIS' }],
  alerts: [], alertsEditable: true, mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Ops' }
}

/** A table of the probe as a LiveTable stand-in: rows of cell texts in the catalogue's column order. */
function table(index: number, rows: Record<string, string>[]): LiveTable {
  const columns = liveProbes['agent.history.list'].tables![index].columns.map(column => column.id)
  const cells = rows.map(row => columns.map(column => row[column] ?? ''))
  return {
    handle: { getWindow: async (first: number, count: number) => { const slice = cells.slice(first, first + count); return { first, count: slice.length, colStart: 0, colEnd: columns.length, text: slice.flat(), flags: new Uint8Array(slice.length * columns.length) } } },
    descriptor: { rowsAvailable: rows.length, columns: columns.map(() => ({})) }
  } as unknown as LiveTable
}
const runRow = (instance: number, patch: Record<string, string> = {}) => ({
  runDate: `2026-11-${String(instance).padStart(2, '0')} 02:30:00`, runJob: 'Nightly load', runOutcome: 'Succeeded', runDuration: '00:01:00', runSteps: '2',
  runMessage: 'The job succeeded.  The Job was invoked by Schedule 4 (Nightly).  The last step to run was step 2 (Load).', runKey: `${job}:${instance}`, runJobId: job, runTone: '', ...patch
})
const stepRow = (instance: number, stepId: number, patch: Record<string, string> = {}) => ({
  stepId: String(stepId), stepName: stepId ? ['', 'Extract', 'Load'][stepId] : '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-20 02:30:00', stepDuration: '00:00:30',
  stepRetries: '0', stepMessage: 'ok', stepInstance: String(instance), stepJobId: job, stepTone: '', ...patch
})

function historyDelivery(current: () => FakeLiveHandle) {
  let seq = 0
  return async (tables: Record<number, LiveTable>, resorted = false) => {
    const handle = current()
    ++seq
    const updates = Object.entries(tables).map(([key, value]) => {
      const index = Number(key)
      handle.tables.set(`agent.history.list:${index}`, { ...value, probe: 'agent.history.list', index, mode: 'snapshot', revision: seq })
      return { table: index, descriptor: value.descriptor, revision: seq }
    })
    handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{
      probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000,
      ...updates.length ? { tables: updates } : {}, ...resorted ? { resorted: true as const } : {}
    }] })
    await settled()
  }
}

function opened() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: model, elapsedMs: 1 } }))
  const history = () => (fixture.live.handles as FakeLiveHandle[]).find(handle => handle.spec.source === 'agent.history')
  const deliver = historyDelivery(() => history()!)
  return { ...fixture, history, deliver }
}

describe("the job document's History section", () => {
  it('opens its view when it first shows, follows the newest run, and opens its failed step with the whole message', async () => {
    const { jobDocuments, history, deliver, api } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    // The job opens on General: History is read once for the header's duration and the usual time.
    expect(history()!.owner.visible()).toBe(true)
    jobDocuments.openHistory(id)
    jobDocuments.history.attach(id, job)
    jobDocuments.history.attach(id, job)
    const view = history()!
    expect(view.spec).toMatchObject({ connectionId: 'c1', source: 'agent.history', args: { jobs: [job], usual: true } })
    expect(view.owner.visible()).toBe(true)
    const failedMessage = 'The job failed.  The Job was invoked by User sa.  The last step to run was step 2 (Load).'
    await deliver({
      0: table(0, [runRow(20, { runOutcome: 'Failed', runTone: 'error', runMessage: failedMessage }), runRow(19)]),
      1: table(1, []), 3: table(3, [{ usualStep: '0', usualSeconds: '60', usualRuns: '1' }, { usualStep: '2', usualSeconds: '30', usualRuns: '1' }])
    })
    let state = jobDocuments.history.get(id)!
    expect(state).toMatchObject({ loaded: true, selected: { job, instance: 20 }, pinned: false, usual: { job: 60, bySteps: { 0: 60, 2: 30 }, runs: 1 } })
    expect(state.runs.map(item => [item.key.instance, item.seconds])).toEqual([[20, 60], [19, 60]])
    // The live table gives Succeeded no tone (as the backend sends it): the run still reads as a success.
    expect(state.runs.map(item => item.tone)).toEqual(['error', 'success'])
    expect(view.args.at(-1)).toEqual({ jobs: [job], usual: true, run: { job, instance: 20 } })
    // Live views recompute/reread directly from setArgs without queueing a redundant refresh.
    expect(view.refreshes).toBe(0)
    // The run's rows: a cut message is read whole through agent.historyMessage.
    const cut = 'Executed as user: sa. Execution ID: 48213, Execution Status:4. ' + 'x'.repeat(agentLimits.gridMessageChars)
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: cut + ' The step failed.', elapsedMs: 1 } })
    await deliver({ 1: table(1, [stepRow(20, 0, { stepMessage: failedMessage, stepOutcome: 'Failed', stepTone: 'error' }), stepRow(18, 1), stepRow(19, 2, { stepOutcome: 'Failed', stepTone: 'error', stepMessage: cut.slice(0, agentLimits.gridMessageChars - 1) + '…' })]) })
    state = jobDocuments.history.get(id)!
    expect(state).toMatchObject({ stepsFor: `${job}:20`, step: 19, message: { instance: 19, state: 'ready', text: cut + ' The step failed.' } })
    expect(api.agentHistoryMessage).toHaveBeenCalledWith({ connectionId: 'c1', requestId: expect.any(String), jobId: job, instanceId: 19, stepId: 2, runDate: 20261120 })
    expect(jobDocuments.history.messageText(id)).toBe(cut + ' The step failed.')
    await jobDocuments.history.copyMessage(id)
    expect(api.writeClipboardText).toHaveBeenLastCalledWith(cut + ' The step failed.')
    expect(jobDocuments.history.get(id)?.notice).toBe(jobHistoryText.copied)
    // A message the grid holds whole is shown without a read.
    api.agentHistoryMessage.mockClear()
    jobDocuments.history.selectStep(id, 18)
    await settled()
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
    expect(jobDocuments.history.messageText(id)).toBe('ok')
    // The step that failed is remembered for the runs list, which says it still once another run is chosen.
    expect(state.failedSteps).toEqual({ [`${job}:20`]: 2 })
    jobDocuments.history.selectRun(id, { job, instance: 19 })
    await deliver({ 1: table(1, [stepRow(15, 1)]) })
    expect(jobDocuments.history.get(id)?.failedSteps).toEqual({ [`${job}:20`]: 2 })
  })
  it('keeps a picked run and sends the Failed filter without opening Operations', async () => {
    const { jobDocuments, history, deliver, documents } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    jobDocuments.openHistory(id)
    jobDocuments.history.attach(id, job)
    await deliver({ 0: table(0, [runRow(20), runRow(19)]), 1: table(1, [stepRow(20, 0)]), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(20, 0)]) })
    expect(jobDocuments.history.get(id)?.stepsFor).toBe(`${job}:20`)
    jobDocuments.history.selectRun(id, { job, instance: 19 })
    // The newest run's rows go with the pick, so its outcome never shows under the picked run before that run's rows arrive.
    expect(jobDocuments.history.get(id)).toMatchObject({ steps: [], stepsFor: undefined })
    expect(history()!.args.at(-1)).toEqual({ jobs: [job], usual: true, run: { job, instance: 19 } })
    // A newer run arrives: the picked one stays selected; its rows from a sample taken before the pick are not taken as its own.
    await deliver({ 0: table(0, [runRow(21), runRow(20), runRow(19)]), 1: table(1, [stepRow(20, 0)]) })
    expect(jobDocuments.history.get(id)).toMatchObject({ selected: { instance: 19 }, pinned: true, steps: [] })
    await deliver({ 1: table(1, [stepRow(19, 0), stepRow(17, 1)]) })
    expect(jobDocuments.history.get(id)).toMatchObject({ stepsFor: `${job}:19`, step: undefined })
    expect(jobDocuments.history.get(id)?.steps.map(item => item.stepId)).toEqual([0, 1])
    jobDocuments.history.setFailedOnly(id, true)
    // H10: switching to Failed drops stale Succeeded selection instead of sending a Succeeded run under Failed.
    expect(history()!.args.at(-1)).toEqual({ jobs: [job], usual: true, outcome: 'failed' })
    expect(jobDocuments.history.get(id)?.runs).toEqual([])
    // With Failed on, the sparkline keeps the runs read with no filter; the picked run gone from the list, the newest is selected.
    await deliver({ 0: table(0, [runRow(18, { runOutcome: 'Failed', runTone: 'error' })]) })
    expect(jobDocuments.history.get(id)).toMatchObject({ selected: { instance: 18 }, pinned: false })
    expect(jobDocuments.history.get(id)?.spark.map(item => item.key.instance)).toEqual([21, 20, 19])
    expect(documents.active?.id).toBe(id)
  })
  it('says why the history cannot be read, and closes its view with the document', async () => {
    const { jobDocuments, history, documents } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    jobDocuments.openHistory(id)
    jobDocuments.history.attach(id, job)
    history()!.set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'denied' } as never })
    expect(jobDocuments.history.ended(id)).toEqual({ code: 'PERMISSION_DENIED', message: jobHistoryText.denied })
    documents.close(id)
    await settled()
    expect(history()!.disposed).toBe(true)
    expect(jobDocuments.history.get(id)).toBeUndefined()
  })
})

/** Delivers samples of the job's watched slot. */
function watchedTicks(live: { readonly handles: unknown }) {
  const watched = (live.handles as FakeLiveHandle[]).find(handle => handle.spec.source === 'agent.jobs')!
  let seq = 0
  return (sample: Partial<Record<'status' | 'step' | 'steps' | 'started' | 'lastOutcome' | 'lastRun', number>>) => {
    const fields = ['status', 'step', 'steps', 'started', 'lastOutcome', 'lastRun'] as const, metrics: (number | null)[] = Array.from({ length: 19 }, () => null)
    fields.forEach((field, index) => { metrics[index] = sample[field] ?? null })
    metrics[18] = 20261121023000 + ++seq
    watched.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, metrics: metrics as number[] }] })
  }
}

describe("the job document's watched state and History", () => {
  it('redraws for the server clock alone only while History shows, and reads History again when a step or the run ends', async () => {
    const { jobDocuments, history, live, deliver } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    jobDocuments.openHistory(id)
    // The read for the header, as the job opens, is done.
    await deliver({ 0: table(0, [runRow(20, { runDate: '2026-11-20 02:00:00' })]), 1: table(1, []), 3: table(3, []) })
    const watched = (live.handles as FakeLiveHandle[]).find(handle => handle.spec.source === 'agent.jobs')!
    const tick = (status: number, step: number, now: number) => {
      const metrics = Array.from({ length: 19 }, () => 0)
      metrics.splice(0, 4, status, step, 2, 20261122140900)
      metrics[18] = now
      watched.deliver({ type: 'live.tick', seq: now, sampledAt: now, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, metrics }] })
    }
    tick(1, 1, 20261122141000)
    expect(jobDocuments.get(id)?.live).toMatchObject({ running: true, step: 1, now: 20261122141000 })
    const refreshes = history()!.refreshes
    tick(1, 1, 20261122141002)
    expect(jobDocuments.get(id)?.live?.now).toBe(20261122141002)
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, collapsed: ['history'] })
    tick(1, 1, 20261122141004)
    expect(jobDocuments.get(id)?.live?.now).toBe(20261122141002)
    expect(history()!.refreshes).toBe(refreshes)
    // Hidden, a step change leaves History paused: it samples afresh when it shows again.
    tick(1, 2, 20261122141006)
    expect(jobDocuments.get(id)?.live).toMatchObject({ step: 2, now: 20261122141006 })
    expect(history()!.refreshes).toBe(refreshes)
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, collapsed: [] })
    tick(1, 3, 20261122141007)
    expect(history()!.refreshes).toBe(refreshes + 1)
    tick(4, 0, 20261122141008)
    expect(jobDocuments.get(id)?.live?.running).toBe(false)
    expect(history()!.refreshes).toBe(refreshes + 2)
  })
  it('reads the last run for the header as the job opens, though History is closed, then rests', async () => {
    const { jobDocuments, history, deliver } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    const last = jobLastRun(jobDocuments.get(id)!)
    expect(jobLastRunDuration(last, jobDocuments.history.get(id))).toBeUndefined()
    expect(history()!.owner.visible()).toBe(true)
    await deliver({ 0: table(0, [runRow(20, { runDate: '2026-11-20 02:00:00', runDuration: '00:01:07' })]), 1: table(1, []), 3: table(3, [{ usualStep: '0', usualSeconds: '60', usualRuns: '1' }]) })
    expect(jobLastRunDuration(last, jobDocuments.history.get(id))).toBe('00:01:07')
    expect(jobDocuments.history.get(id)!.usual!.job).toBe(60)
    expect(history()!.owner.visible()).toBe(false)
    // It runs again while its tab shows.
    jobDocuments.openHistory(id)
    expect(history()!.owner.visible()).toBe(true)
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, collapsed: ['history'] })
    expect(history()!.owner.visible()).toBe(false)
  })
  it('reads the run that just ended for the header though History is closed, then rests', async () => {
    const { jobDocuments, history, live, deliver, connections } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    jobDocuments.openHistory(id)
    jobDocuments.history.attach(id, job)
    const lists = { 0: table(0, [runRow(20)]), 1: table(1, []), 3: table(3, []) }
    for (let sample = 0; sample < 3; sample++) await deliver(lists)
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'general' })
    expect(history()!.owner.visible()).toBe(false)
    const tick = watchedTicks(live)
    tick({ status: 1, step: 1, steps: 2, started: 20261121023000, lastOutcome: 1, lastRun: 20261120023000 })
    expect(history()!.owner.visible()).toBe(false)
    const refreshes = history()!.refreshes
    tick({ status: 4, lastOutcome: 0, lastRun: 20261121023000 })
    // The outcome and the time are the new run's at once; its duration is not another run's meanwhile.
    expect(jobLastRun(jobDocuments.get(id)!)).toEqual({ outcome: 0, started: 20261121023000 })
    expect(jobLastRunDuration(jobLastRun(jobDocuments.get(id)!), jobDocuments.history.get(id))).toBeUndefined()
    expect(history()!.owner.visible()).toBe(true)
    expect(history()!.refreshes).toBe(refreshes + 1)
    await deliver({ ...lists, 0: table(0, [runRow(21, { runDuration: '00:00:33' }), runRow(20)]) })
    expect(jobLastRunDuration(jobLastRun(jobDocuments.get(id)!), jobDocuments.history.get(id))).toBe('00:00:33')
    expect(history()!.owner.visible()).toBe(false)
    // A run history never lists is not waited for forever.
    tick({ status: 4, lastOutcome: 1, lastRun: 20261122023000 })
    for (let sample = 0; sample < 3; sample++) { expect(history()!.owner.visible()).toBe(true); await deliver(lists) }
    expect(history()!.owner.visible()).toBe(false)
    connections.disconnected('c1')
    await settled()
    expect(jobDocuments.get(id)?.live).toBeUndefined()
    expect(jobLastRun(jobDocuments.get(id)!)).toEqual({ outcome: 1, started: 20261122023000 })
  })
  it('reads a run that ended while disconnected, and looks again for one it did not find on Reload', async () => {
    const { jobDocuments, history, live, deliver, connections, connect } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    const first = runRow(20, { runDate: '2026-11-20 02:00:00' }), lists = { 0: table(0, [first]), 1: table(1, []), 3: table(3, []) }
    const duration = () => jobLastRunDuration(jobLastRun(jobDocuments.get(id)!), jobDocuments.history.get(id))
    await deliver(lists)
    const tick = watchedTicks(live)
    tick({ status: 4, lastOutcome: 0, lastRun: 20261120020000 })
    // A run already read asks for nothing.
    expect([duration(), history()!.owner.visible()]).toEqual(['00:01:00', false])
    connections.disconnected('c1')
    await settled()
    connect(connectionInfo('c1', 2))
    await settled()
    tick({ status: 4, lastOutcome: 1, lastRun: 20261121023000 })
    expect(jobLastRun(jobDocuments.get(id)!)).toEqual({ outcome: 1, started: 20261121023000 })
    expect([duration(), !!jobDocuments.get(id)!.lastRunReads, history()!.owner.visible()]).toEqual([undefined, true, true])
    // Its row is late: the wait ends without it, and Reload looks again.
    for (let sample = 0; sample < 3; sample++) await deliver(lists)
    expect(history()!.owner.visible()).toBe(false)
    jobDocuments.reload(id)
    await settled()
    expect(history()!.owner.visible()).toBe(true)
    await deliver({ ...lists, 0: table(0, [runRow(21, { runDuration: '00:00:33' }), first]) })
    expect([duration(), history()!.owner.visible()]).toEqual(['00:00:33', false])
    jobDocuments.reload(id)
    await settled()
    expect(history()!.owner.visible()).toBe(false)
  })
  it('still reads the usual time of a job that is already running when it opens', async () => {
    const { jobDocuments, history, live, deliver } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    watchedTicks(live)({ status: 1, step: 1, steps: 2, started: 20261121023000, lastOutcome: 0, lastRun: 20261120020000 })
    expect(jobDocuments.get(id)!.live!.running).toBe(true)
    expect(history()!.owner.visible()).toBe(true)
    await deliver({ 0: table(0, [runRow(20, { runDate: '2026-11-20 02:00:00' })]), 1: table(1, []), 3: table(3, [{ usualStep: '0', usualSeconds: '60', usualRuns: '1' }]) })
    expect(jobDocuments.history.get(id)!.usual!.job).toBe(60)
    expect(history()!.owner.visible()).toBe(false)
  })
  it('finds the run that just succeeded while History lists only failed runs, without changing the list', async () => {
    const { jobDocuments, history, live, deliver } = opened()
    const id = jobDocuments.openJob('c1', 'Nightly load')
    await settled()
    const failed = runRow(20, { runDate: '2026-11-20 02:00:00', runOutcome: 'Failed', runTone: 'error' })
    await deliver({ 0: table(0, [failed]), 1: table(1, []), 3: table(3, []) })
    jobDocuments.history.setFailedOnly(id, true)
    await deliver({ 0: table(0, [failed]) })
    const all = () => (live.handles as FakeLiveHandle[]).filter(handle => handle.spec.source === 'agent.history' && handle !== history())
    const tick = watchedTicks(live)
    tick({ status: 1, step: 1, steps: 2, started: 20261121023000, lastOutcome: 0, lastRun: 20261120020000 })
    expect(all()).toEqual([])
    tick({ status: 4, lastOutcome: 1, lastRun: 20261121023000 })
    expect(all().map(view => [view.spec.args, view.owner.visible(), view.disposed])).toEqual([[{ jobs: [job], usual: true }, true, false]])
    // Failed's own samples cannot hold the run, so they do not end the wait.
    for (let sample = 0; sample < 4; sample++) await deliver({ 0: table(0, [failed]) })
    expect(jobDocuments.get(id)!.lastRunReads).toBe(3)
    await historyDelivery(() => all()[0]!)({ 0: table(0, [runRow(21, { runDuration: '00:00:33' }), failed]), 1: table(1, []), 3: table(3, []) })
    expect(jobLastRunDuration(jobLastRun(jobDocuments.get(id)!), jobDocuments.history.get(id))).toBe('00:00:33')
    expect(jobDocuments.history.get(id)).toMatchObject({ failedOnly: true, runs: [{ key: { instance: 20 } }], spark: [{ key: { instance: 21 } }, { key: { instance: 20 } }] })
    expect([all().map(view => view.disposed), history()!.owner.visible()]).toEqual([[true], false])
    // Choosing All while it waits needs no second view, nor does a run that failed.
    tick({ status: 4, lastOutcome: 1, lastRun: 20261122023000 })
    expect(all().map(view => view.disposed)).toEqual([true, false])
    jobDocuments.history.setFailedOnly(id, false)
    expect(all().map(view => view.disposed)).toEqual([true, true])
    jobDocuments.history.setFailedOnly(id, true)
    tick({ status: 4, lastOutcome: 0, lastRun: 20261123023000 })
    expect(all().map(view => view.disposed)).toEqual([true, true, true])
    // Neither does a bar of the chart, whose run Failed hides: it chooses All.
    tick({ status: 4, lastOutcome: 1, lastRun: 20261124023000 })
    expect(all().map(view => view.disposed)).toEqual([true, true, true, false])
    jobDocuments.history.selectRunFromChart(id, jobDocuments.history.get(id)!.spark.find(run => run.key.instance === 21)!.key)
    expect(jobDocuments.history.get(id)).toMatchObject({ failedOnly: false, selected: { instance: 21 } })
    expect(all().map(view => view.disposed)).toEqual([true, true, true, true])
    jobDocuments.history.closed(id)
    expect(all().every(view => view.disposed)).toBe(true)
  })
  it('ends the second view with the document, and with the service', async () => {
    for (const end of ['close', 'closed', 'dispose'] as const) {
      const { jobDocuments, live, deliver, documents } = opened()
      const id = jobDocuments.openJob('c1', 'Nightly load')
      await settled()
      await deliver({ 0: table(0, [runRow(20, { runDate: '2026-11-20 02:00:00' })]), 1: table(1, []), 3: table(3, []) })
      jobDocuments.history.setFailedOnly(id, true)
      watchedTicks(live)({ status: 4, lastOutcome: 1, lastRun: 20261121023000 })
      const views = () => (live.handles as FakeLiveHandle[]).filter(handle => handle.spec.source === 'agent.history').map(handle => handle.disposed)
      expect(views(), end).toEqual([false, false])
      // Closing the tab ends it by the lost connection already; the service's own end does not depend on that.
      if (end === 'close') documents.close(id)
      else if (end === 'closed') jobDocuments.history.closed(id)
      else jobDocuments.history.dispose()
      await settled()
      expect(views(), end).toEqual([true, true])
    }
  })
})

describe("the History section's service on its own", () => {
  function service(completed = vi.fn()) {
    const live = fakeLive(), listeners = new Set<() => void>()
    let connection: string | undefined
    let generation = 1
    const api = { agentHistoryMessage: vi.fn(), writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined })) }
    const history = new JobHistoryService({
      completions: () => completed,
      api, live, connectionOf: () => connection, generationOf: () => generation, visible: () => true, newId: () => 'r1',
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) }
    })
    cleanups.push(() => history.dispose())
    const connect = (id: string | undefined, nextGeneration = generation) => {
      connection = id
      generation = nextGeneration
      for (const listener of [...listeners]) listener()
    }
    const deliver = historyDelivery(() => live.handles.at(-1)!)
    return { history, live, api, connect, deliver, listeners }
  }
  it('requires a new sample after expanding a cached history window', async () => {
    const completed = vi.fn()
    const { history, connect, live, deliver } = service(completed)
    connect('c1')
    history.attach('d1', job)
    const rows = Array.from({ length: 80 }, (_, index) => runRow(80 - index, { runDate: '2026-11-21 02:30:00' }))
    await deliver({ 0: table(0, rows) }, true)
    expect(history.get('d1')?.runs).toHaveLength(50)
    live.handles[0].applyArgs('agent.history.list')
    history.setWindow('d1', 100)
    await settled()
    expect(history.get('d1')?.runs).toHaveLength(80)
    expect(completed).not.toHaveBeenCalled()
    await deliver({ 0: table(0, rows) })
    expect(completed).toHaveBeenCalledExactlyOnceWith(job, '2026-11-21 02:30:00', false)
  })
  it('never confirms a start from filtered, transitioning, partial or retained history', async () => {
    const completed = vi.fn()
    const { history, connect, live, deliver } = service(completed)
    connect('c1')
    history.attach('d1', job)
    const failed = table(0, [runRow(21, { runOutcome: 'Failed', runTone: 'error' })])
    const pending = deliver({ 0: failed })
    history.setFailedOnly('d1', true)
    await pending
    await deliver({ 0: failed })
    const late = deliver({ 0: failed })
    history.setFailedOnly('d1', false)
    await late
    live.handles[0].holdArgsApplied = true
    await deliver({ 0: failed })
    await deliver({ 0: failed })
    live.handles[0].holdArgsApplied = false
    await deliver({ 1: table(1, []) })
    await deliver({})
    await deliver({ 0: { ...failed, descriptor: { ...failed.descriptor, rowsAvailable: 2 } } })
    await deliver({ 0: { ...failed, descriptor: { ...failed.descriptor, truncated: 'rowLimit' } } })
    expect(completed).not.toHaveBeenCalled()
    await deliver({ 0: failed })
    expect(completed).toHaveBeenCalledExactlyOnceWith(job, '2026-11-21 02:30:00', false)
  })
  it('uses only explicit terminal outcomes from fresh history samples to confirm a start', async () => {
    const completed = vi.fn()
    const { history, connect, deliver } = service(completed)
    connect('c1')
    history.attach('d1', job)
    for (const runOutcome of ['Unknown (no job outcome)', 'In progress or unknown (Agent XPs off)', 'Retry']) {
      await deliver({ 0: table(0, [runRow(20, { runOutcome, runTone: 'warning' }), runRow(19)]), 1: table(1, []), 3: table(3, []) })
    }
    await deliver({ 0: table(0, [runRow(21)]) }, true)
    expect(completed).not.toHaveBeenCalled()
    await deliver({ 0: table(0, [runRow(21), runRow(19)]) })
    expect(completed).toHaveBeenCalledOnce()
    expect(completed).toHaveBeenCalledWith(job, '2026-11-21 02:30:00', false)
  })
  it('opens the view of a section first shown while disconnected once the connection is back, and forgets it when closed', () => {
    const { history, live, connect, listeners } = service()
    history.attach('d1', job)
    expect(live.handles).toHaveLength(0)
    connect('c1')
    expect(live.handles).toHaveLength(1)
    expect(live.handles[0].spec).toMatchObject({ connectionId: 'c1', args: { jobs: [job], usual: true } })
    connect('c1')
    expect(live.handles).toHaveLength(1)
    // A section closed before the connection came back opens nothing.
    connect(undefined)
    history.attach('d2', job)
    history.closed('d2')
    connect('c1')
    expect(live.handles).toHaveLength(1)
    history.dispose()
    expect(listeners.size).toBe(0)
  })
  it("drops the Copy notice with the run, and says a cut message is only its start when it cannot be read whole", async () => {
    const { history, connect, deliver, api } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(20), runRow(19)]), 1: table(1, []), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepOutcome: 'Failed', stepMessage: 'boom' })]) })
    expect(history.get('d1')).toMatchObject({ step: 18, message: { state: 'ready', text: 'boom' } })
    await history.copyMessage('d1')
    expect(history.get('d1')?.notice).toBe(jobHistoryText.copied)
    history.selectRun('d1', { job, instance: 19 })
    expect(history.get('d1')?.notice).toBeUndefined()
    // Disconnected, a cut message is shown as its start and said to be so; nothing is asked of the backend.
    connect(undefined)
    const cut = 'y'.repeat(agentLimits.gridMessageChars - 1) + '…'
    await deliver({ 1: table(1, [stepRow(19, 0), stepRow(17, 2, { stepTone: 'error', stepOutcome: 'Failed', stepMessage: cut })]) })
    expect(history.get('d1')).toMatchObject({ step: 17, message: { instance: 17, state: 'failed' } })
    expect(history.messageText('d1')).toBe(cut)
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
  })
  it('replaces ready and pending messages atomically when a history instance changes', async () => {
    const { history, connect, deliver, api } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(20)]), 1: table(1, []), 3: table(3, []) })
    const row = (stepMessage: string, stepStarted = '2026-11-20 02:30:00') =>
      deliver({ 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepMessage, stepStarted, stepTone: 'error', stepOutcome: 'Failed' })]) })
    const snapshots: string[] = []
    const stop = history.subscribe(() => { snapshots.push(history.messageText('d1') ?? '') })
    const hint = 'Package execution on IS Server failed. Execution ID: 12, Execution Status:4.'
    await row(hint)
    await history.copyMessage('d1')
    snapshots.length = 0
    let reply!: () => void
    const prefix = 'x'.repeat(agentLimits.gridMessageChars - 1)
    api.agentHistoryMessage.mockImplementationOnce(() => new Promise(resolve => {
      reply = () => resolve({ ok: true, value: { message: prefix + hint } })
    }))
    await row(prefix + '…')
    expect(history.get('d1')?.message?.state).toBe('reading')
    expect(history.get('d1')?.notice).toBeUndefined()
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: prefix + ' Changed' } })
    await row(prefix + '…', '2026-11-21 02:30:00')
    reply()
    await settled()
    expect(history.messageText('d1')).toBe(prefix + ' Changed')
    expect(snapshots.some(text => text.includes(hint))).toBe(false)
    await row(prefix + '…', '')
    expect(history.get('d1')?.message?.state).toBe('failed')
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(2)
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: prefix + hint, error: { message: 'denied' } } })
    await row(prefix + '…')
    expect(history.get('d1')?.message?.state).toBe('failed')
    stop()
  })
  it('reads an SSIS reference beyond a grid cut just before a surrogate pair', async () => {
    const { history, api, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    const prefix = 'x'.repeat(agentLimits.gridMessageChars - 2)
    const message = prefix + '😀 Package execution on IS Server failed. Execution ID: 42, Execution Status:4.'
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message } })
    await deliver({ 0: table(0, [runRow(20)]), 1: table(1, []), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepMessage: prefix + '…' })]) })
    expect(history.get('d1')?.message).toMatchObject({ state: 'ready', text: message })
    expect(ssisExecutionId(history.messageText('d1') ?? '')).toBe(42)
  })
  it('keeps a complete message readable while disconnect invalidates its source', async () => {
    const { history, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(20)]), 1: table(1, []), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepMessage: 'Short failure.' })]) })
    connect(undefined)
    expect(history.hasCurrentRows('d1')).toBe(false)
    expect(history.get('d1')?.message).toEqual({ instance: 18, state: 'ready', text: 'Short failure.' })
  })
  it.each(['reconnected', 'new generation'])('keeps cached rows unverified until a fresh step sample arrives (%s)', async change => {
    const completed = vi.fn()
    const { history, connect, deliver, live } = service(completed)
    connect('c1')
    history.attach('d1', job)
    const owner = live.handles[0]!.owner
    expect(owner.connectionGeneration?.()).toBe(1)
    const runs = table(0, Array.from({ length: 51 }, (_, index) => runRow(100 - index, { runDate: '2026-11-20 02:30:00' })))
    const steps = table(1, [stepRow(100, 0), stepRow(99, 1, { stepTone: 'error', stepMessage: 'Short failure.' })])
    await deliver({ 0: runs, 1: table(1, []), 3: table(3, []) })
    await deliver({ 1: steps })
    expect(history.get('d1')?.more).toBe(true)
    expect(history.hasCurrentRows('d1')).toBe(true)
    completed.mockClear()
    const pending = deliver({ 0: runs, 1: steps })
    if (change === 'reconnected') {
      connect(undefined)
      expect(owner.connectionGeneration?.()).toBeUndefined()
      connect('c1')
    } else connect('c1', 2)
    expect(owner.connectionGeneration?.()).toBe(change === 'reconnected' ? 1 : 2)
    await pending
    expect(completed).not.toHaveBeenCalled()
    history.setWindow('d1', 'all')
    await settled()
    expect(history.hasCurrentRows('d1')).toBe(false)
    await deliver({ 0: runs })
    await deliver({})
    await deliver({ 1: steps }, true)
    expect(history.hasCurrentRows('d1')).toBe(false)
    expect(history.messageText('d1')).toBe('Short failure.')
    await deliver({ 0: runs, 1: steps, 3: table(3, []) })
    expect(completed).toHaveBeenCalledExactlyOnceWith(job, '2026-11-20 02:30:00', false)
    expect(history.hasCurrentRows('d1')).toBe(true)
    expect(history.get('d1')?.runs).toHaveLength(51)
  })
  it('invalidates a pending message on disconnect and retries only from a new sample', async () => {
    const { history, connect, deliver, api } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(20)]), 1: table(1, []), 3: table(3, []) })
    const prefix = 'x'.repeat(agentLimits.gridMessageChars - 1)
    const sample = { 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepMessage: prefix + '…' })]) }
    let reply!: () => void
    api.agentHistoryMessage.mockImplementationOnce(() => new Promise(resolve => {
      reply = () => resolve({ ok: true, value: { message: prefix + ' old' } })
    }))
    await deliver(sample)
    connect(undefined)
    reply()
    await settled()
    expect(history.get('d1')?.message?.state).toBe('failed')
    connect('c2')
    expect(history.hasCurrentRows('d1')).toBe(false)
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: prefix + ' new' } })
    await deliver(sample)
    expect(history.hasCurrentRows('d1')).toBe(true)
    expect(history.messageText('d1')).toBe(prefix + ' new')
  })
  it('reads no sample taken with the filter before as one taken with the new filter', async () => {
    const { history, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    const failed = (instance: number) => runRow(instance, { runOutcome: 'Failed', runTone: 'error' })
    await deliver({ 0: table(0, [runRow(21), failed(20), runRow(19)]), 1: table(1, []), 3: table(3, []) })
    history.setFailedOnly('d1', true)
    // H10: switching to Failed immediately filters held runs to failed and pre-selects the newest failed run in one setArgs.
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([20])
    expect(history.get('d1')?.selected).toEqual({ job, instance: 20 })
    // A sample from before Failed (it lists runs that did not fail) is dropped; the next is the filtered one.
    await deliver({ 0: table(0, [runRow(21), failed(20), runRow(19)]) })
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([20])
    await deliver({ 0: table(0, [failed(20)]) })
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([20])
    expect(history.get('d1')?.spark.map(item => item.key.instance)).toEqual([21, 20, 19])
    // Back to All: restores spark runs and pre-selects newest in one round-trip while keeping sparkline intact until unfiltered sample arrives.
    history.setFailedOnly('d1', false)
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([21, 20, 19])
    expect(history.get('d1')?.selected).toEqual({ job, instance: 21 })
    await deliver({ 0: table(0, [failed(20)]) })
    expect(history.get('d1')?.spark.map(item => item.key.instance)).toEqual([21, 20, 19])
    await deliver({ 0: table(0, [runRow(22), runRow(21), failed(20), runRow(19)]) })
    expect(history.get('d1')?.spark.map(item => item.key.instance)).toEqual([22, 21, 20, 19])
  })
  it("asks for no new sample after an empty one, and drops a re-created job's old view while it waits for a connection", async () => {
    const { history, live, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, []), 1: table(1, []), 3: table(3, []) })
    await deliver({ 0: table(0, []) })
    expect(live.handles[0].refreshes).toBe(0)
    expect(history.get('d1')).toMatchObject({ loaded: true, runs: [] })
    // Failed with no failed runs: one setArgs for the new filter, no redundant refresh, then none of its own.
    history.setFailedOnly('d1', true)
    await deliver({ 0: table(0, []) })
    await deliver({ 0: table(0, []) })
    expect(live.handles[0].args).toHaveLength(1)
    expect(live.handles[0].refreshes).toBe(0)
    connect(undefined)
    const other = '22222222-2222-2222-2222-222222222222'
    history.attach('d1', other)
    expect(live.handles[0].disposed).toBe(true)
    expect(history.handle('d1')).toBeUndefined()
    expect(history.get('d1')).toMatchObject({ jobId: other, loaded: false, runs: [] })
    connect('c1')
    expect(live.handles).toHaveLength(2)
    expect(live.handles[1].spec.args).toEqual({ jobs: [other], usual: true })
  })
  it("says when a run has more rows than the section reads", async () => {
    const { history, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(500)]), 1: table(1, []), 3: table(3, []) })
    const many = [stepRow(500, 0), stepRow(499, 2, { stepOutcome: 'Failed', stepTone: 'error' }), ...Array.from({ length: 250 }, (_, at) => stepRow(at + 1, 1, { stepOutcome: 'Retry', stepTone: 'warning' }))]
    await deliver({ 1: table(1, many) })
    expect(history.get('d1')).toMatchObject({ stepsFor: `${job}:500`, stepsCut: true })
    expect(history.get('d1')?.steps).toHaveLength(200)
    // A failure may be among the rows not read, so the run names no step until all of them are.
    expect(history.get('d1')?.failedSteps).toBeUndefined()
    await deliver({ 1: table(1, many.slice(0, 3)) })
    expect(history.get('d1')).toMatchObject({ stepsCut: false, failedSteps: { [`${job}:500`]: 2 } })
    const partial = table(1, many.slice(0, 3))
    await deliver({ 1: { ...partial, descriptor: { ...partial.descriptor, truncated: 'rowLimit' } } })
    expect(history.get('d1')?.stepsCut).toBe(true)
  })
  it('says a Copy is done only under the message it copied', async () => {
    const { history, connect, deliver, api } = service()
    connect('c1')
    history.attach('d1', job)
    await deliver({ 0: table(0, [runRow(20), runRow(19)]), 1: table(1, []), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepOutcome: 'Failed', stepMessage: 'boom' })]) })
    let finish!: () => void
    api.writeClipboardText.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: undefined }) }))
    const copying = history.copyMessage('d1')
    history.selectRun('d1', { job, instance: 19 })
    finish()
    await copying
    expect(history.get('d1')?.notice).toBeUndefined()
  })
  it('ignores transient RESULT_RELEASED rejections during rapid run switches without reporting an unexpected error', async () => {
    const { history, live, connect, deliver } = service()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      connect('c1')
      history.attach('d1', job)
      const releasedTable = {
        handle: { getWindow: async () => { throw Object.assign(new Error('Result released.'), { code: 'RESULT_RELEASED' }) } },
        descriptor: { rowsAvailable: 1, columns: [] }
      } as unknown as LiveTable
      live.handles[0].tables.set('agent.history.list:1', releasedTable)
      live.handles[0].deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
      await new Promise(resolve => setImmediate(resolve))
      expect(errorSpy).not.toHaveBeenCalled()
      // Subsequent normal tick still populates cleanly.
      await deliver({ 0: table(0, [runRow(25)]), 1: table(1, [stepRow(25, 0)]), 3: table(3, []) })
      expect(history.get('d1')?.runs).toHaveLength(1)
    } finally { errorSpy.mockRestore() }
  })
  it('H10: toggles All <-> Failed in one round-trip with pre-selected run and followNewest selects loaded runs[0] without SQL poll', async () => {
    const { history, live, connect, deliver } = service()
    connect('c1')
    history.attach('d1', job)
    const failed = (instance: number) => runRow(instance, { runOutcome: 'Failed', runTone: 'error' })
    await deliver({ 0: table(0, [runRow(22), failed(20), runRow(19)]), 1: table(1, [stepRow(22, 0)]), 3: table(3, []) })
    await deliver({ 1: table(1, [stepRow(22, 0)]) })
    const argsBefore = live.handles[0].args.length
    history.setFailedOnly('d1', true)
    expect(live.handles[0].args).toHaveLength(argsBefore + 1)
    expect(live.handles[0].args.at(-1)).toEqual({ jobs: [job], usual: true, outcome: 'failed', run: { job, instance: 20 } })
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([20])
    expect(history.get('d1')?.selected).toEqual({ job, instance: 20 })
    // Backend answers both filtered runs and step rows in one round-trip: no second setArgs fires.
    await deliver({ 0: table(0, [failed(20)]), 1: table(1, [stepRow(20, 0), stepRow(18, 1, { stepTone: 'error', stepOutcome: 'Failed' })]) })
    expect(live.handles[0].args).toHaveLength(argsBefore + 1)
    expect(history.get('d1')?.stepsFor).toBe(`${job}:20`)

    // Toggle back to All: pre-selects newest from spark (22) in one round-trip.
    history.setFailedOnly('d1', false)
    expect(live.handles[0].args).toHaveLength(argsBefore + 2)
    expect(live.handles[0].args.at(-1)).toEqual({ jobs: [job], usual: true, run: { job, instance: 22 } })
    await deliver({ 0: table(0, [runRow(22), failed(20), runRow(19)]), 1: table(1, [stepRow(22, 0)]) })
    expect(live.handles[0].args).toHaveLength(argsBefore + 2)

    // Pin an older run then followNewest: selects already-loaded runs[0] via setArgs with zero refresh() SQL polls.
    history.selectRun('d1', { job, instance: 19 })
    const refreshesBefore = live.handles[0].refreshes
    history.followNewest('d1')
    expect(live.handles[0].refreshes).toBe(refreshesBefore)
    expect(history.get('d1')).toMatchObject({ pinned: false, selected: { job, instance: 22 } })
    expect(live.handles[0].args.at(-1)).toEqual({ jobs: [job], usual: true, run: { job, instance: 22 } })

    // When held runs are all Succeeded AND more runs exist in msdb, switching to Failed marks filtering: true until settled.
    const moreRows = Array.from({ length: 51 }, (_, index) => runRow(100 - index))
    await deliver({ 0: table(0, moreRows), 1: table(1, [stepRow(100, 0)]), 3: table(3, []) })
    expect(history.get('d1')?.more).toBe(true)
    history.setFailedOnly('d1', true)
    expect(history.get('d1')).toMatchObject({ failedOnly: true, runs: [], filtering: true })
    await deliver({ 0: table(0, [failed(30)]), 1: table(1, [stepRow(30, 0)]) })
    expect(history.get('d1')).toMatchObject({ failedOnly: true, filtering: undefined })
    expect(history.get('d1')?.runs.map(item => item.key.instance)).toEqual([30])

    // followNewest when pinned with empty runs clears stale selected and sends updated args.
    history.setFailedOnly('d1', false)
    await deliver({ 0: table(0, [runRow(100)]), 1: table(1, [stepRow(100, 0)]) })
    history.selectRun('d1', { job, instance: 100 })
    await deliver({ 0: table(0, []), 1: table(1, []) })
    // Simulate a pinned stale selected while runs is empty (e.g., race before settle).
    history.selectRun('d1', { job, instance: 100 })
    const argsCountBeforeFollow = live.handles[0].args.length
    history.followNewest('d1')
    expect(history.get('d1')).toMatchObject({ pinned: false, selected: undefined })
    expect(live.handles[0].args).toHaveLength(argsCountBeforeFollow + 1)
    expect(live.handles[0].args.at(-1)).toEqual({ jobs: [job], usual: true })
  })
})
