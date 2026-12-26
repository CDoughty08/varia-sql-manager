// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error Playwright evaluates this plain JavaScript callback in the page.
import { watchPivotBuild } from '../scripts/fixtures/pivot-bench.mjs'

const bench = readFileSync('scripts/pivot-bench.mjs', 'utf8')

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, '__pivotBench')
  document.body.replaceChildren()
})

it('times only a drawn cell of the new Pivot in the active query', async () => {
  expect(bench).toContain('pivotPanel(page).evaluate(watchPivotBuild,')
  expect(bench).toContain("resultGridSelector('Result 1', 'pivot')")
  vi.useFakeTimers()
  vi.stubGlobal('PerformanceObserver', class {
    observe() {}
    takeRecords() { return [] }
    disconnect() {}
  })
  // Two queries have a Pivot. Rebuilding in the second leaves its old cells readable in the same slot.
  document.body.innerHTML = `<section><article data-result-id="other"><span>12</span></article></section>
    <section><button>Build</button><article data-result-id="old" data-result-entry="slot"><span>19</span></article></section>`
  const panel = document.querySelector('button')!
  const grid = panel.nextElementSibling as HTMLElement
  const cell = grid.querySelector('span')!
  cell.checkVisibility = () => !cell.hidden
  watchPivotBuild(panel, { pane: 'section', pivot: 'article', stackPart: 'main', cell: 'span', loading: '[data-loading]' })
  const result = (window as typeof window & { __pivotBench: Promise<unknown> }).__pivotBench
  const current = () => Promise.race([result, 'pending'])
  const click = new MouseEvent('click')
  panel.dispatchEvent(click)
  // A stale grid could already have painted in these frames.
  const frames = (count: number) => { for (let i = 0; i < count; i++) vi.advanceTimersToNextFrame() }
  frames(3)
  expect(await current()).toBe('pending')
  delete grid.dataset.resultId
  frames(3)
  expect(await current()).toBe('pending')
  grid.dataset.resultId = 'new'
  cell.dataset.loading = 'true'
  frames(1)
  const mounted = performance.now() - click.timeStamp
  delete cell.dataset.loading
  cell.hidden = true
  frames(3)
  expect(await current()).toBe('pending')
  cell.hidden = false
  frames(1)
  const drawn = performance.now() - click.timeStamp
  frames(1)
  expect(await current()).toBe('pending')
  frames(1)
  expect(await current()).toMatchObject({
    resultId: 'new', slot: 'slot', answered: mounted, mounted, drawn, painted: performance.now() - click.timeStamp
  })
})

it('keeps 40 same-slot builds separate from the 42-result panel workload', () => {
  expect(bench).toContain('await builds(40)')
  expect(bench).toContain('expect(marks.slot).toBeTruthy()')
  expect(bench).toContain('expect(marks.slot).toBe(samples[0].slot)')
  expect(bench).toContain('expect(marks.resultId).not.toBe(samples[i - 1].resultId)')
  expect(bench).toMatch(/await prepare\('stack',[\s\S]*?await builds\(runs\)[\s\S]*?toHaveAccessibleName\(\/\^Result 1 of 42,\/[\s\S]*?step = 'panel'/)
})

it('checks stored rows and the total returned by SQL before timing a potentially short workload', () => {
  const prepare = bench.slice(bench.indexOf('async function prepare('), bench.indexOf('async function pivotCase('))
  expect(prepare).toContain('rows = reported')
  expect(prepare).toContain('rows * sets')
  expect(prepare).toContain("toHaveAttribute('aria-rowcount', String(rows + 1))")
  expect(prepare).toContain("toHaveAttribute('aria-busy', 'false')")
  expect(bench).toMatch(/pivotCase\(`narrow\$\{rows\}`, narrow\(rows, 40\), 1, 'status', \{ rows,/)
  expect(bench).toContain('await builds(runs), options.rows)')
  expect(bench).toContain('rowsPerTable = reported')
})

it('requires the controls and side panels used by the workload to be visible', () => {
  const prepare = bench.slice(bench.indexOf('async function prepare('), bench.indexOf('async function pivotCase('))
  expect(prepare).toMatch(/expect\(show\('Pivot Results'\), [^)]+\)\.toBeVisible\(\)[\s\S]*?if \(before\)/)
  expect(prepare).toMatch(/expect\(panel, [^)]+\)\.toBeVisible\(\)/)
  expect(prepare).toMatch(/name === 'profile'.*expect\(columnProfile\(page\), [^)]+\)\.toBeVisible\(\)/)
})

it('rejects invalid workloads before opening the app and labels custom row counts without fixed cardinalities', () => {
  const setup = bench.slice(0, bench.indexOf('await mkdir('))
  expect(setup).toContain('Number.isSafeInteger')
  expect(setup).toContain('!names.includes(only)')
  expect(bench).not.toMatch(/about 17,000 row groups|one row of 252 columns/)
})
