// @vitest-environment happy-dom
// Regression checks for ComparisonToolbar held-off chips (H20), LocalGrid empty-filter overlay, truncation count &
// scroll reset (H58), and Set-backed local-filter lookups (H40).
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { QueryResult } from '../src/shared/contracts'
import { localTableLimits, type LocalTableData } from '../src/shared/results/local-table'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { GridView } from '../src/renderer/src/grid/GridView'
import GridShell from '../src/renderer/src/grid/GridShell'
import { LocalGrid, localGridText } from '../src/renderer/src/grid/LocalGrid'
import { keptRows, localFacet, withFilter, noFilters } from '../src/renderer/src/grid/local-filter'
import { outputTarget } from '../src/renderer/src/menus/targets'
import ComparisonToolbar from '../src/renderer/src/results/ComparisonToolbar'
import type { CompareInfo } from '../src/renderer/src/results/CompareService'
import type { ResultView } from '../src/renderer/src/results/ResultClient'
import { deferred } from './fixtures/documents'
import { descriptor } from './fixtures/results'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted = new Set<() => void>()
afterEach(() => {
  for (const unmount of mounted) unmount()
  mounted.clear()
  document.body.replaceChildren()
})

describe('ComparisonToolbar held-off chips (H20)', () => {
  it('marks diff kind chips aria-disabled with wait tooltip once a sort/filter operation shows, and pulses it on click', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const run = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(run.promise)
    const executed = f.queries.execute()
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    const diffDesc = descriptor(1, {
      kind: 'diff', rowsRead: 4, rowsStored: 4, rowsAvailable: 4,
      columns: [{ name: 'Id', dataType: 'int', wire: 'text', nullable: false }, { name: 'Change', dataType: 'int', wire: 'text', nullable: false, role: 'mark' }, { name: '', dataType: 'int', wire: 'text', nullable: false, role: 'tone' }]
    })
    f.resultClient.emit(queryId, { type: 'resultSet.opened', descriptor: diffDesc })
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, resultSets: [diffDesc] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0], handle = f.resultClient.handle(1)!
    const info: CompareInfo = {
      left: 'l', right: 'r', leftNumber: 1, rightNumber: 2, exact: false, context: -1, layout: 'unified',
      match: { mode: 'auto', columns: ['Id'] }, same: 1, changed: 1, added: 1, removed: 1, soft: 0, approximate: false,
      leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false, nothingPaired: false,
      columnChanges: [{ changed: 1, soft: 0 }], trailingHidden: 0, overview: [], units: 3, pairs: 1, leftRows: 3, rightRows: 3
    }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ComparisonToolbar, { tabId: tab.id, entry, info, sources: undefined, goTo: () => {} }) })))
    const addedChip = () => container.querySelector('[data-control="chip-added"]') as HTMLButtonElement
    expect(addedChip().getAttribute('aria-disabled')).toBeNull()
    // Begin a pending sort on the comparison grid: before the 300 ms delay, chip is not dimmed yet.
    const pending = deferred<ResultView>()
    vi.mocked(handle.sort).mockReturnValueOnce(pending.promise)
    act(() => { f.results.sortBy(tab.id, entry.key, 0, 'descending') })
    expect(addedChip().getAttribute('aria-disabled')).toBeNull()
    // Clicking while held refuses and immediately brings the operation up + pulses it, dimming the chip.
    act(() => { addedChip().click() })
    expect(addedChip().getAttribute('aria-disabled')).toBe('true')
    expect(addedChip().title).toContain('Waits until the sort or filter being built finishes')
    expect(f.results.operations.getSnapshot()[tab.id]?.items[0]?.pulse).toBe(1)
    // Settling the sort restores the chip to enabled.
    await act(async () => {
      pending.resolve({ ...handle, viewId: 1, base: handle, keys: [{ column: 0, descending: true, mode: 'value' }], filters: [], rows: 4, baseRows: 4, complete: true, approximate: false, close: vi.fn(async () => {}) } as unknown as ResultView)
      await Promise.resolve()
    })
    expect(addedChip().getAttribute('aria-disabled')).toBeNull()
  })
})

describe('LocalGrid empty-filter overlay, truncation count & scroll reset (H58)', () => {
  it('makes only the live empty overlay click-through while keeping gone overlays shielding dead grids', async () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const baseRule = css.split('\n').find(line => line.startsWith('.rg-overlay '))
    const emptyRule = css.split('\n').find(line => line.startsWith('.rg-overlay[data-empty]'))
    expect(baseRule).toBeDefined()
    expect(baseRule).not.toContain('pointer-events: none')
    expect(emptyRule).toBeDefined()
    expect(emptyRule).toContain('pointer-events: none')

    const f = workbenchFixture()
    mounted.add(f.dispose)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    const mount = () => () => {}
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(GridShell, { mountKey: 'gone-case', mount, rootProps: {}, gone: 'These results were released.', empty: 'No rows.' })
    })))
    const goneOverlay = container.querySelector('.rg-overlay') as HTMLElement
    expect(goneOverlay?.textContent).toBe('These results were released.')
    expect(goneOverlay?.hasAttribute('data-empty')).toBe(false)
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(GridShell, { mountKey: 'empty-case', mount, rootProps: {}, empty: 'No rows.' })
    })))
    const emptyOverlay = container.querySelector('.rg-overlay') as HTMLElement
    expect(emptyOverlay?.textContent).toBe('No rows.')
    expect(emptyOverlay?.hasAttribute('data-empty')).toBe(true)
  })

  it('keeps header funnels interactive on 0-row filter, preserves unfiltered truncation count, and resets scroll on filter', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    // Build a truncated table (> localTableLimits.rows) where column 0 has two values: 'A' and 'B'.
    const totalRows = localTableLimits.rows + 5
    const table: LocalTableData = {
      columns: [{ name: 'Group' }, { name: 'Val' }],
      rows: Array.from({ length: totalRows }, (_, i) => [i < 2 ? 'A' : 'B', String(i)])
    }
    const swapSpy = vi.spyOn(GridView.prototype, 'swap')
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    mounted.add(() => act(() => root.unmount()))
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(LocalGrid, { table, label: 'Items', preset: 'page', filterable: true }) })))
    const strip = () => container.querySelector('.rg-strip')?.textContent ?? ''
    expect(strip()).toBe('Showing the first 10,000 rows.')
    const gridEl = container.querySelector('.results-grid') as HTMLElement
    const liveOutput = () => outputTarget(gridEl)?.live
    expect(liveOutput()).toBeTruthy()
    // Open column 0's funnel and untick 'B' (keeping only 'A' = 2 rows).
    act(() => { liveOutput()!.filterColumn(0) })
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    const dialog = () => document.querySelector('form[role="dialog"]') as HTMLFormElement
    expect(dialog()).toBeTruthy()
    // Untick 'B' (first row by count) and submit OK.
    const optionB = [...dialog().querySelectorAll('[role="listbox"][aria-label="Values"] [role="option"]')].find(el => el.getAttribute('aria-label')?.startsWith('B (')) as HTMLElement
    expect(optionB).toBeTruthy()
    act(() => { optionB.click() })
    await act(async () => { (dialog().querySelector('button[type="submit"]') as HTMLButtonElement).click(); for (let i = 0; i < 6; i++) await Promise.resolve() })
    // Truncation notice MUST still say 10,000 rows (unfiltered bound count), NOT 2 rows.
    expect(strip()).toBe('Showing the first 10,000 rows.')
    // Filter swap MUST reset scroll to top: 0.
    expect(swapSpy).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.any(Function), { top: 0 })
    // Now filter column 1 to Is NULL (no NULLs exist -> 0 matching rows): overlay shows noneMatch, truncation still says 10,000, AND header funnel STILL opens!
    act(() => { liveOutput()!.filterColumn(1) })
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    const condSelect = dialog().querySelector('select[aria-label="Condition"]') as HTMLSelectElement
    act(() => {
      condSelect.value = 'null'
      condSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { (dialog().querySelector('button[type="submit"]') as HTMLButtonElement).click(); for (let i = 0; i < 6; i++) await Promise.resolve() })
    expect(container.querySelector('.rg-overlay')?.textContent).toBe(localGridText.noneMatch)
    expect(strip()).toBe('Showing the first 10,000 rows.')
    // Header funnel MUST still open while the empty-filter overlay is shown (empty != gone), and Clear Filters works.
    expect(liveOutput()!.filtered()).toBe(true)
    act(() => { liveOutput()!.filterColumn(0) })
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    expect(dialog()).toBeTruthy()
    act(() => { liveOutput()!.clearFilters() })
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    expect(container.querySelector('.rg-overlay')).toBeNull()
    swapSpy.mockRestore()
  })
})

describe('Set-backed local-filter lookups (H40)', () => {
  it('matches include, exclude, blanks, nonBlanks and multi-column facets identically with large value sets', () => {
    const table: LocalTableData = {
      columns: [{ name: 'k' }, { name: 'g' }],
      rows: [
        ...Array.from({ length: 2000 }, (_, i) => [`k${i}`, i % 2 === 0 ? 'even' : 'odd']),
        [null, 'blank'],
        ['', 'blank']
      ]
    }
    const wanted = Array.from({ length: 1000 }, (_, i) => `k${i * 2}`)
    let filters = withFilter(noFilters, 0, { values: wanted, blanks: false, exclude: false })
    expect(keptRows(table, filters)).toHaveLength(1000)
    expect(localFacet(table, 1, filters).values).toEqual([{ text: 'even', count: 1000 }])

    // Exclude mode with blanks allowed keeps the 1000 odd values + 2 blanks.
    filters = withFilter(noFilters, 0, { values: wanted, blanks: true, exclude: true })
    expect(keptRows(table, filters)).toHaveLength(1002)

    // Non-blanks mode keeps all 2000 non-blank rows.
    filters = withFilter(noFilters, 0, { nonBlanks: true, blanks: false })
    expect(keptRows(table, filters)).toHaveLength(2000)
  })
})
