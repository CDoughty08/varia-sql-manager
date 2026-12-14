import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const bench = readFileSync('scripts/pivot-bench.mjs', 'utf8')

// With two Tables, the Pivot sits between them. Rebuilding leaves the old cells readable
// in the same slot until the backend supplies a different stored result.
it('times the first drawn cell of the new Pivot in the active query', () => {
  const watcher = bench.slice(bench.indexOf('const arm ='), bench.indexOf('async function builds('))
  expect(watcher).toContain('pivotPanel(page).evaluate(')
  expect(watcher).toContain("resultGridSelector('Result 1', 'pivot')")
  expect(watcher).toContain('panel.closest(pane)')
  expect(watcher).toMatch(/previous = output\.querySelector\(pivot\)\?\.dataset\.resultId[\s\S]*?root\.dataset\.resultId !== previous/)
  expect(watcher).toMatch(/if \(!fresh[^\n]+return[\s\S]*?marks\.mounted = elapsed[\s\S]*?node\.matches\(loading\)[\s\S]*?marks\.drawn = elapsed/)
  expect(watcher).toMatch(/marks\.answered !== undefined && marks\.drawn !== undefined[\s\S]*?marks\.painted =/)
  expect(watcher).not.toContain('document.querySelectorAll')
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
  expect(prepare).toMatch(/expect\(show\('Pivot'\), [^)]+\)\.toBeVisible\(\)[\s\S]*?if \(before\)/)
  expect(prepare).toMatch(/expect\(panel, [^)]+\)\.toBeVisible\(\)/)
  expect(prepare).toMatch(/name === 'profile'.*expect\(columnProfile\(page\), [^)]+\)\.toBeVisible\(\)/)
})

it('rejects invalid workloads before opening the app and labels custom row counts without fixed cardinalities', () => {
  const setup = bench.slice(0, bench.indexOf('await mkdir('))
  expect(setup).toContain('Number.isSafeInteger')
  expect(setup).toContain('!names.includes(only)')
  expect(bench).not.toMatch(/about 17,000 row groups|one row of 252 columns/)
})
