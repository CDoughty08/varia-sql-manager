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
import { GrownGrid } from '../src/renderer/src/grid/LocalGrid'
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
import { stylesheetRules } from './fixtures/css-rules'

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

// The drawn results are in results-smoke.mjs (the mark in a narrow pane) and ssis-studio-smoke.mjs (the tabs' colours).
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

  it('UI-318: gives the active SSIS output tab, hovered or not, the colours of the active output tab', () => {
    const rules = stylesheetRules().filter(rule => !rule.at.length)
    const colours = (selector: string) => ['background', 'color'].map(property => rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value)
    const own = colours('.output-views button.active')
    expect(own.every(Boolean)).toBe(true)
    expect(colours('.ssis-dock-tab.is-active')).toEqual(own)
    expect(colours('button.ssis-dock-tab.is-active:hover:not(:disabled)')).toEqual(own)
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

  it('offers Stop in place of Re-run…, without saying that the query runs, while it is estimated and its cost prompt waits', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('bq.sql', 'SELECT 1', 'master').id
    cleanups.push(f.output.mount(tabId, document))
    act(() => {
      f.results.begin(tabId, 'q1')
      f.results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1, { residence: 'remote', rowsRead: 100, rowsStored: 0, rowsAvailable: 100 })]) })
      f.output.show(tabId, 'results')
    })
    const key = f.results.getSnapshot()[tabId].sets[0].key
    act(() => { f.results.markExpired(tabId, key) })
    const { host } = mountIn(f as unknown as Workbench, createElement(OutputPane, { tabId, name: 'bq.sql', cross: false, axis: 'below', activate: vi.fn() }))
    const button = () => host.querySelector<HTMLButtonElement>('.rg-strip-action')!
    await act(() => vi.waitFor(() => expect(button()?.textContent).toBe('Re-run…')))
    expect(button().hasAttribute('aria-disabled')).toBe(false)
    const stopLoad = vi.spyOn(f.results, 'stopLoad').mockImplementation(() => {})
    const before = button(), strip = () => host.querySelector('.rg-strip-text')!.textContent
    const pend = (stopping: boolean) => act(() => {
      const snap = f.results.getSnapshot()
      ;(f.results as unknown as { publish: (s: unknown) => void }).publish({ ...snap, [tabId]: { ...snap[tabId], loads: new Map([[key, { stopping, kind: 'rerun' as const, pending: true }]]) } })
    })
    pend(false)
    // The same element, so the focus stays on it.
    expect(button()).toBe(before)
    expect([button().textContent, button().hasAttribute('aria-disabled'), strip()]).toEqual(['Stop', false, 'Estimating the query before it runs again in BigQuery…'])
    act(() => button().click())
    expect(stopLoad).toHaveBeenCalledWith(tabId, key, expect.objectContaining({ pending: true }))
    pend(true)
    expect(strip()).toBe('Stopping the re-run: the result stays as it was.')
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
    expect(host.querySelector('.run-status')?.getAttribute('title')).toContain('100 rows')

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
    // Nothing of the run before it: its rows, batches, bytes and cost are not this one's.
    expect(host.querySelector('.run-status')?.getAttribute('title')).toMatch(/^Executing[^·]* · 00:00:0\d$/)
  })

  it('leaves the old run\'s servers, rows and bytes out of a multi-server summary while a result\'s query runs again', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tabId = f.documents.create('bq.sql', 'SELECT 1', 'master').id
    cleanups.push(f.output.mount(tabId, document))
    act(() => {
      f.results.begin(tabId, 'q1', undefined, { multi: { mode: 'fireAndForget', targets: [{ targetKey: 'a', connectionId: 'c', server: 's', database: 'd', provider: 'bigQuery' }] as never } })
      f.results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1, { residence: 'remote', rowsRead: 100, rowsStored: 0, rowsAvailable: 100 })]) })
      f.output.show(tabId, 'results')
    })
    const { host } = mountIn(f as unknown as Workbench, createElement(OutputPane, { tabId, name: 'bq.sql', cross: false, axis: 'below', activate: vi.fn() }))
    const said = () => host.querySelector('.run-status')?.getAttribute('title')
    expect(said()).toMatch(/server/)
    act(() => {
      const snap = f.results.getSnapshot()
      ;(f.results as unknown as { publish: (s: unknown) => void }).publish({ ...snap, [tabId]: { ...snap[tabId], loads: new Map([[snap[tabId].sets[0].key, { stopping: false, kind: 'rerun' as const, startedAt: Date.now() }]]) } })
    })
    expect(said()).toMatch(/^Executing · 00:00:0\d$/)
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
  it('gives the Definition column the room the others leave', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const width = 2_000
    for (const [name, value] of [['clientWidth', width], ['offsetWidth', width], ['clientHeight', 300]] as const) {
      const before = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)
      Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value })
      cleanups.push(() => { if (before) Object.defineProperty(HTMLElement.prototype, name, before); else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name] })
    }
    const tabId = f.documents.create('q.sql', 'SELECT 1', 'master').id
    act(() => {
      f.queries.statistics.begin(tabId, 'q1', 'c1', 'master', false)
      f.queries.statistics.finish(tabId, 'q1', { status: 'completed', clientStatistics: { counters: { BytesSent: 10 }, collectionElapsedMs: 5 } } as never)
    })
    const { host } = mountIn(f as unknown as Workbench, createElement(ClientStatisticsPane, { tabId }))
    expect(host.querySelector('[role="grid"]')).not.toBeNull()
    const state = f.queries.statistics.gridState(f.queries.statistics.getSnapshot()[tabId].at(-1)!)
    // Less than a row number column of the pane is left over.
    await vi.waitFor(() => {
      const total = state.widths!.reduce((sum, item) => sum + item, 0)
      expect(total).toBeGreaterThan(width - 100)
      expect(total).toBeLessThanOrEqual(width)
    })
    expect(state.widths!.at(-1)).toBe(Math.max(...state.widths!))
  })
})

describe('UI-219 & UI-220: Live grid header control room and first-measure paint hold', () => {
  function makeGrid(o: { growColumns?: boolean; onSort?: boolean; filterable?: ReadonlySet<number>; columns: readonly string[]; unsized?: boolean; rows?: number; complete?: boolean; transposed?: boolean; root?: HTMLElement; state?: GridViewState; measureDelay?: () => Promise<{ rows: number; widths: Uint16Array }> }) {
    const cols = o.columns.map(name => ({ name, dataType: 'nvarchar', wire: 'text' as const, nullable: true }))
    const snapshotOf = (rows: number) => ({ rowsRead: rows, rowsStored: rows, rowsAvailable: rows, bytesStored: 0, truncatedCells: 0, state: o.rows === undefined || o.complete ? 'complete' as const : 'open' as const, incomplete: false })
    let snapshot = snapshotOf(o.rows ?? 2), notify = () => {}
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns: cols,
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => { notify = listener; return () => {} },
      getWindow: async (first: number, count: number): Promise<RowWindow> => ({ first, count: Math.min(count, 2), colStart: 0, colEnd: cols.length, text: Array(Math.min(count, 2) * cols.length).fill('x'), flags: new Uint8Array(Math.min(count, 2) * cols.length) }),
      peekWindow: () => undefined,
      prefetch: vi.fn(),
      measure: vi.fn(async (_f: number, _c: number, s: number, e: number) => o.measureDelay ? o.measureDelay() : { rows: 2, widths: Uint16Array.from({ length: e - s }, () => 3) })
    } as unknown as ResultHandle
    const desc: ResultDescriptor = { generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor
    const root = o.root ?? document.body.appendChild(document.createElement('div'))
    if (o.root) root.replaceChildren()
    const scroller = root.appendChild(document.createElement('div'))
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    const state: GridViewState = o.state ?? { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: !o.unsized }
    const view = new GridView({
      root, scroller, handle, descriptor: desc, state, entry: 'live', resultNumber: 1, resultCount: 1,
      showTypes: false, growColumns: o.growColumns, platform: 'win32',
      ...o.transposed ? { transposed: true } : {},
      ...o.onSort ? { onSort: () => {} } : {},
      ...o.filterable ? { onFilter: () => {}, filterable: o.filterable } : {},
      onSelection: () => {}, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: err => { throw err }
    })
    cleanups.push(() => { view.dispose(); root.remove() })
    return { root, state, view, handle, arrive: (rows: number) => { snapshot = snapshotOf(rows); notify() } }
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

  const held = (grid: { root: HTMLElement }) => grid.root.getAttribute('data-measuring') === 'all'
  const rowsHeld = (grid: { root: HTMLElement }) => grid.root.getAttribute('data-measuring') === 'rows'
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
  const stalled = () => new Promise<never>(() => {})

  it('UI-220: hides the columns until they are measured, or for measureRevealMs at most', async () => {
    let resolveMeasure!: (v: { rows: number; widths: Uint16Array }) => void
    const pending = new Promise<{ rows: number; widths: Uint16Array }>(resolve => { resolveMeasure = resolve })
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true, measureDelay: () => pending })
    grid.view.invalidate()
    await vi.waitFor(() => expect(held(grid)).toBe(true))
    resolveMeasure({ rows: 2, widths: Uint16Array.from([4, 4]) })
    await vi.waitFor(() => expect(held(grid)).toBe(false))
    expect(grid.state.sized).toBe(true)

    const slow = makeGrid({ columns: ['a', 'b'], unsized: true, measureDelay: stalled })
    slow.view.invalidate()
    await vi.waitFor(() => expect(held(slow)).toBe(true))
    await vi.waitFor(() => expect(held(slow)).toBe(false))
    expect(slow.state.sized).toBe(false)
  })

  it('UI-220: gives the measurement its own limit when the first rows come late in the wait for them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, measureDelay: stalled })
    grid.view.invalidate()
    vi.advanceTimersByTime(20)
    expect(held(grid)).toBe(true)
    vi.advanceTimersByTime(gridLimits.measureRevealMs - 40)
    grid.arrive(2)
    vi.advanceTimersByTime(60)
    expect(held(grid)).toBe(true)
    vi.advanceTimersByTime(gridLimits.measureRevealMs)
    expect(held(grid)).toBe(false)
  })

  it('UI-220: never hides columns that have been on screen, whoever has them measured again', async () => {
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true })
    grid.view.invalidate()
    await vi.waitFor(() => expect(grid.state.sized && !held(grid)).toBe(true))
    await frame()
    let hidden = 0
    const watch = new MutationObserver(() => { hidden++ })
    // A value outgrew its column (LocalGrid's Refresh, a chart table's tick), and the new measure takes its time.
    vi.mocked(grid.handle.measure).mockImplementation(stalled)
    const measured = vi.mocked(grid.handle.measure).mock.calls.length
    watch.observe(grid.root, { attributes: true, attributeFilter: ['data-measuring'] })
    grid.state.sized = false
    grid.view.invalidate()
    await vi.waitFor(() => expect(vi.mocked(grid.handle.measure).mock.calls.length).toBeGreaterThan(measured))
    await frame()
    expect([hidden, held(grid)]).toEqual([0, false])
    // The same columns in a view built again.
    const again = makeGrid({ columns: ['a', 'b'], state: grid.state, measureDelay: stalled })
    again.view.invalidate()
    await vi.waitFor(() => expect(again.handle.measure).toHaveBeenCalled())
    await frame()
    expect(held(again)).toBe(false)
    watch.disconnect()
  })

  it('UI-220: shows the headers when the first rows are slow, then moves them once, with the rows', async () => {
    let answer!: (v: { rows: number; widths: Uint16Array }) => void
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, measureDelay: () => new Promise(resolve => { answer = resolve }) })
    grid.view.invalidate()
    await vi.waitFor(() => expect(held(grid)).toBe(true))
    await vi.waitFor(() => expect(held(grid)).toBe(false))
    expect(grid.state.columnsShown).toBeUndefined()
    grid.arrive(2)
    await vi.waitFor(() => expect(rowsHeld(grid)).toBe(true))
    answer({ rows: 2, widths: Uint16Array.from([30, 30]) })
    await vi.waitFor(() => expect(grid.root.hasAttribute('data-measuring')).toBe(false))
    expect(grid.state).toMatchObject({ sized: true, columnsShown: true })
  })

  // A live table's or data viewer's sample is complete, and may have no rows yet.
  it('UI-220: does not take an empty grid\'s columns for shown, and holds only its first rows until they are measured', async () => {
    const grid = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, complete: true, measureDelay: stalled })
    const seen: (string | null)[] = []
    const watch = new MutationObserver(() => seen.push(grid.root.getAttribute('data-measuring')))
    watch.observe(grid.root, { attributes: true, attributeFilter: ['data-measuring'] })
    cleanups.push(() => watch.disconnect())
    grid.view.invalidate()
    await frame()
    expect(grid.state.columnsShown).toBeUndefined()
    grid.arrive(2)
    await vi.waitFor(() => expect(rowsHeld(grid)).toBe(true))
    // At the limit the rows show at the widths there are; from then on nothing is held.
    await vi.waitFor(() => expect(grid.state.columnsShown).toBe(true))
    grid.view.invalidate()
    await frame()
    expect(seen).toEqual(['rows', null])
  })

  describe.each(['table', 'transposed'] as const)('headers seen before the first rows (%s)', orientation => {
    const transposed = orientation === 'transposed'
    /** A grid whose headers show over no rows, once the wait for them is over. */
    async function waited() {
      const grid = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, transposed, measureDelay: stalled })
      grid.view.invalidate()
      await vi.waitFor(() => expect(held(grid)).toBe(true))
      await vi.waitFor(() => expect(held(grid)).toBe(false))
      return grid
    }
    const holds = async (grid: { root: HTMLElement; view: GridView }) => {
      grid.view.invalidate()
      await vi.waitFor(() => expect(grid.root.hasAttribute('data-measuring')).toBe(true), { interval: 1 })
      return grid.root.getAttribute('data-measuring')
    }

    // A result that settles is drawn by a new view in the same shell: its few rows often come with the run's end.
    it('UI-220: stay when the first rows come with a new view in the same shell', async () => {
      const first = await waited()
      first.view.dispose()
      expect(await holds(makeGrid({ columns: ['a', 'b'], state: first.state, transposed, root: first.root, measureDelay: stalled }))).toBe('rows')
    })

    it('UI-220: wait with the rows in another shell (a query tab shown again, another group or window)', async () => {
      const first = await waited()
      first.view.dispose()
      expect(await holds(makeGrid({ columns: ['a', 'b'], state: first.state, transposed, measureDelay: stalled }))).toBe('all')
    })

    it('UI-220: wait with the rows that came while the grid was hidden, and show at once while there are none', async () => {
      const grid = await waited()
      grid.view.setVisible(false)
      grid.view.setVisible(true)
      await frame()
      expect(grid.root.hasAttribute('data-measuring')).toBe(false)
      grid.view.setVisible(false)
      grid.arrive(2)
      grid.view.setVisible(true)
      expect(await holds(grid)).toBe('all')
    })

    it('UI-220: wait with the rows when the grid is hidden while only the rows waited', async () => {
      const grid = await waited()
      grid.arrive(2)
      expect(await holds(grid)).toBe('rows')
      grid.view.setVisible(false)
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(held(grid)).toBe(true), { interval: 1 })
    })
  })

  it('UI-220: holds the headers of other columns under a state whose empty grid was shown', async () => {
    const first = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, complete: true })
    first.view.invalidate()
    await vi.waitFor(() => expect(first.state.waitedForRows).toBe(true))
    first.view.dispose()
    const other = makeGrid({ columns: ['a', 'b', 'c'], state: first.state, root: first.root, measureDelay: stalled })
    other.view.invalidate()
    await vi.waitFor(() => expect(held(other)).toBe(true))
  })

  it('UI-220: holds the headers of other columns while their own open result has no rows', async () => {
    const first = makeGrid({ columns: ['a', 'b'], unsized: true, rows: 0, complete: true })
    first.view.invalidate()
    await vi.waitFor(() => expect(first.state.waitedForRows).toBe(true))
    first.view.dispose()
    const other = makeGrid({ columns: ['a', 'b', 'c'], state: first.state, root: first.root, rows: 0, complete: false })
    other.view.invalidate()
    await vi.waitFor(() => expect(other.root.dataset.measuring).toBe('all'))
  })

  it('UI-220: holds other columns under a kept state, which have not been shown', async () => {
    const first = makeGrid({ columns: ['a', 'b'], unsized: true })
    first.view.invalidate()
    await vi.waitFor(() => expect(first.state).toMatchObject({ sized: true, columnsShown: true }))
    first.view.dispose()
    const other = makeGrid({ columns: ['a', 'b', 'c'], state: first.state, measureDelay: stalled })
    other.view.invalidate()
    await vi.waitFor(() => expect(held(other)).toBe(true))
  })

  describe('local tables', () => {
    const table = (columns: number, rows: number, text = 'a value much longer than its header') => ({ columns: Array.from({ length: columns }, (_, at) => ({ name: 'C' + at })), rows: Array.from({ length: rows }, () => Array.from({ length: columns }, () => text)) })
    /** Every distinct frame of a LocalGrid under one kept state: its headers' places, whether it draws rows, and what is hidden. */
    async function show(state: GridViewState, tables: readonly ReturnType<typeof table>[]): Promise<{ headers: string; rows: boolean; measuring: string | null }[][]> {
      for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(value)
      cleanups.push(() => vi.restoreAllMocks())
      const f = workbenchFixture()
      cleanups.push(f.dispose)
      const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
      cleanups.push(() => { act(() => root.unmount()); host.remove() })
      type Frames = { headers: string; rows: boolean; measuring: string | null }[]
      const steps: Frames[] = [], painted = GridView.prototype as unknown as { render(): void }, render = painted.render
      let frames: Frames = []
      vi.spyOn(painted, 'render').mockImplementation(function (this: GridView) {
        render.call(this)
        const headers = [...host.querySelectorAll<HTMLElement>('.rg-ch')].filter(header => header.style.display !== 'none').map(header => header.style.left + '/' + header.style.width).join(' ')
        const next = { headers, rows: !!host.querySelector('.rg-rows')?.textContent, measuring: host.querySelector('.rg')!.getAttribute('data-measuring') }
        if (JSON.stringify(next) !== JSON.stringify(frames.at(-1))) frames.push(next)
      })
      for (const data of tables) {
        steps.push(frames = [])
        act(() => { root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(GrownGrid, { table: data, state, label: 'Queries', preset: 'page' }) })) })
        for (let count = 0; count < 5; count++) await act(async () => { await frame() })
      }
      return steps
    }
    const fresh = (): GridViewState => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })

    it('UI-220: puts the columns at their fitted places in the frame that first draws rows in an empty grid', async () => {
      const state = fresh(), [empty, filled] = await show(state, [table(3, 0), table(3, 5)])
      expect(empty).toEqual([{ headers: expect.any(String), rows: false, measuring: null }])
      expect(filled).toEqual([{ headers: expect.any(String), rows: true, measuring: null }])
      expect(filled[0].headers).not.toBe(empty[0].headers)
      expect(state).toMatchObject({ sized: true, columnsShown: true })
    })

    it('UI-220: does so for other columns under the same state, and for rows that come back', async () => {
      const state = fresh(), [seven, eight, empty, back] = await show(state, [table(7, 5), table(8, 5), table(7, 0), table(7, 5)])
      for (const frames of [seven, eight, back]) expect(frames).toEqual([{ headers: expect.any(String), rows: true, measuring: null }])
      expect(empty.every(item => !item.rows && item.measuring === null)).toBe(true)
    })

    it('UI-220: moves the columns of a list with longer values with its rows, and never hides them', async () => {
      const [first, longer] = await show(fresh(), [table(3, 5, 'short'), table(3, 5, 'a value that has outgrown the first widths')])
      expect(first).toHaveLength(1)
      expect(longer).toEqual([{ headers: expect.any(String), rows: true, measuring: null }])
      expect(longer[0].headers).not.toBe(first[0].headers)
    })
  })
})
