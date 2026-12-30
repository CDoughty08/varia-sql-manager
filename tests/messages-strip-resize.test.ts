// @vitest-environment happy-dom
// The open Messages strip's divider: its bounds, its ARIA values, pointer and keyboard resizing, and the height it keeps per
// query. Real layout is checked by results-smoke.mjs (Stacked) and grouped-results-smoke.mjs (Tabs, groups and a popout).
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageEntry } from '../src/shared/contracts'
import { effectiveRules } from '../src/shared/commands/effective'
import { emptyShortcutFile } from '../src/shared/commands/shortcut-schema'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { gridLimits as g } from '../src/renderer/src/grid/constants'
import { multiStackHeaderHeight, multiSummaryBand, scrollbarSize, stackNeed, stackRoom } from '../src/renderer/src/grid/ResultsStack'
import { minGridHeight } from '../src/renderer/src/grid/stack'
import { tabsLeast, tabsNeed } from '../src/renderer/src/grid/ResultsTabs'
import OutputPane, { stripRoom } from '../src/renderer/src/results/OutputPane'
import { setKey } from '../src/renderer/src/results/ResultsService'
import { cancelledSentence } from '../src/renderer/src/results/status'
import { descriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'
import { stylesheetRules } from './fixtures/css-rules'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const least = g.messagesStripOpen, notice = minGridHeight(scrollbarSize())
const cleanups: (() => void)[] = []
vi.mock('../src/renderer/src/grid/ResultGrid', async () => {
  const { createElement } = await import('react')
  return { default: ({ entry }: { entry: { key: string } }) => createElement('div', { 'data-result-grid': '', 'data-result-entry': entry.key, tabIndex: 0 }) }
})
/** happy-dom has no layout: the output view's height, and an automatic strip's. */
let view = 0, automatic = 0
const observers = new Set<() => void>()
const relayout = () => act(() => { for (const notify of [...observers]) notify() })

beforeEach(() => {
  view = 600; automatic = 130
  const restore = (['clientHeight', 'offsetHeight'] as const).map(name => {
    const before = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get(this: HTMLElement) {
      if (name === 'clientHeight') return this.matches('.output-content, .rt-root') ? view : this.classList.contains('rs-stack') ? 400 : 0
      if (!this.classList.contains('messages-strip')) return 0
      return this.dataset.open === undefined ? g.messagesStripLine : Number.parseFloat(this.style.height) || automatic
    } })
    return () => { if (before) Object.defineProperty(HTMLElement.prototype, name, before); else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name] }
  })
  cleanups.push(...restore)
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly notify: () => void) {}
    observe() { observers.add(this.notify) }
    unobserve() {}
    disconnect() { observers.delete(this.notify) }
  })
})
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  observers.clear()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function fixture() {
  const f = workbenchFixture()
  cleanups.push(f.dispose)
  const query = (name: string) => f.documents.create(name, 'SELECT 1', 'master').id
  /** A run with an error and one set, closed since: the strip shows with no grid to draw. */
  const run = (id: string, queryId: string) => act(() => {
    f.results.begin(id, queryId)
    f.results.finish(id, queryId, { summary: summaryOf([descriptor(1)], { status: 'completedWithErrors', messages: [{ text: 'Msg 1', kind: 'error' }] }) })
    f.results.removeEntry(id, f.results.getSnapshot()[id].sets[0].key)
  })
  const mount = (id: string) => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    const unmount = f.output.mount(id, document)
    act(() => f.output.show(id, 'results'))
    act(() => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
      children: createElement(OutputPane, { tabId: id, name: id, cross: false, axis: 'below', activate: vi.fn() }) })))
    let closed = false
    const close = () => { if (closed) return; closed = true; act(() => { root.unmount(); unmount() }); host.remove() }
    cleanups.push(close)
    const strip = () => host.querySelector<HTMLElement>('[data-messages-strip]')!
    const sash = () => strip().querySelector<HTMLElement>('[role="separator"][aria-label="Resize messages"]')
    const values = () => ['aria-valuemin', 'aria-valuenow', 'aria-valuemax'].map(name => Number(sash()!.getAttribute(name)))
    const key = (name: string, shiftKey = false) => act(() => { sash()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true })) })
    const pointer = (type: string, clientY: number) => act(() => { sash()!.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, isPrimary: true, clientY, bubbles: true })) })
    const drag = (by: number, end = 'pointerup') => {
      sash()!.setPointerCapture = () => {}
      pointer('pointerdown', 500)
      pointer('pointermove', 500 - by)
      if (end) pointer(end, 500 - by)
    }
    return { host, strip, sash, values, key, drag, pointer, close, toggle: () => strip().querySelector<HTMLButtonElement>('.messages-strip-toggle')! }
  }
  return { ...f, query, run, mount }
}

describe('the room of an open Messages strip', () => {
  it('caps its automatic height at 40 % and what every grid leaves, and a chosen one at what the least usable grid leaves', () => {
    expect(stripRoom(600, 200, 200)).toEqual({ auto: 240, most: 400 })
    expect(stripRoom(600, 450, 200)).toEqual({ auto: 150, most: 400 })
    // Neither goes under a few lines, and a chosen height may always be what the strip takes by itself.
    expect(stripRoom(150, 200, 200)).toEqual({ auto: least, most: least })
    expect(stripRoom(600, 0, 500)).toEqual({ auto: 240, most: 240 })
    expect(stripRoom(0, 200, 200)).toBeUndefined()
  })
  it('leaves a stack of several results one of them, not all', () => {
    const floor = minGridHeight(scrollbarSize())
    const tab = { sets: [], settled: new Map() }
    const sets = [1, 2, 3].map(n => ({ key: 'k' + n, descriptor: descriptor(n) })) as unknown as Parameters<typeof stackRoom>[0]['sets']
    expect(stackRoom({ ...tab, sets }, new Set())).toEqual({ need: 3 * floor + 2 * g.splitter, least: floor + g.stripHeight })
    expect(stackNeed({ ...tab, sets }, new Set())).toBe(3 * floor + 2 * g.splitter)
    expect(stackRoom({ ...tab, sets: sets.slice(0, 1) }, new Set())).toEqual({ need: floor, least: floor + g.stripHeight })
    expect(stackRoom({ ...tab, sets }, new Set(sets.map(entry => entry.key))).least).toBe(g.captionHeight + g.stripHeight)
    expect(stackRoom(tab, new Set())).toEqual({ need: 0, least: 0 })
    // A lone result with few rows needs less to show them, but a stack that short would drop its caption.
    const one = { sets: sets.slice(0, 1), settled: new Map([[setKey(sets[0].descriptor), { rows: 1, strip: false }]]) }
    expect(stackRoom(one, new Set()).need).toBeLessThan(floor)
    expect(stackRoom(one, new Set()).least).toBe(floor + g.stripHeight)
    // A comparison has its toolbar, the line under its grid and its notices too, on its own or among others.
    const compared = [{ ...sets[0], descriptor: { ...sets[0].descriptor, kind: 'diff' as const } }, ...sets.slice(1)], bars = g.comparisonBarHeight + g.stripHeight
    expect(stackRoom({ ...tab, sets: compared.slice(0, 1) }, new Set())).toEqual({ need: floor + bars, least: floor + bars })
    expect(stackRoom({ ...tab, sets: compared }, new Set())).toEqual({ need: 3 * floor + bars + 2 * g.splitter, least: floor + bars })
    expect(stackRoom({ ...tab, sets: compared, comparisonNotices: new Map([['k1', 2]]) }, new Set()).least).toBe(floor + bars + 2 * g.comparisonNoticeHeight)
  })
  it('leaves an open multi-server Summary band its room too', () => {
    const floor = minGridHeight(scrollbarSize()) + g.stripHeight
    const tab = { sets: [{ key: 'k', descriptor: descriptor(1) }], settled: new Map(), multi: { mode: 'fireAndForget', targets: [{}, {}] } } as unknown as Parameters<typeof stackRoom>[0]
    expect(stackRoom(tab, new Set()).least).toBe(multiStackHeaderHeight + floor)
    const { least: open, need } = stackRoom(tab, new Set(), undefined, true)
    expect(open - Math.min(multiSummaryBand.most, open * multiSummaryBand.share)).toBeGreaterThanOrEqual(floor)
    // What opens the strip by itself does not change with the band.
    expect(need).toBe(stackRoom(tab, new Set()).need)
    const band = stylesheetRules().find(rule => rule.selector === '.rs-multi-summary-band[data-open]')!
    expect(band.declarations).toContainEqual({ property: 'max-height', value: `min(${multiSummaryBand.most}px, ${multiSummaryBand.share * 100}%)` })
  })
})

describe('the Messages strip', () => {
  const live = (f: ReturnType<typeof fixture>, id: string, queryId: string, kind: MessageEntry['kind'], sets = 1) => act(() => {
    f.results.begin(id, queryId)
    f.results.finish(id, queryId, { summary: summaryOf(Array.from({ length: sets }, (_, n) => descriptor(n + 1, { rowsRead: 0, rowsStored: 0, rowsAvailable: 0 })), { messages: [{ text: 'A message', kind }] }) })
  })
  it('shows only with something to read beyond row counts, or when opened in an earlier run', () => {
    const f = fixture(), id = f.query('a.sql')
    live(f, id, 'counts', 'info')
    const pane = f.mount(id)
    expect(pane.strip()).toBeNull()
    live(f, id, 'warning', 'server')
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('false')
    act(() => pane.toggle().click())
    for (const next of ['counts 2', 'counts 3']) {
      live(f, id, next, 'info')
      expect(pane.toggle().getAttribute('aria-expanded')).toBe('true')
    }
    // Closing is for one run: with nothing more to read its line goes too, and the next error opens it again.
    act(() => pane.toggle().click())
    expect(pane.strip()).toBeNull()
    live(f, id, 'counts 4', 'info')
    expect(pane.strip()).toBeNull()
    live(f, id, 'error', 'error')
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('true')
    // An opened strip that carries over still yields to the grids in a short pane.
    act(() => pane.toggle().click())
    act(() => pane.toggle().click())
    view = 150
    relayout()
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('true')
    live(f, id, 'warning 2', 'server')
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('false')
  })
  it('keeps the strip line closed in place while a rerun is running, even when row-count info arrives mid-run', () => {
    const f = fixture(), id = f.query('a.sql')
    live(f, id, 'q1', 'server')
    const pane = f.mount(id)
    expect(pane.strip()).not.toBeNull()
    // Expand the strip on the first run so tab.strip carries over as true into the rerun.
    act(() => pane.toggle().click())
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('true')
    // Start a rerun: the strip stays mounted and closed as "Messages · running" until a readable message or finish.
    act(() => { f.results.begin(id, 'q2') })
    expect(pane.strip()).not.toBeNull()
    expect(pane.toggle().textContent).toContain('running')
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('false')
    // Streaming a non-readable info message mid-run must NOT pop the strip open or flip the line prematurely.
    act(() => { f.results.addMessage(id, '(1 row affected)', 'info') })
    expect(pane.toggle().textContent).toContain('running')
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('false')
    // Close user preference and rerun without readable messages: when the rerun finishes, the line drops cleanly.
    act(() => { f.results.finish(id, 'q2', { summary: summaryOf([descriptor(2, { rowsRead: 0, rowsStored: 0, rowsAvailable: 0 })], { messages: [{ text: '(1 row affected)', kind: 'info' }] }) }) })
    expect(pane.toggle().getAttribute('aria-expanded')).toBe('true')
    act(() => pane.toggle().click())
    expect(pane.strip()).toBeNull()
    live(f, id, 'q3', 'server')
    act(() => { f.results.begin(id, 'q4') })
    expect(pane.toggle().textContent).toContain('running')
    act(() => { f.results.finish(id, 'q4', { summary: summaryOf([descriptor(3, { rowsRead: 0, rowsStored: 0, rowsAvailable: 0 })], { messages: [{ text: '(1 row affected)', kind: 'info' }] }) }) })
    expect(pane.strip()).toBeNull()
    pane.close()
  })
  it('keeps the focus on its line through a rerun, and gives it to the shown tab when the run leaves nothing to read', async () => {
    const f = fixture(), id = f.query('a.sql')
    live(f, id, 'q1', 'server')
    const pane = f.mount(id), toggle = pane.toggle()
    act(() => toggle.focus())
    // Unavailable while the query runs, but focusable: a disabled button would drop the focus, and the next F5 with it.
    act(() => { f.results.begin(id, 'q2') })
    expect([pane.toggle(), document.activeElement]).toEqual([toggle, toggle])
    expect([toggle.disabled, toggle.getAttribute('aria-disabled')]).toEqual([false, 'true'])
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const finish = (queryId: string, kind: MessageEntry['kind'], resultId: number) => act(() => { f.results.finish(id, queryId, { summary: summaryOf([descriptor(resultId, { rowsRead: 0, rowsStored: 0, rowsAvailable: 0 })], { messages: [{ text: 'A message', kind }] }) }) })
    finish('q2', 'server', 2)
    expect([pane.toggle(), document.activeElement]).toEqual([toggle, toggle])
    expect(toggle.hasAttribute('aria-disabled')).toBe(false)
    act(() => { f.results.begin(id, 'q3') })
    finish('q3', 'info', 3)
    expect(pane.strip()).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(pane.host.querySelector('[data-output-tab="results"]')))
  })
  it('offers the picker beside Results only while multiple results have no row of tabs', async () => {
    const f = fixture(), id = f.query('tabs.sql')
    f.output.setGridSetting(id, 'layout', 'tabs')
    view = 64
    live(f, id, 'one', 'info')
    const pane = f.mount(id)
    const jump = () => pane.host.querySelector<HTMLButtonElement>('button[aria-label^="Go to Result,"]')
    const tab = () => pane.host.querySelector<HTMLButtonElement>('[data-output-tab="results"]')!
    expect(jump()).toBeNull()
    live(f, id, 'two', 'info', 2)
    const button = jump()!
    expect(button.getAttribute('aria-label')).toBe('Go to Result, 2 results')
    expect(button.closest('[role="tablist"], [role="tab"]')).toBeNull()
    expect(button.textContent).toBe('2')
    expect(button.getAttribute('aria-haspopup')).toBe('dialog')
    expect(button.title).toContain(f.keybindings.lookup('output.goToResult')!.text)
    act(() => f.keybindings.setRules(effectiveRules('win32', { ...emptyShortcutFile, bindings: [
      { command: 'output.goToResult', key: 'mod+shift+o', remove: true }, { command: 'output.goToResult', key: 'mod+shift+f9' }
    ] }).rules))
    expect(button.title).toContain('Ctrl+Shift+F9')
    expect(button.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+F9')
    act(() => { tab().click() })
    expect(document.querySelector('[data-results-picker]')).toBeNull()
    act(() => { button.focus(); button.click() })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const press = (key: string) => act(() => { document.querySelector<HTMLInputElement>('[data-results-picker] input')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key })) })
    press('Escape')
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => { button.click() })
    press('ArrowDown')
    press('Enter')
    const second = f.results.getSnapshot()[id].sets[1].key
    expect(f.results.getSnapshot()[id].focused).toBe(second)
    expect(document.activeElement?.getAttribute('data-result-entry')).toBe(second)
    button.focus()
    view = g.resultTabsHeight + g.headerHeight + 2 * g.rowHeight + scrollbarSize() + g.selectionSummaryHeight + g.stackBorder
    relayout()
    expect(pane.host.querySelector('.rt-root')?.getAttribute('data-fold')).toBe('one')
    expect(jump()).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(tab()))
    view--
    relayout()
    expect(jump()?.textContent).toBe('2')
    act(() => f.output.show(id, 'messages'))
    view = 420
    relayout()
    expect(jump()).toBeNull()
    view = 64
    relayout()
    expect(jump()?.textContent).toBe('2')
    act(() => jump()!.click())
    expect(pane.host.querySelector('[data-output-tab="results"]')?.getAttribute('aria-selected')).toBe('true')
    press('Escape')
    act(() => f.output.setGridSetting(id, 'layout', 'stacked'))
    expect(jump()).toBeNull()
  })
  it('keeps the picker when an open Messages strip leaves zero grid height', () => {
    const f = fixture(), id = f.query('tabs.sql')
    f.output.setGridSetting(id, 'layout', 'tabs')
    live(f, id, 'two', 'server', 2)
    const pane = f.mount(id)
    const root = pane.host.querySelector<HTMLElement>('.rt-root')!
    Object.defineProperties(root, {
      clientWidth: { value: 580 },
      clientHeight: { get: () => pane.toggle().getAttribute('aria-expanded') === 'true' ? 0 : 320 }
    })
    act(() => pane.toggle().click())
    relayout()
    expect(root.dataset.fold).toBe('none')
    expect(pane.host.querySelector('.rt-folded-picker')?.textContent).toBe('2')
    act(() => pane.toggle().click())
    relayout()
    expect(root.dataset.fold).toBeUndefined()
    expect(pane.host.querySelector('.rt-folded-picker')).toBeNull()
  })
  it('leaves room for one whole grid in either layout, even over empty results', () => {
    for (const layout of ['stacked', 'tabs'] as const) {
      const f = fixture(), id = f.query('a.sql')
      f.output.setGridSetting(id, 'layout', layout)
      live(f, id, 'empty', 'error', 2)
      const tab = f.results.getSnapshot()[id]
      const pane = f.mount(id)
      expect(pane.values()[2], layout).toBe(600 - (layout === 'tabs' ? tabsLeast(tab) : stackRoom(tab, new Set()).least))
      pane.close()
    }
  })
  it('opens by itself wherever the rows a result has fit, though a taller strip would leave a whole grid', () => {
    for (const layout of ['stacked', 'tabs'] as const) {
      const f = fixture(), id = f.query('a.sql')
      f.output.setGridSetting(id, 'layout', layout)
      live(f, id, 'empty', 'error')
      const tab = f.results.getSnapshot()[id]
      const need = layout === 'tabs' ? tabsNeed(tab) : stackNeed(tab, new Set())
      expect(need).toBeLessThan(layout === 'tabs' ? tabsLeast(tab) : stackRoom(tab, new Set()).least)
      view = need + least
      const pane = f.mount(id)
      expect(pane.toggle().getAttribute('aria-expanded'), layout).toBe('true')
      view--
      relayout()
      expect(pane.toggle().getAttribute('aria-expanded'), layout).toBe('false')
      pane.close()
    }
  })
  it('follows the Summary band, which a new stack closes so that a grid keeps the focus across the layouts', async () => {
    const f = fixture(), id = f.query('a.sql'), key = 'a'
    const target = { targetKey: key, provider: 'sqlserver', label: 'Server A' } as const
    act(() => {
      f.output.setGridSetting(id, 'layout', 'stacked')
      f.results.begin(id, 'multi', undefined, { multi: { mode: 'fireAndForget', targets: [{ ...target, connectionId: 'c', database: 'db' }] } })
      f.results.finish(id, 'multi', { multiSummary: { status: 'completed', mode: 'fireAndForget', discardedResultSets: 0, messagesTruncated: false, elapsedMs: 5,
        targets: [{ ...target, status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 1, elapsedMs: 5, resultSetIds: [1] }], resultSets: [descriptor(1, { targetKey: key, statementSlot: 0 })],
        messages: [{ text: 'A message', kind: 'error' }], budget: summaryOf([]).budget, completedAt: summaryOf([]).completedAt } })
    })
    const pane = f.mount(id), band = () => pane.host.querySelector<HTMLButtonElement>('.rs-multi-summary-toggle')!
    const grid = () => pane.host.querySelector<HTMLElement>('[data-result-grid]')
    const floor = minGridHeight(scrollbarSize()) + g.stripHeight
    expect(pane.values()[2]).toBe(600 - floor - multiStackHeaderHeight)
    act(() => band().click())
    expect(pane.values()[2]).toBeLessThan(600 - floor - multiStackHeaderHeight)
    await act(() => vi.waitFor(() => expect(grid()).not.toBeNull()))
    act(() => grid()!.focus())
    for (const layout of ['tabs', 'stacked'] as const) {
      act(() => f.output.setGridSetting(id, 'layout', layout))
      await act(() => vi.waitFor(() => expect(grid()).not.toBeNull()))
      await vi.waitFor(() => expect(document.activeElement).toBe(grid()))
    }
    expect(band().getAttribute('aria-expanded')).toBe('false')
    expect(pane.values()[2]).toBe(600 - floor - multiStackHeaderHeight)
  })
})

describe('the Messages line during the next run', () => {
  it('is marked as starting until the run has gone on long enough to see, so that high contrast grays it no sooner', () => {
    const { query, run, mount, queries, results } = fixture()
    const ids = [query('quick.sql'), query('long.sql')], startedAt = [Date.now() + 60_000, Date.now() - 60_000]
    ids.forEach(id => run(id, 'first'))
    const snapshot = Object.fromEntries(ids.map((id, index) => [id, { running: { queryId: 'second', connectionId: 'c', startedAt: startedAt[index] } }]))
    vi.spyOn(queries, 'getSnapshot').mockReturnValue(snapshot as unknown as ReturnType<typeof queries.getSnapshot>)
    act(() => ids.forEach(id => results.begin(id, 'second')))
    const [quick, long] = ids.map(id => mount(id))
    expect([quick, long].map(pane => pane.toggle().getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    expect([quick, long].map(pane => pane.strip().hasAttribute('data-run-starting'))).toEqual([true, false])
  })
})

describe('the Messages strip divider', () => {
  it('shows only on an open strip, and leaves an automatic strip as it was', () => {
    const { query, run, mount, output } = fixture(), id = query('a.sql')
    run(id, 'first')
    const pane = mount(id)
    // Only the errors are red, not how many messages there are.
    expect([...pane.strip().querySelectorAll('.messages-strip-errors')].map(part => part.textContent)).toEqual(['1 error'])
    expect(pane.strip().querySelector('.messages-strip-facts')?.textContent).toBe(' · 1 · 1 error')
    expect(pane.strip().style.height).toBe('')
    expect([pane.strip().style.maxHeight, pane.strip().style.minHeight]).toEqual(['240px', least + 'px'])
    // The values describe the height drawn, and follow it when a server filter or a job makes it taller.
    expect(pane.sash()).toMatchObject({ tabIndex: 0 })
    expect(pane.sash()!.getAttribute('aria-orientation')).toBe('horizontal')
    expect(pane.values()).toEqual([least, 130, 600 - notice])
    automatic = 160
    relayout()
    expect(pane.values()[1]).toBe(160)
    expect(output.get(id).stripHeight).toBeUndefined()
    act(() => pane.toggle().click())
    expect(pane.sash()).toBeNull()
    expect(pane.strip().getAttribute('style')).toBeFalsy()
  })

  it('resizes by pointer past the automatic cap, within its bounds, and only when the drag ends well', () => {
    const { query, run, mount, output } = fixture(), id = query('a.sql')
    run(id, 'first')
    const pane = mount(id)
    pane.drag(170)
    expect(pane.strip().style.height).toBe('300px')
    expect(pane.strip().style.maxHeight).toBe('300px')
    expect(pane.values()[1]).toBe(300)
    expect(output.get(id).stripHeight).toBe(300)
    pane.drag(5000)
    expect(output.get(id).stripHeight).toBe(600 - notice)
    pane.drag(-5000)
    expect(output.get(id).stripHeight).toBe(least)
    pane.drag(60, '')
    expect(pane.strip().style.height).toBe(least + 60 + 'px')
    pane.pointer('pointercancel', 440)
    expect(pane.strip().style.height).toBe(least + 'px')
    expect(output.get(id).stripHeight).toBe(least)
    act(() => { pane.sash()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(output.get(id).stripHeight).toBeUndefined()
    expect([pane.strip().style.height, pane.strip().style.maxHeight]).toEqual(['', '240px'])
    expect(pane.values()[1]).toBe(130)
  })

  it('resizes from the keyboard', () => {
    const { query, run, mount, output } = fixture(), id = query('a.sql')
    run(id, 'first')
    const pane = mount(id)
    pane.key('ArrowUp')
    expect(output.get(id).stripHeight).toBe(146)
    pane.key('ArrowUp', true)
    expect(output.get(id).stripHeight).toBe(194)
    pane.key('ArrowDown')
    expect(pane.values()[1]).toBe(178)
    pane.key('End')
    expect(output.get(id).stripHeight).toBe(600 - notice)
    pane.key('Home')
    expect(output.get(id).stripHeight).toBeUndefined()
  })

  it('stays in a pane that shrinks and takes its chosen height back when the pane grows', () => {
    const { query, run, mount, output } = fixture(), id = query('a.sql')
    run(id, 'first')
    const pane = mount(id)
    pane.drag(170)
    view = notice + 150
    relayout()
    expect(pane.strip().style.height).toBe('150px')
    expect(pane.values()).toEqual([least, 150, 150])
    // Neither a click nor a key that cannot move it replaces the choice with what fits now.
    pane.drag(0)
    pane.key('End')
    expect(output.get(id).stripHeight).toBe(300)
    view = 60
    relayout()
    act(() => { if (!pane.sash()) pane.toggle().click() })
    expect(pane.strip().style.height).toBe(least + 'px')
    expect(pane.sash()!.getAttribute('aria-disabled')).toBe('true')
    view = 600
    relayout()
    expect(pane.strip().style.height).toBe('300px')
    expect(pane.sash()!.getAttribute('aria-disabled')).toBeNull()
  })

  it('keeps the height with its query through collapsing, other views, reruns and a new mount, and no longer than the query', async () => {
    const { query, run, mount, output, documents } = fixture(), a = query('a.sql'), b = query('b.sql')
    run(a, 'a1')
    run(b, 'b1')
    const first = mount(a), second = mount(b)
    first.drag(170)
    expect(second.strip().style.height).toBe('')
    expect(output.get(b).stripHeight).toBeUndefined()
    act(() => first.toggle().click())
    act(() => first.toggle().click())
    expect(first.strip().style.height).toBe('300px')
    act(() => output.show(a, 'messages'))
    act(() => output.show(a, 'results'))
    expect(first.strip().style.height).toBe('300px')
    run(a, 'a2')
    expect(first.strip().style.height).toBe('300px')
    first.close()
    expect(mount(a).strip().style.height).toBe('300px')
    await act(async () => { await documents.close(a) })
    expect(output.get(a).stripHeight).toBeUndefined()
  })

  it('hands the focus to its line when a pane too short closes a strip that opened itself', () => {
    const { query, run, mount } = fixture(), id = query('a.sql')
    run(id, 'first')
    const pane = mount(id)
    pane.sash()!.focus()
    expect(document.activeElement).toBe(pane.sash())
    view = 60
    relayout()
    expect(pane.sash()).toBeNull()
    expect(document.activeElement).toBe(pane.toggle())
  })

  it('points out no error for a cancel the user asked for, though Messages keeps its line', () => {
    const f = fixture(), id = f.query('a.sql')
    const cancelled = (queryId: string, messages: MessageEntry[]) => act(() => {
      f.results.begin(id, queryId)
      f.results.finish(id, queryId, { summary: summaryOf([descriptor(1)], { status: 'cancelled', messages: [...messages, { text: cancelledSentence, kind: 'error' }] }) })
    })
    cancelled('first', [{ text: '(5 rows affected)', kind: 'info' }])
    const pane = f.mount(id), tab = () => pane.host.querySelector('[data-output-tab="messages"]')!
    // Nothing to read beyond row counts: the grid keeps the strip's room.
    expect(pane.strip()).toBeNull()
    expect(tab().getAttribute('aria-label')).toBe('Messages, 2 messages')
    expect(tab().querySelector('.error-count')).toBeNull()
    expect(f.output.get(id).error).toBe(false)
    cancelled('second', [{ text: 'Msg 50000, Level 16, State 1, Line 1\nNo.', kind: 'error' }])
    expect(pane.toggle().getAttribute('aria-label')).toBe('Messages, 2 messages, 1 error')
    expect(tab().getAttribute('aria-label')).toBe('Messages, contains errors')
    expect(f.output.get(id).error).toBe(true)
  })
})
