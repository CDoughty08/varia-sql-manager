import { _electron as electron } from '@playwright/test'
import { cpus, totalmem } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { connectLive } from './fixtures/live-rows.mjs'
import { lowMemoryStop, lowMemoryText, stopIfLowMemory } from './fixtures/memory-load.mjs'
import { pinStackedResults, sizeResultStack } from './fixtures/results-pane.mjs'
import { expect, within } from './fixtures/smoke.mjs'
import { backendReady, columnProfile, editorTextbox, gridPart, outputPane, outputStatus, part, pivotPanel, pivotSource, resultGrid, resultGridSelector, resultsToolbar } from './fixtures/ui.mjs'
import { xvfbArgs } from './fixtures/xvfb.mjs'

// End-to-end Pivot timings (hand-run: node scripts/pivot-bench.mjs [--rows N] [--runs N] [--only name]): the built
// app and the Release backend against VARIA_TEST_SQL_SERVER. Each case runs a query of synthetic rows (numbers from a cross
// join of catalog views; no user data), opens the Pivot panel, groups by one column and times Build Pivot from the click to
// the answer (the panel stops being busy), to the pivot's grid being in the document and to its first cell being painted,
// with the renderer's long tasks, longest frame gap and main-thread task time around that span. docs/pivot-performance-findings.md
// describes the cases. Writes artifacts/bench/pivot-e2e[-name].json. Needs out/ and the Release backend (npm run build:smoke).
// It uses the backend's own result budget, memory-load check included: on a computer at high memory load it stops and says
// so (scripts/fixtures/memory-load.mjs) rather than time a paging machine or wait for a pivot that was refused.
if (!process.env.VARIA_TEST_SQL_SERVER) throw new Error('pivot-bench needs VARIA_TEST_SQL_SERVER (and VARIA_TEST_SQL_USER and VARIA_TEST_SQL_PASSWORD for SQL authentication).')
function option(name, fallback) {
  const at = process.argv.indexOf(name)
  if (at < 0) return fallback
  const value = Number(process.argv[at + 1])
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} needs a positive integer.`)
  return value
}
const reported = option('--rows', 20463), runs = option('--runs', 7)
const timeoutSeconds = option('--timeout', 1200)
const fixedRows = [200000, 1000000, 5000000]
const names = ['reported', 'single', 'manyGroups', 'wide', 'columnGroup', 'profile', 'rowSize', 'search', 'repeat', 'stack', 'panel', ...fixedRows.map(rows => `narrow${rows}`)]
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] ?? '' : undefined
if (only !== undefined && !names.includes(only)) throw new Error(`--only needs one of ${names.join(', ')}.`)
const output = resolve(`artifacts/bench/pivot-e2e${only ? '-' + only : ''}.json`)
await mkdir(resolve('artifacts/bench'), { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'pivot-bench-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
const cases = []
let app, page, client, sized
let step = 'launch'
const watchdog = setTimeout(async () => {
  console.error(`Pivot benchmarks timed out during: ${step}.`)
  await within(page?.screenshot({ path: resolve('artifacts', 'pivot-bench-timeout.png') }) ?? Promise.resolve(), 5000, () => {})
  app?.process()?.kill()
  process.exit(1)
}, timeoutSeconds * 1000)

const numbers = 'FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b CROSS JOIN (SELECT TOP (8) 1 AS x FROM sys.all_objects) AS c) AS numbers'
/** One int column of repeated values with NULLs (every seventh row), up to `groups` non-null values. */
const narrow = (top, groups) => `SELECT TOP (${top}) CASE WHEN n % 7 = 0 THEN NULL ELSE CAST(n % ${groups} AS int) END AS status ${numbers};`
/** Seven columns, starting with the same status values as narrow. */
const wide = (top, groups) => `SELECT TOP (${top}) CASE WHEN n % 7 = 0 THEN NULL ELSE CAST(n % ${groups} AS int) END AS status, n AS id, CONCAT(N'Customer ', n) AS name,
  DATEADD(SECOND, n, CAST('2026-01-01' AS datetime2(7))) AS created, CAST(n % 100000 / 100.0 AS decimal(18,2)) AS amount,
  CONCAT(N'Note ', n, N': Lorem ipsum dolor sit amet, consectetur adipiscing elit') AS note, CONCAT(N'Region ', n % 12) AS region ${numbers};`

const textbox = () => editorTextbox(page)
const table = () => resultGrid(page, 'Result 1', 'table')
const buildButton = () => pivotPanel(page).getByRole('button', { name: 'Build Pivot', exact: true })
const show = name => resultsToolbar(page).getByRole('group', { name: 'Show', exact: true }).getByRole('button', { name, exact: true })
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.max(0, Math.ceil(p / 100 * values.length) - 1))]
const taskSeconds = async () => (await client.send('Performance.getMetrics')).metrics.find(item => item.name === 'TaskDuration').value

async function run(sql, timeout = 300000) {
  const output = outputPane(page)
  const previous = await output.count() ? await output.getAttribute('data-query-id') : undefined
  await textbox().focus()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  const started = Date.now()
  await page.keyboard.press('F5')
  if (previous) await expect(output).not.toHaveAttribute('data-query-id', previous)
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout })
  return Date.now() - started
}

// A build replaces the Pivot in the first Table's group. Its slot and label stay the same, but
// its stored result ID changes. Keep looking past the old painted grid until that change arrives.
const arm = () => pivotPanel(page).evaluate((panel, { pane, pivot, stackPart, cell, loading }) => {
  const output = panel.closest(pane)
  const previous = output.querySelector(pivot)?.dataset.resultId
  const marks = { longTasks: [], frames: [] }
  const append = entries => { for (const entry of entries) marks.longTasks.push(Math.round(entry.duration)) }
  const tasks = new PerformanceObserver(list => append(list.getEntries()))
  tasks.observe({ entryTypes: ['longtask'] })
  let last
  window.__pivotBench = new Promise(done => {
    const check = () => {
      if (marks.clicked === undefined) return
      const elapsed = performance.now() - marks.clicked
      const root = output.querySelector(pivot)
      const fresh = root?.dataset.resultId && root.dataset.resultId !== previous
      if (panel.querySelector('[aria-busy="true"]')) marks.busy = true
      // A fast build can finish before the first animation frame. A new grid also proves it answered.
      else if (marks.busy || fresh) marks.answered ??= elapsed
      if (!fresh || marks.drawn !== undefined) return
      if (marks.mounted === undefined) {
        marks.mounted = elapsed
        marks.resultId = root.dataset.resultId
        marks.slot = root.dataset.resultEntry
        const box = root.getBoundingClientRect(), stack = root.closest(stackPart)?.getBoundingClientRect()
        marks.revealed = !!stack && (box.top >= stack.bottom - 40 || box.bottom <= stack.top)
        if (marks.revealed) root.scrollIntoView({ block: 'end' })
      }
      for (const node of root.querySelectorAll(cell)) {
        if (!node.textContent || node.matches(loading) || !node.checkVisibility({ visibilityProperty: true })) continue
        marks.drawn = elapsed
        break
      }
    }
    const observer = new MutationObserver(check)
    observer.observe(output, { subtree: true, childList: true, attributes: true, characterData: true })
    const finish = () => {
      observer.disconnect()
      append(tasks.takeRecords())
      tasks.disconnect()
      done(marks)
    }
    const frame = now => {
      if (last !== undefined && marks.clicked !== undefined) marks.frames.push(now - last)
      last = now
      check()
      // Refusals leave the previous Pivot intact. Only an error status holds a sentence directly.
      const refusal = marks.clicked !== undefined && marks.mounted === undefined && !panel.querySelector('[aria-busy="true"]')
        && [...panel.querySelectorAll('[role="status"]')].filter(node => node.childElementCount === 0).map(node => node.textContent.trim()).filter(Boolean).join(' ')
      if (refusal) {
        marks.refused = refusal
        return finish()
      }
      // Include the paint between two frames after drawing. Never substitute a mount for a painted cell.
      if (marks.answered !== undefined && marks.drawn !== undefined && (marks.after = (marks.after ?? 0) + 1) > 2) {
        marks.painted = performance.now() - marks.clicked
        return finish()
      }
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    panel.addEventListener('click', event => { marks.clicked = event.timeStamp }, { capture: true, once: true })
  })
}, { pane: part.outputPanel, pivot: resultGridSelector('Result 1', 'pivot'), stackPart: part.resultStack, cell: gridPart.cell, loading: gridPart.loadingCell })

async function builds(count) {
  const samples = []
  for (let i = 0; i < count; i++) {
    await arm()
    const before = await taskSeconds()
    await buildButton().click()
    const marks = await within(page.evaluate(() => window.__pivotBench), 120000, () => {
      throw new Error(`${step}: build ${i + 1} did not paint a new Pivot of Result 1.`)
    })
    if (marks.refused) throw new Error(lowMemoryText.test(marks.refused) ? lowMemoryStop(step) : `${step}: Build Pivot was refused: ${marks.refused}`)
    marks.taskMs = (await taskSeconds() - before) * 1000
    expect(marks.slot).toBeTruthy()
    if (i) {
      expect(marks.slot).toBe(samples[0].slot)
      expect(marks.resultId).not.toBe(samples[i - 1].resultId)
    }
    samples.push(marks)
  }
  return samples
}

function summarise(name, detail, samples, rowsPerTable = reported) {
  const of = key => samples.map(sample => sample[key])
  const line = key => `${Math.round(percentile(of(key), 50))}/${Math.round(Math.max(...of(key)))}`
  const item = {
    name, detail, rowsPerTable, runs: samples.length, first: samples[0],
    answeredMs: { median: percentile(of('answered'), 50), max: Math.max(...of('answered')) },
    mountedMs: { median: percentile(of('mounted'), 50), max: Math.max(...of('mounted')) },
    drawnMs: { median: percentile(of('drawn'), 50), max: Math.max(...of('drawn')) },
    paintedMs: { median: percentile(of('painted'), 50), max: Math.max(...of('painted')) },
    taskMs: { median: percentile(of('taskMs'), 50), max: Math.max(...of('taskMs')) },
    longestFrameMs: Math.max(...samples.flatMap(sample => sample.frames)),
    longTasks: samples.flatMap(sample => sample.longTasks), hidden: samples.filter(sample => sample.drawn === undefined).length, revealed: samples.filter(sample => sample.revealed).length
  }
  cases.push(item)
  console.log(`${name}: answered ${line('answered')} ms, grid mounted ${line('mounted')}, first cell ${line('drawn')}, painted ${line('painted')} (median/max of ${samples.length}); `
    + `first build ${Math.round(samples[0].painted)} ms; task time ${line('taskMs')} ms; longest frame ${Math.round(item.longestFrameMs)} ms; long tasks ${JSON.stringify(item.longTasks)}${item.revealed ? `; ${item.revealed} pivots arrived below the fold and were scrolled to` : ''} (${detail})`)
}

/** Start the benchmark on the first Table. The end of a large stack need not be mounted. */
async function prepare(name, sql, sets, group, { rows = reported, before, asColumn = false } = {}) {
  step = name + ': query'
  const queryMs = await run(sql)
  await stopIfLowMemory(page, step)
  // TOP only limits a query. A login can see fewer catalog rows, and the backend can store fewer than it read.
  const short = `${step}: expected ${sets} result(s) of ${rows} rows. Check catalog visibility and result memory.`
  await expect(outputStatus(page), short).toContainText(`Completed · ${(rows * sets).toLocaleString('en-US')} row`)
  await expect(table()).toHaveAccessibleName(new RegExp(`^Result 1 of ${sets},`))
  await expect(table(), short).toHaveAttribute('aria-busy', 'false')
  await expect(table(), short).toHaveAttribute('aria-rowcount', String(rows + 1)) // Includes the header.
  step = name + ': panel'
  await table().focus()
  if (!sized) sized = await sizeResultStack(page, 720)
  const space = `${step}: the benchmark needs room for the Show buttons and open side panels. Use a wider display or reduce display scaling.`
  await expect(show('Pivot'), space).toBeVisible()
  if (before) await before()
  const panel = pivotPanel(page)
  if (await show('Pivot').getAttribute('aria-pressed') !== 'true') await show('Pivot').click()
  await expect(panel, space).toBeVisible()
  if (name === 'profile') await expect(columnProfile(page), space).toBeVisible()
  if (name === 'rowSize') await expect(show('Row size')).toHaveAttribute('aria-pressed', 'true')
  await expect(pivotSource(page)).toHaveText('Result 1')
  // A re-run keeps the draft where the columns still fit: start each case from an empty one.
  for (const remove of await panel.getByRole('button', { name: /^Remove row group / }).all()) await remove.click()
  await panel.getByRole('combobox', { name: 'Column group', exact: true }).selectOption(asColumn ? { label: group } : '')
  if (!asColumn) await panel.getByRole('combobox', { name: 'Add row group', exact: true }).selectOption({ label: group })
  await expect(buildButton()).toBeEnabled({ timeout: 120000 })
  step = name + ': builds'
  return queryMs
}

async function pivotCase(name, sql, sets, group, options) {
  if (only && only !== name) return
  const queryMs = await prepare(name, sql, sets, group, options)
  summarise(name, `query ${queryMs} ms, ${options.detail}`, await builds(runs), options.rows)
}

try {
  app = await electron.launch({ args: xvfbArgs(['.']), env, chromiumSandbox: process.getuid?.() !== 0 })
  page = await app.firstWindow()
  page.setDefaultTimeout(60000)
  // A hidden window gets about one animation frame a second; show it without focus.
  const view = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0], area = screen.getPrimaryDisplay().workAreaSize
    window.setContentSize(Math.min(1600, area.width), Math.min(1000, area.height))
    window.showInactive()
    const [width, height] = window.getContentSize()
    return { width, height }
  })
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await backendReady(page).waitFor({ timeout: 60000 })
  // The steps read the stack (a Table and its Pivot at once); Tabs is the default.
  await pinStackedResults(page)
  client = await page.context().newCDPSession(page)
  await client.send('Performance.enable')
  step = 'connect'
  await connectLive(app, page, expect)

  // The reported shape: two results of one int column with repeats and NULLs, a Count of rows by that column.
  await pivotCase('reported', narrow(reported, 40) + '\n' + narrow(reported, 40), 2, 'status', { detail: `2 results of ${reported.toLocaleString('en-US')} rows, status modulo 40` })
  await pivotCase('single', narrow(reported, 40), 1, 'status', { detail: `1 result of ${reported.toLocaleString('en-US')} rows` })
  await pivotCase('manyGroups', narrow(reported, 20000), 1, 'status', { detail: `${reported.toLocaleString('en-US')} rows, status modulo 20,000` })
  await pivotCase('wide', wide(reported, 40), 1, 'status', { detail: `${reported.toLocaleString('en-US')} rows of 7 columns` })
  await pivotCase('columnGroup', narrow(reported, 250) + '\n' + narrow(reported, 250), 2, 'status', { asColumn: true, detail: 'one row grouped by status modulo 250 across columns' })
  await pivotCase('profile', narrow(reported, 40) + '\n' + narrow(reported, 40), 2, 'status', {
    detail: 'the reported shape with Column Profile open',
    before: async () => { if (await show('Profile').getAttribute('aria-pressed') !== 'true') await show('Profile').click() }
  })
  if (!only) await show('Profile').click()
  await pivotCase('rowSize', narrow(reported, 40) + '\n' + narrow(reported, 40), 2, 'status', {
    detail: 'the reported shape with Row Size shown',
    before: async () => { if (await show('Row size').getAttribute('aria-pressed') !== 'true') await show('Row size').click() }
  })
  if (!only) await show('Row size').click()
  // A search term in the results toolbar: every result is searched, the new pivot included.
  await pivotCase('search', narrow(reported, 40) + String.fromCharCode(10) + narrow(reported, 40), 2, 'status', {
    detail: 'the reported shape with a results search for "1" active',
    before: async () => {
      await resultsToolbar(page).getByRole('textbox', { name: 'Search results', exact: true }).fill('1')
      await expect(resultsToolbar(page).getByRole('button', { name: 'Next match', exact: true })).toBeEnabled({ timeout: 30000 })
    }
  })
  if (!only) await resultsToolbar(page).getByRole('textbox', { name: 'Search results', exact: true }).fill('')
  if (!only || only === 'repeat') {
    await prepare('repeat', narrow(reported, 40) + '\n' + narrow(reported, 40), 2, 'status')
    const repeated = await builds(40)
    const middle = list => percentile(list.map(sample => sample.painted), 50)
    summarise('repeat', `40 builds in one Pivot slot, painted median of the first five ${Math.round(middle(repeated.slice(0, 5)))} ms, of the last five ${Math.round(middle(repeated.slice(-5)))} ms, `
      + `task time ${Math.round(percentile(repeated.slice(0, 5).map(sample => sample.taskMs), 50))} then ${Math.round(percentile(repeated.slice(-5).map(sample => sample.taskMs), 50))} ms`, repeated)
  }
  // Rebuilding a Pivot no longer grows the stack. Supply 41 Tables so both build and panel
  // timings still cover 42 results, including the Pivot itself.
  if (!only || only === 'stack' || only === 'panel') {
    await prepare('stack', Array(41).fill(narrow(reported, 40)).join('\n'), 41, 'status')
    const stack = await builds(runs)
    await expect(table()).toHaveAccessibleName(/^Result 1 of 42,/)
    summarise('stack', '41 Tables and one Pivot', stack)
  }
  if (!only || only === 'panel') {
    step = 'panel'
    const panel = pivotPanel(page)
    await page.evaluate(() => {
      const marks = window.__panelBench = { frames: [], longTasks: [], stop: false }
      const tasks = new PerformanceObserver(list => { for (const entry of list.getEntries()) marks.longTasks.push(Math.round(entry.duration)) })
      tasks.observe({ entryTypes: ['longtask'] })
      let last
      const frame = now => {
        if (marks.stop) return tasks.disconnect()
        if (last !== undefined) marks.frames.push(now - last)
        last = now
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    })
    const before = await taskSeconds(), started = Date.now()
    for (let i = 0; i < 20; i++) {
      await panel.getByRole('button', { name: /^Remove row group / }).click()
      await panel.getByRole('combobox', { name: 'Add row group', exact: true }).selectOption({ label: 'status' })
    }
    const taskMs = (await taskSeconds() - before) * 1000, wallMs = Date.now() - started
    const marks = await page.evaluate(() => { window.__panelBench.stop = true; return window.__panelBench })
    const item = { name: 'panel', detail: '40 draft changes with 42 results in the stack', rowsPerTable: reported, taskMsPerChange: taskMs / 40, wallMsPerChange: wallMs / 40, longestFrameMs: Math.max(...marks.frames), longTasks: marks.longTasks }
    cases.push(item)
    console.log(`panel: ${item.taskMsPerChange.toFixed(1)} ms of task time a draft change (${item.wallMsPerChange.toFixed(1)} ms wall with the driver); longest frame ${Math.round(item.longestFrameMs)} ms; long tasks ${JSON.stringify(item.longTasks)} (${item.detail})`)
  }
  for (const rows of fixedRows) await pivotCase(`narrow${rows}`, narrow(rows, 40), 1, 'status', { rows, detail: `1 result of ${rows.toLocaleString('en-US')} rows` })

  await writeFile(output, JSON.stringify({
    generatedAt: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version, electron: await app.evaluate(() => process.versions.electron),
    cpus: cpus().length, cpu: cpus()[0]?.model ?? 'unknown', memoryBytes: totalmem(), view, cases
  }, null, 2))
  console.log(`Wrote ${output}`)
} finally {
  clearTimeout(watchdog)
  if (app) {
    const closed = await within(app.close().then(() => true, () => false), 15000, () => false)
    if (!closed) app.process()?.kill('SIGKILL')
  }
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
