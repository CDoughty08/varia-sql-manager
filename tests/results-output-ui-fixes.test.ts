// @vitest-environment happy-dom
// Regression checks for Batch 3 (0.13.3 Minor: Results grid & filters, Output pane & comparison):
// UI-125, UI-138, UI-140, UI-152, UI-175, UI-176, UI-190, UI-192, UI-219, UI-220, UI-223, UI-251, UI-252, UI-264, UI-279, UI-318.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { MessageEntry, ResultDescriptor } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { GridView } from '../src/renderer/src/grid/GridView'
import GridShell from '../src/renderer/src/grid/GridShell'
import { gridLimits } from '../src/renderer/src/grid/constants'
import ComparisonToolbar from '../src/renderer/src/results/ComparisonToolbar'
import type { CompareInfo } from '../src/renderer/src/results/CompareService'
import MessagesView from '../src/renderer/src/results/MessagesView'
import OperationStrip from '../src/renderer/src/results/OperationStrip'
import OutputPane from '../src/renderer/src/results/OutputPane'
import ResultsToolbar from '../src/renderer/src/results/ResultsToolbar'
import type { ResultHandle, RowWindow } from '../src/renderer/src/results/ResultClient'
import type { GridViewState, ResultSetEntry } from '../src/renderer/src/results/ResultsService'
import ClientStatisticsPane from '../src/renderer/src/statistics/ClientStatisticsPane'
import { descriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.useRealTimers()
})

function mountIn(workbench: Workbench, node: ReturnType<typeof createElement>) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: node })) })
  const unmount = () => { act(() => root.unmount()); host.remove() }
  cleanups.push(unmount)
  return { host, unmount }
}

describe('UI-125: ComparisonToolbar unchanged hidden count', () => {
  it('shows "(1 hidden)" when one unchanged row stays visible by collation, and omits "(hidden)" when 0 are hidden', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const entry: ResultSetEntry = {
      key: 'e-diff',
      ordinal: 1,
      number: 3,
      descriptor: descriptor(3, { kind: 'diff', rowsStored: 4, rowsAvailable: 4 }),
      handle: {
        key: { generation: 1, resultId: 3 },
        subscribe: () => () => {},
        getSnapshot: () => ({ state: 'complete', rowsStored: 4, rowsAvailable: 4, rowsRead: 4, bytesStored: 0, truncatedCells: 0, incomplete: false })
      } as unknown as ResultHandle
    }
    const baseInfo: CompareInfo = {
      left: 'e1', right: 'e2', leftNumber: 1, rightNumber: 2,
      match: { mode: 'auto', columns: ['Id'] }, context: 0, layout: 'unified',
      pairs: 2, columnChanges: [], exact: false,
      same: 2, changed: 1, added: 1, removed: 0, storedRows: 4, soft: 1,
      leftOnly: [], rightOnly: [], approximate: false, repeated: 0,
      possible: 0, possibleSkipped: false, nothingPaired: false, trailingHidden: 1,
      overview: [], units: 2, leftRows: 3, rightRows: 4
    }
    const { host } = mountIn(f as unknown as Workbench, createElement(ComparisonToolbar, {
      tabId: 't1', entry, info: baseInfo,
      sources: [{ name: 'Result 1', entry: 'e1' }, { name: 'Result 2', entry: 'e2' }],
      goTo: () => {}
    }))
    const unchanged = host.querySelector('.rg-compare-count')!
    expect(unchanged.textContent).toBe('2 unchanged (1 hidden)')

    // When all unchanged rows stay in view (0 hidden), omit the "(hidden)" suffix.
    const allShownInfo: CompareInfo = { ...baseInfo, same: 1, changed: 0, added: 0, removed: 0, storedRows: 1 }
    const { host: host2 } = mountIn(f as unknown as Workbench, createElement(ComparisonToolbar, {
      tabId: 't1', entry: { ...entry, descriptor: descriptor(3, { kind: 'diff', rowsStored: 1, rowsAvailable: 1 }) },
      info: allShownInfo,
      sources: [{ name: 'Result 1', entry: 'e1' }, { name: 'Result 2', entry: 'e2' }],
      goTo: () => {}
    }))
    expect(host2.querySelector('.rg-compare-count')!.textContent).toBe('1 unchanged')
  })
})

describe('UI-138: Full Messages tab jumps to first error once on a finished run', () => {
  it('scrolls to the first error on first visit, keeps user position on return, and follows tail while running', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('q.sql', 'SELECT 1', 'master').id
    const messages: MessageEntry[] = [
      ...Array.from({ length: 20 }, (_, i) => ({ text: `Message ${i + 1}`, kind: 'server' as const })),
      { text: 'Msg 50000, Level 16\nBoom first error', kind: 'error' as const },
      { text: 'Msg 50000, Level 16\nSecond error', kind: 'error' as const }
    ]
    // 1. Running tab follows bottom without jumping to first error yet.
    act(() => { f.results.begin(tabId, 'q-run') })
    const runningTab = { ...f.results.getSnapshot()[tabId], messages }
    const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return 600 } })
    cleanups.push(() => {
      if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight
    })
    const runMount = mountIn(f as unknown as Workbench, createElement(MessagesView, { tabId, tab: runningTab, visible: true, name: 'q.sql' }))
    const runLog = runMount.host.querySelector<HTMLElement>('[data-output-view="messages"]')!
    expect(runLog.scrollTop).toBe(600)
    runMount.unmount()

    // 2. Finished run with errors (first visit after completion): DOM fallback scrolls to the first error once, then preserves scroll on remount.
    act(() => {
      f.results.begin(tabId, 'q-done')
      f.results.finish(tabId, 'q-done', { summary: summaryOf([descriptor(1)], { status: 'completedWithErrors', messages }) })
    })
    const finishedTab = f.results.getSnapshot()[tabId]
    // Give each rendered message line a realistic viewport-relative rect (index * 24 - parent.scrollTop).
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    const restoreRect = () => { HTMLElement.prototype.getBoundingClientRect = originalRect }
    cleanups.push(restoreRect)
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains('message-entry')) {
        const index = [...(this.parentElement?.children ?? [])].indexOf(this)
        return new DOMRect(0, index * 24 - (this.parentElement?.scrollTop ?? 0), 500, 24)
      }
      return new DOMRect(0, 0, 500, 200)
    }
    act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(MessagesView, { tabId, tab: finishedTab, visible: true, name: 'q.sql' }) }))
    })
    const log = host.querySelector<HTMLElement>('[data-output-view="messages"]')!
    expect(log.scrollTop).toBe(20 * 24)

    // User scrolls back to the top (Message 1), switches away (unmount), and returns: place is kept.
    log.scrollTop = 0
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement('div') })) })
    act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(MessagesView, { tabId, tab: finishedTab, visible: true, name: 'q.sql' }) }))
    })
    const logAgain = host.querySelector<HTMLElement>('[data-output-view="messages"]')!
    expect(logAgain.scrollTop).toBe(0)
  })
})

describe('UI-140 & UI-318: CSS rules for narrow Messages error mark and SSIS active output tab', () => {
  const css = readFileSync(resolve('src/renderer/src/styles.css'), 'utf8')

  it('UI-140: keeps .error-count visible under 800 px as a corner mark with higher specificity than normal and forced-colors overrides', () => {
    const narrowBlock = /@container results-panel \(width < 800px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
    expect(narrowBlock).toContain('.output-views .badge:not(.error-count) { display: none; }')
    // Must outrank `.output-toolbar .badge.error-count` (specificity 0,3,0) later in styles.css.
    expect(narrowBlock).toContain('.output-toolbar > .output-views .badge.error-count')
    expect(narrowBlock).toContain('position: absolute')
    // Forced-colors active dot override must appear AFTER the active-tab `:not(...)` reset and outrank its (0,5,1) specificity.
    const activeResetAt = css.indexOf('background-color: transparent !important; border-color: currentColor !important')
    const narrowForcedAt = css.indexOf('.output-panel .output-toolbar > .output-views button.active .badge.error-count')
    expect(activeResetAt).toBeGreaterThan(0)
    expect(narrowForcedAt).toBeGreaterThan(activeResetAt)
  })

  it('UI-318: matches .ssis-dock-tab.is-active and its hover rule to .output-views button.active tokens', () => {
    expect(css).toContain('.ssis-dock-tab.is-active { background: var(--varia-list-inactiveSelectionBackground); color: var(--varia-panelTitle-activeForeground); border-color: transparent; font-weight: 600; transition: none; }')
    expect(css).toMatch(/button\.ssis-dock-tab\.is-active:hover:not\(:disabled\)\s*\{\s*background:\s*var\(--varia-list-inactiveSelectionBackground\);\s*color:\s*var\(--varia-panelTitle-activeForeground\);/)
  })
})

describe('UI-152: Expired BigQuery rerun strip tone and toolbar running status', () => {
  it('GridShell leaves out the error class and uses plain when expired.text is set', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const noopMount = () => () => {}
    const { host: expiredHost } = mountIn(f as unknown as Workbench, createElement(GridShell, {
      rootProps: {}, mountKey: 'k1', mount: noopMount,
      expired: { shown: true, label: 'Re-run…', run: () => {} }
    }))
    const expiredStrip = expiredHost.querySelector('.rg-strip')!
    expect(expiredStrip.classList.contains('error')).toBe(true)
    expect(expiredStrip.classList.contains('plain')).toBe(false)
    expect(expiredStrip.getAttribute('title')).toContain('BigQuery no longer keeps this result')

    const progressText = 'Running the query again in BigQuery: the result is replaced when it finishes.'
    const { host: rerunHost } = mountIn(f as unknown as Workbench, createElement(GridShell, {
      rootProps: {}, mountKey: 'k2', mount: noopMount,
      expired: { shown: true, text: progressText, label: 'Stop', run: () => {} }
    }))
    const rerunStrip = rerunHost.querySelector('.rg-strip')!
    expect(rerunStrip.classList.contains('error')).toBe(false)
    expect(rerunStrip.classList.contains('plain')).toBe(true)
    expect(rerunStrip.getAttribute('title')).toBe(progressText)
  })

  it('OutputPane RunSummaryView shows Executing while a non-pending rerun is running, and Completed while pending', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('bq.sql', 'SELECT 1', 'master').id
    const unmountOut = f.output.mount(tabId, document)
    cleanups.push(unmountOut)
    act(() => {
      f.results.begin(tabId, 'q1')
      f.results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1, { residence: 'remote', rowsRead: 100, rowsStored: 0, rowsAvailable: 100 })]) })
      f.output.show(tabId, 'results')
    })
    const key = f.results.getSnapshot()[tabId].sets[0].key
    const { host } = mountIn(f as unknown as Workbench, createElement(OutputPane, { tabId, name: 'bq.sql', cross: false, axis: 'below', activate: vi.fn() }))
    expect(host.querySelector('.run-outcome')?.textContent).toBe('Completed')

    // Pending rerun (cost prompt still open): toolbar still says Completed.
    act(() => {
      const snap = f.results.getSnapshot()
      const nextLoads = new Map([[key, { stopping: false, kind: 'rerun' as const, pending: true }]])
      ;(f.results as unknown as { publish: (s: unknown) => void }).publish({ ...snap, [tabId]: { ...snap[tabId], loads: nextLoads } })
    })
    expect(host.querySelector('.run-outcome')?.textContent).toBe('Completed')

    // Active rerun (prompt approved): toolbar shows Executing.
    act(() => {
      const snap = f.results.getSnapshot()
      const nextLoads = new Map([[key, { stopping: false, kind: 'rerun' as const, pending: false, startedAt: Date.now() }]])
      ;(f.results as unknown as { publish: (s: unknown) => void }).publish({ ...snap, [tabId]: { ...snap[tabId], loads: nextLoads } })
    })
    expect(host.querySelector('.run-outcome')?.textContent).toBe('Executing')
    expect(host.querySelector('.run-status')?.getAttribute('data-status')).toBe('running')
  })
})

describe('UI-175: Results search mode buttons keep focus in the search input', () => {
  it('returns focus to the search box when clicking Cells, Columns or Both', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('q.sql', 'SELECT 1', 'master').id
    act(() => {
      f.results.begin(tabId, 'q1')
      f.results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1)]) })
    })
    const { host } = mountIn(f as unknown as Workbench, createElement(ResultsToolbar, { tabId }))
    const input = host.querySelector<HTMLInputElement>('.results-search input')!
    const columnsBtn = host.querySelector<HTMLButtonElement>('[role="group"][aria-label="Search in"] button[aria-label="Columns"]')!
    const bothBtn = host.querySelector<HTMLButtonElement>('[role="group"][aria-label="Search in"] button[aria-label="Both"]')!
    expect(input).not.toBeNull()
    expect(columnsBtn).not.toBeNull()
    expect(bothBtn).not.toBeNull()

    columnsBtn.focus()
    act(() => { columnsBtn.click() })
    expect(document.activeElement).toBe(input)

    bothBtn.focus()
    act(() => { bothBtn.click() })
    expect(document.activeElement).toBe(input)
  })
})

describe('UI-176: Output progress focus restoration and non-repeated phase word', () => {
  it('omits the phase word in OperationStrip when it repeats the operation noun', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const ticket = f.results.operations.begin('t1', { kind: 'sort', target: 'Result 1', entry: 'e1', cancel: () => {} })
    // Show immediately by calling refused
    f.results.operations.refused('t1', 'e1')
    ticket.progress('sort', 60)
    const { host } = mountIn(f as unknown as Workbench, createElement(OperationStrip, { tabId: 't1' }))
    expect(host.querySelector('.op-what')?.textContent).toBe('Sorting Result 1')
    expect(host.querySelector('.op-phase')).toBeNull()
    expect(host.querySelector('.op-percent')?.textContent).toBe('60%')

    // A distinct phase word (e.g. "Reading keys") still shows.
    act(() => { ticket.progress('keys', 70) })
    expect(host.querySelector('.op-phase')?.textContent).toBe('Reading keys')
    act(() => { ticket.end('dropped') })
  })

  it('moves focus back to the output grid when Output progress or its popover Cancel unmounts while focused', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('q.sql', 'SELECT 1', 'master').id
    const unmountOut = f.output.mount(tabId, document)
    cleanups.push(unmountOut)
    // happy-dom has zero layout dimensions; give elements non-zero size so focusOutput's usable() check passes.
    const restoreDims = (['offsetWidth', 'offsetHeight'] as const).map(prop => {
      const prev = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop)
      Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get() { return 100 } })
      return () => { if (prev) Object.defineProperty(HTMLElement.prototype, prop, prev); else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop] }
    })
    cleanups.push(...restoreDims)
    act(() => {
      f.results.begin(tabId, 'q1')
      f.results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1)]) })
      f.output.show(tabId, 'results')
    })
    const entryKey = f.results.getSnapshot()[tabId].sets[0].key
    const ticket = f.results.operations.begin(tabId, { kind: 'sort', target: 'Result 1', entry: entryKey, cancel: () => {} })
    f.results.operations.refused(tabId, entryKey)
    const { host } = mountIn(f as unknown as Workbench, createElement(OutputPane, { tabId, name: 'q.sql', cross: false, axis: 'below', activate: vi.fn() }))
    const progressBtn = host.querySelector<HTMLButtonElement>('[data-output-progress]')!
    expect(progressBtn).not.toBeNull()
    // Open popover and focus Cancel inside it, then finish the sort.
    act(() => { progressBtn.click() })
    const cancelBtn = host.querySelector<HTMLButtonElement>('.output-progress button[aria-label^="Cancel"]')!
    expect(cancelBtn).not.toBeNull()
    cancelBtn.focus()
    expect(document.activeElement).toBe(cancelBtn)
    act(() => { ticket.end('dropped') })
    expect(host.querySelector('[data-output-progress]')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('[data-result-grid]'))

    // Also restore focus when the Output progress trigger button itself held focus.
    let ticket2!: ReturnType<typeof f.results.operations.begin>
    act(() => {
      ticket2 = f.results.operations.begin(tabId, { kind: 'sort', target: 'Result 1', entry: entryKey, cancel: () => {} })
      f.results.operations.refused(tabId, entryKey)
    })
    const progressBtn2 = host.querySelector<HTMLButtonElement>('[data-output-progress]')!
    progressBtn2.focus()
    expect(document.activeElement).toBe(progressBtn2)
    act(() => { ticket2.end('dropped') })
    expect(host.querySelector('[data-output-progress]')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('[data-result-grid]'))
  })
})

describe('UI-192: ClientStatisticsPane passes fillColumn for Definition', () => {
  it('stretches the Definition column via fillColumn (data-grow-columns on the grid)', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('q.sql', 'SELECT 1', 'master').id
    act(() => {
      f.queries.statistics.begin(tabId, 'q1', 'c1', 'master', false)
      f.queries.statistics.finish(tabId, 'q1', { status: 'completed', clientStatistics: { counters: { BytesSent: 10 }, collectionElapsedMs: 5 } } as never)
    })
    const { host } = mountIn(f as unknown as Workbench, createElement(ClientStatisticsPane, { tabId }))
    const grid = host.querySelector<HTMLElement>('[role="grid"]')!
    expect(grid).not.toBeNull()
    // GridView sets data-grow-columns whenever fillColumn is provided.
    expect(grid.hasAttribute('data-grow-columns')).toBe(true)
  })
})

describe('UI-219 & UI-220: Live grid header control room and first-measure paint hold', () => {
  function makeGrid(o: { growColumns?: boolean; onSort?: boolean; filterable?: ReadonlySet<number>; columns: readonly string[]; unsized?: boolean; measureDelay?: () => Promise<{ rows: number; widths: Uint16Array }> }) {
    const cols = o.columns.map(name => ({ name, dataType: 'nvarchar', wire: 'text' as const, nullable: true }))
    const snapshot = { rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns: cols,
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number): Promise<RowWindow> => ({ first, count: Math.min(count, 2), colStart: 0, colEnd: cols.length, text: Array(Math.min(count, 2) * cols.length).fill('x'), flags: new Uint8Array(Math.min(count, 2) * cols.length) }),
      peekWindow: () => undefined,
      prefetch: vi.fn(),
      measure: vi.fn(async (_f: number, _c: number, s: number, e: number) => o.measureDelay ? o.measureDelay() : { rows: 2, widths: Uint16Array.from({ length: e - s }, () => 3) })
    } as unknown as ResultHandle
    const desc: ResultDescriptor = { generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor
    const root = document.body.appendChild(document.createElement('div'))
    const scroller = root.appendChild(document.createElement('div'))
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: !o.unsized }
    const view = new GridView({
      root, scroller, handle, descriptor: desc, state, entry: 'live', resultNumber: 1, resultCount: 1,
      showTypes: false, growColumns: o.growColumns, platform: 'win32',
      ...o.onSort ? { onSort: () => {} } : {},
      ...o.filterable ? { onFilter: () => {}, filterable: o.filterable } : {},
      onSelection: () => {}, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: err => { throw err }
    })
    cleanups.push(() => { view.dispose(); root.remove() })
    return { root, state, view, handle }
  }

  it('UI-219: reserves sort and filter button width when measuring a live grid column', async () => {
    const plain = makeGrid({ growColumns: true, columns: ['Command', 'Status'], unsized: true })
    const sortableFiltered = makeGrid({ growColumns: true, onSort: true, filterable: new Set([0]), columns: ['Command', 'Status'], unsized: true })
    await new Promise(resolve => setImmediate(resolve))
    plain.view.invalidate()
    sortableFiltered.view.invalidate()
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    await new Promise(resolve => setImmediate(resolve))

    // Column 0 (sortable + filterable) gets +sortButtonWidth + funnelWidth over plain.
    expect(sortableFiltered.state.widths![0] - plain.state.widths![0]).toBe(gridLimits.sortButtonWidth + gridLimits.funnelWidth)
    // Column 1 (sortable only, not filterable) gets +sortButtonWidth over plain.
    expect(sortableFiltered.state.widths![1] - plain.state.widths![1]).toBe(gridLimits.sortButtonWidth)
  })

  it('UI-220: sets data-measuring while initial measurement is in flight and clears once measured or after measureRevealMs', async () => {
    let resolveMeasure!: (v: { rows: number; widths: Uint16Array }) => void
    const pending = new Promise<{ rows: number; widths: Uint16Array }>(resolve => { resolveMeasure = resolve })
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true, measureDelay: () => pending })
    grid.view.invalidate()
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    expect(grid.root.hasAttribute('data-measuring')).toBe(true)

    resolveMeasure({ rows: 2, widths: Uint16Array.from([4, 4]) })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    expect(grid.state.sized).toBe(true)
    expect(grid.root.hasAttribute('data-measuring')).toBe(false)

    // When measurement stalls beyond measureRevealMs, data-measuring clears so the grid still reveals.
    const stalled = makeGrid({ columns: ['a', 'b'], unsized: true, measureDelay: () => new Promise(() => {}) })
    stalled.view.invalidate()
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    expect(stalled.root.hasAttribute('data-measuring')).toBe(true)
    await new Promise(resolve => setTimeout(resolve, gridLimits.measureRevealMs + 30))
    expect(stalled.root.hasAttribute('data-measuring')).toBe(false)
  })
})
