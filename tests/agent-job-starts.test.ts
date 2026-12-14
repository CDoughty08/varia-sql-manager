import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecuteResult, StartJobRequest } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import { agentLimits } from '../src/shared/agent/catalog'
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
  const starts = new AgentJobStarts({ connections, api, status, view, workspace, notifications: { notify }, capacity })
  cleanups.push(() => { starts.dispose(); status.dispose(); workspace.dispose() })
  const action = () => notify.mock.calls.at(-1)![0].actions![0]
  const tick = (seq: number, metrics?: (number | null)[]) => live.handles.at(-1)!.deliver({
    type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, ...metrics ? { metrics } : {} }]
  })
  return { starts, connections, status, send, view, action, tick, live, workspace, notify }
}

describe('Agent start receipts', () => {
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
    tick(1, [state, 1, 1, stamp, 1, stamp])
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

  it.each(['fast', 'missed', 'dismissed', 'lost', 'error'] as const)('requires explicit review after a %s observation and never replays', async mode => {
    const { starts, send, tick, view, action, status } = setup()
    if (mode === 'lost') send.mockResolvedValueOnce(lost)
    await starts.start(request())
    if (mode === 'fast') tick(1, [4, null, 1, null, 1, 20261115140000, ...Array(12).fill(null), 20261115140000])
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
    const { starts, send, status, action } = setup()
    const jobs = [job, ...Array.from({ length: agentLimits.watchedJobs }, () => ({ ...job, id: crypto.randomUUID() }))]
    const batch = starts.batch(jobs)
    const results = []
    for (let i = 0; i < jobs.length; i++) results.push(await batch.send(i, crypto.randomUUID()))
    expect(results.every(result => result.state === 'done')).toBe(true)
    expect(status.getSnapshot().jobs).toHaveLength(agentLimits.watchedJobs)
    await starts.start(request())
    expect(action().label).toBe('Check activity')
    expect(send).toHaveBeenCalledTimes(jobs.length)
    results[0].activity!.run()
    expect(action().label).toBe('I checked activity')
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
    const { starts, send, connections, action, status, view } = setup()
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
