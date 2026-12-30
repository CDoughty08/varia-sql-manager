// @vitest-environment happy-dom
import { act, createElement, Profiler, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { GridView, type GridViewOptions } from '../src/renderer/src/grid/GridView'
import ResultsTabs from '../src/renderer/src/grid/ResultsTabs'
import ResultsToolbar, { availableWidth, lentRoom, summaryKeeps } from '../src/renderer/src/results/ResultsToolbar'
import OutputPane from '../src/renderer/src/results/OutputPane'
import ColumnProfilePanel from '../src/renderer/src/results/ColumnProfilePanel'
import * as profileMotionModule from '../src/renderer/src/results/profile-motion'
import * as resultsServiceModule from '../src/renderer/src/results/ResultsService'
import type { GridViewState, ResultSetEntry, TabResults } from '../src/renderer/src/results/ResultsService'
import type { ResultHandle, ResultSnapshot, RowWindow, WindowShape } from '../src/renderer/src/results/ResultClient'
import SearchFilters from '../src/renderer/src/search/SearchFilters'
import ObjectSearch from '../src/renderer/src/search/ObjectSearch'
import ExplorerPane from '../src/renderer/src/explorer/ExplorerPane'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import * as tilesModule from '../src/renderer/src/activity/tiles'
import * as statusBarAppearanceModule from '../src/renderer/src/status-bar-appearance'
import QueryPopoutWindow from '../src/renderer/src/editor-groups/QueryPopoutWindow'
import type { EditorAreaController, QueryPopoutRecord } from '../src/renderer/src/editor-groups/EditorArea'
import { KeptLength } from '../src/renderer/src/popouts/kept-length'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { descriptor, summaryOf } from './fixtures/results'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

vi.mock('../src/renderer/src/editor-groups/EditorArea', () => ({
  EditorAreaPane: () => null
}))
// A folded Preview mounts Monaco. The integration smoke exercises that editor.
vi.mock('../src/renderer/src/results/CellPreviewPanel', () => ({ default: () => createElement('aside') }))
vi.mock('../src/renderer/src/EditorStatus', () => ({ default: () => null }))
vi.mock('../src/renderer/src/QueryStatusBar', () => ({ default: () => null }))
vi.mock('../src/renderer/src/explorer/ExplorerTree', () => ({ default: () => null }))
vi.mock('../src/renderer/src/explorer/PeekCard', () => ({ default: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeGridHandle(rows: number, columns: number, onMeasure?: (signal?: AbortSignal) => Promise<{ rows: number; widths: Uint16Array }>) {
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
    measure: (first: number, count: number, colStart: number, colEnd: number, signal?: AbortSignal) =>
      onMeasure ? onMeasure(signal) : Promise.resolve({ rows: Math.min(count, Math.max(0, snap.rowsAvailable - first)), widths: new Uint16Array(colEnd - colStart).fill(8) }),
    getCellFull: async () => 'v',
    prefetch: () => {},
    distinct: async () => ({ values: [], total: 0, nulls: 0, complete: true })
  } as unknown as ResultHandle
  const setRows = (nextRows: number, state: ResultSnapshot['state'] = 'open') => {
    snap = { ...snap, rowsRead: nextRows, rowsStored: nextRows, rowsAvailable: nextRows, state }
    for (const fn of listeners) fn()
  }
  return { handle, setRows }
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

describe('Wave 3-4 grid, profile, search, activity, output & popout perf regressions', () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn()
    vi.useRealTimers()
    vi.restoreAllMocks()
    document.body.replaceChildren()
  })

  it('H24 ResultsToolbar: folds without a read-after-write trial loop and ignores aria-pressed toggles', async () => {
    let roCreates = 0, roObserves = 0, roCallback: (() => void) | undefined
    const OrigRO = globalThis.ResizeObserver
    class CountingRO {
      constructor(cb: ResizeObserverCallback) { roCreates++; roCallback = () => cb([], this as unknown as ResizeObserver) }
      observe() { roObserves++ }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = CountingRO as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = OrigRO })

    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('q.sql', 'SELECT 1', 'master', 'c1')
    const set = descriptor(1, { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })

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
    const head = toolbar.parentElement!
    const status = head.querySelector<HTMLDivElement>('.output-status')!
    let scrollReads = 0, foldWrites = 0
    const origSetAttr = toolbar.setAttribute.bind(toolbar)
    vi.spyOn(toolbar, 'setAttribute').mockImplementation((name, value) => {
      if (name === 'data-fold') foldWrites++
      return origSetAttr(name, value)
    })
    let headW = 400, toolbarW = 220, statusW = 96
    Object.defineProperty(head, 'clientWidth', { configurable: true, get: () => headW })
    Object.defineProperty(toolbar, 'clientWidth', { configurable: true, get: () => toolbarW })
    Object.defineProperty(status, 'clientWidth', { configurable: true, get: () => statusW })
    Object.defineProperty(toolbar, 'scrollWidth', { configurable: true, get: () => { scrollReads++; return 600 } })

    // First narrow resize calibrates normal + tight regimes once (<= 2 scrollWidth reads, not a 6-7x trial loop).
    roCallback?.()
    expect(scrollReads).toBeLessThanOrEqual(2)
    expect(foldWrites).toBeLessThanOrEqual(2)
    expect(toolbar.dataset.fold).toBe('export layout tight view sort space show')

    // Subsequent container resizes reuse cached fold thresholds (0 scrollWidth reads), and widening head where flex:1
    // .output-status absorbs the new space while toolbar.clientWidth stays pinned at 220px still unfolds cleanly to fold 0.
    scrollReads = 0
    headW = 1200; statusW = 600 // slack = 600 - 96 = 504 -> avail = 220 + 504 = 724 >= 600
    roCallback?.()
    expect(scrollReads).toBe(0)
    expect(toolbar.dataset.fold).toBe('')

    // Cross-realm (popout window) siblings whose prototype differs from main-window HTMLElement still contribute flex slack.
    const foreignDoc = document.implementation.createHTMLDocument('popout')
    const foreignHead = foreignDoc.createElement('div')
    const foreignToolbar = foreignDoc.createElement('div')
    const foreignStatus = foreignDoc.createElement('div')
    Object.setPrototypeOf(foreignStatus, Object.create(Object.prototype))
    expect(foreignStatus instanceof HTMLElement).toBe(false)
    Object.defineProperty(foreignToolbar, 'clientWidth', { configurable: true, get: () => 220 })
    Object.defineProperty(foreignStatus, 'clientWidth', { configurable: true, get: () => 500 })
    ;(foreignStatus as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({ width: 500 } as DOMRect)
    Object.defineProperty(foreignHead, 'children', { configurable: true, get: () => [foreignToolbar, foreignStatus] })
    const fakePopoutView = { getComputedStyle: () => ({ display: 'block', flexGrow: '1', minWidth: '96px' }) } as unknown as Window
    expect(availableWidth(foreignHead, foreignToolbar, fakePopoutView, 'flex')).toBe(220 + (500 - 96))
    expect(availableWidth(foreignHead, foreignToolbar, fakePopoutView, 'grid')).toBe(220)
    // The run summary asks for its room even when, with every group folded, it has less: a group unfolds only when both fit.
    // Its room is the unseen outcome and rows before and after it.
    const roomView = { getComputedStyle: (_: Element, part?: string) => part ? { width: part === '::before' ? '100px' : '50px' } : { display: 'block', flexGrow: '1', minWidth: '12px', flexBasis: 'max-content' } } as unknown as Window
    expect(availableWidth(foreignHead, foreignToolbar, roomView, 'flex')).toBe(220 + (500 - 150))
    ;(foreignStatus as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({ width: 40 } as DOMRect)
    expect(availableWidth(foreignHead, foreignToolbar, roomView, 'flex')).toBe(220 + (40 - 150))
    // Output progress and a notice take their width from the summary: the tools' room is the same with them as without.
    const passing = (className: string, width: number, attribute?: string) => {
      const element = foreignDoc.createElement('div')
      element.className = className
      if (attribute) element.setAttribute(attribute, '')
      element.getBoundingClientRect = () => ({ width } as DOMRect)
      return element
    }
    foreignHead.append(passing('job-notice', 90))
    foreignHead.appendChild(passing('output-tools', 78)).append(passing('icon-button', 26, 'data-output-progress'))
    expect(availableWidth(foreignHead, foreignToolbar, roomView, 'flex')).toBe(220 + (40 + 90 + 26 - 150))

    // The summary lends a tool's label the room of its rows, never its outcome's nor what would leave its icon alone, and nothing where it has a row of its own.
    expect(lentRoom(foreignHead, roomView, 'flex')).toBe(0)
    foreignHead.append(passing('run-status', 0))
    expect(lentRoom(foreignHead, roomView, 'flex')).toBe(50)
    const shortView = { getComputedStyle: (_: Element, part?: string) => ({ width: part === '::before' ? '60px' : '50px' }) } as unknown as Window
    expect(lentRoom(foreignHead, shortView, 'flex')).toBe(110 - summaryKeeps)
    expect(lentRoom(foreignHead, roomView, 'grid')).toBe(0)

    // Toggling aria-pressed does not tear down ResizeObserver or trigger layout reads.
    const createsBefore = roCreates, observesBefore = roObserves
    const profileBtn = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Column Profile"]')!
    for (let i = 0; i < 6; i++) {
      profileBtn.setAttribute('aria-pressed', i % 2 === 0 ? 'true' : 'false')
      await new Promise(r => setTimeout(r, 0))
    }
    expect(roCreates - createsBefore).toBe(0)
    expect(roObserves - observesBefore).toBe(0)
    expect(scrollReads).toBe(0)

    // A longer run summary asks for more room without resizing anything: the toolbar folds again by itself.
    expect(toolbar.dataset.fold).toBe('')
    headW = 400; statusW = 96
    status.setAttribute('data-room', 'Completed with errors on 3 of 12 servers')
    await vi.waitFor(() => expect(toolbar.dataset.fold).toBe('export layout tight view sort space show'))
    expect(scrollReads).toBe(0)

    // A label in a tool is no reason to fold while the summary can lend its room: 48 px more tools, 50 to lend.
    status.classList.add('run-status')
    const computed = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, part) => part ? { width: part === '::before' ? '100px' : '50px' } as CSSStyleDeclaration
      : element === status ? { display: 'block', flexGrow: '1', minWidth: '12px', flexBasis: 'max-content' } as CSSStyleDeclaration : computed(element))
    const space = toolbar.querySelector<HTMLElement>('.results-space')!
    let label = 48
    Object.defineProperty(toolbar, 'scrollWidth', { configurable: true, get: () => { scrollReads++; return 600 + (space.dataset.active ? label : 0) } })
    toolbarW = 600; statusW = 150; headW = 900
    space.dataset.active = 'true'
    space.getBoundingClientRect = () => ({ width: 28 + label } as DOMRect)
    const text = space.appendChild(document.createElement('span'))
    text.getBoundingClientRect = () => ({ width: label } as DOMRect)
    // Measured again, with the label, before it is judged.
    scrollReads = 0
    await vi.waitFor(() => expect(scrollReads).toBeGreaterThan(0))
    expect(toolbar.dataset.fold).toBe('')
    // Past that it folds as any other width does.
    label = 54
    space.dataset.active = 'yes'
    await vi.waitFor(() => expect(toolbar.dataset.fold).toContain('export'))
  })

  it('H24 ResultsTabs: rAF-throttles scroll measurement and batches geometry reads before data-clip-* writes', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('q.sql', 'SELECT 1', 'master', 'c1')
    const sets = Array.from({ length: 12 }, (_, i) => descriptor(i + 1, { rowsRead: 5, rowsStored: 5, rowsAvailable: 5 }))
    f.results.begin(tab.id, 'q1')
    for (const s of sets) f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: s })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf(sets) })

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
    const row = strip.parentElement!
    let offsetReads = 0, wroteClip = false, writeBeforeRead = 0
    const origToggle = row.toggleAttribute.bind(row)
    vi.spyOn(row, 'toggleAttribute').mockImplementation((name, force) => {
      if (name === 'data-clip-start' || name === 'data-clip-end') wroteClip = true
      return origToggle(name, force)
    })
    for (const tabEl of strip.querySelectorAll<HTMLElement>('.rt-tab')) {
      Object.defineProperty(tabEl, 'offsetLeft', { configurable: true, get: () => { offsetReads++; if (wroteClip) writeBeforeRead++; return 0 } })
      Object.defineProperty(tabEl, 'offsetWidth', { configurable: true, get: () => { offsetReads++; if (wroteClip) writeBeforeRead++; return 80 } })
    }
    const pendingRafs: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { pendingRafs.push(cb); return pendingRafs.length })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    offsetReads = 0; wroteClip = false; writeBeforeRead = 0
    for (let i = 0; i < 20; i++) {
      strip.scrollLeft = i * 5
      strip.dispatchEvent(new Event('scroll'))
    }
    // 20 raw scroll events coalesce to 1 rAF and perform 0 synchronous offset reads.
    expect(offsetReads).toBe(0)
    expect(pendingRafs).toHaveLength(1)

    await act(async () => { pendingRafs.shift()!(16) })
    expect(offsetReads).toBe(24) // 12 tabs * (offsetLeft + offsetWidth), once
    expect(writeBeforeRead).toBe(0) // all reads finished before data-clip-* writes
  })

  it('H24 GridView: reads outerClientBox and scroller rect before DOM/style writes in outerScroll render', async () => {
    const outer = document.createElement('div')
    outer.style.overflowY = 'auto'
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.append(scroller); outer.append(root); document.body.append(outer)
    Object.defineProperty(outer, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(outer, 'clientTop', { configurable: true, value: 0 })
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 1200 })

    const order: ('read' | 'write')[] = []
    outer.getBoundingClientRect = () => {
      order.push('read')
      return { top: 0, bottom: 300, left: 0, right: 800, width: 800, height: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    }
    scroller.getBoundingClientRect = () => {
      order.push('read')
      return { top: 0, bottom: 1200, left: 0, right: 800, width: 800, height: 1200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    }
    const origSetProp = root.style.setProperty.bind(root.style)
    vi.spyOn(root.style, 'setProperty').mockImplementation((prop, val, prio) => {
      order.push('write')
      return origSetProp(prop, val, prio)
    })

    const { handle } = makeGridHandle(50, 2)
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
    const view = new GridView(baseGridOptions({ root, scroller, handle, descriptor: descriptor(1), state, outerScroll: true }))
    cleanups.push(() => view.dispose())
    // Capture the first scheduled animation frame only (before any subsequent frame starts).
    order.length = 0
    await new Promise(r => requestAnimationFrame(() => r(undefined)))
    const firstWrite = order.indexOf('write')
    expect(order.filter(item => item === 'read').length).toBeGreaterThanOrEqual(2)
    if (firstWrite >= 0) expect(order.slice(firstWrite + 1)).not.toContain('read')
  })

  it('H29 GridView: followTail preserves upward user scroll when new rows arrive in the same frame', async () => {
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.append(scroller); document.body.append(root)
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 240 })

    const { handle, setRows } = makeGridHandle(100, 2)
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, following: true }
    const view = new GridView(baseGridOptions({ root, scroller, handle, descriptor: descriptor(1), state, followTail: true }))
    cleanups.push(() => view.dispose())

    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    await frame()
    const tailTop = scroller.scrollTop
    expect(tailTop).toBeGreaterThan(1000)
    expect(state.following).toBe(true)

    // User scrolls upward AND new rows arrive before the next animation frame.
    scroller.scrollTop = tailTop - 200
    scroller.dispatchEvent(new Event('scroll'))
    setRows(105, 'open')
    await frame()

    expect(scroller.scrollTop).toBe(tailTop - 200)
    expect(state.following).toBe(false)
  })

  it('M19 GridView: defers orderRows DOM rotation during smooth sub-row scroll and aborts in-flight measureColumns on swap()', async () => {
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.append(scroller); document.body.append(root)
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 240 })

    let abortedFirst = false
    let resolveFirst!: (v: { rows: number; widths: Uint16Array }) => void
    const first = makeGridHandle(100, 2, signal => new Promise(resolve => {
      signal?.addEventListener('abort', () => { abortedFirst = true })
      resolveFirst = resolve
    }))
    let secondMeasured = false
    const second = makeGridHandle(100, 2, async () => {
      secondMeasured = true
      return { rows: 100, widths: Uint16Array.of(12, 14) }
    })

    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }
    const view = new GridView(baseGridOptions({ root, scroller, handle: first.handle, descriptor: descriptor(1), state }))
    cleanups.push(() => view.dispose())
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    await frame()

    // Swap while first handle's measureColumns is still in flight: first measure aborts and second handle measures cleanly.
    view.swap(second.handle, descriptor(1), r => r)
    expect(abortedFirst).toBe(true)
    resolveFirst({ rows: 100, widths: Uint16Array.of(99, 99) })
    await Promise.resolve()
    await frame()
    expect(secondMeasured).toBe(true)

    // Smooth sub-row scrolling past overscanRows (4): advance firstRow, then move sub-row pixels inside the same firstRow.
    const rowsEl = scroller.querySelector<HTMLElement>('.rg-rows')!
    const insertSpy = vi.spyOn(rowsEl, 'insertBefore')
    scroller.scrollTop = 200 // crosses past overscanRows so ring.start advances
    scroller.dispatchEvent(new Event('scroll'))
    await frame()
    scroller.scrollTop = 206 // sub-row scroll, same firstRow
    scroller.dispatchEvent(new Event('scroll'))
    await frame()
    expect(insertSpy).not.toHaveBeenCalled()

    // Once scrolling settles (> 80 ms quiet), DOM rotation catches up cleanly (no fixed wall-clock sleep).
    await vi.waitFor(() => {
      expect(insertSpy).toHaveBeenCalled()
    }, { timeout: 1000 })
  })

  it('M20 ColumnProfilePanel: performs zero getBoundingClientRect calls in render body under StrictMode', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const set = descriptor(1, { rowsRead: 10, rowsStored: 10, rowsAvailable: 10 })
    const tabDoc = f.documents.create('q.sql', 'SELECT 1', 'master', 'c1')
    f.results.begin(tabDoc.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tabDoc.id, 'q1', { summary: summaryOf([set]) })
    const tabResults = f.results.getSnapshot()[tabDoc.id]! as TabResults
    const entry = tabResults.sets[0] as ResultSetEntry

    const measureSpy = vi.spyOn(profileMotionModule, 'measureCards')
    const playSpy = vi.spyOn(profileMotionModule, 'playCardMoves')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    const wb = {
      ...f,
      profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: () => {}, leave: () => {} }
    }
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, {
        workbench: wb as unknown as Workbench,
        children: createElement(ColumnProfilePanel, { tabId: tabDoc.id, tab: tabResults, shown: entry.key })
      })))
    })
    measureSpy.mockClear()
    playSpy.mockClear()
    await act(async () => { await f.settings.choose('queryResults.grid.columnProfileSelectedOnly', true) })
    // StrictMode runs render twice and layout effects once per commit (not per render pass).
    expect(measureSpy.mock.calls.length).toBeLessThanOrEqual(2)

    // Profile arrival / height changes refresh cached card coordinates without triggering FLIP animation.
    measureSpy.mockClear()
    playSpy.mockClear()
    await act(async () => { await f.settings.choose('queryResults.grid.columnProfileWidth', 320) })
    expect(measureSpy).toHaveBeenCalled()
    expect(playSpy).not.toHaveBeenCalled()
  })

  it('H36 SearchFilters, ObjectSearch & ExplorerPane: avoids ResizeObserver/reflow churn on fresh JSX options and narrows store selectors', async () => {
    let roCreates = 0, rectReads = 0
    const OrigRO = globalThis.ResizeObserver
    class CountingRO {
      constructor() { roCreates++ }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = CountingRO as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = OrigRO })
    const origRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      rectReads++
      return origRect.call(this)
    })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    const providers = new Set<'sqlserver'>(['sqlserver'])
    const noop = () => {}
    await act(async () => {
      root.render(createElement(SearchFilters, { id: 's', scope: 'all', types: [], onScope: noop, onTypes: noop, providers, options: createElement('div', null, 'Server 1') }))
    })
    roCreates = 0; rectReads = 0
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        root.render(createElement(SearchFilters, { id: 's', scope: 'all', types: [], onScope: noop, onTypes: noop, providers, options: createElement('div', null, `Server 1 (${i})`) }))
      })
    }
    expect(roCreates).toBe(0)
    expect(rectReads).toBe(0)

    // ObjectSearch and ExplorerPane mount cleanly with narrowed selectors.
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const docId = f.objectSearch.open('c1')!
    const host2 = document.createElement('div')
    document.body.append(host2)
    const root2 = createRoot(host2)
    cleanups.push(() => act(() => root2.unmount()))
    const emptyTheme = { active: { colors: {} } }
    const emptyDetails = { hidden: true, size: 0.4, loading: false }
    const wb2 = {
      ...f,
      theme: { getSnapshot: () => emptyTheme, subscribe: () => () => {}, accent: () => undefined },
      searchDetails: { getSnapshot: () => emptyDetails, subscribe: () => () => {}, clear: () => {}, follow: () => {}, show: () => {}, hide: () => {}, toggle: () => {}, setSize: () => {} }
    }
    await act(async () => {
      root2.render(createElement(WorkbenchProvider, {
        workbench: wb2 as unknown as Workbench,
        children: [createElement(ObjectSearch, { key: 'os', documentId: docId }), createElement(ExplorerPane, { key: 'ep' })]
      }))
    })
    expect(host2.querySelector(`[data-object-search="${docId}"]`)).not.toBeNull()
    expect(host2.querySelector('.explorer-footer')).not.toBeNull()
  })

  it('H38 ActivityMonitor: 1 s clock ticks in ActivityStateBadge leaf without re-rendering ActivityMonitor or charts while paused', async () => {
    vi.useFakeTimers()
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const docId = f.activity.open('c1')
    f.activity.togglePause(docId)

    const tileSpy = vi.spyOn(tilesModule, 'tileReadings')
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    const wb = { ...f, theme: { getSnapshot: () => ({ active: { colors: {} } }), subscribe: () => () => {}, accent: () => undefined } }
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb as unknown as Workbench,
        children: createElement(ActivityMonitor, { documentId: docId })
      }))
    })
    tileSpy.mockClear()
    stringifySpy.mockClear()
    for (let i = 0; i < 5; i++) await act(async () => { vi.advanceTimersByTime(1000) })
    expect(tileSpy).not.toHaveBeenCalled()
    expect(stringifySpy).not.toHaveBeenCalled()
    expect(host.querySelector('.stale-badge')).not.toBeNull()
  })

  it.each(['tabs', 'stacked'] as const)('pauses %s Results when its owner hides and resumes without a resize', async layout => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const tab = f.documents.create('q.sql', 'SELECT 1', 'master', 'c1')
    await f.settings.update({ 'queryResults.grid.layout': layout })
    f.output.show(tab.id)
    cleanups.push(f.output.mount(tab.id, document))
    const set = descriptor(1)
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const plans = {}, retained = { entries: [] }
    const wb = { ...f, retainedPlans: { subscribe: () => () => {}, getSnapshot: () => retained },
      queryPlans: { subscribe: () => () => {}, getSnapshot: () => plans } }
    const host = document.body.appendChild(document.createElement('div'))
    if (layout === 'stacked') {
      const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('rs-stack') ? 400 : 0
      })
      cleanups.push(() => height.mockRestore())
    }
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb as unknown as Workbench,
        children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} }) }))
    })
    const grid = host.querySelector<HTMLElement>('[data-result-grid]')!
    expect(grid).toBeTruthy()
    act(() => { grid.focus() })
    const entry = f.results.getSnapshot()[tab.id].sets[0]
    expect(f.results.viewState(tab.id).profiled).toEqual({ entry: entry.key, ordinal: 1 })
    const change = (onScreen: boolean) => act(() => { f.workspace.switchTo(onScreen ? 'sql' : 'ssis') })
    change(false)
    act(() => { f.results.selectAll(tab.id, entry.key) })
    const summary = f.resultClient.handle(1)!.selectionStats
    expect(summary).not.toHaveBeenCalled()
    change(true)
    expect(summary).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-result-grid]')).toBe(grid)
    act(() => { f.output.show(tab.id, 'messages') })
    change(false)
    change(true)
    expect(summary).toHaveBeenCalledTimes(1)
    act(() => { f.output.show(tab.id, 'results') })
    expect(summary).toHaveBeenCalledTimes(2)
    await act(async () => { f.results.begin(tab.id, 'q2') })
    expect(f.results.viewState(tab.id).profiled?.ordinal).toBe(1)
    const next = descriptor(2, { index: 0 })
    await act(async () => {
      f.resultClient.emit('q2', { type: 'resultSet.opened', descriptor: next })
      await f.results.finish(tab.id, 'q2', { summary: summaryOf([next]) })
    })
    const replacement = f.results.getSnapshot()[tab.id].sets[0]
    expect(f.results.viewState(tab.id).profiled?.entry).toBe(replacement.key)
    act(() => { f.results.removeEntry(tab.id, replacement.key) })
    expect(f.results.viewState(tab.id).profiled).toBeUndefined()
  })

  function outputFixture(width: number, count = 1) {
    const original = globalThis.ResizeObserver
    let resize: () => void
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element.classList.contains('output-content')) resize = () => this.callback([], this as unknown as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = original })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('output-content') ? width : 0
    })

    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('resize.sql', 'SELECT 1', 'master')
    f.documents.activate(tab.id)
    f.results.begin(tab.id, 'resize')
    void f.results.finish(tab.id, 'resize', { summary: summaryOf(Array.from({ length: count }, (_, i) => descriptor(i + 1, { index: i }))) })
    cleanups.push(f.output.mount(tab.id, document))
    f.output.show(tab.id, 'results')
    const emptyRetained = { entries: [] }, emptyPlans = {}
    const wb = {
      ...f,
      profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: () => {}, leave: () => {} },
      retainedPlans: { subscribe: () => () => {}, getSnapshot: () => emptyRetained },
      queryPlans: { subscribe: () => () => {}, getSnapshot: () => emptyPlans }
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => { root.unmount(); host.remove() }))
    const rendered = vi.fn()
    act(() => root.render(createElement(Profiler, { id: 'output', onRender: rendered }, createElement(WorkbenchProvider, {
      workbench: wb as unknown as Workbench,
      children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} })
    }))))
    return {
      host, rendered, f, tab,
      setWidth(next: number) { act(() => { width = next; resize() }) },
      async command(id: 'output.pivot' | 'output.toggleColumnProfile' | 'output.toggleCellPreview') {
        await act(async () => { await f.commands.execute(id, { tabId: tab.id, outputQueryId: 'resize' }, 'toolbar') })
      }
    }
  }

  it('OutputPane skips width-only renders until a panel crosses the fold', async () => {
    const { host, command, setWidth, rendered } = outputFixture(1200, 42)
    for (const pivot of [false, true]) {
      if (pivot) {
        await command('output.pivot')
        expect(host.querySelector('.pivot-panel')).not.toBeNull()
      }
      rendered.mockClear()
      for (let i = 0; i < 100; i++) setWidth(900 + i)
      expect(rendered).not.toHaveBeenCalled()
    }
    setWidth(439)
    expect(host.querySelector('.results-folded')).not.toBeNull()
    rendered.mockClear()
    setWidth(400)
    expect(rendered).not.toHaveBeenCalled()
    setWidth(440)
    expect(host.querySelector('.results-folded')).toBeNull()
    expect(host.querySelector('.pivot-panel')).not.toBeNull()
  })

  it('OutputPane shows the requested folded panel, including repeat Pivot and grid interaction in Profile', async () => {
    const { host, command, setWidth } = outputFixture(600)
    const dialog = () => host.querySelector('[role="dialog"]')?.getAttribute('aria-label')
    await command('output.toggleColumnProfile')
    expect(host.querySelector('.column-profile')).not.toBeNull()
    expect(dialog()).toBeUndefined()
    await command('output.pivot')
    expect(dialog()).toBe('Pivot')
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Show Pivot"]')!.click())
    expect(dialog()).toBeUndefined()
    setWidth(400)
    await command('output.pivot')
    expect(dialog()).toBe('Pivot')
    await command('output.toggleCellPreview')
    expect(dialog()).toBe('Cell Preview')
    // On, but folded away: the toggle opens it rather than turning it off unseen.
    await command('output.toggleColumnProfile')
    expect(dialog()).toBe('Column Profile')
    setWidth(600)
    const grid = host.querySelector<HTMLElement>('[data-result-grid]')!
    act(() => {
      grid.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      grid.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    expect(dialog()).toBe('Column Profile')
    const peer = document.createElement('div')
    peer.dataset.resultGrid = ''
    host.append(peer)
    act(() => { peer.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(dialog()).toBeUndefined()
    setWidth(1200)
    setWidth(400)
    expect(dialog()).toBeUndefined()
  })

  it('presses a folded panel\'s tool only while the panel is open, and opens and closes it with one click each', async () => {
    const { host, command, f, tab } = outputFixture(400)
    await command('output.toggleCellPreview')
    await command('output.toggleColumnProfile')
    await command('output.pivot')
    const names = { 'Column Profile': 'Column Profile', 'Cell Preview Panel': 'Cell Preview', 'Pivot Results': 'Pivot' }
    const tool = (name: string) => host.querySelector<HTMLButtonElement>(`[aria-label="Results tools"] button[aria-label="${name}"]`)!
    const pressed = () => Object.keys(names).filter(name => tool(name).getAttribute('aria-pressed') === 'true')
    const checked = () => ['output.toggleColumnProfile', 'output.toggleCellPreview'].filter(id => f.commands.isToggled(id as 'output.toggleColumnProfile', { tabId: tab.id }))
    const dialog = () => host.querySelector('[role="dialog"]')?.getAttribute('aria-label')
    // Drawn between the press and the click, as in the app.
    const press = async (target: HTMLElement) => {
      await act(async () => { target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })) })
      await act(async () => { target.click() })
    }
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect([dialog(), pressed(), checked()]).toEqual([undefined, [], []])
    expect(f.context.getState()).toMatchObject({ resultsColumnProfile: false, resultsCellPreview: false })
    for (const [name, panel] of Object.entries(names)) {
      await press(tool(name))
      expect([dialog(), pressed()], name).toEqual([panel, [name]])
    }
    // The press alone does not dismiss the panel its own button shows, or the click would only open it again.
    await press(tool('Cell Preview Panel'))
    expect(pressed()).toEqual(['Cell Preview Panel'])
    await press(tool('Cell Preview Panel'))
    expect([dialog(), f.output.get(tab.id).grid?.cellPreview]).toEqual([undefined, false])
    await press(tool('Pivot Results'))
    await press(tool('Pivot Results'))
    // The one panel left fits beside the grid, where it shows without a press.
    expect([dialog(), pressed(), checked()]).toEqual([undefined, ['Column Profile'], ['output.toggleColumnProfile']])
    await press(tool('Column Profile'))
    expect(f.output.get(tab.id).grid?.columnProfile).toBe(false)
  })

  it.each([['More Results Tools', 'menu-layer'], ['the palette', 'quick-input']])('turns an open folded panel off from %s, which shows it checked', async (route, surface) => {
    const { host, command, f, tab } = outputFixture(400)
    await command('output.toggleCellPreview')
    await command('output.toggleColumnProfile')
    const dialog = () => host.querySelector('[role="dialog"]')?.getAttribute('aria-label')
    const more = host.querySelector<HTMLButtonElement>('button[aria-label="More Results Tools"]')!
    const layer = document.body.appendChild(document.createElement('div')), item = layer.appendChild(document.createElement('button'))
    layer.className = surface
    cleanups.push(() => layer.remove())
    const rail = { 'Column Profile': 'output.toggleColumnProfile', 'Cell Preview': 'output.toggleCellPreview' } as const
    for (const [name, id] of Object.entries(rail)) {
      if (dialog() !== name) await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="Show ${name}"]`)?.click() })
      if (route === 'More Results Tools') await act(async () => { more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); more.focus() })
      await act(async () => { item.focus() })
      expect([name, f.commands.isToggled(id, { tabId: tab.id })]).toEqual([name, true])
      await command(id)
      expect([name, f.commands.isToggled(id, { tabId: tab.id })]).toEqual([name, false])
      // With one panel off, the other fits beside this grid.
      if (name === 'Column Profile') await command(id)
    }
    expect(f.output.get(tab.id).grid).toMatchObject({ cellPreview: false })
  })

  it('gives the grid the focus when the side panel that has it closes, and leaves a focus chosen since', async () => {
    const { host, command, f, tab } = outputFixture(1600)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
    HTMLElement.prototype.checkVisibility ??= () => true
    const close = async (name: string, meanwhile?: () => void) => {
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="Close ${name}"]`)!
      await act(async () => { button.focus(); button.click(); meanwhile?.() })
      expect(host.querySelector(`button[aria-label="Close ${name}"]`)).toBeNull()
    }
    for (const [name, open] of [['Column Profile', 'output.toggleColumnProfile'], ['Pivot', 'output.pivot']] as const) {
      await command(open)
      await close(name)
      expect(document.activeElement?.hasAttribute('data-result-grid'), name).toBe(true)
    }
    await command('output.pivot')
    const messages = host.querySelector<HTMLElement>('[data-output-tab="messages"]')!
    await close('Pivot', () => messages.focus())
    expect(document.activeElement).toBe(messages)
    // Stacked grids get it a frame later, when they have been scrolled to: an editor focused before then keeps it.
    act(() => { f.output.setGridSetting(tab.id, 'layout', 'stacked') })
    const frames: FrameRequestCallback[] = []
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    const run = () => act(async () => { for (let i = 0; i < 30 && frames.length; i++) for (const callback of frames.splice(0)) callback(0) })
    try {
      await command('output.pivot')
      await close('Pivot')
      const editor = document.body.appendChild(document.createElement('textarea'))
      cleanups.push(() => editor.remove())
      editor.focus()
      await run()
      expect(document.activeElement).toBe(editor)
      await command('output.pivot')
      await close('Pivot')
      await run()
      // Without a layout the stack draws no grid, so the view's tab stands in for it.
      expect(document.activeElement).toBe(host.querySelector('[data-output-tab="results"]'))
    } finally { request.mockRestore() }
  })

  it('OutputPane applies quick toggles locally and lets a later Pivot take the folded panel', async () => {
    const { host, f, tab } = outputFixture(340)
    const dialog = () => host.querySelector('[role="dialog"]')?.getAttribute('aria-label')
    const toggle = () => f.commands.execute('output.toggleColumnProfile', { tabId: tab.id }, 'toolbar')
    await act(async () => { await f.settings.choose('queryResults.grid.columnProfile', true) })
    const update = vi.spyOn(f.settings, 'update')
    await act(async () => { await Promise.all([toggle(), toggle()]) })
    expect(dialog()).toBe('Column Profile')
    await act(async () => { await toggle() })
    expect(dialog()).toBeUndefined()
    await act(async () => {
      const opening = toggle()
      f.pivot.open(tab.id)
      await opening
    })
    expect(dialog()).toBe('Pivot')
    expect(update).not.toHaveBeenCalled()
  })

  it('M30 OutputPane: 1 s elapsed ticker runs inside RunSummaryView without re-rendering OutputPane root while running', async () => {
    vi.useFakeTimers()
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const tab = f.documents.create('q.sql', 'SELECT 1', 'master', 'c1')
    f.output.show(tab.id)
    cleanups.push(f.output.mount(tab.id, document))
    f.results.begin(tab.id, 'q1')

    const summarySpy = vi.spyOn(resultsServiceModule, 'isSummaryActive')
    const emptyRetained = { entries: [] }, emptyPlans = {}
    const wb = {
      ...f,
      retainedPlans: { subscribe: () => () => {}, getSnapshot: () => emptyRetained },
      queryPlans: { subscribe: () => () => {}, getSnapshot: () => emptyPlans }
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb as unknown as Workbench,
        children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} })
      }))
    })
    summarySpy.mockClear()
    for (let i = 0; i < 5; i++) await act(async () => { vi.advanceTimersByTime(1000) })
    expect(summarySpy).not.toHaveBeenCalled()
    expect(host.querySelector('.output-status')?.textContent).toContain('00:00:05')
  })

  /** The query popout `pop-1` of the fixture's editor groups. */
  async function mountPopout(f: ReturnType<typeof workbenchFixture>, title: QueryPopoutRecord['title'] = () => {}): Promise<HTMLElement> {
    const status = new EditorStatusService()
    const record: QueryPopoutRecord = {
      id: 'pop-1',
      name: 'pop-1',
      window,
      root: document.body,
      status,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      keptSize: { width: new KeptLength(800, 800, 16, 80), height: new KeptLength(600, 600, 16, 80) },
      title,
      dispose: () => {}
    }
    const controller = {
      activateWindow: vi.fn(),
      moveWindowToMain: vi.fn(),
      clearExternalDragGuides: vi.fn()
    } as unknown as EditorAreaController

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    const emptyTheme = { active: { colors: {} } }
    const wbPop = { ...f, theme: { getSnapshot: () => emptyTheme, subscribe: () => () => {}, accent: () => undefined } }
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wbPop as unknown as Workbench,
        children: createElement(QueryPopoutWindow, { record, controller })
      }))
    })
    return host
  }

  it('M35 QueryPopoutWindow: ignores unrelated document, query, and connection changes outside this popout\'s active tab', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    f.connect(connectionInfo('c2'))
    const mainTab = f.documents.create('Main.sql', 'SELECT 1', 'master', 'c1')
    const popoutTab = f.documents.create('Popout.sql', 'SELECT 2', 'master', 'c2')
    f.editorGroups.update({
      activeGroup: 'g-main',
      groups: [
        { id: 'g-main', documents: [mainTab.id], active: mainTab.id },
        { id: 'g-pop', windowId: 'pop-1', activeInWindow: true, documents: [popoutTab.id], active: popoutTab.id }
      ]
    })

    const appearanceSpy = vi.spyOn(statusBarAppearanceModule, 'statusBarAppearance')
    const titleSpy = vi.fn()
    await mountPopout(f, titleSpy)
    expect(titleSpy).toHaveBeenLastCalledWith('Popout.sql — Varia SQL Manager')
    appearanceSpy.mockClear()

    // Unrelated updates on mainTab / c3 must NOT re-render QueryPopoutWindow.
    await act(async () => { f.documents.rename(mainTab.id, 'MainRenamed.sql') })
    await act(async () => { f.connect(connectionInfo('c3')) })
    expect(appearanceSpy).not.toHaveBeenCalled()

    // Updating the popout's own tab DOES update the popout title reactively.
    await act(async () => { f.documents.rename(popoutTab.id, 'PopoutRenamed.sql') })
    expect(appearanceSpy).toHaveBeenCalledTimes(1)
    expect(titleSpy).toHaveBeenLastCalledWith('PopoutRenamed.sql — Varia SQL Manager')

    // Updating a status-bar field (e.g., database via rehome) on the popout's active single connection DOES propagate.
    appearanceSpy.mockClear()
    await act(async () => { f.connections.rehome(new Set(['c2']), 'master', 'SalesDb') })
    expect(appearanceSpy).toHaveBeenCalledTimes(1)
    expect((appearanceSpy.mock.calls[0][1] as { database?: string } | undefined)?.database).toBe('SalesDb')
  })

  it("gives a query popout's status bar the backend's severity, and its bell's focus to the query", async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.api.push(readyBackend(1))
    const tab = f.documents.create('Popout.sql', 'SELECT 1', 'master')
    f.editorGroups.update({ activeGroup: 'g-pop', groups: [{ id: 'g-pop', windowId: 'pop-1', activeInWindow: true, documents: [tab.id], active: tab.id }] })
    const host = await mountPopout(f), state = () => host.querySelector('.query-popout-footer')?.getAttribute('data-state')
    expect(state()).toBe('disconnected')
    await act(async () => { f.api.push({ status: 'unresponsive', generation: 1, silentMs: 15_000 }) })
    expect(state()).toBe('warning')
    await act(async () => { f.api.push({ status: 'failed', reason: 'crashLoop', message: 'Stopped.', details: '' }) })
    expect(state()).toBe('error')
    await act(async () => { f.api.push(readyBackend(2)) })
    expect(state()).toBe('disconnected')

    const focusActive = vi.spyOn(f.documents, 'focusActive').mockImplementation(() => {})
    let toast = 0
    act(() => { toast = f.notifications.notify({ severity: 'info', message: 'Info.' })! })
    act(() => { host.querySelector<HTMLButtonElement>('.notification-bell')!.focus() })
    await act(async () => { f.notifications.dismiss(toast) })
    expect(focusActive).toHaveBeenCalledOnce()
  })
})
