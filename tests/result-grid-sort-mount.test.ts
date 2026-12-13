// @vitest-environment happy-dom
// A grid that mounts in the frame between a sort being built while no grid drew it and that sort being published: the view
// the published sort names was closed when the new one was built (nothing drew it), so the grid mounts on the results' own
// sort, never on the closed view, and does not swap back to it.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { QueryResult } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { GridView } from '../src/renderer/src/grid/GridView'
import ResultGrid, { keysOf } from '../src/renderer/src/grid/ResultGrid'
import type { ResultView } from '../src/renderer/src/results/ResultClient'
import { deferred } from './fixtures/documents'
import { descriptor, type FakeHandle } from './fixtures/results'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted = new Set<() => void>()
afterEach(() => {
  for (const unmount of mounted) unmount()
  mounted.clear()
  document.body.replaceChildren()
})

const viewOf = (base: FakeHandle, viewId: number) =>
  ({ ...base, viewId, base, keys: [{ column: 0, descending: viewId % 2 === 0, mode: 'value' }], filters: [], rows: 3, baseRows: 3, complete: true, approximate: false, close: vi.fn(async () => {}) }) as unknown as ResultView & { close: ReturnType<typeof vi.fn> }

describe('a results grid mounting just after a sort no grid drew', () => {
  it('mounts on the results\' current view, not the closed one the published sort still names', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const run = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(run.promise)
    const executed = f.queries.execute()
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    const set = descriptor(1, { rowsRead: 3, rowsStored: 3, rowsAvailable: 3, state: 'complete' })
    f.resultClient.emit(queryId, { type: 'resultSet.opened', descriptor: set })
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, resultSets: [set] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0], handle = f.resultClient.handle(1)!
    // Sorted while no grid drew it, then sorted again: the first view closed when the second was built.
    const first = viewOf(handle, 1), second = viewOf(handle, 2)
    vi.mocked(handle.sort).mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    await act(async () => { f.results.sortBy(tab.id, entry.key, 0, 'descending') })
    const stale = f.results.sortOf(tab.id, entry.key)!
    expect(stale.view).toBe(first)
    await act(async () => { f.results.sortBy(tab.id, entry.key, 0, 'ascending') })
    expect(f.results.sortOf(tab.id, entry.key)?.view).toBe(second)
    expect(first.close).toHaveBeenCalled()
    // The grid mounts with the sort a frame old: the closed view's.
    const shown = vi.spyOn(f.results, 'viewShown')
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, sort: stale, onFocus: () => {} }) })))
    await act(async () => { await new Promise(done => setImmediate(done)) })
    expect(shown).toHaveBeenCalledWith(tab.id, entry.key, second)
    expect(shown).not.toHaveBeenCalledWith(tab.id, entry.key, first)
    expect(second.close).not.toHaveBeenCalled()
  })

  it('suspends selection summaries and sort preparation without dropping the mounted grid or holding old views', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const run = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(run.promise)
    const executed = f.queries.execute()
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    const set = descriptor(1, { rowsRead: 3, rowsStored: 3, rowsAvailable: 3, state: 'complete' })
    f.resultClient.emit(queryId, { type: 'resultSet.opened', descriptor: set })
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, resultSets: [set] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0], handle = f.resultClient.handle(1)!
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    const render = (visible: boolean) => act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
        children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, visible, sort: f.results.sortOf(tab.id, entry.key), onFocus: () => {} }) }))
    })
    const prepare = vi.spyOn(GridView.prototype, 'prepare').mockImplementation(() => new Promise(() => {}))
    try {
      await render(false)
      const grid = container.querySelector('[data-result-grid]')
      expect(grid).toBeTruthy()
      act(() => { f.results.selectAll(tab.id, entry.key) })
      expect(handle.selectionStats).not.toHaveBeenCalled()
      await render(true)
      expect(handle.selectionStats).toHaveBeenCalledTimes(1)
      const signal = vi.mocked(handle.selectionStats).mock.calls[0][1]?.signal
      const first = viewOf(handle, 1), second = viewOf(handle, 2)
      vi.mocked(handle.sort).mockResolvedValueOnce(first).mockResolvedValueOnce(second)
      await act(async () => { f.results.sortBy(tab.id, entry.key, 0, 'descending') })
      await render(true)
      expect(prepare).toHaveBeenCalledTimes(1)
      const pending = prepare.mock.calls[0][2]
      await render(false)
      expect(pending?.aborted).toBe(true)
      expect(signal?.aborted).toBe(true)
      await act(async () => { f.results.sortBy(tab.id, entry.key, 0, 'ascending') })
      await render(false)
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(first.close).toHaveBeenCalledTimes(1)
      expect(second.close).not.toHaveBeenCalled()
      expect(handle.selectionStats).toHaveBeenCalledTimes(1)
      await render(true)
      expect(container.querySelector('[data-result-grid]')).toBe(grid)
      expect(prepare).toHaveBeenCalledTimes(1)
      act(() => { f.results.selectAll(tab.id, entry.key) })
      await render(false)
      // BigQuery can switch residence and clear the saved selection while the grid is hidden.
      f.results.gridState(tab.id, entry.key).selection = undefined
      vi.mocked(handle.selectionStats).mockClear()
      handle.snapshot = { ...handle.snapshot, residence: 'remote' }
      await render(true)
      expect(handle.selectionStats).not.toHaveBeenCalled()
      // A load while visible must also clear the summary and cancel any pending result.
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      const live = vi.mocked(handle.selectionStats).mock.calls[0][1]?.signal
      expect(live?.aborted).toBe(false)
      f.results.gridState(tab.id, entry.key).selection = undefined
      handle.snapshot = { ...handle.snapshot, residence: 'memory' }
      await render(true)
      expect(live?.aborted).toBe(true)
      expect(handle.selectionStats).toHaveBeenCalledTimes(1)
    } finally { prepare.mockRestore() }
  })

  it('includes sort text mode in keysOf so changing Sort text by resets scroll, and announces filtered row count on selection', async () => {
    // H57 part 1: keysOf distinguishes value, chars, and bytes sort modes on the same column and direction.
    const makeSort = (mode: 'value' | 'chars' | 'bytes') => ({ keys: [{ column: 0, descending: false, mode }], filters: [], applied: [], sorting: false, approximate: false, stale: false })
    expect(keysOf(makeSort('value'))).not.toBe(keysOf(makeSort('chars')))
    expect(keysOf(makeSort('chars'))).not.toBe(keysOf(makeSort('bytes')))
    expect(keysOf(makeSort('value'))).not.toBe(keysOf(makeSort('bytes')))

    // H57 part 2: describeSelection uses the shown (filtered) handle's rowsAvailable, not the unfiltered base handle's.
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const run = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(run.promise)
    const executed = f.queries.execute()
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    const set = descriptor(1, { rowsRead: 100, rowsStored: 100, rowsAvailable: 100, state: 'complete' })
    f.resultClient.emit(queryId, { type: 'resultSet.opened', descriptor: set })
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, resultSets: [set] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0], handle = f.resultClient.handle(1)!
    const filteredView = {
      ...handle,
      getSnapshot: () => ({ ...handle.getSnapshot(), rowsAvailable: 4, rowsStored: 4 }),
      viewId: 10, base: handle, keys: [], filters: [{ op: 'in', column: 0, rows: [0], nulls: false }], rows: 4, baseRows: 100, complete: true, approximate: false, close: vi.fn(async () => {})
    } as unknown as ResultView
    vi.mocked(handle.sort).mockResolvedValueOnce(filteredView)
    await act(async () => { f.results.applyColumnFilter(tab.id, entry.key, 0, { kind: 'equals', row: 0 }) })
    const announce = vi.spyOn(f.results, 'announceSelection')
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, sort: f.results.sortOf(tab.id, entry.key), onFocus: () => {} }) })))
    await act(async () => { await new Promise(done => setImmediate(done)) })
    announce.mockClear()
    await act(async () => { f.results.selectAll(tab.id, entry.key) })
    expect(announce).toHaveBeenCalledWith(tab.id, expect.stringContaining('4 rows'))
    expect(announce).not.toHaveBeenCalledWith(tab.id, expect.stringContaining('100 rows'))
    await act(async () => root.render(null))
    vi.mocked(handle.selectionStats).mockClear()
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, sort: f.results.sortOf(tab.id, entry.key), onFocus: () => {} }) })))
    expect(handle.selectionStats).toHaveBeenCalledTimes(1)
  })
})
