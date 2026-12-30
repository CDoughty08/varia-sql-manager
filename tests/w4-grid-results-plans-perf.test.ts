// @vitest-environment happy-dom
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageEntry, ResultColumn, VariaApi } from '../src/shared/contracts'
import type { BigQueryDryRunResult } from '../src/shared/bigquery/dry-run'
import type { PlanStatement } from '../src/shared/plans'
import { EventBus } from '../src/renderer/src/core/events'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { GridView, type GridViewOptions } from '../src/renderer/src/grid/GridView'
import ResultsTabs from '../src/renderer/src/grid/ResultsTabs'
import ResultsStack from '../src/renderer/src/grid/ResultsStack'
import { ResultClient, type ResultHandle, type ResultSnapshot, type RowWindow, type WindowShape } from '../src/renderer/src/results/ResultClient'
import { RemoteViews } from '../src/renderer/src/results/remote-views'
import { ResultsService, type GridViewState } from '../src/renderer/src/results/ResultsService'
import ResultsToolbar from '../src/renderer/src/results/ResultsToolbar'
import MessagesView from '../src/renderer/src/results/MessagesView'
import { buildMessagesDocument, MessagesDocumentBuilder } from '../src/renderer/src/results/messages-document'
import { ResultsWorkerCore } from '../src/renderer/src/results/worker-core'
import { layoutPlans } from '../src/renderer/src/plans/layout'
import { PlanPreparationCache } from '../src/renderer/src/plans/preparation'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { defaultSettings } from '../src/shared/settings/catalog'
import { largePlan } from './fixtures/plans/large'
import { descriptor, fakeResultClient, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

const pixiCounters = vi.hoisted(() => ({
  roundRect: 0, fill: 0, stroke: 0, clear: 0,
  reset() { this.roundRect = this.fill = this.stroke = this.clear = 0 }
}))

vi.mock('pixi.js/unsafe-eval', () => ({}))
vi.mock('pixi.js', async original => {
  const { AbstractTextSystem } = await original<typeof import('pixi.js')>()
  class TextSystem extends AbstractTextSystem {
    override getTexture() { return {} as ReturnType<InstanceType<typeof AbstractTextSystem>['getTexture']> }
    override returnTexture() {}
  }
  let styles = 0
  class Container {
    position = { set() {} }
    scale = { set() {} }
    alpha = 1
    visible = true
    addChild() {}
  }
  class Graphics extends Container {
    context = this
    clear() { pixiCounters.clear++; return this }
    rect() { return this }
    roundRect() { pixiCounters.roundRect++; return this }
    fill() { pixiCounters.fill++; return this }
    stroke() { pixiCounters.stroke++; return this }
    moveTo() { return this }
    lineTo() { return this }
    save() { return this }
    translate() { return this }
    path() { return this }
    restore() { return this }
  }
  class TextStyle { fill = ''; styleKey = `style${styles++}`; constructor(_o: unknown) {} destroy() {} }
  class Text extends Container {
    text = ''; style: TextStyle; roundPixels: boolean; resolution: number | null = null; _resolution: number | null = null; _autoResolution = false
    constructor(o: { style: TextStyle; roundPixels: boolean }) { super(); this.style = o.style; this.roundPixels = o.roundPixels }
    destroy() {}
  }
  class Application {
    stage = new Container()
    canvas = document.createElement('canvas')
    renderer = { resolution: 1, canvasText: new TextSystem({ resolution: 1 } as never, false), resize() {} }
    init() { return Promise.resolve() }
    render() {}
    destroy() {}
  }
  return {
    Application, Container, Graphics, GraphicsPath: class {}, Text, TextStyle,
    CanvasTextMetrics: { measureText: (v: string) => ({ width: v.length * 7 }) },
    TexturePool: { clear() {} }
  }
})

const gridRenderCounter = vi.hoisted(() => ({ count: 0, byEntry: new Map<string, number>() }))
vi.mock('../src/renderer/src/grid/ResultGrid', async original => {
  const mod = await original<typeof import('../src/renderer/src/grid/ResultGrid')>()
  const { createElement, memo } = await import('react')
  const isMemo = (mod.default as unknown as { $$typeof?: symbol })?.$$typeof === Symbol.for('react.memo')
  const Stub = (props: { entry: { key: string }; focused?: boolean }) => {
    gridRenderCounter.count++
    gridRenderCounter.byEntry.set(props.entry.key, (gridRenderCounter.byEntry.get(props.entry.key) ?? 0) + 1)
    return createElement('div', { 'data-result-grid': '', 'data-result-entry': props.entry.key })
  }
  return { ...mod, default: isMemo ? memo(Stub) : Stub }
})

import { PlanCanvas } from '../src/renderer/src/plans/PlanCanvas'
import PlanViewer from '../src/renderer/src/plans/PlanViewer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeGridHandle(rows: number, columns: number) {
  let snap: ResultSnapshot = { rowsRead: rows, rowsStored: rows, rowsAvailable: rows, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false }
  const listeners = new Set<() => void>()
  const makeWindow = (first: number, count: number, s?: WindowShape): RowWindow => {
    const colStart = s?.colStart ?? 0, colEnd = s?.colEnd ?? columns
    const total = count * (colEnd - colStart)
    return { first, count, colStart, colEnd, text: Array.from({ length: total }, (_, i) => `v${i}`), flags: new Uint8Array(total) }
  }
  const handle = {
    columns: Array.from({ length: columns }, (_, i) => ({ name: `c${i}`, dataType: 'nvarchar', wire: 'text' as const, nullable: true })),
    getSnapshot: () => snap,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    peekWindow: (first: number, count: number, s?: WindowShape) => makeWindow(first, count, s),
    getWindow: async (first: number, count: number, s?: WindowShape) => makeWindow(first, count, s),
    measure: async (first: number, count: number, colStart: number, colEnd: number) => ({ rows: Math.min(count, Math.max(0, snap.rowsAvailable - first)), widths: new Uint16Array(colEnd - colStart).fill(8) }),
    getCellFull: async () => 'v',
    prefetch: () => {},
    distinct: async () => ({ values: [], total: 0, nulls: 0, complete: true })
  } as unknown as ResultHandle
  return { handle, setSnap: (next: Partial<ResultSnapshot>) => { snap = { ...snap, ...next }; for (const fn of listeners) fn() } }
}

function baseGridOptions(o: Partial<GridViewOptions> & Pick<GridViewOptions, 'root' | 'scroller' | 'handle' | 'descriptor' | 'state'>): GridViewOptions {
  return {
    entry: 'e1',
    resultNumber: 1,
    resultCount: 1,
    platform: 'win32',
    onSelection: () => {},
    onCopy: () => {},
    onEscape: () => false,
    onStatus: () => {},
    onError: error => { throw error },
    onOpenValue: () => {},
    onSort: () => {},
    onFilter: () => {},
    ...o
  }
}

describe('Wave 4a GridView, Results, Worker & Execution Plans regression suite', () => {
  it('H22: RemoteViews.view/sample/rerun settles ResultClient immediately via applySummary before resultSet.closed arrives', async () => {
    // Real ResultClient connected to a stub worker so queryEvent('resultSet.opened') creates an open/0 ResultState.
    let workerOnMessage: ((event: { data: unknown }) => void) | undefined
    const client = new ResultClient({
      api: { openResultsPort: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      createWorker: () => ({
        postMessage: () => {},
        addEventListener: (_type: string, fn: (event: { data: unknown }) => void) => { workerOnMessage = fn },
        removeEventListener: () => {},
        terminate: () => {}
      }) as never,
      window: { addEventListener: () => {}, removeEventListener: () => {}, postMessage: () => {} } as never,
      schedule: fn => fn()
    })
    cleanups.push(() => client.dispose())

    const bqCols: ResultColumn[] = [{ name: 'id', dataType: 'INT64', wire: 'text', nullable: false }]
    const sourceDesc = descriptor(1, { columns: bqCols, rowsRead: 500, rowsStored: 0, rowsAvailable: 500, residence: 'remote', revision: 1, rowsTotal: 500 })
    const source = client.open(sourceDesc)

    let nextId = 50
    const api = {
      remoteQuery: vi.fn<VariaApi['remoteQuery']>(async params => {
        const resultId = nextId++
        // Simulate real race: resultSet.opened arrives over the worker port with state:'open', rowsAvailable:0
        // BEFORE api.remoteQuery resolves with the completed summary (and before resultSet.closed arrives).
        const openedDesc = descriptor(resultId, { columns: bqCols, rowsRead: 0, rowsStored: 0, rowsAvailable: 0, state: 'open' })
        workerOnMessage?.({ data: { type: 'query', queryId: params.queryId, event: { type: 'resultSet.opened', descriptor: openedDesc } } })
        const completeDesc = descriptor(resultId, { columns: bqCols, rowsRead: 42, rowsStored: 42, rowsAvailable: 42, state: 'complete' })
        return { ok: true as const, value: summaryOf([completeDesc]) }
      }),
      cancel: vi.fn<VariaApi['cancel']>(async () => ({ ok: true as const, value: { cancelled: true } }))
    }
    const remote = new RemoteViews({
      api,
      client,
      estimate: async () => ({ bytesProcessed: 1024 } as BigQueryDryRunResult),
      newId: () => crypto.randomUUID()
    })

    // 1. Remote view
    const view = await remote.view('t1', source, [{ column: 0, descending: false, mode: 'value' }], [], new AbortController().signal)
    expect(view.getSnapshot().state).toBe('complete')
    expect(view.getSnapshot().rowsAvailable).toBe(42)
    expect(view.rows).toBe(42)

    // 2. Sample
    const sampleDesc = await remote.sample('t1', source, 42, 'first', new AbortController().signal)
    const sampleHandle = client.open(sampleDesc)
    expect(sampleHandle.getSnapshot().state).toBe('complete')
    expect(sampleHandle.getSnapshot().rowsAvailable).toBe(42)

    // 3. Re-run
    const rerunDesc = await remote.rerun('t1', source, new AbortController().signal)
    const rerunHandle = client.open(rerunDesc)
    expect(rerunHandle.getSnapshot().state).toBe('complete')
    expect(rerunHandle.getSnapshot().rowsAvailable).toBe(42)
  })

  it('H6c: ResultsService.copy uses visibleColumnCount so multi-block whole-row + cell selections on diff grids merge cleanly', async () => {
    const client = fakeResultClient(), events = new EventBus()
    const copyResults = vi.fn<VariaApi['copyResults']>(async () => ({ ok: true, value: { rows: 2, bytes: 20, partial: false, truncatedCells: 0, capped: 0 } }))
    const api = {
      copyResults,
      saveResults: vi.fn<VariaApi['saveResults']>(),
      cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
      onResultsJob: vi.fn<VariaApi['onResultsJob']>(() => () => {})
    }
    const results = new ResultsService({ client, api, events, frame: cb => cb(), newId: () => 'job-1' })
    cleanups.push(() => results.dispose())

    results.begin('t1', 'q1')
    const base = descriptor(1, { index: 0, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    const suffix: ResultColumn[] = [
      { name: 'Change', dataType: 'nvarchar(1)', wire: 'text', nullable: true, role: 'mark' },
      { name: 'Old row', dataType: 'bigint', wire: 'text', nullable: true, role: 'leftRow' },
      { name: 'New row', dataType: 'bigint', wire: 'text', nullable: true, role: 'rightRow' },
      { name: '', dataType: 'nvarchar(500)', wire: 'text', nullable: true, role: 'tone' }
    ]
    const diffDesc = descriptor(901, {
      index: 0, kind: 'diff', rowsRead: 5, rowsStored: 5, rowsAvailable: 5,
      columns: [...base.columns, ...suffix] // 2 visible + 4 hidden = 6 total
    })
    await results.finish('t1', 'q1', { summary: summaryOf([base]) })
    const diffKey = results.addSet('t1', diffDesc, 'Differences', ['1:1'])!

    // Select whole row 0 (kind: 'rows') + visible cells spanning all 2 visible columns (cols 0..1) on row 1.
    // Previously set.descriptor.columns.length (6) caused the row block (cols 0..5) and cell block (cols 0..1)
    // to look misaligned or falsely refuse/duplicate headers.
    results.setSelection('t1', diffKey, {
      entry: diffKey,
      blocks: [
        { kind: 'rows', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } },
        { kind: 'cells', anchor: { row: 1, column: 0 }, focus: { row: 1, column: 1 } }
      ],
      active: { row: 1, column: 1 }
    })

    const error = await results.copy('t1', diffKey, true)
    expect(error).toBeUndefined()
    expect(copyResults).toHaveBeenCalledTimes(1)
    // Both blocks span all 2 visible columns (0..1) on rows 0..1 -> merged into a single clean part covering cols 0..1!
    expect(copyResults.mock.calls[0][0].parts).toEqual([{ rows: [[0, 1]], columns: [[0, 1]] }])
  })

  it('H6d: GridView.swap notifies onSelection(undefined) when remapSelection clears selection on empty result', () => {
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.append(scroller); document.body.append(root)
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })

    const onSelection = vi.fn()
    const desc = descriptor(1, { rowsRead: 3, rowsStored: 3, rowsAvailable: 3 })
    const initial = { entry: 'e1', blocks: [{ kind: 'cells' as const, anchor: { row: 1, column: 0 }, focus: { row: 1, column: 0 } }], active: { row: 1, column: 0 } }
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: initial }
    const view = new GridView(baseGridOptions({ root, scroller, handle: makeGridHandle(3, 2).handle, descriptor: desc, state, onSelection }))
    cleanups.push(() => view.dispose())

    expect(view.currentSelection()).toEqual(initial)
    const emptyDesc = descriptor(2, { rowsRead: 0, rowsStored: 0, rowsAvailable: 0 })
    view.swap(makeGridHandle(0, 2).handle, emptyDesc, () => -1)

    expect(state.selection).toBeUndefined()
    expect(onSelection).toHaveBeenCalledTimes(1)
    expect(onSelection).toHaveBeenCalledWith(undefined)
  })

  it('M13 + M17: GridView keeps outerWidth fresh in render(), avoids mid-frame reflow during outerScroll drag, and avoids sync scrollIntoView after DOM writes', () => {
    const outer = document.createElement('div')
    outer.style.overflowY = 'auto'
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.append(scroller); outer.append(root); document.body.append(outer)

    let clientW = 400, offsetW = 400, outerTop = 0
    Object.defineProperty(outer, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(outer, 'clientTop', { configurable: true, value: 0 })
    Object.defineProperty(outer, 'scrollHeight', { configurable: true, value: 2400 })
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, get: () => clientW })
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, get: () => offsetW })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 2400 })

    // Use prototype getters matching real Chromium DOMRectReadOnly (non-enumerable top/bottom/height).
    class ProtoRect {
      readonly #top: number
      readonly #height: number
      constructor(top: number, height: number) { this.#top = top; this.#height = height }
      get top() { return this.#top }
      get bottom() { return this.#top + this.#height }
      get height() { return this.#height }
      get left() { return 0 }
      get right() { return 800 }
      get width() { return 800 }
      get x() { return 0 }
      get y() { return this.#top }
      toJSON() { return {} }
    }

    const order: ('read' | 'write')[] = []
    outer.getBoundingClientRect = () => {
      order.push('read')
      return new ProtoRect(0, 300) as unknown as DOMRect
    }
    scroller.getBoundingClientRect = () => {
      order.push('read')
      return new ProtoRect(-outerTop, 2400) as unknown as DOMRect
    }

    const onWide = vi.fn()
    const desc = descriptor(1, { rowsRead: 100, rowsStored: 100, rowsAvailable: 100 })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([220, 220]) }
    const view = new GridView(baseGridOptions({ root, scroller, handle: makeGridHandle(100, 2).handle, descriptor: desc, state, outerScroll: true, onWide }))
    cleanups.push(() => view.dispose())

    // M17: widening offsetWidth/clientWidth without ResizeObserver immediately refreshes outerWidth and onWide in render().
    expect(onWide).toHaveBeenLastCalledWith(true, true)
    clientW = 800; offsetW = 800
    ;(view as unknown as { render(): void }).render()
    expect(onWide).toHaveBeenLastCalledWith(false, true)

    // M13a: active drag in outerScroll mode performs all DOM reads strictly BEFORE style/scroll writes,
    // preserves prototype-getter DOMRect height (rows stay painted at scrolled offset), and clamps at outerMaxScroll.
    Object.defineProperty(outer, 'scrollTop', {
      configurable: true,
      get: () => { order.push('read'); return outerTop },
      set: (v: number) => { order.push('write'); outerTop = v }
    })
    outerTop = 600
    ;(view as unknown as { drag: unknown }).drag = {
      pointerId: 1, x0: 100, y0: 650, x: 100, y: 940, dragging: true,
      hit: { kind: 'cell', row: 25, column: 0 }, modifiers: false
    }
    order.length = 0
    ;(view as unknown as { render(): void }).render()
    const firstWrite = order.indexOf('write')
    const lastRead = order.lastIndexOf('read')
    expect(firstWrite).toBeGreaterThan(-1)
    expect(lastRead).toBeLessThan(firstWrite)
    expect(outerTop).toBeGreaterThan(600)
    // Painted rows must stay around the scrolled outer viewport (not fall back to offscreen top anchor 0..12).
    const paintedRows = () => [...root.querySelectorAll<HTMLElement>('.rg-rows [aria-rowindex]')].map(el => Number(el.getAttribute('aria-rowindex')) - 2)
    expect(Math.max(...paintedRows())).toBeGreaterThan(20)

    // Dragging past outerMaxScroll (2400 - 300 = 2100) clamps cleanly without phantom scrollerRect shift.
    outerTop = 2100
    ;(view as unknown as { drag: unknown }).drag = {
      pointerId: 1, x0: 100, y0: 2150, x: 100, y: 2450, dragging: true,
      hit: { kind: 'cell', row: 90, column: 0 }, modifiers: false
    }
    ;(view as unknown as { render(): void }).render()
    expect(outerTop).toBe(2100)
    expect(Math.max(...paintedRows())).toBeGreaterThan(80)

    // M13b: normal mode drag-scroll applies on the SAME frame (zero 1-frame lag).
    const root2 = document.createElement('div'), scroller2 = document.createElement('div')
    root2.append(scroller2); document.body.append(root2)
    Object.defineProperty(scroller2, 'clientWidth', { configurable: true, value: 600 })
    Object.defineProperty(scroller2, 'offsetWidth', { configurable: true, value: 600 })
    Object.defineProperty(scroller2, 'clientHeight', { configurable: true, value: 200 })
    const state2: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
    const view2 = new GridView(baseGridOptions({ root: root2, scroller: scroller2, handle: makeGridHandle(500, 2).handle, descriptor: desc, state: state2 }))
    cleanups.push(() => view2.dispose())
    ;(view2 as unknown as { drag: unknown }).drag = {
      pointerId: 1, x0: 100, y0: 50, x: 100, y: 260, dragging: true,
      hit: { kind: 'cell', row: 0, column: 0 }, modifiers: false
    }
    ;(view2 as unknown as { render(): void }).render()
    expect(scroller2.scrollTop).toBeGreaterThan(0)
    expect(state2.virtualTop).toBeGreaterThan(0)

    // M13c: revealMark does not trigger synchronous scrollIntoView() during runFrame() right after DOM writes.
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewSpy
    cleanups.push(() => { Element.prototype.scrollIntoView = origScrollIntoView })
    const handle = (view as unknown as { handle: ResultHandle }).handle
    view.setMarks({ handle, current: { row: 0, column: 0 } })
    view.revealMark(false)
    ;(view as unknown as { runFrame(): void }).runFrame()
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()
  })

  it('M14: ResultsToolbar ignores search-count and live-region text mutations with 0 scrollWidth reads', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('tb.sql', 'SELECT 1', 'master')
    const set = descriptor(1, { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q-tb')
    f.resultClient.emit('q-tb', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q-tb', { summary: summaryOf([set]) })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(
          'div',
          { className: 'output-toolbar', style: { display: 'flex' } },
          createElement(ResultsToolbar, { tabId: tab.id }),
          createElement('div', { className: 'output-status', style: { flex: '1 1 0%', minWidth: '96px' } }, 'Completed')
        )
      }))
    })
    const toolbar = host.querySelector<HTMLDivElement>('.results-toolbar')!
    const countEl = toolbar.querySelector<HTMLElement>('.results-search-count')!
    const statusEl = toolbar.querySelector<HTMLElement>('[role="status"]')!
    let scrollReads = 0
    Object.defineProperty(toolbar, 'clientWidth', { configurable: true, get: () => 500 })
    Object.defineProperty(toolbar, 'scrollWidth', { configurable: true, get: () => { scrollReads++; return 700 } })

    scrollReads = 0
    for (let i = 0; i < 25; i++) {
      countEl.textContent = `${i + 1} of 500`
      statusEl.textContent = `Match ${i + 1} of 500`
      await new Promise(r => setTimeout(r, 0))
    }
    expect(scrollReads).toBe(0)
  })

  it.each([
    // The 45px button gives back one 2px gap, plus 4px before and 8px after it only with a comparison's inline facts.
    { view: 'Table', fit: 400 - 45 - 2 },
    { view: 'Pivot', fit: 400 - 45 - 2 },
    { view: 'Comparison', fit: 400 - 45 - 2 - 4 - 8 }
  ])('M19: ResultsTabs dismisses +1 as soon as every tab fits ($view)', async ({ view, fit }) => {
    const roCallbacks: (() => void)[] = []
    const origRO = globalThis.ResizeObserver
    class FakeRO {
      constructor(cb: ResizeObserverCallback) { roCallbacks.push(() => cb([], this as unknown as ResizeObserver)) }
      observe() {} unobserve() {} disconnect() {}
    }
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = origRO })

    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('tabs.sql', 'SELECT 1', 'master')
    const comparison = view === 'Comparison'
    const rows = { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 }
    const sets = (comparison ? [1, 2, 3] : [1, 2, 3, 4]).map(i => descriptor(i, { index: i - 1, ...rows }))
    f.results.begin(tab.id, 'q-tabs')
    for (const s of sets) f.resultClient.emit('q-tabs', { type: 'resultSet.opened', descriptor: s })
    await f.results.finish(tab.id, 'q-tabs', { summary: summaryOf(sets) })
    if (view !== 'Table') {
      const key = comparison
        ? f.results.addSet(tab.id, descriptor(4, { index: 0, kind: 'diff', ...rows }), 'Differences: Result 1 → Result 2', ['1:1', '1:2'])
        : f.results.addSet(tab.id, descriptor(5, { index: 0, kind: 'pivot', ...rows }), 'Pivot of Result 1', ['1:1'])
      f.results.focusEntry(tab.id, key!)
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(ResultsTabs, { tabId: tab.id, tab: f.results.getSnapshot()[tab.id]! })
      }))
    })
    const strip = host.querySelector<HTMLDivElement>('.rt-strip')!
    let stripWidth = fit - 1
    let stripScrollLeft = 0
    Object.defineProperty(strip, 'offsetLeft', { configurable: true, value: 4 })
    Object.defineProperty(strip, 'clientWidth', { configurable: true, get: () => stripWidth })
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, get: () => 400 })
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => stripScrollLeft, set: v => { stripScrollLeft = v } })
    strip.querySelectorAll<HTMLElement>('.rt-tab').forEach((el, i) => {
      Object.defineProperty(el, 'offsetLeft', { configurable: true, get: () => i * 100 })
      Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => 100 })
    })

    // Narrow: 3 of 4 tabs fit -> +1 overflow button appears.
    await act(async () => { for (const cb of roCallbacks) cb() })
    const overflow = host.querySelector<HTMLButtonElement>('.rt-overflow')
    expect(overflow).not.toBeNull()
    expect(overflow!.textContent).toContain('+1')

    // Give the siblings their positions in the row. One pixel short, the button must remain.
    Object.defineProperty(overflow!, 'offsetWidth', { configurable: true, get: () => 45 })
    Object.defineProperty(overflow!, 'offsetLeft', { configurable: true, get: () => strip.offsetLeft + stripWidth + 2 + (comparison ? 4 : 0) })
    const facts = host.querySelector<HTMLElement>('.rt-inline-right')
    expect(!!facts).toBe(comparison)
    expect(host.querySelectorAll('.rt-views .rt-facts')).toHaveLength(comparison ? 0 : 1)
    if (facts) Object.defineProperty(facts, 'offsetLeft', { configurable: true, get: () => overflow!.offsetLeft + overflow!.offsetWidth + 2 + 8 })
    await act(async () => { for (const cb of roCallbacks) cb() })
    expect(host.querySelector('.rt-overflow')).toBe(overflow)
    stripWidth = fit
    await act(async () => { for (const cb of roCallbacks) cb() })
    expect(host.querySelector('.rt-overflow')).toBeNull()
    expect(strip.parentElement!.hasAttribute('data-clip-end')).toBe(false)
  })

  it('M26: worker-core rowBytes() allows gen-0 startup requests via stale() and rejects stale generations', () => {
    const posted: unknown[] = []
    const core = new ResultsWorkerCore({ post: msg => posted.push(msg) })
    const sent: unknown[] = []
    const port = { postMessage: (msg: unknown) => sent.push(msg) }
    core.attach(port)

    // Generation is still 0 (no backend event yet): rowBytes must NOT fail with RESULT_UNAVAILABLE.
    core.handle({ type: 'rowBytes', id: 1, key: { generation: 1, resultId: 7 }, firstRow: 0, count: 10 })
    expect(posted).toEqual([])
    expect(sent).toContainEqual(expect.objectContaining({ t: 'rowBytes', generation: 1, resultId: 7 }))

    // Once backend generation is 2, a request for generation 1 is rejected as stale.
    core.receive({ t: 'backend', generation: 2, status: 'ready' })
    posted.length = 0
    core.handle({ type: 'rowBytes', id: 2, key: { generation: 1, resultId: 7 }, firstRow: 0, count: 10 })
    expect(posted).toEqual([expect.objectContaining({ type: 'error', id: 2, code: 'RESULT_UNAVAILABLE' })])
  })

  it('P5: MessagesDocumentBuilder matches buildMessagesDocument incrementally and MessagesView eliminates scroll-tick DOM thrash', async () => {
    const batch1: { entry: MessageEntry; originalIndex: number }[] = [
      { originalIndex: 0, entry: { text: 'Msg 8134, Line 1\r\nDivide by zero', kind: 'error', line: 1 } },
      { originalIndex: 1, entry: { text: 'Line 2 print', kind: 'print' } }
    ]
    const batch2: { entry: MessageEntry; originalIndex: number }[] = [
      { originalIndex: 2, entry: { text: 'Line 3 print', kind: 'print' } },
      { originalIndex: 3, entry: { text: 'Messages were truncated', kind: 'info' } }
    ]
    const builder = new MessagesDocumentBuilder()
    const d1 = builder.append(batch1)
    const d2 = builder.append(batch2)
    builder.appendTail(['', 'Completion time: now'])
    const expected = buildMessagesDocument([...batch1, ...batch2], ['', 'Completion time: now'])
    expect(builder.getText()).toBe(expected.text)
    expect(builder.lineCount).toBe(expected.lineCount)
    expect(builder.spans).toEqual(expected.spans)
    expect(builder.errorSpans).toEqual(expected.errorSpans)
    expect(builder.firstErrorLine).toBe(expected.firstErrorLine)
    expect(d1.spans).toHaveLength(2)
    expect(d2.spans).toHaveLength(2)

    // MessagesView: streaming appends use collection.append(), scrolling performs 0 offsetWidth reads / 0 wrapped writes,
    // post-completion re-renders perform 0 rebuilds, editorOptions re-measures visible widgets in one batched pass,
    // and multi-server streaming with fresh targets arrays stays incremental.
    let setCalls = 0, appendCalls = 0, setValueCalls = 0, applyEditsCalls = 0, layoutCalls = 0
    let offsetWidthReads = 0, wrappedWrites = 0, layoutWidgetCalls = 0
    let editorRef: { emitScroll(top: number): void } | undefined
    const fakeMonaco = {
      editor: {
        create(container: HTMLElement) {
          const domNode = document.createElement('div')
          container.appendChild(domNode)
          const scrollListeners = new Set<(e: { scrollTop: number; scrollHeight: number; scrollLeftChanged?: boolean }) => void>()
          const ed = {
            getId: () => 'e1',
            getDomNode: () => domNode,
            getModel: () => null,
            setModel: () => {},
            updateOptions: () => {},
            layout: () => { layoutCalls++ },
            focus: () => {},
            getLayoutInfo: () => ({ height: 240, width: 800, contentLeft: 14, contentWidth: 786, verticalScrollbarWidth: 10, viewportColumn: 96 }),
            getScrolledVisiblePosition: () => ({ top: 10, left: 720, height: 19 }),
            getScrollTop: () => 0,
            getTopForLineNumber: (line: number) => (line - 1) * 38,
            getScrollHeight: () => 2000,
            setScrollTop: () => {},
            getVisibleRanges: () => [{ startLineNumber: 1, endLineNumber: 40 }],
            getSelection: () => null,
            setSelection: () => {},
            createContextKey: () => ({ set() {}, reset() {}, get() { return true } }),
            getContribution: () => ({ dispose() {} }),
            createDecorationsCollection: () => {
              setCalls++
              return { set: () => { setCalls++ }, append: () => { appendCalls++ }, clear: () => {} }
            },
            addContentWidget: (w: { getDomNode(): HTMLElement }) => {
              const dom = w.getDomNode()
              Object.defineProperty(dom, 'offsetWidth', { configurable: true, get: () => { offsetWidthReads++; return 90 } })
              const origSet = dom.setAttribute.bind(dom), origRem = dom.removeAttribute.bind(dom)
              dom.setAttribute = (k: string, v: string) => { if (k === 'data-wrapped') wrappedWrites++; return origSet(k, v) }
              dom.removeAttribute = (k: string) => { if (k === 'data-wrapped') wrappedWrites++; return origRem(k) }
              domNode.appendChild(dom)
            },
            layoutContentWidget: (w: { getPosition(): unknown }) => { layoutWidgetCalls++; w.getPosition() },
            removeContentWidget: (w: { getDomNode(): HTMLElement }) => { w.getDomNode().remove() },
            onDidChangeModel: () => ({ dispose: () => {} }),
            onDidScrollChange: (fn: (e: { scrollTop: number; scrollHeight: number; scrollLeftChanged?: boolean }) => void) => {
              scrollListeners.add(fn)
              return { dispose: () => { scrollListeners.delete(fn) } }
            },
            onDidLayoutChange: () => ({ dispose: () => {} }),
            onMouseDown: () => ({ dispose: () => {} }),
            emitScroll: (top: number) => { for (const fn of scrollListeners) fn({ scrollTop: top, scrollHeight: 2000, scrollLeftChanged: false }) },
            dispose: () => { domNode.remove() }
          }
          editorRef = ed
          return ed
        },
        EditorOptions: { wordWrapBreakAfterCharacters: { defaultValue: ' .' }, wordWrapBreakBeforeCharacters: { defaultValue: '(' } },
        createModel(initial: string) {
          let value = initial
          return {
            disposed: false,
            getValue: () => value,
            getValueLength: () => value.length,
            getLineCount: () => value === '' ? 1 : value.split('\n').length,
            getLineMaxColumn: (n: number) => (value.split('\n')[n - 1]?.length ?? 0) + 1,
            getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }),
            setValue: (next: string) => { setValueCalls++; value = next },
            applyEdits: (edits: { text: string }[]) => { applyEditsCalls++; for (const e of edits) value += e.text },
            isDisposed: () => false,
            dispose: () => {}
          }
        },
        registerCommand: () => ({ dispose: () => {} }),
        addKeybindingRules: () => ({ dispose: () => {} })
      }
    }

    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const wb = { ...f, monaco: fakeMonaco } as unknown as Workbench
    const doc = f.documents.create('s.sql', 'SELECT 1\nSELECT 2\nSELECT 3\nSELECT 4\nSELECT 5', 'master')
    f.results.begin(doc.id, 'q1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    for (let b = 0; b < 5; b++) {
      f.resultClient.emit('q1', {
        type: 'messages',
        messages: [{ text: `Err ${b}`, kind: 'error', line: b + 1 }, { text: `Print ${b}`, kind: 'print' }]
      })
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id]! }) }))
      })
    }
    expect(setCalls).toBe(1)
    expect(appendCalls).toBe(4)

    offsetWidthReads = 0; wrappedWrites = 0; layoutWidgetCalls = 0
    for (let s = 1; s <= 30; s++) editorRef!.emitScroll(s * 2)
    expect(offsetWidthReads).toBe(0)
    expect(wrappedWrites).toBe(0)
    expect(layoutWidgetCalls).toBe(0)

    // editorOptions change re-measures visible widgets in one batched read pass, and subsequent scrolls stay at 0 reads.
    offsetWidthReads = 0
    await act(async () => { await f.settings.choose('environment.fonts.editorFontSize', 16) })
    expect(offsetWidthReads).toBeGreaterThan(0)
    offsetWidthReads = 0
    for (let s = 1; s <= 10; s++) editorRef!.emitScroll(s * 3)
    expect(offsetWidthReads).toBe(0)

    // Post-completion re-renders (with non-empty tailKey, e.g., SQL editor keystrokes) perform 0 rebuilds/layout/setDecorations.
    await f.results.finish(doc.id, 'q1', { summary: summaryOf([], { messages: [{ text: 'done', kind: 'info' }] }) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id]! }) }))
    })
    setCalls = 0; appendCalls = 0; setValueCalls = 0; applyEditsCalls = 0; layoutCalls = 0
    for (let k = 0; k < 5; k++) {
      await act(async () => {
        f.documents.getModel(doc.id)?.applyEdits([{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: ' ' }])
        root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id]! }) }))
      })
    }
    expect(setValueCalls).toBe(0)
    expect(applyEditsCalls).toBe(0)
    expect(setCalls).toBe(0)
    expect(layoutCalls).toBe(0)

    // Multi-server streaming with fresh targets array references (same labels) stays on the incremental append path.
    const baseTab = f.results.getSnapshot()[doc.id]!
    const makeMultiTab = (messages: MessageEntry[], rows: number) => ({
      ...baseTab,
      queryId: 'q-multi',
      status: 'running' as const,
      endedAt: undefined,
      messages,
      multi: {
        mode: 'fireAndForget' as const,
        targets: [
          { targetKey: 't1', connectionId: 'c1', provider: 'sqlserver' as const, label: 'ServerA', phase: 'running' as const, batchesCompleted: 0, batchesTotal: 1, rowsAffected: rows, resultSetCount: 0, elapsedMs: 10, resultSetIds: [] },
          { targetKey: 't2', connectionId: 'c2', provider: 'sqlserver' as const, label: 'ServerB', phase: 'running' as const, batchesCompleted: 0, batchesTotal: 1, rowsAffected: rows, resultSetCount: 0, elapsedMs: 10, resultSetIds: [] }
        ]
      }
    })
    const multiMsgs: MessageEntry[] = [{ text: 'Start A', kind: 'print', targetKey: 't1' }]
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(MessagesView, { tabId: doc.id, tab: makeMultiTab([...multiMsgs], 1) }) }))
    })
    setCalls = 0; appendCalls = 0; setValueCalls = 0; applyEditsCalls = 0
    for (let b = 0; b < 4; b++) {
      multiMsgs.push({ text: `Err A ${b}`, kind: 'error', line: 1, targetKey: 't1' }, { text: `Print B ${b}`, kind: 'print', targetKey: 't2' })
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(MessagesView, { tabId: doc.id, tab: makeMultiTab([...multiMsgs], b + 2) }) }))
      })
    }
    expect(setValueCalls).toBe(0)
    expect(setCalls).toBe(0)
    expect(applyEditsCalls).toBe(4)
    expect(appendCalls).toBe(4)
  })

  it('P6: PlanCanvas filter dims via layer alpha in O(|matchedIds|) and PlanViewer debounces search & isolates outline scroll', async () => {
    // PlanCanvas layered filter check
    const input = largePlan(2_000, 'wide'), layout = layoutPlans([input])
    const rootEl = document.createElement('div')
    Object.defineProperty(rootEl, 'clientWidth', { value: 1200 })
    Object.defineProperty(rootEl, 'clientHeight', { value: 800 })
    document.body.append(rootEl)
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const statement: PlanStatement = {
      id: input.id, text: '', type: 'SELECT', estimatedCost: 10, warnings: [],
      nodes: input.nodes.map((node, i) => ({
        ...node, nodeId: String(i), physicalOp: 'Index Seek', logicalOp: 'Index Seek', object: 'dbo.T',
        warnings: [], properties: [], estimatedRows: 10, actualRows: null, estimatedCost: 0.01, elapsedMs: null, cpuMs: null, executions: null
      }))
    }
    const colors = { background: '#000', card: '#111', text: '#fff', muted: '#aaa', border: '#555', accent: '#88f', warning: '#ff0', overview: '#666' }
    const canvas = new PlanCanvas({ root: rootEl, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 }, colors, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('failed') } })
    cleanups.push(() => { canvas.dispose(); frames.mockRestore() })
    await Promise.resolve()
    const rendering = canvas as unknown as { draw(): void; cards: { alpha: number }; edges: { alpha: number } }
    rendering.draw()
    pixiCounters.reset()

    canvas.setFilter(new Set([input.nodes[0].id, input.nodes[1].id]))
    rendering.draw()
    expect(rendering.cards.alpha).toBeLessThan(1)
    expect(rendering.edges.alpha).toBeLessThan(1)
    // Only 2 matched nodes drawn, not 2,000!
    expect(pixiCounters.roundRect).toBeLessThan(20)
    expect(pixiCounters.stroke).toBeLessThan(20)

    // Clearing filter restores alpha=1 with zero geometry rebuild!
    pixiCounters.reset()
    canvas.setFilter(undefined)
    rendering.draw()
    expect(rendering.cards.alpha).toBe(1)
    expect(pixiCounters.roundRect).toBe(0)
    expect(pixiCounters.stroke).toBe(0)

    // PlanViewer outline scroll isolation: scrolling within a row does not re-render PlanViewer.
    const cache = new PlanPreparationCache()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); cache.dispose() })
    const theme = { active: resolveBuiltin('dark') }
    const settings = { values: { ...defaultSettings, 'queryResults.plan.outline': true } }
    let treeMenuRegistrations = 0
    const wb = {
      menuTargets: { register(el: Element) { if (el.classList.contains('plan-operator-tree')) treeMenuRegistrations++ } },
      planPreparation: cache,
      theme: { getSnapshot: () => theme, subscribe: () => () => {} },
      settings: { getSnapshot: () => settings, subscribe: () => () => {}, toggle() {} },
      resultClient: { backendGeneration: 1, onGeneration: () => ({ dispose() {} }) },
      documents: { get: () => undefined },
      commands: { execute: vi.fn() },
      platform: 'win32'
    } as unknown as Workbench
    const nodes = Array.from({ length: 200 }, (_, i) => ({
      id: `n${i}`, parentId: i === 0 ? null : `n${i - 1}`, nodeId: String(i),
      physicalOp: `Operator ${i}`, logicalOp: 'Scan', object: 'dbo.T',
      estimatedRows: 10, estimatedCost: 1, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: []
    }))
    const prepared = { statements: [{ id: 's1', sourceKey: 'd', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1, warnings: [], nodes }], notices: [] }
    let viewerSubtreeCommits = 0
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(Profiler, {
          id: 'pv',
          onRender: () => { viewerSubtreeCommits++ },
          children: createElement(PlanViewer, { sources: [], identity: 'p6-iso', scope: 'p6-iso', visible: true, prepared })
        })
      }))
    })
    const tree = host.querySelector<HTMLElement>('.plan-operator-tree')!
    Object.defineProperty(tree, 'clientHeight', { configurable: true, value: 320 })
    let curTop = 0
    Object.defineProperty(tree, 'scrollTop', { configurable: true, get: () => curTop, set: v => { curTop = v } })
    // Prime viewport height on the first scroll tick; scrolling 60px (1px per tick) across 2 row boundaries
    // triggers only <= 3 isolated PlanOperatorTree commits instead of 60 full PlanViewer re-renders!
    await act(async () => { tree.scrollTop = 1; tree.dispatchEvent(new Event('scroll', { bubbles: true })) })
    viewerSubtreeCommits = 0
    for (let px = 2; px <= 61; px++) {
      await act(async () => { tree.scrollTop = px; tree.dispatchEvent(new Event('scroll', { bubbles: true })) })
    }
    expect(viewerSubtreeCommits).toBeLessThanOrEqual(4)

    // Debounce check: rapid typing does not apply the filter synchronously, does NOT re-render memo(PlanOperatorTree)
    // during the debounce window (when scrollTop is already 0), and settles once after the debounce window.
    await act(async () => { tree.scrollTop = 0; tree.dispatchEvent(new Event('scroll', { bubbles: true })) })
    treeMenuRegistrations = 0
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Find plan operators"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      for (const q of ['Op', 'Ope', 'Oper', 'Operator 199']) {
        setter.call(filterInput, q)
        filterInput.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    // Before debounce fires, summary still shows all 200 operators and memo(PlanOperatorTree) did not re-render!
    expect(host.querySelector('.plan-outline-summary')?.textContent).toBe('200 operators')
    expect(treeMenuRegistrations).toBe(0)
    await vi.waitFor(() => {
      expect(host.querySelector('.plan-outline-summary')?.textContent).toBe('1 match')
    })
    expect(host.querySelectorAll('[role="treeitem"]').length).toBe(1)

    // Shrinking a scrolled outline clamps immediately instead of blanking out.
    await act(async () => {
      setter.call(filterInput, '')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelector('.plan-outline-summary')?.textContent).toBe('200 operators')
    await act(async () => { tree.scrollTop = 6000; tree.dispatchEvent(new Event('scroll', { bubbles: true })) })
    await act(async () => {
      setter.call(filterInput, 'Operator 199')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host.querySelector('.plan-outline-summary')?.textContent).toBe('1 match')
    })
    expect(host.querySelectorAll('[role="treeitem"]').length).toBe(1)
  })

  it('P7: ResultsStack skips re-renders while mounted range is unchanged and React.memo(ResultGrid) skips unchanged siblings', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('stack.sql', 'SELECT 1', 'master')
    const sets = Array.from({ length: 15 }, (_, i) => descriptor(i + 1, { index: i, rowsRead: 50, rowsStored: 50, rowsAvailable: 50 }))
    f.results.begin(tab.id, 'q-stack')
    for (const s of sets) f.resultClient.emit('q-stack', { type: 'resultSet.opened', descriptor: s })
    await f.results.finish(tab.id, 'q-stack', { summary: summaryOf(sets) })

    const origCreate = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts)
      if (tag === 'div') Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => el.className === 'rs-stack' ? 600 : 0 })
      return el
    }) as typeof document.createElement)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    let stackRenders = 0
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(Profiler, {
          id: 'stack',
          onRender: () => { stackRenders++ },
          children: createElement(ResultsStack, { tabId: tab.id, tab: f.results.getSnapshot()[tab.id]! })
        })
      }))
    })
    // Wait until initial g.mountsPerFrame rAF batches have mounted every grid in the initial viewport range.
    await vi.waitFor(() => {
      const items = host.querySelectorAll('.rs-item').length
      const grids = host.querySelectorAll('[data-result-grid]').length
      expect(items).toBeGreaterThan(0)
      expect(grids).toBe(items)
    })
    const stackEl = host.querySelector<HTMLElement>('.rs-stack')!
    // Scroll to 80px first (past the 1272px overscan edge for grid 8 at step=159px), let mounts settle, then scroll 50px strictly inside [0, 8].
    await act(async () => {
      stackEl.scrollTop = 80
      stackEl.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-result-grid]').length).toBe(host.querySelectorAll('.rs-item').length)
    })
    stackRenders = 0
    gridRenderCounter.count = 0
    gridRenderCounter.byEntry.clear()

    // 50 pixel-level scroll ticks inside the same mounted range (81..130px) -> 0 stack renders, 0 grid renders!
    for (let px = 81; px <= 130; px++) {
      await act(async () => {
        stackEl.scrollTop = px
        stackEl.dispatchEvent(new Event('scroll', { bubbles: true }))
      })
    }
    expect(stackRenders).toBe(0)
    expect(gridRenderCounter.count).toBe(0)

    // Scrolling past a grid boundary mounts only the newly entering grid; existing memoized ResultGrids do not re-render!
    const existingKeys = [...host.querySelectorAll<HTMLElement>('[data-result-grid]')].map(el => el.dataset.resultEntry!)
    await act(async () => {
      stackEl.scrollTop = 300
      stackEl.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-result-grid]').length).toBe(host.querySelectorAll('.rs-item').length)
    })
    expect(stackRenders).toBeGreaterThan(0)
    for (const key of existingKeys) expect(gridRenderCounter.byEntry.get(key) ?? 0).toBe(0)
  })
})
