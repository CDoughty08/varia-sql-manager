import { _electron as electron, expect } from '@playwright/test'
import { cpus, totalmem } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { shapes } from '../tests/fixtures/backend/shapes.mjs'
import { betterAttempt, measuresAgain } from './fixtures/bench.mjs'
import { connectLive, liveColumns, liveRow, liveRowsSql } from './fixtures/live-rows.mjs'
import { stopIfLowMemory } from './fixtures/memory-load.mjs'
import { enlargeOutput, pinStackedResults } from './fixtures/results-pane.mjs'
import { within } from './fixtures/smoke.mjs'
import { backendReady, cellPreview, connectDialogWindow, documentTabs, gridCell, gridCellSelector, gridPart, jobNotice, matching, outputPane, outputStatus, part, resultGrid, resultGridSelector, statusBar, submitConnect, toolbarButton, transposedCell, transposedGridSelector, transposedName, editorTextbox } from './fixtures/ui.mjs'
import { xvfbArgs } from './fixtures/xvfb.mjs'
import { revealOutput, measureOutputs, measureFoldedOutput } from './fixtures/output-bench.mjs'

// End-to-end results grid benchmarks (npm run bench:grid): the built app in test mode at 1600 × 1000 (or the screen, if
// smaller), its grids fed by the fake backend's synthetic sets (tests/fixtures/backend.mjs, `-- varia-fake:` scripts).
// Measured in the renderer: GridView.frame() times, DOM elements and cache counters (window.__variaGrid), animation
// frames, long tasks, and through the DevTools protocol the main thread's task time and the heap after a collection.
// --live adds Copy and Save Results As of rows from VARIA_TEST_SQL_SERVER through the real backend. Writes
// artifacts/bench/grid.json, which scripts/check-bench.mjs compares with tests/bench/floors.json. Needs the Release
// backend and out/ (npm run check).
const live = process.argv.includes('--live')
const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
if (live && !process.env.VARIA_TEST_SQL_SERVER) throw new Error('--live needs VARIA_TEST_SQL_SERVER (and VARIA_TEST_SQL_USER and VARIA_TEST_SQL_PASSWORD for SQL authentication).')
if (live && liveUser && process.env.VARIA_TEST_SQL_PASSWORD === undefined) throw new Error('VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.')
const output = resolve('artifacts/bench/grid.json')
await mkdir(resolve('artifacts/bench'), { recursive: true })
await rm(output, { force: true })
const profile = await mkdtemp(resolve('artifacts', 'grid-bench-profile-'))
const control = await mkdtemp(resolve('artifacts', 'grid-bench-control-'))
const saves = await mkdtemp(resolve('artifacts', 'grid-bench-save-'))
const baseEnv = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete baseEnv.ELECTRON_RUN_AS_NODE
const metrics = {}
const stress = process.argv.includes('--stress')
const floors = JSON.parse(await readFile(resolve('tests/bench/floors.json'), 'utf8')).metrics
let app, page, view
let step = 'launch'
const watchdog = setTimeout(() => { console.error(`Grid benchmarks timed out during: ${step}.`); app?.process()?.kill(); process.exit(1) }, 600000)

function record(id, value, unit, detail) {
  metrics[id] = { value, unit, ...detail ? { detail } : {} }
  console.log(`${id}: ${Math.abs(value) >= 100 ? Math.round(value).toLocaleString('en-US') : Number(value.toPrecision(3))} ${unit}${detail ? ` (${detail})` : ''}`)
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.max(0, Math.ceil(p / 100 * values.length) - 1))]
const round = values => JSON.stringify(values.map(value => Math.round(value * 10) / 10))
// A fixed seed, so every run jumps to the same rows.
const random = (seed => () => {
  seed = seed + 0x6D2B79F5 | 0
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
  return ((t ^ t >>> 14) >>> 0) / 4294967296
})(20261010)

const textbox = () => editorTextbox(page)
const status = () => outputStatus(page)
const grid = (name = 'Result 1') => resultGrid(page, name)
const cell = (row, column) => gridCell(grid(), row, column)
const stats = () => page.evaluate(() => window.__variaGrid.stats())
const resetStats = () => page.evaluate(() => window.__variaGrid.reset())
/** Starts a named segment: the watchdog names it, and long tasks are counted against it. */
async function segment(name) {
  step = name
  await page.evaluate(value => window.__benchSegments?.push({ name: value, at: performance.now() }), name)
}
const activeText = () => grid().evaluate(root => document.getElementById(root.getAttribute('aria-activedescendant') ?? '')?.textContent)
async function run(sql, timeout = 60000) {
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
  await expect(status()).toContainText(/^Completed · /, { timeout })
}

async function launch(env) {
  app = await electron.launch({ args: xvfbArgs(['.']), env, chromiumSandbox: process.getuid?.() !== 0 })
  page = await app.firstWindow()
  page.setDefaultTimeout(60000)
  // Smoke windows stay hidden, and a hidden window gets about one animation frame a second; show it without focus.
  view = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0], area = screen.getPrimaryDisplay().workAreaSize
    window.setContentSize(Math.min(1600, area.width), Math.min(1000, area.height))
    window.showInactive()
    const [width, height] = window.getContentSize()
    return { width, height }
  })
  // Closing a typed query asks first; answer Don't Save.
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  // The fake backend (VARIA_TEST_BACKEND) says its runtime is 'fake'; the Release backend names its .NET.
  await backendReady(page, env.VARIA_TEST_BACKEND ? 'fake' : undefined).waitFor({ timeout: 60000 })
  // The steps read stacked captions and scroll the stack; Tabs is the default.
  await pinStackedResults(page)
  await page.evaluate(({ gridPart, first }) => {
    /** What the first result's grid shows: its first row and column in view, how many cells in view still load, and how many rows show. */
    window.__benchView = () => {
      const root = document.querySelector(first)
      if (!root) return { signature: '', loading: 0, rows: 0 }
      const body = root.querySelector(gridPart.scroller).getBoundingClientRect(), head = root.querySelector(gridPart.head).getBoundingClientRect()
      const corner = root.querySelector(gridPart.corner).getBoundingClientRect()
      const inside = box => box.width > 0 && box.right > corner.right + 1 && box.left < body.right - 1 && box.bottom > head.bottom + 1 && box.top < body.bottom - 1
      let firstRow = Infinity, rows = 0, loading = 0, firstColumn = '', left = Infinity
      for (const row of root.querySelectorAll(gridPart.row)) {
        if (row.style.display === 'none' || !inside(row.getBoundingClientRect())) continue
        rows++
        // The row's place, from 1: what a table's row header reads, and a transposed grid's (a column's name) does not.
        firstRow = Math.min(firstRow, Number(row.getAttribute('aria-rowindex')) - 1)
        for (const item of row.querySelectorAll(gridPart.loadingCell)) if (item.style.display !== 'none' && inside(item.getBoundingClientRect())) loading++
      }
      for (const header of root.querySelectorAll(gridPart.columnHeader)) {
        const box = header.getBoundingClientRect()
        if (header.style.display !== 'none' && box.width > 0 && box.right > corner.right + 1 && box.left < left) { left = box.left; firstColumn = header.textContent }
      }
      return { signature: `${firstRow}:${firstColumn}`, loading, rows }
    }
  }, { gridPart, first: resultGridSelector() })
}

async function close() {
  if (!app) return
  const closed = await within(app.close().then(() => true, () => false), 15000, () => false)
  if (!closed) app.process()?.kill('SIGKILL')
  app = undefined
}

/**
 * Moves grid 0's scroll bars to fractions of their range and resolves, in ms, once the rows there are painted. It looks
 * at the view only when the grid has written to its DOM, never on a timer or every animation frame: a jump's main-thread
 * task time is measured around this, and a look every frame (some 70 forced box reads, and a frame the page would not
 * have drawn) cost as much as the jump itself for as long as the tiles took to read, so the figure followed the read's
 * latency and the runner's speed twice over (docs/ipc.md, Benchmarks). The time is taken at the next animation frame
 * after the write that completed the view, which is when that write has been drawn.
 */
const jump = (top, left) => page.evaluate(({ top, left, part, root }) => new Promise((resolve, reject) => {
  const scroller = document.querySelector(part)
  const before = window.__benchView().signature, started = performance.now()
  const finish = settle => { observer.disconnect(); clearTimeout(timer); settle() }
  const observer = new MutationObserver(() => {
    const now = window.__benchView()
    if (now.signature !== before && now.rows > 0 && now.loading === 0) finish(() => requestAnimationFrame(() => resolve(performance.now() - started)))
  })
  // Fires only when the jump failed: the wait itself is the observer's.
  const timer = setTimeout(() => finish(() => reject(new Error(`Grid 0 did not paint after a jump to ${top}, ${left}: ${JSON.stringify(window.__benchView())}.`))), 15000)
  observer.observe(document.querySelector(root), { subtree: true, childList: true, attributes: true, characterData: true })
  scroller.scrollTop = top * (scroller.scrollHeight - scroller.clientHeight)
  if (left !== null) scroller.scrollLeft = left * (scroller.scrollWidth - scroller.clientWidth)
}), { top, left: left ?? null, part: `${resultGridSelector()} ${gridPart.scroller}`, root: resultGridSelector() })
/** Fractions at least `gap` from the previous one, so every jump moves the rows in view. */
function fractions(count, gap) {
  const list = []
  for (let previous = 0; list.length < count;) {
    const next = random()
    if (Math.abs(next - previous) >= gap) list.push(previous = next)
  }
  return list
}

try {
  await launch({ ...baseEnv, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const taskSeconds = async () => (await cdp.send('Performance.getMetrics')).metrics.find(metric => metric.name === 'TaskDuration').value
  const heapBytes = async () => { await cdp.send('HeapProfiler.collectGarbage'); return (await cdp.send('Runtime.getHeapUsage')).usedSize }
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, dialog)
  // Report the fresh launch separately. Only warm executions enter the remount median.
  step = 'grid warm-up'
  const warmSql = '-- varia-fake: sets=W1*100,N1*10'
  const fresh = await revealOutput(page, warmSql, { remount: false })
  record('grid.output.firstRevealMs', fresh, 'ms', 'first F5 in a fresh query, including warm-up')
  await expect(cell(0, 1)).toHaveText(shapes.W1.row(0)[1])
  await page.evaluate(() => {
    window.__benchLongTasks = []
    window.__benchSegments = []
    const append = entries => {
      for (const entry of entries) window.__benchLongTasks.push({ ms: Math.round(entry.duration), at: entry.startTime })
    }
    const observer = new PerformanceObserver(list => append(list.getEntries()))
    observer.observe({ type: 'longtask' })
    window.__benchTasks = () => {
      append(observer.takeRecords())
      return { tasks: window.__benchLongTasks, segments: window.__benchSegments }
    }
  })
  await segment('remount output')
  const reveals = []
  for (let attempt = 0; attempt < 5; attempt++) {
    reveals.push(await revealOutput(page, warmSql, { remount: true }))
    await expect(cell(0, 1)).toHaveText(shapes.W1.row(0)[1])
  }
  record('grid.output.remountMs', percentile(reveals, 50), 'ms', `F5 to the first row with output unmounted, median of five warm runs: ${round(reveals)}`)
  await enlargeOutput(page)
  console.log(`Grid warm-up in ${view.width} × ${view.height}, output height ${(await outputPane(page).boundingBox()).height}px`)
  await page.evaluate(() => {
    // When the results service opens each set (its resultSet.opened event), for the first paint below.
    const client = window.__variaResults, open = client.open.bind(client)
    window.__benchOpened = []
    client.open = descriptor => { window.__benchOpened.push(performance.now()); return open(descriptor) }
  })

  await segment('first paint')
  const paints = []
  for (let attempt = 0; attempt < 5; attempt++) {
    await page.evaluate(({ cell, loading }) => {
      window.__benchOpened.length = 0
      for (const element of document.querySelectorAll('[data-result-grid]')) element.dataset.stale = ''
      window.__benchPainted = new Promise(done => {
        const check = () => {
          const first = document.querySelector('[data-result-grid]:not([data-stale]) ' + cell)
          if (window.__benchOpened.length && first && !first.matches(loading) && first.textContent === '0') done(performance.now() - window.__benchOpened[0])
          else requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      })
    }, { cell: gridCellSelector(0, 0), loading: gridPart.loadingCell })
    await run('-- varia-fake: sets=W1*100000')
    paints.push(await page.evaluate(() => window.__benchPainted))
  }
  record('grid.firstPaintMs', percentile(paints, 50), 'ms', `resultSet.opened → row 1 painted, 100,000 W1 rows: ${round(paints)}`)

  await segment('streaming')
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('-- varia-fake: sets=W1*1000000@250000')
  const streamStart = { task: await taskSeconds(), wall: performance.now() }
  await page.keyboard.press('F5')
  await expect(status()).toContainText(/^Completed · /, { timeout: 60000 })
  const streamSeconds = (performance.now() - streamStart.wall) / 1000, streamBusy = await taskSeconds() - streamStart.task
  await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 1,000,000 rows, 8 columns')
  record('grid.stream.busyPercent', streamBusy / streamSeconds * 100, '%', `main-thread task time ${streamBusy.toFixed(2)} s of ${streamSeconds.toFixed(1)} s while 1,000,000 rows streamed at 250,000 a second`)

  await segment('a million rows')
  await run('-- varia-fake: sets=W1*1000000')
  await expect(cell(0, 1)).toHaveText(shapes.W1.row(0)[1])
  await cell(0, 0).click()
  const heapBefore = await heapBytes()
  await page.keyboard.press('Control+End')
  await expect.poll(activeText).toBe(String(shapes.W1.row(999_999)[7] ?? 'NULL'))
  await page.keyboard.press('Control+Home')
  await expect.poll(activeText).toBe('0')
  const heapAfter = await heapBytes()
  record('grid.heapGrowthMb', (heapAfter - heapBefore) / 1e6, 'MB', `JS heap after a collection: ${(heapBefore / 1e6).toFixed(1)} MB before, ${(heapAfter / 1e6).toFixed(1)} MB after`)

  await segment('wheel')
  const box = await grid().locator(gridPart.scroller).boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await resetStats()
  await page.evaluate(() => {
    const watch = window.__benchFrames = { intervals: [], running: true }
    let last = performance.now()
    const loop = now => { watch.intervals.push(now - last); last = now; if (watch.running) requestAnimationFrame(loop) }
    requestAnimationFrame(loop)
  })
  for (const end = Date.now() + 3000; Date.now() < end;) { await page.mouse.wheel(0, 100); await page.waitForTimeout(16) }
  const intervals = await page.evaluate(() => { window.__benchFrames.running = false; return window.__benchFrames.intervals.slice(1) })
  const wheeled = await stats()
  const wheelTop = Number((await page.evaluate(() => window.__benchView().signature)).split(':')[0])
  if (!(wheelTop > 100)) throw new Error(`The wheel did not scroll the grid (row ${wheelTop} at the top).`)
  record('grid.wheel.frameP95Ms', percentile(wheeled.frames, 95), 'ms', `${wheeled.frames.length} frames, max ${Math.max(...wheeled.frames).toFixed(1)} ms; scrolled to row ${wheelTop.toLocaleString('en-US')}`)
  record('grid.wheel.frameIntervalP95Ms', percentile(intervals, 95), 'ms', `${intervals.length} animation frames in 3 s`)
  record('grid.wheel.maxFrameGapMs', Math.max(...intervals), 'ms', `${intervals.length} animation frames in 3 s`)
  record('grid.w1.elements', wheeled.nodes, 'elements', `1 grid, ${view.width} × ${view.height} window`)

  await segment('PageDown')
  await cell(wheelTop, 0).click()
  for (let press = 0; press < 40; press++) await page.keyboard.press('PageDown')
  await page.keyboard.press('Control+Home')
  await expect.poll(activeText).toBe('0')

  await segment('sweep and jumps')
  for (let index = 1; index <= 50; index++) await jump(index / 50)
  const jumps = []
  for (const top of fractions(300, 0.002)) jumps.push(await jump(top))
  const cached = (await stats()).client
  record('grid.jump.paintP95Ms', percentile(jumps, 95), 'ms', `300 scroll bar jumps over 1,000,000 rows, median ${percentile(jumps, 50).toFixed(0)} ms, max ${Math.max(...jumps).toFixed(0)} ms`)
  record('grid.cache.uiWindows', cached.uiWindows, 'windows', 'after a sweep of 50 views and 300 jumps')
  record('grid.cache.uiMiUnits', cached.uiUnits / 1048576, 'Mi units', 'after a sweep of 50 views and 300 jumps')
  record('grid.cache.workerMiB', cached.workerBytes / 1048576, 'MiB', `${cached.workerPages} pages after a sweep of 50 views and 300 jumps`)

  // The header funnel over a million distinct values (name): the snapshot stays in the backend, and the checklist reads
  // only the windows it shows, so opening, scrolling, searching and ticking all or none keep the UI free of long tasks.
  await segment('a million distinct values')
  const funnel = page.getByRole('dialog', { name: 'Filter name', exact: true })
  const values = funnel.getByRole('listbox', { name: 'Values', exact: true })
  await jump(0)
  await cell(0, 1).click()
  const opening = performance.now()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(funnel).toContainText('1,000,000 values in 1,000,000 rows.', { timeout: 60000 })
  await expect(values.getByRole('option').first()).toBeVisible()
  record('grid.funnel.openMs', performance.now() - opening, 'ms', 'Alt+Down → the first values of 1,000,000 listed')
  /** Moves the checklist's scroll bar to a fraction of its range and resolves, in ms, once no row in view is still read. */
  const scrollValues = top => values.evaluate(async (list, top) => {
    const started = performance.now(), box = list.getBoundingClientRect()
    list.scrollTop = top * (list.scrollHeight - list.clientHeight)
    for (;;) {
      await new Promise(done => requestAnimationFrame(done))
      const rows = [...list.querySelectorAll(':scope > div > *')].filter(row => { const at = row.getBoundingClientRect(); return at.bottom > box.top && at.top < box.bottom })
      if (rows.length && rows.every(row => row.querySelector('input[type="checkbox"]'))) return performance.now() - started
      if (performance.now() - started > 15000) throw new Error(`The checklist did not list its values after a jump to ${top}.`)
    }
  }, top)
  const listJumps = []
  for (const top of fractions(100, 0.002)) listJumps.push(await scrollValues(top))
  record('grid.funnel.jumpP95Ms', percentile(listJumps, 95), 'ms', `100 scroll bar jumps over 1,000,000 values, median ${percentile(listJumps, 50).toFixed(0)} ms, max ${Math.max(...listJumps).toFixed(0)} ms`)
  const searching = performance.now()
  await funnel.getByRole('searchbox', { name: 'Search values', exact: true }).fill('0000777')
  await expect(funnel).toContainText('1,111 of 1,000,000 values match.', { timeout: 30000 })
  record('grid.funnel.searchMs', performance.now() - searching, 'ms', 'a search matching 1,111 of 1,000,000 values, typed → counted (with the 200 ms debounce)')
  await funnel.getByRole('option', { name: /^Untick the matches \(/ }).click()
  await expect(funnel).toContainText('998,889 ticked.')
  await funnel.getByRole('searchbox', { name: 'Search values', exact: true }).fill('')
  await expect(funnel).toContainText('1,000,000 values in 1,000,000 rows. 998,889 ticked.')
  await funnel.getByRole('option', { name: /^Tick all \(/ }).click()
  await expect(funnel).toContainText('1,000,000 ticked.')
  await funnel.getByRole('option', { name: /^Untick all \(/ }).click()
  await expect(funnel).toContainText(' 0 ticked.')
  await funnel.getByRole('searchbox', { name: 'Search values', exact: true }).fill('0000777')
  await expect(funnel).toContainText('1,111 of 1,000,000 values match.', { timeout: 30000 })
  await funnel.getByRole('option', { name: /^Tick the matches \(/ }).click()
  await expect(funnel).toContainText('1,111 ticked.')
  const filtering = performance.now()
  await funnel.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(funnel).toHaveCount(0)
  await expect(outputPane(page).locator(part.resultCaption)).toContainText('1,111 of 1,000,000 rows', { timeout: 60000 })
  await outputPane(page).getByRole('group', { name: 'Filters of Result 1', exact: true }).getByRole('button', { name: /^Remove filter name/ }).click()
  await expect(outputPane(page).locator(part.resultCaption)).not.toContainText(' of ')
  record('grid.funnel.filterMs', performance.now() - filtering, 'ms', 'OK → the grid filtered to the 1,111 values ticked of 1,000,000')

  /**
   * Scroll bar jumps in grid 0 to fresh rows and columns: frame() times, and each jump's main-thread task time from the
   * DevTools protocol, which adds the style, layout, paint and compositing a jump causes to frame()'s JS. A segment with
   * a long task runs once more, as results-smoke's segments do, and so does one whose task p95 is within a factor of two
   * of the floor of `id`; the better of the two attempts counts (fixtures/bench.mjs).
   */
  async function jumpSegment(name, count, id) {
    let best
    for (let attempt = 1; ; attempt++) {
      const label = attempt === 1 ? name : `${name} (again)`
      await segment(label)
      await resetStats()
      const tops = fractions(count, 0.05), lefts = fractions(count, 0.05), tasks = [], paints = []
      for (let index = 0; index < count; index++) {
        const before = await taskSeconds()
        paints.push(await jump(tops[index], lefts[index]))
        tasks.push((await taskSeconds() - before) * 1000)
      }
      const long = await page.evaluate(value => {
        const start = window.__benchSegments.findLast(item => item.name === value).at
        return window.__benchLongTasks.filter(task => task.at >= start && task.ms > 50).map(task => task.ms)
      }, label)
      const measured = { stats: await stats(), tasks, paints, long, attempt, value: percentile(tasks, 95) }
      best = best ? betterAttempt(best, measured) : measured
      if (attempt === 2 || !measuresAgain(measured, floors[id].floor)) return { ...best, attempts: attempt }
    }
  }
  /**
   * Continuous scrolling down grid 0 for 3 s, 400 px (20 rows) every animation frame, natively below the scroll cap and
   * past it (a cap of 50,000 px) through the grid's own wheel handling, which takes the synthetic wheel events a page
   * cannot scroll with. The animation-frame intervals and the long tasks started meanwhile are what flicking through
   * wide results feels like.
   */
  const wheelLongTasks = []
  async function wheelSegment(name, cap, trackLongTasks = true) {
    await segment(name)
    await page.evaluate(value => window.__variaGrid.setScrollCap(value), cap)
    const result = await page.evaluate(async ({ label, scrollerPart }) => {
      const frame = () => new Promise(done => requestAnimationFrame(done))
      const scroller = document.querySelector(scrollerPart)
      scroller.scrollTop = 0
      scroller.scrollLeft = 0
      for (let index = 0; index < 5; index++) await frame()
      const box = scroller.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2, intervals = []
      const started = performance.now()
      let last = started
      while (performance.now() - started < 3000) {
        const wheel = new WheelEvent('wheel', { deltaY: 400, deltaMode: 0, clientX: x, clientY: y, bubbles: true, cancelable: true })
        scroller.dispatchEvent(wheel)
        if (!wheel.defaultPrevented) scroller.scrollTop += 400
        await frame()
        const now = performance.now()
        intervals.push(now - last)
        last = now
      }
      const start = window.__benchSegments.findLast(item => item.name === label).at
      return { intervals, rows: Number(window.__benchView().signature.split(':')[0]), long: window.__benchLongTasks.filter(task => task.at >= start && task.ms > 50).map(task => task.ms) }
    }, { label: name, scrollerPart: `${resultGridSelector()} ${gridPart.scroller}` })
    await page.evaluate(() => window.__variaGrid.setScrollCap())
    if (!(result.rows > 1000)) throw new Error(`${name}: the grid scrolled to row ${result.rows} only.`)
    if (trackLongTasks) wheelLongTasks.push(...result.long)
    return [percentile(result.intervals, 95), 'ms', `${result.intervals.length} animation frames in 3 s at 400 px a frame, to row ${result.rows.toLocaleString('en-US')}; median ${percentile(result.intervals, 50).toFixed(1)} ms, longest ${Math.max(...result.intervals).toFixed(1)} ms; long tasks ${JSON.stringify(result.long)}`]
  }
  const jumpLongTasks = []
  await segment('300 columns')
  await run('-- varia-fake: sets=X1*5000')
  await expect(cell(0, 0)).toHaveText(String(shapes.X1.row(0)[0]))
  await cell(0, 0).click()
  const wide = await jumpSegment('300 columns: jumps', 60, 'grid.x1.jumpTaskP95Ms')
  jumpLongTasks.push(...wide.long)
  record('grid.x1.jumpFrameP95Ms', percentile(wide.stats.frames, 95), 'ms', `${wide.stats.frames.length} frames over 60 jumps, max ${Math.max(...wide.stats.frames).toFixed(1)} ms`)
  record('grid.x1.jumpTaskP95Ms', percentile(wide.tasks, 95), 'ms', `main-thread task time per jump over 60 jumps, median ${percentile(wide.tasks, 50).toFixed(1)} ms, max ${Math.max(...wide.tasks).toFixed(1)} ms; attempt ${wide.attempt} of ${wide.attempts}`)
  const wideCache = wide.stats.client
  if (!(wideCache.workerColumns > 0)) throw new Error(`The worker cached no columns after 60 jumps over 300 columns: ${JSON.stringify(wideCache)}.`)
  record('grid.x1.cache.viewBytesPerColumn', (wideCache.workerBytes - wideCache.workerWireBytes) / wideCache.workerColumns, 'bytes', `${wideCache.workerPages} pages of 300 columns cached after 60 jumps, ${(wideCache.workerBytes / 1048576).toFixed(1)} MiB charged for ${(wideCache.workerWireBytes / 1048576).toFixed(1)} MiB of page bytes`)
  record('grid.x1.elements', wide.stats.nodes, 'elements', `1 grid of 300 columns, ${view.width} × ${view.height} window`)
  await jump(0, 0)
  await segment('300 columns: across')
  await resetStats()
  const steps = await page.evaluate(async scrollerPart => {
    const scroller = document.querySelector(scrollerPart)
    let count = 0
    while (scroller.scrollLeft < scroller.scrollWidth - scroller.clientWidth - 1) {
      scroller.scrollLeft += 120
      count++
      await new Promise(done => requestAnimationFrame(done))
    }
    await new Promise(done => requestAnimationFrame(done))
    return count
  }, gridPart.scroller)
  const across = await stats()
  record('grid.x1.horizontalFrameP95Ms', percentile(across.frames, 95), 'ms', `${across.frames.length} frames over ${steps} steps of 120 px, max ${Math.max(...across.frames).toFixed(1)} ms`)
  record('grid.x1.wheelIntervalP95Ms', ...await wheelSegment('300 columns: wheel', undefined))
  record('grid.x1.virtualWheelIntervalP95Ms', ...await wheelSegment('300 columns: wheel past the cap', 50_000))

  // 300 columns with 4 pinned columns, 1 hidden column and 1 reordered column: measures the sticky pinned-cell pool,
  // MappedColumnAxis, visibleTileColumns and widened selection paint window under horizontal and wheel scrolling.
  await segment('300 columns: pinned')
  const pinnedOrder = Array.from({ length: 300 }, (_, i) => i)
  ;[pinnedOrder[6], pinnedOrder[7]] = [pinnedOrder[7], pinnedOrder[6]]
  await page.evaluate(order => window.__variaGrid.setColumnLayout({ pinned: [0, 1, 2, 3], hidden: [5], order }), pinnedOrder)
  await page.evaluate(async scrollerPart => {
    const scroller = document.querySelector(scrollerPart)
    scroller.scrollTop = 0
    scroller.scrollLeft = 0
    await new Promise(done => requestAnimationFrame(done))
    await new Promise(done => requestAnimationFrame(done))
  }, `${resultGridSelector()} ${gridPart.scroller}`)
  await expect.poll(() => page.evaluate(sel => document.querySelectorAll(sel).length, `${resultGridSelector()} ${gridPart.headPin}`)).toBe(1)
  await resetStats()
  const pinnedSteps = await page.evaluate(async scrollerPart => {
    const scroller = document.querySelector(scrollerPart)
    let count = 0
    while (scroller.scrollLeft < scroller.scrollWidth - scroller.clientWidth - 1) {
      scroller.scrollLeft += 120
      count++
      await new Promise(done => requestAnimationFrame(done))
    }
    await new Promise(done => requestAnimationFrame(done))
    return count
  }, gridPart.scroller)
  const pinnedAcross = await stats()
  record('grid.x1.pinned.elements', pinnedAcross.nodes, 'elements', `1 grid of 300 columns (4 pinned, 1 hidden, 1 reordered), ${view.width} × ${view.height} window`)
  record('grid.x1.pinned.horizontalFrameP95Ms', percentile(pinnedAcross.frames, 95), 'ms', `${pinnedAcross.frames.length} frames over ${pinnedSteps} steps of 120 px, max ${Math.max(...pinnedAcross.frames).toFixed(1)} ms`)
  record('grid.x1.pinned.wheelIntervalP95Ms', ...await wheelSegment('300 columns: pinned wheel', undefined, false))
  await page.evaluate(() => window.__variaGrid.setColumnLayout({ pinned: [], hidden: [] }))

  // 300 bit columns: the narrowest columns put the most cells in view.
  await segment('narrow columns')
  await run('-- varia-fake: sets=X2*5000')
  await expect(cell(0, 0)).toHaveText(shapes.X2.row(0)[0])
  await cell(0, 0).click()
  const narrow = await jumpSegment('narrow columns: jumps', 40, 'grid.x2.jumpTaskP95Ms')
  jumpLongTasks.push(...narrow.long)
  record('grid.x2.jumpTaskP95Ms', percentile(narrow.tasks, 95), 'ms', `main-thread task time per jump over 40 jumps, median ${percentile(narrow.tasks, 50).toFixed(1)} ms, max ${Math.max(...narrow.tasks).toFixed(1)} ms; frame() p95 ${percentile(narrow.stats.frames, 95).toFixed(1)} ms; attempt ${narrow.attempt} of ${narrow.attempts}`)
  record('grid.x2.elements', narrow.stats.nodes, 'elements', `1 grid of 300 bit columns, ${view.width} × ${view.height} window`)
  record('grid.x2.wheelIntervalP95Ms', ...await wheelSegment('narrow columns: wheel', undefined))
  record('grid.x2.virtualWheelIntervalP95Ms', ...await wheelSegment('narrow columns: wheel past the cap', 50_000))
  record('grid.wide.wheelLongTasks', wheelLongTasks.length, 'tasks', `over 50 ms in those four wheel segments: ${wheelLongTasks.length ? wheelLongTasks.join(', ') + ' ms' : 'none'}`)
  record('grid.jump.longTasks', jumpLongTasks.length, 'tasks', `over 50 ms in the 300-column and bit-column jump segments (a segment with one runs once more, and the better attempt counts): ${jumpLongTasks.length ? jumpLongTasks.join(', ') + ' ms' : 'none'}; attempts ${wide.attempt} and ${narrow.attempt}`)

  /**
   * The transposed orientation (GridView's `transposed`, turned on by test mode's `__variaGrid.setOrientation`): a grid
   * draws its result's columns as rows and its first 4,095 rows as columns, reading tiles of 32 rows by 128 columns and
   * storing nothing. Every segment's name starts with "transposed", and its long tasks are its own (grid.transposed.*),
   * so the entries above and grid.longTasks stay comparable with runs before the orientation existed. A page store that
   * costs more to read (compressed pages, say) shows here first: a jump across T1 reads up to four tiles of 4,096 long
   * values, each from 8 pages of 16,384 cells.
   */
  const transposedLong = []
  const longIn = label => page.evaluate(value => {
    const start = window.__benchSegments.findLast(item => item.name === value).at
    return window.__benchLongTasks.filter(task => task.at >= start && task.ms > 50).map(task => task.ms)
  }, label)
  const orient = transposed => page.evaluate(value => window.__variaGrid.setOrientation(value), transposed)
  const painted = () => expect.poll(() => page.evaluate(() => { const now = window.__benchView(); return now.rows > 0 && now.loading === 0 }), { timeout: 60000 }).toBe(true)
  /** 3 s of scrolling grid 0 by `dx` and `dy` px every animation frame: the frame intervals, and where it got to. */
  const scrollBy = (dx, dy) => page.evaluate(async ({ dx, dy, scrollerPart }) => {
    const frame = () => new Promise(done => requestAnimationFrame(done))
    const scroller = document.querySelector(scrollerPart)
    scroller.scrollTop = 0
    scroller.scrollLeft = 0
    for (let index = 0; index < 5; index++) await frame()
    const intervals = [], started = performance.now()
    let last = started
    while (performance.now() - started < 3000) {
      scroller.scrollLeft += dx
      scroller.scrollTop += dy
      await frame()
      const now = performance.now()
      intervals.push(now - last)
      last = now
    }
    return { intervals, top: scroller.scrollTop, left: scroller.scrollLeft }
  }, { dx, dy, scrollerPart: `${resultGridSelector()} ${gridPart.scroller}` })

  // The widest result there is, 4,096 columns of long text, over 5,000 rows: 4,096 drawn rows by 4,095 drawn columns.
  await segment('transposed: 4,096 columns')
  await run('-- varia-fake: sets=T1*5000', 120000)
  // The first tile of the widest result is the costliest read there is (pages of 4,096 long values, encoded on first
  // read), and a CI runner has taken more than the default 5 s for it: the waits here are generous and return early.
  const cold = { timeout: 60000 }
  await expect(cell(0, 0)).toHaveText(shapes.T1.row(0)[0], cold)
  await cell(0, 0).click()
  await orient(true)
  await expect(matching(grid(), transposedGridSelector)).toHaveCount(1)
  await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, transposed, 4,096 columns as rows, the first 4,095 of 5,000 rows as columns')
  // Cells are named by the result's row and column whatever the orientation: each shows the value the table showed.
  for (const [row, column] of [[0, 0], [3, 2], [1, 7]]) await expect(transposedCell(grid(), row, column)).toHaveText(shapes.T1.row(row)[column], cold)
  await expect(transposedName(grid(), 2)).toHaveText(shapes.T1.columns[2].name)
  await expect(grid().locator(gridPart.nameCell).filter({ visible: true }).first()).toContainText(shapes.T1.columns[0].name)
  await expect(grid().getByRole('columnheader', { name: 'Row 1', exact: true })).toBeVisible()
  // The selection is the table's own: the cell clicked there is still the active one.
  expect(await activeText()).toBe(shapes.T1.row(0)[0])
  await painted()
  const turned = await jumpSegment('transposed: jumps', 40, 'grid.transposed.jumpTaskP95Ms')
  transposedLong.push(...turned.long)
  record('grid.transposed.jumpFrameP95Ms', percentile(turned.stats.frames, 95), 'ms', `${turned.stats.frames.length} frames over 40 jumps, max ${Math.max(...turned.stats.frames).toFixed(1)} ms; attempt ${turned.attempt} of ${turned.attempts}`)
  record('grid.transposed.jumpTaskP95Ms', percentile(turned.tasks, 95), 'ms', `main-thread task time per jump over 40 jumps, median ${percentile(turned.tasks, 50).toFixed(1)} ms, max ${Math.max(...turned.tasks).toFixed(1)} ms; attempt ${turned.attempt} of ${turned.attempts}`)
  record('grid.transposed.jumpPaintP95Ms', percentile(turned.paints, 95), 'ms', `jump → painted over 40 jumps, median ${percentile(turned.paints, 50).toFixed(0)} ms, max ${Math.max(...turned.paints).toFixed(0)} ms`)
  record('grid.transposed.elements', turned.stats.nodes, 'elements', `1 grid of 4,096 drawn rows by 4,095 drawn columns, ${view.width} × ${view.height} window`)
  const scrolls = {}
  for (const [name, dx, dy] of [['horizontal', 400, 0], ['vertical', 0, 400]]) {
    const label = `transposed: ${name} scroll`
    await jump(0, 0).catch(() => {})
    await segment(label)
    await resetStats()
    const scrolled = await scrollBy(dx, dy)
    const frames = (await stats()).frames
    if (!(Math.max(scrolled.top, scrolled.left) > 10_000)) throw new Error(`${label}: the grid scrolled to ${scrolled.left}, ${scrolled.top} only.`)
    transposedLong.push(...await longIn(label))
    scrolls[name] = { frames, intervals: scrolled.intervals }
  }
  const scrollDetail = name => `${scrolls[name].frames.length} frames in 3 s at 400 px a frame, max ${Math.max(...scrolls[name].frames).toFixed(1)} ms; animation-frame interval p95 ${percentile(scrolls[name].intervals, 95).toFixed(1)} ms, longest ${Math.max(...scrolls[name].intervals).toFixed(1)} ms`
  record('grid.transposed.horizontalFrameP95Ms', percentile(scrolls.horizontal.frames, 95), 'ms', scrollDetail('horizontal'))
  record('grid.transposed.verticalFrameP95Ms', percentile(scrolls.vertical.frames, 95), 'ms', scrollDetail('vertical'))
  record('grid.transposed.scrollIntervalP95Ms', Math.max(percentile(scrolls.horizontal.intervals, 95), percentile(scrolls.vertical.intervals, 95)), 'ms', `the worse of the two: across ${percentile(scrolls.horizontal.intervals, 95).toFixed(1)} ms, down ${percentile(scrolls.vertical.intervals, 95).toFixed(1)} ms`)
  await jump(0, 0).catch(() => {})

  // The most cells in view: 300 bit columns, whose drawn columns are the narrowest there are.
  await segment('transposed: narrow columns')
  await run('-- varia-fake: sets=X2*5000')
  await expect(cell(0, 0)).toHaveText(shapes.X2.row(0)[0])
  await cell(0, 0).click()
  await orient(true)
  await expect(matching(grid(), transposedGridSelector)).toHaveCount(1)
  await expect(transposedCell(grid(), 2, 1)).toHaveText(shapes.X2.row(2)[1])
  await painted()
  const turnedNarrow = await jumpSegment('transposed: narrow jumps', 40, 'grid.transposed.narrow.jumpTaskP95Ms')
  transposedLong.push(...turnedNarrow.long)
  record('grid.transposed.narrow.jumpTaskP95Ms', percentile(turnedNarrow.tasks, 95), 'ms', `main-thread task time per jump over 40 jumps, median ${percentile(turnedNarrow.tasks, 50).toFixed(1)} ms, max ${Math.max(...turnedNarrow.tasks).toFixed(1)} ms; frame() p95 ${percentile(turnedNarrow.stats.frames, 95).toFixed(1)} ms; attempt ${turnedNarrow.attempt} of ${turnedNarrow.attempts}`)
  record('grid.transposed.narrow.elements', turnedNarrow.stats.nodes, 'elements', `1 grid of 300 drawn rows by 4,095 drawn columns, ${view.width} × ${view.height} window`)
  await jump(0, 0).catch(() => {})

  // Rows streaming into a transposed grid: 4,095 rows of 300 columns at 1,000 a second, in pages of 64, so it gains 64
  // drawn columns at a time without being built again.
  await segment('transposed: streaming')
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('-- varia-fake: sets=X1*4095@1000')
  await page.evaluate(() => { for (const element of document.querySelectorAll('[data-result-grid]')) element.dataset.stale = '' })
  await page.keyboard.press('F5')
  // The orientation is the view's own state, so the new run's grid is turned once it is there.
  await expect(page.locator(`${resultGridSelector()}:not([data-stale])`)).toHaveCount(1)
  await orient(true)
  await expect(matching(grid(), transposedGridSelector)).toHaveCount(1)
  const turnedStart = { task: await taskSeconds(), wall: performance.now() }
  await expect(status()).toContainText(/^Completed · /, { timeout: 60000 })
  const turnedSeconds = (performance.now() - turnedStart.wall) / 1000, turnedBusy = await taskSeconds() - turnedStart.task
  await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, transposed, 300 columns as rows, 4,095 rows as columns')
  transposedLong.push(...await longIn('transposed: streaming'))
  record('grid.transposed.stream.busyPercent', turnedBusy / turnedSeconds * 100, '%', `main-thread task time ${turnedBusy.toFixed(2)} s of ${turnedSeconds.toFixed(1)} s while rows of 300 columns streamed in at 1,000 a second, to 4,095`)
  record('grid.transposed.longTaskMaxMs', Math.max(0, ...transposedLong), 'ms', `the longest of ${transposedLong.length} long tasks over 50 ms in the transposed segments: ${transposedLong.length ? transposedLong.join(', ') + ' ms' : 'none'}; jump attempts ${turned.attempt} and ${turnedNarrow.attempt}`)

  await segment('stacked sets')
  await run('-- varia-fake: sets=M1*1000')
  const lastGrid = outputPane(page).getByRole('grid', { name: 'Result 1000 of 1000, 1 row, 1 column', exact: true })
  for (let index = 0; index < 400 && !(await lastGrid.count()); index++) {
    await outputPane(page).locator(part.resultStack).evaluate(stack => { stack.scrollTop += stack.clientHeight * 4 })
    await page.waitForTimeout(25)
  }
  await expect(lastGrid).toBeVisible()

  await segment('a 2 MB value')
  await run('-- varia-fake: sets=L1*3')
  await cell(2, 1).click()
  await expect(cellPreview(page)).toBeVisible()
  await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
  await expect(documentTabs(page).getByRole('tab').filter({ hasText: 'doc1.xml' })).toHaveAttribute('aria-selected', 'true', { timeout: 30000 })
  // The value fills in a chunk a frame, formatted as one line per item plus its root's two (as results-smoke checks).
  const items = shapes.L1.row(2)[1].split('<item ').length - 1
  const lastLine = async () => Math.max(...(await page.locator('.margin-view-overlays .line-numbers').allTextContents()).map(Number))
  await expect.poll(async () => { await textbox().focus(); await page.keyboard.press('Control+End'); return lastLine() }, { timeout: 30000 }).toBe(2 + 4 * items)
  await page.keyboard.press('Control+W')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(1)
  await cellPreview(page).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  await expect(cellPreview(page)).toHaveCount(0)

  // Each long task, by the segment it started in. results-smoke holds every segment to 50 ms (with one retry); here the
  // count is reported and only the longest has a floor, which a freeze would break.
  // The transposed segments report their own (grid.transposed.longTaskMaxMs), so these two stay comparable with earlier runs.
  const all = await page.evaluate(() => window.__benchTasks())
  const segments = all.segments, segmentOf = task => segments.findLast(item => item.at <= task.at)?.name ?? 'start'
  const firstPaint = segments.find(item => item.name === 'first paint').at
  const tasks = all.tasks.filter(task => task.at >= firstPaint && !segmentOf(task).startsWith('transposed'))
  const by = tasks.map(task => `${segmentOf(task)} ${task.ms} ms`)
  record('grid.longTasks', tasks.filter(task => task.ms > 50).length, 'tasks', `from the first paint to the 2 MB value: ${by.length ? by.join(', ') : 'none'}`)
  record('grid.longTaskMaxMs', Math.max(0, ...tasks.map(task => task.ms)), 'ms', `the longest of ${tasks.length} long tasks`)

  // Additional scenarios run after the original long-task window so its thresholds remain comparable.
  await segment('prepare output splits')
  const group = await measureOutputs({ app, page, stats, resetStats, heapBytes, segment, stress })
  const full = await page.evaluate(() => window.__benchTasks())
  const splitStart = full.segments.find(item => item.name === 'prepare output splits').at
  const outputTasks = full.tasks.filter(task => (task.at < firstPaint || task.at >= splitStart) && task.ms > 50)
  const details = outputTasks.map(task => `${full.segments.findLast(item => item.at <= task.at)?.name ?? 'remount'} ${task.ms} ms`)
  record('grid.output.longTasks', outputTasks.length, 'tasks', `over 50 ms in hidden-output and split workloads: ${details.join(', ') || 'none'}`)
  const active = group.jumps.map(samples => samples.at(-1))
  record('grid.output.activeJumpP95Ms', percentile(active, 95), 'ms', `active query, ${active.length} jumps with three peers: ${round(active)}`)
  record('grid.output.peerJumpP95Ms', percentile(group.jumps.flatMap(samples => samples.slice(0, -1)), 95), 'ms', 'three other grids during the same jumps')
  record('grid.output.frameP95Ms', percentile(group.frames, 95), 'ms', `${group.frames.length} grid frames across four queries`)
  record('grid.output.messagesMs', percentile(group.restores, 50), 'ms', `restore Messages, median of five: ${round(group.restores)}`)
  record('grid.output.stackMs', percentile(group.stacks, 50), 'ms', `slowest of four stacks of 1,000 results, median of five: ${round(group.stacks)}`)
  record('grid.output.twoWindowsP95Ms', percentile(group.profileSamples.flat(), 95), 'ms', 'four grids in main plus one in a query window, profiles open, two rounds')
  record('grid.output.readPeak', group.meter.peak, 'requests', `${group.meter.reads} worker reads including prefetch and detail`)
  record('grid.output.heapGrowthMb', group.growth, 'MB', 'after two rounds and closing all but one query, collected at both ends')
  record('grid.output.uiWindows', group.cache.uiWindows, 'windows', 'one remaining grid after the split editors close')
  record('grid.output.workerMiB', group.cache.workerBytes / 1048576, 'MiB', `${group.cache.workerPages} worker pages with one remaining grid`)
  console.log(`Integrated output scenarios took ${(group.duration / 1000).toFixed(1)} s.`)
  await segment('folded result panels')
  const folded = await measureFoldedOutput(page)
  record('grid.output.foldedJumpP95Ms', percentile(folded.jumps, 95), 'ms', `${folded.width.toFixed(1)} px output, Column Profile and Pivot folded, ${folded.jumps.length} jumps over 100,000 rows: ${round(folded.jumps)}`)
  await close()

  if (live) {
    step = 'live copy'
    await launch(baseEnv)
    await connectLive(app, page, expect)
    const eol = process.platform === 'win32' ? '\r\n' : '\n'
    const copyRows = 100_000
    const expected = Array.from({ length: copyRows }, (_, index) => liveRow(index + 1).map(value => value ?? 'NULL').join('\t')).join(eol)
    await run(liveRowsSql(copyRows), 120000)
    await stopIfLowMemory(page, 'live copy')
    await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 100,000 rows, 8 columns')
    await cell(0, 0).click()
    await page.keyboard.press('Control+A')
    await app.evaluate(({ clipboard }) => clipboard.writeText(''))
    const copyStarted = performance.now()
    await page.keyboard.press('Control+C')
    // Electron's clipboard reads are asynchronous.
    await expect.poll(() => app.evaluate(async ({ clipboard }) => (await clipboard.readText()).length), { intervals: [20], timeout: 60000 }).toBe(expected.length)
    const copyMs = performance.now() - copyStarted
    if (await app.evaluate(({ clipboard }) => clipboard.readText()) !== expected) throw new Error('The live copy differs from the rows the server returned.')
    record('grid.live.copyMs', copyMs, 'ms', `${copyRows.toLocaleString('en-US')} rows × 8 columns, ${(Buffer.byteLength(expected) / 1e6).toFixed(1)} MB of text`)

    step = 'live save'
    const saveRows = 1_000_000, file = join(saves, 'grid-bench.csv')
    await run(liveRowsSql(saveRows), 180000)
    await stopIfLowMemory(page, 'live save')
    await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 1,000,000 rows, 8 columns')
    // Copy above uses the default without headers; this export measures a CSV with its column names included.
    expect(await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.saveColumnHeaders': true })))
      .toMatchObject({ ok: true, value: { values: { 'queryResults.grid.saveColumnHeaders': true } } })
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, file)
    await cell(0, 0).click()
    const saveStarted = performance.now()
    await page.keyboard.press('Control+S')
    await expect(jobNotice(page)).toHaveText('Saved 1,000,000 rows to grid-bench.csv.', { timeout: 120000 })
    const saveMs = performance.now() - saveStarted
    const saved = await readFile(file)
    let lineCount = 0
    for (let index = saved.indexOf(10); index !== -1; index = saved.indexOf(10, index + 1)) lineCount++
    if (lineCount !== saveRows + 1) throw new Error(`The saved CSV has ${lineCount} lines, not ${saveRows + 1}.`)
    const csvField = value => value === null ? '' : value === '' || /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
    const csvLine = values => values.map(csvField).join(',') + '\r\n'
    expect(saved.subarray(0, 4096).toString('utf8').startsWith('\uFEFF' + csvLine(liveColumns) + csvLine(liveRow(1)))).toBe(true)
    expect(saved.subarray(saved.lastIndexOf(10, saved.length - 2) + 1).toString('utf8')).toBe(csvLine(liveRow(saveRows)))
    record('grid.live.saveMs', saveMs, 'ms', `${saveRows.toLocaleString('en-US')} rows × 8 columns as CSV, ${(saved.length / 1e6).toFixed(0)} MB`)
    await close()
  }

  await writeFile(output, JSON.stringify({
    harness: 'grid', date: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version,
    cpus: cpus().length, cpu: cpus()[0]?.model ?? 'unknown', memoryBytes: totalmem(), view, live, stress, metrics
  }, null, 2) + '\n')
  console.log(`Grid benchmarks written to ${output}.`)
} catch (error) {
  await page?.screenshot({ path: resolve('artifacts', 'grid-bench-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await close().catch(() => {})
  for (const directory of [profile, control, saves]) await rm(directory, { recursive: true, force: true })
}
