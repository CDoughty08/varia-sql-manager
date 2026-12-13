// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import {
  computeJobHistoryAnalytics, computeStepBreakdown, durationText, formatHistoryDelta, formatHistoryPercent,
  jobHistoryDurationCeiling, jobHistoryPercentile, jobRunOutcomeKind, sliceHistoryWindow,
  type JobHistoryRun, type JobHistoryStep
} from '../src/shared/agent/job-history'
import { liveProbes } from '../src/shared/live/catalog'
import JobHistory, { AgentHistoryTiles } from '../src/renderer/src/agent/JobHistory'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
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

async function mount(workbench: Workbench, element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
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

  it('breaks succeeded streak on Retry and Canceled runs too', () => {
    expect(computeJobHistoryAnalytics([makeRun(2, { outcome: 'Retry', tone: 'warning' }), makeRun(1)], 20).streak).toBe(0)
    expect(computeJobHistoryAnalytics([makeRun(2, { outcome: 'Canceled', tone: 'muted' }), makeRun(1)], 20).streak).toBe(0)
    expect(jobRunOutcomeKind(makeRun(1, { outcome: 'Unknown', tone: '' }))).toBe('canceled')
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
        message: 'Package failed. Execution ID: 98765, Execution Status:4.'
      })
    ]
    const breakdown = computeStepBreakdown(steps, { bySteps: { 0: 110, 1: 30, 2: 60, 3: 20 }, job: 110, runs: 10 })
    expect(breakdown.items).toHaveLength(3)
    expect(breakdown.totalSeconds).toBe(150)
    expect(breakdown.slowest?.step.stepId).toBe(2)
    expect(breakdown.items[0]).toMatchObject({ share: 30 / 150, deltaSeconds: 0, slower: false })
    expect(breakdown.items[1]).toMatchObject({ share: 100 / 150, deltaSeconds: 40, slower: true, usualSeconds: 60 })
    expect(breakdown.items[2]).toMatchObject({ outcome: 'failed', ssisExecutionId: 98765 })
  })

  it('M1: classifies explicit outcome labels before tone fallback so unknown/warning rows are not counted as retry', () => {
    expect(jobRunOutcomeKind({ outcome: 'Unknown (no job outcome)', tone: 'warning' })).toBe('canceled')
    expect(jobRunOutcomeKind({ outcome: 'Agent XPs off', tone: 'warning' })).toBe('canceled')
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
    expect(breakdown.items[0]).toMatchObject({ deltaSeconds: 5, slower: true })
    expect(breakdown.items[1]).toMatchObject({ deltaSeconds: 5, slower: true })
    expect(breakdown.slowest?.step.stepId).toBe(3)
  })
})

describe('QOL-20 JobHistory UI rendering & interactions', () => {
  it('renders KPI tiles, interactive duration bars, window switcher (20/50/100/All), click-to-select, and step breakdown', async () => {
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
      { stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:00', stepDuration: '00:01:30', stepRetries: '0', stepMessage: 'The job succeeded.', stepInstance: '100', stepJobId: jobId, stepTone: '' },
      { stepId: '1', stepName: 'Extract', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:00', stepDuration: '00:00:25', stepRetries: '0', stepMessage: 'Extract ok', stepInstance: '101', stepJobId: jobId, stepTone: '' },
      { stepId: '2', stepName: 'Transform', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:30:25', stepDuration: '00:00:50', stepRetries: '0', stepMessage: 'Transform ok', stepInstance: '102', stepJobId: jobId, stepTone: '' },
      { stepId: '3', stepName: 'Load SSIS', stepOutcome: 'Succeeded', stepStarted: '2026-11-25 02:31:15', stepDuration: '00:00:15', stepRetries: '0', stepMessage: 'Execution ID: 42001 ok', stepInstance: '103', stepJobId: jobId, stepTone: '' }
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
    expect(host.textContent).toContain('Success rate')
    expect(host.textContent).toContain('96%')
    expect(host.textContent).toContain('Failures')
    expect(host.textContent).toContain('Median')
    expect(host.textContent).toContain('P90')
    expect(host.textContent).toContain('Trend')
    expect(host.textContent).toContain('Streak')

    // Verify duration bars rendered (25 runs under default window 50)
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(25)
    expect(host.querySelector('.agent-job-history-median')?.textContent).toContain('median')
    expect(host.querySelector('.agent-job-history-band')).not.toBeNull()

    // Verify step breakdown rendered
    expect(host.textContent).toContain('Per-step duration breakdown')
    expect(host.querySelectorAll('.agent-step-track')).toHaveLength(3)

    // Switch window to 20 -> bars slice down to 20
    const btn20 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '20')!
    await act(async () => {
      btn20.click()
      await settled()
    })
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(20)

    // Click a specific bar -> selects that run in JobHistoryService
    const failedBar = host.querySelector<HTMLButtonElement>('.agent-job-history-bar[data-outcome="failed"]')!
    expect(failedBar).not.toBeNull()
    await act(async () => {
      failedBar.click()
      await settled()
    })
    expect(fixture.jobDocuments.history.get(docId)?.selected).toEqual({ job: jobId, instance: 97 })

    // M4: Focusing a bar opens tooltip card, and pressing Escape dismisses it.
    await act(async () => {
      failedBar.focus()
      await settled()
    })
    expect(host.querySelector('[role="tooltip"]')).not.toBeNull()
    await act(async () => {
      failedBar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await settled()
    })
    expect(host.querySelector('[role="tooltip"]')).toBeNull()
  })

  it('H3: retains up to maxRuns in spark so 20/50/100/All window switching remains accurate even while Failed filter is active', async () => {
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
    handle.tables.set('agent.history.list:0', makeTable(0, rows75))
    handle.tables.set('agent.history.list:1', makeTable(1, []))
    handle.tables.set('agent.history.list:3', makeTable(3, []))

    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    })
    // Default window 50: spark holds all 75 runs while runs/chart show 50 and more is true.
    expect(fixture.jobDocuments.history.get(docId)?.spark).toHaveLength(75)
    expect(fixture.jobDocuments.history.get(docId)?.more).toBe(true)
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(50)

    // Toggle Failed filter ON and switch window to 100 -> chart must reflect all 75 unfiltered runs from spark!
    const failedRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Failed')!
    const btn100 = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === '100')!
    await act(async () => {
      failedRadio.click()
      await settled()
      btn100.click()
      await settled()
    })
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(75)
  })
})
