import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import WatchingStatus from '../src/renderer/src/kit/WatchingStatus'
import { LaunchCapacity } from '../src/renderer/src/services/launch-capacity'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const job = (index: number) => ({
  connectionId: 'c1', id: `00000000-1234-1234-1234-${String(index).padStart(12, '0')}`, name: `Job ${index}`, lastRun: ''
})
const target = { connectionId: 'c1', folder: 'Finance', project: 'ETL', package: 'Load.dtsx' }
const lost = { ok: false, error: 'Lost reply', code: 'BACKEND_LOST' } as const

async function ready(limit: number) {
  const f = workbenchFixture({ launchCapacity: new LaunchCapacity(limit), settings: { 'ssisStudio.enabled': true } })
  cleanups.push(() => f.dispose())
  f.api.push(readyBackend())
  f.connect(connectionInfo('c1'))
  f.api.describeSsis.mockResolvedValue({ ok: true, value: { elapsedMs: 1, model: {
    view: 'packageExecute', id: 1, folder: target.folder, project: target.project, name: target.package,
    entryPoint: true, auth: 'integrated', cloud: false, projectParameters: [], packageParameters: [],
    references: [], environmentVariables: [], customizedLoggingLevels: [], defaultLoggingLevel: 1,
    scaleOutSupported: false, scaleOutWorkers: 0, truncated: false
  } } })
  const form = f.ssisExecute.open(target)
  await vi.waitFor(() => expect(f.ssisExecute.canExecute(form)).toBe(true))
  return { f, form }
}

describe('Window-wide launch capacity', () => {
  it('counts a closed SSIS receipt against the entire Agent selection and offers the original package for review', async () => {
    const { f, form } = await ready(2)
    f.api.executeSsis.mockResolvedValueOnce(lost)
    await f.ssisExecute.execute(form)
    expect(f.ssisExecute.get(form)?.unconfirmed).toBeDefined()
    await f.documents.close(form)
    const batch = f.starts.batch([job(1), job(2)])
    const first = await batch.send(0, crypto.randomUUID())
    expect(first).toMatchObject({ state: 'skipped', activity: { label: 'Review starts', target: expect.stringContaining(target.package) } })
    expect(await batch.send(1, crypto.randomUUID())).toMatchObject({ state: 'skipped' })
    first.activity!.run()
    const id = f.documents.active!.id
    const pending = f.ssisExecute.get(id)!.unconfirmed!
    expect(pending).toBeDefined()
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
    f.ssisExecute.prepareAnother(id, pending.requestId)
    const notify = vi.spyOn(f.notifications, 'notify')
    first.activity!.run()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('already resolved') }))
    f.api.executeObjectAction.mockResolvedValueOnce(lost)
    const next = f.starts.batch([job(1), job(2)])
    expect((await next.send(0, crypto.randomUUID())).state).toBe('unconfirmed')
    next.cancel()
    expect(f.api.executeObjectAction).toHaveBeenCalledOnce()
  })

  it('switches back from Studio when reviewing a full-capacity package notification', async () => {
    const { f, form } = await ready(1)
    f.api.executeSsis.mockResolvedValueOnce(lost)
    await f.ssisExecute.execute(form)
    const other = f.ssisExecute.open({ ...target, package: 'Other.dtsx' })
    await vi.waitFor(() => expect(f.ssisExecute.canExecute(other)).toBe(true))
    await f.ssisExecute.execute(other)
    const review = f.notifications.getSnapshot().visible.flatMap(toast => toast.actions ?? []).find(action => action.label === 'Review starts')!
    expect(f.workspace.switchTo('ssis')).toBe(true)
    review.run()
    expect(f.workspace.active).toBe('sql')
    expect(f.documents.active?.id).toBe(form)
    expect(f.ssisExecute.get(form)?.unconfirmed).toBeDefined()
    expect(f.api.executeSsis).toHaveBeenCalledOnce()
  })

  it.each(['SSIS', 'Agent'])('names the original %s server when the only unresolved start is offline', async workload => {
    const { f, form } = await ready(1)
    if (workload === 'SSIS') {
      f.api.executeSsis.mockResolvedValueOnce(lost)
      await f.ssisExecute.execute(form)
    } else {
      f.api.executeObjectAction.mockResolvedValueOnce(lost)
      await f.starts.batch([job(1)]).send(0, crypto.randomUUID())
    }
    f.connections.remove('c1')
    f.connect(connectionInfo('other'))
    const result = await f.starts.batch([{ ...job(2), connectionId: 'other' }]).send(0, crypto.randomUUID())
    expect(result.state).toBe('skipped')
    expect(result.activity?.target).toContain('c1.example')
    expect(result.message).toContain('c1.example')
    const notify = vi.spyOn(f.notifications, 'notify')
    result.activity!.run()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Reconnect to c1.example') }))
  })

  it('prefers an accepted Agent start awaiting review over an earlier unsent reservation', async () => {
    const { f, form } = await ready(2)
    const pending = f.starts.batch([job(1)])
    f.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await f.starts.batch([job(2)]).send(0, crypto.randomUUID())
    f.agentJobs.dismiss(f.agentJobs.getSnapshot().jobs[0]!.key)
    await f.ssisExecute.execute(form)
    const action = f.notifications.getSnapshot().visible.at(-1)!.actions![0]
    expect(action.label).toBe('Review starts')
    action.run()
    expect(f.jobActivity.get(f.documents.active!.id)?.expanded?.id).toBe(job(2).id)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    expect(f.api.executeObjectAction).toHaveBeenCalledOnce()
    pending.cancel()
  })

  it('reviews an Agent receipt from a blocked package form without resending either start', async () => {
    const { f, form } = await ready(1)
    f.api.executeObjectAction.mockResolvedValueOnce(lost)
    await f.starts.batch([job(1)]).send(0, crypto.randomUUID())
    await f.ssisExecute.execute(form)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    const action = f.notifications.getSnapshot().visible.at(-1)!.actions![0]
    expect(action.label).toBe('Review starts')
    action.run()
    expect(f.jobActivity.get(f.documents.active!.id)?.expanded?.id).toBe(job(1).id)
    expect(f.api.executeObjectAction).toHaveBeenCalledOnce()
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    const saved = await f.starts.batch([job(2)]).send(0, crypto.randomUUID())
    const acknowledge = f.notifications.getSnapshot().visible.flatMap(toast => toast.actions ?? []).find(action => action.label === 'I checked activity')!
    acknowledge.run()
    const notify = vi.spyOn(f.notifications, 'notify')
    saved.activity!.run()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('already resolved') }))
  })

  it('evicts only displaced links to fit reservations and still caps new overflow before unsent jobs are canceled', async () => {
    const { f } = await ready(3)
    const overflow = () => f.agentJobs.getSnapshot().overflow.length + f.ssisWatched.getSnapshot().overflow.length
    const run = (executionId: number) => f.ssisWatched.watch({ ...target, server: 'c1', label: 'c1', executionId })
    for (let i = 1; i <= 5; i++) { run(i); f.agentJobs.watch('c1', job(i)) }
    expect(overflow()).toBe(3)
    expect(f.agentJobs.getSnapshot().overflowTruncated).toBe(true)
    expect(f.ssisWatched.getSnapshot().overflowTruncated).toBe(false)
    const batch = f.starts.batch([job(6), job(7)])
    expect(overflow()).toBe(1)
    expect(f.ssisWatched.getSnapshot().overflowTruncated).toBe(true)
    run(6)
    f.agentJobs.watch('c1', job(8))
    expect(overflow()).toBe(1)
    const tooMany = f.starts.batch([job(9), job(10)])
    expect((await tooMany.send(1, crypto.randomUUID())).state).toBe('skipped')
    expect(f.api.executeObjectAction).not.toHaveBeenCalled()
    batch.cancel()
    run(7)
    f.agentJobs.watch('c1', job(11))
    expect(overflow()).toBe(3)
  })

  it('keeps the warning through partial and complete trims until each workload is dismissed', async () => {
    const { f } = await ready(4)
    for (let i = 1; i <= 5; i++) {
      f.ssisWatched.watch({ ...target, server: 'c1', label: 'c1', executionId: i })
      f.agentJobs.watch('c1', job(i))
    }
    const agent = () => f.agentJobs.getSnapshot()
    const ssis = () => f.ssisWatched.getSnapshot()
    const chip = () => renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench, children: createElement(WatchingStatus)
    }))
    expect(agent().overflowTruncated || ssis().overflowTruncated).toBe(false)
    expect(chip()).toContain('Watching 6 · 4 no longer followed')
    const first = f.starts.batch([job(6)])
    expect(agent().overflow).toHaveLength(1)
    expect(agent().overflowTruncated).toBe(true)
    expect(ssis().overflowTruncated).toBe(false)
    expect(chip()).toContain('Watching 6 · 3+ no longer followed')
    const rest = f.starts.batch([job(7), job(8), job(9)])
    expect(agent().overflow).toHaveLength(0)
    expect(ssis().overflow).toHaveLength(0)
    expect(chip()).toContain('Watching 6 · Some runs no longer followed')
    first.cancel()
    rest.cancel()
    expect(agent().overflowTruncated).toBe(true)
    expect(ssis().overflowTruncated).toBe(true)
    for (const item of agent().jobs) f.agentJobs.dismiss(item.key)
    expect(agent().overflowTruncated).toBeUndefined()
    expect(ssis().overflowTruncated).toBe(true)
    for (const item of ssis().runs) f.ssisWatched.dismiss(item.key)
    expect(ssis().overflowTruncated).toBeUndefined()
    expect(chip()).toBe('')
  })

  it('does not carry the last displaced SSIS warning over to unrelated Agent jobs', async () => {
    const { f } = await ready(1)
    for (let i = 1; i <= 4; i++) f.ssisWatched.watch({ ...target, server: 'c1', label: 'c1', executionId: i })
    for (const item of f.ssisWatched.getSnapshot().runs) f.ssisWatched.dismiss(item.key)
    expect(f.ssisWatched.getSnapshot().overflow).toHaveLength(1)
    const batch = f.starts.batch([job(5)])
    expect(f.ssisWatched.getSnapshot().overflow).toHaveLength(0)
    expect(f.ssisWatched.getSnapshot().overflowTruncated).toBeUndefined()
    batch.cancel()
  })

  it('makes all new guards visible to synchronous observers of a trim', () => {
    const capacity = new LaunchCapacity(2)
    let links = 2, starts = 0
    capacity.register({ size: () => starts, review: () => undefined })
    capacity.overflow({ size: () => links, keepNewest: limit => {
      links = limit
      expect(capacity.reserve(1, () => { starts++ })).toBe(false)
    } })
    expect(capacity.reserve(2, () => { starts += 2 })).toBe(true)
    expect({ starts, links }).toEqual({ starts: 2, links: 0 })
  })
})
