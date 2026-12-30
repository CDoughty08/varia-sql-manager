// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { agentLimits } from '../src/shared/agent/catalog'
import {
  computeJobHistoryAnalytics, computeStepBreakdown, durationText, formatHistoryDelta, formatHistoryPercent,
  jobHistoryDurationCeiling, jobHistoryPercentile, jobRunOutcomeKind, sliceHistoryWindow, usualTimeHint,
  type JobHistoryRun, type JobHistoryStep
} from '../src/shared/agent/job-history'
import { liveProbes } from '../src/shared/live/catalog'
import type { StepsFlow } from '../src/shared/agent/flow'
import { LiveRunPanel, type FlowRun } from '../src/renderer/src/agent/FlowRunPanel'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import JobHistory, { AgentHistoryChart, AgentHistoryLegend, AgentHistoryTiles, jobHistoryCopy, outcomeChartColor, outcomePattern } from '../src/renderer/src/agent/JobHistory'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { ChartView } from '../src/renderer/src/live/ChartView'
import { formatClock } from '../src/renderer/src/live/chart-format'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import type { FakeLiveHandle } from './fixtures/live-handle'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const jobId = '11111111-1111-1111-1111-111111111111'

const makeRun = (instance: number, patch: Partial<JobHistoryRun> = {}): JobHistoryRun => ({
  key: { job: jobId, instance },
  started: `2026-11-${String(((instance - 1) % 28) + 1).padStart(2, '0')} 02:30:00`,
  outcome: 'Succeeded',
  seconds: 60,
  duration: '00:01:00',
  message: 'The job succeeded.  The Job was invoked by Schedule 4 (Nightly).  The last step to run was step 2 (Load).',
  tone: 'success',
  ...patch
})

const makeStep = (instance: number, stepId: number, patch: Partial<JobHistoryStep> = {}): JobHistoryStep => ({
  instance,
  stepId,
  name: stepId === 0 ? '(Job outcome)' : `Step ${stepId}`,
  outcome: 'Succeeded',
  started: '2026-11-20 02:30:00',
  seconds: 30,
  duration: '00:00:30',
  retries: 0,
  message: 'Executed cleanly.',
  tone: 'success',
  ...patch
})

const fakeTheme = {
  getSnapshot: () => ({
    active: {
      colors: {
        'editor.background': '#1e1e1e', 'editor.foreground': '#d4d4d4',
        'charts.blue': '#3794ff', 'charts.red': '#f14c4c', 'charts.orange': '#d18616',
        'charts.gray': '#808080', 'charts.yellow': '#cca700', 'charts.purple': '#b180d7',
        'charts.lines': '#444444', 'charts.foreground': '#cccccc'
      }
    }
  }),
  subscribe: () => () => {}
}

async function mount(workbench: Workbench, element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const withTheme = { ...workbench, theme: fakeTheme } as unknown as Workbench
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: withTheme, children: element })) })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return host
}

function makeTable(index: number, rows: Record<string, string>[]): LiveTable {
  const columns = liveProbes['agent.history.list'].tables![index]!.columns.map(col => col.id)
  const cells = rows.map(row => columns.map(col => row[col] ?? ''))
  return {
    handle: {
      getWindow: async (first: number, count: number) => {
        const slice = cells.slice(first, first + count)
        return { first, count: slice.length, colStart: 0, colEnd: columns.length, text: slice.flat(), flags: new Uint8Array(slice.length * columns.length) }
      }
    },
    descriptor: { rowsAvailable: rows.length, columns: columns.map(() => ({})) }
  } as unknown as LiveTable
}

const sampleModel: AgentJobDocumentModel = {
  job: {
    jobId, name: 'Nightly Warehouse Load', enabled: true, description: 'Loads warehouse', category: uncategorizedCategory,
    owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '',
    eventLogLevel: 0, deleteLevel: 0, created: '2026-01-01T00:00:00', modified: '2026-11-20T02:00:00.000', version: 3, startStepId: 1
  },
  login: 'sa', sysadmin: true, platform: 'windows', categories: [uncategorizedCategory], owners: ['sa'],
  steps: [
    { id: 1, name: 'Extract', subsystem: 'TSQL' },
    { id: 2, name: 'Transform', subsystem: 'TSQL' },
    { id: 3, name: 'Load SSIS', subsystem: 'SSIS' }
  ],
  alerts: [], alertsEditable: true, mail: { checked: false, sysadmin: true }
}
/** The same job after a run whose row History may list. */
const ranModel: AgentJobDocumentModel = { ...sampleModel, job: { ...sampleModel.job!, lastRun: '2026-11-25T02:30:00', lastOutcome: 1 } }
/** One fact of the job's header strip. */
const kpi = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].find(item => item.querySelector('dt')!.textContent === label)!

describe('QOL-20 Agent Run History analytics math & edge cases', () => {
  it('handles 0 runs cleanly with undefined stats and 0 streak', () => {
    const analytics = computeJobHistoryAnalytics([], 50)
    expect(analytics).toMatchObject({
      window: 50,
      totalRuns: 0,
      bars: [],
      finished: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
      canceled: 0,
      running: 0,
      unknown: 0,
      streak: 0,
      top: 10
    })
    expect(analytics.rate).toBeUndefined()
    expect(analytics.median).toBeUndefined()
    expect(analytics.p90).toBeUndefined()
    expect(analytics.band).toBeUndefined()
    expect(analytics.trend).toBeUndefined()
    expect(analytics.lastFailed).toBeUndefined()
  })

  it('handles 1 succeeded run (median set, p90/IQR/trend undefined, streak 1, 100% rate)', () => {
    const analytics = computeJobHistoryAnalytics([makeRun(1, { seconds: 45, duration: '00:00:45' })], 50)
    expect(analytics.rate).toBe(1)
    expect(analytics.median).toBe(45)
    expect(analytics.p90).toBeUndefined()
    expect(analytics.band).toBeUndefined()
    expect(analytics.trend).toBeUndefined()
    expect(analytics.streak).toBe(1)
    expect(analytics.bars).toHaveLength(1)
    expect(analytics.bars[0]).toMatchObject({ outcome: 'succeeded', seconds: 45, delta: 0 })
  })

  it('handles 00:00:00 durations without dividing by zero in trend or bar deltas', () => {
    const zeroRuns = Array.from({ length: 20 }, (_, i) => makeRun(20 - i, { seconds: 0, duration: '00:00:00' }))
    const analytics = computeJobHistoryAnalytics(zeroRuns, 20)
    expect(analytics.median).toBe(0)
    expect(analytics.p90).toBe(0)
    expect(analytics.band).toEqual([0, 0])
    expect(analytics.trend).toBeUndefined()
    expect(analytics.bars.every(bar => bar.delta === undefined && Number.isFinite(bar.height))).toBe(true)
    expect(durationText(analytics.median!)).toBe('00:00:00')
  })

  it('computes exact median, P90, IQR band, trend delta, success rate, and streak across mixed outcomes', () => {
    // Newest 10 succeeded at ~120s, previous 10 succeeded at ~60s => +100% trend!
    // Plus 1 running at newest (excluded from finished/streak), 1 retry, 1 canceled, 1 failed.
    const runs: JobHistoryRun[] = [
      makeRun(30, { outcome: 'In progress', tone: 'running', seconds: undefined, duration: '' }),
      ...Array.from({ length: 10 }, (_, idx) => makeRun(29 - idx, { seconds: 110 + idx * 2, duration: durationText(110 + idx * 2) })),
      makeRun(19, { outcome: 'Retry', tone: 'warning', seconds: 30, duration: '00:00:30' }),
      makeRun(18, { outcome: 'Canceled', tone: 'muted', seconds: 15, duration: '00:00:15' }),
      makeRun(17, { outcome: 'Failed', tone: 'error', seconds: 25, duration: '00:00:25', started: '2026-11-10 02:30:00' }),
      ...Array.from({ length: 10 }, (_, idx) => makeRun(16 - idx, { seconds: 55 + idx, duration: durationText(55 + idx) }))
    ]
    const analytics = computeJobHistoryAnalytics(runs, 50)
    expect(analytics.running).toBe(1)
    expect(analytics.finished).toBe(23)
    expect(analytics.succeeded).toBe(20)
    expect(analytics.failed).toBe(1)
    expect(analytics.retried).toBe(1)
    expect(analytics.canceled).toBe(1)
    expect(analytics.rate).toBeCloseTo(20 / 23, 6)
    expect(formatHistoryPercent(analytics.rate!)).toBe('87%')
    // In-progress run at index 0 is skipped; newest 10 finished runs succeeded, then Retry breaks streak!
    expect(analytics.streak).toBe(10)
    expect(analytics.lastFailed).toEqual({ key: { job: jobId, instance: 17 }, started: '2026-11-10 02:30:00' })
    expect(analytics.median).toBeDefined()
    expect(analytics.p90).toBeDefined()
    expect(analytics.band).toBeDefined()
    expect(analytics.band![0]).toBeLessThanOrEqual(analytics.median!)
    expect(analytics.band![1]).toBeGreaterThanOrEqual(analytics.median!)
    // Recent median (119) vs baseline median (60) => +98% slower
    expect(analytics.trend).toBeGreaterThan(0.9)
    expect(formatHistoryDelta(analytics.trend!)).toMatch(/^\+/)
    // Bars are plotted oldest-first
    expect(analytics.bars[0]!.key.instance).toBe(7)
    expect(analytics.bars.at(-1)!.key.instance).toBe(30)
    expect(analytics.bars.at(-1)!.outcome).toBe('running')
  })

  it('breaks succeeded streak on Retry and Canceled runs, while keeping Unknown/Agent-XPs-off out of finished, rate, and streak', async () => {
    expect(computeJobHistoryAnalytics([makeRun(2, { outcome: 'Retry', tone: 'warning' }), makeRun(1)], 20).streak).toBe(0)
    expect(computeJobHistoryAnalytics([makeRun(2, { outcome: 'Canceled', tone: 'muted' }), makeRun(1)], 20).streak).toBe(0)
    expect(jobRunOutcomeKind(makeRun(1, { outcome: 'Unknown', tone: '' }))).toBe('unknown')
    // Exact backend labels from AgentHistoryReader.cs (tone: 'warning'):
    expect(jobRunOutcomeKind({ outcome: 'Unknown (no job outcome)', tone: 'warning' })).toBe('unknown')
    expect(jobRunOutcomeKind({ outcome: 'In progress or unknown (Agent XPs off)', tone: 'warning' })).toBe('unknown')

    // [Unknown, Succeeded x3] => rate 1.0 (3 of 3 finished), canceled 0, unknown 1, streak 3
    const withUnknown = computeJobHistoryAnalytics([
      makeRun(4, { outcome: 'Unknown (no job outcome)', tone: 'warning', seconds: undefined, duration: '' }),
      makeRun(3, { seconds: 60 }),
      makeRun(2, { seconds: 60 }),
      makeRun(1, { seconds: 60 })
    ], 50)
    expect(withUnknown.unknown).toBe(1)
    expect(withUnknown.canceled).toBe(0)
    expect(withUnknown.finished).toBe(3)
    expect(withUnknown.rate).toBe(1)
    expect(withUnknown.streak).toBe(3)

    // XPs-off run may still be running: excluded from finished, rate, and streak, and shown in legend
    const withXpsOff = computeJobHistoryAnalytics([
      makeRun(4, { outcome: 'In progress or unknown (Agent XPs off)', tone: 'warning', seconds: undefined, duration: '' }),
      makeRun(3, { seconds: 60 }),
      makeRun(2, { seconds: 60 })
    ], 50)
    expect(withXpsOff.unknown).toBe(1)
    expect(withXpsOff.finished).toBe(2)
    expect(withXpsOff.rate).toBe(1)
    expect(withXpsOff.streak).toBe(2)

    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const legendHost = await mount(fixture as unknown as Workbench, createElement(AgentHistoryLegend, { analytics: withUnknown }))
    expect(legendHost.textContent).toContain('Unknown')
    expect(legendHost.querySelector('i[data-outcome="unknown"]')).not.toBeNull()
  })

  it('slices windows (20 / 50 / 100 / All) and formats same-day vs multi-day axis labels', () => {
    const many = Array.from({ length: 120 }, (_, i) => makeRun(120 - i, { started: `2026-11-20 ${String(Math.floor(i / 6) % 24).padStart(2, '0')}:${String((i * 10) % 60).padStart(2, '0')}:00` }))
    expect(sliceHistoryWindow(many, 20)).toHaveLength(20)
    expect(sliceHistoryWindow(many, 50)).toHaveLength(50)
    expect(sliceHistoryWindow(many, 100)).toHaveLength(100)
    expect(sliceHistoryWindow(many, 'all')).toHaveLength(120)
    const sameDay = computeJobHistoryAnalytics(many, 20)
    expect(sameDay.axis.every(item => /^\d{2}:\d{2}$/.test(item.text))).toBe(true)

    expect(jobHistoryPercentile([], 0.5)).toBeUndefined()
    expect(jobHistoryPercentile([10, 20, 30, 40], 0.5)).toBe(25)
    expect(jobHistoryDurationCeiling(0)).toBe(10)
    expect(jobHistoryDurationCeiling(100_000)).toBe(172_800)
  })

  it('computes per-step duration breakdown with shares, usual markers, slower flags, and SSIS execution links', () => {
    const steps: JobHistoryStep[] = [
      makeStep(10, 0, { seconds: 150, duration: '00:02:30' }),
      makeStep(11, 1, { name: 'Extract', seconds: 30, duration: '00:00:30' }),
      makeStep(12, 2, { name: 'Transform', seconds: 100, duration: '00:01:40' }),
      makeStep(13, 3, {
        name: 'Load SSIS',
        outcome: 'Failed',
        tone: 'error',
        seconds: 20,
        duration: '00:00:20',
        retries: 2,
        message: 'Package execution on IS Server failed. Execution ID: 98765, Execution Status:4.'
      })
    ]
    const breakdown = computeStepBreakdown(steps, { bySteps: { 0: 110, 1: 30, 2: 60, 3: 20 }, job: 110, runs: 10 })
    expect(breakdown.items).toHaveLength(3)
    expect(breakdown.totalSeconds).toBe(150)
    expect(breakdown.slowest?.step.stepId).toBe(2)
    expect(breakdown.items[0]).toMatchObject({ share: 30 / 150, deltaSeconds: 0, slower: false })
    expect(breakdown.items[1]).toMatchObject({ share: 100 / 150, deltaSeconds: 40, slower: true, usualSeconds: 60 })
    expect(breakdown.items[2]).toMatchObject({ outcome: 'failed', ssisExecutionId: 98765 })
    for (const message of [
      'Package failed. Execution ID: 98765, Execution Status:4.',
      steps[3]!.message.padEnd(agentLimits.gridMessageChars - 1) + '…'
    ]) {
      expect(computeStepBreakdown([{ ...steps[3]!, message }]).items[0]).not.toHaveProperty('ssisExecutionId')
    }
  })

  it('M1: classifies explicit outcome labels before tone fallback so unknown/warning rows are classified as unknown, not retry or canceled', () => {
    expect(jobRunOutcomeKind({ outcome: 'Unknown (no job outcome)', tone: 'warning' })).toBe('unknown')
    expect(jobRunOutcomeKind({ outcome: 'In progress or unknown (Agent XPs off)', tone: 'warning' })).toBe('unknown')
    expect(jobRunOutcomeKind({ outcome: 'Retry', tone: 'warning' })).toBe('retry')
    expect(jobRunOutcomeKind({ outcome: 'In progress', tone: 'warning' })).toBe('running')
    expect(jobRunOutcomeKind({ outcome: '', tone: 'warning' })).toBe('retry')
  })

  it('M2: exposes baselineMedian and shows "baseline median is 00:00:00" only when both trend windows meet minimum and baselineMedian is 0', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    // Case A: Only 5 runs all 00:00:00 (< 15 runs needed) -> must say "needs 15 succeeded runs", NOT "baseline median is 00:00:00".
    const fiveZero = computeJobHistoryAnalytics(
      Array.from({ length: 5 }, (_, i) => makeRun(10 - i, { seconds: 0, duration: '00:00:00' })),
      50
    )
    expect(fiveZero.median).toBe(0)
    expect(fiveZero.baselineMedian).toBeUndefined()
    const hostA = await mount(fixture as unknown as Workbench, createElement(AgentHistoryTiles, { analytics: fiveZero }))
    expect(hostA.textContent).toContain('needs 15 succeeded runs')
    expect(hostA.textContent).not.toContain('baseline median is 00:00:00')

    // Case B: 10 recent runs at 10s + 5 baseline runs at 0s -> overall median is 10s (> 0) yet baselineMedian is 0 -> shows "baseline median is 00:00:00".
    const mixedZeroBaseline = computeJobHistoryAnalytics([
      ...Array.from({ length: 10 }, (_, i) => makeRun(30 - i, { seconds: 10, duration: '00:00:10' })),
      ...Array.from({ length: 5 }, (_, i) => makeRun(10 - i, { seconds: 0, duration: '00:00:00' }))
    ], 50)
    expect(mixedZeroBaseline.median).toBe(10)
    expect(mixedZeroBaseline.baselineMedian).toBe(0)
    expect(mixedZeroBaseline.trend).toBeUndefined()
    const hostB = await mount(fixture as unknown as Workbench, createElement(AgentHistoryTiles, { analytics: mixedZeroBaseline }))
    expect(hostB.textContent).toContain('baseline median is 00:00:00')
  })

  it('M3: aggregates retried step durations when comparing vs Usual and ignores non-finite durations for slowest', () => {
    const steps: JobHistoryStep[] = [
      makeStep(101, 1, { name: 'Extract', outcome: 'Retry', tone: 'warning', seconds: 4, duration: '00:00:04', retries: 1 }),
      makeStep(102, 1, { name: 'Extract', outcome: 'Succeeded', tone: 'success', seconds: 6, duration: '00:00:06', retries: 1 }),
      makeStep(103, 2, { name: 'Corrupt', outcome: 'Succeeded', tone: 'success', seconds: Number.NaN, duration: '' }),
      makeStep(104, 3, { name: 'Load', outcome: 'Succeeded', tone: 'success', seconds: 8, duration: '00:00:08' })
    ]
    // Usual for step 1 is 5s; combined step 1 duration across retries is 4 + 6 = 10s (+5s, slower: true).
    const breakdown = computeStepBreakdown(steps, { bySteps: { 0: 15, 1: 5, 3: 10 }, job: 15, runs: 10 })
    // The total is said once, on the step's last pass, not beside each pass's own duration.
    expect(breakdown.items[0]).toMatchObject({ earlier: true, slower: false })
    expect(breakdown.items[0]!.deltaSeconds).toBeUndefined()
    expect(breakdown.items[1]).toMatchObject({ deltaSeconds: 5, slower: true, passes: 2 })
    expect(breakdown.items[3]).toMatchObject({ deltaSeconds: -2, slower: false })
    expect(breakdown.items[3]!.passes).toBeUndefined()
    expect(breakdown.slowest?.step.stepId).toBe(3)
  })
})

describe('QOL-20 JobHistory UI rendering & interactions', () => {
  it.each([false, true])('allows both open actions only with a recorded outcome or live run (finished %s)', async finished => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: sampleModel, elapsedMs: 1 } })
    const id = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, {
      state: fixture.jobDocuments.get(id)!, model: sampleModel, service: fixture.jobDocuments
    }))
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!
    const date = '2026-11-25 02:30:00', outcome = finished ? 'Succeeded' : 'Unknown'
    handle.tables.set('agent.history.list:0', makeTable(0, [{ runDate: date, runJob: 'Nightly Warehouse Load', runOutcome: outcome,
      runDuration: '00:00:05', runSteps: '1', runMessage: '', runKey: `${jobId}:100`, runJobId: jobId, runTone: '' }]))
    handle.tables.set('agent.history.list:1', makeTable(1, [{ stepId: finished ? '0' : '1', stepName: finished ? '(Job outcome)' : 'Extract',
      stepOutcome: 'Succeeded', stepStarted: date, stepDuration: '00:00:05', stepRetries: '0', stepMessage: 'Done', stepInstance: '100', stepJobId: jobId, stepTone: '' }]))
    handle.tables.set('agent.history.list:3', makeTable(3, []))
    for (const seq of [1, 2]) await act(async () => {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    for (const label of ['Open in Tab', 'Open Beside']) {
      const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)!
      expect(button.disabled).toBe(!finished)
      expect(button.title).toBe(finished ? '' : 'A recorded outcome or a run in progress is required.')
    }
  })

  it('draws each run in its outcome\'s color and pattern, and only an unknown one hollow', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const setBars = vi.spyOn(ChartView.prototype, 'setBars')
    cleanups.push(() => setBars.mockRestore())
    const analytics = computeJobHistoryAnalytics(['Unknown', 'In Progress', 'Canceled', 'Retry', 'Failed', 'Succeeded'].map((outcome, index) => makeRun(10 - index, { outcome, tone: '' })), 50)
    await mount(fixture as unknown as Workbench, createElement(AgentHistoryChart, { analytics, label: 'Runs', onSelect: () => {} }))
    const outcomes = analytics.bars.map(({ outcome }) => outcome), bars = setBars.mock.lastCall![0]!
    expect(outcomes).toEqual(['succeeded', 'failed', 'retry', 'canceled', 'running', 'unknown'])
    expect(outcomes.filter((_, index) => bars.hollowAt?.(index))).toEqual(['unknown'])
    expect(outcomes.filter((_, index) => bars.stripedAt?.(index))).toEqual(['running'])
    expect(outcomes.map((_, index) => bars.patternAt?.(index))).toEqual(outcomes.map(outcome => outcomePattern[outcome]))
    expect(outcomes.map((_, index) => bars.colorAt(index))).toEqual(outcomes.map(outcome => outcomeChartColor[outcome]))
  })

  it('renders KPI tiles, interactive duration bars, window switcher (20/50/100/All), click-to-select, and step breakdown', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: ranModel, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const state = fixture.jobDocuments.get(docId)!
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, { state, model: sampleModel, service: fixture.jobDocuments }))

    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!
    const runRows = Array.from({ length: 25 }, (_, i) => {
      const inst = 100 - i
      const failed = i === 3
      return {
        runDate: `2026-11-${String(25 - i).padStart(2, '0')} 02:30:00`,
        runJob: 'Nightly Warehouse Load',
        runOutcome: failed ? 'Failed' : 'Succeeded',
        runDuration: failed ? '00:00:45' : durationText(90 + (i % 5) * 15),
        runSteps: '3',
        runMessage: failed
          ? 'The job failed.  The Job was invoked by Schedule 1 (Nightly).  The last step to run was step 3 (Load SSIS).'
          : 'The job succeeded.  The Job was invoked by Schedule 1 (Nightly).  The last step to run was step 3 (Load SSIS).',
        runKey: `${jobId}:${inst}`,
        runJobId: jobId,
        runTone: failed ? 'error' : ''
      }
    })
    const stepRows = [
      { stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:00', stepDuration: '00:01:30', stepRetries: '0', stepMessage: runRows[0]!.runMessage, stepInstance: '100', stepJobId: jobId, stepTone: '' },
      { stepId: '1', stepName: 'Extract', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:00', stepDuration: '00:00:25', stepRetries: '0', stepMessage: 'Extract ok', stepInstance: '101', stepJobId: jobId, stepTone: '' },
      { stepId: '2', stepName: 'Transform', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:25', stepDuration: '00:00:50', stepRetries: '0', stepMessage: 'Transform ok', stepInstance: '102', stepJobId: jobId, stepTone: '' },
      { stepId: '3', stepName: 'Load SSIS', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:31:15', stepDuration: '00:00:15', stepRetries: '0', stepMessage: 'Package execution on IS Server succeeded. Execution ID: 42001, Execution Status:7.', stepInstance: '103', stepJobId: jobId, stepTone: '' }
    ]

    handle.tables.set('agent.history.list:0', makeTable(0, runRows))
    handle.tables.set('agent.history.list:1', makeTable(1, stepRows))
    handle.tables.set('agent.history.list:3', makeTable(3, [
      { usualStep: '0', usualSeconds: '90', usualRuns: '10' },
      { usualStep: '1', usualSeconds: '20', usualRuns: '10' },
      { usualStep: '2', usualSeconds: '40', usualRuns: '10' },
      { usualStep: '3', usualSeconds: '15', usualRuns: '10' }
    ]))

    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    // Second delivery simulates step rows arriving for the selected run 100
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })

    // Verify all 6 KPI tiles rendered
    expect(host.textContent).toContain('Success Rate')
    expect(host.textContent).toContain('96%')
    expect(host.textContent).toContain('Failures')
    expect(host.textContent).toContain('Median')
    expect(host.textContent).toContain('P90')
    expect(host.textContent).toContain('Trend')
    expect(host.textContent).toContain('Streak')

    // Verify ChartView duration chart rendered as a single canvas (zero per-bar DOM buttons)
    const chartGroup = host.querySelector<HTMLElement>('[role="group"][aria-label^="Duration of the last 25 runs"]')!
    expect(chartGroup).not.toBeNull()
    const canvas = chartGroup.querySelector<HTMLCanvasElement>('canvas')!
    expect(canvas).not.toBeNull()
    expect(chartGroup.querySelectorAll('canvas')).toHaveLength(1)
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(0)

    // The tile is of the runs shown; elsewhere the usual time is of the last 10 successes, in one format.
    expect(host.querySelector('[role="group"][aria-label="Run history metrics"]')!.textContent).not.toMatch(/usual/i)
    expect(host.querySelector(`[title="${usualTimeHint}"]`)?.textContent).toBe(' · usual 00:01:30')
    const jobHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: docId }))
    expect([...jobHost.querySelectorAll('.inspector-kpi-sub')].map(sub => sub.textContent)).toContain('usual 00:01:30')
    // And says what it is wherever it shows.
    expect(kpi(jobHost, 'Duration').title).toBe('Usual: median duration of the last 10 successful runs')
    expect([...jobHost.querySelectorAll<HTMLElement>('.inspector-vitals-body dd')].find(value => value.textContent!.startsWith('00:01:30'))!.title).toBe(usualTimeHint)
    const historyCount = () => jobHost.querySelector('[data-inspector-tab="history"] .inspector-tab-count')!.textContent
    expect(historyCount()).toBe('25')

    const fields = host.querySelectorAll('.agent-job-history-detail-meta > span')
    expect(fields[fields.length - 1]?.textContent).toBe('Schedule 1 (Nightly)')

    // Verify step breakdown rendered
    expect(host.textContent).toContain('Per-step duration breakdown')
    expect(host.querySelectorAll('.agent-step-track')).toHaveLength(3)
    const details = host.querySelector<HTMLButtonElement>('[aria-label="SSIS Execution 42001 Details for Step 3"]')!
    expect(details.textContent).toContain('SSIS #42001')
    await act(async () => {
      details.click()
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.step).toBe(103)
    expect(host.querySelector('.agent-ssis-link')?.textContent).toContain('SSIS Execution 42001')

    // Failed lists fewer runs; the tab still counts what was read, and the sample's time comes after the key, which stays where it was.
    const list = (label: string) => act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === label)!.click(); await settled() })
    await list('Failed')
    expect(fixture.jobDocuments.history.get(docId)?.runs).toHaveLength(1)
    expect(historyCount()).toBe('25')
    expect(host.querySelector('.agent-job-history-legend')!.nextElementSibling?.textContent).toMatch(/^from All at/)
    expect(host.querySelector('.agent-job-history-legend')!.previousElementSibling?.textContent).toBe('Last 25 runs')
    await list('All')

    // Switch window to 20 -> analytics subtitle and chart label slice down to 20 runs
    const btn20 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '20')!
    await act(async () => {
      btn20.click()
      await settled()
    })
    expect(host.textContent).toContain('Last 20 runs')
    expect(host.querySelector('[role="group"][aria-label^="Duration of the last 20 runs"]')).not.toBeNull()

    // Focus the ChartView canvas, step with ArrowLeft to the failed run (index 16 = instance 97), press Enter to select it, and Escape to dismiss tooltip
    await act(async () => {
      canvas.focus()
      await settled()
    })
    expect(host.querySelector('[role="tooltip"]')).not.toBeNull()
    // Initial focus is on selected/newest bar (index 19 = instance 100); ArrowLeft 3 times reaches instance 97 (Failed)
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        await settled()
      })
    }
    expect(host.querySelector('[role="tooltip"]')?.textContent).toContain('Failed')
    await act(async () => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.selected).toEqual({ job: jobId, instance: 97 })
    await act(async () => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await settled()
    })
    expect(host.querySelector('[role="tooltip"]')).toBeNull()
  })

  it("says In progress for the duration while the job runs, never the last run's time beside Running", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: ranModel, elapsedMs: 1 } })
    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load')
    await settled()
    const host = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: docId }))
    const view = (source: string) => (fixture.live.handles as FakeLiveHandle[]).find(handle => handle.spec.source === source)!
    const history = view('agent.history')
    history.tables.set('agent.history.list:0', makeTable(0, [{ runDate: '2026-11-25 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Succeeded', runDuration: '00:00:40', runSteps: '2', runMessage: 'x', runKey: `${jobId}:25`, runJobId: jobId, runTone: '' }]))
    history.tables.set('agent.history.list:1', makeTable(1, []))
    history.tables.set('agent.history.list:3', makeTable(3, []))
    await act(async () => { history.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000 }] }); await settled() })
    const shown = () => ['Last Run', 'Duration'].map(label => kpi(host, label).querySelector('dd')!.textContent)
    expect(shown()).toEqual([expect.stringContaining('Succeeded'), '00:00:40'])
    // Status, step, steps and start of the run in progress; the last outcome and run are still the earlier one's.
    const metrics: (number | null)[] = Array.from({ length: 19 }, () => null)
    metrics.splice(0, 4, 1, 1, 2, 20261126023000)
    metrics[18] = 20261126023010
    await act(async () => { view('agent.jobs').deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, metrics: metrics as number[] }] }); await settled() })
    expect(shown()).toEqual([expect.stringMatching(/^Running.*Step 1 of 2$/), 'In progress'])
  })

  it('says why the last run has no duration or steps: not listed, not readable, or waiting for the connection', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: ranModel, elapsedMs: 1 } })
    const service = fixture.jobDocuments, docId = service.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const host = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: docId }))
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!
    const row = (instance: number) => ({ runDate: `2026-11-${instance} 02:30:00`, runJob: 'Nightly Warehouse Load', runOutcome: 'Succeeded', runDuration: '00:00:40', runSteps: '2', runMessage: 'x', runKey: `${jobId}:${instance}`, runJobId: jobId, runTone: '' })
    handle.tables.set('agent.history.list:0', makeTable(0, [row(20), row(19)]))
    handle.tables.set('agent.history.list:1', makeTable(1, []))
    handle.tables.set('agent.history.list:3', makeTable(3, []))
    for (const seq of [1, 2, 3]) await act(async () => {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    const duration = () => [kpi(host, 'Duration').querySelector('dd')!.textContent, kpi(host, 'Duration').title]
    expect(duration()).toEqual(['—', 'History does not list this run.'])
    await act(async () => { service.history.selectRun(docId, { job: jobId, instance: 19 }); await settled() })
    const steps = () => host.querySelector('.agent-job-history-detail-top')!
    expect(steps().textContent).toContain("Reading the run's steps")
    await act(async () => { handle.set({ status: 'ended', ended: { ended: 'failed', code: 'SQL_ERROR', message: 'Timed out.' } as never }); await settled() })
    expect(duration()).toEqual(['—', 'The run history could not be read. Timed out.'])
    await act(async () => { handle.set({ status: 'live', ended: undefined }); fixture.connections.disconnected('c1'); await settled() })
    expect(steps().textContent).not.toContain('Reading')
    expect(steps().textContent).toContain(jobHistoryCopy.disconnected)
    // Flow's panel of a run in progress waits in the same words.
    const run = { overlay: 'live', rows: [], passes: [], drawing: {}, reading: true, known: true } as unknown as FlowRun
    const live = await mount(fixture as unknown as Workbench, createElement(LiveRunPanel, { state: service.get(docId)!, model: ranModel, run, flow: {} as StepsFlow, service }))
    expect(live.textContent).toContain(jobHistoryCopy.disconnected)
    expect(live.textContent).not.toContain('Reading')
  })

  it("says a retried step's comparison is of all its passes, once, and the chart which step failed", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: sampleModel, elapsedMs: 1 } })
    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const state = fixture.jobDocuments.get(docId)!
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, { state, model: sampleModel, service: fixture.jobDocuments }))
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!
    const step = (instance: number, stepId: number, stepOutcome: string, stepDuration: string, stepTone: string) =>
      ({ stepId: String(stepId), stepName: ['(Job outcome)', 'Extract', 'Transform'][stepId]!, stepOutcome, stepStarted: '2026-11-20 02:30:00', stepDuration, stepRetries: '0', stepMessage: 'x', stepInstance: String(instance), stepJobId: jobId, stepTone })
    handle.tables.set('agent.history.list:0', makeTable(0, [{ runDate: '2026-11-20 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Failed', runDuration: '00:00:40', runSteps: '2', runMessage: 'The job failed.', runKey: `${jobId}:20`, runJobId: jobId, runTone: 'error' }]))
    handle.tables.set('agent.history.list:1', makeTable(1, [step(20, 0, 'Failed', '00:00:40', 'error'), step(17, 1, 'Succeeded', '00:00:10', ''), step(18, 2, 'Retry', '00:00:12', 'warning'), step(19, 2, 'Failed', '00:00:12', 'error')]))
    handle.tables.set('agent.history.list:3', makeTable(3, [{ usualStep: '1', usualSeconds: '10', usualRuns: '10' }, { usualStep: '2', usualSeconds: '10', usualRuns: '10' }]))
    // The run's steps come with the sample after the one that chose it.
    for (const seq of [1, 2]) await act(async () => {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    // The run and the viewer opened from here take the focus.
    const focused: (string | undefined)[] = [], focus = vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.kind) })
    for (const label of ['Open in Tab', jobHistoryCopy.logViewer]) await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click(); fixture.documents.activate(docId); await settled() })
    focus.mockRestore()
    expect(focused).toEqual(['agentRun', 'agentLogViewer'])
    const cells = [...host.querySelectorAll<HTMLElement>('.agent-step-delta')]
    expect(cells.map(cell => cell.textContent)).toEqual([expect.not.stringContaining('total'), '', expect.stringMatching(/14 s total$/)])
    expect(cells.map(cell => cell.title)).toEqual(['', '', 'All 2 passes of this step together against its usual 00:00:10'])
    // On one line: a second one would make the rows with a total taller than the rest.
    expect(stylesheetRules().find(rule => rule.selector === '.agent-step-delta')?.declarations).toContainEqual({ property: 'white-space', value: 'nowrap' })
    await act(async () => { host.querySelector<HTMLCanvasElement>('[role="group"][aria-label^="Duration of the last"] canvas')!.focus(); await settled() })
    expect(host.querySelector('[role="group"][aria-label^="Duration of the last"]')!.textContent).toContain('Failed at step 2')
  })

  it('H3: reads bounded to max(window, 50) per tick, skips covered setWindow reads, labels Failed sample time, and says Newest 1,000 runs when capped', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: sampleModel, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const state = fixture.jobDocuments.get(docId)!
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, { state, model: sampleModel, service: fixture.jobDocuments }))

    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!
    const rows75 = Array.from({ length: 75 }, (_, i) => {
      const inst = 200 - i
      const failed = i % 15 === 0
      return {
        runDate: `2026-11-${String(28 - (i % 28)).padStart(2, '0')} 02:30:00`,
        runJob: 'Nightly Warehouse Load',
        runOutcome: failed ? 'Failed' : 'Succeeded',
        runDuration: '00:00:30',
        runSteps: '1',
        runMessage: failed ? 'The job failed.' : 'The job succeeded.',
        runKey: `${jobId}:${inst}`,
        runJobId: jobId,
        runTone: failed ? 'error' : ''
      }
    })
    const getWindowCounts: number[] = []
    const baseTable75 = makeTable(0, rows75)
    const trackedTable75 = {
      ...baseTable75,
      handle: {
        getWindow: async (first: number, count: number, opts?: unknown) => {
          getWindowCounts.push(count)
          return (baseTable75.handle as { getWindow: (f: number, c: number, o?: unknown) => Promise<unknown> }).getWindow(first, count, opts)
        }
      }
    } as unknown as LiveTable
    handle.tables.set('agent.history.list:0', trackedTable75)
    handle.tables.set('agent.history.list:1', makeTable(1, []))
    handle.tables.set('agent.history.list:3', makeTable(3, []))

    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    // Default window 50: reads only 50 rows (not 1,000!), sparkMore is true because 75 > 50.
    expect(getWindowCounts).toEqual([50])
    expect(fixture.jobDocuments.history.get(docId)?.spark).toHaveLength(50)
    expect(fixture.jobDocuments.history.get(docId)?.sparkMore).toBe(true)

    // Switch 50 -> 20: spark already covers 20, so setWindow skips re-reading!
    const btn20 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '20')!
    await act(async () => {
      btn20.click()
      await settled()
    })
    expect(getWindowCounts).toEqual([50])
    expect(host.textContent).toContain('Last 20 runs')

    // Switch 20 -> 100: not covered (50 < 100 & sparkMore true), so reads 75 (min(100, 75)) and sets sparkMore = false.
    const btn100 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '100')!
    await act(async () => {
      btn100.click()
      await settled()
    })
    expect(getWindowCounts).toEqual([50, 75])
    expect(fixture.jobDocuments.history.get(docId)?.spark).toHaveLength(75)
    expect(fixture.jobDocuments.history.get(docId)?.sparkMore).toBe(false)

    // Switch 100 -> All: spark already holds all 75 runs (!sparkMore), so skips re-reading and says "All 75 runs".
    const btnAll = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'All Runs')!
    await act(async () => {
      btnAll.click()
      await settled()
    })
    expect(getWindowCounts).toEqual([50, 75])
    expect(host.textContent).toContain('All 75 runs')

    // Toggle Failed filter ON -> subtitle labels the All sample time, and a newer failed run flags "(newer failure in list)".
    const failedRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Failed')!
    await act(async () => {
      failedRadio.click()
      await settled()
    })
    expect(host.textContent).toContain('from All at')
    handle.tables.set('agent.history.list:0', makeTable(0, [
      {
        runDate: '2026-11-29 03:00:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Failed',
        runDuration: '00:00:10', runSteps: '1', runMessage: 'The job failed.', runKey: `${jobId}:201`, runJobId: jobId, runTone: 'error'
      }
    ]))
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(host.textContent).toContain('newer failure in list')

    // Switch back to All with >1,000 rows in probe -> subtitle says "Newest 1,000 runs" (never "All 1,000 runs").
    const allRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'All')!
    const rows1200 = Array.from({ length: 1200 }, (_, i) => ({
      runDate: '2026-11-20 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Succeeded',
      runDuration: '00:00:30', runSteps: '1', runMessage: 'The job succeeded.', runKey: `${jobId}:${3000 - i}`, runJobId: jobId, runTone: ''
    }))
    handle.tables.set('agent.history.list:0', makeTable(0, rows1200))
    await act(async () => {
      allRadio.click()
      await settled()
      handle.deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(host.textContent).toContain('Newest 1,000 runs')
    expect(host.textContent).not.toContain('All 1,000 runs')
    // Rail caps initial DOM rows at 200 with "Show more" while KPIs & chart keep all 1,000 runs
    expect(host.querySelectorAll('.agent-job-history-runs > li')).toHaveLength(200)
    const showMoreBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Show more')!
    expect(showMoreBtn).not.toBeNull()
    await act(async () => {
      showMoreBtn.click()
      await settled()
    })
    expect(host.querySelectorAll('.agent-job-history-runs > li')).toHaveLength(400)

    // Switching All -> 50 -> All resets the rail limit back to 200 (never remounting 400/1,000 rows immediately)
    const btn50 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '50')!
    await act(async () => {
      btn50.click()
      await settled()
    })
    expect(host.querySelectorAll('.agent-job-history-runs > li')).toHaveLength(50)
    await act(async () => {
      btnAll.click()
      await settled()
    })
    expect(host.querySelectorAll('.agent-job-history-runs > li')).toHaveLength(200)
  })

  it('Adversarial fixes H1, M1, M4, L1: setWindow re-homes orphaned selection, historical failures do not falsely flag newer failure, and chart canvas exposes SR browse-mode instructions + guards clicks/boundary keys', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: sampleModel, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const state = fixture.jobDocuments.get(docId)!
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, { state, model: sampleModel, service: fixture.jobDocuments }))
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!

    const rows50 = Array.from({ length: 50 }, (_, i) => ({
      runDate: '2026-11-20 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Succeeded',
      runDuration: '00:00:30', runSteps: '1', runMessage: 'The job succeeded.', runKey: `${jobId}:${200 - i}`, runJobId: jobId, runTone: ''
    }))
    handle.tables.set('agent.history.list:0', makeTable(0, rows50))
    handle.tables.set('agent.history.list:1', makeTable(1, [
      { stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-20 02:30:00', stepDuration: '00:00:30', stepRetries: '0', stepMessage: 'ok', stepInstance: '170', stepJobId: jobId, stepTone: '' }
    ]))
    handle.tables.set('agent.history.list:3', makeTable(3, []))

    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })

    // H1: Pick run 170 (index 30), load its steps, then shrink window 50 -> 20 (cache-covered): selection must re-home to newest visible run (200) and sendArgs!
    await act(async () => {
      fixture.jobDocuments.history.selectRun(docId, { job: jobId, instance: 170 })
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.selected).toEqual({ job: jobId, instance: 170 })
    expect(fixture.jobDocuments.history.get(docId)?.stepsFor).toBe(`${jobId}:170`)

    await act(async () => {
      fixture.jobDocuments.history.setWindow(docId, 20)
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.selected).toEqual({ job: jobId, instance: 200 })
    expect(fixture.jobDocuments.history.get(docId)?.pinned).toBe(false)
    expect(fixture.jobDocuments.history.get(docId)?.stepsFor).toBeUndefined()
    expect(handle.args.at(-1)).toMatchObject({ run: { job: jobId, instance: 200 } })

    // M1: Toggle Failed ON and deliver an OLDER historical failure (instance 100 < newestSpark 200) -> must NOT flag newer failure!
    await act(async () => {
      fixture.jobDocuments.history.setFailedOnly(docId, true)
      await settled()
    })
    handle.tables.set('agent.history.list:0', makeTable(0, [
      { runDate: '2026-10-01 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Failed', runDuration: '00:00:10', runSteps: '1', runMessage: 'Old failure', runKey: `${jobId}:100`, runJobId: jobId, runTone: 'error' }
    ]))
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.sparkHasNewerFailure).toBe(false)
    expect(host.textContent).not.toContain('newer failure in list')

    // Now deliver a genuinely newer failure (instance 201 > newestSpark 200) -> MUST flag newer failure!
    handle.tables.set('agent.history.list:0', makeTable(0, [
      { runDate: '2026-11-21 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Failed', runDuration: '00:00:10', runSteps: '1', runMessage: 'New failure', runKey: `${jobId}:201`, runJobId: jobId, runTone: 'error' }
    ]))
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 4, sampledAt: 4, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.sparkHasNewerFailure).toBe(true)
    expect(host.textContent).toContain('newer failure in list')

    // M4 + L1: Canvas has aria-roledescription="chart", keyboard-instructions aria-describedby, single role="status", guards pointer clicks outside plot, and prevents default on boundary ArrowRight
    const chartWrap = host.querySelector<HTMLElement>('.agent-job-history-canvas-wrap')!
    const canvas = chartWrap.querySelector<HTMLCanvasElement>('canvas')!
    expect(canvas.getAttribute('aria-roledescription')).toBe('chart')
    expect(canvas.getAttribute('aria-describedby')).toMatch(/live-chart-keys-/)
    expect(chartWrap.querySelectorAll('[role="status"]')).toHaveLength(1)

    await act(async () => {
      canvas.focus()
      await settled()
    })
    // Pointer click (detail: 1) outside bars (hit is undefined in happy-dom 0px canvas) must NOT switch selection from instance 201 to active bar (200)
    await act(async () => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 0 }))
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.selected).toEqual({ job: jobId, instance: 201 })

    // L1: ArrowRight at rightmost boundary (index 19 of 20) still calls preventDefault()
    const boundaryEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    await act(async () => {
      canvas.dispatchEvent(boundaryEvent)
      await settled()
    })
    expect(boundaryEvent.defaultPrevented).toBe(true)
  })

  it('Nit 2: sparkSampledAt tracks the last All sample time even across unchanged live ticks without re-reading', async () => {
    const t1 = new Date(2026, 10, 20, 10, 0, 0).getTime()
    const t2 = new Date(2026, 10, 20, 10, 5, 30).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t1)
    cleanups.push(() => nowSpy.mockRestore())

    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentJobDocument: sampleModel, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.openJob('c1', 'Nightly Warehouse Load', 'history')
    await settled()
    const state = fixture.jobDocuments.get(docId)!
    const host = await mount(fixture as unknown as Workbench, createElement(JobHistory, { state, model: sampleModel, service: fixture.jobDocuments }))
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(h => h.spec.source === 'agent.history')!

    let runReads = 0
    const baseRunTable = makeTable(0, [
      { runDate: '2026-11-20 02:30:00', runJob: 'Nightly Warehouse Load', runOutcome: 'Succeeded', runDuration: '00:00:30', runSteps: '1', runMessage: 'ok', runKey: `${jobId}:10`, runJobId: jobId, runTone: '' }
    ])
    const trackedRunTable = {
      ...baseRunTable,
      handle: {
        getWindow: async (first: number, count: number, opts?: unknown) => {
          runReads++
          return (baseRunTable.handle as { getWindow: (f: number, c: number, o?: unknown) => Promise<unknown> }).getWindow(first, count, opts)
        }
      }
    } as unknown as LiveTable
    handle.tables.set('agent.history.list:0', trackedRunTable)
    handle.tables.set('agent.history.list:1', makeTable(1, [
      { stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-20 02:30:00', stepDuration: '00:00:30', stepRetries: '0', stepMessage: 'ok', stepInstance: '10', stepJobId: jobId, stepTone: '' }
    ]))
    handle.tables.set('agent.history.list:3', makeTable(3, []))

    // Tick 1 at t1 -> loads runs, selects 10 (sendArgs), Tick 2 loads steps for 10
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: t1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: t1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(runReads).toBe(1)

    // Advance clock to t2 and deliver an unchanged All tick -> 0 additional run reads!
    nowSpy.mockReturnValue(t2)
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 3, sampledAt: t2, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    expect(runReads).toBe(1)

    // Switch to Failed -> "from All at HH:MM:SS" shows t2 (the last All sample), NOT t1!
    await act(async () => {
      fixture.jobDocuments.history.setFailedOnly(docId, true)
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.sparkSampledAt).toBe(t2)
    expect(host.textContent).toContain(`from All at ${formatClock(t2)}`)
  })
})
