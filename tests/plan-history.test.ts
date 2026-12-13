// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { PlanHistoryDocument } from '../src/renderer/src/plans/RetainedPlans'
import { keptSession, reloadSession } from '../src/renderer/src/services/session'
import { workbenchFixture } from './fixtures/workbench'
import { deferred } from './fixtures/documents'

vi.mock('../src/renderer/src/plans/PlanViewer', () => ({
  default: ({ sources }: { sources: { label: string }[] }) => createElement('span', null, sources[0].label)
}))

let f: ReturnType<typeof workbenchFixture>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  f = workbenchFixture({ settings: { 'ssisStudio.enabled': true, 'environment.autoRecover.enabled': true } })
})
afterEach(() => { f.dispose(); vi.unstubAllGlobals() })

async function capture(startedAt: number) {
  await f.retainedPlans.capture({ executionId: 'run' + startedAt, tabId: 'doc', name: 'Query', connectionId: 'connection', database: 'master',
    sql: 'SELECT 1', startLine: 1, sqlScope: 'document', startedAt, includeActualPlan: false, includeLivePlan: false, estimateMode: 'session' },
  { status: 'completed', endedAt: startedAt + 1 },
  [{ key: 'source' + startedAt, label: 'Plan ' + startedAt, captureType: 'estimated', batchNumber: 1, iteration: 1, incomplete: false,
    read: async () => ({ text: '<plan id="' + startedAt + '"/>', truncated: false }) }])
  return f.retainedPlans.getSnapshot().entries[0].id
}

it('opens a single clean SQL tab from SSIS with no query, excluded from Save, recovery, hot exit and Reload Window', async () => {
  const { commands, documents, planHistory, workspace } = f
  expect(workspace.switchTo('ssis')).toBe(true)
  expect(f.menus.resolve('window')).toContainEqual(expect.objectContaining({ id: 'window.planHistory', enabled: true }))
  expect(await commands.execute('window.planHistory', undefined, 'menu')).toBe(true)
  expect(workspace.active).toBe('sql')
  const id = planHistory.getSnapshot().documentId!
  expect(documents.active).toMatchObject({ id, kind: 'planHistory', dirty: false, connectionId: undefined })
  expect(documents.getModel(id)).toBeUndefined()
  expect(documents.savable(id)).toBe(false)
  expect(documents.inSaveAll(id)).toBe(false)
  expect(documents.setPinned(id, true)).toBe(false)
  expect(commands.isEnabled('file.save')).toBe(false)
  expect(commands.isEnabled('file.saveAs')).toBe(false)
  planHistory.beginComparison()
  expect(await commands.execute('window.planHistory', undefined, 'palette')).toBe(true)
  expect(documents.getSnapshot().documents.map(tab => tab.id)).toEqual([id])
  expect(planHistory.getSnapshot().picks).toBeDefined()
  await f.recovery.flush()
  expect(f.api.writeRecovery).not.toHaveBeenCalled()
  expect(keptSession(documents, () => undefined).session.documents).toEqual([])
  for (const restoreQueries of [true, false]) {
    expect(reloadSession(documents, () => undefined, { restoreQueries, recoveryId: () => undefined })).toBeUndefined()
  }
})

it('retains stable picks and frozen inputs across eviction and source closure, but releases them when replaced or closed', async () => {
  const { documents, planHistory, retainedPlans } = f
  const first = await capture(1), second = await capture(2)
  const source = documents.openText({ name: 'Saved.sqlplan', kind: 'sqlplan', text: '<saved/>' })
  planHistory.open()
  const id = planHistory.getSnapshot().documentId!
  planHistory.select(first)
  await capture(3)
  expect(planHistory.getSnapshot().selected).toBe(first)
  planHistory.beginComparison()
  planHistory.pick(1, 'document:' + source.id)
  planHistory.compare()
  const frozen = planHistory.getSnapshot().run!
  expect(frozen.inputs.map(input => input.xml)).toEqual(['<plan id="1"/>', '<saved/>'])
  retainedPlans.remove(first)
  await documents.close(source.id)
  planHistory.open()
  expect(planHistory.getSnapshot().run).toBe(frozen)
  expect(planHistory.getSnapshot().selected).not.toBe(first)
  expect(planHistory.getSnapshot().picks).toEqual(['snapshot:' + first, 'document:' + source.id])
  planHistory.pick(1, 'snapshot:' + first)
  expect(() => planHistory.compare()).toThrow(/unavailable/)
  expect(planHistory.getSnapshot().run).toBe(frozen)
  planHistory.swap()
  expect(planHistory.getSnapshot().run?.inputs).toEqual([frozen.inputs[1], frozen.inputs[0]])
  planHistory.pick(0, 'snapshot:' + second)
  expect(planHistory.getSnapshot().run).toBeUndefined()
  planHistory.pick(1, 'snapshot:' + second)
  planHistory.compare()
  planHistory.endComparison()
  expect(planHistory.getSnapshot()).toEqual({ documentId: id, selected: retainedPlans.getSnapshot().entries[0].id })
  planHistory.beginComparison()
  planHistory.compare()
  await documents.close(id)
  expect(planHistory.getSnapshot()).toEqual({})
  expect(retainedPlans.getSnapshot().entries).toHaveLength(2)
  planHistory.open()
  expect(planHistory.getSnapshot().documentId).not.toBe(id)
  expect(planHistory.getSnapshot().picks).toBeUndefined()
})

it('cancels matching on workspace, editor and document hide, input change and close, and ignores late replies', async () => {
  const { documents, planHistory, workspace, panes } = f
  const cache = f.planPreparation
  const host = document.createElement('div'), root = createRoot(host)
  const workers: MatchingWorker[] = []
  class MatchingWorker {
    terminate = vi.fn()
    postMessage() { workers.push(this) }
    onmessage?: (event: { data: { ok: false; error: string } | { ok: true; pairs: unknown[] } }) => void
    complete() { this.onmessage?.({ data: { ok: true, pairs: [{ status: 'paired', operators: [] }] } }) }
  }
  vi.stubGlobal('Worker', MatchingWorker)
  const answer = { ok: true, value: { version: '', build: '', notices: [], statements: [] } }
  const pending = deferred<typeof answer>()
  const parsePlan = vi.fn(async () => answer).mockReturnValueOnce(pending.promise).mockReturnValueOnce(pending.promise)
  vi.stubGlobal('varia', { parsePlan })
  await capture(1); await capture(2)
  planHistory.open()
  const documentId = planHistory.getSnapshot().documentId!
  planHistory.beginComparison()
  planHistory.compare()
  const frozen = planHistory.getSnapshot().run!
  const visible = { ...panes.getSnapshot(), editor: true }
  panes.set(visible)
  const workbench = f as unknown as Workbench
  try {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(PlanHistoryDocument, { documentId }) })))
    expect(parsePlan).toHaveBeenCalledTimes(2)
    await act(async () => { documents.newQuery() })
    await act(async () => planHistory.open())
    await act(async () => pending.resolve(answer))
    expect(parsePlan).toHaveBeenCalledTimes(2)
    expect(workers).toHaveLength(1)
    await act(async () => { workspace.switchTo('ssis') })
    expect(workers[0].terminate).toHaveBeenCalled()
    expect(cache.stats.parsed.entries).toBe(0)
    expect(planHistory.getSnapshot().run).toBe(frozen)
    await act(async () => { workspace.switchTo('sql') })
    expect(workers).toHaveLength(2)
    await act(async () => panes.set({ ...visible, editor: false }))
    expect(workers[1].terminate).toHaveBeenCalled()
    await act(async () => panes.set(visible))
    expect(workers).toHaveLength(3)
    const other = 'query'
    const split = (hidden: boolean) => f.editorGroups.update({ activeGroup: other, groups: [
      { id: 'plans', documents: [documentId], active: documentId, hidden },
      { id: other, documents: [other], active: other }
    ] })
    await act(async () => split(false))
    expect(workers[2].terminate).not.toHaveBeenCalled()
    await act(async () => split(true))
    expect(workers[2].terminate).toHaveBeenCalled()
    await act(async () => { documents.newQuery(); f.editorGroups.update({ activeGroup: '', groups: [] }) })
    await act(async () => planHistory.open())
    expect(workers).toHaveLength(4)
    await act(async () => workers[3].complete())
    const views = () => ['Left', 'Right'].map(side => host.querySelector('[aria-label="' + side + ' plan view"]')?.textContent)
    expect(host.textContent).toContain('1 paired statements')
    expect(views()).toEqual([expect.stringContaining('Plan 2'), expect.stringContaining('Plan 1')])
    await act(async () => planHistory.swap())
    const staleReply = workers[4].onmessage!
    await act(async () => workers[4].complete())
    expect(host.textContent).toContain('1 paired statements')
    expect(views()).toEqual([expect.stringContaining('Plan 1'), expect.stringContaining('Plan 2')])
    await act(async () => { planHistory.pick(1, planHistory.getSnapshot().picks![0]) })
    expect(workers[4].terminate).toHaveBeenCalled()
    expect(cache.stats.parsed.entries).toBe(0)
    await act(async () => planHistory.compare())
    await act(async () => staleReply({ data: { ok: false, error: 'stale' } }))
    expect(host.textContent).not.toContain('stale')
    await act(async () => { await documents.close(documentId) })
    expect(workers[5].terminate).toHaveBeenCalled()
    expect(cache.stats.parsed.entries).toBe(0)
  } finally {
    await act(async () => root.unmount())
  }
})
