// @vitest-environment happy-dom
// Progressive-disclosure popovers on ResultsToolbar (White space & Sort text by): compact icon-only triggers at default,
// tinted state chips when non-default, full keyboard navigation and Escape focus return, and command ID parity.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { dismissOutput } from '../src/renderer/src/contributions/output-focus'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ResultsToolbar from '../src/renderer/src/results/ResultsToolbar'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { argsFor } from '../src/renderer/src/menus/targets'
import { descriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted = new Set<() => void>()
afterEach(() => {
  // Unsubscribe React before disposing the workbench services it watches.
  for (const unmount of [...mounted].reverse()) unmount()
  mounted.clear()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function setupToolbar() {
  const f = workbenchFixture()
  mounted.add(f.dispose)
  const tab = f.documents.create('query.sql', 'SELECT 1', 'master')
  const set = descriptor(1, { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
  f.results.begin(tab.id, 'q1')
  f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
  await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
  const container = document.body.appendChild(document.createElement('div'))
  container.dataset.outputOwner = tab.id
  const root = createRoot(container)
  mounted.add(() => act(() => root.unmount()))
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultsToolbar, { tabId: tab.id }) }))
  })
  const trigger = (prefix: string) => container.querySelector<HTMLButtonElement>(`button[aria-label^="${prefix}:"]`)!
  const menu = (name: string) => document.querySelector<HTMLElement>(`[role="menu"][aria-label="${name}"]`)
  const items = (name: string) => [...(menu(name)?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])]
  return { ...f, tab, container, trigger, menu, items }
}

describe('ResultsToolbar progressive disclosure chips', () => {
  it('routes a portalled menu to its query and dismisses it when leaving the view', async () => {
    const { tab, container, trigger, menu } = await setupToolbar()
    await act(async () => trigger('White space').click())
    expect(menu('White space')?.dataset.outputOwner).toBe(tab.id)
    act(() => dismissOutput(container))
    expect(menu('White space')).toBeNull()
    expect(document.activeElement).not.toBe(trigger('White space'))
  })

  it('closes its menu when the other workspace covers it', async () => {
    const { container, trigger, menu } = await setupToolbar()
    container.className = 'workspace-layer'
    await act(async () => trigger('White space').click())
    expect(menu('White space')).not.toBeNull()
    await act(async () => { container.dataset.workspaceHidden = 'true'; await new Promise(resolve => { setTimeout(resolve) }) })
    expect(menu('White space')).toBeNull()
  })

  it('names each tool as the ⋯ menu and the grid menu do, and offers BigQuery items only for a query that can return its results', async () => {
    const f = await setupToolbar()
    const names = [...f.container.querySelectorAll('button')].map(button => button.getAttribute('aria-label')?.replace(/ \(.*\)$/, ''))
    const more = f.container.querySelector<HTMLButtonElement>('button[aria-label="More results tools"]')!
    const items = () => f.menus.resolve('output.tools', f.menuTargets.targetFor(more)!.target).flatMap(item => item.kind === 'command' ? [item] : [])
    const tools = ['output.toggleCellPreview', 'output.toggleColumnProfile', 'output.toggleRowSize', 'output.pivot', 'output.columnPicker', 'output.compare', 'output.toggleResultsTabs', 'output.exportAllExcel', 'output.closeResults'] as const
    for (const id of tools) {
      const title = commandDescriptor(id).title
      expect(names, id).toContain(title.replace(/…$/, ''))
      expect(items().find(item => item.id === id)?.title, id).toBe(title)
      // The grid's menu and its submenus reword none of them either.
      for (const placement of commandDescriptor(id).menus ?? []) if (placement.menu.startsWith('output.')) expect(placement.title, `${id} in ${placement.menu}`).toBeUndefined()
    }
    const bigQuery = ['output.loadIntoMemory', 'output.loadSample', 'bigquery.saveResultsToTable']
    expect(items().filter(item => bigQuery.includes(item.id))).toEqual([])
    const document = f.documents.get(f.tab.id)!
    vi.spyOn(f.documents, 'get').mockReturnValue({ ...document, provider: 'bigquery' })
    const offered = () => items().filter(item => bigQuery.includes(item.id)).map(item => item.id)
    expect(offered()).toEqual(bigQuery)
    // A SQL Server query that also runs on BigQuery, and one whose selected result is windowed in BigQuery, keep them too.
    vi.mocked(f.documents.get).mockReturnValue({ ...document, multiTargets: [{ provider: 'bigquery' }] } as never)
    expect(offered()).toEqual(bigQuery)
    vi.mocked(f.documents.get).mockRestore()
    expect(offered()).toEqual([])
    const windowed = descriptor(2, { residence: 'remote' })
    await act(async () => {
      f.results.begin(f.tab.id, 'q2')
      f.resultClient.emit('q2', { type: 'resultSet.opened', descriptor: windowed })
      await f.results.finish(f.tab.id, 'q2', { summary: summaryOf([windowed]) })
    })
    expect(offered()).toEqual(bigQuery)
  })
  it('draws Close Results and Choose Columns with icons of their own', async () => {
    const { container } = await setupToolbar()
    const icon = (name: string) => container.querySelector(`button[aria-label="${name}"] .codicon, button[aria-label="${name}"] .icon`)?.outerHTML
    expect(icon('Close Results')).toContain('codicon-clear-all')
    expect(commandDescriptor('output.closeResults').icon).toBe('clear-all')
    expect(icon('Choose Columns')).toBeTruthy()
    expect(icon('Choose Columns')).not.toBe(icon('Columns'))
  })

  it('keeps the More results tools menu tied to its run and focused grid across a rerun', async () => {
    const f = await setupToolbar()
    const more = f.container.querySelector<HTMLButtonElement>('button[aria-label="More results tools"]')!
    const args = () => argsFor(f.menuTargets.targetFor(more)!.target)
    const before = args()
    expect(before).toMatchObject({ tabId: f.tab.id, outputQueryId: 'q1',
      outputEntry: { key: f.results.focusedEntry(f.tab.id)!.key, result: { generation: 1, resultId: 1 } } })
    expect(f.commands.isEnabled('output.closeResults', before)).toBe(true)
    await act(async () => {
      f.results.begin(f.tab.id, 'q2')
      await f.results.finish(f.tab.id, 'q2', { summary: summaryOf([descriptor(2)]) })
    })
    expect(await f.commands.execute('output.closeResults', before, 'menu')).toBe(false)
    expect(f.results.getSnapshot()[f.tab.id].status).toBe('completed')
    expect(f.commands.isEnabled('output.closeResults', args())).toBe(true)
  })

  it('uses the toolbar’s grid for its check marks and rechecks the same rows when dispatching a button', async () => {
    const f = await setupToolbar()
    const tabId = f.tab.id, key = f.results.focusedEntry(tabId)!.key
    await act(async () => {
      f.results.setOrientation(tabId, key, { transposed: true })
      f.documents.create('Other.sql', 'SELECT 2', 'master')
    })
    const more = f.container.querySelector<HTMLButtonElement>('button[aria-label="More results tools"]')!
    const args = argsFor(f.menuTargets.targetFor(more)!.target)
    expect(f.commands.isToggled('output.transpose', args)).toBe(true)
    expect(f.commands.isToggled('output.transpose')).toBe(false)
    const execute = vi.spyOn(f.commands, 'execute')
    await act(async () => f.container.querySelector<HTMLButtonElement>('button[aria-label="Transposed"]')!.click())
    expect(execute).toHaveBeenCalledWith('output.transpose', expect.objectContaining({
      tabId, outputQueryId: 'q1', outputEntry: args.outputEntry
    }), 'toolbar')
    expect(f.results.orientation(tabId, key).transposed).toBe(false)
  })

  it('keeps a pinned column\'s label on Choose Columns, disabled, while the grid is transposed, so no tool after it moves', async () => {
    const f = await setupToolbar()
    const key = f.results.focusedEntry(f.tab.id)!.key, columns = () => f.container.querySelector<HTMLButtonElement>('.results-columns')!
    await act(async () => { f.results.togglePinColumn(f.tab.id, key, 0) })
    expect([columns().textContent, columns().disabled]).toEqual(['1 pinned', false])
    await act(async () => { f.results.setOrientation(f.tab.id, key, { transposed: true }) })
    expect([columns().textContent, columns().disabled]).toEqual(['1 pinned', true])
  })

  it('stay compact at default and expand into tinted state chips when White space or Sort text by is non-default', async () => {
    const { commands, settings, trigger, menu, items, output, tab } = await setupToolbar()
    const execute = vi.spyOn(commands, 'execute')

    // At default: compact icon-only triggers (no label text, no data-active), White space holds the toolbar Tab stop.
    expect(trigger('White space').getAttribute('aria-label')).toBe('White space: Off')
    expect(trigger('White space').textContent).toBe('')
    expect(trigger('White space').hasAttribute('data-active')).toBe(false)
    expect(trigger('White space').getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger('White space').getAttribute('aria-expanded')).toBe('false')
    expect(trigger('White space').tabIndex).toBe(0)
    expect(trigger('Sort text by').getAttribute('aria-label')).toBe('Sort text by: Value')
    expect(trigger('Sort text by').textContent).toBe('')
    expect(trigger('Sort text by').hasAttribute('data-active')).toBe(false)
    expect(trigger('Sort text by').tabIndex).toBe(-1)

    // Choose Spaces via the popover: executes output.showSpaces and expands into a tinted chip showing "Spaces".
    await act(async () => { trigger('White space').click() })
    expect(trigger('White space').getAttribute('aria-expanded')).toBe('true')
    expect(items('White space').map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])
    await act(async () => { items('White space')[1].click() })
    expect(execute).toHaveBeenCalledWith('output.showSpaces', expect.objectContaining({ tabId: expect.any(String) }), 'toolbar')
    expect(output.get(tab.id).grid?.whitespace).toBe('spaces')
    expect(settings.getSnapshot().values['queryResults.grid.whitespace']).toBe('none')
    expect(menu('White space')).toBeNull()
    expect(trigger('White space').getAttribute('aria-label')).toBe('White space: Spaces')
    expect(trigger('White space').textContent).toBe('Spaces')
    expect(trigger('White space').hasAttribute('data-active')).toBe(true)
    expect(document.activeElement).toBe(trigger('White space'))

    // Choose All -> executes output.showAllWhitespace; choose Off -> turns off via output.showAllWhitespace and collapses back.
    await act(async () => { trigger('White space').click() })
    await act(async () => { items('White space')[2].click() })
    expect(execute).toHaveBeenLastCalledWith('output.showAllWhitespace', expect.objectContaining({ tabId: expect.any(String) }), 'toolbar')
    expect(trigger('White space').textContent).toBe('All')
    await act(async () => { trigger('White space').click() })
    await act(async () => { items('White space')[0].click() })
    expect(settings.getSnapshot().values['queryResults.grid.whitespace']).toBe('none')
    expect(trigger('White space').textContent).toBe('')
    expect(trigger('White space').hasAttribute('data-active')).toBe(false)

    // Sort text by: Chars -> output.sortTextByChars, Bytes -> output.sortTextByBytes, Value -> collapses back.
    await act(async () => { trigger('Sort text by').click() })
    await act(async () => { items('Sort text by')[1].click() })
    expect(execute).toHaveBeenLastCalledWith('output.sortTextByChars', expect.objectContaining({ tabId: expect.any(String) }), 'toolbar')
    expect(trigger('Sort text by').textContent).toBe('Chars')
    expect(trigger('Sort text by').hasAttribute('data-active')).toBe(true)

    await act(async () => { trigger('Sort text by').click() })
    await act(async () => { items('Sort text by')[2].click() })
    expect(execute).toHaveBeenLastCalledWith('output.sortTextByBytes', expect.objectContaining({ tabId: expect.any(String) }), 'toolbar')
    expect(trigger('Sort text by').textContent).toBe('Bytes')

    await act(async () => { trigger('Sort text by').click() })
    await act(async () => { items('Sort text by')[0].click() })
    expect(settings.getSnapshot().values['queryResults.grid.sortText']).toBe('value')
    expect(trigger('Sort text by').textContent).toBe('')
    expect(trigger('Sort text by').hasAttribute('data-active')).toBe(false)
  })

  it('supports keyboard navigation inside popovers and returns focus to the trigger on Escape', async () => {
    const { trigger, menu, items } = await setupToolbar()
    const ws = trigger('White space')
    ws.focus()
    // ArrowDown on trigger opens the menu on the first item.
    await act(async () => { ws.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(menu('White space')).not.toBeNull()
    expect(document.activeElement).toBe(items('White space')[0])
    // ArrowDown moves to Spaces, End moves to All, Home moves back to Off.
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement).toBe(items('White space')[1])
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(document.activeElement).toBe(items('White space')[2])
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
    expect(document.activeElement).toBe(items('White space')[0])
    // Escape closes the popover and returns focus to the trigger.
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menu('White space')).toBeNull()
    expect(ws.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(ws)
  })

  it('R5-D4-3: consumes Find in Results focus requests while Summary is active so switching to a grid never steals focus later', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.settings.choose('queryResults.grid.layout', 'tabs')
    const tab = f.documents.create('multi.sql', 'SELECT 1', 'master')
    const targets = [
      { targetKey: 's1', connectionId: 'c1', provider: 'sqlserver' as const, label: 'srv-1' },
      { targetKey: 's2', connectionId: 'c2', provider: 'sqlserver' as const, label: 'srv-2' }
    ]
    const set1 = descriptor(1, { index: 0, targetKey: 's1', statementSlot: 0 })
    const set2 = descriptor(2, { index: 1, targetKey: 's2', statementSlot: 0 })
    f.results.begin(tab.id, 'q1', undefined, { multi: { mode: 'fireAndForget', targets } })
    await f.results.finish(tab.id, 'q1', {
      multiSummary: {
        status: 'completed',
        mode: 'fireAndForget',
        targets: targets.map((t, i) => ({ targetKey: t.targetKey, provider: t.provider, label: t.label, status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 1, elapsedMs: 10, resultSetIds: [i + 1] })),
        resultSets: [set1, set2],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 10,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, generation: 1, seq: 1 },
        completedAt: '2026-11-26T18:30:00.0000000+00:00'
      }
    })
    // Summary is active by default in Tabs layout for multi-server runs, so the search box is disabled.
    const container = document.body.appendChild(document.createElement('div'))
    const outside = document.body.appendChild(document.createElement('button'))
    outside.focus()
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultsToolbar, { tabId: tab.id }) }))
    })
    const input = container.querySelector<HTMLInputElement>('.results-search input')!
    expect(input.disabled).toBe(true)

    // Press Find in Results while Summary is active: focus request is consumed without focusing the disabled input.
    await act(async () => { f.resultsSearch.focus(tab.id) })
    expect(document.activeElement).toBe(outside)

    // Switch to a result grid tab: search box enables, and focus MUST stay on `outside` (never stolen!).
    const gridKey = f.results.getSnapshot()[tab.id].sets[0].key
    await act(async () => { f.results.focusEntry(tab.id, gridKey) })
    expect(input.disabled).toBe(false)
    expect(document.activeElement).toBe(outside)

    // Pressing Find in Results now that a grid is active DOES focus the search input.
    await act(async () => { f.resultsSearch.focus(tab.id) })
    expect(document.activeElement).toBe(input)
  })

  it('offers Cells, Columns and Both search modes and a clear search button that clears text and restores input focus', async () => {
    const { resultsSearch, tab, container } = await setupToolbar()
    const input = () => container.querySelector<HTMLInputElement>('.results-search input')!
    const mode = (name: string) => container.querySelector<HTMLButtonElement>(`[role="group"][aria-label="Search in"] button[aria-label="${name}"]`)!
    const clearButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')

    // Default mode is Cells; clear button is hidden while empty.
    expect([mode('Cells'), mode('Columns'), mode('Both')].map(btn => btn.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false'])
    expect(input().placeholder).toBe('Search cells')
    expect(input().getAttribute('aria-label')).toBe('Search results')
    expect(clearButton()).toBeNull()

    // Switch through Columns and Both: placeholder, aria-label and pressed state follow each mode.
    await act(async () => { mode('Columns').click() })
    expect([mode('Cells'), mode('Columns'), mode('Both')].map(btn => btn.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false'])
    expect(input().placeholder).toBe('Search column names')
    expect(input().getAttribute('aria-label')).toBe('Search column names')

    await act(async () => { mode('Both').click() })
    expect([mode('Cells'), mode('Columns'), mode('Both')].map(btn => btn.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])
    expect(input().placeholder).toBe('Search cells & columns')
    expect(input().getAttribute('aria-label')).toBe('Search cells and columns')

    // Entering text reveals the clear button; clicking it clears the search and returns focus to the input.
    await act(async () => { resultsSearch.setText(tab.id, 'id', true) })
    expect(input().value).toBe('id')
    expect(clearButton()).not.toBeNull()
    expect(clearButton()!.title).toBe('Clear search (Escape)')
    await act(async () => { clearButton()!.click() })
    expect(input().value).toBe('')
    expect(resultsSearch.of(tab.id).text).toBe('')
    expect(clearButton()).toBeNull()
    expect(document.activeElement).toBe(input())
  })

  it('closes a menu on Tab with the focus back on its button, from where the browser moves it on', async () => {
    const { trigger, menu } = await setupToolbar()
    for (const name of ['White space', 'Sort text by'] as const) for (const shiftKey of [false, true]) {
      await act(async () => { trigger(name).click() })
      const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      await act(async () => { document.activeElement!.dispatchEvent(tab) })
      expect(menu(name)).toBeNull()
      expect(document.activeElement).toBe(trigger(name))
      expect(tab.defaultPrevented).toBe(false)
    }
  })

  it('moves the focus into a menu only once it is placed, since a hidden menu cannot take it', async () => {
    const { trigger, items } = await setupToolbar()
    const hidden: boolean[] = []
    const focus = HTMLElement.prototype.focus
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      const menu = this.closest<HTMLElement>('.results-choice-menu')
      if (menu) hidden.push(menu.style.visibility === 'hidden')
      focus.call(this, options)
    })
    for (const [name, prefix] of [['White space', 'White space'], ['Sort text by', 'Sort text by']] as const) {
      hidden.length = 0
      await act(async () => { trigger(prefix).click() })
      expect(hidden).toContain(false)
      expect(items(name)).toContain(document.activeElement)
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(trigger(prefix))
    }
    expect(hidden).not.toContain(true)
  })

  it('keeps the search count, dimmed, while the next text is searched, in a short form with the whole count in its title', async () => {
    const { resultsSearch, results, tab, container } = await setupToolbar()
    const count = () => container.querySelector<HTMLElement>('.results-search-count')!
    const search = vi.mocked(results.getSnapshot()[tab.id].sets[0].handle.search)
    search.mockResolvedValue({ rows: 103_200, total: 103_200, first: 0, matchRows: [0], matchColumns: [0], complete: true, approximate: false } as never)
    await act(async () => { resultsSearch.setText(tab.id, '1', true); for (let i = 0; i < 20; i++) await Promise.resolve() })
    expect([count().textContent, count().title, count().dataset.pending]).toEqual(['1 of 103K', expect.stringContaining('103,200'), undefined])
    search.mockReturnValue(new Promise(() => undefined))
    await act(async () => { resultsSearch.setText(tab.id, '12', true); await Promise.resolve() })
    expect([count().textContent, count().dataset.pending]).toEqual(['1 of 103K', 'true'])
  })

  it('keeps every tool in its place, disabled, while the query runs again, and the search box its focus', async () => {
    const { results, resultClient, tab, container } = await setupToolbar()
    const names = () => [...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
    const input = container.querySelector<HTMLInputElement>('.results-search input')!
    const before = names()
    input.focus()
    await act(async () => { results.begin(tab.id, 'q2') })
    expect(names()).toEqual(before)
    const pivotTool = container.querySelector<HTMLButtonElement>('button[aria-label="Pivot Results"]')!
    expect([pivotTool.disabled, pivotTool.title]).toEqual([true, 'Pivot Results: available once a result arrives'])
    expect([document.activeElement === input, input.readOnly, input.disabled]).toEqual([true, true, false])
    const set = descriptor(2, { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    await act(async () => { resultClient.emit('q2', { type: 'resultSet.opened', descriptor: set }); await results.finish(tab.id, 'q2', { summary: summaryOf([set]) }) })
    expect(names()).toEqual(before)
    expect([document.activeElement === input, input.readOnly]).toEqual([true, false])
  })

  it('keeps Save Results to BigQuery Table in its place, disabled, while the query runs again, and only then', async () => {
    const f = await setupToolbar()
    const save = () => f.container.querySelector<HTMLButtonElement>('button[aria-label="Save Results to BigQuery Table"]')
    let savable = true
    const isEnabled = f.commands.isEnabled.bind(f.commands)
    vi.spyOn(f.commands, 'isEnabled').mockImplementation((id, args) => id === 'bigquery.saveResultsToTable' ? savable : isEnabled(id, args))
    await act(async () => { f.results.setView(f.tab.id, 'messages'); f.results.setView(f.tab.id, 'results') })
    expect(save()?.disabled).toBe(false)
    savable = false
    await act(async () => { f.results.begin(f.tab.id, 'q2') })
    expect(save()?.disabled).toBe(true)
    await act(async () => { await f.results.finish(f.tab.id, 'q2', { summary: summaryOf([descriptor(2)]) }) })
    expect(save()).toBeNull()
  })
})
