import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecuteResult, StartJobRequest } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import { agentLimits } from '../src/shared/agent/catalog'
import { fleetLimits } from '../src/shared/agent/fleet'
import { AgentJobStarts, startResult } from '../src/renderer/src/agent/AgentJobStarts'
import { AgentJobStatusService } from '../src/renderer/src/agent/AgentJobStatusService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import type { ToastInput } from '../src/renderer/src/core/notifications'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { fakeLive } from './fixtures/live-handle'
import { connectionInfo, connectionOptions } from './fixtures/workbench'

const success = { ok: true as const, value: { steps: [], messages: [], elapsedMs: 1 } }
const lost = { ok: false as const, code: 'BACKEND_LOST' as const, error: 'gone' }
const id = 'aaaaaaaa-1111-1111-1111-111111111111'
const job = { id, name: 'Nightly', connectionId: 'c1' }
const request = (connectionId = 'c1', jobId = id): StartJobRequest => ({
  action: 'startJob', connectionId, requestId: crypto.randomUUID(), target: { kind: 'agentJob', name: job.name }, agentIdentity: { jobId }
})
const connection = (targetId: string, generation = 1, handle = 'c1'): LiveConnection =>
  ({ ...connectionInfo(handle), targetId, generation, options: connectionOptions })
class Connections extends SnapshotStore<readonly LiveConnection[]> {
  set(...connections: LiveConnection[]) { this.publish(connections) }
}
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

function setup(capacity?: number) {
  const connections = new Connections([connection('t1')])
  const live = fakeLive(), view = vi.fn(() => true), workspace = new WorkspaceService()
  const send = vi.fn(async (): Promise<ApiResult<ActionExecuteResult>> => success)
  const api = { executeObjectAction: send }
  const status = new AgentJobStatusService({ connections, api, live })
  const notify = vi.fn((_notice: ToastInput) => 1)
  const dismissByKey = vi.fn()
  const starts = new AgentJobStarts({ connections, api, status, view, workspace, notifications: { notify, dismissByKey }, capacity })
  cleanups.push(() => { starts.dispose(); status.dispose(); workspace.dispose() })
  const action = () => notify.mock.calls.at(-1)![0].actions![0]
  const tick = (seq: number, metrics?: (number | null)[]) => live.handles.at(-1)!.deliver({
    type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, ...metrics ? { metrics } : {} }]
  })
  return { starts, connections, status, send, view, action, tick, live, workspace, notify, dismissByKey }
}

describe('Agent start receipts', () => {
  it('tells its followers as a start ends', async () => {
    const { starts } = setup()
    const heard = vi.fn()
    starts.subscribe(heard)
    await starts.start(request(), '20261115110000')
    starts.serverClock('c1', 20261115120000)
    expect([starts.pending('c1', id), starts.lastEnded('c1', id)]).toEqual([true, undefined])
    heard.mockClear()
    starts.completions('c1')!(id, 20261115120500)
    expect(heard).toHaveBeenCalled()
    expect([starts.pending('c1', id), starts.lastEnded('c1', id)]).toEqual([false, 20261115120500])
  })
  it.each([
    ['newer than the run known before it', '20261115110000', undefined],
    ['newer than the request, with no run known before it', undefined, 20261115120000]
  ])('stops waiting for a start whose answer was lost once a run %s has ended, and still guards the job', async (_, lastRun, clock) => {
    const { starts, send } = setup()
    send.mockResolvedValueOnce(lost)
    await starts.start(request(), lastRun)
    if (clock) starts.serverClock('c1', clock)
    const seen = (stamp: number, active = false) => starts.completions('c1')?.(id, stamp, active)
    seen(20261115110000)
    seen(20261115120500, true)
    expect(starts.pending('c1', id)).toBe(true)
    seen(20261115120500)
    expect([starts.pending('c1', id), starts.lastEnded('c1', id)]).toEqual([false, 20261115120500])
    // That run may be someone else's, so the start still waits for the person.
    expect(starts.unresolvedCount).toBe(1)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('keeps waiting for a start whose answer was lost while no run can be told from an old one', async () => {
    const { starts, send } = setup()
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    starts.completions('c1')?.(id, 20261115120500)
    expect(starts.pending('c1', id)).toBe(true)
  })
  it('requires visible SQL navigation before offering review from SSIS Studio', async () => {
    const { starts, workspace, action, notify, view, send } = setup()
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    workspace.switchTo('ssis')
    const check = action()
    vi.spyOn(workspace, 'switchTo').mockReturnValueOnce(false)
    check.run()
    expect(view).not.toHaveBeenCalled()
    expect(notify.mock.calls.at(-1)![0].actions).toBeUndefined()
    view.mockReturnValueOnce(false)
    check.run()
    expect(notify.mock.calls.at(-1)![0].actions).toBeUndefined()
    workspace.switchTo('ssis')
    check.run()
    expect(workspace.active).toBe('sql')
    expect(action().label).toBe('I checked activity')
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('does not credit older history when no baseline or clock accompanies the idle sample', async () => {
    const { starts, status, tick } = setup()
    await starts.start(request())
    tick(1, [4, null, 1, null, 1, 20250101000000])
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('starting')
  })
  it.each([1, 7])('does not release a start on unchanged same-second history at status %i', async state => {
    const { starts, status, send, tick } = setup()
    const stamp = 20261115120000
    await starts.start(request())
    starts.completions('c1')?.(id, stamp)
    tick(1, [state, 1, 1, stamp, 1, stamp, ...Array(12).fill(null), stamp])
    tick(2, [4, null, 1, null, 1, stamp])
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('running')
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(1)
  })
  it.each([1, 7])('keeps an unchanged old last run guarded while active status %i lacks a start timestamp', async state => {
    const { starts, send, tick, status } = setup()
    await starts.start(request())
    tick(1, [state, 1, 1, null, 1, 20261115120000])
    tick(2, [4, null, 1, null, 1, 20261115120000])
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('running')
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('learns the active baseline before dating older reads and keeps it after another watch tick', async () => {
    const { starts, send, tick } = setup()
    await starts.start(request())
    const previous = 20261115140000
    const read = starts.completions('c1')!
    read(id, previous)
    read(id, previous, true)
    starts.serverClock('c1', previous + 1)
    tick(1, [1, 1, 1, previous + 1, null, null])
    read(id, previous)
    await starts.start(request())
    expect(send).toHaveBeenCalledOnce()
    read(id, previous + 1)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('rejects deferred evidence older than the observed active start, then removes obsolete review warnings', async () => {
    const { starts, send, tick, status, action, dismissByKey } = setup()
    const start = request()
    await starts.start(start)
    const read = starts.completions('c1')!
    read(id, 20261115140000)
    tick(1, [1, 1, 1, 20261115140001, null, null, ...Array(12).fill(null), 20261115140001])
    await starts.start(request())
    expect(send).toHaveBeenCalledOnce()
    status.dismiss(status.getSnapshot().jobs[0].key)
    await starts.start(request())
    action().run()
    expect(action().label).toBe('I checked activity')
    read(id, 20261115140001)
    expect(starts.unresolvedCount).toBe(0)
    expect(dismissByKey).toHaveBeenCalledWith(`agent-start-review:${start.requestId}`)
    expect(dismissByKey).toHaveBeenCalledWith(expect.stringContaining('agent-start-blocked:'))
  })
  it('does not credit same-second history on the first active Properties sample', async () => {
    const { starts, send } = setup()
    await starts.start(request())
    const read = starts.completions('c1')!
    const stamp = 20261115140000
    read(id, stamp)
    read(id, stamp, true, stamp)
    starts.serverClock('c1', stamp)
    await starts.start(request())
    expect(send).toHaveBeenCalledOnce()
  })
  it('keeps the first observed baseline after dismissal while a job moves through Completing to idle', async () => {
    const { starts, send, status } = setup()
    await starts.start(request(), '2026-11-15 13:00:00')
    status.dismiss(status.getSnapshot().jobs[0].key)
    starts.serverClock('c1', 20261115140000)
    const read = starts.completions('c1')!
    read(id, 20261115130000, true)
    read(id, 20261115140000, true)
    expect(starts.unresolvedCount).toBe(1)
    read(id, 20261115140000, false)
    expect(starts.unresolvedCount).toBe(0)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('does not treat this run as the previous run when the first active row is Completing', async () => {
    const { starts, send } = setup()
    await starts.start(request(), '2026-12-14 08:00:00')
    starts.serverClock('c1', 20261214090005)
    const read = starts.completions('c1')!
    read(id, 20261214090010, true)
    await starts.start(request())
    expect(send).toHaveBeenCalledOnce()
    read(id, 20261214090010, false)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('keeps a quick restart guarded when a new idle read repeats the previous completion', async () => {
    const { starts, send, tick } = setup()
    const previous = 20261115140000
    await starts.start(request())
    starts.serverClock('c1', previous)
    starts.completions('c1')!(id, previous)
    await starts.start(request())
    tick(1, [4, null, 1, null, 1, previous, ...Array(12).fill(null), previous + 1])
    starts.completions('c1')!(id, previous)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
    starts.completions('c1')!(id, previous + 1)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(3)
  })
  it('uses a single start’s known last run and explains how to obtain a missing server clock', async () => {
    const { starts, status, send } = setup()
    await starts.start(request(), '2026-11-15T14:00:00')
    status.dismiss(status.getSnapshot().jobs[0].key)
    expect(starts.reviewGroups()[0].items[0].status).toContain('server time')
    starts.serverClock('c1', 20261115140001)
    expect(starts.reviewGroups()[0].items[0].status).not.toContain('server time')
    starts.completions('c1')!(id, 20261115140000)
    await starts.start(request())
    expect(send).toHaveBeenCalledOnce()
  })
  it('keeps the guard through delayed activity and retries, then releases on an observed completion', async () => {
    const { starts, send, tick, action } = setup()
    await starts.start(request())
    expect(action().label).toBe('View activity')
    tick(1, [4, null, 1, null, null, null])
    tick(2, [3, 1, 1, 20261115140000, 0, 20261115013000])
    await starts.start(request('c1', id.toUpperCase()))
    expect(send).toHaveBeenCalledTimes(1)
    tick(3, [4, null, 1, null, 1, 20261115140000])
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('releases a fast job seen only in the first server-dated idle sample and auto-hides success', async () => {
    const { starts, send, tick, notify } = setup()
    await starts.start(request())
    expect(notify.mock.calls.at(-1)![0]).toMatchObject({ autoHide: true })
    tick(1, [4, null, 1, null, 1, 20261115140000, ...Array(12).fill(null), 20261115140000])
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
    expect(starts.unresolvedCount).toBe(0)
  })

  it.each(['missed', 'dismissed', 'lost', 'error'] as const)('requires explicit review after a %s observation and never replays', async mode => {
    const { starts, send, tick, view, action, status } = setup()
    if (mode === 'lost') send.mockResolvedValueOnce(lost)
    await starts.start(request())
    if (mode === 'missed') for (let i = 1; i <= 5; i++) tick(i, [4, null, 1, null, null, null])
    if (mode === 'error') for (let i = 1; i <= 5; i++) tick(i)
    if (mode === 'dismissed') status.dismiss(status.getSnapshot().jobs[0].key)
    await starts.start(request())
    expect(action().label).toBe('Check activity')
    action().run()
    expect(view).toHaveBeenCalledWith('c1', { id, name: job.name })
    expect(action().label).toBe('I checked activity')
    const review = action()
    await starts.start(request())
    review.run()
    expect(send).toHaveBeenCalledTimes(1)
    await starts.start(request())
    review.run()
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('keeps results and guard identities beyond the watcher cap, even with the same job name', async () => {
    const { starts, send, status, action, view, connections } = setup()
    const jobs = [job, ...Array.from({ length: agentLimits.watchedJobs }, () => ({ ...job, id: crypto.randomUUID() }))]
    const batch = starts.batch(jobs)
    const results = []
    for (let i = 0; i < jobs.length; i++) results.push(await batch.send(i, crypto.randomUUID()))
    expect(results.every(result => result.state === 'done')).toBe(true)
    expect(status.getSnapshot().jobs).toHaveLength(agentLimits.watchedJobs)
    expect(starts.unresolvedCount).toBe(0)
    await starts.start(request())
    expect(action().label).toBe('View activity')
    expect(send).toHaveBeenCalledTimes(jobs.length)
    results[0].activity!.run()
    expect(view).toHaveBeenCalledWith('c1', { id, name: job.name })
    expect(starts.reviewGroups()).toEqual([])
    connections.set(connection('t1', 2))
    expect(starts.reviewGroups()[0].items.find(item => item.jobId === id)?.status).toContain('Start accepted')
  })

  it('only moves displaced jobs to review after five minutes without active observations, keeping the guards', async () => {
    vi.useFakeTimers()
    try {
      const { starts, send } = setup()
      const jobs = Array.from({ length: 5 }, () => ({ ...job, id: crypto.randomUUID() }))
      const batch = starts.batch(jobs)
      for (const [index, item] of jobs.entries()) await batch.send(index, item.id)
      vi.advanceTimersByTime(240_000)
      starts.completions('c1')!(jobs[0].id, 0, true)
      expect(starts.unresolvedCount).toBe(0)
      vi.advanceTimersByTime(60_000)
      expect(starts.reviewGroups()[0].items.map(item => item.jobId)).toEqual([jobs[1].id])
      await starts.start(request('c1', jobs[1].id))
      expect(send).toHaveBeenCalledTimes(5)
      starts.serverClock('c1', 20261214100000)
      starts.completions('c1')!(jobs[0].id, 20261214100000)
      vi.advanceTimersByTime(300_000)
      expect(starts.unresolvedCount).toBe(1)
    } finally { vi.useRealTimers() }
  })

  it('reserves a whole selection or none, releases unsent reservations and offers review when full', async () => {
    const { starts, send, action } = setup(2)
    const other = { ...job, id: crypto.randomUUID() }
    const pending = starts.batch([job, other])
    await starts.start(request())
    expect(send).not.toHaveBeenCalled()
    pending.cancel()
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    const oversized = starts.batch([other, { ...job, id: crypto.randomUUID() }])
    expect(await oversized.send(0, 'first')).toMatchObject({ state: 'skipped', activity: { label: 'Review starts' } })
    expect(await oversized.send(1, 'second')).toMatchObject({ state: 'skipped' })
    await starts.start(request('c1', other.id))
    await starts.start(request('c1', crypto.randomUUID()))
    expect(action().label).toBe('Review starts')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('offers a reachable review at capacity and names the actual job being reviewed', async () => {
    const { starts, connections, send, view } = setup(2)
    send.mockResolvedValue(lost)
    await starts.start(request())
    connections.set(connection('t2', 2, 'next'))
    const jobId = crypto.randomUUID()
    await starts.start(request('next', jobId))
    const result = await starts.batch([{ ...job, connectionId: 'next', name: 'Other' }]).send(0, 'third')
    expect(result.activity?.target).toContain('Nightly')
    result.activity?.run()
    expect(view).toHaveBeenCalledWith('next', { name: 'Nightly', id: jobId })
  })

  it('keeps a lost request on its authenticated target across migration and rejects its late reply', async () => {
    const { starts, send, connections, action, status, view, dismissByKey } = setup()
    let reply!: () => void
    send.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(success) }))
    const first = starts.start(request())
    connections.set(connection('t2', 2, 'new'))
    starts.coalesceTarget('t1', 't2')
    await starts.start(request('new'))
    expect(action().label).toBe('Check activity')
    action().run()
    expect(view).toHaveBeenCalledWith('new', { id, name: job.name })
    action().run()
    expect(dismissByKey).toHaveBeenCalledWith(`agent-start-blocked:t2:${id}`)
    await starts.start(request('new'))
    const key = status.getSnapshot().jobs[0].key
    reply()
    expect(await first).toMatchObject({ ok: false })
    await starts.start(request('new'))
    expect(status.getSnapshot().jobs.map(item => item.key)).toEqual([key])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('rechecks queued starts when authenticated coalescing introduces a conflict mid-batch', async () => {
    const { starts, send, connections } = setup()
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    connections.set(connection('t2', 2, 'new'))
    const batch = starts.batch([{ ...job, connectionId: 'new', id: crypto.randomUUID() }, { ...job, connectionId: 'new' }])
    await batch.send(0, 'first')
    starts.coalesceTarget('t1', 't2')
    expect(await batch.send(1, 'second')).toMatchObject({ state: 'skipped', activity: { label: 'Check activity' } })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('moves only terminal probe errors to review (terminal = %s)', async terminal => {
    const { starts, send, live, action } = setup()
    await starts.start(request())
    for (let seq = 1; seq <= (terminal ? 1 : 4); seq++) live.handles.at(-1)!.deliver({
      type: 'live.tick', seq, sampledAt: seq, samples: [], errors: [{ probe: 'agent.jobs.watched', terminal, message: 'Gone', code: terminal ? 'PERMISSION_DENIED' : 'TIMEOUT', retryInMs: 0 }]
    })
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(1)
    expect(action().label).toBe(terminal ? 'Check activity' : 'View activity')
  })

  it('releases an accepted start from its restored watch only on the original authenticated target', async () => {
    const { starts, connections, status, tick, send } = setup(1)
    await starts.start(request())
    tick(1, [1, 1, 1, 20261115140000, 0, 20261115013000])
    const key = status.getSnapshot().jobs[0].key
    connections.set()
    expect(starts.unresolvedCount).toBe(1)
    connections.set(connection('other', 2))
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('unknown')
    expect(starts.unresolvedCount).toBe(1)
    connections.set(connection('t1', 3, 'c2'))
    expect(status.getSnapshot().jobs[0]).toMatchObject({ key, connectionId: 'c2', phase: { phase: 'starting' } })
    await starts.start(request('c2'))
    expect(send).toHaveBeenCalledTimes(1)
    tick(2, [4, null, 1, null, 1, 20261115140000])
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('ended')
    expect(starts.unresolvedCount).toBe(0)
    await starts.start(request('c2'))
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each(['paused', 'dormant'] as const)('resumes a hidden %s watch and records its end', async state => {
    const { starts, live, tick, status, send } = setup()
    await starts.start(request())
    tick(1, [1, 1, 1, 20261115140000, 0, 20261115013000])
    live.handles[0].set({ status: state, pausedBy: 'hidden' })
    await Promise.resolve()
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('running')
    live.handles[0].set({ status: 'live', pausedBy: undefined })
    tick(2, [4, null, 1, null, 1, 20261115140000])
    expect(status.getSnapshot().jobs[0].phase.phase).toBe('ended')
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each(['lost', 'ended'] as const)('allows review when a live slot becomes %s', async state => {
    const { starts, send, live, action } = setup()
    await starts.start(request())
    live.handles[0].set({ status: state })
    await Promise.resolve()
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(1)
    expect(action().label).toBe('Check activity')
  })

  it('treats malformed successes and ambiguous transport failures as unconfirmed', () => {
    for (const invalid of [{ ok: true }, { ok: true, value: {} }, { ok: false, code: 'RESPONSE_TOO_LARGE' }, { ok: false, code: 'DUPLICATE_REQUEST' }])
      expect(startResult(invalid as never).state).toBe('unconfirmed')
  })

  it('protects ambiguous starts and replacement requests against late history, old acknowledgments and reconnects', async () => {
    const { starts, send, connections } = setup(1)
    connections.set({ ...connection('t1'), targetId: undefined })
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    starts.serverClock('c1', 20261115140000)
    starts.completions('c1')?.(id, 20261115140000)
    expect(starts.unresolvedCount).toBe(1)
    connections.set(connection('t2', 2))
    const stale = starts.reviewGroups()[0]
    stale.acknowledge()
    expect(starts.unresolvedCount).toBe(0)
    await starts.start(request())
    const oldRead = starts.completions('c1')!
    starts.serverClock('c1', 20261115140000)
    oldRead(id, 20261115000000)
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
    oldRead(id, 20261115140000)
    send.mockResolvedValueOnce(lost)
    await starts.start(request())
    oldRead(id, 20261115140000)
    stale.acknowledge()
    expect(starts.unresolvedCount).toBe(1)
  })

  it('dispatches the full Fleet selection through real watches without scanning every receipt per send', async () => {
    const servers = Array.from({ length: fleetLimits.maxServersCap }, (_, i) => connection(`target${i}`, 1, `server${i}`))
    const connections = new Connections(servers)
    const jobs = servers.flatMap(server => Array.from({ length: agentLimits.startJobs }, () => ({
      ...job, connectionId: server.id, id: crypto.randomUUID()
    })))
    const workspace = new WorkspaceService()
    const api = { executeObjectAction: async () => success }
    const status = new AgentJobStatusService({ connections, api, live: fakeLive() })
    const starts = new AgentJobStarts({ connections, workspace, view: vi.fn(), notifications: { notify: vi.fn() }, api, status })
    cleanups.push(() => { starts.dispose(); status.dispose(); workspace.dispose() })
    const batch = starts.batch(jobs)
    // Reservation may scan the registry once. Dispatch observes just the bounded set of live slots.
    const iterations = vi.spyOn(starts['receipts'], Symbol.iterator)
    const visits = vi.spyOn(starts['receipts'], 'forEach')
    for (const [index, item] of jobs.entries()) await batch.send(index, item.id)
    expect(iterations).not.toHaveBeenCalled()
    expect(visits).not.toHaveBeenCalled()
    expect(status.getSnapshot().jobs).toHaveLength(servers.length * agentLimits.watchedJobs)
    expect(starts.unresolvedCount).toBe(0)
    for (const server of servers) {
      starts.serverClock(server.id, 20261115140000)
      const completed = starts.completions(server.id)!
      for (const item of jobs) if (item.connectionId === server.id) completed(item.id, 20261115140000)
      expect(starts.completions(server.id)).toBeUndefined()
    }
    expect(starts.unresolvedCount).toBe(0)
  })

  it('separates definite refusals from transport failures and Agent availability', async () => {
    const { starts, send, action } = setup()
    send.mockResolvedValueOnce({ ...success, value: { ...success.value, error: { code: 'JOB_STATE', retryable: false, message: 'Already running.' } } })
    await starts.start(request())
    expect(action().label).toBe('View current run')
    await starts.start(request())
    expect(send).toHaveBeenCalledTimes(2)
    expect(startResult({ ...success, value: { ...success.value, error: { code: 'AGENT_STOPPED', retryable: false, message: 'stopped' } } })).toMatchObject({ state: 'failed', message: expect.stringContaining('Agent unavailable') })
    expect(startResult({ ...success, value: { ...success.value, error: { code: 'TIMEOUT', retryable: true, message: 'timeout' } } })).toMatchObject({ state: 'unconfirmed' })
  })
})
