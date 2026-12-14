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

  it('rejects a stale menu click and a changed package path while a confirmation is open', async () => {
    const { operations, api } = setup()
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
    await operations.requestStop(id)
    const question = operations.get(id)?.confirm
    expect(question?.id).toBe(42)
    grid.select('42', 'Other')
    await vi.waitFor(() => expect(operations.get(id)?.selected?.expectedExecution?.project).toBe('Other'))
    operations.answerStop(id, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
    grid.select('43', '')
    await operations.requestStop(id)
    expect(operations.stoppable(id)).toBe(false)
    expect(operations.get(id)?.confirm).toBeUndefined()
  })

  it('confirms the captured run even with another run open and refuses a newly terminal status', async () => {
    const { operations, api } = setup()
    const first = operations.openRunTab('source', 11)
    const second = operations.openRunTab('source', 12)
    await vi.waitFor(() => expect(operations.stoppable(first) && operations.stoppable(second)).toBe(true))
    await operations.requestStop(first)
    const question = operations.get(first)?.confirm
    expect(question).toMatchObject({ id: 11, expectedExecution: path, connectionId: 'source' })
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { model: run(11, 7), elapsedMs: 1 } })
    operations.refreshPlace(first)
    await vi.waitFor(() => expect(api.executionSsis).toHaveBeenCalledTimes(3))
    operations.answerStop(first, true, question)
    expect(api.executeSsis).not.toHaveBeenCalled()
    await operations.requestStop(second)
    operations.answerStop(second, true)
    expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'source', action: { verb: 'stopOperation', operationId: 12, expectedExecution: path }
    }))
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
