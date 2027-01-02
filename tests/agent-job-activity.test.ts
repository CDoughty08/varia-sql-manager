// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { agentLimits } from '../src/shared/agent/catalog'
import {
  agentAvailability, agentBanner, agentJobTiles, agentJobsArgsSchema, agentStatusOverride, bulkUnavailable, stampMinus, stampText, tileValue, viewCount, watchedGoneStatus, watchedServerNow, agentJobTextColumns, watchedPhase, watchedSlot, watchedText,
  type WatchedJob
} from '../src/shared/agent/jobs'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { liveProbes } from '../src/shared/live/catalog'
import { limits } from '../src/shared/ipc/wire/protocol'
import FleetJobActivity from '../src/renderer/src/agent/FleetJobActivity'
import JobActivityMonitor from '../src/renderer/src/agent/JobActivityMonitor'
import { AgentBulkResults } from '../src/renderer/src/agent/AgentBulkResults'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { keepToastsClear } from '../src/renderer/src/kit/toast-clearance'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import { stampOf } from '../src/renderer/src/agent/AgentJobStatusService'
import { activeFilters, bulkLine, jobActivityArgs, jobActivityText, listProblems, selectionRows } from '../src/renderer/src/agent/JobActivityService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const nightly = '11111111-1111-1111-1111-111111111111'
const backup = '22222222-2222-2222-2222-222222222222'
/** A job row's stored cells in the list's column order (name … created): what the service reads back. */
const row = (id: string, name: string, status = 'Idle', lastRun = '2026-11-15 02:30:00') =>
  [name, 'Yes', status, '', 'Succeeded', lastRun, '', '', 'ETL', 'Yes', 'Yes', 'sa', id.toUpperCase(), '2026-01-02T03:04:05']

/** A LiveGrid stand-in whose selection is rows of jobs. */
class FakeGrid extends SnapshotStore<LiveGridSnapshot> {
  clear() { this.publish({ newRows: 0, following: true, lost: false } as LiveGridSnapshot) }
  /** The active row's key is not read yet, as just after a click or a swap. */
  forgetKey() { this.publish({ ...this.getSnapshot(), activeKey: undefined }) }
  /** `again`: a pick in the revision shown, whose reads fail as asked from here on; otherwise a new revision's. */
  select(rows: string[][], blocks: { top: number; bottom: number }[] = [{ top: 0, bottom: rows.length - 1 }], failure?: 'error' | 'missing' | 'busy', again = false) {
    const columns = 13
    let refusals = failure === 'busy' ? 2 : 0
    const handle = {
      getWindow: async (first: number, count: number) => {
        if (failure === 'error') throw new DOMException('The table went away.', 'AbortError')
        if (refusals-- > 0) throw Object.assign(new Error('Busy.'), { code: 'TOO_MANY_REQUESTS' })
        if (failure === 'missing' && first) return { first, count: 0, colStart: 0, colEnd: columns, text: [], flags: new Uint8Array() }
        const slice = rows.slice(first, first + count)
        return { first, count: slice.length, colStart: 0, colEnd: columns, text: slice.flatMap(row => row.slice(0, columns)), flags: new Uint8Array(slice.length * columns) }
      }
    }
    const descriptor = { rowsAvailable: rows.length, columns: Array.from({ length: 15 }, () => ({})) }, shown = again ? this.getSnapshot().table : undefined
    this.publish({
      newRows: 0, following: true, lost: false, activeKey: rows[0]?.[12],
      selection: { entry: 'live', active: { row: blocks[0]?.top ?? 0, column: 0 }, blocks: blocks.map(block => ({ kind: 'rows', anchor: { row: block.top, column: 0 }, focus: { row: block.bottom, column: 14 } })) },
      table: shown ? Object.assign(shown, { handle }) : { handle, descriptor }
    } as unknown as LiveGridSnapshot)
  }
}

function monitor() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const handles = () => fixture.live.handles as FakeLiveHandle[]
  return { ...fixture, handles, handle: () => handles().find(handle => handle.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))! }
}

describe("agent.jobs' shared rules", () => {
  it('reads Agent\'s state from the service probe, with unknown where the login cannot read the service', () => {
    expect(agentAvailability(undefined)).toBe('pending')
    expect(agentAvailability({ agentXps: 1, serviceState: 4 })).toBe('running')
    expect(agentAvailability({ agentXps: 1 })).toBe('running')
    expect(agentAvailability({ agentXps: 0, serviceState: 1 })).toBe('stopped')
    expect(agentAvailability({ agentXps: 0, serviceState: 4 })).toBe('xpsOff')
    expect(agentAvailability({ agentXps: 0 })).toBe('unknown')
    expect(agentBanner('running', undefined, true, false)).toBeUndefined()
    expect((['stopped', 'xpsOff', 'unknown'] as const).map(state => agentBanner(state, undefined, false, false)?.label)).toEqual(['Agent stopped', 'Agent XPs off', 'Agent unavailable'])
    expect(agentBanner('stopped', { agentXps: 0, serviceState: 1, startupType: 4 }, true, false)).toMatchObject({ start: false, text: expect.stringContaining('Disabled') })
    expect(agentBanner('xpsOff', undefined, false, true)?.text).toContain('mssql-conf')
    // Only the job list has a Next Run column to explain.
    expect(agentBanner('stopped', { agentXps: 0, serviceState: 1 }, true, false)?.text).toContain('Next Run is not current')
    expect(agentStatusOverride('stopped')).toBe('Agent stopped')
    expect(agentStatusOverride('running')).toBeUndefined()
  })
  it('shows a live tile as 0 while Agent is stopped and unknown while its state cannot be read; history tiles keep their count', () => {
    const [running, failed] = agentJobTiles
    expect(tileValue(running, 3, 'running')).toBe(3)
    expect(tileValue(running, 3, 'stopped')).toBe(0)
    expect(tileValue(running, 3, 'unknown')).toBe('—')
    expect(tileValue(failed, 2, 'stopped')).toBe(2)
  })
  it('offers a bulk verb for one to agentLimits.startJobs jobs', () => {
    expect(bulkUnavailable(0)).toBe('Select one or more jobs.')
    expect(bulkUnavailable(1)).toBeUndefined()
    expect(bulkUnavailable(agentLimits.startJobs)).toBeUndefined()
    expect(bulkUnavailable(agentLimits.startJobs + 1)).toContain(String(agentLimits.startJobs))
  })
  it('takes args main and the backend both accept: an expanded job, distinct watched jobs and one filter per faceted column', () => {
    const schema = liveArgsSchemas['agent.jobs']
    expect(schema).toBe(agentJobsArgsSchema)
    expect(schema.safeParse({ expand: nightly, watch: [nightly, backup], filters: [{ column: 'status', values: ['Executing'] }] }).success).toBe(true)
    for (const refused of [{ expand: 'x' }, { watch: [] }, { watch: [nightly, nightly.toUpperCase()] }, { watch: [nightly, backup, nightly.replace('1', '3'), nightly.replace('1', '4')] },
      { filters: [{ column: 'owner', values: ['sa'] }] }, { filters: [{ column: 'status' }, { column: 'status' }] }, { other: 1 },
      // The backend's column filter rules: something named, and an excluding filter only with values and without (Non-blanks).
      { filters: [{ column: 'status' }] }, { filters: [{ column: 'status', exclude: true, blanks: true }] }, { filters: [{ column: 'status', values: ['Idle'], exclude: true, nonBlanks: true }] }]) expect(schema.safeParse(refused).success, JSON.stringify(refused)).toBe(false)
    expect(jobActivityArgs({ columnFilters: [] })).toEqual({})
    expect(jobActivityArgs({ expanded: { id: nightly, name: 'Nightly', current: true }, columnFilters: [] })).toEqual({})
    expect(jobActivityArgs({ expanded: { id: nightly, name: 'Nightly' }, columnFilters: [{ column: 'category', values: ['ETL'] }, { column: 'status' }] }))
      .toEqual({ expand: nightly, filters: [{ column: 'category', values: ['ETL'] }] })
    expect(jobActivityArgs({ columnFilters: [{ column: 'status', exclude: true, blanks: true }, { column: 'category', values: ['ETL'], exclude: true, blanks: true }] }))
      .toEqual({ filters: [{ column: 'category', values: ['ETL'], exclude: true, blanks: true }] })
    expect(activeFilters({ view: 'failed', text: ' x ', columnFilters: [{ column: 'status', values: ['Idle'] }] })).toBe(3)
  })
  it('searches only the list\'s own columns, so the filter box never filters the last run', () => {
    const [jobs, runs] = liveProbes['agent.jobs.list'].tables!
    expect(agentJobTextColumns.every(column => jobs.columns.some(item => item.id === column))).toBe(true)
    expect(agentJobTextColumns.some(column => runs.columns.some(item => item.id === column))).toBe(false)
    expect(agentJobTextColumns.length).toBeLessThanOrEqual(limits.live.filterColumns)
  })
  it('fails the list only for an error of the list itself; a refused elapsed time or last run leaves the rows fresh', () => {
    const probe = (error?: object, state = 'failing') => ({ state, intervalMs: 5000, effectiveIntervalMs: 5000, lastSampleAt: 1, ...error ? { error: { probe: 'agent.jobs.list', ...error } } : {} }) as never
    expect(listProblems(probe({ code: 'BLOCKED', message: 'History blocked.', tables: [1] }))).toEqual({ stale: false, lastRun: 'History blocked.' })
    expect(listProblems(probe({ code: 'PERMISSION_DENIED', message: 'No elapsed.', tables: [0] }))).toEqual({ stale: false })
    expect(listProblems(probe({ code: 'TIMEOUT', message: 'Timed out.' }))).toEqual({ failure: { code: 'TIMEOUT', message: 'Timed out.' }, stale: true })
    expect(listProblems(probe({ code: 'AGENT_DISABLED', message: 'XPs off.' }))).toEqual({ stale: true })
    expect(listProblems(probe(undefined, 'fresh'))).toEqual({ stale: false })
  })
  it('follows a started job: Starting… until it runs or a newer run ends, then its outcome; unknown when it never shows', () => {
    const start: WatchedJob = { before: 20261115023000, idleSamples: 0, seenRunning: false }
    const idle = { status: 4, steps: 3, lastOutcome: 1, lastRun: 20261115023000 }
    let step = watchedPhase(start, idle, 'running')
    expect(step.phase).toEqual({ phase: 'starting' })
    step = watchedPhase(step.job, { status: 1, step: 2, steps: 3, started: 20261115140000, lastOutcome: 1, lastRun: 20261115023000 }, 'running')
    expect(step.phase).toEqual({ phase: 'running', step: 2, steps: 3, retrying: false })
    expect(watchedText('Nightly', step.phase)).toBe('Nightly: running step 2 of 3')
    expect(watchedText('Nightly', { phase: 'unknown', reason: 'unreadable' })).toBe('Nightly: job progress unavailable')
    step = watchedPhase(step.job, { ...idle, lastOutcome: 0, lastRun: 20261115140000 }, 'running')
    expect(step.phase).toEqual({ phase: 'ended', outcome: 0, lastRun: 20261115140000 })
    expect(watchedText('Nightly', step.phase, 20261115)).toBe('Nightly: Failed (started 14:00:00, server time)')
    // A job that never shows running and leaves no newer run gives up after watchStartSamples idle samples.
    let never = { phase: { phase: 'starting' } as ReturnType<typeof watchedPhase>['phase'], job: start }
    for (let sample = 0; sample < 4; sample++) never = watchedPhase(never.job, idle, 'running')
    expect(never.phase).toEqual({ phase: 'unknown', reason: 'gone' })
    // Seen running, then idle before msdb writes the run: still running until the run shows, unknown only after watchStartSamples.
    let ran = watchedPhase(start, { status: 1, step: 1, steps: 3, lastOutcome: 1, lastRun: 20261115023000 }, 'running')
    ran = watchedPhase(ran.job, idle, 'running')
    expect(ran.phase).toEqual({ phase: 'running', retrying: false })
    expect(watchedPhase(ran.job, { ...idle, lastRun: 20261115140000 }, 'running').phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140000 })
    for (let sample = 0; sample < 3; sample++) ran = watchedPhase(ran.job, idle, 'running')
    expect(ran.phase).toEqual({ phase: 'unknown', reason: 'gone' })
    // The grid's last run was read before a scheduled run ended: seen running, the sample's last run (that scheduled run) is
    // the baseline, so its outcome is never taken for the started run's.
    let late = watchedPhase(start, { status: 1, step: 1, steps: 3, started: 20261115140000, lastOutcome: 0, lastRun: 20261115100000 }, 'running')
    expect(late.job.before).toBe(20261115100000)
    late = watchedPhase(late.job, { status: 4, steps: 3, lastOutcome: 0, lastRun: 20261115100000 }, 'running')
    expect(late.phase).toEqual({ phase: 'running', retrying: false })
    expect(watchedPhase(late.job, { status: 4, steps: 3, lastOutcome: 1, lastRun: 20261115140000 }, 'running').phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140000 })
    // Completing (7), msdb already holds this run as the last run: it is no baseline, so the idle sample after ends the run.
    const active = watchedPhase(start, { status: 1, steps: 3, started: 20261115140000, lastOutcome: 1, lastRun: start.before }, 'running')
    const completing = watchedPhase(active.job, { status: 7, steps: 3, started: 20261115140000, lastOutcome: 1, lastRun: 20261115140000 }, 'running')
    expect(completing.job.before).toBe(start.before)
    expect(watchedPhase(completing.job, { status: 4, steps: 3, lastOutcome: 1, lastRun: 20261115140000 }, 'running').phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140000 })
    // With no start read the visible outcome may be old, so retain it as the minimum baseline.
    expect(watchedPhase(start, { status: 1, steps: 3, lastOutcome: 1, lastRun: 20261115140000 }, 'running').job.before).toBe(20261115140000)
    expect(watchedPhase(start, idle, 'stopped').phase).toEqual({ phase: 'unknown', reason: 'agentStopped' })
    // A job msdb no longer has ends at once; a slot not read keeps the phase but counts, so Starting… never waits forever.
    expect(watchedPhase(ran.job, { status: watchedGoneStatus }, 'running').phase).toEqual({ phase: 'unknown', reason: 'gone' })
    let unread = watchedPhase(start, { status: 1, step: 1, steps: 3, lastOutcome: 1, lastRun: 20261115023000 }, 'running')
    unread = watchedPhase(unread.job, undefined, 'running')
    expect(unread.phase).toEqual({ phase: 'running', retrying: false })
    let never2 = { phase: { phase: 'starting' } as ReturnType<typeof watchedPhase>['phase'], job: start }
    for (let sample = 0; sample < 3; sample++) never2 = watchedPhase(never2.job, undefined, 'running')
    expect(never2.phase).toEqual({ phase: 'starting' })
    expect(watchedPhase(never2.job, undefined, 'running').phase).toEqual({ phase: 'unknown', reason: 'gone' })
    // A view chip counts what its tile shows.
    expect(viewCount('running', [2, 1, 0, 3], 'stopped')).toBe(0)
    expect(viewCount('running', [2, 1, 0, 3], 'unknown')).toBeUndefined()
    expect(viewCount('disabled', [2, 1, 0, 3], 'stopped')).toBe(3)
    expect(viewCount(undefined, [2, 1, 0, 3], 'running')).toBeUndefined()
    expect(watchedSlot([4, null, 3, null, 1, 20261115023000, null, null, null, null, null, null], 0)).toEqual({ status: 4, step: undefined, steps: 3, started: undefined, lastOutcome: 1, lastRun: 20261115023000 })
    expect(watchedSlot([4, null, 3, null, 1, 0, null, null, null, null, null, null], 1)).toBeUndefined()
    expect(stampText(20261114235959, 20261115)).toBe('2026-11-14 23:59:59')
    expect(stampMinus(20261115000005, 10)).toBe(20261114235955)
    expect(stampMinus(20260301000000, 1)).toBe(20260228235959)
    expect(watchedServerNow([...Array.from({ length: 18 }, () => null), 20261115140000])).toBe(20261115140000)
    expect(watchedServerNow(Array.from({ length: 18 }, () => null))).toBeUndefined()
    // A run newer than the grid's but older than the Start (a scheduled run that ended in between) is not this Start's.
    const dated: WatchedJob = { before: 20261115023000, idleSamples: 0, seenRunning: false, requested: 20261115140000 }
    expect(watchedPhase(dated, { status: 4, steps: 3, lastOutcome: 0, lastRun: 20261115135955 }, 'running').phase).toEqual({ phase: 'starting' })
    expect(watchedPhase(dated, { status: 4, steps: 3, lastOutcome: 1, lastRun: 20261115140001 }, 'running').phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140001 })
    // Seen running, the newer run is the Start's even when the clocks disagree (a DST jump put the Start after its run).
    expect(watchedPhase({ ...dated, seenRunning: true }, { status: 4, steps: 3, lastOutcome: 1, lastRun: 20261115135959 }, 'running').phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115135959 })
    expect(stampOf('2026-11-15 02:30:00')).toBe(20261115023000)
    expect(stampOf('')).toBe(0)
  })
  it('words each bulk line by what the backend answered', () => {
    expect(bulkLine('startJob', { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })).toEqual({ state: 'done', message: 'Start requested' })
    expect(bulkLine('stopJob', { ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'JOB_STATE', message: 'Nightly is not running.', retryable: false } } } as never))
      .toEqual({ state: 'failed', message: 'Nightly is not running.' })
    expect(bulkLine('enable', { ok: false, error: 'gone', code: 'BACKEND_LOST' })).toEqual({ state: 'failed', message: jobActivityText.lost })
    expect(bulkLine('disable', undefined, new Error('boom'))).toEqual({ state: 'failed', message: 'boom' })
  })
  it('reads the selected rows from the grid\'s blocks and active row, at most the cap', () => {
    const selection = { entry: 'live', active: { row: 9, column: 0 }, blocks: [{ kind: 'rows' as const, anchor: { row: 2, column: 0 }, focus: { row: 4, column: 3 } }, { kind: 'cells' as const, anchor: { row: 7, column: 1 }, focus: { row: 7, column: 1 } }] }
    expect(selectionRows(selection, 20, 15, 100)).toEqual([2, 3, 4, 7, 9])
    expect(selectionRows(selection, 20, 15, 2)).toEqual([2, 3])
    expect(selectionRows({ entry: 'live', active: { row: 0, column: 0 }, blocks: [{ kind: 'all' }] } as never, agentLimits.startJobs * 3, 15, agentLimits.startJobs + 1)).toHaveLength(agentLimits.startJobs + 1)
  })
})

describe('Job Activity Monitor', () => {
  it('puts the focus in every SQL Server Agent document a command opens', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.api.push(readyBackend(1))
      fixture.connect({ ...connectionInfo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1), engineEdition: 3 })
      const focused: (string | undefined)[] = []
      vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.kind) })
      const opens = { 'agent.jobActivity': 'agentJobActivity', 'agent.fleetJobActivity': 'agentFleetJobActivity', 'agent.overview': 'agentOverview', 'agent.schedules': 'agentSchedules', 'agent.viewHistory': 'agentLogViewer',
        'agent.newJob': 'agentJob', 'agent.newAlert': 'agentAlert', 'agent.newOperator': 'agentOperator', 'agent.operators': 'agentOperators', 'agent.newProxy': 'agentProxy' } as const
      for (const id of Object.keys(opens) as (keyof typeof opens)[]) expect(await fixture.commands.execute(id, undefined, 'palette'), id).toBe(true)
      expect(focused).toEqual(Object.values(opens))
    } finally { fixture.dispose() }
  })
  it('registers its commands with no environment variable set (AG-9 removed the release gate)', () => {
    const fixture = workbenchFixture()
    try { expect(['agent.jobActivity', 'agent.refreshJobs', 'agent.startJobs'].map(id => fixture.commands.has(id as never))).toEqual([true, true, true]) } finally { fixture.dispose() }
  })
  it('opens one document per connection on the list and service probes, and sends view, filter box, column filters and the expanded job', async () => {
    const { jobActivity, documents, handle, live, context } = monitor()
    const id = jobActivity.open('c1')
    expect(documents.active).toMatchObject({ id, kind: 'agentJobActivity', name: 'Job Activity Monitor - c1.example', connectionId: 'c1', database: 'msdb' })
    expect(handle().spec).toEqual({ connectionId: 'c1', source: 'agent.jobs', args: {}, probes: [{ probe: 'agent.jobs.list', intervalMs: 5000 }, { probe: 'agent.jobs.service', intervalMs: 10_000 }] })
    expect(context.getState().activeDocumentIsJobActivity).toBe(true)
    expect(evaluateWhen(compileWhen(commandDescriptor('agent.refreshJobs').precondition!), context.getState())).toBe(true)
    documents.newQuery()
    expect(jobActivity.open('c1')).toBe(id)
    expect(live.open).toHaveBeenCalledTimes(1)
    jobActivity.setView(id, 'failed')
    jobActivity.setText(id, ' night ')
    expect(handle().probes).toEqual([{ probe: 'agent.jobs.list', patch: { view: 'failed' } }, { probe: 'agent.jobs.list', patch: { filter: { text: 'night', columns: [...agentJobTextColumns] } } }])
    jobActivity.setColumnFilter(id, 'category', { values: ['ETL'] })
    // Column filters recompute in memory without sending refresh: true.
    expect(handle().refreshes).toBe(0)
    jobActivity.toggleExpanded(id, { id: nightly.toUpperCase(), name: 'Nightly' })
    expect(handle().args).toEqual([{ filters: [{ column: 'category', values: ['ETL'] }] }, { expand: nightly, filters: [{ column: 'category', values: ['ETL'] }] }])
    // Expanding a job requires a SQL reread of its last run and passes { refresh: true } so it is not stalled by the load guard.
    expect(handle().refreshes).toBe(1)
    // Until a list sample comes, the last run table is another job's (or none): the panel says it is reading.
    expect(jobActivity.get(id)?.lastRunPending).toBe(true)
    // A resorted sample re-sends rows held from before: still reading.
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.list', costMs: 0, effectiveIntervalMs: 5000, resorted: true, tables: [] }] })
    expect(jobActivity.get(id)?.lastRunPending).toBe(true)
    handle().deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [0, 0, 0, 0, 0] }] })
    expect(jobActivity.get(id)?.lastRunPending).toBe(true)
    handle().deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, tables: [{ table: 1, descriptor: {} as never, revision: 1 }] }] })
    expect(jobActivity.get(id)?.lastRunPending).toBe(false)
    // The list failing whole (Agent XPs off) reads no last run: no longer reading.
    jobActivity.toggleExpanded(id, { id: backup, name: 'Backup' })
    expect(jobActivity.get(id)?.lastRunPending).toBe(true)
    expect(jobActivity.lastRunWaiting(id)).toEqual({ text: 'Reading the last run…', failed: false })
    // The list failing whole reads no last run: still unread (table 1 is Nightly's), and the panel says why in its place.
    handle().set({ status: 'live', probes: { 'agent.jobs.list': { state: 'failing', intervalMs: 5000, effectiveIntervalMs: 5000, error: { probe: 'agent.jobs.list', code: 'AGENT_DISABLED', message: 'Agent XPs are off.', retryInMs: 0, terminal: true } } } } as never)
    expect(jobActivity.get(id)?.lastRunPending).toBe(true)
    expect(jobActivity.lastRunWaiting(id)).toEqual({ text: 'The last run is read once SQL Server Agent can run jobs again.', failed: true })
    // Expanding another job while the list has a terminal error sends a single refresh via setArgs (not a duplicate handle.refresh()).
    const refreshesBefore = handle().refreshes
    jobActivity.toggleExpanded(id, { id: nightly, name: 'Nightly' })
    expect(handle().refreshes).toBe(refreshesBefore + 1)
    // Between retries is a Status filter; pressed again it comes off. Running is the view chip.
    jobActivity.applyTile(id, agentJobTiles[2].applies)
    expect(jobActivity.tilePressed(id, agentJobTiles[2].applies)).toBe(true)
    jobActivity.applyTile(id, agentJobTiles[2].applies)
    expect(jobActivity.get(id)?.columnFilters).toEqual([{ column: 'category', values: ['ETL'] }])
    jobActivity.applyTile(id, agentJobTiles[0].applies)
    expect(jobActivity.get(id)?.view).toBe('running')
    jobActivity.clearFilters(id)
    expect(jobActivity.get(id)).toMatchObject({ view: 'all', text: '', columnFilters: [] })
    expect(handle().args.at(-1)).toEqual({ expand: nightly })
  })
  it('sends args changed while the connection is lost, for the subscription after a reconnect, without a refresh', () => {
    const { jobActivity, handle, connections } = monitor()
    const id = jobActivity.open('c1')
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 1 }] }] })
    expect(jobActivity.shownAvailability(id)).toBe('stopped')
    connections.markLostBefore(2)
    // Lost, the last reading is no news: the header, note and tiles wait for a live one.
    expect(jobActivity.availability(id)).toBe('stopped')
    expect(jobActivity.shownAvailability(id)).toBe('pending')
    jobActivity.toggleExpanded(id, { id: backup, name: 'Backup' })
    jobActivity.setColumnFilter(id, 'category', { values: ['ETL'] })
    expect(handle().args).toEqual([{ expand: backup }, { expand: backup, filters: [{ column: 'category', values: ['ETL'] }] }])
    expect(handle().refreshes).toBe(0)
  })
  it('keeps the tiles\' counts, the facets and Agent\'s state, and restarts a list that stopped on AGENT_DISABLED once Agent runs', () => {
    const { jobActivity, handle } = monitor()
    const id = jobActivity.open('c1')
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
      { probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [2, 1, 0, 3], tables: [{ table: 0, descriptor: {} as never, revision: 1, facets: [{ column: 'status', values: [{ text: 'Idle', count: 4 }] }] }] },
      { probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }] }
    ] })
    expect(jobActivity.get(id)).toMatchObject({ counts: [2, 1, 0, 3], service: { agentXps: 0, serviceState: 1 }, facets: { status: { column: 'status' } } })
    expect(jobActivity.availability(id)).toBe('stopped')
    handle().set({ status: 'live', probes: { 'agent.jobs.list': { state: 'failing', intervalMs: 5000, effectiveIntervalMs: 5000, error: { probe: 'agent.jobs.list', code: 'AGENT_DISABLED', message: 'Agent XPs are off.' } } } } as never)
    handle().deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }] })
    expect(jobActivity.availability(id)).toBe('running')
    expect(handle().refreshes).toBe(1)
    // Agent restarted between two service samples: no change to see, but the list stopped on AGENT_DISABLED reads again.
    handle().deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }] })
    expect(handle().refreshes).toBe(2)
  })
  it('says why when msdb refuses the login, in place of the rows', () => {
    const { jobActivity, handle } = monitor()
    const id = jobActivity.open('c1')
    // msdb refuses the list but the service probe still reads: the view stays live, the list probe alone stopped.
    handle().set({ status: 'live', probes: { 'agent.jobs.list': { state: 'failing', intervalMs: 5000, effectiveIntervalMs: 5000, error: { probe: 'agent.jobs.list', code: 'PERMISSION_DENIED', message: 'denied', terminal: true } } } } as never)
    expect(jobActivity.ended(id)).toEqual({ code: 'PERMISSION_DENIED', message: jobActivityText.denied, denied: true })
    handle().set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'denied', ticks: 0, elapsedMs: 1 }, error: { code: 'PERMISSION_DENIED', message: 'denied' } } as never)
    expect(jobActivity.ended(id)).toEqual({ code: 'PERMISSION_DENIED', message: jobActivityText.denied, denied: true })
    // New args on a view that ended subscribe again with them.
    jobActivity.setColumnFilter(id, 'status', { values: ['Idle'] })
    expect(handle().refreshes).toBe(1)
  })
  it('sends one verb per selected job, one after another, each its own line; a refusal fails only its line, and Start hands the job to the status bar', async () => {
    const { jobActivity, api, handle, agentJobs, commands } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup', 'Executing')])
    await settled()
    expect(jobActivity.get(id)?.selected.map(job => job.name)).toEqual(['Nightly', 'Backup'])
    // A selection cleared while its read is in flight stays cleared when the read answers.
    grid.select([row(backup, 'Backup')])
    grid.clear()
    await settled()
    expect(jobActivity.get(id)?.selected).toEqual([])
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup', 'Executing')])
    await settled()
    expect(jobActivity.get(id)?.selected.map(job => job.name)).toEqual(['Nightly', 'Backup'])
    api.executeObjectAction.mockImplementation(async request => request.target.name === 'Backup'
      ? { ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'JOB_STATE', message: 'Backup is already running.', retryable: false } } } as never
      : { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    // The status bar dates the Start from when its request left, not from when the answer came.
    let ticks = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ticks++ === 0 ? 42 : 99)
    await commands.execute('agent.startJobs', { tabId: id }, 'api')
    clock.mockRestore()
    expect(agentJobs.getSnapshot().jobs[0].watchedAt).toBe(42)
    expect(api.executeObjectAction.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ action: 'startJob', connectionId: 'c1', target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: nightly } }),
      expect.objectContaining({ action: 'startJob', connectionId: 'c1', target: { kind: 'agentJob', name: 'Backup' } })
    ])
    expect(api.executeObjectAction.mock.calls[0][0]).not.toHaveProperty('stepName')
    expect(jobActivity.get(id)?.bulk).toEqual({ verb: 'startJob', running: false, stopping: false, lines: [
      { id: nightly, name: 'Nightly', state: 'done', message: 'Start requested', activity: { label: 'View activity', run: expect.any(Function) } },
      { id: backup, name: 'Backup', state: 'alreadyRunning', message: 'Already running', activity: { label: 'View current run', run: expect.any(Function) } }
    ] })
    expect(handle().refreshes).toBe(1)
    expect(agentJobs.getSnapshot().jobs).toMatchObject([{ id: nightly, name: 'Nightly', job: { before: 20261115023000 }, phase: { phase: 'starting' } }])
    jobActivity.closeBulk(id)
    expect(jobActivity.get(id)?.bulk).toBeUndefined()
  })
  it('allows five successful starts again after a fresh list and clock, including the two displaced watches', async () => {
    const { jobActivity, api, handle, handles, starts, agentJobs } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    const jobs = Array.from({ length: 5 }, (_, index) => ({ id: crypto.randomUUID(), name: `Job ${index}` }))
    grid.select(jobs.map(job => row(job.id, job.name)))
    api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await jobActivity.runBulk(id, 'startJob')
    expect(api.executeObjectAction).toHaveBeenCalledTimes(5)
    const watcher = handles().filter(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.watched')).at(-1)!
    const metrics = Array.from({ length: 3 }, () => [1, 1, 2, 20261115140000, 1, 20261115023000]).flat()
    watcher.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
      { probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics }
    ] })
    expect(agentJobs.getSnapshot().jobs.map(entry => entry.phase.phase)).toEqual(['running', 'running', 'running'])
    expect(starts.unresolvedCount).toBe(0)
    grid.select(jobs.slice(0, 2).map(job => row(job.id, job.name)))
    await jobActivity.runBulk(id, 'startJob')
    expect(api.executeObjectAction).toHaveBeenCalledTimes(5)
    expect(jobActivity.get(id)?.bulk?.lines.map(line => [line.state, line.activity?.label])).toEqual([
      ['skipped', 'View activity'], ['skipped', 'View activity']
    ])
    const finished = jobs.map(job => row(job.id, job.name, 'Idle', '2026-11-15 14:00:00'))
    let sample = jobs.map(job => row(job.id, job.name, 'Executing', ''))
    const getWindow = vi.fn(async (first: number, count: number, { colStart, colEnd }: { colStart: number; colEnd: number }) => ({
      count, text: sample.slice(first, first + count).flatMap(cells => cells.slice(colStart, colEnd))
    }))
    handle().tables.set('agent.jobs.list:0', { descriptor: { rowsAvailable: 5 }, handle: { getWindow } } as never)
    const list = (seq: number, resorted: boolean) => handle().deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [
      { probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, tables: [{ table: 0, descriptor: {} as never, revision: seq }], ...resorted ? { resorted: true } : {} }
    ] })
    handle().deliver({ type: 'live.tick', seq: 0, sampledAt: 0, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000 }] })
    list(1, true)
    expect(getWindow).not.toHaveBeenCalled()
    list(2, false)
    await settled()
    expect(getWindow.mock.calls.map(([, , options]) => [options.colStart, options.colEnd])).toEqual([[2, 3], [5, 6], [12, 13]])
    list(2, false)
    await settled()
    expect(getWindow).toHaveBeenCalledTimes(3)
    sample = jobs.map(job => row(job.id, job.name, 'Completing', '2026-11-15 14:00:00'))
    list(3, false)
    await settled()
    sample = finished
    list(4, false)
    await settled()
    expect(starts.unresolvedCount).toBe(0)
    watcher.deliver({
      type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000,
        metrics: [...metrics, 20261115140000] }]
    })
    expect(starts.unresolvedCount).toBe(0)
    grid.select(finished)
    await jobActivity.runBulk(id, 'startJob')
    expect(api.executeObjectAction).toHaveBeenCalledTimes(10)
    expect(jobActivity.get(id)?.bulk?.lines.every(line => line.state === 'done')).toBe(true)
  })
  it('serializes completion reads and uses only the latest queued list, without mixing revisions', async () => {
    const { jobActivity, starts, api, handle } = monitor()
    jobActivity.open('c1')
    api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await starts.batch([{ connectionId: 'c1', id: nightly, name: 'Nightly' }]).send(0, crypto.randomUUID())
    starts.serverClock('c1', 20261115140000)
    const list = (seq: number, getWindow: unknown, revision = seq) => {
      handle().tables.set('agent.jobs.list:0', { descriptor: { rowsAvailable: 1 }, handle: { getWindow } } as never)
      handle().deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [
        { probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, tables: [{ table: 0, descriptor: {} as never, revision }] }
      ] })
    }
    let finish!: () => void
    const first = vi.fn(() => new Promise(resolve => { finish = () => resolve({ count: 1, text: ['Idle'] }) }))
    const skipped = vi.fn()
    const newest = vi.fn(async (_first: number, _count: number, { colStart }: { colStart: number }) =>
      ({ count: 1, text: [row(nightly, 'Nightly', 'Idle', '2026-11-15 14:00:00')[colStart]] }))
    list(1, first)
    list(2, skipped)
    list(3, newest)
    list(4, skipped, 3)
    expect(first).toHaveBeenCalledOnce()
    expect(newest).not.toHaveBeenCalled()
    finish()
    await settled()
    expect(first).toHaveBeenCalledOnce()
    expect(skipped).not.toHaveBeenCalled()
    expect(newest).toHaveBeenCalledTimes(3)
    expect(starts.completions('c1')).toBeUndefined()
  })
  it.each(['error', 'missing'] as const)('refuses stale or incomplete selections when a replacement table read returns %s', async failure => {
    const { jobActivity, api } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly')])
    await settled()
    grid.select([row(backup, 'Backup'), row(nightly, 'Ignore'), row(nightly, 'Nightly')], [{ top: 0, bottom: 0 }, { top: 2, bottom: 2 }], failure)
    await jobActivity.runBulk(id, 'startJob')
    expect(jobActivity.get(id)?.selected).toEqual([])
    expect(api.executeObjectAction).not.toHaveBeenCalled()
  })
  it('invalidates a start queue immediately on monitor close and keeps its late reply out of the new monitor', async () => {
    const { jobActivity, api } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    let reply!: () => void
    const success = { ok: true as const, value: { steps: [], messages: [], elapsedMs: 1 } }
    api.executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(success) })).mockResolvedValueOnce(success)
    const run = jobActivity.runBulk(id, 'startJob')
    await settled()
    jobActivity.closed(id)
    const reopened = jobActivity.open('c1')
    jobActivity.attachGrid(reopened, grid as unknown as LiveGrid)
    grid.select([row(backup, 'Backup')])
    await jobActivity.runBulk(reopened, 'startJob')
    expect(jobActivity.get(reopened)?.bulk?.lines[0]).toMatchObject({ state: 'done', id: backup })
    reply()
    await run
    expect(jobActivity.get(reopened)?.bulk?.lines).toHaveLength(1)
    expect(api.executeObjectAction).toHaveBeenCalledTimes(2)
  })
  it('rereads the matching Job Properties after Disable and compares unsaved edits after Enable', async () => {
    const { jobActivity, jobDocuments, api } = monitor()
    let enabled = true, version = 1
    api.describeObject.mockImplementation(async () => ({ ok: true, value: { elapsedMs: 1, agentJobDocument: {
      job: { jobId: nightly, name: 'Nightly', enabled, version, owner: 'sa', category: 'ETL', description: 'Original',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', startStepId: 1 },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['ETL'], steps: [{ id: 1, name: 'Load', subsystem: 'TSQL' }],
      alertsEditable: false, mail: { checked: false, sysadmin: true }
    } } }))
    const tab = jobDocuments.openJob('c1', 'Nightly')
    await settled()
    expect(jobDocuments.get(tab)?.draft?.enabled).toBe(true)
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    const selected = row(nightly, 'Nightly')
    grid.select([selected])
    await settled()
    enabled = false
    version++
    await jobActivity.runBulk(id, 'disable')
    await settled()
    expect(jobDocuments.get(tab)).toMatchObject({ model: { job: { version: 2 } }, draft: { enabled: false } })

    jobDocuments.updateDraft(tab, { description: 'Unsaved' })
    grid.select([[selected[0]!, 'No', ...selected.slice(2)]])
    await settled()
    enabled = true
    version++
    await jobActivity.runBulk(id, 'enable')
    await settled()
    expect(jobDocuments.get(tab)).toMatchObject({ draft: { description: 'Unsaved' }, stale: { current: { job: { enabled: true, version: 3 } } } })
    expect(jobDocuments.canSave(tab)).toBe(false)
    expect(api.executeObjectAction.mock.calls.map(([request]) => request.action)).toEqual(['disable', 'enable'])
  })
  it('Stop sends no more after the job on its way; more than the cap selected offers no verb', async () => {
    const { jobActivity, api } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    await settled()
    let answer!: () => void
    api.executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }) }))
    const run = jobActivity.runBulk(id, 'disable')
    await settled()
    expect(jobActivity.canBulk(id)).toBe(false)
    jobActivity.stopBulk(id)
    answer()
    await run
    expect(api.executeObjectAction).toHaveBeenCalledTimes(1)
    expect(jobActivity.get(id)?.bulk?.lines.map(line => [line.name, line.state])).toEqual([['Nightly', 'done'], ['Backup', 'skipped']])
    const many = Array.from({ length: agentLimits.startJobs + 1 }, (_, at) => row(`${String(at).padStart(8, '0')}-1111-1111-1111-111111111111`, `Job ${at}`))
    grid.select(many)
    await settled()
    expect(jobActivity.get(id)).toMatchObject({ overCap: true })
    // The kept jobs stop at the cap (Change category reads the whole selection when it opens); the other verbs refuse past it.
    expect(jobActivity.get(id)?.selected).toHaveLength(agentLimits.startJobs)
    expect(jobActivity.bulkUnavailable(id)).toContain(String(agentLimits.startJobs))
    expect(jobActivity.bulkUnavailable(id, 'changeCategory')).toBeUndefined()
  })
})

describe('The selected jobs', () => {
  it('stay selected while the results port is too busy to read them, and a verb waits for them', async () => {
    const { jobActivity, api } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      grid.select([row(nightly, 'Nightly')], undefined, 'busy')
      const run = jobActivity.runBulk(id, 'startJob')
      await vi.advanceTimersByTimeAsync(1_000)
      await run
    } finally { vi.useRealTimers() }
    expect(jobActivity.get(id)?.selected.map(job => job.name)).toEqual(['Nightly'])
    expect(api.executeObjectAction).toHaveBeenCalledTimes(1)
  })
  it('are counted and read while the active row\'s key is not known yet, and none are once nothing is selected', async () => {
    const { jobActivity } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    grid.forgetKey()
    await settled()
    expect(jobActivity.selectedCount(id)).toBe(2)
    expect(jobActivity.get(id)?.selected.map(job => job.name)).toEqual(['Nightly', 'Backup'])
    expect(jobActivity.bulkUnavailable(id)).toBeUndefined()
    grid.clear()
    await settled()
    expect(jobActivity.selectedCount(id)).toBe(0)
    expect(jobActivity.get(id)?.selected).toEqual([])
  })
})

describe("The status bar's running job", () => {
  it('says the outcome is unknown for a Start answered after its connection was lost, and opens no view', () => {
    const { agentJobs, handles, connections } = monitor()
    const views = handles().length
    connections.markLostBefore(2)
    agentJobs.watch('c1', { id: nightly, name: 'Nightly', lastRun: '' })
    expect(agentJobs.getSnapshot().jobs.map(entry => entry.phase)).toEqual([{ phase: 'unknown', reason: 'gone' }])
    expect(handles().length).toBe(views)
  })
  it('follows a started job in a status-only view of the watched and service probes, to its outcome, then frees the slot', async () => {
    const { agentJobs, handles } = monitor()
    agentJobs.watch('c1', { id: nightly, name: 'Nightly', lastRun: '2026-11-15 02:30:00' })
    const view = handles().at(-1)!
    expect(view.spec).toMatchObject({ source: 'agent.jobs', args: { watch: [nightly] }, whileHidden: 'statusOnly', probes: [{ probe: 'agent.jobs.watched' }, { probe: 'agent.jobs.service' }] })
    const empty = Array.from({ length: 12 }, () => null)
    view.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [1, 2, 3, 20261115140000, 1, 20261115023000, ...empty] }] })
    expect(agentJobs.getSnapshot().jobs[0].phase).toEqual({ phase: 'running', step: 2, steps: 3, retrying: false })
    view.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [4, null, 3, null, 1, 20261115140000, ...empty] }] })
    expect(agentJobs.getSnapshot().jobs[0].phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140000 })
    await settled()
    // Nothing left to follow: the view ends.
    expect(view.disposed).toBe(true)
    agentJobs.dismiss(agentJobs.getSnapshot().jobs[0].key)
    expect(agentJobs.getSnapshot().jobs).toEqual([])
  })
  it('keeps at most watchedJobs ended items per connection, dropping the oldest, so the list stays bounded', async () => {
    const { agentJobs, handles } = monitor()
    const empty = Array.from({ length: 12 }, () => null)
    const ids = Array.from({ length: 6 }, (_, at) => `3333333${at}-3333-3333-3333-333333333333`)
    for (const id of ids) {
      agentJobs.watch('c1', { id, name: id, lastRun: '2026-11-15 02:30:00' })
      handles().at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [4, null, 3, null, 1, 20261115140000, ...empty] }] })
      await settled()
    }
    const jobs = agentJobs.getSnapshot().jobs
    expect(jobs.every(entry => entry.phase.phase === 'ended')).toBe(true)
    // Each Start keeps watchedJobs ended items beside the one it adds.
    expect(jobs.map(entry => entry.id)).toEqual(ids.slice(-(agentLimits.watchedJobs + 1)).reverse())
  })
  it('says the outcome is unknown when Agent stops mid-run, and Stop sends AG-2\'s Stop Job', async () => {
    const { agentJobs, handles, api } = monitor()
    agentJobs.watch('c1', { id: nightly, name: 'Nightly', lastRun: '' })
    const key = agentJobs.getSnapshot().jobs[0].key
    await agentJobs.stop(key)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    // Seen running first, so Agent stopping is mid-run.
    handles().at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [1, 1, 3, 20261115140000, null, null, ...Array.from({ length: 12 }, () => null), 20261115140001] }] })
    expect(agentJobs.getSnapshot().jobs[0].phase).toMatchObject({ phase: 'running', step: 1, steps: 3 })
    await agentJobs.stop(key)
    expect(api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'stopJob', connectionId: 'c1', target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: nightly } }))
    handles().at(-1)!.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }] }] })
    expect(agentJobs.getSnapshot().jobs[0].phase).toEqual({ phase: 'unknown', reason: 'agentStopped' })
    const watchedView = handles().at(-1)!
    await settled()
    // Nothing left to follow: the watched view closes, and the service probe alone reads Agent's state while the job it ended
    // shows, until Agent is usable again.
    expect(watchedView.disposed).toBe(true)
    const serviceView = handles().at(-1)!
    expect(serviceView.spec).toMatchObject({ source: 'agent.jobs', args: {}, whileHidden: 'statusOnly', probes: [{ probe: 'agent.jobs.service' }] })
    serviceView.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }] }] })
    expect(agentJobs.getSnapshot()).toMatchObject({ jobs: [{ phase: { phase: 'unknown', reason: 'agentStopped' } }], agent: { c1: 'stopped' } })
    serviceView.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }] })
    await settled()
    expect(serviceView.disposed).toBe(true)
    expect(agentJobs.getSnapshot()).toMatchObject({ jobs: [{ phase: { phase: 'unknown', reason: 'agentStopped' } }], agent: {} })
    // With Agent read running since, a later follow opens no service-only view again.
    const views = handles().length
    agentJobs.watch('c1', { id: backup, name: 'Backup', lastRun: '' })
    agentJobs.dismiss(agentJobs.getSnapshot().jobs[0].key)
    expect(handles().length).toBe(views + 1)
    expect(handles().at(-1)!.disposed).toBe(true)
    agentJobs.dismiss(key)
    expect(agentJobs.getSnapshot()).toEqual({ jobs: [], agent: {}, overflow: [] })
  })
  it("dates the Start by the first sample's server clock, so a run that ended just before it is not taken for its outcome", () => {
    // The hand-over and the first sample at the same client time: the Start is the clock less a second for rounding.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000_000)
    cleanups.push(() => clock.mockRestore())
    const { agentJobs, handles } = monitor()
    agentJobs.watch('c1', { id: nightly, name: 'Nightly', lastRun: '2026-11-15 02:30:00' })
    const view = handles().at(-1)!
    const slots = (status: number, lastOutcome: number, lastRun: number) => [status, null, 3, null, lastOutcome, lastRun, ...Array.from({ length: 12 }, () => null), 20261115140000]
    view.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: slots(4, 0, 20261115135930) }] })
    expect(agentJobs.getSnapshot().jobs[0]).toMatchObject({ phase: { phase: 'starting' }, job: { requested: 20261115135959 } })
    view.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: slots(4, 1, 20261115140001) }] })
    expect(agentJobs.getSnapshot().jobs[0].phase).toEqual({ phase: 'ended', outcome: 1, lastRun: 20261115140001 })
  })
  it("a view that ends on its own (BUSY at the server's limit) leaves its jobs' outcome unknown and frees the slots", async () => {
    const { agentJobs, handles } = monitor()
    agentJobs.watch('c1', { id: nightly, name: 'Nightly', lastRun: '' })
    const view = handles().at(-1)!
    view.set({ status: 'ended', ended: { ended: 'failed', code: 'BUSY', message: 'Too many live views.', ticks: 0, elapsedMs: 1 } } as never)
    await settled()
    expect(view.disposed).toBe(true)
    expect(agentJobs.getSnapshot().jobs).toMatchObject([{ phase: { phase: 'unknown', reason: 'gone' } }])
    expect(handles().at(-1)).toBe(view)
  })
})

describe('Job Activity Monitor\'s Start Agent, F5 and row menu (AG-10)', () => {
  const stopped = { type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 1 }, { id: 'startupType', value: 2 }] }] } as const
  it('offers Start Agent through the Agent node\'s Start, greyed with its rule\'s reason, and opens its dialog where the rules allow', async () => {
    const off = monitor()
    const id = off.jobActivity.open('c1')
    off.handle().deliver(stopped as never)
    // Varia off Windows: the verb is greyed with the client rule's reason, so the chip's popover shows Start disabled with it.
    const greyed = off.jobActivity.startAgentTarget(id)!
    expect(greyed.reason).toBe('Starting and stopping SQL Server Agent needs Varia on Windows.')
    expect(off.commands.isEnabled('explorer.startAgent', greyed.args)).toBe(false)
    expect(agentBanner('stopped', off.jobActivity.get(id)?.service, !!greyed.reason, false)?.start).toBe(true)

    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const on = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    handle.deliver(stopped as never)
    const start = fixture.jobActivity.startAgentTarget(on)!
    // The monitor's own reading stands in for a state the tree has not sampled: stopped, so Start is enabled and Stop greyed.
    expect(start).toMatchObject({ args: { target: { kind: 'explorer', node: { kind: 'agent', connectionId: 'c1', agent: { windowsClient: true, state: 1, startup: 2 } } }, state: { explorerActionStartAgent: 'enabled', explorerActionStopAgent: 'disabled' } } })
    expect(start.reason).toBeUndefined()
    expect(fixture.commands.isEnabled('explorer.startAgent', start.args)).toBe(true)
    expect(await fixture.commands.execute('explorer.startAgent', start.args, 'toolbar')).toBe(true)
    expect(fixture.dialogs.current).toMatchObject({ dialog: 'startAgent', connectionId: 'c1', target: { kind: 'agent' } })
  })
  it('follows the Agent node only while the header offers Start', () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    handle.deliver({ ...stopped, samples: [{ ...stopped.samples[0], status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }] } as never)
    expect(fixture.jobActivity.startAgentOffered(id)).toBe(false)
    handle.deliver({ ...stopped, seq: 2 } as never)
    expect(fixture.jobActivity.startAgentOffered(id)).toBe(true)
    // Disabled: the chip says so and offers no Start.
    handle.deliver({ ...stopped, seq: 3, samples: [{ ...stopped.samples[0], status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 1 }, { id: 'startupType', value: 4 }] }] } as never)
    expect(fixture.jobActivity.startAgentOffered(id)).toBe(false)
  })
  it("greys Start Agent on a failover cluster instance from the monitor's own service probe, with no Object Explorer sample", () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    handle.deliver({ ...stopped, samples: [{ ...stopped.samples[0], status: [...stopped.samples[0].status, { id: 'clustered', value: 1 }] }] } as never)
    const start = fixture.jobActivity.startAgentTarget(id)!
    expect(start.args).toMatchObject({ target: { node: { agent: { clustered: true } } } })
    expect(start.reason).toMatch(/cluster/i)
    expect(fixture.commands.isEnabled('explorer.startAgent', start.args)).toBe(false)
  })
  it('binds F5 to Refresh Jobs in the monitor and leaves the View menu to the release (AG-9), as a menubar item cannot be gated', () => {
    const refresh = commandDescriptor('agent.refreshJobs')
    const f5 = refresh.keybindings?.find(binding => 'key' in binding && binding.key === 'f5')
    expect(f5).toBeDefined()
    const when = compileWhen(f5!.when!)
    expect(evaluateWhen(when, { activeDocumentIsJobActivity: true, activePanel: 'editor', liveGridFocus: true } as never)).toBe(true)
    // Object Explorer's own F5 and the query editor's keep theirs.
    expect(evaluateWhen(when, { activeDocumentIsJobActivity: true, activePanel: 'explorer' } as never)).toBe(false)
    expect(evaluateWhen(when, { activeDocumentIsJobActivity: true, activePanel: 'editor', editorFocus: true } as never)).toBe(false)
    // View › Job Activity Monitor sits with the other monitors.
    expect(commandDescriptor('agent.jobActivity').menus?.find(menu => menu.menu === 'view')).toMatchObject({ group: '2_monitor', order: 3 })
    // Enter opens the selected job in the list, which carries no Query Output menu now (its row menu is the job's).
    expect(commandDescriptor('agent.openJob').keybindings?.[0]?.when).toBe('activeDocumentIsJobActivity && liveGridFocus')
  })
  it('scripts the one job selected in the monitor from its row menu, and greys Script with several', async () => {
    const { jobActivity, api, commands } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    await settled()
    expect(commands.isEnabled('agent.scriptJob', { tabId: id })).toBe(false)
    expect(commands.unavailableReason('agent.scriptJob', { tabId: id })).toBe('Select one job to script it.')
    grid.select([row(nightly, 'Nightly')])
    await settled()
    expect(await commands.execute('agent.scriptJob', { target: { kind: 'jobActivity', tabId: id }, tabId: id }, 'menu')).toBe(true)
    await vi.waitFor(() => expect(api.scriptObjects).toHaveBeenCalled())
    expect(api.scriptObjects.mock.calls.at(-1)![0]).toMatchObject({ connectionId: 'c1', verb: 'create', targets: [{ kind: 'agentJob', name: 'Nightly' }] })
  })
  it('greys Open and Create Job Like This in the monitor unless one job is selected', async () => {
    const { jobActivity, commands } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    await settled()
    for (const command of ['agent.openJob', 'agent.createJobLike'] as const) expect(commands.isEnabled(command, { tabId: id })).toBe(false)
    expect(commands.unavailableReason('agent.openJob', { tabId: id })).toBe('Select one job to open it.')
    grid.select([row(nightly, 'Nightly')])
    await settled()
    for (const command of ['agent.openJob', 'agent.createJobLike'] as const) expect(commands.isEnabled(command, { tabId: id })).toBe(true)
  })
  it("decides the row menu's items from the grid's selection at once, before its rows are read", async () => {
    const { jobActivity, commands } = monitor()
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')])
    await settled()
    // A right-click on one row selects it just before its menu opens, while the rows are still being read.
    grid.select([row(nightly, 'Nightly')])
    expect(jobActivity.get(id)!.selected).toHaveLength(2)
    expect(jobActivity.selectedCount(id)).toBe(1)
    for (const command of ['agent.openJob', 'agent.createJobLike', 'agent.scriptJob'] as const) expect(commands.isEnabled(command, { tabId: id })).toBe(true)
    grid.clear()
    expect(jobActivity.selectedCount(id)).toBe(0)
    expect(commands.isEnabled('agent.openJob', { tabId: id })).toBe(false)
  })
  it("opens View History from the row menu on the rows a right-click selected, greyed as the bar's button is", async () => {
    const fixture = monitor(), { jobActivity, commands, logViewer } = fixture
    const id = jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    expect(commands.unavailableReason('agent.viewHistory', { tabId: id })).toBe('Select one or more jobs to view their history.')
    // The palette names no tab: over a monitor with nothing selected it still opens every job.
    const fromPalette = vi.spyOn(logViewer, 'open')
    expect(commands.isEnabled('agent.viewHistory')).toBe(true)
    expect(await commands.execute('agent.viewHistory', undefined, 'palette')).toBe(true)
    await vi.waitFor(() => expect(fromPalette).toHaveBeenCalled())
    expect(fromPalette.mock.calls.at(-1)![1]).toEqual({})
    fromPalette.mockRestore()
    grid.select([row(nightly, 'Nightly')])
    await settled()
    // A right-click on Backup selects it just before the menu's View History runs: the viewer opens on Backup, not Nightly.
    const opened = vi.spyOn(logViewer, 'open')
    grid.select([row(backup, 'Backup')])
    expect(await commands.execute('agent.viewHistory', { target: { kind: 'jobActivity', tabId: id }, tabId: id }, 'menu')).toBe(true)
    await vi.waitFor(() => expect(opened).toHaveBeenCalled())
    expect(opened.mock.calls.at(-1)![1]).toEqual({ jobs: [backup] })
    // More than the viewer checks one by one: greyed with the reason, and the palette opens every job.
    const many = (count: number) => Array.from({ length: count }, (_, at) => row(`00000000-0000-0000-0000-${String(at).padStart(12, '0')}`, `Job ${at}`))
    grid.select(many(agentLimits.historyJobs))
    expect(commands.isEnabled('agent.viewHistory', { tabId: id })).toBe(true)
    for (const count of [agentLimits.historyJobs + 1, agentLimits.startJobs + 1]) {
      grid.select(many(count))
      expect(commands.isEnabled('agent.viewHistory', { tabId: id })).toBe(false)
      expect(commands.unavailableReason('agent.viewHistory', { tabId: id })).toBe('Select at most 64 jobs to view their history.')
      fixture.documents.activate(id)
      opened.mockClear()
      expect(await commands.execute('agent.viewHistory', undefined, 'palette')).toBe(true)
      await vi.waitFor(() => expect(opened).toHaveBeenCalled())
      expect(opened.mock.calls.at(-1)![1]).toEqual({})
    }
  })
  it("lets the monitor's own service reading win for Start, and reads again at once when a start of Agent ends on its connection", () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    handle.deliver(stopped as never)
    expect(fixture.jobActivity.startAgentTarget(id)?.args).toMatchObject({ target: { node: { agent: { state: 1 } } } })
    const refreshes = vi.spyOn(handle, 'refresh')
    const run = fixture.longRuns.begin({ kind: 'startAgent', connectionId: 'c1', server: 'c1' })
    expect(refreshes).not.toHaveBeenCalled()
    run.dispose()
    expect(refreshes).toHaveBeenCalledTimes(1)
  })
})

describe('JobActivityMonitor UI (AP-3)', () => {
  it.each([true, false])('reports Suspend and Restore once, keeping notices clear of the result strip (monitor visible: %s)', async visible => {
    const fixture = monitor()
    const { jobActivity, panes, api, notifications } = fixture
    panes.set({ ...panes.getSnapshot(), editor: true })
    const id = jobActivity.open('c1'), grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) })) })
    jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    await act(async () => { grid.select([row(nightly, 'Nightly')]); await jobActivity.askSuspend(id) })
    const click = async (text: string) => act(async () => {
      Array.from(document.querySelectorAll('button')).find(button => button.textContent === text)!.click()
      await settled()
    })
    const toast = vi.spyOn(notifications, 'notify')
    const focus = vi.spyOn(jobActivity, 'focus')
    let complete!: () => void
    const delayed = new Promise<void>(resolve => { complete = resolve })
    api.executeObjectAction.mockImplementation(async () => {
      await delayed
      // A workspace switch can cover the monitor while the job request is in flight.
      panes.set({ ...panes.getSnapshot(), editor: visible }, undefined, true)
      return { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }
    })
    await click('Suspend 1 Job')
    // The dialog has closed. A slow reply must not take focus back from a person filtering the list.
    const filter = host.querySelector<HTMLInputElement>('input[placeholder="Filter Jobs"]')!
    if (visible) filter.focus()
    await act(async () => { complete(); await settled() })
    if (visible) expect(document.activeElement).toBe(filter)
    expect(host.querySelector('[aria-label="Disable Jobs results"]')?.textContent).toContain('NightlyDone')
    expect(focus).toHaveBeenCalledTimes(visible ? 1 : 0)
    expect(toast.mock.calls.map(([notice]) => notice.message)).toEqual(visible ? [] : [expect.stringContaining('Suspended 1 job')])

    // Other notices, including snapshot errors, still need to leave Close reachable.
    const stack = document.createElement('section')
    const up = () => parseFloat(stack.style.getPropertyValue('--toast-up')) || 0
    Object.defineProperties(stack, {
      offsetLeft: { value: 900 }, offsetTop: { get: () => 730 - up() },
      offsetWidth: { value: 300 }, offsetHeight: { value: 70 }
    })
    const strip = host.querySelector<HTMLElement>('.agent-bulk')!
    strip.getBoundingClientRect = () => new DOMRect(0, 700, 1200, 100)
    const clear = keepToastsClear(stack)
    cleanups.unshift(clear)
    window.dispatchEvent(new Event('resize'))
    expect(up()).toBe(visible ? 108 : 0)
    await act(async () => panes.set({ ...panes.getSnapshot(), editor: true }))
    expect(up()).toBe(108)
    vi.spyOn(jobActivity, 'readAllLiveJobs').mockResolvedValue({
      jobs: [{ id: nightly, name: 'Nightly', enabled: false }], truncated: false, filtered: false, fullVisibility: true, tableVersion: '2'
    })
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label*="Suspended (1)"]')!.click())
    await click('Restore Jobs…')
    toast.mockClear()
    await click('Restore 1 Job')
    expect(host.querySelector('[aria-label="Enable Jobs results"]')?.textContent).toContain('NightlyDone')
    expect(toast.mock.calls.map(([notice]) => notice.message)).toEqual(visible ? [] : [expect.stringContaining('Restored 1 job')])
  })

  it.each([
    ['refused', { status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'denied', ticks: 0, elapsedMs: 1 } }, 'No access to SQL Server Agent'],
    ['failed', { status: 'live', probes: { 'agent.jobs.list': { state: 'failing', intervalMs: 5000, effectiveIntervalMs: 5000, error: { probe: 'agent.jobs.list', code: 'SQL_ERROR', message: 'Deadlock victim.', terminal: false } } } }, 'Deadlock victim.'],
    ['unavailable', { status: 'live', probes: { 'agent.jobs.list': { state: 'unavailable', intervalMs: 5000, effectiveIntervalMs: 5000, note: 'Not on this server.' } } }, 'Not on this server.']
  ])('keeps the focus in the page when its first read is %s, and takes it there when opened again', async (_what, end, said) => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) })) })
    fixture.documents.focusActive()
    expect(document.activeElement?.getAttribute('role')).toBe('grid')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.jobs' && item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    await act(async () => { handle.set(end as never); await settled() })
    expect(host.textContent).toContain(said)
    expect(host.querySelector('[role="grid"]')).toBeNull()
    const refresh = document.activeElement as HTMLElement
    expect(refresh.closest('.document-actions')).not.toBeNull()
    refresh.blur()
    await fixture.commands.execute('agent.jobActivity', undefined, 'palette')
    expect(document.activeElement).toBe(refresh)
  })
  it('renders the five start outcomes once and routes activity links to the reviewed Fleet job', async () => {
    const host = document.createElement('div'), root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()) })
    const activity = vi.fn(), current = vi.fn(), review = vi.fn()
    const results = [
      { state: 'done', activity: { label: 'View activity', run: activity } },
      { state: 'alreadyRunning', message: 'Already running', activity: { label: 'View current run', run: current } },
      { state: 'failed', message: 'Permission denied.' },
      { state: 'unconfirmed', message: 'Start unconfirmed.', activity: { label: 'Check activity', run: review } },
      { state: 'skipped', message: 'Canceled.' }
    ] as const
    const lines = results.map((result, i) => ({ ...result, rowKey: String(i), jobId: String(i), connectionId: `c${i}`, serverLabel: `SQL${i}`, name: 'Nightly' }))
    await act(async () => {
      root.render(createElement(AgentBulkResults, { bulk: { verb: 'startJob', running: false, stopping: false, lines }, onStop: vi.fn(), onClose: vi.fn() }))
    })
    expect(host.querySelector('.agent-bulk-head span')?.textContent).toBe('1 requested, 1 already running, 1 unconfirmed, 1 failed, 1 not sent')
    expect(Array.from(host.querySelectorAll('.agent-bulk-state'), node => node.textContent)).toEqual(['Start requested', 'Already running', 'Failed', 'Unconfirmed', 'Not sent'])
    expect(host.textContent).not.toContain('Start unconfirmed.')
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.agent-bulk-lines button'))
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['View activity for Nightly on SQL0', 'View current run for Nightly on SQL1', 'Check activity for Nightly on SQL3'])
    buttons.forEach(button => button.click())
    for (const handler of [activity, current, review]) expect(handler).toHaveBeenCalledTimes(1)
  })
  it('keeps a Fleet tile plain at zero, and marks failures as every page does', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.fleetJobActivity.open()
    const state = fixture.fleetJobActivity.getSnapshot(), id = fixture.documents.active!.id
    const tones = async (count: number) => {
      vi.spyOn(fixture.fleetJobActivity, 'getSnapshot').mockReturnValue({ ...state, kpis: { ...state.kpis, running: count, failed: count, disabled: count, serversWithIssues: 0 } })
      const host = document.createElement('div'), root = createRoot(host)
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(FleetJobActivity, { documentId: id }) })) })
      const tiles = Array.from(host.querySelectorAll('.agent-tiles .agent-tile')).slice(0, 3).map(tile => [tile.getAttribute('data-tone'), tile.querySelector('.tile')!.hasAttribute('data-failed')])
      act(() => root.unmount())
      return tiles
    }
    expect(await tones(0)).toEqual([[null, false], [null, false], [null, false]])
    expect(await tones(2)).toEqual([['accent', false], ['error', true], [null, false]])
    vi.restoreAllMocks()
  })
  it('renders 4 KPI tiles without duplicate View chips, a single grouped toolbar with portal menus, and a split Last Run drawer', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    fixture.jobActivity.attachGrid(id, grid as unknown as LiveGrid)

    // No View ChipGroup; 4 KPI tiles act as view filters.
    expect(host.querySelector('[role="group"][aria-label="View"]')).toBeNull()
    const tiles = Array.from(host.querySelectorAll<HTMLButtonElement>('.agent-tiles .agent-tile'))
    expect(tiles).toHaveLength(4)

    // A zero is a plain number; only a count above zero takes its tile's colour, and a failed one the shared failure treatment.
    const tones = () => Array.from(host.querySelectorAll('.agent-tiles .agent-tile'), tile => [tile.getAttribute('data-tone'), tile.querySelector('.tile')!.hasAttribute('data-failed')])
    const count = (seq: number, metrics: number[]) => act(async () => {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics }] } as never)
    })
    await count(1, [0, 0, 0, 0, 0])
    expect(tones()).toEqual(tiles.map(() => [null, false]))
    await count(2, [2, 2, 2, 2, 2])
    // Disabled stays plain, never fainter than a zero.
    expect(tones()).toEqual([['accent', false], ['error', true], ['warning', false], [null, false]])

    const toolbar = host.querySelector('[role="toolbar"][aria-label="Job actions"]')!
    expect(toolbar).not.toBeNull()
    expect(toolbar.textContent).toContain('Select a job')

    // Clicking Last Run Failed tile sets aria-pressed and Clear Filters clears it.
    await act(async () => { tiles[1]!.click() })
    expect(tiles[1]!.getAttribute('aria-pressed')).toBe('true')
    const clearBtn = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Clear Filters"]')!
    expect(clearBtn.disabled).toBe(false)
    await act(async () => { clearBtn.click() })
    expect(tiles[1]!.getAttribute('aria-pressed')).toBe('false')

    // 2 selected jobs: toolbar shows "2 jobs selected", Enable / Disable and More Actions menus work via portals.
    await act(async () => { grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')]); await settled() })
    expect(toolbar.textContent).toContain('2 jobs selected')
    const enableTrigger = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Enable / Disable"]')!
    const moreTrigger = toolbar.querySelector<HTMLButtonElement>('button[aria-label="More Actions"]')!
    const lastRunTrigger = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Last Run'))!
    expect(enableTrigger.disabled).toBe(false)
    expect(moreTrigger.disabled).toBe(false)
    expect(lastRunTrigger.disabled).toBe(true)

    await act(async () => { moreTrigger.click() })
    const moreMenu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="More Actions"]')!
    expect(moreMenu).not.toBeNull()
    const menuItems = Array.from(moreMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    expect(menuItems.map(item => item.textContent)).toEqual(['Change Owner…', 'Attach Schedule…', 'Change Category…', 'View History', 'Create Job Like This…', 'Compare Job…', 'Copy Job to Server…'])
    expect(menuItems[4]!.disabled).toBe(true)
    expect(menuItems[5]!.disabled).toBe(true)
    expect(menuItems[6]!.disabled).toBe(true)
    // With more jobs than the viewer checks, View History says why it is greyed.
    expect(menuItems[3]!.disabled).toBe(false)
    await act(async () => { grid.select(Array.from({ length: agentLimits.historyJobs + 1 }, (_, at) => row(`00000000-0000-0000-0000-${String(at).padStart(12, '0')}`, `Job ${at}`))); await settled() })
    expect([menuItems[3]!.disabled, menuItems[3]!.title]).toEqual([true, 'Select at most 64 jobs to view their history.'])
    await act(async () => { grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')]); await settled() })
    await act(async () => { moreMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.body.querySelector('[role="menu"][aria-label="More Actions"]')).toBeNull()
    // Picking an item returns the focus to the menu's button, with the mouse (which leaves it on the item that goes) as with the keyboard.
    for (const detail of [1, 0]) {
      ;(document.activeElement as HTMLElement | null)?.blur()
      await act(async () => { moreTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })) })
      const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="More Actions"] [role="menuitem"]')].find(button => button.textContent === 'Change Owner…')!
      item.focus()
      await act(async () => { item.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })) })
      expect(document.body.querySelector('[role="menu"][aria-label="More Actions"]')).toBeNull()
      expect(document.activeElement, `detail ${detail}`).toBe(moreTrigger)
    }

    // 1 selected job + expanded Last Run split drawer with truncated message -> agentHistoryMessage fetches full text,
    // and Open Job / Log File Viewer open directly on state.expanded.
    await act(async () => { grid.select([row(nightly, 'Nightly')]); await settled() })
    const cutMessage = 'X'.repeat(agentLimits.gridMessageChars - 1) + '…'
    const fullMessage = cutMessage.slice(0, -1) + 'Full untruncated SQL Agent step failure message.'
    fixture.api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { message: fullMessage, elapsedMs: 1 } })
    const lastRunTable = {
      handle: {
        getSnapshot: () => ({ state: 'ready', rowsAvailable: 2 }),
        subscribe: () => () => {},
        getWindow: async () => ({
          first: 0, count: 2, colStart: 0, colEnd: 8,
          text: [
            '11', '1', 'Extract', 'Succeeded', '2026-11-15 02:30:00', '00:00:01', 'Step 1 ok.', '',
            '12', '2', 'Load', 'Failed', '2026-11-15 02:30:01', '00:00:04', cutMessage, 'error'
          ],
          flags: new Uint8Array(16)
        })
      },
      descriptor: {
        rowsAvailable: 2, truncated: true,
        columns: liveProbes['agent.jobs.list'].tables![1]!.columns.map(col => ({ name: col.name, dataType: col.dataType, wire: 'text', nullable: true, ...col.role ? { role: col.role } : {} }))
      }
    }
    handle.tables.set('agent.jobs.list:1', lastRunTable as never)
    await act(async () => {
      lastRunTrigger.click()
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [0, 1, 0, 0, 0], tables: [{ table: 1, revision: 1 }] }] } as never)
      await settled()
    })
    const lastRunSection = host.querySelector('section.agent-last-run')!
    expect(lastRunSection).not.toBeNull()
    expect(lastRunSection.querySelector('[role="separator"][aria-label="Resize last run message"]')).not.toBeNull()
    expect(lastRunSection.textContent).toContain("Only this run's newest steps are shown")
    expect(fixture.api.agentHistoryMessage).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c1', jobId: nightly, instanceId: 12, stepId: 2, runDate: 20261115 }))
    const preview = lastRunSection.querySelector('[role="region"][aria-label="Step message preview"]')!
    expect(preview.textContent).toContain('Step 2 · Load')
    expect(preview.textContent).toContain(fullMessage)
    // Only Hide the Last Run is a direct child button of .agent-last-run-head.
    const headDirectButtons = lastRunSection.querySelectorAll('.agent-last-run-head > button')
    expect(headDirectButtons).toHaveLength(1)
    expect(headDirectButtons[0]!.getAttribute('aria-label')).toBe('Hide the Last Run')

    // Direct Open Job and Log File Viewer buttons still work even if Jobs grid selection is cleared.
    await act(async () => { grid.clear(); await settled() })
    const openJobSpy = vi.spyOn(fixture.jobDocuments, 'viewJob')
    const logViewerSpy = vi.spyOn(fixture.logViewer, 'open')
    const openJobBtn = Array.from(lastRunSection.querySelectorAll<HTMLButtonElement>('.agent-last-run-actions button')).find(b => b.textContent?.includes('Open Job'))!
    const logViewerBtn = Array.from(lastRunSection.querySelectorAll<HTMLButtonElement>('.agent-last-run-actions button')).find(b => b.textContent?.includes('Log File Viewer'))!
    const focus = vi.spyOn(fixture.documents, 'focusActive')
    await act(async () => { openJobBtn.click(); logViewerBtn.click() })
    expect(focus).toHaveBeenCalledTimes(2)
    expect(openJobSpy).toHaveBeenCalledWith('c1', { id: nightly, name: 'Nightly' }, false)
    expect(logViewerSpy).toHaveBeenCalledWith('c1', { jobs: [nightly] })
  })

  it('counts and offers the picked jobs at once while the results port is too busy to read them, and acts on none but those', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1'), grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) })) })
    fixture.jobActivity.attachGrid(id, grid as unknown as LiveGrid)
    const bar = host.querySelector<HTMLElement>('[role="toolbar"][aria-label="Job actions"]')!
    const button = (name: string) => [...bar.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)!
    const shown = () => ({ count: /Select a job|\d+ jobs? selected/.exec(bar.textContent!)?.[0], off: ['Start', 'More Actions', 'Last Run'].filter(name => button(name).disabled) })
    const state = () => fixture.jobActivity.get(id)!
    expect(shown()).toEqual({ count: 'Select a job', off: ['Start', 'More Actions', 'Last Run'] })
    const jobs = [row(nightly, 'Nightly'), row(backup, 'Backup')]
    const pick = (top: number, bottom: number, again = true) => act(async () => { grid.select(jobs, [{ top, bottom }], 'busy', again); await settled() })
    await pick(0, 0, false)
    expect(state().selected).toEqual([])
    expect(shown()).toEqual({ count: '1 job selected', off: [] })
    await act(async () => { await vi.waitFor(() => expect(state().selected.map(job => job.name)).toEqual(['Nightly']), { timeout: 10_000 }) })
    // Another job picked: Last Run and Suspend Jobs… wait for it rather than take the job read before.
    await pick(1, 1)
    expect(shown()).toEqual({ count: '1 job selected', off: [] })
    expect(state().selected).toEqual([])
    await act(async () => { button('Last Run').click(); void fixture.commands.execute('agent.suspendJobs', { tabId: id }, 'toolbar'); await settled() })
    expect([state().expanded, state().suspendOpen]).toEqual([undefined, undefined])
    await act(async () => { await vi.waitFor(() => expect(state().suspendOpen).toBe(true), { timeout: 10_000 }) })
    expect(state().expanded?.name).toBe('Backup')
    expect(state().selected.map(job => job.name)).toEqual(['Backup'])
    await act(async () => fixture.jobActivity.setSuspendOpen(id, false))
    await pick(0, 1)
    expect(shown()).toEqual({ count: '2 jobs selected', off: ['Last Run'] })
  })

  const iconOf = (button: Element) => [button.textContent, button.querySelector('[data-icon]')?.getAttribute('data-icon')] as const
  it('folds verbs into More Actions by the toolbar\'s width alone, keeps the count after them, and opens a form under the list', async () => {
    const show = async (width: number) => {
      const measured = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const fixture = workbenchFixture({ windowsClient: true })
      fixture.api.push(readyBackend())
      fixture.connect(connectionInfo('c1'))
      const id = fixture.jobActivity.open('c1'), grid = new FakeGrid({ newRows: 0, following: true, lost: false })
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) })) })
      measured.mockRestore()
      fixture.jobActivity.attachGrid(id, grid as unknown as LiveGrid)
      const bar = host.querySelector<HTMLElement>('[role="toolbar"][aria-label="Job actions"]')!
      const verbs = () => [...bar.querySelectorAll('button')].map(button => button.getAttribute('aria-label') ?? button.textContent!)
      const none = verbs()
      await act(async () => { grid.select([row(nightly, 'Nightly'), row(backup, 'Backup')]); await settled() })
      expect(verbs()).toEqual(none)
      await act(async () => { bar.querySelector<HTMLButtonElement>('button[aria-label="More Actions"]')!.click() })
      const items = [...[...document.body.querySelectorAll('[role="menu"][aria-label="More Actions"]')].at(-1)!.querySelectorAll('[role="menuitem"]')]
      return { fixture, id, host, bar, verbs: none.slice(2), more: items.map(item => item.textContent), icons: [...bar.querySelectorAll('button'), ...items].map(iconOf) }
    }
    const wide = await show(1300)
    expect(wide.verbs).toEqual(['Start', 'Stop', 'Enable / Disable', 'Suspend Jobs…', 'More Actions', 'Last Run'])
    expect(wide.more[0]).toBe('Change Owner…')
    // The count is after every verb, so its text moves none of them.
    const count = [...wide.bar.querySelectorAll('span')].find(item => item.textContent === '2 jobs selected')!
    expect(wide.bar.querySelector('button[aria-label="More Actions"]')!.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const middle = await show(1000)
    expect(middle.verbs).toEqual(['Start', 'Stop', 'Enable / Disable', 'More Actions', 'Last Run'])
    expect(middle.more.slice(0, 2)).toEqual(['Suspend Jobs…', 'Change Owner…'])
    const narrow = await show(900)
    expect(narrow.verbs).toEqual(['Start', 'Stop', 'More Actions', 'Last Run'])
    expect(narrow.more.slice(0, 4)).toEqual(['Enable', 'Disable', 'Suspend Jobs…', 'Change Owner…'])

    // Each verb has its command's icon, as in the context menus.
    const icon = (id: Parameters<typeof commandDescriptor>[0]) => commandDescriptor(id).icon
    expect(icon('agent.suspendJobs')).toBe('debug-pause')
    expect(icon('agent.disableJobs')).toBe('circle-slash')
    expect(Object.fromEntries(wide.icons)['Suspend Jobs…']).toBe(icon('agent.suspendJobs'))
    expect(Object.fromEntries(narrow.icons)).toMatchObject({
      'Suspend Jobs…': icon('agent.suspendJobs'),
      Start: icon('agent.startJobs'), Stop: icon('agent.stopJobs'), Enable: icon('agent.enableJobs'), Disable: icon('agent.disableJobs'), 'Change Owner…': icon('agent.changeJobOwner'),
      'Attach Schedule…': icon('agent.attachJobSchedule'), 'Change Category…': icon('agent.changeJobCategory')
    })

    // A form comes after the list, so the jobs it is for stay where they are.
    await act(async () => { void wide.fixture.jobActivity.openForm(wide.id, 'changeOwner'); await settled() })
    const form = wide.host.querySelector('[data-bulk-form="changeOwner"]')!, list = wide.host.querySelector('.agent-jobs-grid')!
    expect(list.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('folds the Fleet toolbar\'s verbs the same way, its chips and count at the right end', async () => {
    const shown = async (width: number) => {
      const measured = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const fixture = workbenchFixture({ windowsClient: true })
      fixture.api.push(readyBackend())
      fixture.connect(connectionInfo('c1'))
      const id = fixture.fleetJobActivity.open()
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(FleetJobActivity, { documentId: id }) })) })
      measured.mockRestore()
      const bar = host.querySelector<HTMLElement>('[role="toolbar"][aria-label="Fleet job actions"]')!
      return { fixture, bar, verbs: [...bar.querySelectorAll('button')].slice(1).map(button => button.getAttribute('aria-label') ?? button.textContent!) }
    }
    const wide = await shown(1300)
    expect(wide.verbs.slice(0, -1)).toEqual(['Start', 'Stop', 'Enable / Disable', 'Suspend Jobs…', 'View Run', 'More Actions'])
    expect(Object.fromEntries([...wide.bar.querySelectorAll('button')].map(iconOf))['Suspend Jobs…']).toBe(commandDescriptor('agent.suspendJobs').icon)
    expect(wide.bar.lastElementChild!.textContent).toMatch(/^Select jobs/)
    expect((await shown(1130)).verbs.slice(0, -1)).toEqual(['Start', 'Stop', 'Enable / Disable', 'More Actions'])
    expect((await shown(1000)).verbs.slice(0, -1)).toEqual(['Start', 'Stop', 'More Actions'])
    // Its verbs have their commands' icons too.
    const { fixture, bar } = await shown(1300)
    fixture.fleetJobActivity.bulkUnavailable = () => undefined
    await act(async () => { fixture.fleetJobActivity.toggleView('running') })
    await act(async () => { bar.querySelector<HTMLButtonElement>('button[aria-label="Enable / Disable"]')!.click() })
    const items = [...document.body.querySelectorAll('[role="menu"][aria-label="Enable / Disable"] [role="menuitem"]')]
    expect(items.map(iconOf)).toEqual([['Enable', commandDescriptor('agent.enableJobs').icon], ['Disable', commandDescriptor('agent.disableJobs').icon]])
  })

  it('moves focus to the first enabled menuitem when ArrowDown is pressed on a mouse-opened toolbar menu trigger', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    fixture.jobActivity.attachGrid(id, grid as unknown as LiveGrid)

    await act(async () => { grid.select([row(nightly, 'Nightly')]); await settled() })
    const enableTrigger = host.querySelector<HTMLButtonElement>('[role="toolbar"][aria-label="Job actions"] button[aria-label="Enable / Disable"]')!
    expect(enableTrigger.disabled).toBe(false)

    await act(async () => {
      enableTrigger.focus()
      enableTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    const enableMenu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Enable / Disable"]')!
    expect(enableMenu).not.toBeNull()
    expect(document.activeElement).toBe(enableTrigger)

    await act(async () => {
      enableTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const firstEnabled = enableMenu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')!
    expect(firstEnabled.textContent).toBe('Enable')
    expect(document.activeElement).toBe(firstEnabled)
  })

  it('clears LastRunDrawer rows and preview on a direct expanded job switch while lastRunPending is true', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    const makeLastRunTable = (generation: number, getWindow: () => Promise<unknown>) => ({
      handle: { getSnapshot: () => ({ state: 'ready', rowsAvailable: 1 }), subscribe: () => () => {}, getWindow },
      descriptor: {
        generation, resultId: `r-${generation}`, rowsAvailable: 1, truncated: false,
        columns: liveProbes['agent.jobs.list'].tables![1]!.columns.map(col => ({ name: col.name, dataType: col.dataType, wire: 'text', nullable: true, ...col.role ? { role: col.role } : {} }))
      }
    })

    handle.tables.set('agent.jobs.list:1', makeLastRunTable(1, async () => ({
      first: 0, count: 1, colStart: 0, colEnd: 8,
      text: ['11', '1', 'Extract', 'Succeeded', '2026-11-15 02:30:00', '00:00:01', 'Nightly step 1 message.', ''],
      flags: new Uint8Array(8)
    })) as never)
    await act(async () => {
      fixture.jobActivity.toggleExpanded(id, { id: nightly, name: 'Nightly' })
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [0, 0, 0, 0, 0], tables: [{ table: 1, revision: 1 }] }] } as never)
      await settled()
    })
    expect(host.querySelector('[role="region"][aria-label="Step message preview"]')!.textContent).toContain('Nightly step 1 message.')

    // Direct switch from Nightly to Backup sets lastRunPending = true; stale Nightly rows must clear and stay empty until Backup resolves.
    let resolveBackupWindow!: (value: unknown) => void
    const backupWindowPromise = new Promise(resolve => { resolveBackupWindow = resolve })
    await act(async () => {
      fixture.jobActivity.toggleExpanded(id, { id: backup, name: 'Backup' })
      // A metrics-only update leaves Nightly's cached table in the handle.
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [0, 0, 0, 0, 0] }] } as never)
      await settled()
    })
    expect(fixture.jobActivity.get(id)?.lastRunPending).toBe(true)
    expect(host.querySelector('section.agent-last-run')!.textContent).not.toContain('Nightly step 1 message.')
    expect(host.querySelector('section.agent-last-run')!.textContent).toContain('Reading the last run…')

    handle.tables.set('agent.jobs.list:1', makeLastRunTable(2, () => backupWindowPromise) as never)
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.jobs.list', costMs: 1, effectiveIntervalMs: 5000, metrics: [0, 0, 0, 0, 0], tables: [{ table: 1, revision: 2 }] }] } as never)
      await settled()
    })
    const previewBeforeResolve = host.querySelector('[role="region"][aria-label="Step message preview"]')!
    expect(previewBeforeResolve.textContent).not.toContain('Nightly step 1 message.')
    expect(previewBeforeResolve.textContent).toContain('No message recorded for this step.')

    await act(async () => {
      resolveBackupWindow({
        first: 0, count: 1, colStart: 0, colEnd: 8,
        text: ['21', '1', 'BackupStep', 'Succeeded', '2026-11-15 03:00:00', '00:00:02', 'Backup step 1 message.', ''],
        flags: new Uint8Array(8)
      })
      await settled()
    })
    expect(host.querySelector('[role="region"][aria-label="Step message preview"]')!.textContent).toContain('Backup step 1 message.')
  })

  it('says in the header that Agent stopped or the jobs were not read again, moving nothing below it', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.jobs')!
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
    const workbench = { ...fixture, explorerStatus: { subscribe: () => () => {} } } as unknown as Workbench
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(JobActivityMonitor, { documentId: id }) })); await settled() })
    const sample = (seq: number, agentXps: number, serviceState: number, startupType = 2) => act(async () => {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: agentXps }, { id: 'serviceState', value: serviceState }, { id: 'startupType', value: startupType }] }] })
      await settled()
    })
    const failing = { state: 'failing' as const, intervalMs: 5000, effectiveIntervalMs: 5000, error: { probe: 'agent.jobs.list' as const, message: 'Lock request time out period exceeded.', code: 'SQL_ERROR' as const, retryInMs: 0, terminal: false } }
    const read = async (probe: object) => act(async () => { handle.set({ probes: { 'agent.jobs.list': probe } } as never); await settled() })
    const chips = () => [...host.querySelectorAll<HTMLButtonElement>('.document-header .state-chip-trigger')], pill = () => host.querySelector('.document-header .live-pill')
    const said = () => host.querySelector('.document-header [role="status"]')!.textContent
    /** What stands from the header down to the list. */
    const above = () => { const parts = [...host.querySelector('.agent-jobs')!.children].map(part => part.className); return parts.slice(0, parts.indexOf('agent-jobs-grid') + 1) }
    const popover = (name: string) => document.querySelector(`.state-chip-popover[aria-label="${name}"]`)
    await sample(1, 1, 4)
    const before = above()
    expect(before).toEqual(['agent-tiles', 'agent-jobs-toolbar', 'agent-jobs-grid'])
    expect([chips(), said()]).toEqual([[], ''])
    expect(pill()).not.toBeNull()

    // Stopped: a chip in place of the interval, whose popover says it in full and offers the Agent node's Start.
    await sample(2, 0, 1)
    expect(above()).toEqual(before)
    expect(chips().map(chip => chip.textContent)).toEqual(['Agent stopped'])
    expect(pill()).toBeNull()
    expect(said()).toContain('SQL Server Agent is not running')
    await act(async () => chips()[0]!.click())
    const start = popover('SQL Server Agent')!.querySelector('button')!
    expect(popover('SQL Server Agent')!.textContent).toContain('Next Run is not current')
    expect([start.textContent, start.disabled]).toEqual(['Start Agent…', false])
    const run = vi.spyOn(fixture.commands, 'execute').mockResolvedValue(true)
    start.focus()
    await act(async () => start.click())
    expect(run).toHaveBeenCalledWith('explorer.startAgent', expect.objectContaining({ target: expect.objectContaining({ kind: 'explorer' }) }), 'toolbar')
    expect(popover('SQL Server Agent')).toBeNull()
    expect(document.activeElement).toBe(chips()[0])
    // A Disabled service has no Start to offer.
    await sample(3, 0, 1, 4)
    await act(async () => chips()[0]!.click())
    expect(popover('SQL Server Agent')!.querySelector('button')).toBeNull()
    await sample(4, 1, 4)
    expect([chips(), popover('SQL Server Agent')]).toEqual([[], null])

    // A first read that failed shows where the jobs would be; once jobs were read, a failed one leaves them in place.
    const area = () => host.querySelector('.agent-jobs-grid')!
    await read(failing)
    expect(area().querySelector('.inline-error')?.textContent).toContain('Lock request time out')
    expect(chips()).toEqual([])
    handle.tables.set('agent.jobs.list:0', { descriptor: { columns: [], rowsAvailable: 3, truncated: false } } as never)
    await read({ ...failing })
    expect(area().querySelector('.inline-error')).toBeNull()
    expect(above()).toEqual(before)
    expect(chips().map(chip => chip.textContent)).toEqual(['Jobs not read'])
    await act(async () => chips()[0]!.click())
    const asked = handle.refreshes
    expect(popover('Jobs')!.textContent).toContain('Lock request time out')
    await act(async () => popover('Jobs')!.querySelector('button')!.click())
    expect(handle.refreshes).toBe(asked + 1)
  })
  it('keeps Between retries mutually exclusive with view tiles, coalesces Clear filters, and prevents blur-commit on Clear filters', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.jobActivity.open('c1')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.probes.some(probe => probe.probe === 'agent.jobs.list'))!

    // Activating Failed then Between retries clears view; activating Running clears status filter.
    fixture.jobActivity.applyTile(id, { view: 'failed' })
    expect(fixture.jobActivity.get(id)).toMatchObject({ view: 'failed', columnFilters: [] })
    fixture.jobActivity.applyTile(id, { status: 'Between retries' })
    expect(fixture.jobActivity.get(id)).toMatchObject({ view: 'all', columnFilters: [{ column: 'status', values: ['Between retries'] }] })
    fixture.jobActivity.applyTile(id, { view: 'running' })
    expect(fixture.jobActivity.get(id)).toMatchObject({ view: 'running', columnFilters: [] })

    // Clear filters sends one coalesced setProbe patch instead of splitting view and filter.
    fixture.jobActivity.setText(id, 'nightly')
    fixture.jobActivity.setColumnFilter(id, 'category', { values: ['ETL'] })
    const beforeClear = handle.probes.length
    fixture.jobActivity.clearFilters(id)
    expect(handle.probes.slice(beforeClear)).toEqual([
      { probe: 'agent.jobs.list', patch: { view: undefined, filter: undefined } }
    ])
    expect(fixture.jobActivity.get(id)).toMatchObject({ view: 'all', text: '', columnFilters: [] })

    // Rendered FilterBox enables Clear filters while drafting and clears without blur-committing.
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id }) }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear Filters"]')!
    expect(clearBtn.disabled).toBe(true)

    await act(async () => {
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'draft-job')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(clearBtn.disabled).toBe(false)
    expect(fixture.jobActivity.get(id)?.text).toBe('')

    const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      clearBtn.dispatchEvent(mousedown)
      clearBtn.click()
    })
    expect(mousedown.defaultPrevented).toBe(true)
    expect(input.value).toBe('')
    expect(fixture.jobActivity.get(id)?.text).toBe('')
    expect(clearBtn.disabled).toBe(true)

    // M1: clearing FilterBox to empty applies immediately without waiting 300 ms.
    await act(async () => {
      fixture.jobActivity.setText(id, 'nightly')
    })
    expect(input.value).toBe('nightly')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(fixture.jobActivity.get(id)?.text).toBe('')

    // M9: status filter with blanks or nonBlanks is never treated as the status tile being pressed.
    fixture.jobActivity.setColumnFilter(id, 'status', { values: ['Between retries'], blanks: true })
    expect(fixture.jobActivity.tilePressed(id, { status: 'Between retries' })).toBe(false)
    fixture.jobActivity.applyTile(id, { status: 'Between retries' })
    expect(fixture.jobActivity.get(id)?.columnFilters).toEqual([{ column: 'status', values: ['Between retries'] }])
    expect(fixture.jobActivity.tilePressed(id, { status: 'Between retries' })).toBe(true)
    fixture.jobActivity.setColumnFilter(id, 'status', { values: ['Between retries'], nonBlanks: true })
    expect(fixture.jobActivity.tilePressed(id, { status: 'Between retries' })).toBe(false)
    fixture.jobActivity.applyTile(id, { status: 'Between retries' })
    expect(fixture.jobActivity.get(id)?.columnFilters).toEqual([{ column: 'status', values: ['Between retries'] }])
  })
})
