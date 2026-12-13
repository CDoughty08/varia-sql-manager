// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VariaApi } from '../src/shared/contracts'
import { deferred } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'
import { descriptor, summaryOf } from './fixtures/results'
import { windows } from '../src/renderer/src/core/windows'
import { registerGridSource, registerGridTarget } from '../src/renderer/src/grid/anchor'
import { pickerRequests, stackReveals } from '../src/renderer/src/grid/result-picker'
import { argsFor, outputTarget } from '../src/renderer/src/menus/targets'
import type { ResultView } from '../src/renderer/src/results/ResultClient'
import { selectedEntry } from '../src/renderer/src/results/ResultsService'

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  cleanups.splice(0).forEach(cleanup => cleanup())
})

function fixture() {
  const f = workbenchFixture()
  cleanups.push(f.dispose)
  const create = (id: string) => {
    f.connect(connectionInfo(id))
    return f.documents.create('Query.sql', 'SELECT 1', 'master', id).id
  }
  return { ...f, create }
}

const columns = [{ name: 'Data', dataType: 'xml', wire: 'text', nullable: true, role: 'xml' }] as const

async function pair() {
  const f = fixture()
  const tab = (id: string) => f.results.getSnapshot()[id]
  const run = async (id: string, first: number) => {
    const queryId = 'query-' + first
    f.results.begin(id, queryId)
    await f.results.finish(id, queryId, { summary: summaryOf([descriptor(first, { index: 0, columns: [...columns] }), descriptor(first + 1, { index: 1 })]) })
    f.results.setView(id, 'messages')
  }
  const a = f.create('server-a')
  await run(a, 1)
  const b = f.create('server-b')
  await run(b, 3)
  const grid = (id: string, entry = tab(id).sets[0]) => {
    const panel = document.createElement('div'), element = document.createElement('div')
    Object.assign(panel.dataset, { outputPanel: 'results', queryId: tab(id).queryId })
    Object.assign(element.dataset, {
      outputView: 'grid', tabId: id, resultEntry: entry.key,
      resultGeneration: String(entry.descriptor.generation), resultId: String(entry.descriptor.resultId)
    })
    if (tab(id).bare) element.dataset.resultBare = ''
    panel.append(element)
    return element
  }
  const capture = (id: string, entry = tab(id).sets[0]) => {
    const element = grid(id, entry)
    const unregister = registerGridTarget(element, () => ({ row: 1, column: 0 }))
    const unregisterSource = registerGridSource(element, () => f.results.drawnViewOf(id, entry.key) ?? entry.handle)
    try { return argsFor(outputTarget(element)!) } finally { unregisterSource(); unregister() }
  }
  const selectFirstRow = (id: string, entry = tab(id).sets[0].key) => {
    const active = { row: 0, column: 0 }
    f.resultSelection.set(id, { entry, active, blocks: [{ kind: 'cells', anchor: active, focus: active }] })
  }
  vi.spyOn(windows, 'activeElement').mockReturnValue(grid(b))
  return { ...f, a, b, tab, run, capture, selectFirstRow }
}

describe('output commands addressed to another query', () => {
  it('opens Find for the named query even with another grid focused', async () => {
    const { a, b, commands, tab, resultsSearch, documents } = await pair()
    expect(await commands.execute('output.find', { tabId: a }, 'toolbar')).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(a)
    expect(resultsSearch.takeFocus(a)).toBe(true)
    expect(resultsSearch.takeFocus(b)).toBe(false)
    expect(tab(a).view).toBe('results')
    expect(tab(b).view).toBe('messages')
  })

  it.each([['output.findNext', 1], ['output.findPrevious', -1]] as const)('reveals the addressed Results before %s, selecting only from a grid', async (command, direction) => {
    const { a, b, commands, resultsSearch, tab, results, capture, documents } = await pair()
    const views: string[][] = []
    const reveal = vi.spyOn(resultsSearch, 'step').mockImplementation(() => { views.push([documents.getSnapshot().activeId, tab(a).view, tab(b).view]) })
    expect(await commands.execute(command, { tabId: a }, 'toolbar')).toBe(true)
    expect(reveal).toHaveBeenLastCalledWith(a, direction, false)
    results.setView(a, 'messages')
    documents.activate(b)
    expect(await commands.execute(command, capture(a), 'menu')).toBe(true)
    expect(reveal).toHaveBeenLastCalledWith(a, direction, true)
    expect(views).toEqual([[a, 'results', 'messages'], [a, 'results', 'messages']])
  })

  it('routes result navigation, the picker and Stacked reveals to the named tab', async () => {
    const { a, b, commands, tab, settings, documents } = await pair()
    const args = { tabId: a }
    expect(await commands.execute('output.nextResult', args, 'toolbar')).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(a)
    expect(selectedEntry(tab(a))?.key).toBe(tab(a).sets[1].key)
    expect(selectedEntry(tab(b))?.key).toBe(tab(b).sets[0].key)
    expect(tab(a).view).toBe('results')
    expect(tab(b).view).toBe('messages')
    documents.activate(b)
    expect(await commands.execute('output.goToResult', args, 'toolbar')).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(a)
    expect([pickerRequests.take(a), pickerRequests.take(b)]).toEqual([true, false])
    await settings.choose('queryResults.grid.layout', 'stacked')
    expect(commands.isEnabled('output.goToResult', args)).toBe(false)
    documents.activate(b)
    expect(await commands.execute('output.goToResult1', args, 'toolbar')).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(a)
    expect([stackReveals.take(a), stackReveals.take(b)]).toEqual([tab(a).sets[0].key, undefined])
  })

  it('steps between Table and Pivot only on the addressed query', async () => {
    const { a, b, commands, results, tab } = await pair()
    const pivot = results.addSet(a, descriptor(5, { index: 0, kind: 'pivot' }), 'Pivot', ['1:1'])!
    const table = tab(a).sets[0].key
    results.focusEntry(a, table)
    expect(await commands.execute('output.nextResultView', { tabId: a }, 'toolbar')).toBe(true)
    expect(selectedEntry(tab(a))?.key).toBe(pivot)
    expect(await commands.execute('output.previousResultView', { tabId: a }, 'toolbar')).toBe(true)
    expect(selectedEntry(tab(a))?.key).toBe(table)
    expect(tab(b).view).toBe('messages')
  })

  it('uses the named tab for catalogue preconditions when the active query has no results', async () => {
    const { a, b, commands, results, context, capture } = await pair()
    const grid = capture(a)
    results.closeResults(b)
    expect(context.getState()).toMatchObject({ hasResultSets: false, hasResults: false })
    for (const id of ['output.find', 'output.findNext', 'output.findPrevious', 'output.nextResult', 'output.goToResult2', 'output.goToResult'] as const) {
      for (const args of [{ tabId: a }, grid]) expect(commands.isEnabled(id, args), id).toBe(true)
      expect(commands.isEnabled(id, { tabId: b }), id).toBe(false)
    }
  })

  it('keeps Find out of bare Peek grids with no search toolbar and never searches the active query instead', async () => {
    const { b, commands, capture, documents, results, tab, resultsSearch } = await pair()
    const id = 'peek-run'
    results.begin(id, 'peek', undefined, { bare: true })
    await results.finish(id, 'peek', { summary: summaryOf([descriptor(5, { index: 0 })]) })
    const target = capture(id)
    expect(results.resultSets.getSnapshot()[id]).toBe(true)
    for (const command of ['output.find', 'output.findNext', 'output.findPrevious'] as const) {
      expect(commands.isEnabled(command, target), command).toBe(false)
      expect(await commands.execute(command, { tabId: id }, 'toolbar'), command).toBe(false)
    }
    expect(documents.getSnapshot().activeId).toBe(b)
    expect(tab(b).view).toBe('messages')
    expect(resultsSearch.takeFocus(b)).toBe(false)
  })

  it('refuses a stale menu or toolbar after re-execution without falling back to the active query', async () => {
    const { a, b, commands, capture, tab, run } = await pair()
    const menu = capture(a)
    const toolbar = argsFor({ kind: 'resultsTools', tabId: a, queryId: tab(a).queryId })
    await run(a, 5)
    for (const id of ['output.find', 'output.findPrevious', 'output.nextResult', 'output.goToResult', 'output.exportAllExcel'] as const) {
      for (const args of [menu, toolbar]) expect(commands.isEnabled(id, args), id).toBe(false)
    }
    expect(tab(b).view).toBe('messages')
  })

  it('routes Export All Results to Excel to the named tab, refuses bare Peek grids, and keeps save-source ownership across sorted views', async () => {
    const { a, commands, results, capture, tab, api, resultClient, run } = await pair()
    const saveResults = vi.spyOn(api, 'saveResults').mockResolvedValue({ ok: true, value: { format: 'xlsx', rows: 4, bytes: 100, partial: false, capped: 0, sheets: 2, truncatedCells: 0, fileName: 'Query.xlsx' } })
    const key = tab(a).sets[0].key, base = resultClient.handle(1)!
    const sorted: ResultView = {
      ...base, base, viewId: 7, keys: [{ column: 0, descending: false, mode: 'value' }], filters: [],
      rows: 2, baseRows: 2, complete: true, approximate: false, close: vi.fn(async () => {})
    }
    base.sort.mockResolvedValueOnce(sorted)
    results.sortBy(a, key, 0, 'ascending')
    await vi.waitFor(() => expect(results.sortOf(a, key)?.view).toBe(sorted))
    results.viewShown(a, key, sorted)

    expect(await commands.execute('output.exportAllExcel', capture(a), 'menu')).toBe(true)
    expect(saveResults).toHaveBeenCalledTimes(1)
    expect(saveResults.mock.calls[0][0]).toMatchObject({ format: 'xlsx', resultIds: [1, 2], viewIds: [7, null] })
    const source = { tabId: a, queryId: tab(a).queryId, entry: key, generation: 1, resultId: 1, resultIds: [1, 2] }
    expect(results.hasSaveSource(source)).toBe(true)

    const peek = 'peek-excel'
    results.begin(peek, 'peek', undefined, { bare: true })
    await results.finish(peek, 'peek', { summary: summaryOf([descriptor(9, { index: 0 })]) })
    expect(commands.isEnabled('output.exportAllExcel', capture(peek))).toBe(false)
    expect(await commands.execute('output.exportAllExcel', { tabId: peek }, 'toolbar')).toBe(false)
    expect(saveResults).toHaveBeenCalledTimes(1)

    await run(a, 10)
    expect(results.hasSaveSource(source)).toBe(false)
  })

  it('refuses Export All Results to Excel while a run is still running with one complete set, then exports both sets after finish', async () => {
    const { a, commands, results, capture, tab, api, resultClient } = await pair()
    const saveResults = vi.spyOn(api, 'saveResults').mockResolvedValue({
      ok: true,
      value: { format: 'xlsx', rows: 4, bytes: 100, partial: false, capped: 0, sheets: 2, truncatedCells: 0, fileName: 'Query.xlsx' }
    })

    const first = descriptor(21, { index: 0, batchNumber: 1, state: 'complete' })
    const second = descriptor(22, { index: 1, batchNumber: 2, state: 'complete' })
    results.begin(a, 'query-running')
    resultClient.emit('query-running', { type: 'resultSet.opened', descriptor: first })
    resultClient.emit('query-running', { type: 'resultSet.closed', descriptor: first })

    expect(tab(a).status).toBe('running')
    expect(resultClient.handle(21)!.getSnapshot().state).toBe('complete')
    expect(commands.isEnabled('output.exportAllExcel', capture(a))).toBe(false)
    expect(commands.isEnabled('output.exportAllExcel', { tabId: a })).toBe(false)
    expect(await commands.execute('output.exportAllExcel', capture(a), 'menu')).toBe(false)
    expect(await results.saveAllAsExcel(a, 'Query')).toBe('Wait for the query to finish before exporting all results to Excel.')
    expect(saveResults).not.toHaveBeenCalled()

    resultClient.emit('query-running', { type: 'resultSet.opened', descriptor: second })
    resultClient.emit('query-running', { type: 'resultSet.closed', descriptor: second })
    await results.finish(a, 'query-running', { summary: summaryOf([first, second], { completedBatches: 2, totalBatches: 2 }) })

    expect(commands.isEnabled('output.exportAllExcel', capture(a))).toBe(true)
    expect(await commands.execute('output.exportAllExcel', capture(a), 'menu')).toBe(true)
    expect(saveResults).toHaveBeenCalledTimes(1)
    expect(saveResults.mock.calls[0][0]).toMatchObject({ format: 'xlsx', resultId: 21, resultIds: [21, 22] })
  })

  it('opens the captured cell even if the active cell and active query have changed', async () => {
    const { a, b, commands, resultClient, capture, selectFirstRow } = await pair()
    const args = capture(a)
    selectFirstRow(a)
    selectFirstRow(b)
    expect(await commands.execute('output.openValue', args, 'menu')).toBe(true)
    expect(resultClient.handle(1)!.getCell).toHaveBeenCalledWith(1, 0, { format: 'xml' })
    expect(resultClient.handle(3)!.getCell).not.toHaveBeenCalled()
  })

  it('rejects a captured grid after the same Pivot entry has been rebuilt', async () => {
    const { a, commands, results, capture, tab, selectFirstRow, resultClient } = await pair()
    const build = (id: number) => results.addSet(a, descriptor(id, { index: 0, kind: 'pivot', columns: [...columns] }), 'Pivot', ['1:1'])!
    const key = build(5)
    const old = tab(a).sets.find(set => set.key === key)!
    const args = capture(a, old)
    const click = { tabId: a, outputEntry: { key, result: old.handle.key }, cell: { entry: key, row: 1, column: 0 } }
    const actions = ['output.previewCell', 'output.openValue'] as const
    for (const id of actions) expect(commands.isEnabled(id, click), id).toBe(true)
    expect(build(6)).toBe(key)
    selectFirstRow(a, key)
    expect(await commands.execute('output.openValue', args, 'menu')).toBe(false)
    for (const id of actions) expect(await commands.execute(id, click, 'keybinding'), id).toBe(false)
    expect(resultClient.handle(6)!.getCell).not.toHaveBeenCalled()
  })

  it('rejects old menu coordinates once the drawn row order changes under the same result', async () => {
    const { a, results, resultClient, commands, capture, tab, selectFirstRow } = await pair()
    const key = tab(a).sets[0].key, base = resultClient.handle(1)!
    const sorted: ResultView = {
      ...base, base, viewId: 7, keys: [{ column: 0, descending: false, mode: 'value' }], filters: [],
      rows: 2, baseRows: 2, complete: true, approximate: false, close: vi.fn(async () => {})
    }
    base.sort.mockResolvedValueOnce(sorted)
    results.sortBy(a, key, 0, 'ascending')
    await vi.waitFor(() => expect(results.sortOf(a, key)?.view).toBe(sorted))
    results.viewShown(a, key, sorted)
    selectFirstRow(a)
    const old = capture(a)
    const actions = ['output.previewCell', 'output.openValue', 'output.copy'] as const
    for (const id of actions) expect(commands.isEnabled(id, old), id).toBe(true)
    results.clearSort(a, key)
    results.viewShown(a, key, undefined)
    selectFirstRow(a)
    const current = capture(a)
    for (const id of ['output.previewCell', 'output.openValue'] as const) {
      const cell = { entry: key, row: 0, column: 0 }
      expect(commands.isEnabled(id, { tabId: a, cell: { ...cell, drawn: base } }), id).toBe(true)
      expect(commands.isEnabled(id, { tabId: a, cell: { ...cell, drawn: sorted } }), id).toBe(false)
    }
    for (const id of actions) {
      expect(commands.isEnabled(id, current), id).toBe(true)
      expect(commands.isEnabled(id, old), id).toBe(false)
    }
  })

  it('Stop on one windowed load leaves the active tab’s load running', async () => {
    const { create, results, api } = fixture()
    const response = deferred<Awaited<ReturnType<VariaApi['remoteQuery']>>>()
    const remoteQuery = vi.fn<VariaApi['remoteQuery']>(() => response.promise)
    Object.assign(api, { remoteQuery })
    const load = async (server: string, resultId: number) => {
      const id = create(server)
      results.begin(id, server)
      const set = descriptor(resultId, { index: 0, rowsStored: 0, residence: 'remote', rowsTotal: 2, revision: 0 })
      await results.finish(id, server, { summary: summaryOf([set]) })
      const key = results.getSnapshot()[id].sets[0].key
      return { id, key, pending: results.loadIntoMemory(id, key) }
    }
    const a = await load('server-a', 1), b = await load('server-b', 2)
    try {
      expect(remoteQuery).toHaveBeenCalledTimes(2)
      const status = results.getSnapshot()[a.id].loads!.get(a.key)!
      results.stopLoad(a.id, a.key, status)
      expect(api.cancel.mock.calls).toEqual([[remoteQuery.mock.calls[0][0].queryId]])
    } finally {
      response.resolve({ ok: true, value: summaryOf([]) })
      await Promise.all([a.pending, b.pending])
    }
  })

  it('Stop query ignores an old button after another execution starts in the same tab', async () => {
    const { create, commands, startQuery, queries, api } = fixture()
    const tabId = create('server-a'), first = startQuery()
    const outputQueryId = queries.getSnapshot()[tabId].running!.queryId
    await first.finish()
    const next = startQuery()
    try {
      expect(queries.getSnapshot()[tabId].running!.queryId).not.toBe(outputQueryId)
      await commands.execute('query.cancel', { tabId, outputQueryId, state: { queryRunning: true } }, 'toolbar')
      expect(api.cancel).not.toHaveBeenCalled()
    } finally {
      await next.finish()
    }
  })

  it('Stop query cancels only the named run when two connections are executing', async () => {
    const { create, commands, startQuery, queries, api } = fixture()
    const a = create('server-a'), first = startQuery()
    const b = create('server-b'), second = startQuery()
    try {
      const queryId = queries.getSnapshot()[a].running!.queryId
      expect(queries.getSnapshot()[b].running!.queryId).not.toBe(queryId)
      expect(await commands.execute('query.cancel', { tabId: a, outputQueryId: queryId, state: { queryRunning: true } }, 'toolbar')).toBe(true)
      expect(api.cancel.mock.calls).toEqual([[queryId]])
    } finally {
      await Promise.all([first.finish(), second.finish()])
    }
  })
})
