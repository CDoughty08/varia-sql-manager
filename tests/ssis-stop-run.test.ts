import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ssisExecuteSchema } from '../src/shared/ssis/schema'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import { deferred } from './fixtures/documents'
import { showInSeparateGroups } from './fixtures/ssis-split'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const path = { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' }
const run = (id: number, status = 2) => ({
  overview: { id, status, ...path, now: '2026-05-01T10:00:05Z', started: '2026-05-01T10:00:00Z', executedAs: 'etl', caller: 'etl', use32bit: false },
  counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
})
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

function setup(confirm = true) {
  const fixture = workbenchFixture({ settings: { 'integrationServices.confirmStop': confirm } })
  fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
  showInSeparateGroups(fixture)
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('source'))
  fixture.api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { model: run(executionId), elapsedMs: 1 } }))
  fixture.api.executeSsis.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Stop' }], elapsedMs: 1 } })
  return fixture
}

class DelayedGrid extends SnapshotStore<LiveGridSnapshot> {
  select(id: string, project: string, hold?: Promise<void>) {
    const text = [id, 'Create and start execution', 'Running', path.folder, project, path.package, '']
    const handle = { getWindow: async () => { await hold; return { count: 1, text } } }
    this.publish({ activeKey: id, selection: { active: { row: 1 } }, table: { handle } } as unknown as LiveGridSnapshot)
  }
}

describe('Stop an exact SSIS execution', () => {
  it('requires a complete, bounded path if a Stop request specifies a run', () => {
    const valid = (expectedExecution: unknown) => ssisExecuteSchema.safeParse({
      connectionId: randomUUID(), requestId: randomUUID(), action: { verb: 'stopOperation', operationId: 11, expectedExecution }
    }).success
    expect(valid(path)).toBe(true)
    expect(valid(undefined)).toBe(true)
    for (const broken of [{}, { folder: '' }, { project: 'x'.repeat(129) }, { package: 'x'.repeat(261) }, { package: 'x\0' },
      { folder: '\uD800' }, { project: undefined }, { id: 42 }]) {
      expect(valid(Object.keys(broken).length ? { ...path, ...broken } : {})).toBe(false)
    }
  })

  it('keeps a guarded Stop during a refresh and after a timeout with the last good run', async () => {
    const { operations, api, ssisPlaces } = setup(false)
    const tab = operations.openExecution('source', 11)
    const key = operations.place(tab)!.key
    await vi.waitFor(() => expect(operations.stoppable(tab)).toBe(true))
    const pending = deferred<Awaited<ReturnType<typeof api.executionSsis>>>()
    api.executionSsis.mockReturnValueOnce(pending.promise)
    operations.refreshPlace(tab)
    expect(ssisPlaces.run(key)?.loading).toBe(true)
    expect(operations.stoppable(tab)).toBe(true)
    pending.resolve({ ok: false, code: 'TIMEOUT', error: 'Timed out' })
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.error?.code).toBe('TIMEOUT'))
    expect(operations.stoppable(tab)).toBe(true)
    await operations.requestStop(tab)
    expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'source', action: { verb: 'stopOperation', operationId: 11, expectedExecution: path }
    }))
  })

  it('withdraws an unanswered Stop after a contradictory read and never revives it on retry', async () => {
    const { operations, api, ssisPlaces, notifications } = setup()
    const tab = operations.openRunTab('source', 11)
    const key = operations.place(tab)!.key
    await vi.waitFor(() => expect(operations.stoppable(tab)).toBe(true))
    await operations.requestStop(tab)
    const question = operations.get(tab)?.confirm
    expect(question?.id).toBe(11)
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { model: run(12), elapsedMs: 1 } })
    operations.refreshPlace(tab)
    await vi.waitFor(() => expect(ssisPlaces.run(key)).toMatchObject({ gone: false, error: { retryable: true } }))
    expect(ssisPlaces.run(key)?.model).toBeUndefined()
    expect(operations.get(tab)?.confirm).toBeUndefined()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #11')
    expect(operations.stoppable(tab)).toBe(false)
    operations.refreshPlace(tab)
    await vi.waitFor(() => expect(operations.stoppable(tab)).toBe(true))
    expect(operations.get(tab)?.confirm).toBeUndefined()
    operations.answerStop(tab, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
  })

  it.each([path.project, 'Other'])('waits for the newest grid revision before Open and Stop on the same id (%s)', async project => {
    const { operations, api } = setup(false)
    const id = operations.open('source', 'executions')
    const grid = new DelayedGrid({ newRows: 0, following: true, lost: false })
    operations.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', path.project)
    await vi.waitFor(() => expect(operations.get(id)?.selected?.expectedExecution).toEqual(path))
    const first = deferred<void>(), latest = deferred<void>()
    grid.select('42', path.project, first.promise)
    const open = operations.selectedExecution(id)
    const stop = operations.requestStop(id)
    grid.select('42', project, latest.promise)
    first.resolve()
    // Let the superseded read settle while its replacement is still outstanding.
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(api.executeSsis).not.toHaveBeenCalled()
    latest.resolve()
    await stop
    if (project === path.project) {
      expect(await open).toEqual({ connectionId: 'source', executionId: 42, ...path })
      expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
        connectionId: 'source', action: { verb: 'stopOperation', operationId: 42, expectedExecution: path }
      }))
    } else {
      expect(await open).toBeUndefined()
      expect(api.executeSsis).not.toHaveBeenCalled()
    }
  })

  it('refuses to retarget a click on an already loaded row while the same id is being reread', async () => {
    const { operations, api, notifications } = setup(false)
    const id = operations.open('source', 'executions')
    const grid = new DelayedGrid({ newRows: 0, following: true, lost: false })
    operations.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', 'Original')
    await vi.waitFor(() => expect(operations.get(id)?.selected?.expectedExecution?.project).toBe('Original'))
    const held = deferred<void>()
    grid.select('42', 'Other', held.promise)
    const pending = operations.requestStop(id)
    held.resolve()
    await pending
    expect(operations.get(id)?.selected?.expectedExecution?.project).toBe('Other')
    expect(api.executeSsis).not.toHaveBeenCalled()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #42')
  })

  it('rejects a stale menu click and a changed package path while a confirmation is open', async () => {
    const { operations, api, notifications } = setup()
    const id = operations.open('source', 'executions')
    const grid = new DelayedGrid({ newRows: 0, following: true, lost: false })
    operations.attachGrid(id, grid as unknown as LiveGrid)
    const held = deferred<void>()
    grid.select('41', path.project, held.promise)
    const pending = operations.requestStop(id)
    grid.select('42', path.project)
    held.resolve()
    await pending
    expect(operations.get(id)?.confirm).toBeUndefined()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #41')
    await operations.requestStop(id)
    const question = operations.get(id)?.confirm
    expect(question?.id).toBe(42)
    grid.select('42', 'Other')
    await vi.waitFor(() => expect(operations.get(id)?.selected?.expectedExecution?.project).toBe('Other'))
    expect(operations.get(id)?.confirm).toBeUndefined()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #42')
    operations.answerStop(id, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
    await operations.requestStop(id)
    expect(operations.get(id)?.confirm?.id).toBe(42)
    grid.select('43', '')
    expect(operations.get(id)?.confirm).toBeUndefined()
    await operations.requestStop(id)
    expect(operations.stoppable(id)).toBe(false)
    expect(operations.get(id)?.confirm).toBeUndefined()
  })

  it('confirms the captured run even with another run open and refuses a newly terminal status', async () => {
    const { operations, api, notifications, ssisPlaces } = setup()
    const first = operations.openRunTab('source', 11)
    const second = operations.openRunTab('source', 12)
    await vi.waitFor(() => expect(operations.stoppable(first) && operations.stoppable(second)).toBe(true))
    const siblingKeys = operations.context.getSnapshot().byDocument[second]
    await operations.requestStop(first)
    expect(operations.context.getSnapshot().byDocument[second]).toBe(siblingKeys)
    const question = operations.get(first)?.confirm
    expect(question).toMatchObject({ id: 11, expectedExecution: path, connectionId: 'source' })
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { model: run(11, 7), elapsedMs: 1 } })
    operations.refreshPlace(first)
    await vi.waitFor(() => expect(ssisPlaces.run(operations.place(first)!.key)?.model?.overview.status).toBe(7))
    operations.answerStop(first, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #11')
    await operations.requestStop(second)
    operations.answerStop(second, true)
    expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'source', action: { verb: 'stopOperation', operationId: 12, expectedExecution: path }
    }))
  })

  it('withdraws an unanswered Stop when leaving the run page', async () => {
    const { operations, api, notifications } = setup()
    const tab = operations.openExecution('source', 11)
    await vi.waitFor(() => expect(operations.stoppable(tab)).toBe(true))
    await operations.requestStop(tab)
    const question = operations.get(tab)?.confirm
    expect(question?.id).toBe(11)
    operations.go(tab, { kind: 'list' })
    expect(operations.get(tab)?.confirm).toBeUndefined()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Stop Operation was not sent for #11')
    operations.answerStop(tab, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
  })

  it('keeps the pending stop on close and reopen, without blocking unrelated executions or servers', async () => {
    const { operations, api, documents, connect } = setup(false)
    connect(connectionInfo('other'))
    const first = operations.openRunTab('source', 11)
    await vi.waitFor(() => expect(operations.stoppable(first)).toBe(true))
    const hold = deferred<Awaited<ReturnType<typeof api.executeSsis>>>()
    api.executeSsis.mockReturnValueOnce(hold.promise)
    await operations.requestStop(first)
    expect(operations.get(first)?.stopping).toEqual([11])
    await documents.close(first)
    expect(api.cancelSsis).not.toHaveBeenCalled()
    const again = operations.openRunTab('source', 11)
    const other = operations.openRunTab('other', 11)
    const sibling = operations.openRunTab('source', 12)
    await vi.waitFor(() => expect(operations.stoppable(other) && operations.stoppable(sibling)).toBe(true))
    expect(operations.get(again)?.stopping).toEqual([11])
    expect(operations.canCancelStop(again, 11)).toBe(true)
    expect(operations.canCancelStop(other, 11)).toBe(false)
    await operations.requestStop(again)
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
    hold.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Stop' }], elapsedMs: 1 } })
    await vi.waitFor(() => expect(operations.get(again)?.stopping).toEqual([]))
    expect(operations.get(again)?.notice).toBeUndefined()
  })
})
