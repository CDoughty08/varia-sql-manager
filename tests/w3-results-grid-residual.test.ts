// @vitest-environment happy-dom
// Regression checks for PR W3-Residual (stacked on PR #868):
// H24 (ComparisonToolbar fold cache, single-element ResizeObserver, no aria-pressed/live-region reflows),
// M19 (GridShell imperative aria-busy coordination without clobbering GridView's streaming aria-busy),
// M30 (ResultGrid, GridShell & ResultsTabs narrow useServiceSelector slices for resultsSearch and settings).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import type { VariaApi } from '../src/shared/contracts'
import { EventBus } from '../src/renderer/src/core/events'
import { gesturesFor } from '../src/renderer/src/core/gestures'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ComparisonToolbar from '../src/renderer/src/results/ComparisonToolbar'
import { CompareService, compareSources } from '../src/renderer/src/results/CompareService'
import { DerivedJobs } from '../src/renderer/src/results/derived-jobs'
import { HighlightsService } from '../src/renderer/src/results/HighlightsService'
import { PivotService } from '../src/renderer/src/results/PivotService'
import { ResultsService, setKey } from '../src/renderer/src/results/ResultsService'
import { ResultsSearchService } from '../src/renderer/src/results/search'
import GridShell, { type GridShellBusy } from '../src/renderer/src/grid/GridShell'
import ResultGrid from '../src/renderer/src/grid/ResultGrid'
import { GridView } from '../src/renderer/src/grid/GridView'
import ResultsTabs, { selectedEntry } from '../src/renderer/src/grid/ResultsTabs'
import { descriptor, fakeResultClient, summaryOf } from './fixtures/results'
import { manualTimers, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class Box<T> extends SnapshotStore<T> {
  set(value: T): void { this.publish(value) }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function resultsFixture() {
  const client = fakeResultClient(), events = new EventBus(), timers = manualTimers()
  const api = {
    copyResults: vi.fn<VariaApi['copyResults']>(),
    saveResults: vi.fn<VariaApi['saveResults']>(),
    cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(() => () => {})
  }
  const results = new ResultsService({ client, api, events, frame: cb => cb(), timers: timers.timers, newId: () => crypto.randomUUID() })
  const highlights = new HighlightsService(results)
  const compare = new CompareService(results, { jobs: new DerivedJobs({ timers: timers.timers }) })
  const pivot = new PivotService(results, { jobs: new DerivedJobs({ timers: timers.timers }) })
  const resultsSearch = new ResultsSearchService({ results, timers: timers.timers })
  const settings = new Box<any>({
    values: {
      'queryResults.grid.showColumnTypes': false,
      'queryResults.grid.rowSize': false,
      'queryResults.grid.whitespace': 'off',
      'queryResults.grid.columnProfile': false,
      'queryResults.grid.filterPopupWidth': 440,
      'queryResults.grid.filterPopupHeight': 0,
      'textEditor.fontSize': 13
    }
  })
  const documents = { subscribe: () => () => {}, get: () => ({ id: 't1', provider: 'sqlserver' }), getSnapshot: () => ({ documents: [], activeId: 't1', busy: false }) }
  const queries = new Box<any>({})
  const panes = new Box<any>({})
  const workbench = {
    resultClient: client, platform: 'win32', results, highlights, compare, pivot, resultsSearch, settings, documents, queries, panes,
    output: { subscribe: () => () => {}, getSnapshot: () => 0, get: () => ({}) },
    gestures: gesturesFor('win32'),
    commands: { execute: vi.fn() },
    keybindings: { subscribe: () => () => {}, getRevision: () => 0, lookup: () => undefined },
    resultVisibility: { track: () => ({ dispose: () => {} }) },
    resultMemory: new Box<any>({}),
    sampleDialog: { open: vi.fn() }
  } as unknown as Workbench
  return { client, results, compare, resultsSearch, settings, workbench }
}

describe('H24: ComparisonToolbar fold cache, single-element ResizeObserver & no aria-pressed reflows', () => {
  it('observes only the bar element, caches fold bounds across widening/narrowing, ignores aria-pressed/live-region, and re-fits on content change', async () => {
    const observed: Element[] = []
    const roCallbacks: (() => void)[] = []
    const origRO = window.ResizeObserver
    class FakeRO {
      constructor(cb: () => void) { roCallbacks.push(cb) }
      observe(target: Element) { observed.push(target) }
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeRO
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeRO
    cleanups.push(() => {
      ;(window as unknown as { ResizeObserver: unknown }).ResizeObserver = origRO
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origRO
    })
    const fonts = new EventTarget()
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    cleanups.push(() => { Reflect.deleteProperty(document, 'fonts') })

    const f = resultsFixture()
    f.results.begin('t1', 'q1')
    const values = [0, 1].map(i => descriptor(i + 1, { index: i }))
    for (const v of values) f.client.emit('q1', { type: 'resultSet.opened', descriptor: v })
    void f.results.finish('t1', 'q1', { summary: summaryOf(values) })
    const keys = f.results.getSnapshot().t1.sets.map(s => s.key)
    await act(async () => { await f.compare.comparePair('t1', keys[0], keys[1], { exact: false }) })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const slot = f.results.getSnapshot().t1.comparisons[0]
    const info = f.compare.getSnapshot().info.get(setKey(slot.entry.descriptor))!
    const sources = compareSources(f.results.getSnapshot().t1, slot.sources)

    let toolbarRenders = 0
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(Profiler, {
          id: 'cmp-bar',
          onRender: () => { toolbarRenders++ },
          children: createElement(ComparisonToolbar, { tabId: 't1', entry: slot.entry, info, sources, goTo: () => {} })
        })
      }))
    })

    const bar = host.querySelector<HTMLElement>('.rg-compare-bar')!
    // Observes only the toolbar element itself, never its foldable children (no RO feedback loop).
    expect(observed).toEqual([bar])

    // Unrelated setting changes do not re-render ComparisonToolbar.
    const rendersBeforeSettings = toolbarRenders
    act(() => {
      f.settings.set({ values: { ...f.settings.getSnapshot().values, 'textEditor.fontSize': 16 } })
    })
    expect(toolbarRenders).toBe(rendersBeforeSettings)

    let currentWidth = 1000
    let scrollWidthReads = 0
    let foldWrites = 0
    let foldWidths = [920, 820, 740, 660, 580, 500, 400, 340, 260]
    Object.defineProperty(bar, 'clientWidth', { configurable: true, get: () => currentWidth })
    Object.defineProperty(bar, 'scrollWidth', {
      configurable: true,
      get: () => {
        scrollWidthReads++
        const count = (bar.dataset.fold ?? '').split(' ').filter(Boolean).length
        return foldWidths[Math.min(count, foldWidths.length - 1)]
      }
    })
    const origSetAttr = bar.setAttribute.bind(bar)
    bar.setAttribute = (name: string, value: string) => {
      if (name === 'data-fold') foldWrites++
      return origSetAttr(name, value)
    }

    // Pass 1 narrowing calibrates per-level bounds once; widening back up requires 0 scrollWidth reads.
    const narrow = [950, 880, 800, 720, 640, 560, 480, 380]
    for (const w of narrow) {
      currentWidth = w
      for (const cb of roCallbacks) cb()
    }
    expect(bar.dataset.fold).toBe('chips exact layout rows match sides profile')

    // Focus a visible button, then narrow to fold it away -> focus moves to the active Tab stop.
    const saveBtn = bar.querySelector<HTMLButtonElement>('[data-control="save"]')!
    saveBtn.focus()
    expect(document.activeElement).toBe(saveBtn)
    currentWidth = 300
    for (const cb of roCallbacks) cb()
    expect(bar.dataset.fold).toBe('chips exact layout rows match sides profile save')
    expect(document.activeElement).not.toBe(saveBtn)
    expect(bar.contains(document.activeElement)).toBe(true)

    // Now widen all the way back to 1000 and oscillate again: 0 scrollWidth reads!
    scrollWidthReads = 0
    foldWrites = 0
    for (const w of [380, 480, 560, 640, 720, 800, 880, 950, 1000, 720, 500, 1000]) {
      currentWidth = w
      for (const cb of roCallbacks) cb()
    }
    expect(scrollWidthReads).toBe(0)
    expect(bar.dataset.fold).toBe('')
    expect(foldWrites).toBeGreaterThan(0)

    // Announcements belong to the query's output host. Neither its sibling live region nor
    // aria-pressed changes inside the bar should invalidate the fold cache.
    scrollWidthReads = 0
    foldWrites = 0
    const exactBtn = bar.querySelector<HTMLButtonElement>('[data-control="exact"]')!
    expect(bar.querySelector('[role="status"]')).toBeNull()
    const liveRegion = bar.parentElement!.appendChild(document.createElement('div'))
    liveRegion.setAttribute('role', 'status')
    for (let i = 0; i < 10; i++) {
      exactBtn.setAttribute('aria-pressed', i % 2 === 0 ? 'true' : 'false')
      liveRegion.textContent = `Announcement ${i}`
      await Promise.resolve()
    }
    expect(scrollWidthReads).toBe(0)
    expect(foldWrites).toBe(0)

    // Real content mutation (e.g. position label growing) invalidates cached bounds and re-fits cleanly.
    foldWidths = [1100, 960, 840, 740, 640, 540, 440, 360, 280]
    const pos = bar.querySelector<HTMLElement>('.rg-compare-position')!
    pos.textContent = 'Change 12,345 of 99,999'
    await Promise.resolve()
    expect(scrollWidthReads).toBeGreaterThan(0)
    expect(bar.dataset.fold).toBe('chips')

    // A new query window measures the toolbar before its style sheets apply: those widths are measured again once its
    // icon font has loaded, which no resize would do.
    foldWidths = [900, 860, 820, 740, 660, 580, 500, 400, 340]
    pos.textContent = 'Change 1 of 9'
    await Promise.resolve()
    expect(bar.dataset.fold).toBe('')
    foldWidths = [1100, 960, 840, 740, 640, 540, 440, 360, 280]
    for (const cb of roCallbacks) cb()
    expect(bar.dataset.fold).toBe('')
    fonts.dispatchEvent(new Event('loadingdone'))
    expect(bar.dataset.fold).toBe('chips')
  })
})

describe('M19: GridShell coordinates held aria-busy without clobbering GridView streaming aria-busy', () => {
  it('preserves streaming aria-busy across renders, asserts aria-busy="true" while held, and restores latest GridView state', async () => {
    const f = resultsFixture()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    let rootEl: HTMLDivElement | null = null
    const renderShell = (busy: GridShellBusy | undefined, stripText?: string) => {
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f.workbench,
          children: createElement(GridShell, {
            mountKey: 'm1',
            rootProps: { 'data-test-grid': '' },
            rootRef: el => { rootEl = el },
            mount: () => {
              // Simulate GridView.aria() marking a streaming result as aria-busy="true".
              rootEl?.setAttribute('aria-busy', 'true')
              return () => {}
            },
            busy,
            strip: stripText ? { text: stripText } : undefined
          })
        }))
      })
    }

    // Streaming grid mounts with aria-busy="true"; unrelated re-renders must NOT remove or overwrite it.
    renderShell(undefined, 'Streaming…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    renderShell({ shown: false, held: false, label: '' }, 'Streaming 500 rows…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')

    // Held sort while streaming: stays aria-busy="true", and restores "true" when held ends while still streaming.
    renderShell({ shown: true, held: true, label: 'Sorting Result 1' }, 'Streaming 500 rows…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    renderShell(undefined, 'Streaming 600 rows…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')

    // Streaming completes while idle: GridView sets aria-busy="false".
    rootEl!.setAttribute('aria-busy', 'false')
    renderShell(undefined, 'Done')
    expect(rootEl!.getAttribute('aria-busy')).toBe('false')

    // Held sort on completed grid: asserts aria-busy="true", then restores "false" (not removed) when cancelled/done.
    renderShell({ shown: true, held: true, label: 'Sorting Result 1' }, 'Done')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    renderShell(undefined, 'Done')
    expect(rootEl!.getAttribute('aria-busy')).toBe('false')

    // Streaming finishes mid-sort (GridView sets aria-busy="false" while heldShown is still true):
    // GridShell keeps aria-busy="true" while held, then restores "false" once held ends.
    rootEl!.setAttribute('aria-busy', 'true')
    renderShell({ shown: true, held: true, label: 'Filtering Result 1' }, 'Streaming…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    rootEl!.setAttribute('aria-busy', 'false')
    await Promise.resolve()
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    renderShell(undefined, 'Complete')
    expect(rootEl!.getAttribute('aria-busy')).toBe('false')

    // Same-tick race: GridView writes "false" synchronously right before heldShown transitions true -> false.
    rootEl!.setAttribute('aria-busy', 'true')
    renderShell({ shown: true, held: true, label: 'Sorting Result 1' }, 'Streaming…')
    expect(rootEl!.getAttribute('aria-busy')).toBe('true')
    rootEl!.setAttribute('aria-busy', 'false')
    renderShell(undefined, 'Complete')
    expect(rootEl!.getAttribute('aria-busy')).toBe('false')
  })
})

describe('M30: ResultGrid, GridShell & ResultsTabs narrow resultsSearch and settings subscriptions', () => {
  it('draws whitespace marks and row size bars independently in two mounted query grids', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    // Give GridView a viewport in happy-dom so it paints the actual cells and row number gutters.
    for (const [key, size] of [['clientWidth', 600], ['offsetWidth', 600], ['clientHeight', 220]] as const) {
      vi.spyOn(HTMLElement.prototype, key, 'get').mockReturnValue(size)
    }
    const ids = ['a.sql', 'b.sql'].map(name => f.documents.create(name, '', 'master').id)
    for (const [i, tabId] of ids.entries()) {
      f.results.begin(tabId, tabId)
      await f.results.finish(tabId, tabId, { summary: summaryOf([descriptor(i + 1, { index: 0 })]) })
      const handle = f.resultClient.handle(i + 1)!
      vi.spyOn(handle, 'peekWindow').mockReturnValue({
        first: 0, count: 2, colStart: 0, colEnd: 2, text: ['1', 'a b\nc', '2', 'x'], flags: new Uint8Array(4)
      })
      vi.spyOn(handle, 'rowBytes').mockResolvedValue({ first: 0, bytes: [12, 6], rowsAvailable: 2, estimated: [] })
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: ids.map(tabId => createElement(ResultGrid, {
          key: tabId, tabId, entry: f.results.getSnapshot()[tabId].sets[0], count: 1, focused: true, onFocus: () => {}
        }))
      }))
    })
    const drawn = () => [...host.querySelectorAll('[data-result-grid]')].map(grid => [
      grid.querySelector('[aria-rowindex="2"] [role="gridcell"][aria-colindex="3"]')?.textContent,
      [...grid.querySelectorAll<HTMLElement>('.rg-rn')].some(mark => mark.style.getPropertyValue('--rg-rs') !== '')
    ])
    await vi.waitFor(() => expect(drawn()).toEqual([['a b c', true], ['a b c', true]]))
    await act(async () => {
      await f.commands.execute('output.showSpaces', { tabId: ids[0] }, 'toolbar')
      await f.commands.execute('output.toggleRowSize', { tabId: ids[0] }, 'toolbar')
    })
    await vi.waitFor(() => expect(drawn()).toEqual([['a·b c', false], ['a b c', true]]))

    // Only the grid without overrides follows changes in Options.
    await act(async () => { await f.settings.update({ 'queryResults.grid.whitespace': 'all', 'queryResults.grid.rowSize': false }) })
    await vi.waitFor(() => expect(drawn()).toEqual([['a·b c', false], ['a·bLFc', false]]))
    await act(async () => { await f.settings.choose('queryResults.grid.rowSize', true) })
    await vi.waitFor(() => expect(drawn()).toEqual([['a·b c', false], ['a·bLFc', true]]))
  })

  it('skips re-rendering ResultGrid and GridShell on unrelated settings and other-tab search, while reacting to relevant updates', () => {
    const f = resultsFixture()
    f.results.begin('t1', 'q1')
    const d1 = descriptor(1, { index: 0 })
    f.client.emit('q1', { type: 'resultSet.opened', descriptor: d1 })
    void f.results.finish('t1', 'q1', { summary: summaryOf([d1]) })
    const entry = f.results.getSnapshot().t1.sets[0]

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    let renders = 0
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(Profiler, {
          id: 'rg-m30',
          onRender: () => { renders++ },
          children: createElement(ResultGrid, { tabId: 't1', entry, count: 1, focused: true, onFocus: () => {} })
        })
      }))
    })
    const baseline = renders
    const kept = vi.spyOn(GridView.prototype, 'keepActiveInView')
    cleanups.push(() => kept.mockRestore())

    // 20 unrelated setting changes -> 0 re-renders.
    for (let i = 0; i < 20; i++) {
      act(() => {
        f.settings.set({
          values: {
            ...f.settings.getSnapshot().values,
            'textEditor.fontSize': 14 + i,
            'queryResults.grid.columnProfile': i % 2 === 0
          }
        })
      })
    }
    expect(renders).toBe(baseline)
    // The grid still hears of the panel: each of its 10 openings keeps the active cell in view, and no closing does.
    expect(kept).toHaveBeenCalledTimes(10)
    // So does Pivot, which no setting opens.
    act(() => { f.workbench.pivot.open('t1', entry.key) })
    expect(kept).toHaveBeenCalledTimes(11)
    act(() => { f.workbench.pivot.close('t1') })
    expect(kept).toHaveBeenCalledTimes(11)
    expect(renders).toBe(baseline)

    // 20 search edits in another tab (t2) -> 0 re-renders.
    for (let i = 0; i < 20; i++) {
      act(() => { f.resultsSearch.setText('t2', `other_${i}`) })
    }
    expect(renders).toBe(baseline)

    // Updating a relevant grid setting (showColumnTypes) DOES re-render immediately.
    act(() => {
      f.settings.set({
        values: { ...f.settings.getSnapshot().values, 'queryResults.grid.showColumnTypes': true }
      })
    })
    expect(renders).toBe(baseline + 1)

    // Updating whitespace setting DOES re-render GridShell immediately.
    const afterShowTypes = renders
    act(() => {
      f.settings.set({
        values: { ...f.settings.getSnapshot().values, 'queryResults.grid.whitespace': 'all' }
      })
    })
    expect(renders).toBe(afterShowTypes + 1)
  })

  it('skips re-rendering ResultsTabs on other-tab search and non-reveal updates, while reacting to t1 reveal changes', () => {
    const f = resultsFixture()
    const col = (name: string) => [{ name, dataType: 'int', wire: 'text' as const, nullable: false }]
    f.results.begin('t1', 'q1')
    const d1 = descriptor(1, { index: 0, columns: col('alpha') })
    const d2 = descriptor(2, { index: 1, columns: col('beta') })
    f.client.emit('q1', { type: 'resultSet.opened', descriptor: d1 })
    f.client.emit('q1', { type: 'resultSet.opened', descriptor: d2 })
    void f.results.finish('t1', 'q1', { summary: summaryOf([d1, d2]) })
    const [one, two] = f.results.getSnapshot().t1.sets.map(set => set.key)

    f.results.begin('t2', 'q2')
    const d3 = descriptor(3, { index: 0, columns: col('gamma') })
    f.client.emit('q2', { type: 'resultSet.opened', descriptor: d3 })
    void f.results.finish('t2', 'q2', { summary: summaryOf([d3]) })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    let renders = 0
    const draw = () => {
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f.workbench,
          children: createElement(Profiler, {
            id: 'rt-m30',
            onRender: () => { renders++ },
            children: createElement(ResultsTabs, { tabId: 't1', tab: f.results.getSnapshot().t1 })
          })
        }))
      })
    }
    draw()
    const baseline = renders
    expect(selectedEntry(f.results.getSnapshot().t1)?.key).toBe(one)

    // 20 search edits and a live column reveal in another tab (t2) -> 0 re-renders of ResultsTabs(t1).
    for (let i = 0; i < 20; i++) {
      act(() => { f.resultsSearch.setText('t2', `other_${i}`) })
    }
    act(() => {
      f.resultsSearch.setMode('t2', 'columns')
      f.resultsSearch.setText('t2', 'gamma')
    })
    expect(renders).toBe(baseline)

    // Non-reveal search state updates on t1 itself (focus + debounced values query) -> 0 re-renders of ResultsTabs(t1).
    act(() => {
      f.resultsSearch.focus('t1')
      f.resultsSearch.setText('t1', 'typing')
    })
    expect(renders).toBe(baseline)

    // A reveal targeting Result 2 on t1 DOES re-render ResultsTabs(t1) and switches focus to Result 2.
    act(() => {
      f.resultsSearch.setMode('t1', 'columns')
      f.resultsSearch.setText('t1', 'beta')
    })
    expect(renders).toBeGreaterThan(baseline)
    expect(f.results.getSnapshot().t1.focused).toBe(two)

    // After OutputPane re-renders ResultsTabs with Result 2 selected, revealing Result 1 switches focus back.
    draw()
    const afterRedraw = renders
    act(() => { f.resultsSearch.setText('t1', 'alpha') })
    expect(renders).toBeGreaterThan(afterRedraw)
    expect(f.results.getSnapshot().t1.focused).toBe(one)
  })
})
