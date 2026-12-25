// @vitest-environment happy-dom
// Discard results after execution's lasting signs: the Results view's notice for a run that kept none of its sets (with the
// step that turns the setting off, then the one that runs the query again), and the status bar item while the setting is on.
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { Emitter, EventBus } from '../src/renderer/src/core/events'
import { focusOutput } from '../src/renderer/src/contributions/output-focus'
import DiscardStatus from '../src/renderer/src/results/DiscardStatus'
import OutputPane, { DiscardNotice, discardNotice, hasResultsView, outputViewOf } from '../src/renderer/src/results/OutputPane'
import { ResultOperations } from '../src/renderer/src/results/operations'
import { ResultsService, type PanelRequest } from '../src/renderer/src/results/ResultsService'
import type { DocumentService } from '../src/renderer/src/services/documents'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import type { VariaApi } from '../src/shared/contracts'
import { TestEditor } from './fixtures/documents'
import { descriptor, fakeResultClient, summaryOf } from './fixtures/results'
import { connectionInfo, manualTimers, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const plan = { name: 'Plan', dataType: 'xml', wire: 'text', nullable: true, role: 'plan' } as const

function service() {
  const api = {
    copyResults: vi.fn<VariaApi['copyResults']>(), saveResults: vi.fn<VariaApi['saveResults']>(), cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(() => () => {})
  }
  const documents = { openText: vi.fn<DocumentService['openText']>() }
  const clock = manualTimers()
  const results = new ResultsService({ client: fakeResultClient(), api, events: new EventBus(), documents, frame: callback => callback(), timers: clock.timers, newId: () => 'job' })
  // The live region's sentence, once its short settle delay has passed.
  const heard = () => { clock.advance(1000); return results.getSnapshot().t1.announcement.replace('​', '') }
  return { results, tab: () => results.getSnapshot().t1, heard }
}

/** A settings service as the components read it: values main holds, and `choose`, which saves one as main would answer. */
function settingsStore(values: Partial<SettingsValues>) {
  const listeners = new Set<() => void>()
  let snapshot = { values: { ...defaultSettings, ...values }, revision: 1, loaded: true }
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => snapshot,
    choose: vi.fn(async (key: string, value: unknown) => { snapshot = { ...snapshot, values: { ...snapshot.values, [key]: value } }; for (const listener of listeners) listener() })
  }
}

function render(element: ReturnType<typeof createElement>, settings: ReturnType<typeof settingsStore>, services?: ReturnType<typeof workbenchFixture>) {
  const commands = { execute: vi.fn(async () => true) }, documents = { focusActive: vi.fn() }
  const workbench = { commands, documents, ...services, settings } as unknown as Workbench
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
  const button = (name: string) => [...container.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)
  const rerender = (next: ReturnType<typeof createElement>) => root.render(createElement(WorkbenchProvider, { workbench, children: next }))
  return { container, commands, documents, button, rerender, unmount: () => act(() => { root.unmount(); container.remove() }) }
}

function discardView({ on = true, running = false } = {}) {
  const f = workbenchFixture()
  f.api.push(readyBackend())
  f.connect(connectionInfo('one'))
  f.connect(connectionInfo('two'))
  const owner = f.documents.create('A.sql', 'SELECT 1\nSELECT 3', 'master', 'one')
  const other = f.documents.create('B.sql', 'SELECT 2', 'master', 'two')
  f.documents.activate(other.id)
  f.results.begin(owner.id, 'discarded', undefined, { discard: true })
  if (!running) void f.results.finish(owner.id, 'discarded', { summary: summaryOf([], { discardedResultSets: 2 }) })
  const settings = settingsStore({ 'queryResults.grid.discardResults': on })
  const notice = () => createElement(DiscardNotice, { tabId: owner.id, tab: f.results.getSnapshot()[owner.id] })
  const view = render(notice(), settings, f)
  onTestFinished(() => { view.unmount(); f.dispose() })
  return { f, owner, other, settings, notice, view }
}

describe('discard results after execution', () => {
  it('gives a discarding run a Results view that says its sets were not kept, from its start to its end', () => {
    const { results, tab, heard } = service()
    results.begin('t1', 'q1', undefined, { discard: true })
    expect(tab().discard).toBe(true)
    expect(hasResultsView(tab())).toBe(true)
    expect(discardNotice(tab(), true)).toMatchObject({ title: 'Results are not being kept', action: 'turnOff' })
    void results.finish('t1', 'q1', { summary: summaryOf([], { discardedResultSets: 3 }) })
    // The output moves to Results, which says what happened and offers to turn the setting off.
    expect(outputViewOf(tab())).toBe('results')
    // A screen reader hears why there are none: focus does not move to the notice.
    expect(heard()).toBe('Query executed successfully. 0 result sets, 0 rows. 3 result sets were read and not kept: Discard results after execution is on.')
    expect(discardNotice(tab(), true)).toEqual({ title: 'Results were not kept', action: 'turnOff',
      detail: '3 result sets were read and not kept. Discard results after execution is on, so queries in every tab keep no rows.' })
    // Once the setting is off, the step that follows is executing again.
    expect(discardNotice(tab(), false)).toMatchObject({ action: 'execute', detail: expect.stringContaining('Execute the query again to see its results.') })
  })

  it('keeps a discarding run that kept a plan on its plan, with the Results view and its notice still there', () => {
    const { results, tab } = service()
    results.begin('t1', 'q1', undefined, { discard: true })
    void results.finish('t1', 'q1', { summary: summaryOf([], { discardedResultSets: 1, planSets: [descriptor(7, { index: 0, columns: [plan] })] }) })
    expect(outputViewOf(tab())).toBe('plan')
    expect(hasResultsView(tab())).toBe(true)
    expect(discardNotice(tab(), true)?.title).toBe('Results were not kept')
  })

  it('shows nothing of it for a run made with the setting off, even one whose sets past a limit were not kept', () => {
    const { results, tab, heard } = service()
    results.begin('t1', 'q1')
    void results.finish('t1', 'q1', { summary: summaryOf([], { discardedResultSets: 4 }) })
    expect(tab().discard).toBeUndefined()
    expect(hasResultsView(tab())).toBe(false)
    expect(outputViewOf(tab())).toBe('messages')
    expect(discardNotice(tab(), true)).toBeUndefined()
    expect(heard()).not.toContain('not kept')
    // A discarding run that returned no sets at all has nothing to explain once it ends.
    results.begin('t1', 'q2', undefined, { discard: true })
    void results.finish('t1', 'q2', { summary: summaryOf([]) })
    expect(hasResultsView(tab())).toBe(false)
    expect(discardNotice(tab(), true)).toBeUndefined()
    expect(outputViewOf(tab())).toBe('messages')
    // The next run that keeps rows draws its grids, and the notice is gone.
    results.begin('t1', 'q3')
    void results.finish('t1', 'q3', { summary: summaryOf([descriptor(1)]) })
    expect(tab().sets).toHaveLength(1)
    expect(discardNotice(tab(), false)).toBeUndefined()
  })

  it('keeps focus when turning discard off and runs only the named query without a preceding focus event', async () => {
    const { f, view, owner, other, settings } = discardView()
    expect(view.container.textContent).toContain('Results were not kept')
    const editor = new TestEditor()
    f.documents.showIn(editor.asEditor(), owner.id)
    editor.selection = { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 9,
      selectionStartLineNumber: 2, selectionStartColumn: 1, positionLineNumber: 2, positionColumn: 9 }
    const turnOff = view.button('Turn off Discard results')!
    turnOff.focus()
    await act(async () => { turnOff.click() })
    expect(settings.choose).toHaveBeenCalledWith('queryResults.grid.discardResults', false)
    const again = view.button('Execute again')!
    expect(document.activeElement).toBe(again)
    expect(view.container.textContent).toContain('is now off')
    again.blur()
    const execute = vi.spyOn(f.commands, 'execute')
    await act(async () => { again.click() })
    expect(execute).toHaveBeenCalledWith('query.execute', expect.objectContaining({ tabId: owner.id,
      state: expect.objectContaining({ activeDocumentConnected: true, activeDocumentIsQuery: true, queryRunning: false }) }), 'toolbar')
    expect(f.api.execute.mock.calls.map(([options]) => [options.sessionId, options.connectionId, options.sql])).toEqual([[owner.id, 'one', 'SELECT 3']])
    expect(f.documents.active?.id).toBe(other.id)
  })

  it.each(['running', 'disconnected', 'closed', 'replaced', 'multi', 'other running'] as const)('respects the target at dispatch (%s)', async state => {
    const { f, view, owner, other } = discardView({ on: false })
    const reconnect = vi.fn()
    f.events.subscribe(event => { if (event.type === 'query.connectRequested') reconnect(event.tabId) })
    let pending: ReturnType<typeof f.startQuery> | undefined
    await act(async () => {
      if (state === 'running' || state === 'other running') {
        if (state === 'running') f.documents.activate(owner.id)
        pending = f.startQuery()
        f.documents.activate(other.id)
      }
      if (state === 'closed') await f.documents.close(owner.id)
      if (state === 'disconnected') f.documents.update(owner.id, { connectionId: undefined })
      if (state === 'replaced') f.results.begin(owner.id, 'replacement')
      if (state === 'multi') f.documents.toMultiServer(owner.id, [{ provider: 'sqlserver', database: 'master', enabled: true }])
    })
    const again = view.button('Execute again')!
    if (state === 'running' || state === 'closed' || state === 'multi') expect(again.disabled).toBe(true)
    f.api.execute.mockClear()
    await act(async () => { again.click() })
    expect(f.api.execute.mock.calls.map(([options]) => options.sessionId)).toEqual(state === 'other running' ? [owner.id] : [])
    expect(f.documents.active?.id).toBe(other.id)
    // A disconnected single-server query follows the same Connect-first path as its Query Bar.
    expect(reconnect.mock.calls).toEqual(state === 'disconnected' ? [[owner.id]] : [])
    await act(async () => { await pending?.finish() })
  })

  it('keeps the keyboard in the notice when the setting is turned off while the run still runs', async () => {
    const { f, view, owner, settings, notice } = discardView({ running: true })
    view.button('Turn off Discard results')!.focus()
    await act(async () => { await settings.choose('queryResults.grid.discardResults', false) })
    expect(view.button('Execute again')).toBeUndefined()
    expect(view.container.textContent).toContain('is now off')
    await act(async () => {
      await f.results.finish(owner.id, 'discarded', { summary: summaryOf([], { discardedResultSets: 1 }) })
      view.rerender(notice())
    })
    expect(document.activeElement).toBe(view.button('Execute again'))
  })

  it.each([false, true])('waits for Execute again to be enabled without stealing focus (moved away: %s)', async moved => {
    const { f, view, owner, settings, notice } = discardView({ running: true })
    view.button('Turn off Discard results')!.focus()
    await act(async () => { await settings.choose('queryResults.grid.discardResults', false) })
    // Results can publish completion before the command is eligible.
    let release!: () => void, task!: Promise<void>
    await act(async () => {
      task = f.documents.runTask(() => new Promise<void>(resolve => { release = resolve }))
      await f.results.finish(owner.id, 'discarded', { summary: summaryOf([], { discardedResultSets: 1 }) })
      view.rerender(notice())
    })
    const again = view.button('Execute again')!
    expect(again.disabled).toBe(true)
    expect(document.activeElement).not.toBe(again)
    const other = document.body.appendChild(document.createElement('input'))
    onTestFinished(() => { other.remove() })
    if (moved) other.focus()
    await act(async () => { release(); await task })
    expect(again.disabled).toBe(false)
    expect(document.activeElement).toBe(moved ? other : again)
  })

  it('shows the status bar item only while the setting is on, and opens Options on the setting', async () => {
    const settings = settingsStore({ 'queryResults.grid.discardResults': true })
    const view = render(createElement(DiscardStatus), settings)
    const item = view.button('Results discarded')!
    expect(item.getAttribute('aria-description')).toBe('Discard results after execution is on. Opens it in Options.')
    await act(async () => { item.click() })
    expect(view.commands.execute).toHaveBeenCalledWith('preferences.options', { setting: 'queryResults.grid.discardResults' }, 'toolbar')
    await act(async () => { await settings.choose('queryResults.grid.discardResults', false) })
    expect(view.container.textContent).toBe('')
    view.unmount()
  })
  it('says results that were closed were closed, not that they were not kept', () => {
    const { results, tab } = service()
    // The backend keeps a plan-shaped set even while discarding: closing it from its caption empties the run.
    results.begin('t1', 'q1', undefined, { discard: true })
    void results.finish('t1', 'q1', { summary: summaryOf([descriptor(1)], { discardedResultSets: 1 }) })
    expect(results.removeEntry('t1', tab().sets[0].key)).toBe(true)
    expect(tab().emptied).toBe(true)
    expect(hasResultsView(tab())).toBe(true)
    expect(discardNotice(tab(), true)).toBeUndefined()
  })

  it('gives the keyboard to the editor when the status bar item it was on goes, and leaves focus elsewhere alone', async () => {
    const settings = settingsStore({ 'queryResults.grid.discardResults': true })
    const view = render(createElement(DiscardStatus), settings)
    view.button('Results discarded')!.focus()
    await act(async () => { await settings.choose('queryResults.grid.discardResults', false) })
    expect(view.documents.focusActive).toHaveBeenCalledTimes(1)
    await act(async () => { await settings.choose('queryResults.grid.discardResults', true) })
    const elsewhere = document.createElement('input')
    document.body.append(elsewhere)
    elsewhere.focus()
    await act(async () => { await settings.choose('queryResults.grid.discardResults', false) })
    expect(view.documents.focusActive).toHaveBeenCalledTimes(1)
    elsewhere.remove()
    view.unmount()
  })

  it("keeps Output progress open, set aside, while its query waits at its BigQuery cost prompt: the prompt taking focus or pressed", () => {
    const store = <T>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
    const output = Object.assign(store(0), { get: () => state, register: () => () => {} })
    const state = { shown: true, available: [], visible: true, position: 'below' }
    const workbench = {
      settings: settingsStore({}), panes: {}, queries: Object.assign(store({}), { statistics: store({}) }), output, connections: store([]), resultVisibility: { outputChanged: vi.fn() },
      results: Object.assign(store({}), { operations: store({ t1: { notice: 'Sorting by Amount…', items: [] } }), panelRequests: new Emitter<PanelRequest>() }),
      queryPlans: store({}), retainedPlans: store({ entries: [] }), pivot: store({ tabs: {} }),
      compare: Object.assign(store({ pickers: {}, actionable: {} }), { actionableReason: () => undefined }),
      menus: { openContext: vi.fn(), menuFor: store(null) }, menuTargets: { register: () => {} },
      commands: { execute: vi.fn(async () => true), canExecute: () => true, subscribe: () => () => {} },
      documents: Object.assign(store({ documents: [] }), { focusActive: vi.fn() })
    } as unknown as Workbench
    // .query-split-host > .query-split > output, + the prompt's layer, as QuerySplit draws them.
    const host = document.body.appendChild(document.createElement('div'))
    host.className = 'query-split-host'
    const split = host.appendChild(document.createElement('div'))
    split.className = 'query-split'
    const layer = host.appendChild(document.createElement('div'))
    layer.className = 'document-prompt-layer'
    const cancel = layer.appendChild(document.createElement('button'))
    const root = createRoot(split)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: 't1', name: 'Query', axis: 'below', cross: false, activate: () => {} }) })) })
    try {
      const progress = () => split.querySelector('[role="group"][aria-label="Output progress"]')
      act(() => { split.querySelector<HTMLButtonElement>('button[aria-label="Output progress"]')!.click() })
      expect(progress()).not.toBeNull()
      // The query waits: its prompt takes the focus, and is pressed.
      split.inert = true
      act(() => { cancel.focus() })
      act(() => { cancel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
      expect(progress()).not.toBeNull()
      // Answered: a press outside closes it, as before.
      split.inert = false
      act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
      expect(progress()).toBeNull()
    } finally { act(() => root.unmount()); host.remove() }
  })

  it('pulses Output progress, whose popover is closed, each time a held control is clicked, and points Hide output where the pane goes', () => {
    const store = <T>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
    const operations = new ResultOperations({ timers: manualTimers().timers })
    // Two results sorting: Sort text by waits for both, and one click on it is one pulse.
    const [first, second] = ['Result 1', 'Result 2'].map((target, at) => operations.begin('t1', { kind: 'sort', target, entry: `e${at}`, cancel: () => {} }))
    const state = { shown: true, available: [], visible: true, position: 'below' }
    const workbench = {
      settings: settingsStore({}), panes: {}, queries: Object.assign(store({}), { statistics: store({}) }), output: Object.assign(store(0), { get: () => state, register: () => () => {} }), connections: store([]), resultVisibility: { outputChanged: vi.fn() },
      results: Object.assign(store({}), { operations, panelRequests: new Emitter<PanelRequest>() }),
      queryPlans: store({}), retainedPlans: store({ entries: [] }), pivot: store({ tabs: {} }),
      compare: Object.assign(store({ pickers: {}, actionable: {} }), { actionableReason: () => undefined }),
      menus: { openContext: vi.fn(), menuFor: store(null) }, menuTargets: { register: () => {} },
      commands: { execute: vi.fn(async () => true), canExecute: () => true, subscribe: () => () => {} },
      documents: Object.assign(store({ documents: [] }), { focusActive: vi.fn() })
    } as unknown as Workbench
    const host = document.body.appendChild(document.createElement('div'))
    let root = createRoot(host)
    onTestFinished(() => { act(() => root.unmount()); host.remove(); operations.dispose() })
    const draw = (axis: 'below' | 'right') => act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: 't1', name: 'Query', axis, cross: false, activate: () => {} }) })) })
    const click = () => act(() => { operations.refused('t1') })
    const pulse = () => host.querySelector<HTMLElement>('button[aria-label="Output progress"]')?.dataset.pulse
    draw('below')
    expect(pulse()).toBeUndefined()
    const pulses = [1, 2, 3].map(() => { click(); return pulse() })
    expect(pulses).toEqual(['a', 'b', 'a'])
    // One of them ending is no click.
    act(() => { first.end('dropped') })
    expect(pulse()).toBe('a')
    // Nor is coming back to the query tab, which draws its output again; the next click there pulses.
    act(() => { root.unmount() })
    root = createRoot(host)
    draw('below')
    expect(pulse()).toBeUndefined()
    click()
    expect(pulse()).toBe('b')
    // Played, it goes, so moving the pane's elements to another group does not play it again.
    act(() => { host.querySelector('button[aria-label="Output progress"]')!.dispatchEvent(new Event('animationend', { bubbles: true })) })
    expect(pulse()).toBeUndefined()
    click()
    expect(pulse()).toBe('a')
    act(() => { host.querySelector('button[aria-label="Output progress"]')!.dispatchEvent(new Event('animationend', { bubbles: true })) })
    // Once every operation has ended the clicks are counted anew: the first one refused by the next sort pulses too.
    act(() => { second.end('dropped') })
    expect(host.querySelector('button[aria-label="Output progress"]')).toBeNull()
    act(() => { operations.begin('t1', { kind: 'sort', target: 'Result 1', entry: 'e0', cancel: () => {} }) })
    click()
    expect(pulse()).toBe('a')
    const hide = () => host.querySelector('[data-output-hide] .codicon')!.className
    expect(hide()).toContain('codicon-chevron-down')
    draw('right')
    expect(hide()).toContain('codicon-chevron-right')
  })

  it("keeps the Execution plan tab's place while a query that had a plan runs again, and asks the same room for every usual outcome", async () => {
    const f = workbenchFixture(), tab = f.documents.create('query.sql', 'SELECT 1', 'master')
    const workbench = { ...f, retainedPlans: { subscribe: () => () => {}, getSnapshot: () => noPlans } } as unknown as Workbench
    const noPlans = { entries: [] }
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), release = f.output.mount(tab.id, document)
    onTestFinished(() => { act(() => root.unmount()); host.remove(); release(); f.dispose() })
    const planSets = [descriptor(7, { index: 0, columns: [plan], kind: 'executionPlan' })]
    f.results.begin(tab.id, 'q1')
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([descriptor(1)], { planSets }) })
    f.output.show(tab.id, 'results')
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: tab.id, name: tab.name, axis: 'below', cross: false, activate: () => {} }) })) })
    const planTab = () => !!host.querySelector('[data-output-tab="plan"]'), place = () => host.querySelector('.output-tab-room')
    const room = () => { const { room, roomRows } = host.querySelector<HTMLElement>('.output-status')!.dataset; return [room, roomRows] }
    expect([planTab(), place()]).toEqual([true, null])
    const usual = room()
    // A narrow pane drops the end time first; the tooltip keeps it.
    expect(host.querySelector<HTMLElement>('.output-status')!.title).toMatch(/^Query executed successfully\. · .* rows? · [\d.]+ s · ended at \d\d:\d\d:\d\d$/)
    expect(usual).toEqual(['Completed with errors', ' · 999,999 rows'])
    act(() => { f.results.begin(tab.id, 'q2') })
    expect(planTab()).toBe(false)
    // As wide as the tab it stands for: its name and its count.
    expect([place()?.textContent, place()?.querySelector('.badge') === null, place()?.getAttribute('aria-hidden')]).toEqual(['Execution plan', false, 'true'])
    expect(room()).toEqual(usual)
    // Until its first set the pane says so, held back so that a quick run never flashes it (states-kit.test.ts has the delay).
    const empty = () => host.querySelector('.output-empty')
    expect([empty()?.classList.contains('output-waiting'), empty()?.textContent]).toEqual([true, expect.stringContaining('Result sets appear here')])
    await act(async () => { await f.results.finish(tab.id, 'q2', { summary: summaryOf([descriptor(2, { rowsRead: 12_345_678, rowsStored: 1, rowsAvailable: 1 })], { status: 'completedWithErrors' }) }) })
    expect([planTab(), place()]).toEqual([false, null])
    // More than the usual room holds: the run asks for its own.
    expect(room()).toEqual(['Completed with errors', ' · 12,345,678 rows'])
    expect(empty()).toBeNull()
    // Closed results are no wait: their text shows at once.
    act(() => { f.results.closeResults(tab.id) })
    expect(empty()?.classList.contains('output-waiting')).toBe(false)
  })

  it('moves the focus from the held Results tab or tools to Messages when a query that runs again ends without a result set', async () => {
    const f = workbenchFixture(), tab = f.documents.create('query.sql', 'SELECT 1', 'master')
    const none = { entries: [] }
    const workbench = { ...f, retainedPlans: { subscribe: () => () => {}, getSnapshot: () => none } } as unknown as Workbench
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), release = f.output.mount(tab.id, document)
    // happy-dom lays nothing out: every element counts as drawn.
    const sizes = (['offsetWidth', 'offsetHeight'] as const).map(name => vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(10))
    const outside = document.body.appendChild(document.createElement('button'))
    onTestFinished(() => { act(() => root.unmount()); host.remove(); outside.remove(); release(); f.dispose(); for (const size of sizes) size.mockRestore() })
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: tab.id, name: tab.name, axis: 'below', cross: false, activate: () => {} }) })) })
    const focusAfter = async (held: string | HTMLElement, id: string) => {
      act(() => { f.results.begin(tab.id, id) })
      await act(async () => { await f.results.finish(tab.id, id, { summary: summaryOf([descriptor(1)]) }) })
      act(() => { f.output.show(tab.id, 'results'); f.results.begin(tab.id, id + '-again') })
      const element = typeof held === 'string' ? host.querySelector<HTMLElement>(held)! : held
      element.focus()
      expect(document.activeElement).toBe(element)
      await act(async () => { await f.results.finish(tab.id, id + '-again', { summary: summaryOf([]) }) })
      expect(host.querySelector('.results-toolbar')).toBeNull()
      return document.activeElement
    }
    for (const [index, held] of ['.results-toolbar input', '.results-more', '[data-output-tab="results"]'].entries()) {
      expect((await focusAfter(held, `q${index}`))?.getAttribute('data-output-tab'), held).toBe('messages')
    }
    // Someone who works elsewhere stays there.
    expect(await focusAfter(outside, 'elsewhere')).toBe(outside)
    // A tool that the wait disables, or whose menu it closes, hands the focus on while the run still waits.
    const more = () => host.querySelector<HTMLElement>('.results-more')
    const waitAfter = async (id: string, take: () => void) => {
      act(() => { f.results.begin(tab.id, id) })
      await act(async () => { await f.results.finish(tab.id, id, { summary: summaryOf([descriptor(1)]) }) })
      act(() => { f.output.show(tab.id, 'results') })
      await act(async () => take())
      const held = document.activeElement
      expect(held?.closest('.results-toolbar, .results-choice-menu'), id).toBeTruthy()
      await act(async () => { f.results.begin(tab.id, id + '-again') })
      return held as HTMLElement
    }
    const end = (id: string) => act(async () => { await f.results.finish(tab.id, id + '-again', { summary: summaryOf([]) }) })
    const tool = (name: string) => host.querySelector<HTMLElement>(`.results-toolbar button[aria-label^="${name}"]`)!
    for (const name of ['White space', 'Cell Preview Panel', 'Row Size', 'Column Profile']) {
      expect((await waitAfter(name, () => tool(name).focus())).matches(':disabled'), name).toBe(true)
      expect(document.activeElement, name).toBe(more())
      await end(name)
      expect(document.activeElement?.getAttribute('data-output-tab'), name).toBe('messages')
    }
    expect((await waitAfter('menu', () => tool('White space').click())).getAttribute('role')).toBe('menuitemradio')
    expect(document.activeElement).toBe(more())
    await end('menu')
    // With another application in front the focus waits, and goes where it belongs by the time the user is back.
    const front = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const away = await waitAfter('away', () => tool('Row Size').focus())
    expect(document.activeElement).not.toBe(more())
    away.blur()
    await end('away')
    front.mockRestore()
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(document.activeElement?.getAttribute('data-output-tab')).toBe('messages')
    // A command that goes from the tools to the messages keeps its own place for the focus.
    act(() => { f.results.begin(tab.id, 'kept') })
    await act(async () => { await f.results.finish(tab.id, 'kept', { summary: summaryOf([descriptor(1)]) }) })
    host.querySelector<HTMLElement>('.results-more')!.focus()
    await act(async () => {
      f.output.show(tab.id, 'messages')
      focusOutput(workbench, tab.id)
      await vi.waitFor(() => expect(document.activeElement?.closest('[data-pane-focus="messages"]')).toBeTruthy())
    })
  })

  it('omits the .output-views tablist box before a query has any output views', () => {
    const store = <T>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
    const settings = settingsStore({})
    const panes = {}
    const output = Object.assign(store(0), { get: () => state, register: () => () => {} })
    const state = { shown: true, available: [], visible: true, position: 'below' }
    const queries = Object.assign(store({}), { statistics: store({}) })
    const workbench = {
      settings, panes, queries, output, connections: store([]), resultVisibility: { outputChanged: vi.fn() },
      results: Object.assign(store({}), { operations: store({}), panelRequests: new Emitter<PanelRequest>() }),
      queryPlans: store({}),
      retainedPlans: store({ entries: [] }),
      pivot: store({ tabs: {} }),
      compare: Object.assign(store({ pickers: {}, actionable: {} }), { actionableReason: () => undefined }),
      menus: { openContext: vi.fn(), menuFor: store(null) },
      menuTargets: { register: () => {} },
      commands: { execute: vi.fn(async () => true), canExecute: () => true, subscribe: () => () => {} },
      documents: Object.assign(store({ documents: [] }), { focusActive: vi.fn() })
    } as unknown as Workbench
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: 't1', name: 'Query', axis: 'below', cross: false, activate: () => {} }) })) })
    expect(container.querySelector('.output-views')).toBeNull()
    act(() => { root.unmount(); container.remove() })
  })
})
