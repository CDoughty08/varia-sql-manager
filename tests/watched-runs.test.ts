// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentJobStatus from '../src/renderer/src/agent/AgentJobStatus'
import { AgentJobStatusService } from '../src/renderer/src/agent/AgentJobStatusService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { watchOverflowLimit } from '../src/renderer/src/services/watch-overflow'
import { ssisWatchedProbe } from '../src/renderer/src/ssis/SsisWatchedService'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { fakeLive } from './fixtures/live-handle'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function setup(confirmStop?: boolean) {
  const f = workbenchFixture({ settings: { 'ssisStudio.enabled': true, ...confirmStop === undefined ? {} : { 'integrationServices.confirmStop': confirmStop } } })
  cleanups.push(() => f.dispose())
  f.api.push(readyBackend())
  f.connect(connectionInfo('east'))
  f.connect(connectionInfo('west'))
  const run = (executionId: number, connectionId = 'east') => f.ssisWatched.watch({
    connectionId, server: connectionId + '.example', label: connectionId, executionId, folder: 'EDW', project: 'Nightly', package: 'Load.dtsx'
  })
  const job = (index: number, server = 'east') => f.agentJobs.watch(server, {
    id: `f2f2f2f2-0000-4000-8000-${String(index).padStart(12, '0')}`, name: `Job ${index}`, lastRun: ''
  })
  const render = async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(AgentJobStatus) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    return host
  }
  return { f, run, job, render }
}
const dialog = () => document.querySelector<HTMLElement>('[role=dialog][aria-label="Watched runs"]')!
const button = (pattern: RegExp) => [...document.querySelectorAll('button')].find(item => pattern.test(item.getAttribute('aria-label') ?? item.textContent ?? ''))!
const click = async (pattern: RegExp) => { await act(async () => { button(pattern).click() }) }

describe('The shared Watching chooser', () => {
  it('names the outcome in the chip and describes each run link with just its own status', async () => {
    const { f, run, job, render } = setup()
    run(21)
    f.live.handles.at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
      { probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [0, 0, 0, 0, 0, 0] }
    ] })
    job(7)
    f.live.handles.at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
      { probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [1, 1, 2, 20261115120000, null, null] }
    ] })
    await render()
    await click(/^Watching 1 · SSIS: Load · Status unknown #21$/)
    const description = (link: HTMLButtonElement) => document.getElementById(link.getAttribute('aria-describedby')!)?.textContent
    expect(description(button(/^Open Execution .*#21 on east/))).toBe('Status unknown')
    expect(description(button(/^View Job Activity for Job 7 on east/))).toBe('running step 1 of 2')
    expect(dialog().textContent).not.toContain('Watching 0')
    expect(dialog().textContent).toContain('SQL Server Agent · Watching 1')
    await click(/^Dismiss Job 7 on east/)
    expect(dialog().querySelector('h2')?.textContent).toBe('Watched runs')
  })

  it('groups both workloads by connection, exposes displaced watches and opens the exact SSIS run from Studio', async () => {
    const { f, run, job, render } = setup()
    for (let i = 1; i <= 4; i++) { run(i); job(i) }
    run(1, 'west')
    expect(f.ssisWatched.getSnapshot().overflow).toMatchObject([{ connectionId: 'east', executionId: 1 }])
    expect(f.agentJobs.getSnapshot().overflow).toMatchObject([{ connectionId: 'east', name: 'Job 1' }])
    const current = f.live.handles.filter(handle => !handle.disposed)
    expect(current.filter(handle => handle.spec.source === 'ssis.watched').map(handle => handle.spec.args)).toEqual([{ watch: [4, 3, 2] }, { watch: [1] }])
    expect(current.find(handle => handle.spec.source === 'agent.jobs')?.spec.args).toEqual({ watch: f.agentJobs.getSnapshot().jobs.map(item => item.id) })
    expect(f.workspace.switchTo('ssis')).toBe(true)
    const open = vi.spyOn(f.operations, 'openRunTab').mockImplementation(() => {
      expect(f.workspace.active).toBe('sql')
      return 'tab'
    })
    const host = await render()
    expect(host.textContent).toContain('Watching 7 · 2 no longer followed')
    await click(/^Watching 7/)
    expect(dialog().querySelectorAll('section')).toHaveLength(2)
    expect(dialog().querySelectorAll('[role=group]')).toHaveLength(3)
    expect(dialog().querySelectorAll('[data-displaced=true]')).toHaveLength(2)
    expect(dialog().textContent).toContain('SQL Server Agent · Watching 3')
    expect(button(/^Stop .*#1 on east/)).toBeUndefined()
    expect(button(/^Stop .*#4 on east/)).toBeDefined()
    expect(button(/^Stop Job /)).toBeUndefined()
    await click(/^Open Execution .*#1 on east/)
    expect(open).toHaveBeenCalledWith('east', 1)
    expect(dialog()).toBeNull()
    expect(f.api.executeSsis).not.toHaveBeenCalled()
  })

  it('guards each Stop by its live binding and exact job ID or execution and package path', async () => {
    const { f, run, job, render } = setup()
    run(21)
    job(7)
    const handle = f.live.handles.at(-1)!
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1,
      effectiveIntervalMs: 5000, metrics: [1, 1, 2, 20261115120000, null, null] }] })
    const agent = f.agentJobs.getSnapshot().jobs[0]
    const ssis = f.ssisWatched.getSnapshot().runs[0]
    await render()
    await click(/^Watching 2/)
    await f.agentJobs.stop(agent.key, { ...agent, generation: 99 })
    await f.ssisWatched.stop(ssis.key, { ...ssis, generation: 99 })
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    await click(/^Stop Job 7 on east/)
    expect(f.api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'east', action: 'stopJob', agentIdentity: { jobId: agent.id }
    }))
    await click(/^Stop .*#21 on east/)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    await click(/^Cancel$/)
    expect(document.activeElement).toBe(button(/^Stop .*#21 on east/))
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    await click(/^Stop .*#21 on east/)
    await click(/^Confirm Stop Operation .*#21 on east/)
    expect(f.api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'east', action: { verb: 'stopOperation', operationId: 21,
        expectedExecution: { folder: 'EDW', project: 'Nightly', package: 'Load.dtsx' } }
    }))
  })

  it.each(['dismissed', 'displaced', 'retained'] as const)('reports a deferred Agent Stop failure once when its watch is %s', async mode => {
    const { f, job } = setup()
    job(1)
    f.live.handles.at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched',
      costMs: 1, effectiveIntervalMs: 5000, metrics: [1, 1, 2, 20261115120000, null, null] }] })
    const entry = f.agentJobs.getSnapshot().jobs[0]
    let finish!: () => void
    f.api.executeObjectAction.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: false, error: 'Permission denied' })
    }))
    const pending = f.agentJobs.stop(entry.key, entry)
    if (mode === 'dismissed') f.agentJobs.dismiss(entry.key)
    if (mode === 'displaced') for (const id of [2, 3, 4]) job(id)
    finish()
    await pending
    expect(f.api.executeObjectAction).toHaveBeenCalledOnce()
    const current = f.agentJobs.getSnapshot().jobs.find(item => item.key === entry.key)
    const notices = f.notifications.getSnapshot().visible.filter(toast => toast.message.includes('Stop Job failed'))
    if (mode === 'retained') {
      expect(current?.error).toBe('Stop Job failed: Permission denied')
      expect(notices).toHaveLength(0)
    } else {
      expect(current).toBeUndefined()
      expect(notices).toMatchObject([{ severity: 'error', message: `${entry.server} · Job 1 · Stop Job failed: Permission denied` }])
    }
  })

  it.each(['dismissed', 'displaced'] as const)('reports a pending Stop on the original execution after its watch is %s', async mode => {
    const { f, run } = setup()
    run(21)
    const watch = f.ssisWatched.getSnapshot().runs[0]
    let finish!: () => void
    f.api.executeSsis.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(mode === 'dismissed' ? { ok: false, error: 'Permission denied' }
        : { ok: true, value: { steps: [], elapsedMs: 1 } })
    }))
    const pending = f.ssisWatched.stop(watch.key, watch)
    if (mode === 'dismissed') f.ssisWatched.dismiss(watch.key)
    else for (const id of [22, 23, 24]) run(id)
    expect(f.operations.stopPending(watch.connectionId, watch.generation, watch.executionId)).toBe(true)
    expect(f.ssisWatched.getSnapshot().runs.some(item => item.key === watch.key)).toBe(false)
    finish()
    await pending
    expect(f.operations.stopPending(watch.connectionId, watch.generation, watch.executionId)).toBe(false)
    expect(f.notifications.getSnapshot().visible.at(-1)).toMatchObject({
      severity: mode === 'dismissed' ? 'error' : 'info',
      message: expect.stringContaining(mode === 'dismissed' ? 'east · #21 · Stop Operation failed: Permission denied'
        : 'east · #21 · Stop Operation sent for operation 21.')
    })
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
    expect(f.ssisWatched.getSnapshot().runs.some(item => item.key === watch.key)).toBe(false)
  })

  it.each(['watch', 'tab'])('shares one in-flight Stop when the first request comes from %s', async first => {
    const { f, run, render } = setup(first === 'watch')
    run(21)
    f.api.executionSsis.mockResolvedValue({ ok: true, value: { elapsedMs: 1, model: {
      overview: { id: 21, folder: 'EDW', project: 'Nightly', package: 'Load.dtsx', status: 2,
        now: '2026-05-01T10:00:00Z', caller: 'sa', executedAs: 'sa', use32bit: false },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    } } })
    const tab = f.operations.openRunTab('east', 21)
    await vi.waitFor(() => expect(f.operations.stoppable(tab)).toBe(true))
    let finish!: () => void
    f.api.executeSsis.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { steps: [], elapsedMs: 1 } })
    }))
    await render()
    await click(/^Watching 1/)
    await act(async () => { await f.operations.requestStop(tab) })
    const pendingQuestion = f.operations.get(tab)?.confirm
    if (first === 'watch') {
      expect(pendingQuestion).toBeDefined()
      await click(/^Stop .*#21 on east/)
      await click(/^Confirm Stop Operation .*#21 on east/)
      expect(f.operations.get(tab)?.confirm).toBeUndefined()
    }
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
    expect(button(/^Stop .*#21 on east/).disabled).toBe(true)
    expect(f.operations.stoppable(tab)).toBe(false)
    const watch = f.ssisWatched.getSnapshot().runs[0]
    await act(async () => {
      await f.ssisWatched.stop(watch.key, watch)
      await f.operations.requestStop(tab)
    })
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
    await act(async () => { finish() })
    if (pendingQuestion) await act(async () => f.operations.answerStop(tab, true, pendingQuestion))
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
    expect(button(/^Stop .*#21 on east/).disabled).toBe(false)
    expect(f.operations.stoppable(tab)).toBe(true)
  })

  it.each([1, 7])('keeps Stop off when a delayed first sample already shows a successor job run (status %i)', async status => {
    const { f } = setup()
    f.agentJobs.watch('east', { id: crypto.randomUUID(), name: 'Nightly', lastRun: '' }, performance.now() - 125000)
    const handle = f.live.handles.at(-1)!
    for (let seq = 1; seq <= 2; seq++) {
      handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000,
        metrics: [status, 1, 2, 20261115120200, 1, seq === 1 ? 20261115120000 : null, ...Array(12).fill(null), 20261115120202] }] })
      const entry = f.agentJobs.getSnapshot().jobs[0]
      expect(entry.stopReady).toBe(false)
      await f.agentJobs.stop(entry.key, entry)
    }
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
  })

  it('withdraws Agent Stop on pauses, idle samples and a successor execution', async () => {
    const { f, job, render } = setup()
    job(2)
    const handle = f.live.handles.at(-1)!
    const tick = (seq: number, status: number, stamp: number | null) => handle.deliver({
      type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1,
        effectiveIntervalMs: 5000, metrics: [status, 1, 2, stamp, null, null] }]
    })
    tick(1, 1, 20261115120000)
    const original = f.agentJobs.getSnapshot().jobs[0]
    await render()
    await click(/^Watching 1/)
    expect(button(/^Stop Job 2/)).toBeDefined()
    await act(async () => { handle.set({ status: 'paused', pausedBy: 'hidden' }) })
    expect(button(/^Stop Job 2/)).toBeUndefined()
    await act(async () => { handle.set({ status: 'live' }); tick(2, 1, 20261115120000) })
    expect(button(/^Stop Job 2/)).toBeDefined()
    await act(async () => { tick(3, 4, null) })
    expect(button(/^Stop Job 2/)).toBeUndefined()
    await act(async () => { tick(4, 1, 20261115120100) })
    expect(button(/^Stop Job 2/)).toBeUndefined()
    await f.agentJobs.stop(original.key, original)
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
  })

  it.each([1, 8])('continues watching without a Stop for SSIS status %i', async status => {
    const { f, run, render } = setup()
    run(21)
    const entry = f.ssisWatched.getSnapshot().runs[0]
    f.live.handles.at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
      { probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [status, 1, 0, 1, 0, 0] }
    ] })
    await render()
    await click(/^Watching 1/)
    expect(button(/^Stop /)).toBeUndefined()
    await f.ssisWatched.stop(entry.key, entry)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
  })

  it('does not navigate on a refused workspace switch', async () => {
    const { f, job, render } = setup()
    job(1)
    f.workspace.switchTo('ssis')
    vi.spyOn(f.workspace, 'switchTo').mockReturnValue(false)
    const open = vi.spyOn(f.jobActivity, 'open')
    const report = vi.spyOn(f.commands, 'reportError')
    await render()
    await click(/^Watching 1/)
    await click(/^View Job Activity for Job 1/)
    expect(open).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith(expect.stringContaining('SQL Workbench'))
  })

  it('retains both watches across dormant views and ignores transient Agent timeouts', async () => {
    const { f, run, job } = setup()
    run(1)
    const ssis = f.live.handles.at(-1)!
    job(1)
    const agent = f.live.handles.at(-1)!
    for (const handle of [agent, ssis]) {
      handle.set({ status: 'dormant', probes: { [handle.spec.probes[0].probe]: { state: 'paused', intervalMs: 5000, effectiveIntervalMs: 5000 } } })
      await Promise.resolve()
      expect(handle.disposed).toBe(false)
      handle.set({ status: 'live' })
    }
    for (let seq = 1; seq <= 10; seq++) agent.deliver({ type: 'live.tick', seq, sampledAt: seq,
      samples: seq <= 5 ? [] : [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000,
        metrics: [...Array(18).fill(null), 20261115140005] }],
      errors: [{ probe: 'agent.jobs.watched', terminal: false, code: 'TIMEOUT', message: 'Timeout', retryInMs: 5000 }] })
    expect(f.agentJobs.getSnapshot().jobs[0]).toMatchObject({ phase: { phase: 'starting' }, job: { idleSamples: 0 } })
    expect(f.ssisWatched.getSnapshot().runs[0].phase).toBe('running')
    agent.deliver({ type: 'live.tick', seq: 11, sampledAt: 11, samples: [],
      errors: [{ probe: 'agent.jobs.watched', terminal: true, code: 'PERMISSION_DENIED', message: 'Denied', retryInMs: 0 }] })
    expect(f.agentJobs.getSnapshot().jobs[0].phase.phase).toBe('unknown')
  })

  it('rebinds active jobs, completed outcomes and overflow only to the same authenticated target', async () => {
    class Connections extends SnapshotStore<readonly LiveConnection[]> {
      set(...next: LiveConnection[]) { this.publish(next) }
    }
    const original = { ...connectionInfo('c1'), options: connectionOptions, targetId: 'target' }
    const connections = new Connections([original])
    const live = fakeLive(), executeObjectAction = vi.fn(), notify = vi.fn()
    const agent = new AgentJobStatusService({ connections, live, notify, api: { executeObjectAction } })
    cleanups.push(() => agent.dispose())
    const watch = (name: string) => agent.watch('c1', { id: crypto.randomUUID(), name, lastRun: '2026-11-15 01:00:00' })
    watch('Finished')
    live.handles[0].deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched',
      costMs: 1, effectiveIntervalMs: 5000, metrics: [4, null, 1, null, 1, 20261115140000] }] })
    for (const name of ['Displaced', 'A', 'B', 'C']) watch(name)
    const started = 20261115150000
    const sample = (seq: number, status: number, time: number | null) => live.handles.at(-1)!.deliver({
      type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1,
        effectiveIntervalMs: 5000, metrics: [status, 1, 2, time, null, null] }]
    })
    sample(1, 1, started)
    const old = agent.getSnapshot().jobs[0]
    expect(old.stopReady).toBe(true)
    let finish!: () => void
    executeObjectAction.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: false, error: 'Permission denied' })
    }))
    const pending = agent.stop(old.key, old)
    connections.set({ ...original, lost: true })
    connections.set({ ...original, generation: 2, targetId: 'different' })
    expect(agent.getSnapshot().jobs[0].phase.phase).toBe('unknown')
    expect(live.handles.at(-1)!.disposed).toBe(true)
    connections.set({ ...original, id: 'c2', generation: 3, displayName: 'Reconnected' })
    finish()
    await pending
    expect(executeObjectAction).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith({ severity: 'error', message: 'c1.example · C · Stop Job failed: Permission denied' })
    executeObjectAction.mockClear()
    const { jobs, overflow } = agent.getSnapshot()
    expect(jobs[0].stopping).toBeUndefined()
    expect(jobs[0].error).toBeUndefined()
    expect(jobs.map(item => item.phase.phase)).toEqual(['starting', 'starting', 'starting', 'ended'])
    expect(overflow).toMatchObject([{ name: 'Displaced' }])
    expect([...jobs, ...overflow].every(item => item.connectionId === 'c2' && item.generation === 3)).toBe(true)
    expect(live.handles.at(-1)!.spec).toMatchObject({ connectionId: 'c2', args: { watch: jobs.slice(0, 3).map(item => item.id) } })
    await agent.stop(old.key, old)
    expect(executeObjectAction).not.toHaveBeenCalled()
    // The first idle sample can still infer "running" while msdb is about to publish an outcome.
    sample(1, 4, null)
    await agent.stop(old.key)
    sample(2, 1, started + 100)
    await agent.stop(old.key)
    expect(executeObjectAction).not.toHaveBeenCalled()
  })

  it('keeps Operations filters, opens the matching job by GUID and dismisses without sending Stop', async () => {
    const { f, run, job, render } = setup()
    const id = f.operations.open('east', 'executions')
    f.operations.update(id, filters => ({ ...filters, package: 'Different.dtsx' }))
    const before = f.operations.get(id)!
    run(1)
    job(1)
    job(2)
    const target = f.agentJobs.getSnapshot().jobs[1]
    const activity = f.jobActivity.open(target.connectionId)
    f.jobActivity.toggleExpanded(activity, { id: target.id, name: target.name })
    const previous = { job: target.id, instance: 42 }
    f.jobActivity.inspectRun(activity, f.jobActivity.get(activity)!.expanded!, previous)
    expect(f.jobActivity.get(activity)?.expanded?.run).toEqual(previous)
    const host = await render()
    await click(/^Watching 3/)
    await click(/^Operations$/)
    expect(f.operations.get(id)?.filters).toEqual(before.filters)
    expect(f.operations.get(id)?.trail).toBe(before.trail)
    await click(/^Watching 3/)
    await click(/^View Job Activity for Job 1 on east/)
    expect(f.jobActivity.get(f.documents.active?.id)?.expanded).toMatchObject({ id: target.id, name: target.name, current: true })
    expect(f.jobActivity.get(activity)?.expanded?.run).toBeUndefined()
    await click(/^Watching 3/)
    await click(/^Dismiss Job 1 on east/)
    expect(document.activeElement).toBe(dialog())
    await click(/^Dismiss .*#1 on east/)
    expect(host.textContent).toContain('Watching 1')
    expect(f.agentJobs.getSnapshot().jobs.map(item => item.name)).toEqual(['Job 2'])
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    await act(async () => { dialog().dispatchEvent(escape) })
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(button(/^Watching 1/))
  })

  it('retains a completion while a new watch displaces a different run, ignoring a superseded tick', async () => {
    const { f, run, render } = setup()
    run(10)
    const first = f.live.handles.at(-1)!
    first.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [7, 2, 1, 1, 0, 0] }] })
    run(11)
    const old = f.live.handles.at(-1)!
    run(12)
    run(13)
    run(14)
    old.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: ssisWatchedProbe, costMs: 1, effectiveIntervalMs: 1000, metrics: [4, 2, 1, 1, 1, 0] }] })
    const host = await render()
    expect(host.textContent).toContain('Watching 3 · 1 no longer followed')
    expect(host.textContent).toContain('Succeeded')
    await click(/^Watching 3/)
    await click(/^Dismiss .*#11 on east/)
    expect(f.ssisWatched.getSnapshot().overflow).toEqual([])
    expect(f.ssisWatched.getSnapshot().runs.map(item => item.executionId)).toEqual([14, 13, 12, 10])
    await act(async () => { f.connections.remove('east') })
    expect(host.textContent).toContain('Watching 0')
    expect(button(/^Open Execution .*#14 on east/).disabled).toBe(true)
    expect(dialog().textContent).toContain('Connection unavailable')
  })

  it('bounds displaced metadata and forgets a stale displacement on a fresh watch', () => {
    const { f, run, job } = setup()
    for (let i = 0; i < watchOverflowLimit + 7; i++) { run(i + 1); job(i + 1) }
    const { ssisWatched, agentJobs } = f
    expect(ssisWatched.getSnapshot().overflow).toHaveLength(watchOverflowLimit)
    expect(agentJobs.getSnapshot().overflow).toHaveLength(watchOverflowLimit)
    expect(ssisWatched.getSnapshot().overflow[0]).not.toHaveProperty('status')
    expect(agentJobs.getSnapshot().overflow[0]).not.toHaveProperty('phase')
    run(10)
    job(10)
    expect(ssisWatched.getSnapshot().overflow.some(item => item.executionId === 10)).toBe(false)
    expect(agentJobs.getSnapshot().overflow.some(item => item.name === 'Job 10')).toBe(false)
  })

  it('keeps the connecting watch but stops counting it after permission or budget loss', async () => {
    const { f, run } = setup()
    run(1)
    const handle = f.live.handles.at(-1)!
    handle.set({ status: 'connecting', probes: { [ssisWatchedProbe]: { state: 'paused', intervalMs: 1000, effectiveIntervalMs: 1000 } } })
    await Promise.resolve()
    expect(f.ssisWatched.getSnapshot().runs[0].phase).toBe('running')
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [], errors: [{ probe: ssisWatchedProbe, terminal: true, code: 'PERMISSION_DENIED', message: 'Denied', retryInMs: 0 }] })
    await Promise.resolve()
    expect(handle.disposed).toBe(true)
    expect(f.ssisWatched.getSnapshot().runs[0].phase).toBe('unknown')
    f.connect(connectionInfo('north'))
    expect(f.ssisWatched.getSnapshot().runs[0].phase).toBe('unknown')
    expect(f.live.handles.at(-1)).toBe(handle)
  })

  it('drops a refused Agent watch without dismissing another server or obscuring a service warning', async () => {
    const { f, job, render } = setup()
    job(1, 'west')
    const west = f.live.handles.at(-1)!
    job(1, 'east')
    const east = f.live.handles.at(-1)!
    const host = await render()
    await act(async () => {
      west.set({ status: 'ended' })
      east.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{
        probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10000,
        status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }]
      }] })
    })
    expect(west.disposed).toBe(true)
    expect(host.textContent).toContain('Watching 0')
    const service = f.live.handles.at(-1)!
    await act(async () => {
      service.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{
        probe: 'agent.jobs.service', costMs: 1, effectiveIntervalMs: 10000,
        status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }]
      }] })
    })
    await click(/^Watching 0/)
    await click(/^Dismiss Job 1 on west/)
    expect(host.textContent).toContain('SQL Server Agent stopped on east')
    expect(button(/^Dismiss Job 1 on east/)).toBeDefined()
    expect(button(/^Dismiss Job 1 on west/)).toBeUndefined()
  })
})
