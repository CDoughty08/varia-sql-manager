// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VariaApi } from '../src/shared/contracts'
import { deferred } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'
import { descriptor, summaryOf } from './fixtures/results'
import { focusWindowOf } from '../src/renderer/src/core/focus'
import { followUser, queryOwnsFocus } from '../src/renderer/src/contributions/output-focus'
import { windows } from '../src/renderer/src/core/windows'
import { registerGridSource, registerGridTarget } from '../src/renderer/src/grid/anchor'
import { pickerRequests, stackReveals } from '../src/renderer/src/grid/result-picker'
import { argsFor, outputTarget, registerLiveOutput, type LiveOutput } from '../src/renderer/src/menus/targets'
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
  return { ...f, a, b, tab, run, capture, grid, selectFirstRow }
}

describe('output commands addressed to another query', () => {
  it('counts the active query bar and the query’s portals even before OS focus catches up', async () => {
    const { a, b, documents } = await pair()
    const bar = document.createElement('div'), portal = document.createElement('form'), field = document.createElement('input')
    Object.assign(bar.dataset, { queryBar: '', tabId: b })
    vi.mocked(windows.activeElement).mockReturnValue(bar)
    expect(queryOwnsFocus(documents, b)).toBe(true)
    portal.dataset.outputOwner = a
    portal.append(field)
    const popout = { closed: false, focus: vi.fn(), document: { activeElement: field } }
    focusWindowOf({ ownerDocument: { defaultView: popout } } as unknown as Node)
    try {
      expect(queryOwnsFocus(documents, b)).toBe(false)
      expect(queryOwnsFocus(documents, a)).toBe(false)
      documents.activate(a)
      expect(queryOwnsFocus(documents, a)).toBe(true)
    } finally { popout.closed = true }
    expect(queryOwnsFocus(documents, a)).toBe(false)
  })

  it('is what the workbench asks before a refused run takes the caret and the focus', () => {
    // Without it QueryService asks only whether the query is the active one, and pulls the user out of a search box.
    expect(readFileSync('src/renderer/src/core/workbench.ts', 'utf8')).toContain('queries.followUser = id => followUser(documents, id)')
  })

  it('stays with a user who ran the query from elsewhere in the window, until they go on to something else', async () => {
    const { a, b, documents } = await pair()
    const explorer = document.createElement('div'), search = document.createElement('input'), editorBar = document.createElement('div')
    Object.assign(editorBar.dataset, { queryBar: '', tabId: b })
    const focused = vi.mocked(windows.activeElement), input = vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(5), active = vi.spyOn(windows, 'active').mockReturnValue(window)
    try {
      // Execute was pressed with the focus in Object Explorer, which it leaves there.
      focused.mockReturnValue(explorer)
      const still = followUser(documents, b)
      expect(still()).toBe(true)
      // Any press or key there since is the user's next task; back in the query, they are with it again.
      input.mockReturnValue(6)
      expect(still()).toBe(false)
      focused.mockReturnValue(search)
      expect(still()).toBe(false)
      focused.mockReturnValue(editorBar)
      expect(still()).toBe(true)
      input.mockReturnValue(5)
      documents.activate(a)
      expect(still()).toBe(false)
      documents.activate(b)
      // Another window came forward without a press in it, or a dialog opened.
      focused.mockReturnValue(explorer)
      active.mockReturnValue({} as Window)
      expect(still()).toBe(false)
      active.mockReturnValue(window)
      expect(still()).toBe(true)
      document.body.insertAdjacentHTML('beforeend', '<div aria-modal="true"></div>')
      expect(still()).toBe(false)
    } finally {
      document.querySelector('[aria-modal="true"]')?.remove()
      input.mockRestore()
      active.mockRestore()
    }
  })

  it('holds the implicit result through a menu restoring focus on dispatch', async () => {
    const { a, b, commands, api, results, tab, grid, selectFirstRow } = await pair()
    const first = tab(b).sets[0].key
    selectFirstRow(a)
    selectFirstRow(b)
    const restore = commands.onWillExecute(() => {
      results.focusEntry(b, tab(b).sets[1].key)
      vi.mocked(windows.activeElement).mockReturnValue(grid(a))
    })
    try {
      for (const command of ['output.copy', 'output.saveResultsAs', 'output.pinColumn', 'output.transpose'] as const) {
        vi.mocked(windows.activeElement).mockReturnValue(grid(b))
        results.focusEntry(b, first)
        expect(await commands.execute(command, undefined, 'keybinding'), command).toBe(true)
      }
    } finally { restore.dispose() }
    expect(api.copyResults.mock.lastCall?.[0]).toMatchObject({ resultId: 3 })
    expect(api.saveResults.mock.lastCall?.[0]).toMatchObject({ resultId: 3 })
    expect(results.columnLayout(b, first).pinned).toEqual([0])
    expect(results.columnLayout(b, tab(b).sets[1].key).pinned).toEqual([])
    expect(results.columnLayout(a, tab(a).sets[0].key).pinned).toEqual([])
    expect(results.orientation(b, first).transposed).toBe(true)
    expect(results.orientation(b, tab(b).sets[1].key).transposed).toBe(false)
    expect(results.orientation(a, tab(a).sets[0].key).transposed).toBe(false)
  })

  it('refuses an invalid header without pinning the selected column instead', async () => {
    const { a, commands, grid, selectFirstRow } = await pair()
    selectFirstRow(a)
    const target = outputTarget(grid(a))!
    expect(commands.isEnabled('output.pinColumn', argsFor({ ...target, column: 0 }))).toBe(true)
    for (const column of [-1, 1, 0.5]) {
      expect(await commands.execute('output.pinColumn', argsFor({ ...target, column }), 'menu')).toBe(false)
    }
  })

  it('refuses conflicting or incomplete addresses even if every referenced grid still exists', async () => {
    const { a, b, commands, capture, tab } = await pair()
    const entry = tab(a).sets[1]
    const mismatched = { ...capture(a), outputEntry: { key: entry.key, result: entry.handle.key } }
    for (const command of ['window.results', 'view.toggleResultsPane', 'output.closeResult', 'output.transpose'] as const) {
      expect(commands.isEnabled(command, mismatched), command).toBe(false)
      expect(commands.isEnabled(command, { outputQueryId: tab(b).queryId }), command).toBe(false)
    }
  })

  it('raises the owning editor only on an explicit reveal, even with no mounted split', async () => {
    const { a, b, commands, output, documents, editorGroups, workspace } = await pair()
    editorGroups.update({ activeGroup: 'main', groups: [
      { id: 'main', documents: [b], active: b }, { id: 'owned', documents: [a], active: a, windowId: 'child', hidden: true }
    ] })
    const raise = vi.spyOn(editorGroups, 'revealDocument').mockReturnValue(true)
    workspace.switchTo('ssis')
    output.show(a)
    expect(raise).not.toHaveBeenCalled()
    expect(documents.getSnapshot().activeId).toBe(b)
    expect(output.root(a)).toBeUndefined()
    expect(await commands.execute('window.results', { tabId: a, state: { activeWorkspace: 'sql' } }, 'toolbar')).toBe(true)
    expect(raise).toHaveBeenCalledExactlyOnceWith(a)
    expect(documents.getSnapshot().activeId).toBe(a)
    expect(workspace.active).toBe('ssis')
  })

  it('never borrows a hidden query for Save or whitespace in SSIS, but keeps a named or focused grid', async () => {
    const { commands, workspace, results, a, capture, grid } = await pair()
    const save = vi.spyOn(results, 'saveAs').mockResolvedValue(undefined)
    workspace.switchTo('ssis')
    vi.mocked(windows.activeElement).mockReturnValue(document.body)
    for (const command of ['output.saveResultsAs', 'output.showSpaces', 'output.showAllWhitespace'] as const) {
      expect(commands.isEnabled(command), command).toBe(false)
      expect(await commands.execute(command, undefined, 'palette'), command).toBe(false)
    }
    expect(save).not.toHaveBeenCalled()
    expect(await commands.execute('output.saveResultsAs', capture(a), 'menu')).toBe(true)
    vi.mocked(windows.activeElement).mockReturnValue(grid(a))
    expect(await commands.execute('output.saveResultsAs', undefined, 'palette')).toBe(true)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls.every(([id]) => id === a)).toBe(true)
  })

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
    const { a, b, commands, tab, documents } = await pair()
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
    await commands.execute('output.toggleResultsTabs', args, 'toolbar')
    expect(commands.isEnabled('output.goToResult', args)).toBe(false)
    expect(commands.isEnabled('output.goToResult', { tabId: b })).toBe(true)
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

  it('uses the shared white space setting on Peek grids even when the active query has its own choice', async () => {
    const { b, commands, capture, results, settings } = await pair()
    await commands.execute('output.showSpaces', capture(b), 'menu')
    results.begin('peek', 'preview', undefined, { bare: true })
    await results.finish('peek', 'preview', { summary: summaryOf([descriptor(5, { index: 0 })]) })
    const target = capture('peek')
    expect(commands.isToggled('output.showSpaces', target)).toBe(false)
    expect(await commands.execute('output.showAllWhitespace', target, 'menu')).toBe(true)
    expect(settings.get('queryResults.grid.whitespace')).toBe('all')
    expect(commands.isToggled('output.showAllWhitespace', target)).toBe(true)
    expect(commands.isToggled('output.showSpaces', capture(b))).toBe(true)
  })

  it('routes query display shortcuts from Client Statistics to its owner, leaving live grid menus alone', async () => {
    const { a, b, commands, output } = await pair()
    const owner = document.createElement('section'), statistics = document.createElement('div')
    owner.dataset.outputOwner = a
    statistics.dataset.outputView = 'live'
    owner.append(statistics)
    cleanups.push(registerLiveOutput(statistics, { sortable: true, filterable: false } as LiveOutput))
    vi.mocked(windows.activeElement).mockReturnValue(statistics)
    expect(commands.isEnabled('output.toggleColumnProfile', argsFor(outputTarget(statistics)!))).toBe(false)
    expect(await commands.execute('output.toggleColumnProfile', undefined, 'palette')).toBe(true)
    expect(output.get(a).grid?.columnProfile).toBe(true)
    expect(output.get(b).grid).toBeUndefined()
  })

  it('keeps query display controls and Find out of bare Peek grids without falling back to the active query', async () => {
    const { b, commands, menus, capture, grid, documents, results, tab, resultsSearch } = await pair()
    const id = 'peek-run'
    results.begin(id, 'peek', undefined, { bare: true })
    await results.finish(id, 'peek', { summary: summaryOf([descriptor(5, { index: 0 })]) })
    const target = capture(id)
    vi.mocked(windows.activeElement).mockReturnValue(grid(id))
    expect(results.resultSets.getSnapshot()[id]).toBe(true)
    const items = menus.resolve('output.context', target.target).flatMap(item => item.kind === 'command' ? [item.id] : [])
    for (const command of ['output.find', 'output.findNext', 'output.findPrevious', 'output.toggleColumnProfile', 'output.toggleCellPreview', 'output.toggleRowSize', 'output.toggleResultsTabs', 'output.sortTextByBytes'] as const) {
      expect(items).not.toContain(command)
      expect(commands.isEnabled(command, target), command).toBe(false)
      expect(await commands.execute(command, { tabId: id }, 'toolbar'), command).toBe(false)
      expect(await commands.execute(command, undefined, 'keybinding'), command).toBe(false)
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
    for (const id of ['output.find', 'output.findPrevious', 'output.nextResult', 'output.goToResult', 'output.exportAllExcel', 'output.toggleCellPreview', 'output.toggleColumnProfile', 'output.toggleProfileSelectedColumns', 'output.toggleRowSize', 'output.toggleResultsTabs', 'output.sortTextByChars', 'output.showAllWhitespace', 'output.columnPicker', 'output.pinColumn', 'output.pinColumnsUpToHere', 'output.unpinAllColumns', 'output.hideColumn', 'output.showAllColumns'] as const) {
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
    expect(await commands.execute('output.pinColumn', args, 'menu')).toBe(false)
    expect(await commands.execute('output.columnPicker', click, 'toolbar')).toBe(false)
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

  it.each(['memory', 'remote'] as const)('keeps Results selected after a successful load with a %s result', async residence => {
    const { create, api, results, output } = fixture()
    const id = create('server-a')
    cleanups.push(output.mount(id, document))
    const set = descriptor(1, { index: 0, rowsStored: 0, residence: 'remote', rowsTotal: 2, revision: 0 })
    results.begin(id, 'job')
    await results.finish(id, 'job', { summary: summaryOf([set]) })
    output.show(id)
    const text = residence === 'memory' ? 'The result was loaded into memory.' : 'The result stays windowed in BigQuery.'
    const revised = { ...set, residence, revision: 1, rowsStored: residence === 'memory' ? 2 : 0 }
    Object.assign(api, { remoteQuery: vi.fn<VariaApi['remoteQuery']>().mockResolvedValue({
      ok: true, value: { ...summaryOf([revised]), messages: [{ text, kind: 'info' }] }
    }) })
    expect(output.get(id)).toMatchObject({ shown: true, view: 'results' })
    expect(await results.loadIntoMemory(id, results.getSnapshot()[id].sets[0].key)).toBeUndefined()
    expect(output.get(id)).toMatchObject({ shown: true, view: 'results' })
    expect(results.getSnapshot()[id]).toMatchObject({ view: 'results', manualView: false })
    expect(results.getSnapshot()[id].messages.at(-1)?.text).toBe(text)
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
