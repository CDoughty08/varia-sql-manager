// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentJobStatus from '../src/renderer/src/agent/AgentJobStatus'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { watchOverflowLimit } from '../src/renderer/src/services/watch-overflow'
import { ssisWatchedProbe } from '../src/renderer/src/ssis/SsisWatchedService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function setup() {
  const f = workbenchFixture({ settings: { 'ssisStudio.enabled': true } })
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
    expect(button(/^Stop /)).toBeUndefined()
    await click(/^Open execution .*#1 on east/)
    expect(open).toHaveBeenCalledWith('east', 1)
    expect(dialog()).toBeNull()
    expect(f.api.executeSsis).not.toHaveBeenCalled()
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
    const host = await render()
    await click(/^Watching 3/)
    await click(/^Operations$/)
    expect(f.operations.get(id)?.filters).toEqual(before.filters)
    expect(f.operations.get(id)?.trail).toBe(before.trail)
    await click(/^Watching 3/)
    await click(/^View job activity for Job 1 on east/)
    expect(f.jobActivity.get(f.documents.active?.id)?.expanded).toMatchObject({ id: target.id, name: target.name, current: true })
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
    expect(button(/^Open execution .*#14 on east/).disabled).toBe(true)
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
