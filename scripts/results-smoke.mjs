// The results grid against the fake backend's synthetic result sets (`-- varia-fake:` scripts, tests/fixtures/backend):
// streaming, a million rows past the scroll cap, wide results, stacked sets, ARIA, selection and copy, column resizing,
// Save Results As, XML, JSON and plan values in their own tabs, Messages, lifecycle, the memory indicator, the grid's
// menu, styling, panes and tabs. Then, with VARIA_TEST_SQL_SERVER set, part B repeats the essentials against that
// server through the Release backend. No assertion depends on absolute pixel sizes.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { shapes } from '../tests/fixtures/backend/shapes.mjs'
import { fixturePlan } from '../tests/fixtures/plans/model.mjs'
import { fitStatement } from '../src/renderer/src/plans/geometry.ts'
import { layoutPlans } from '../src/renderer/src/plans/layout.ts'
import { connectLive, liveColumns, liveRow, liveRowsSql } from './fixtures/live-rows.mjs'
import { checkClientStatistics } from './fixtures/client-statistics.mjs'
import { dragStrip, enlargeOutput, pinStackedResults, sizeResultStack, stripSize, stripValues, sizeOutput } from './fixtures/results-pane.mjs'
import { expandExplorerPath, explorerRow } from './fixtures/explorer-tree.mjs'
import { focusRingSides } from './fixtures/focus-ring.mjs'
import {
  activeDocument, activeDocumentName, closeDocumentButton, dockQueryPopoutBack, documentTab, documentTabId, editorGroupForDocument, editorGroups, focusQueryWindow, withHiddenWindow, moveQueryToWindow, newQueryInGroupButton, anyResultGrid, captionAt, captionButtonsCut, captionFits, tabThroughFilters, cellPreview, cellPreviewFindClear, cellPreviewFindCount, cellPreviewMatchShown, inactiveGridState, comparisonControls, comparisonSidesCut, comparisonTools, comparisonToolsFold, comparisonToolsNeed, setComparisonToolsWidth, nameCut, namedResultGrid, resultFacts, backendReady, columnProfile, documentTabs, emptyState, emptyStateDetail, emptyStateIcon, emptyStateTitle, errorBanner, errorMessages, errorMessagesText, explorerTree, gridCell, gridCellSelector, gridPart, jobNotice,
  jobProgress, kindIcon, runSummaryShown, searchTextFit, localGrid, localGridFrame, moreResultsTools, openOutputProgress, outputPosition, outputProgress, operationCancel, operationNotice, operationProgress, lostServerRows, matching, memoryBreakdown, memoryIndicator, memorySaved, memoryUsage, menuItemNames, messageLines, messages, messagesSash, messagesStrip, outputAnnouncer, outputEmpty, outputPane, outputStatus,
  outputSash, outputToolbar, outputView, outputViews, showOutput, part, planViewer, planCanvas, queryBar, queryBarButton, queryFacts, queryPlanButton, clickQueryPlanOption, queryStatus, quickInput, quickInputActive, quickInputRows, resultClose, resultGrid, resultSplitters, resultsToolbar, resultsToolbarFit, resultsToolsMenu, resultToggle, statusBar,
  pivotFacts, pivotPanel, pivotSource, profileCard, resultEntryKey, profileFigures, resultsSearchAnnouncer, resultsSearchCount, statusSegment, toastAnnouncer, toastMessage, toasts, toolbarButton, transposedCell, transposedGridSelector, transposedName, unsavedMark, connectDialogWindow, dialogClosed, dialogWindow, pressToClose, submitConnect, editorTextbox } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'results-profile-'))
const control = await mkdtemp(resolve('artifacts', 'results-control-'))
await mkdir(join(control, 'hold'))
// Off Windows a headless run has no keyring: the saved index's key is protected by the reversible test cipher, so the Memory
// panel's Saved on disk line reads Encrypted on every platform.
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, ...process.platform === 'win32' ? {} : { VARIA_TEST_SAFE_STORAGE: 'test' } }
delete env.ELECTRON_RUN_AS_NODE
const linux = process.platform === 'linux', eol = process.platform === 'win32' ? '\r\n' : '\n'
// Renderer tasks in the measured segments, from a trace of the renderer's main thread: none with 50 ms of CPU time on
// Linux (100 ms elsewhere; up to twice that on a slow runner, where a segment says so in plain blocks), and none of 250 ms
// by the clock; a segment over either runs once more before it fails. A shared machine stretches short tasks by the clock
// (a 36 ms task had 7 ms of CPU time), which made clock-only limits flaky; the CPU time is what the grid itself spends.
const cpuLimit = linux ? 50 : 100, clockLimit = 250
const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
if (process.env.VARIA_TEST_SQL_SERVER && liveUser && process.env.VARIA_TEST_SQL_PASSWORD === undefined) throw new Error('VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.')
// Part B relaunches the app on the real backend; every helper below follows these to the current one.
let application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
let child = application.process()
const watchdog = setTimeout(() => { console.error('Results suite exceeded its time limit.'); child?.kill(); process.exit(1) }, 900_000)
let page = await application.firstWindow()
page.setDefaultTimeout(30000)
const failures = [], cleanups = []
page.on('pageerror', error => failures.push(error.message))

const textbox = () => editorTextbox(page)
const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText())
const setClipboard = text => application.evaluate(({ clipboard }, value) => clipboard.writeText(value), text)
const status = () => outputStatus(page)
const queryTabs = () => documentTabs(page).getByRole('tab')
const server = () => page.getByLabel('Query Server', { exact: true })
/** A result's grid by the result's name, as its accessible name starts ("Result 2 of 3, …"). */
const grid = (name = 'Result 1') => resultGrid(page, name)
const scroller = (name = 'Result 1') => grid(name).locator(gridPart.scroller)
const cell = (row, column, of = grid()) => gridCell(of, row, column)
const header = (name, of = grid()) => of.getByRole('columnheader', { name, exact: true })
/** A grid's strip, beside the grid rather than inside its table structure. */
const strip = (name = 'Result 1') => grid(name).locator('xpath=..').locator(gridPart.strip)
/** A row's number as drawn in the sticky row-number column (screen readers read the row's own header instead). */
const rowNumber = (row, of = grid()) => of.locator(gridPart.rowNumber + ':visible').filter({ hasText: new RegExp(`^${row + 1}$`) })
const outputTab = name => outputView(page, name)
const planParseCalls = async () => (await readFile(join(control, 'calls.jsonl'), 'utf8')).split('\n').filter(line => line.includes('"method":"plans.parse"')).length
const stats = () => page.evaluate(() => window.__variaGrid.stats())
const w1 = row => shapes.W1.row(row).map(value => value ?? 'NULL')
const w1Names = shapes.W1.columns.map(column => column.name)
const tsv = rows => rows.map(row => row.join('\t')).join(eol)
const p95 = values => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0 }
async function typeSql(sql) {
  await textbox().focus()
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
}
/** Runs a script and waits until the status line says it ended (or, with `running`, that it is executing). */
async function run(sql, { running = false } = {}) {
  await typeSql(sql)
  await page.keyboard.press('F5')
  if (running) await expect(status()).toContainText(/^Executing · /)
  else await expect(status()).toContainText(/^Completed( with errors)? · /)
}
/** The active cell as screen readers find it: the element `aria-activedescendant` names, with its row and column. */
const active = (name = 'Result 1') => grid(name).evaluate(root => {
  const id = root.getAttribute('aria-activedescendant'), element = id ? document.getElementById(id) : null
  if (!element || !root.contains(element)) return { id, resolved: false }
  return {
    id, resolved: true, role: element.getAttribute('role'), row: Number(element.parentElement.getAttribute('aria-rowindex')) - 2, column: Number(element.getAttribute('aria-colindex')) - 2,
    selected: element.getAttribute('aria-selected'), label: element.getAttribute('aria-label'), text: element.textContent
  }
})
/** Records the active cell's name each time aria-activedescendant moves, as a screen reader reads it then. */
const watchActiveNames = (name = 'Result 1') => grid(name).evaluate(root => {
  window.__variaActiveObserver?.disconnect()
  window.__variaActiveNames = []
  window.__variaActiveObserver = new MutationObserver(() => {
    const element = document.getElementById(root.getAttribute('aria-activedescendant'))
    window.__variaActiveNames.push(element?.getAttribute('aria-label') ?? element?.textContent ?? '')
  })
  window.__variaActiveObserver.observe(root, { attributes: true, attributeFilter: ['aria-activedescendant'] })
})
const activeNames = () => page.evaluate(() => { window.__variaActiveObserver.disconnect(); return window.__variaActiveNames })
/** The active cell once keys and drags are painted: its row and the scroll position no longer change. */
async function settled(name = 'Result 1') {
  const position = async () => JSON.stringify([(await active(name)).row, await scroller(name).evaluate(element => element.scrollTop)])
  let previous
  await expect.poll(async () => { const now = await position(), same = now === previous; previous = now; return same }, { intervals: [100] }).toBe(true)
  return active(name)
}
/** The first and last row numbers drawn inside the grid's body; NaN, which fails every comparison, before a scroll's rows are drawn
 * (Math.min of none is Infinity, which passed `toBeGreaterThan` polls before any row was there). */
const visibleRows = (name = 'Result 1') => grid(name).evaluate((root, gridPart) => {
  const body = root.querySelector(gridPart.scroller).getBoundingClientRect(), head = root.querySelector(gridPart.head).getBoundingClientRect()
  const numbers = [...root.querySelectorAll(gridPart.row)].filter(row => row.style.display !== 'none').filter(row => {
    const box = row.getBoundingClientRect()
    return box.top >= head.bottom - 1 && box.bottom <= body.bottom + 1
  }).map(row => Number(row.querySelector(gridPart.rowHeader).textContent))
  return numbers.length === 0 ? [NaN, NaN] : [Math.min(...numbers), Math.max(...numbers)]
}, gridPart)
/** The shown rows' numbers in DOM order, which browse-mode screen readers follow: ascending, whatever was scrolled. */
const rowOrder = (name = 'Result 1') => grid(name).evaluate((root, row) => [...root.querySelectorAll(row)].filter(item => item.style.display !== 'none').map(item => Number(item.getAttribute('aria-rowindex'))), gridPart.row)
const ascending = values => values.length > 0 && values.every((value, index) => index === 0 || value > values[index - 1])
/** True when the element is drawn inside the grid's body, not scrolled away. */
const insideGrid = locator => locator.evaluate((element, { grid, scroller }) => {
  const root = element.closest(grid), box = element.getBoundingClientRect(), body = root.querySelector(scroller).getBoundingClientRect()
  return element.style.display !== 'none' && box.left >= body.left - 1 && box.right <= body.right + 1 && box.top >= body.top - 1 && box.bottom <= body.bottom + 1
}, { grid: gridPart.root, scroller: gridPart.scroller })
/** How many cells inside the grid's body are still waiting for their rows. */
const loadingInView = (name = 'Result 1') => grid(name).evaluate((root, gridPart) => {
  const body = root.querySelector(gridPart.scroller).getBoundingClientRect(), head = root.querySelector(gridPart.head).getBoundingClientRect()
  return [...root.querySelectorAll(gridPart.loadingCell)].filter(cell => {
    const box = cell.getBoundingClientRect()
    return cell.style.display !== 'none' && cell.parentElement.style.display !== 'none' && box.width > 0 && box.right > body.left && box.left < body.right && box.bottom > head.bottom && box.top < body.bottom
  }).length
}, gridPart)
let tracer
/**
 * Traces the renderer from now on; the returned function stops and gives the main thread's `tasks` (clock and CPU ms, and
 * what each did), the CPU ms its animation frames took after the page's last `console.timeStamp(mark)` (`framesAfter`), and
 * the CPU ms between each `mark` and the next `mark end` (`spans`).
 */
async function startTrace() {
  if (tracer?.page !== page) tracer = { page, cdp: await page.context().newCDPSession(page) }
  const { cdp } = tracer, events = []
  const collect = data => { for (const event of data.value) events.push(event) }
  cdp.on('Tracing.dataCollected', collect)
  const complete = new Promise(done => cdp.once('Tracing.tracingComplete', done))
  // DevTools' timeline category names the main thread's tasks RunTask, with their thread (CPU) time.
  await cdp.send('Tracing.start', { traceConfig: { includedCategories: ['toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline'] }, transferMode: 'ReportEvents' })
  return async () => {
    await cdp.send('Tracing.end')
    await complete
    cdp.off('Tracing.dataCollected', collect)
    // The page's main thread is the renderer main thread that ran the most tasks.
    const threads = events.filter(event => event.name === 'thread_name' && event.args?.name === 'CrRendererMain')
    const tasks = thread => events.filter(event => event.ph === 'X' && event.name === 'RunTask' && event.pid === thread.pid && event.tid === thread.tid)
    const main = threads.map(tasks).sort((a, b) => b.length - a.length)[0] ?? []
    // A segment runs thousands of tasks: none would mean the trace missed the page, not that the page was idle.
    if (main.length === 0) throw new Error('The trace holds no tasks of the renderer\'s main thread.')
    const { pid, tid } = main[0]
    // What a task did: the longest of the timeline's own events in it ("EventDispatch keydown", "FireAnimationFrame", "MajorGC").
    const did = task => {
      const inside = events.filter(event => event.ph === 'X' && event.pid === pid && event.tid === tid && event.name !== 'RunTask' && event.cat?.includes('devtools.timeline') && event.ts >= task.ts && event.ts + event.dur <= task.ts + task.dur)
      const longest = inside.sort((a, b) => b.dur - a.dur)[0]
      return longest ? [longest.name, longest.args?.data?.type].filter(Boolean).join(' ') : 'nothing traced'
    }
    const inThread = events.filter(event => event.pid === pid && event.tid === tid).sort((a, b) => a.ts - b.ts)
    const marks = name => inThread.filter(event => event.name === 'TimeStamp' && event.args?.data?.message === name)
    return {
      tasks: main.map(event => ({ clock: event.dur / 1000, cpu: (event.tdur ?? event.dur) / 1000, did: () => did(event) })),
      framesAfter: mark => {
        const from = marks(mark).at(-1).ts
        return inThread.filter(event => event.ph === 'X' && event.name === 'FireAnimationFrame' && event.ts >= from).reduce((sum, event) => sum + (event.tdur ?? event.dur) / 1000, 0)
      },
      spans: mark => { const ends = marks(`${mark} end`); return marks(mark).map((start, index) => (ends[index].tts - start.tts) / 1000) }
    }
  }
}
/**
 * Runs `segment` with the renderer traced; a segment over a limit runs once more before it fails. `over` names a
 * segment's own timing limit it went over (its frames' p95, say) from its trace, or returns '': it gets the same second
 * run. `blocks` lets a task have that many plain blocks of CPU time on a runner so slow that they take longer than the CPU
 * limit, up to twice the limit.
 */
async function measured(name, segment, over = () => '', blocks = 0) {
  for (let attempt = 1; ; attempt++) {
    const stop = await startTrace()
    await segment()
    const trace = await stop(), { tasks } = trace, long = tasks.filter(task => task.clock >= 50 || task.cpu >= 50)
    const shown = JSON.stringify(long.map(task => `${Math.round(task.clock)}/${Math.round(task.cpu)} ${task.did()}`))
    console.log(`Results ${name}: of ${tasks.length} tasks, those of 50 ms by the clock / of CPU time: ${shown} (attempt ${attempt}).`)
    let cpu = cpuLimit
    if (blocks && long.some(task => task.cpu >= cpuLimit)) {
      const plain = await plainBlock()
      cpu = Math.round(Math.min(2 * cpuLimit, Math.max(cpuLimit, blocks * plain)))
      console.log(`Results ${name}: a plain block takes ${plain.toFixed(2)} ms of CPU time here, so a task may take ${cpu} ms.`)
    }
    const exceeded = long.some(task => task.cpu >= cpu || task.clock >= clockLimit)
      ? `renderer tasks ${shown} (limits ${cpu} ms of CPU time, ${clockLimit} ms by the clock)` : await over(trace)
    if (!exceeded) return
    if (attempt === 2) throw new Error(`${name}: ${exceeded}`)
    console.log(`Results ${name}: ${exceeded}; running it once more.`)
  }
}
/** `over` for `measured`: the frames' p95 when it is over `limit` ms on Linux, where the limits apply. */
const framesOver = (frames, limit) => linux && p95(frames) > limit ? `frames p95 ${p95(frames).toFixed(2)} ms (limit ${limit} ms)` : ''
/**
 * The median CPU ms this page takes to build and lay out a plain block of 800 cells: fixed work of the kind the grid and the
 * editor do, which no product code can slow. A limit in ms fails on a slow runner; one in plain blocks holds on all of them.
 */
async function plainBlock() {
  const stop = await startTrace()
  await page.evaluate(async () => {
    for (let round = 0; round < 15; round++) {
      await new Promise(done => setTimeout(done))
      console.timeStamp('plain block')
      const block = document.createElement('div')
      block.style.cssText = 'position: fixed; left: -5000px; top: 0; width: 2000px; height: 800px'
      for (let row = 0; row < 40; row++) {
        const line = block.appendChild(document.createElement('div'))
        line.style.cssText = `position: absolute; top: ${row * 20}px; width: 2000px; height: 20px`
        for (let column = 0; column < 20; column++) {
          const item = line.appendChild(document.createElement('div'))
          item.style.cssText = `position: absolute; left: ${column * 100}px; width: 100px; height: 20px; overflow: hidden`
          item.textContent = `${round} ${row} ${column}`
        }
      }
      document.body.append(block)
      block.getBoundingClientRect()
      console.timeStamp('plain block end')
      block.remove()
    }
  })
  const median = (await stop()).spans('plain block').sort((a, b) => a - b)[7]
  // Every comparison with NaN passes.
  if (!(median > 0)) throw new Error('The trace holds no CPU time for the plain block.')
  return median
}
/** A theme token's color as computed styles report it, for comparison with an element's computed color. */
const tokenColor = name => page.evaluate(value => {
  const probe = document.createElement('div')
  probe.style.color = `var(--varia-${value.replaceAll('.', '-')})`
  document.body.append(probe)
  const color = getComputedStyle(probe).color
  probe.remove()
  return color
}, name)
const computed = (locator, pseudo) => locator.evaluate((element, which) => { const style = getComputedStyle(element, which); return { color: style.color, background: style.backgroundColor } }, pseudo ?? null)
/** A cell's translucent layers (styles.css): the selection, a search match and its row's highlight, as one computed image list. */
const layers = locator => locator.evaluate(element => getComputedStyle(element).backgroundImage)
/** Pixels of focusBorder's color along the top edge of grid 0, away from its first cell, as the window draws them. */
async function focusRingPixels() {
  const box = await grid().boundingBox(), rgb = (await tokenColor('focusBorder')).match(/\d+/g).slice(0, 3).map(Number)
  return application.evaluate(async ({ BrowserWindow }, { rect, rgb }) => {
    const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(rect), bitmap = image.toBitmap()
    const near = (offset, order) => order.every((value, index) => Math.abs(bitmap[offset + index] - value) <= 8)
    let count = 0
    // Raw bitmaps are BGRA on most platforms; either order counts.
    for (let offset = 0; offset < bitmap.length; offset += 4) if (near(offset, [rgb[2], rgb[1], rgb[0]]) || near(offset, rgb)) count++
    return count
  }, { rect: { x: Math.round(box.x + 200), y: Math.round(box.y), width: 300, height: 2 }, rgb })
}

try {
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  // These steps read the stacked layout: captions, splitters, several grids at once. scripts/grouped-results-smoke.mjs covers Tabs.
  await pinStackedResults(page)
  // A hidden window draws about once a second; the grid's frames and the scroll steps need real ones.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  // Closing an unsaved query asks first; answer Don't Save.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await toolbarButton(page, 'Connect').click()
  const { window: firstConnectWin, dialog: firstConnectDialog } = await connectDialogWindow(application)
  await firstConnectDialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await firstConnectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(firstConnectWin, firstConnectDialog)
  // A first run compiles the grid's code paths; long tasks are measured from the next one.
  await run('-- varia-fake: sets=W1*100,N1*10')
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  // Wait for the first run to reveal output before dragging. A drag during startup can leave the stack at its minimum.
  const stackHeight = () => outputPane(page).locator(part.resultStack).evaluate(stack => stack.clientHeight)
  // Aim for a roomy stack. A small desktop can clamp it, so check the actual five grids in step 4.
  await sizeResultStack(page, 600)

  // 1. Streaming: rows show while the script runs and their count grows, Ctrl+End reaches the last row read so far,
  // and the run completes. (`hold` keeps it running after its rows until the control file goes.)
  await measured('streaming', async () => {
    await writeFile(join(control, 'hold', 'query.execute'), '')
    await run('-- varia-fake: sets=W1*200000@20000 hold', { running: true })
    await expect(cell(0, 1)).toHaveText(w1(0)[1])
    await expect(grid()).toHaveAttribute('aria-busy', 'true')
    await expect(grid()).toHaveAttribute('aria-label', /^Result 1 of 1, [\d,]+ rows, 8 columns, still loading$/)
    const rows = async () => Number((await status().textContent()).match(/· ([\d,]+) rows?/)?.[1].replaceAll(',', '') ?? 0)
    const early = await rows()
    await expect.poll(rows).toBeGreaterThan(early)
    await cell(0, 0).click()
    // The end is the last column of a row past the first page, with its text read once its rows are. The text alone is not
    // enough: row 0, where the click leaves the active cell, reads '0' in its first and last columns, so a slow frame let
    // the start cell pass for the end before the grid painted the move.
    const reachedEnd = state => state.resolved && state.column === 7 && state.row > 1000 && state.text === w1(state.row)[7]
    await expect.poll(active).toMatchObject({ resolved: true, row: 0, column: 0 })
    expect(reachedEnd(await active()), 'the start cell does not pass for the end').toBe(false)
    await page.keyboard.press('Control+End')
    await expect.poll(async () => reachedEnd(await active())).toBe(true)
    const end = await active()
    expect(end).toMatchObject({ role: 'gridcell', column: 7, selected: 'true' })
    expect(end.row).toBeGreaterThan(1000)
    await expect(status()).toContainText(/^Executing · /)
    await rm(join(control, 'hold', 'query.execute'))
    await expect(status()).toContainText(/^Completed · /, { timeout: 30000 })
    await expect(status()).toContainText('200,000 rows')
    await expect(grid()).toHaveAttribute('aria-busy', 'false')
    await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 200,000 rows, 8 columns')
  })
  console.log('Results checks: rows stream into the grid while the script runs, and Ctrl+End reaches the last row read.')

  // 2. A million rows past a lowered scroll cap (virtual scrolling): every row is reachable by keys, the scroll bar and
  // the wheel, and the caches stay inside their bounds.
  await page.evaluate(() => window.__variaGrid.setScrollCap(200_000))
  await run('-- varia-fake: sets=W1*1000000')
  let jumped, wheeled
  await measured('a million rows', async () => {
    await page.evaluate(() => window.__variaGrid.reset())
    await cell(0, 0).click()
    await watchActiveNames()
    await page.keyboard.press('Control+End')
    await expect.poll(async () => (await active()).text).toBe(w1(999_999)[7])
    expect(await active()).toMatchObject({ resolved: true, row: 999_999, column: 7 })
    // The far cell's rows are not read yet when the active cell moves there: it is announced as loading, never blank.
    const names = await activeNames()
    expect(names.length).toBeGreaterThan(0)
    expect(names.every(name => name !== ''), `names as the active cell moved: ${JSON.stringify(names)}`).toBe(true)
    await expect(grid().locator(`${gridPart.row}[aria-rowindex="1000001"] ${gridPart.rowHeader}`)).toHaveText('1000000')
    expect(await scroller().evaluate(element => element.scrollHeight)).toBeLessThanOrEqual(200_000 + 1)
    await page.keyboard.press('Control+Home')
    await expect(cell(0, 0)).toHaveText('0')
    // The scroll bar halfway shows the middle rows.
    await scroller().evaluate(element => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2 })
    await expect.poll(async () => (await visibleRows())[0]).toBeGreaterThan(490_000)
    const [top, bottom] = await visibleRows()
    expect(bottom).toBeLessThan(510_000)
    await cell(top + 1, 0).click()
    for (let press = 0; press < 20; press++) await page.keyboard.press('PageDown')
    const paged = await settled()
    expect(paged.row).toBeGreaterThan(top + 1 + 20 * Math.max(1, bottom - top - 3))
    await expect(cell(paged.row, 0)).toHaveText(String(paged.row))
    expect(await insideGrid(cell(paged.row, 0))).toBe(true)
    // The DOM catches up with the rows a frame after they stop moving.
    await expect.poll(async () => ascending(await rowOrder()), { message: 'rows in DOM order after PageDown' }).toBe(true)
    jumped = await stats()
    // The wheel moves the rows by its pixels (a row is 20 of them), never by the compressed scroll bar.
    await page.evaluate(() => window.__variaGrid.reset())
    const box = await scroller().boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(async () => Number.isFinite((await visibleRows())[0])).toBe(true)
    const [before] = await visibleRows()
    for (let step = 0; step < 30; step++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(16) }
    await expect.poll(async () => (await visibleRows())[0]).toBeGreaterThan(before + 100)
    expect((await visibleRows())[0]).toBeLessThan(before + 200)
    // The active row, scrolled out above, keeps its slot, which comes first; the rows wheeled in follow in order.
    let order
    await expect.poll(async () => { order = await rowOrder(); return ascending(order) }, { message: 'rows in DOM order after the wheel' }).toBe(true)
    expect(order[0]).toBe(paged.row + 2)
    wheeled = await stats()
  }, () => framesOver(wheeled.frames, 8))
  console.log(`Results frames over a million rows: jumps p95 ${p95(jumped.frames).toFixed(2)} ms of ${jumped.frames.length}, wheel p95 ${p95(wheeled.frames).toFixed(2)} ms of ${wheeled.frames.length}; tiles ${wheeled.hits} hits / ${wheeled.misses} misses; UI cache ${wheeled.client.uiWindows} windows / ${wheeled.client.uiUnits} units; worker ${wheeled.client.workerPages} pages / ${wheeled.client.workerBytes} bytes; ${wheeled.nodes} grid elements.`)
  expect(wheeled.client.uiWindows).toBeLessThanOrEqual(256)
  expect(wheeled.client.uiUnits).toBeLessThanOrEqual(16 * 1024 * 1024)
  expect(wheeled.client.workerBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
  expect(wheeled.nodes).toBeLessThanOrEqual(1500)
  // The header funnel over the million names (one each): the checklist lists them all a window at a time, its scroll bar
  // reaches the last (by value, as count order ties), it draws only the rows in view, a search runs in the backend, and
  // Cancel closes it.
  await page.keyboard.press('Control+Home')
  await expect(cell(0, 0)).toHaveText('0')
  await cell(0, 1).click()
  await page.keyboard.press('Alt+ArrowDown')
  const names = page.getByRole('dialog', { name: 'Filter name', exact: true })
  await expect(names).toContainText('1,000,000 values in 1,000,000 rows. 1,000,000 ticked.', { timeout: 60000 })
  const valueList = names.getByRole('listbox', { name: 'Values', exact: true })
  await valueList.evaluate(list => { list.scrollTop = list.scrollHeight })
  await expect(names.getByRole('option', { name: 'Société 0000999995 SARL (1)', exact: true })).toBeChecked()
  expect(await valueList.getByRole('option').count()).toBeLessThan(100)
  await names.getByRole('searchbox', { name: 'Search Values', exact: true }).fill('0000999995')
  await expect(names).toContainText('1 of 1,000,000 values match.')
  await expect(names.getByRole('option', { name: 'Société 0000999995 SARL (1)', exact: true })).toBeChecked()
  await names.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(names).toHaveCount(0)
  console.log('Results checks: the header funnel lists a million values a window at a time, reaches the last by its scroll bar and searches them in the backend.')

  // 3. Wide results: End and Ctrl+→ bring the last column into view, the DOM stays small, and the row numbers stay at
  // the grid's left edge however far it scrolls, with native and with virtual scrolling.
  // The numbers are drawn in one sticky column, each level with its row.
  const rowHeaderAtLeft = () => grid().evaluate((root, gridPart) => {
    const rows = [...root.querySelectorAll(gridPart.row)].filter(item => item.style.display !== 'none')
    const marks = [...root.querySelectorAll(gridPart.rowNumber)].filter(item => item.style.display !== 'none')
    const row = rows.find(item => marks.some(mark => mark.textContent === item.querySelector(gridPart.rowHeader).textContent))
    const mark = marks.find(item => item.textContent === row?.querySelector(gridPart.rowHeader).textContent)
    return !!mark && Math.abs(mark.getBoundingClientRect().left - root.getBoundingClientRect().left) <= 1 && Math.abs(mark.getBoundingClientRect().top - row.getBoundingClientRect().top) <= 1
  }, gridPart)
  // A sticky element inside a pooled row makes every row slot a composited layer, which made scroll bar jumps long tasks.
  const stickyInRows = () => grid().evaluate((root, row) => [...root.querySelectorAll(`${row}, ${row} *`)].filter(item => getComputedStyle(item).position === 'sticky').length, gridPart.row)
  const last = shapes.X1.row(0)[299]
  // The limits are on the frames' total CPU time, in plain blocks: the slowest of a dozen frames varies twofold from run to
  // run, and time by the clock grows on a busy runner. On a quiet, a busy, a two-core and a half-speed machine, healthy runs
  // took 1.8 to 3.9 with native scrolling and 2.1 to 7 with virtual (mostly 4 to 5.7); one forced layout for each row drawn
  // takes 14 and 20 at the least.
  for (const [cap, limit] of [[undefined, 6], [50_000, 9]]) {
    let block = await plainBlock(), plain, drawn
    await page.evaluate(value => window.__variaGrid.setScrollCap(value), cap)
    await measured(`300 columns (${cap ? 'virtual' : 'native'})`, async () => {
      await run('-- varia-fake: sets=X1*5000')
      await cell(0, 0).click()
      await page.evaluate(() => { window.__variaGrid.reset(); console.timeStamp('wide grid') })
      await page.keyboard.press('End')
      await expect.poll(async () => (await active()).text).toBe(last)
      expect(await active()).toMatchObject({ row: 0, column: 299 })
      await expect.poll(() => insideGrid(header('c299'))).toBe(true)
      expect(await rowHeaderAtLeft()).toBe(true)
      await page.keyboard.press('Home')
      await expect.poll(() => insideGrid(header('c000'))).toBe(true)
      await page.keyboard.press('Control+ArrowRight')
      await expect.poll(async () => (await active()).column).toBe(299)
      await expect.poll(() => insideGrid(header('c299'))).toBe(true)
      // A scroll bar jump down and back across.
      await scroller().evaluate(element => { element.scrollTop = element.scrollHeight / 3; element.scrollLeft = element.scrollWidth / 2 })
      await expect.poll(async () => (await visibleRows())[0]).toBeGreaterThan(1000)
      await expect.poll(loadingInView).toBe(0)
      expect(await rowHeaderAtLeft()).toBe(true)
      expect(await stickyInRows()).toBe(0)
    }, async trace => {
      // A block timed on each side of the segment follows a runner whose speed changes under it.
      const after = await plainBlock()
      plain = (block + after) / 2
      block = after
      drawn = trace.framesAfter('wide grid') / plain
      return linux && drawn > limit ? `frames took ${drawn.toFixed(2)} plain blocks of ${plain.toFixed(2)} ms (limit ${limit})` : ''
    })
    const wide = await stats()
    console.log(`Results checks: 300 columns (${cap ? 'virtual' : 'native'} scrolling): ${wide.nodes} grid elements, frames p95 ${p95(wide.frames).toFixed(2)} ms of ${wide.frames.length}, all of them ${drawn.toFixed(2)} plain blocks of ${plain.toFixed(2)} ms.`)
    expect(wide.nodes).toBeLessThanOrEqual(4000)
  }
  await page.evaluate(() => window.__variaGrid.setScrollCap())

  // 3b. Column pinning sticky geometry in Chromium: pin two columns via the column picker, scroll right, and verify
  // pinned headers and pinned row cells stay aligned to the row-header edge; then unpin all and confirm zero pinned DOM.
  await scroller().evaluate(element => { element.scrollTop = 0; element.scrollLeft = 0 })
  const showGroup = resultsToolbar(page).getByRole('group', { name: 'Show', exact: true })
  const openColumnsPicker = async (name) => {
    const btn = showGroup.getByRole('button', typeof name === 'string' ? { name, exact: true } : { name })
    if (await btn.isVisible()) {
      await btn.click()
    } else {
      await moreResultsTools(page).click()
      await resultsToolsMenu(page).getByRole('menuitem', { name: 'Choose Columns…', exact: true }).click()
    }
  }
  await openColumnsPicker('Choose Columns')
  const colPicker = page.getByRole('dialog', { name: 'Choose Columns', exact: true })
  await expect(colPicker).toBeVisible()
  await colPicker.getByRole('button', { name: 'Pin c000', exact: true }).click()
  await colPicker.getByRole('button', { name: 'Pin c001', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(colPicker).toHaveCount(0)
  await scroller().evaluate(element => { element.scrollLeft = Math.min(2000, element.scrollWidth - element.clientWidth) })
  await expect.poll(() => scroller().evaluate(element => element.scrollLeft)).toBeGreaterThan(500)
  await expect.poll(() => grid().evaluate((root, gp) => {
    const corner = root.querySelector(gp.corner)?.getBoundingClientRect()
    const headPin = root.querySelector(gp.headPin)?.getBoundingClientRect()
    const firstRow = [...root.querySelectorAll(gp.row)].find(row => row.style.display !== 'none' && Number(row.getAttribute('aria-rowindex')) === 2)
    const pinRow = firstRow?.querySelector(gp.pinRow)
    const pinRowRect = pinRow?.getBoundingClientRect()
    const pinnedCells = pinRow ? [...pinRow.querySelectorAll(gp.cell)].filter(item => item.style.display !== 'none') : []
    return {
      headAligned: !!corner && !!headPin && Math.abs(headPin.left - corner.right) <= 1.5,
      rowAligned: !!corner && !!pinRowRect && Math.abs(pinRowRect.left - corner.right) <= 1.5,
      pinnedCellsInRow1: pinnedCells.length
    }
  }, gridPart)).toEqual({ headAligned: true, rowAligned: true, pinnedCellsInRow1: 2 })
  await openColumnsPicker(/^Choose Columns \(/)
  await expect(colPicker).toBeVisible()
  await colPicker.getByRole('button', { name: 'Unpin All', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(colPicker).toHaveCount(0)
  await expect.poll(() => grid().evaluate((root, gp) => ({
    headPins: root.querySelectorAll(gp.headPin).length,
    pinRows: root.querySelectorAll(gp.pinRow).length
  }), gridPart)).toEqual({ headPins: 0, pinRows: 0 })
  console.log('Results checks: pinned headers and row cells stay aligned at the row-header edge while scrolling horizontally, and unpinning tears down pinned DOM.')

  // 4. Stacked sets: equal heights; a splitter by mouse and keys; Tab order; a thousand one-row sets.
  const fullSize = await page.evaluate(() => [innerWidth, innerHeight])
  const resize = async (width, height) => {
    await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height])
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
  }
  const heights = () => outputPane(page).locator(part.resultItem).evaluateAll(items => items.map(item => item.getBoundingClientRect().height))
  await run('-- varia-fake: sets=N1*50,N1*50,N1*50,N1*50,N1*50')
  await expect(outputPane(page).locator(part.resultItem)).toHaveCount(5)
  await expect(anyResultGrid(page)).toHaveCount(5)
  const five = await heights()
  expect(Math.max(...five) - Math.min(...five)).toBeLessThanOrEqual(1)
  // At the minimum window height, use the output sash to give both grids the full 30 px drag
  // plus a small margin for rounding. Restore the stack's original height afterwards.
  const unsized = await stackHeight()
  await resize(1024, 700)
  await run('-- varia-fake: sets=N1*50,N1*50')
  await expect(anyResultGrid(page)).toHaveCount(2)
  const splitter = resultSplitters(page).first()
  const difference = async () => { const [first, second] = await heights(); return Math.round(first - second) }
  await expect.poll(async () => Math.abs(await difference())).toBeLessThanOrEqual(1)
  const roomy = 2 * (Number(await splitter.getAttribute('aria-valuemin')) + 32) + (await splitter.boundingBox()).height
  if (await stackHeight() < roomy) expect(await sizeResultStack(page, roomy)).toBeGreaterThanOrEqual(roomy - 1)
  await expect.poll(async () => Math.abs(await difference())).toBeLessThanOrEqual(1)
  const split = await splitter.boundingBox()
  await page.mouse.move(split.x + 40, split.y + split.height / 2)
  await page.mouse.down()
  await page.mouse.move(split.x + 40, split.y + split.height / 2 + 30, { steps: 4 })
  await page.mouse.up()
  await expect.poll(difference).toBeGreaterThanOrEqual(58)
  await expect(splitter).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(async () => Math.abs(await difference())).toBeLessThanOrEqual(1)
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => Math.abs((await difference()) - 40)).toBeLessThanOrEqual(1)
  await splitter.dblclick()
  await expect.poll(async () => Math.abs(await difference())).toBeLessThanOrEqual(1)
  // Its value is the upper grid's height, between the two grids' minimum heights.
  const [upper, lower] = await heights()
  const range = await splitter.evaluate(element => ['aria-valuenow', 'aria-valuemin', 'aria-valuemax', 'aria-valuetext'].map(name => element.getAttribute(name)))
  expect(Math.abs(Number(range[0]) - upper)).toBeLessThanOrEqual(1)
  expect(Number(range[1])).toBeGreaterThan(0)
  expect(Math.abs(Number(range[1]) + Number(range[2]) - upper - lower)).toBeLessThanOrEqual(2)
  expect(range[3]).toBe(`Result 1 height ${range[0]} pixels`)
  await grid().focus()
  await page.keyboard.press('Tab')
  await expect(splitter).toBeFocused()
  // In forced colors (Windows High Contrast) a splitter shows a line, and its focus fills it with the selection's color.
  await page.mouse.move(1, 1)
  await page.emulateMedia({ forcedColors: 'active' })
  const splitterStyle = () => splitter.evaluate(element => { const { backgroundColor, backgroundImage } = getComputedStyle(element); return { fill: backgroundColor, line: backgroundImage !== 'none' } })
  const highlight = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'))
    probe.style.cssText = 'background: Highlight; forced-color-adjust: none'
    const { backgroundColor } = getComputedStyle(probe)
    probe.remove()
    return backgroundColor
  })
  expect(await splitterStyle()).toEqual({ fill: highlight, line: false })
  await grid().focus()
  expect(await splitterStyle()).toEqual({ fill: 'rgba(0, 0, 0, 0)', line: true })
  await page.emulateMedia({ forcedColors: null })
  await page.keyboard.press('Tab')
  await expect(splitter).toBeFocused()
  // The next set's caption comes first: its Collapse button, Save Results As and Close, then its grid.
  await page.keyboard.press('Tab')
  await expect(resultToggle(page, 'Result 2')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(outputPane(page).getByRole('button', { name: 'Save Result 2 As…', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(resultClose(page, 'Result 2')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(grid('Result 2')).toBeFocused()
  await resize(...fullSize)
  await sizeResultStack(page, unsized)
  await measured('a thousand stacked sets', async () => {
    await run('-- varia-fake: sets=M1*1000')
    await expect(outputTab(/^Results/)).toContainText('1000')
    await expect(anyResultGrid(page).first()).toBeVisible()
    const target = outputPane(page).getByRole('grid', { name: 'Result 1000 of 1000, 1 row, 1 column', exact: true })
    let most = 0
    for (let step = 0; step < 400 && !(await target.count()); step++) {
      await outputPane(page).locator(part.resultStack).evaluate(stack => { stack.scrollTop += stack.clientHeight * 4 })
      await page.waitForTimeout(25)
      most = Math.max(most, await anyResultGrid(page).count())
    }
    await expect(target).toBeVisible()
    expect(most).toBeLessThanOrEqual(12)
  })
  console.log('Results checks: stacked grids split the pane equally, resize by mouse and keys, and a thousand sets mount at most 12 grids.')

  // 4a. Named results (a #Name marker; the fake backend names sets as the real one binds them): a named result's caption
  // shows its name with its number first among its facts, an unnamed one reads as before, a long name gives way to an
  // ellipsis with the whole name in the tooltip and the grid's accessible name, and the splitter is named by it.
  const longName = 'Open orders awaiting approval by the regional finance team before the end of the quarter, by region'
  await run(`-- varia-fake: sets=N1*20,N1*20,N1*20 names=Open%20orders,,${encodeURIComponent(longName)}`)
  await expect(outputPane(page).locator(part.resultItem)).toHaveCount(3)
  await expect(resultToggle(page, 'Open orders, Result 1')).toHaveAttribute('title', 'Open orders · Result 1')
  await expect(resultFacts(resultToggle(page, 'Open orders, Result 1'))).toHaveText(/^Result 1 · 20 rows · /)
  await expect(resultToggle(page, 'Result 2')).not.toHaveAttribute('title', /./)
  await expect(resultFacts(resultToggle(page, 'Result 2'))).toHaveText(/^20 rows · /)
  await expect(namedResultGrid(page, 'Open orders', 1)).toHaveAttribute('aria-label', /^Open orders, Result 1 of 3, 20 rows, /)
  await expect(grid('Result 2')).toHaveAttribute('aria-label', /^Result 2 of 3, 20 rows, /)
  await expect(resultToggle(page, `${longName}, Result 3`)).toHaveAttribute('title', `${longName} · Result 3`)
  // The pane here is wide enough for the whole name; the name gives way when it is not (the Tabs suite checks a cut name).
  expect(await captionFits(resultToggle(page, `${longName}, Result 3`))).toEqual({ fits: true, ellipsis: true })
  expect(await nameCut(resultToggle(page, 'Open orders, Result 1'))).toBe(false)
  await expect(namedResultGrid(page, longName)).toHaveAttribute('aria-label', new RegExp(`^${longName}, Result 3 of 3, `))
  await expect(resultSplitters(page).first()).toHaveAttribute('aria-label', 'Resize Open orders, Result 1')
  console.log('Results checks: a named result\'s caption shows its name and number, an unnamed one reads as before, a long name gives way with the whole name in its tooltip and grid name.')

  // 4b. The results head and captions: one run summary; a small set sized to its rows and the rest to the large one,
  // with no outer scroll bar; a caption names its set and collapses it; splitters keep to each set's floor; headers show
  // SQL types; the Messages strip opens for PRINT and errors; the Execution plan view lists a run's plans.
  await run('-- varia-fake: sets=N1*3,W1*2000 messages=2')
  await expect(status()).toHaveText(/^Completed · 2,003 rows · \d+\.\d{3} s · at \d\d:\d\d:\d\d$/)
  await expect(status()).toHaveAttribute('title', /^Query executed successfully\. · 2,003 rows · [\d.]+ s · ended at \d\d:\d\d:\d\d$/)
  await expect(status().locator('[data-icon="pass"]')).toHaveCount(1)
  // PRINT-like messages opened the strip under the grids, with its one line.
  await expect(messagesStrip(page)).toHaveText('Messages · 2 · no errors')
  // Its name says what the Messages tab's does, without the drawn dots.
  await expect(messagesStrip(page)).toHaveAccessibleName('Messages, 2 messages, no errors')
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(outputPane(page).getByRole('tabpanel').getByRole('log', { name: /^Messages — / })).toContainText('Message 2')
  const captions = outputPane(page).locator(part.resultCaption)
  await expect(captions).toHaveCount(2)
  await expect(captions.nth(0)).toContainText('Result 1')
  await expect(captions.nth(0)).toContainText('3 rows · 7 columns')
  await expect(captions.nth(1)).toContainText('2,000 rows · 8 columns')
  await expect(resultToggle(page)).toHaveAttribute('aria-expanded', 'true')
  const fitted = async () => {
    const [small, large] = await heights()
    const shown = await scroller().evaluate(element => element.scrollHeight <= element.clientHeight + 1)
    const stack = await outputPane(page).locator(part.resultStack).evaluate(element => element.scrollHeight <= element.clientHeight + 1)
    return { smaller: small < large, shown, stack }
  }
  // The 3-row set shows every row without scrolling; the 2,000-row set takes the rest; the stack itself fits.
  await expect.poll(fitted).toEqual({ smaller: true, shown: true, stack: true })
  // Collapsing a set leaves its caption; its grid goes and the other set grows; expanding brings it back.
  const [, before] = await heights()
  await resultToggle(page).click()
  await expect(resultToggle(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect.poll(async () => (await heights())[0]).toBe(await captions.nth(0).evaluate(element => element.getBoundingClientRect().height))
  await expect.poll(async () => (await heights())[1]).toBeGreaterThan(before)
  // Beside a collapsed set the splitter only divides: it has no value, takes no focus, and a drag moves nothing.
  await expect(resultSplitters(page)).toHaveCount(0)
  const divider = outputPane(page).locator(part.resultStack).getByRole('separator')
  await expect(divider).toHaveCount(1)
  await expect(divider).not.toHaveAttribute('tabindex', /./)
  const collapsedHeights = await heights(), line = await divider.boundingBox()
  await page.mouse.move(line.x + 40, line.y + line.height / 2)
  await page.mouse.down()
  await page.mouse.move(line.x + 40, line.y + line.height / 2 + 30, { steps: 3 })
  await page.mouse.up()
  expect(await heights()).toEqual(collapsedHeights)
  await resultToggle(page).click()
  await expect(anyResultGrid(page)).toHaveCount(2)
  await expect.poll(fitted).toEqual({ smaller: true, shown: true, stack: true })
  // With Messages expanded on a 768 px desktop the second grid can have less than one row to spare.
  // Close the strip now and verify it stays closed while resizing the grids and changing their headers.
  await messagesStrip(page).click()
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(() => splitter.evaluate(element => Number(element.getAttribute('aria-valuemax')) - Number(element.getAttribute('aria-valuenow')))).toBeGreaterThanOrEqual(20)
  // The 3-row set is shorter than four rows: ArrowUp on the splitter below it keeps it at its rows (it never grows), and
  // the splitter's value lies within its range.
  const sized = await heights()
  await resultSplitters(page).first().focus()
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(100)
  expect((await heights())[0]).toBe(sized[0])
  const bounds = (await resultSplitters(page).first().evaluate(element => ['aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map(name => Number(element.getAttribute(name)))))
  expect(bounds[0]).toBeGreaterThanOrEqual(bounds[1])
  expect(bounds[0]).toBeLessThanOrEqual(bounds[2])
  // ArrowDown grows it by a row, and Enter goes back to sizing by rows.
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => Math.round((await heights())[0] - sized[0])).toBe(20)
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await heights())[0]).toBe(sized[0])
  // Headers show each column's SQL type, drawn after the name and kept out of its accessible name.
  await expect(header('id', grid('Result 2'))).toHaveCount(1)
  await expect(header('id', grid('Result 2')).locator(gridPart.columnType)).toHaveText('int')
  await expect(header('amount', grid('Result 2')).locator(gridPart.columnType)).toHaveText('decimal(18,2)')
  expect((await computed(header('amount', grid('Result 2')).locator(gridPart.columnType))).color).toBe(await tokenColor('resultsGrid.headerDescriptionForeground'))
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.showColumnTypes': false }))).ok).toBe(true)
  await expect(header('id', grid('Result 2')).locator(gridPart.columnType)).toHaveText('')
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.showColumnTypes': null }))).ok).toBe(true)
  await expect(header('id', grid('Result 2')).locator(gridPart.columnType)).toHaveText('int')
  // The next run's PRINT output opens the strip again.
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(outputPane(page).getByRole('tabpanel').getByRole('log')).toHaveCount(0)
  await run('-- varia-fake: sets=N1*3 messages=1')
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(messagesStrip(page)).toHaveText('Messages · 1 · no errors')
  // An error opens it too and counts there, while the run stays on Results.
  await messagesStrip(page).click()
  await run('-- varia-fake: sets=N1*3 errors=1')
  await expect(messagesStrip(page)).toHaveText('Messages · 1 · 1 error')
  await expect(messagesStrip(page)).toHaveAccessibleName('Messages, 1 message, 1 error')
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await expect(errorMessages(page).filter({ hasText: 'Fake error 1.' })).toHaveCount(1)
  // Closed, its line shows the first error's message, which describes it.
  await messagesStrip(page).click()
  await expect(messagesStrip(page)).toContainText('Fake error 1.')
  await expect(messagesStrip(page)).toHaveAccessibleDescription('Fake error 1.')
  await messagesStrip(page).click()
  // A run without messages has no strip.
  await run('-- varia-fake: sets=N1*3')
  await expect(messagesStrip(page)).toHaveCount(0)
  // A caption's close button closes its result alone: the others keep their names and numbers, the run its summary and
  // row total, and the focus goes to the caption that took its place. Closing the last one leaves the Results view,
  // saying the results were closed (not that the query returned none), with the Messages strip still under it.
  await run('-- varia-fake: sets=N1*3,N1*4,N1*5 messages=2')
  await expect(captions).toHaveCount(3)
  await expect(outputTab(/^Results/)).toHaveAccessibleName('Results, 3 result sets')
  await expect(status()).toHaveText(/^Completed · 12 rows · /)
  await resultClose(page, 'Result 2').click()
  await expect(captions).toHaveCount(2)
  await expect(grid('Result 2')).toHaveCount(0)
  await expect(resultToggle(page, 'Result 2')).toHaveCount(0)
  await expect(grid('Result 3')).toHaveAccessibleName(/^Result 3 of 3, 5 rows/)
  await expect(captions.nth(1)).toContainText('5 rows')
  await expect(resultToggle(page, 'Result 3')).toBeFocused()
  await expect(outputTab(/^Results/)).toHaveAccessibleName('Results, 2 result sets')
  await expect(status()).toHaveText(/^Completed · 12 rows · /)
  // By the keyboard: the last caption's close hands the focus to the caption before it.
  await resultClose(page, 'Result 3').focus()
  await page.keyboard.press('Enter')
  await expect(captions).toHaveCount(1)
  await expect(resultToggle(page, 'Result 1')).toBeFocused()
  await resultClose(page, 'Result 1').click()
  await expect(outputEmpty(page)).toHaveText('Results were closed. Execute the query again to see them.')
  await expect(anyResultGrid(page)).toHaveCount(0)
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await expect(outputTab(/^Results/)).toHaveAccessibleName('Results')
  await expect(outputTab(/^Results/)).toBeFocused()
  await expect(status()).toHaveText(/^Completed · 12 rows · /)
  await expect(messagesStrip(page)).toHaveAccessibleName('Messages, 2 messages, no errors')
  await expect(resultsToolbar(page)).toHaveCount(0)
  // Running the query again brings its results back, with their close buttons.
  await run('-- varia-fake: sets=N1*3')
  await expect(captions).toHaveCount(1)
  await expect(resultClose(page, 'Result 1')).toBeEnabled()
  // The Execution plan view: only for a run that returned plans, each opened as a .sqlplan document.
  await expect(outputTab(/^Execution plan/)).toHaveCount(0)
  const parsesBeforePlan = await planParseCalls()
  await run('SELECT 1 -- XML_PLAN_FIXTURE')
  // Two one-row sets that fit keep their rows, the second right under the first: what is left stays below the last one.
  await expect(anyResultGrid(page)).toHaveCount(2)
  await expect.poll(async () => { const [first, second] = await heights(); return Math.abs(first - second) <= 1 }).toBe(true)
  expect(await outputPane(page).locator(part.resultItem).evaluateAll(items => { const [first, second] = items.map(item => item.getBoundingClientRect()); return second.top - first.bottom })).toBeLessThanOrEqual(6)
  expect(await outputPane(page).locator(part.resultStack).evaluate((stack, item) => stack.getBoundingClientRect().bottom - [...stack.querySelectorAll(item)].at(-1).getBoundingClientRect().bottom, part.resultItem)).toBeGreaterThan(40)
  await expect(outputTab(/^Execution plan/)).toHaveAccessibleName('Execution plan, 1 plan')
  expect(await planParseCalls()).toBe(parsesBeforePlan)
  await outputTab(/^Execution plan/).click()
  await expect(planViewer(page).getByRole('combobox', { name: 'Plan Statement' }).getByRole('option')).toHaveCount(2)
  await expect(planViewer(page).getByRole('treeitem')).toHaveCount(2)
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 1)
  // At 1024 px Fit Statement anchors the root at a readable scale. The Index Scan is then partly clipped.
  // Hover the centre of its visible area at both the compact width and the desktop's normal width.
  const planLayout = layoutPlans(fixturePlan.statements)
  const scan = planLayout.nodes.find(node => fixturePlan.statements[node.statement].nodes[node.index].physicalOp === 'Index Scan')
  const checkScanTooltip = async () => {
    await planViewer(page).getByRole('button', { name: 'Fit Statement', exact: true }).click()
    const operatorStats = page.getByRole('tooltip').filter({ hasText: 'Index Scan' })
    const canvas = planCanvas(page)
    await canvas.focus()
    // A late canvas resize dismisses a pending tooltip. Re-enter the operator if that happens.
    await expect(async () => {
      const { width, height } = await canvas.boundingBox()
      const camera = fitStatement(planLayout.statements[scan.statement], width, height)
      const left = camera.x + scan.x * camera.scale, top = camera.y + scan.y * camera.scale
      const right = Math.min(width, left + scan.width * camera.scale), bottom = Math.min(height, top + scan.height * camera.scale)
      expect(right).toBeGreaterThan(Math.max(0, left))
      expect(bottom).toBeGreaterThan(Math.max(0, top))
      await canvas.hover({ position: { x: 8, y: 8 } })
      await canvas.hover({ position: { x: (Math.max(0, left) + right) / 2, y: (Math.max(0, top) + bottom) / 2 } })
      await expect(operatorStats).toBeVisible({ timeout: 1200 })
    }).toPass({ timeout: 5000 })
    await expect(operatorStats).toContainText('Est. rows per execution')
    await expect(operatorStats).toContainText('Actual rows · total')
    await expect(operatorStats).toContainText('40 ms')
    await expect(operatorStats).toContainText('PlanAffectingConvert')
    await expect(planViewer(page).getByRole('complementary', { name: 'Plan properties' })).toContainText('Statement properties')
    await page.keyboard.press('Escape')
    await expect(operatorStats).toHaveCount(0)
  }
  if (fullSize[0] > 1024) {
    await resize(1024, 720)
    await checkScanTooltip()
    await resize(...fullSize)
  }
  await checkScanTooltip()
  await planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' }).click()
  await expect(planViewer(page).getByRole('complementary', { name: 'Plan properties' })).toContainText('PlanAffectingConvert')
  await planViewer(page).getByRole('searchbox', { name: 'Find Plan Operators' }).fill('Customers')
  await expect(planViewer(page).getByRole('treeitem')).toHaveCount(1)
  await planViewer(page).getByRole('searchbox', { name: 'Find Plan Operators' }).fill('')
  const planZoom = planViewer(page).getByRole('button', { name: 'Reset Zoom to 100%', exact: true })
  await planZoom.click()
  await expect(planZoom).toHaveText('100%')
  const touch = await page.context().newCDPSession(page)
  try {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 })
    const { x, y, width, height } = await planCanvas(page).boundingBox()
    const fingers = spread => [-spread, spread].map((offset, id) => ({ id, x: x + width / 2 + offset, y: y + height / 2 }))
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(24) })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(48) })
    await expect(planZoom).toHaveText('200%')
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(24) })
    await expect(planZoom).toHaveText('100%')
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await touch.detach()
  }
  // The arrow keys reach it like the other views.
  await outputTab(/^Execution plan/).focus()
  await page.keyboard.press('Home')
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('End')
  await expect(outputTab(/^Execution plan/)).toHaveAttribute('aria-selected', 'true')
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 1)
  await expect(planZoom).toHaveText('100%')
  await expect(planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' })).toHaveAttribute('aria-selected', 'true')
  await planViewer(page).getByRole('button', { name: 'Open Plan Document', exact: true }).click()
  await expect(activeDocument(page)).toContainText('ExecutionPlan1.sqlplan')
  // A saved plan document fills the editor even on a 1024×768 display with enlarged output in the query.
  await expect(outputPane(page)).toHaveCount(0)
  await expect(planCanvas(page)).toBeFocused()
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 2)
  await planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' }).click()
  await planViewer(page).getByRole('button', { name: 'Reset Zoom to 100%', exact: true }).click()
  await planViewer(page).getByRole('button', { name: 'Zoom In', exact: true }).click()
  const documentZoom = await planViewer(page).getByRole('button', { name: 'Reset Zoom to 100%', exact: true }).innerText()
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  await page.getByRole('radio', { name: 'Graph', exact: true }).click()
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 2)
  await expect(planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' })).toHaveAttribute('aria-selected', 'true')
  await expect(planViewer(page).getByRole('button', { name: 'Reset Zoom to 100%', exact: true })).toHaveText(documentZoom)
  await page.emulateMedia({ forcedColors: 'active' })
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  await page.getByRole('radio', { name: 'Graph', exact: true }).click()
  await expect(planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' })).toBeVisible()
  await expect(planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' })).toHaveAttribute('aria-selected', 'true')
  await expect(planViewer(page).getByRole('region', { name: 'Query plan canvas', exact: true, includeHidden: true }).locator('canvas')).toHaveCount(0)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 2)
  await page.emulateMedia({ forcedColors: 'none' })
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  await expect(planViewer(page).getByRole('button', { name: 'Reset Zoom to 100%', exact: true })).toHaveText(documentZoom)
  await queryTabs().first().click()
  await queryTabs().filter({ hasText: 'ExecutionPlan1.sqlplan' }).click()
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  expect(await planParseCalls()).toBe(parsesBeforePlan + 2)
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  await textbox().focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\n<!-- edited while XML is shown -->')
  await page.getByRole('radio', { name: 'Graph', exact: true }).click()
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  await expect.poll(planParseCalls).toBe(parsesBeforePlan + 3)
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  // Back on the query, the output returns on the view it showed.
  await expect(outputTab(/^Execution plan/)).toHaveAttribute('aria-selected', 'true')
  await page.screenshot({ path: resolve('artifacts', 'results-head.png') })
  console.log('Results checks: one run summary, captions that collapse and close their results, small sets sized to their rows, header types, the Messages strip and the Execution plan view.')

  // 4c. At the default split of a 1280x800 window the Messages strip yields to the results: an error does not open it over
  // the grids, its line shows the error's message, and a data row stays in view. Opened by hand, it shows the error.
  await resize(1280, 800)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('layout.reset').click())
  await outputSash(page).dblclick()
  /** Whether an element lies inside the output view, and how many of a grid's data rows show whole in the stack. */
  const inView = locator => locator.evaluate((element, view) => { const box = element.getBoundingClientRect(), outer = element.closest(view).getBoundingClientRect(); return box.height > 0 && box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5 }, '[role="tabpanel"]')
  const rowsShown = (name = 'Result 1') => grid(name).evaluate((root, stack) => {
    const scroller = root.querySelector('[tabindex="-1"]').getBoundingClientRect(), view = root.closest(stack).getBoundingClientRect()
    const top = Math.max(scroller.top, view.top) + 22, bottom = Math.min(scroller.bottom, view.bottom)
    return [...root.querySelectorAll('[role="row"]')].filter(row => { const box = row.getBoundingClientRect(); return box.height > 0 && row.querySelector('[role="gridcell"]') && box.top >= top - 0.5 && box.bottom <= bottom + 0.5 }).length
  }, part.resultStack)
  for (const sql of ['-- varia-fake: sets=N1*50,N1*50,N1*50,N1*50,N1*50 messages=1 errors=1', '-- varia-fake: sets=N1*3,W1*2000 messages=2 errors=1']) {
    await run(sql)
    await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(messagesStrip(page)).toContainText(/ · 1 error/)
    await expect(messagesStrip(page)).toContainText('Fake error 1.')
    expect(await inView(messagesStrip(page))).toBe(true)
    await expect.poll(() => rowsShown()).toBeGreaterThanOrEqual(1)
  }
  await page.screenshot({ path: resolve('artifacts', 'results-default-split.png') })
  // Opened by hand it takes at least a few lines and shows the first error, not the tail.
  await messagesStrip(page).click()
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => inView(errorMessages(page).first())).toBe(true)
  // The last few lines can leave less than a line of scroll room. No message should straddle the strip's top.
  await expect.poll(() => messageLines(page).evaluateAll(lines => {
    const top = lines[0]?.closest('[role="log"]').getBoundingClientRect().top
    return lines.length > 0 && lines.every(line => {
      const box = line.getBoundingClientRect()
      return box.bottom <= top + 1 || box.top >= top - 1
    })
  })).toBe(true)
  await messagesStrip(page).click()
  // Size the stack itself for a caption, a header and three rows. A short single result yields its caption.
  await resize(1024, 700)
  await run('-- varia-fake: sets=N1*3')
  expect(Math.abs(await sizeResultStack(page, 26 + 22 + 3 * 20 + 2) - (26 + 22 + 3 * 20 + 2))).toBeLessThanOrEqual(1)
  await expect.poll(() => outputPane(page).locator(part.resultStack).evaluate(stack => stack.clientHeight)).toBeLessThan(26 + 22 + 4 * 20 + 2)
  await expect(outputPane(page).locator(part.resultCaption)).toHaveCount(0)
  await expect.poll(() => rowsShown()).toBeGreaterThanOrEqual(1)
  await resize(...fullSize)
  await enlargeOutput(page)
  console.log('Results checks: at the default split the Messages strip yields to the grids and shows the first error in its line.')

  // 4d. The divider over an open strip: it takes no room, resizes the strip past the 40 % it takes by itself while the grid
  // keeps its header and four rows, and gives the height back to the strip on a double-click. The height stays with the
  // query through closing the strip, other views, reruns and a pane too short for it.
  {
    const strip = async () => (await stripSize(page)).strip
    const longLog = '-- varia-fake: sets=N1*50 messages=40'
    await run(longLog)
    await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
    const automatic = await strip()
    expect((await stripValues(page)).now).toBe(automatic)
    expect(await messagesStrip(page).evaluate(line => line.offsetTop)).toBe(0)
    // The divider's 1 px line covers the strip's top border: its 5 px start 2 px above it.
    expect(await messagesSash(page).evaluate(sash => sash.getBoundingClientRect().top - sash.parentElement.getBoundingClientRect().top)).toBeCloseTo(-2, 1)
    const logLines = () => messageLines(page).evaluateAll(lines => lines.filter(line => line.textContent.trim()).length)
    const fewLines = await logLines()
    await dragStrip(page, 2000)
    const tall = await stripValues(page)
    expect(tall.now).toBe(tall.max)
    expect(tall.now).toBeGreaterThan((await stripSize(page)).view * 0.4 + 16)
    await expect.poll(() => rowsShown()).toBeGreaterThanOrEqual(4)
    expect(await inView(messagesStrip(page))).toBe(true)
    await expect.poll(logLines).toBeGreaterThan(fewLines)
    await messagesSash(page).focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(strip).toBe(tall.now - 16)
    await page.keyboard.press('Shift+ArrowDown')
    await expect.poll(strip).toBe(tall.now - 64)
    const chosen = await strip()
    await messagesStrip(page).click()
    await expect(messagesSash(page)).toHaveCount(0)
    await expect.poll(strip).toBeLessThan(tall.min)
    await messagesStrip(page).click()
    await expect.poll(strip).toBe(chosen)
    await outputTab(/^Messages/).click()
    await outputTab(/^Results/).click()
    await expect.poll(strip).toBe(chosen)
    await run(longLog)
    await expect.poll(strip).toBe(chosen)
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme, forcedColors: scheme === 'light' ? 'active' : null })
      await messagesSash(page).focus()
      await page.screenshot({ path: resolve('artifacts', `results-strip-${scheme === 'light' ? 'contrast' : 'focus'}.png`) })
    }
    // High contrast draws the divider in the system's colours.
    expect(await messagesSash(page).evaluate(sash => getComputedStyle(sash, '::after').backgroundColor)).toBe(await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'))
      probe.style.cssText = 'forced-color-adjust: none; color: Highlight'
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    }))
    await page.emulateMedia({ colorScheme: null, forcedColors: null })
    // A pane with less room shows less of it, still over a usable grid, and gives the height back with the room.
    // This much still fits the grid and a few lines: in less, a strip the user did not open in this run closes.
    await sizeOutput(page, 336)
    await expect.poll(strip).toBeLessThan(chosen)
    await stripValues(page)
    await expect.poll(() => rowsShown()).toBeGreaterThanOrEqual(4)
    await enlargeOutput(page)
    await expect.poll(strip).toBe(chosen)
    // Several results: the stack may shrink to its tallest set and scroll to the others.
    await run('-- varia-fake: sets=N1*50,N1*50,N1*50 messages=40')
    if (await messagesStrip(page).getAttribute('aria-expanded') === 'false') await messagesStrip(page).click()
    await dragStrip(page, 2000)
    await stripValues(page)
    await expect.poll(() => rowsShown()).toBeGreaterThanOrEqual(4)
    await messagesSash(page).dblclick()
    await expect.poll(strip).toBe(automatic)
    await stripValues(page)
    // Later runs start with it closed again, as before this step.
    await messagesStrip(page).click()
    await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'false')
    console.log('Results checks: the divider over the Messages strip resizes it by pointer and keyboard, keeps the grid usable, and its height stays with the query.')
  }

  // 4e. Discard results after execution: while it is on the status bar says so, and its item opens Options on the setting.
  // A run keeps no set, and the Results view says why, with the one step that turns it off; the next run keeps its rows.
  const discardItem = () => statusBar(page).getByRole('button', { name: 'Results discarded', exact: true })
  await expect(discardItem()).toHaveCount(0)
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.discardResults': true }))).ok).toBe(true)
  await expect(discardItem()).toBeVisible()
  await run('-- varia-fake: sets=N1*3,N1*5')
  await expect(outputTab('Results, not kept')).toHaveAttribute('aria-selected', 'true')
  await expect(anyResultGrid(page)).toHaveCount(0)
  await expect(emptyStateTitle(outputEmpty(page))).toHaveText('Results were not kept')
  await expect(emptyStateDetail(outputEmpty(page))).toContainText('2 result sets were read and not kept.')
  await page.screenshot({ path: resolve('artifacts', 'results-discarded.png') })
  await discardItem().click()
  // Options opens in a dialog window of its own, on the setting.
  const optionsWindow = await dialogWindow(application, 'Options')
  const optionsDialog = optionsWindow.getByRole('dialog', { name: 'Options', exact: true })
  await expect(optionsDialog.getByRole('switch', { name: 'Discard results after execution', exact: true })).toBeFocused()
  await pressToClose(optionsWindow, 'Escape')
  await dialogClosed(optionsWindow, 'Options')
  await outputEmpty(page).getByRole('button', { name: 'Turn off Discard results', exact: true }).click()
  await expect(discardItem()).toHaveCount(0)
  await expect(outputEmpty(page).getByRole('button', { name: 'Execute again', exact: true })).toBeFocused()
  await page.screenshot({ path: resolve('artifacts', 'results-execute-again.png') })
  await page.keyboard.press('Enter')
  await expect(outputTab('Results, 2 result sets')).toHaveAttribute('aria-selected', 'true')
  await expect(anyResultGrid(page)).toHaveCount(2)
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.discardResults': null }))).ok).toBe(true)
  console.log('Results checks: Discard results after execution shows in the status bar and in place of the grids, and one step turns it off.')

  // 5. ARIA: after each grid key the active descendant is a selected gridcell at the active row and column, labelled
  // with its text and what it is.
  await run('-- varia-fake: sets=N1*300')
  await cell(0, 0).click()
  for (const key of ['ArrowDown', 'ArrowRight', 'ArrowRight', 'Shift+ArrowDown', 'Shift+ArrowRight', 'ArrowLeft', 'End', 'Home', 'PageDown', 'PageUp', 'Control+End', 'Control+Home',
    'Control+ArrowDown', 'Control+ArrowRight', 'Control+ArrowUp', 'Control+ArrowLeft', 'Shift+Space', 'Control+Space', 'Tab', 'Shift+Tab', 'Enter']) {
    await page.keyboard.press(key)
    // A cell whose rows are still being read is labelled as loading until they are.
    let state
    await expect.poll(async () => { state = await active(); return state.resolved && state.label !== null && state.label !== 'Loading' }, key).toBe(true)
    expect(state, key).toMatchObject({ role: 'gridcell', selected: 'true' })
    expect(state.id, key).toMatch(new RegExp(`-r${state.row}c${state.column}$`))
    expect(state.label.startsWith(state.text), key).toBe(true)
    if (state.text === 'NULL') expect(state.label, key).toMatch(/^NULL, (null value|could not be read)/)
  }
  await expect(grid()).toBeFocused()
  // Row 1's "clipped" value was stored as a prefix: it is marked, and says so.
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('ArrowDown')
  for (let column = 0; column < 3; column++) await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await active()).label).toBe('truncated pre, truncated')
  await expect(matching(cell(1, 3), gridPart.truncatedCell)).toHaveCount(1)
  // A stored prefix has its own persistent mark. Never draw a second ellipsis over it.
  await expect(cell(1, 3)).toHaveCSS('text-overflow', 'clip')
  expect(await cell(1, 3).evaluate(element => getComputedStyle(element, '::after').content)).toBe('"…"')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  // A NULL and a value that could not be read both show NULL; their labels tell them apart, and so does more than hue.
  await expect.poll(async () => (await active()).label).toBe('NULL, null value')
  await page.keyboard.press('ArrowDown')
  for (let column = 0; column < 3; column++) await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await active()).label).toBe('NULL, could not be read')
  const cue = element => { const style = getComputedStyle(element); return `${style.fontStyle} ${style.textDecorationLine} ${style.textDecorationStyle}` }
  expect(await cell(1, 1).evaluate(cue)).toBe('italic none solid')
  expect(await cell(2, 4).evaluate(cue)).toBe('normal underline wavy')
  console.log('Results checks: the active descendant follows every grid key with its row, column, selection and label.')

  // 6. Selection and copy: clicks, Shift, a drag that scrolls, Ctrl+click on columns and rows, headers and the corner;
  // the exact text by keys, with headers, and through Edit › Copy; a long copy's strip; a copy over the limit.
  await run('-- varia-fake: sets=W1*400')
  const selected = () => grid().locator(gridPart.selectedCell).count()
  // The first cell is the current cell from the start, so a first Shift+click selects from it.
  await expect(cell(0, 0)).toHaveAttribute('aria-selected', 'true')
  await cell(2, 2).click({ modifiers: ['Shift'] })
  await expect.poll(selected).toBe(9)
  await cell(1, 1).click()
  await cell(2, 2).click({ modifiers: ['Shift'] })
  await expect.poll(selected).toBe(4)
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv([1, 2].map(row => w1(row).slice(1, 3))))
  // A drag past the bottom of the body keeps scrolling and extending.
  const body = await scroller().boundingBox()
  const start = await cell(0, 0).boundingBox()
  await page.mouse.move(start.x + 5, start.y + 5)
  await page.mouse.down()
  await page.mouse.move(start.x + 5, body.y + body.height + 40, { steps: 5 })
  await expect.poll(async () => (await active()).row ?? 0, { timeout: 15000 }).toBeGreaterThan(60)
  await page.mouse.up()
  const dragged = (await settled()).row
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv(Array.from({ length: dragged + 1 }, (_, row) => [w1(row)[0]])))
  // Ctrl+click on column headers selects them side by side; on row headers, whole rows.
  await header('id').click({ position: { x: 10, y: 10 } })
  await header('created').click({ modifiers: ['Control'] })
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv(Array.from({ length: 400 }, (_, row) => [w1(row)[0], w1(row)[2]])))
  await page.keyboard.press('Control+Home')
  // Until the next frame, row 1 may still be the active row's spare slot, which that frame hides.
  await expect.poll(() => insideGrid(cell(0, 0))).toBe(true)
  await rowNumber(0).click()
  await rowNumber(2).click({ modifiers: ['Control'] })
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe(tsv([w1Names, w1(0), w1(2)]))
  await grid().getByRole('columnheader', { name: 'Select all', exact: true }).click()
  await expect.poll(() => grid().locator(gridPart.selectedColumnHeader).count()).toBeGreaterThan(3)
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv(Array.from({ length: 400 }, (_, row) => w1(row))))
  await cell(0, 0).click()
  await page.keyboard.press('Control+A')
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv(Array.from({ length: 400 }, (_, row) => w1(row))))
  // Edit › Copy is Electron's copy role: the copy event reaches the focused grid.
  await setClipboard('')
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.copy())
  await expect.poll(clipboard).toBe(tsv(Array.from({ length: 400 }, (_, row) => w1(row))))
  // A grid drawn transposed copies as drawn, with nothing stored (test mode turns it until the commands do): a line per
  // column and a field per row, named "Column" and "Row N" with headers, or by a header column's values.
  const turnedRows = Array.from({ length: 400 }, (_, row) => row)
  await page.evaluate(() => window.__variaGrid.setOrientation(true))
  await expect(matching(grid(), transposedGridSelector)).toHaveCount(1)
  await transposedCell(grid(), 0, 0).click()
  await page.keyboard.press('Control+A')
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv(w1Names.map((_, column) => turnedRows.map(row => w1(row)[column]))))
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe(tsv([['Column', ...turnedRows.map(row => `Row ${row + 1}`)], ...w1Names.map((name, column) => [name, ...turnedRows.map(row => w1(row)[column])])]))
  // A block selected in the transposed grid is the result's rows 2 and 3 of its columns 2 and 3, copied turned.
  await transposedCell(grid(), 1, 1).click()
  await transposedCell(grid(), 2, 2).click({ modifiers: ['Shift'] })
  await expect.poll(selected).toBe(4)
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv([1, 2].map(column => [1, 2].map(row => w1(row)[column]))))
  await page.evaluate(() => window.__variaGrid.setOrientation(true, { headerColumn: 0 }))
  await expect(transposedCell(grid(), 1, 1)).toHaveAttribute('aria-selected', 'true')
  await transposedCell(grid(), 1, 1).click()
  await transposedCell(grid(), 2, 2).click({ modifiers: ['Shift'] })
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe(tsv([['Column', w1(1)[0], w1(2)[0]], ...[1, 2].map(column => [w1Names[column], w1(1)[column], w1(2)[column]])]))
  await page.evaluate(() => window.__variaGrid.setOrientation(false))
  await expect(matching(grid(), transposedGridSelector)).toHaveCount(0)
  console.log('Results checks: a grid drawn transposed copies what it draws, with and without headers and a header column.')
  // Values the backend stored cut are copied cut, and the copy says how many, in the toolbar and to screen readers.
  await run('-- varia-fake: sets=N1*20')
  await cell(0, 0).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+C')
  await expect(jobNotice(page)).toHaveText('Copied 20 rows. 10 values were truncated.')
  await expect(outputAnnouncer(page)).toHaveText('Copied 20 rows. 10 values were truncated.')
  // A notice alone opens a popover only where the inline feedback is folded away.
  const feedbackTrigger = outputPane(page).getByRole('button', { name: 'Output Progress', exact: true })
  await resize(1024, 700)
  await expect(jobNotice(page)).toBeHidden()
  await openOutputProgress(page)
  await expect(outputProgress(page)).toContainText('Copied 20 rows. 10 values were truncated.')
  await page.screenshot({ path: resolve('artifacts', 'output-feedback-narrow.png') })
  await resize(1430, 700)
  await expect(jobNotice(page)).toBeVisible()
  await expect(jobNotice(page)).toHaveAttribute('title', 'Copied 20 rows. 10 values were truncated.')
  await expect(outputProgress(page)).toHaveCount(0)
  await expect(feedbackTrigger).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'output-feedback-wide.png') })
  await resize(...fullSize)
  // A copy that takes a while shows its strip, then sets the clipboard.
  await run('-- varia-fake: sets=W1*200000')
  await measured('copying 200,000 rows', async () => {
    await cell(0, 0).click()
    await page.keyboard.press('Control+A')
    await setClipboard('')
    await writeFile(join(control, 'hold', 'results.copy'), '')
    await page.keyboard.press('Control+C')
    await openOutputProgress(page)
    await expect(jobProgress(page)).toContainText('Copying Result 1…')
    await rm(join(control, 'hold', 'results.copy'))
    await expect.poll(async () => (await clipboard()).split(eol).length, { timeout: 60000 }).toBe(200_000)
    await expect(jobProgress(page)).toHaveCount(0)
  })
  const copied = (await clipboard()).split(eol)
  expect([copied[0], copied.at(-1)]).toEqual([w1(0).join('\t'), w1(199_999).join('\t')])
  // Even with spare room, the last text column stops at 400 px. Only the displayed value is shortened.
  await resize(1430, 700)
  await run('-- varia-fake: sets=B1*9000')
  const longTextCell = cell(0, 1)
  await expect.poll(() => scroller().evaluate(element => element.clientWidth)).toBeGreaterThan(900)
  await expect(longTextCell).toHaveCSS('width', '400px')
  await expect.poll(() => longTextCell.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
  await expect(longTextCell).toHaveCSS('text-overflow', 'ellipsis')
  await longTextCell.click()
  await expect(longTextCell).toHaveAttribute('aria-selected', 'true')
  await expect(longTextCell).toHaveCSS('text-overflow', 'ellipsis')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(shapes.B1.row(0)[1])
  // A copy over 64 MB is refused before any text is made: a banner says so and the clipboard keeps its text.
  await setClipboard('kept')
  await cell(0, 0).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+C')
  const tooLarge = errorBanner(page).filter({ hasText: 'The selection is too large to copy' })
  await expect(tooLarge).toBeVisible({ timeout: 60000 })
  expect(await clipboard()).toBe('kept')
  await tooLarge.getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  await resize(...fullSize)
  console.log('Results checks: selection by clicks, Shift, drag, Ctrl and headers; copies by keys, Edit › Copy, with headers, long and too large.')

  // 7. Resize: a header's right border follows the pointer (its cells with it), Escape puts it back, a drag narrows the
  // column without selecting it, and a double-click fits the column to its widest value.
  await run('-- varia-fake: sets=W1*400')
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  const widthOf = locator => locator.evaluate(element => element.getBoundingClientRect().width)
  const clipped = () => cell(0, 1).evaluate(element => element.scrollWidth > element.clientWidth)
  // The first rows size the columns once they arrive; the border is found after that.
  let nameBox
  await expect.poll(async () => { const now = JSON.stringify(await header('name').boundingBox()), same = now === nameBox; nameBox = now; return same }, { intervals: [100] }).toBe(true)
  nameBox = JSON.parse(nameBox)
  const initial = nameBox.width, border = { x: nameBox.x + nameBox.width - 1, y: nameBox.y + nameBox.height / 2 }
  expect(await clipped()).toBe(false)
  await page.mouse.move(border.x, border.y)
  await expect(matching(grid(), gridPart.borderHover)).toHaveCount(1)
  await page.mouse.down()
  await page.mouse.move(border.x + 50, border.y, { steps: 5 })
  await expect.poll(() => widthOf(header('name'))).toBeCloseTo(initial + 50, 0)
  expect(await widthOf(cell(0, 1))).toBeCloseTo(initial + 50, 0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(() => widthOf(header('name'))).toBeCloseTo(initial, 0)
  await page.mouse.move(border.x, border.y)
  await page.mouse.down()
  await page.mouse.move(border.x - initial, border.y, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => widthOf(header('name'))).toBeLessThan(initial / 2)
  expect(await clipped()).toBe(true)
  await expect(cell(0, 1)).toHaveCSS('text-overflow', 'ellipsis')
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  // Only the current cell's column (the first) is marked, as before the drag.
  await expect(grid().locator(gridPart.selectedColumnHeader)).toHaveCount(1)
  await expect(grid().locator(gridPart.selectedColumnHeader)).toHaveAccessibleName('id')
  const narrowed = await header('name').boundingBox()
  await page.mouse.dblclick(narrowed.x + narrowed.width - 1, narrowed.y + narrowed.height / 2)
  await expect.poll(() => widthOf(header('name'))).toBeCloseTo(initial, 0)
  expect(await clipped()).toBe(false)
  await page.mouse.move(border.x, border.y + 200)
  await expect(matching(grid(), gridPart.borderHover)).toHaveCount(0)
  // The column menu copies metadata only; its Fit command also works from the keyboard and preserves other widths.
  const idWidth = await widthOf(header('id')), fittedName = await header('name').boundingBox()
  await page.mouse.move(fittedName.x + fittedName.width - 1, fittedName.y + fittedName.height / 2)
  await page.mouse.down()
  await page.mouse.move(fittedName.x, fittedName.y + fittedName.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => widthOf(header('name'))).toBeLessThan(initial / 2)
  await header('name').click({ button: 'right' })
  const columnMenu = page.getByRole('menu', { name: 'Query output', exact: true })
  // A header's menu is about its column: cells and the whole result have theirs in the cells' menu and the toolbar's.
  const headerItems = await menuItemNames(columnMenu)
  for (const item of ['Preview Cell', 'Compare Results…', 'Pivot', 'Export All Results to Excel…', 'Close Results']) expect(headerItems).not.toContain(item)
  await columnMenu.getByRole('menuitem', { name: 'View', exact: true }).click()
  expect(await menuItemNames(page.getByRole('menu', { name: 'View', exact: true }))).toEqual(['Column Profile'])
  await columnMenu.getByRole('menuitem', { name: 'Copy Column Name', exact: true }).click()
  expect(await clipboard()).toBe('name')
  await page.keyboard.press('Shift+F10')
  await columnMenu.getByRole('menuitem', { name: 'Fit Column', exact: true }).click()
  await expect.poll(() => widthOf(header('name'))).toBeCloseTo(initial, 0)
  expect(await widthOf(header('id'))).toBeCloseTo(idWidth, 0)
  expect(await clipped()).toBe(false)
  console.log('Results checks: column borders resize and fit, Escape restores sizing, and keyboard menus fit a column or copy only its name.')

  // 8. Save Results As: the grid's menu writes CSV through main's dialog, the extension picks tab-delimited text or JSON,
  // Ctrl+S in the grid opens the dialog, a long save shows its strip and Escape cancels it leaving no file, and a save
  // outlives running the query again (the backend leases its result).
  const saveDir = await mkdtemp(resolve('artifacts', 'results-save-'))
  cleanups.push(() => rm(saveDir, { recursive: true, force: true }))
  await application.evaluate(({ dialog }) => {
    globalThis.variaSave = { paths: [], dialogs: [] }
    dialog.showSaveDialog = async (_window, options) => {
      globalThis.variaSave.dialogs.push(options)
      const filePath = globalThis.variaSave.paths.shift()
      return filePath ? { canceled: false, filePath } : { canceled: true }
    }
  })
  const choose = path => application.evaluate((_, value) => { globalThis.variaSave.paths.push(value) }, path)
  const lastDialog = () => application.evaluate(() => globalThis.variaSave.dialogs.at(-1))
  const files = async () => (await readdir(saveDir)).sort()
  const notice = jobNotice(page)
  const w1Rows = count => Array.from({ length: count }, (_, row) => shapes.W1.row(row))
  // Independent of the backend's writers: CSV quotes only where needed and leaves NULL empty; TSV writes NULL.
  const csvField = value => value === null ? '' : value === '' || /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  // Include column headers when saving the results is on by default; off, a save holds the rows alone.
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.saveColumnHeaders': false }))).ok).toBe(true)
  await choose(join(saveDir, 'w1.csv'))
  await cell(1, 1).click({ button: 'right' })
  const saveItem = page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Save Results As…', exact: true })
  await saveItem.click()
  await expect(notice).toHaveText('Saved 400 rows to w1.csv.')
  expect(await lastDialog()).toMatchObject({ title: 'Save Grid Results', defaultPath: expect.stringMatching(/SQLQuery1-Result1\.csv$/) })
  expect(await readFile(join(saveDir, 'w1.csv'), 'utf8')).toBe('﻿' + w1Rows(400).map(row => row.map(csvField).join(',') + '\r\n').join(''))
  // Back to the default (null resets, Tools › Options › Query Results › Results to Grid): saves start with the column names.
  expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.saveColumnHeaders': null }))).ok).toBe(true)
  await choose(join(saveDir, 'w1.txt'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  await expect(notice).toHaveText('Saved 400 rows to w1.txt.')
  expect(await lastDialog()).toMatchObject({ defaultPath: expect.stringMatching(/SQLQuery1-Result1\.csv$/) })
  expect(await readFile(join(saveDir, 'w1.txt'), 'utf8')).toBe('﻿' + [w1Names, ...w1Rows(400)].map(row => row.map(value => value ?? 'NULL').join('\t') + '\r\n').join(''))
  await choose(join(saveDir, 'w1.json'))
  await page.keyboard.press('Control+S')
  await expect(notice).toHaveText('Saved 400 rows to w1.json.')
  // The last format chosen is offered first (TSV, CSV, JSON, Excel Workbook (.xlsx), All Files).
  expect(await lastDialog()).toMatchObject({ defaultPath: expect.stringMatching(/SQLQuery1-Result1\.txt$/), filters: [expect.objectContaining({ name: 'Text (Tab delimited)' }), expect.anything(), expect.anything(), expect.anything(), expect.anything()] })
  const json = await readFile(join(saveDir, 'w1.json'), 'utf8')
  expect(json.startsWith('[\n{')).toBe(true)
  const objects = JSON.parse(json)
  expect(objects).toHaveLength(400)
  expect(objects[4]).toMatchObject({ id: 4, name: w1(4)[1], key: w1(4)[4], active: false, score: null })
  // A cancelled dialog writes nothing and says nothing.
  await page.keyboard.press('Control+S')
  await expect.poll(async () => (await application.evaluate(() => globalThis.variaSave.dialogs.length))).toBe(4)
  expect(await files()).toEqual(['w1.csv', 'w1.json', 'w1.txt'])
  // Save names follow the view and the query's names (grouped results PR 15): two results whose names make one file name
  // keep their numbers, and an unnamed one is named by its number, through main's dialog.
  await run('-- varia-fake: sets=N1*5,N1*5,N1*5 names=Totals,,totals')
  for (const [of, expected, file] of [[namedResultGrid(page, 'Totals', 1), /^SQLQuery1-Totals-Result1\.[a-z]+$/, 'totals1.csv'], [grid('Result 2'), /^SQLQuery1-Result2\.[a-z]+$/, 'result2.csv']]) {
    await choose(join(saveDir, file))
    await cell(0, 0, of).click()
    await page.keyboard.press('Control+S')
    // N1 rows hold values the grid truncates, so the notice goes on to count them.
    await expect(notice).toContainText(`Saved 5 rows to ${file}.`)
    expect(basename((await lastDialog()).defaultPath)).toMatch(expected)
  }
  // A save held after its first page shows its strip; Escape in the grid cancels it, and neither the file nor its
  // temporary file is left.
  await run('-- varia-fake: sets=W1*5000')
  await writeFile(join(control, 'hold', 'results.export'), '')
  await choose(join(saveDir, 'held.csv'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  await openOutputProgress(page)
  await expect(jobProgress(page)).toContainText(/^Saving held\.csv… \d+% \([\d,]+ of 5,000 rows\)/)
  // The strip's progress is visual only: the pane's live region says how the save ended, once.
  await expect(jobProgress(page).locator('[role="status"], [aria-live]')).toHaveCount(0)
  await expect(jobProgress(page)).not.toHaveAttribute('aria-live', /.*/)
  // Only the settled search count lives in the toolbar. Run outcomes are announced once by the query.
  await expect(outputToolbar(page).locator('[role="status"], [aria-live]')).toHaveCount(1)
  await expect(outputToolbar(page).locator('[role="status"], [aria-live]').filter({ hasText: /\S/ })).toHaveCount(0)
  await expect(resultsToolbar(page).getByRole('status')).toHaveText('')
  await expect.poll(async () => (await files()).some(name => name.endsWith('.tmp'))).toBe(true)
  await page.screenshot({ path: resolve('artifacts', 'results-saving.png') })
  await page.keyboard.press('Escape')
  await expect(outputProgress(page)).toHaveCount(0)
  await grid().focus()
  await page.keyboard.press('Escape')
  await expect(notice).toHaveText('Saving was canceled. The file was not written.')
  await expect.poll(files).toEqual(['result2.csv', 'totals1.csv', 'w1.csv', 'w1.json', 'w1.txt'])
  // Running the query again releases the result. The save keeps its progress strip, but its outcome belongs to the old run.
  const toast = toasts(page)
  await expect(toast).toHaveCount(0)
  await choose(join(saveDir, 'kept.csv'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  await openOutputProgress(page)
  await expect(jobProgress(page)).toContainText('Saving kept.csv…')
  await run('-- varia-fake: sets=M1*1')
  await openOutputProgress(page)
  await expect(jobProgress(page)).toContainText('Saving kept.csv…')
  await rm(join(control, 'hold', 'results.export'))
  await expect(toastMessage(toast)).toHaveText('Saved 5,000 rows to kept.csv.', { timeout: 30000 })
  await expect(toast.getByRole('button', { name: 'Show results', exact: true })).toHaveCount(0)
  await expect(notice).toHaveCount(0)
  await expect(jobProgress(page)).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'results-save-after-rerun.png') })
  await toast.getByRole('button', { name: 'Dismiss notification' }).click()
  expect((await readFile(join(saveDir, 'kept.csv'), 'utf8')).split('\r\n')).toHaveLength(5002)
  expect(await files()).toEqual(['kept.csv', 'result2.csv', 'totals1.csv', 'w1.csv', 'w1.json', 'w1.txt'])
  // A save whose result still exists in a background query offers Show results, reachable from the keyboard.
  await expect(toast).toHaveCount(0)
  await run('-- varia-fake: sets=W1*5000')
  await writeFile(join(control, 'hold', 'results.export'), '')
  await choose(join(saveDir, 'background.csv'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  await openOutputProgress(page)
  await expect(jobProgress(page)).toContainText('Saving background.csv…')
  await page.keyboard.press('Control+N')
  await expect(queryTabs()).toHaveCount(2)
  await rm(join(control, 'hold', 'results.export'))
  await expect(toast).toHaveCount(1, { timeout: 30000 })
  await expect(toast).toHaveAttribute('data-severity', 'info')
  // Focused, it says its severity and then its sentence.
  await expect(toast).toHaveAccessibleName('Information')
  await expect(toast).toHaveAccessibleDescription('Saved 5,000 rows to background.csv.')
  await expect(toastMessage(toast)).toHaveText('Saved 5,000 rows to background.csv.')
  await expect(toastAnnouncer(page)).toHaveText('Saved 5,000 rows to background.csv.')
  // Above the status bar, inside the window, and not focused: a toast never takes focus by itself.
  const [toastBox, statusBox] = [await toast.boundingBox(), await statusBar(page).boundingBox()]
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(statusBox.y)
  expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth))
  await expect(toast).not.toBeFocused()
  // Drawn over the dock (and, below, over a grid): what is laid out there must also be what the pointer reaches.
  const onTop = () => toast.evaluate(element => {
    const box = element.getBoundingClientRect()
    return [[0.5, 0.5], [0.05, 0.1], [0.95, 0.9]].map(([x, y]) => element.contains(document.elementFromPoint(box.left + box.width * x, box.top + box.height * y)))
  })
  expect(await onTop()).toEqual([true, true, true])
  await page.screenshot({ path: resolve('artifacts', 'results-toast.png') })
  const focusNotifications = async () => {
    await page.keyboard.press('F1')
    await page.keyboard.type('focus notifications')
    await expect(quickInputActive(page)).toContainText('View: Focus Notifications')
    await page.keyboard.press('Enter')
    await expect(toast).toBeFocused()
  }
  // The focused toast takes the theme's focus ring, as its buttons do; Tab reaches Show results, and Escape there
  // dismisses the toast and gives focus back to the query it came from.
  await textbox().focus()
  await focusNotifications()
  expect(await toast.evaluate(element => { const style = getComputedStyle(element); return [style.outlineStyle, style.outlineWidth, style.outlineColor] }))
    .toEqual(['solid', '2px', await tokenColor('focusBorder')])
  await page.keyboard.press('Tab')
  await expect(toast.getByRole('button', { name: 'Show results', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(toast).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  // The dismissed toast's sentence leaves the live region, so the same sentence again (below) changes it and is read.
  const politeRegion = toastAnnouncer(page)
  await expect(politeRegion).toHaveText('')
  // Again, held while the second query shows a grid where the toast appears, and this time Show results, clicked with
  // the pointer (which waits until nothing covers it), goes back to the first.
  await run('-- varia-fake: sets=W1*5000')
  await queryTabs().first().click()
  await writeFile(join(control, 'hold', 'results.export'), '')
  await choose(join(saveDir, 'background.csv'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  await openOutputProgress(page)
  await expect(jobProgress(page)).toContainText('Saving background.csv…')
  await queryTabs().nth(1).click()
  await expect(cell(0, 0)).toBeVisible()
  const secondQuery = await activeDocumentName(page)
  await rm(join(control, 'hold', 'results.export'))
  await expect(toast).toHaveCount(1, { timeout: 30000 })
  await expect(politeRegion).toHaveText('Saved 5,000 rows to background.csv.')
  expect(await onTop()).toEqual([true, true, true])
  await page.screenshot({ path: resolve('artifacts', 'results-toast-grid.png') })
  await toast.getByRole('button', { name: 'Show results', exact: true }).click({ timeout: 5000 })
  await expect(toast).toHaveCount(0)
  await expect(queryTabs().first()).toHaveAttribute('aria-selected', 'true')
  expect((await readFile(join(saveDir, 'background.csv'), 'utf8')).split('\r\n')).toHaveLength(5002)
  // Windows' window manager can really minimize a popout. Show results must restore it and select
  // the original query even if a different tab is now active in that window.
  if (process.platform === 'win32') {
    const ownerId = await documentTabId(activeDocument(page))
    await writeFile(join(control, 'hold', 'results.export'), '')
    await choose(join(saveDir, 'window.csv'))
    await cell(0, 0).click()
    await page.keyboard.press('Control+S')
    await openOutputProgress(page)
    await expect(jobProgress(page)).toContainText('Saving window.csv…')
    const child = await moveQueryToWindow(application, activeDocument(page))
    child.on('pageerror', error => failures.push(error.message))
    const source = editorGroupForDocument(child, { id: ownerId })
    const saved = resultGrid(outputPane(source, { panel: 'results' }))
    await expect(saved).toBeVisible()
    await newQueryInGroupButton(source).click()
    await expect(source).toHaveCount(0)
    const cover = await activeDocumentName(child)
    const window = await application.browserWindow(child)
    try {
      await window.evaluate(win => { if (!win.isVisible()) win.showInactive(); win.minimize() })
      await expect.poll(() => window.evaluate(win => win.isMinimized())).toBe(true)
      // Notifications follow the most recently used window. Make main active just as a user would.
      await focusQueryWindow(application, page)
      await cell(0, 0).click()
      await expect.poll(() => page.evaluate(() => document.visibilityState === 'visible' && document.hasFocus())).toBe(true)
      await rm(join(control, 'hold', 'results.export'))
      await expect(toastMessage(toast)).toHaveText('Saved 5,000 rows to window.csv.', { timeout: 30000 })
      await expect(toasts(child)).toHaveCount(0)
      await toast.getByRole('button', { name: 'Show results', exact: true }).click()
      await expect.poll(() => window.evaluate(win => win.isVisible() && !win.isMinimized())).toBe(true)
      await expect.poll(() => documentTabId(activeDocument(child))).toBe(ownerId)
      await expect(gridCell(saved, 0, 0)).toBeVisible()
    } finally { await window.dispose() }
    await closeDocumentButton(child, cover).click()
    await dockQueryPopoutBack(child)
    await expect.poll(() => documentTabId(activeDocument(page))).toBe(ownerId)
  }
  await documentTab(page, secondQuery).click()
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  // Saves keep their headers (the default), but copying has its own setting, off by default: the copies below have no header line.
  expect(await page.evaluate(async () => { const loaded = await window.varia.getSettings(); return loaded.ok && [loaded.value.values['queryResults.grid.saveColumnHeaders'], loaded.value.values['queryResults.grid.copyColumnHeaders']] })).toEqual([true, false])
  // Close Results (from the palette) frees the results and their windows; Messages stay.
  await textbox().focus()
  await page.keyboard.press('F1')
  await page.keyboard.type('close results')
  await expect(quickInputActive(page)).toContainText('Query: Close Results')
  await page.keyboard.press('Enter')
  await expect(outputEmpty(page)).toHaveText('Results were closed to free memory. Execute the query again to see them.')
  // A line only, centred by the states kit's empty state, with nothing to click.
  await expect(emptyStateDetail(emptyState(outputEmpty(page)))).toHaveCount(1)
  await expect(emptyState(outputEmpty(page))).toHaveCSS('justify-content', 'center')
  await expect(emptyStateTitle(outputEmpty(page))).toHaveCount(0)
  await expect(outputEmpty(page).getByRole('button')).toHaveCount(0)
  await expect(anyResultGrid(page)).toHaveCount(0)
  // Run from the editor, it leaves focus there.
  await expect(textbox()).toBeFocused()
  await expect.poll(async () => (await stats()).client.uiWindows).toBe(0)
  // The Results tab stays, with no count of the sets that are gone.
  await expect(outputTab(/^Results/)).toHaveText('Results')
  await expect(outputTab(/^Results/)).toHaveAccessibleName('Results')
  await outputTab(/^Messages/).click()
  await expect(messages(page)).toContainText('Completion time:')
  console.log('Results checks: Save Results As writes CSV, tab-delimited text and JSON, shows a cancellable strip, and outlives running again; Close Results frees the results.')

  // 8b. Local grids (LocalGrid): a table the renderer holds (a Peek list, a Properties table) in the results grid. Ctrl+A,
  // Ctrl+C and Ctrl+Shift+C are the catalogue's commands and write the text a results grid copies; a header sorts numbers
  // by value; the menu is Query Output's without what only query results do; a card has no Save, a page saves through
  // main's dialog; an empty table says so in its owner's words.
  const localTable = { columns: [{ name: 'Name' }, { name: 'Type' }, { name: 'Rows', kind: 'number' }, { name: 'Note' }], rows: [['Orders', 'table', '1,200', null], ['customers', 'view', '80', 'tab\there'], ['Order Lines', 'table', '9000', 'a,"b"']] }
  const mountLocal = (table, o) => page.evaluate(([value, options]) => window.__variaGrid.mountLocal(value, options), [table, o])
  await mountLocal(localTable, { label: 'Local list', preset: 'card' })
  const local = localGrid(page, 'Local list'), localFrame = localGridFrame(page, 'Local list')
  await expect(local).toHaveAttribute('aria-label', 'Local list, 3 rows, 4 columns')
  await expect(local.locator(gridPart.columnHeader).filter({ visible: true })).toHaveText(['Name', 'Type', 'Rows', 'Note'])
  // A card is as tall as its rows: no empty band under three rows.
  expect(await localFrame.evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(140)
  // ...and no shorter: its last row is inside it.
  const bottomOf = locator => locator.evaluate(element => element.getBoundingClientRect().bottom)
  expect(await bottomOf(gridCell(local, 2, 0))).toBeLessThanOrEqual(await bottomOf(localFrame) + 0.5)
  await gridCell(local, 0, 0).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+C')
  const localTsv = rows => rows.map(row => row.map(value => value ?? 'NULL').join('\t')).join(eol)
  await expect.poll(clipboard).toBe(localTsv([['Orders', 'table', '1,200', null], ['customers', 'view', '80', 'tab here'], ['Order Lines', 'table', '9000', 'a,"b"']]))
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe(localTsv([['Name', 'Type', 'Rows', 'Note'], ['Orders', 'table', '1,200', null], ['customers', 'view', '80', 'tab here'], ['Order Lines', 'table', '9000', 'a,"b"']]))
  // Rows sorts by value (80, 1,200, 9000), then descending; the header says so and the selection follows its rows.
  // The test grid overlays the dock. Keep the pointer clear of the divider through the middle of Rows.
  const localSort = async (column, item, of = local) => {
    await gridCell(of, 0, column).click({ button: 'right', position: { x: 10, y: 10 } })
    await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: item, exact: true }).click()
  }
  await gridCell(local, 0, 0).click()
  await localSort(2, 'Sort Ascending')
  await expect(gridCell(local, 0, 0)).toHaveText('customers')
  await expect(local.getByRole('columnheader', { name: 'Rows', exact: true })).toHaveAttribute('aria-sort', 'ascending')
  await expect(gridCell(local, 2, 0)).toHaveText('Order Lines')
  await expect.poll(async () => (await local.evaluate(root => document.getElementById(root.getAttribute('aria-activedescendant') ?? '')?.textContent))).toBe('1,200')
  await localSort(2, 'Sort Descending')
  await expect(gridCell(local, 0, 0)).toHaveText('Order Lines')
  // Copy follows the order shown.
  await gridCell(local, 0, 0).click()
  await gridCell(local, 2, 0).click({ modifiers: ['Shift'] })
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(['Order Lines', 'Orders', 'customers'].join(eol))
  // A new table with the same columns keeps the sort, and its old view is disposed: one view left, none after unmount.
  const rerenderLocal = (table, patch) => page.evaluate(([value, options]) => window.__variaGrid.rerenderLocal(value, options), [table, patch])
  await rerenderLocal({ ...localTable, rows: [...localTable.rows, ['Archive', 'table', '20000', null]] })
  await expect(local).toHaveAttribute('aria-label', 'Local list, 4 rows, 4 columns')
  await expect(gridCell(local, 0, 0)).toHaveText('Archive')
  await expect(local.getByRole('columnheader', { name: 'Rows', exact: true })).toHaveAttribute('aria-sort', 'descending')
  const aliveLocal = () => page.evaluate(() => window.__variaGrid.aliveViews('local'))
  expect(await aliveLocal()).toBe(1)
  // A table with other columns starts unsorted: its third column sorted descending would put 'a' first.
  await rerenderLocal({ columns: [{ name: 'Name' }, { name: 'Kind' }, { name: 'Size', kind: 'number' }], rows: [['b', 'x', '1'], ['a', 'y', '2']] })
  await expect(local).toHaveAttribute('aria-label', 'Local list, 2 rows, 3 columns')
  await expect(gridCell(local, 0, 0)).toHaveText('b')
  await expect(local.locator('[role="columnheader"][aria-sort="descending"], [role="columnheader"][aria-sort="ascending"]')).toHaveCount(0)
  await rerenderLocal(localTable)
  // Query Output's menu, without what only query results do; a card has no Save.
  await gridCell(local, 1, 1).click({ button: 'right' })
  const localMenu = page.getByRole('menu', { name: 'Query output', exact: true })
  const localItems = await menuItemNames(localMenu)
  for (const item of ['Copy', 'Copy with Headers', 'Select All', 'Sort Ascending', 'Sort Descending', 'Clear Sort', 'Fit Column']) expect(localItems).toContain(item)
  for (const item of ['Filter', 'Pivot', 'Transpose', 'Close Results']) expect(localItems).not.toContain(item)
  expect(await menuItemNames(localMenu, { disabled: true })).toContain('Save Results As…')
  // Its View menu has the white space marks and none of a query result's panels.
  await localMenu.getByRole('menuitem', { name: 'View', exact: true }).click()
  await expect.poll(() => menuItemNames(page.getByRole('menu', { name: 'View', exact: true }))).toEqual(['Show Spaces and Tabs', 'Show All White Space'])
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  // A page saves through main's dialog: the same CSV a results grid writes, in the order shown.
  await mountLocal(localTable, { label: 'Local page', preset: 'page', suggestedName: 'Orders-Columns' })
  const localPage = localGrid(page, 'Local page')
  await localSort(0, 'Sort Ascending', localPage)
  await choose(join(saveDir, 'local.csv'))
  await gridCell(localPage, 0, 0).click()
  await page.keyboard.press('Control+S')
  await expect(localGridFrame(page, 'Local page').locator(gridPart.strip)).toHaveText('Saved 3 rows to local.csv.')
  expect(await lastDialog()).toMatchObject({ title: 'Save Grid Results', defaultPath: expect.stringMatching(/Orders-Columns\.csv$/) })
  const savedCsv = await readFile(join(saveDir, 'local.csv'), 'utf8')
  // A new table shows its own strip, not the last table's notice: here that it was truncated.
  await rerenderLocal({ columns: localTable.columns, rows: Array.from({ length: 10_001 }, (_, i) => [`Row ${i}`, 'table', String(i), null]) })
  await expect(localGridFrame(page, 'Local page').locator(gridPart.strip)).toHaveText('Showing the first 10,000 rows.')
  // Saves have column headers by default; the copies above had none (each has its own setting).
  expect(savedCsv).toBe('﻿' + ['Name,Type,Rows,Note', 'customers,view,80,tab\there', 'Order Lines,table,9000,"a,""b"""', 'Orders,table,"1,200",'].map(line => line + '\r\n').join(''))
  // An empty table says so in its owner's words.
  await mountLocal({ columns: localTable.columns, rows: [] }, { label: 'Local empty', preset: 'card', empty: 'No predicates apply.' })
  await expect(localGridFrame(page, 'Local empty').locator(gridPart.overlay)).toHaveText('No predicates apply.')
  // The card has room for it: its text fits the overlay, which ends at the card's bottom.
  expect(await localGridFrame(page, 'Local empty').locator(gridPart.overlay).evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true)
  // A cell cut to the bound says so in the strip, and the card makes room for the strip under its rows.
  await mountLocal({ columns: [{ name: 'Text' }], rows: [['x'.repeat(5000)], ['short']] }, { label: 'Local cut', preset: 'card' })
  await expect(localGridFrame(page, 'Local cut').locator(gridPart.strip)).toHaveText('1 value was cut to 4,000 characters.')
  // A card's strip is one line, an error's too (Could not copy the rows: ...): a wrapped one would take room the card never made.
  const cutStrip = localGridFrame(page, 'Local cut').locator(gridPart.strip), stripLine = await cutStrip.evaluate(element => element.offsetHeight)
  expect(await cutStrip.evaluate(element => { const probe = element.cloneNode(); probe.classList.add('error'); probe.textContent = 'Could not copy the rows: '.repeat(40); element.after(probe); const height = probe.offsetHeight; probe.remove(); return height })).toBe(stripLine)
  // A new name, with the same table object, is read with its counts.
  await rerenderLocal(null, { label: 'Local renamed' })
  await expect(localGrid(page, 'Local renamed')).toHaveAttribute('aria-label', /^Local renamed, 2 rows, 1 column/)
  // Columns past the bound are said to be left out too.
  await mountLocal({ columns: Array.from({ length: 70 }, (_, i) => ({ name: `c${i}` })), rows: [Array.from({ length: 70 }, () => 'v')] }, { label: 'Local columns', preset: 'card' })
  await expect(localGridFrame(page, 'Local columns').locator(gridPart.strip)).toHaveText('Showing the first 64 columns.')
  await mountLocal({ columns: [{ name: 'Text' }], rows: [['x'.repeat(5000)], ['short']] }, { label: 'Local cut', preset: 'card' })
  // ...and the cut cell is read out as truncated, as a results grid's.
  await gridCell(localGrid(page, 'Local cut'), 0, 0).click()
  await expect(gridCell(localGrid(page, 'Local cut'), 0, 0)).toHaveCSS('text-overflow', 'clip')
  await expect.poll(() => localGrid(page, 'Local cut').evaluate(root => document.getElementById(root.getAttribute('aria-activedescendant') ?? '')?.getAttribute('aria-label') ?? '')).toMatch(/, truncated$/)
  expect(await bottomOf(gridCell(localGrid(page, 'Local cut'), 1, 0))).toBeLessThanOrEqual(await localGridFrame(page, 'Local cut').locator(gridPart.strip).evaluate(element => element.getBoundingClientRect().top) + 0.5)
  // An owner's kept state keeps its sort across a remount, but only for the columns it was chosen for.
  await mountLocal(localTable, { label: 'Local kept', preset: 'card', keepState: 'one' })
  const keptGrid = localGrid(page, 'Local kept')
  await localSort(2, 'Sort Descending', keptGrid)
  await mountLocal(localTable, { label: 'Local kept', preset: 'card', keepState: 'one' })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Order Lines')
  await expect(keptGrid.getByRole('columnheader', { name: 'Rows', exact: true })).toHaveAttribute('aria-sort', 'descending')
  const otherColumns = { columns: [{ name: 'Name' }, { name: 'Kind' }, { name: 'Size', kind: 'number' }], rows: [['b', 'x', '1'], ['a', 'y', '2']] }
  await rerenderLocal(otherColumns)
  await mountLocal(otherColumns, { label: 'Local kept', preset: 'card', keepState: 'one' })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('b')
  await expect(keptGrid.locator('[role="columnheader"][aria-sort="descending"], [role="columnheader"][aria-sort="ascending"]')).toHaveCount(0)
  // The old columns back do not bring their sort back: the user has not sorted them since.
  await mountLocal(localTable, { label: 'Local kept', preset: 'card', keepState: 'one' })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Orders')
  await expect(keptGrid.locator('[role="columnheader"][aria-sort="descending"], [role="columnheader"][aria-sort="ascending"]')).toHaveCount(0)
  // Another kept state is another grid: its own sort, not the last one's.
  await localSort(2, 'Sort Descending', keptGrid)
  await rerenderLocal(localTable, { keepState: 'two' })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Orders')
  await rerenderLocal(localTable, { keepState: 'one' })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Order Lines')
  // A table shown unsortable drops the sort: it offers no Clear Sort to undo one, nor sort buttons; sortable again, it
  // starts unsorted.
  await rerenderLocal(localTable, { keepState: 'one', sortable: false })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Orders')
  await expect(keptGrid.locator('[role="columnheader"][aria-sort="descending"], [role="columnheader"][aria-sort="ascending"]')).toHaveCount(0)
  await expect(keptGrid.locator(gridPart.sortButton)).toHaveCount(0)
  await rerenderLocal(localTable, { keepState: 'one', sortable: true })
  await expect(gridCell(keptGrid, 0, 0)).toHaveText('Orders')
  // A fitted page (a list among other content) is as tall as its rows, as a card is, and keeps Save. A kept selection comes
  // back over a table with fewer rows held to them, so Copy copies what is left rather than rows that are gone.
  const fitOptions = { label: 'Local fit', preset: 'page', fit: true, maxRows: 20, keepState: 'fit' }
  await mountLocal(localTable, fitOptions)
  const fitGrid = localGrid(page, 'Local fit'), fitFrame = localGridFrame(page, 'Local fit')
  const fitShown = async row => {
    const box = await gridCell(fitGrid, row, 0).boundingBox(), view = await fitFrame.locator(gridPart.scroller).evaluate(element => ({ top: element.getBoundingClientRect().top, height: element.clientHeight }))
    return !!box && box.y + box.height <= view.top + view.height + 0.5
  }
  await expect.poll(() => fitShown(2)).toBe(true)
  expect(await fitFrame.evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(140)
  await gridCell(fitGrid, 2, 3).click()
  await gridCell(fitGrid, 2, 3).click({ button: 'right' })
  await expect(page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Save Results As…', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await mountLocal({ columns: localTable.columns, rows: localTable.rows.slice(0, 1) }, fitOptions)
  await expect(fitGrid).toHaveAttribute('aria-label', 'Local fit, 1 row, 4 columns')
  await fitGrid.focus()
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe('NULL')
  // A header wide enough for its sort button sorts by value from it, then descending.
  await mountLocal({ columns: [{ name: 'Name of the object shown' }, { name: 'Row count of the table', kind: 'number' }], rows: [['Orders', '1,200'], ['customers', '80'], ['Order Lines', '9000']] }, { label: 'Local header', preset: 'card' })
  const headerGrid = localGrid(page, 'Local header'), rowsHeader = headerGrid.getByRole('columnheader', { name: 'Row count of the table', exact: true })
  await rowsHeader.hover()
  await rowsHeader.locator(gridPart.sortButton).click()
  await expect(rowsHeader).toHaveAttribute('aria-sort', 'ascending')
  await expect(gridCell(headerGrid, 0, 0)).toHaveText('customers')
  await rowsHeader.locator(gridPart.sortButton).click()
  await expect(rowsHeader).toHaveAttribute('aria-sort', 'descending')
  await expect(gridCell(headerGrid, 0, 0)).toHaveText('Order Lines')
  // A card wider than its frame makes room for the platform's scroll bar under its rows, and a narrow table after it gives
  // that room back.
  const headerHeight = () => localGridFrame(page, 'Local header').evaluate(element => element.getBoundingClientRect().height)
  const narrowHeight = await headerHeight()
  const scrollbar = await page.evaluate(() => { const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;top:-1000px;width:100px;height:100px;overflow:scroll'; document.body.append(probe); const size = probe.offsetHeight - probe.clientHeight; probe.remove(); return size })
  // Overlay scroll bars (macOS) take no room, so there is nothing to make room for. A card past its rows scrolls: columns
  // that fit its frame but not beside the vertical scroll bar still get room for the horizontal one.
  if (scrollbar > 0) {
    await rerenderLocal({ columns: Array.from({ length: 16 }, (_, i) => ({ name: `A rather long column name ${i}` })), rows: [['a'], ['b'], ['c']] })
    await expect.poll(headerHeight).toBeCloseTo(narrowHeight + scrollbar, 0)
    await rerenderLocal({ columns: [{ name: 'Name of the object shown' }], rows: [['a'], ['b'], ['c']] })
    await expect.poll(headerHeight).toBeCloseTo(narrowHeight, 0)
    await rerenderLocal({ columns: [{ name: 'Name of the object shown' }], rows: Array.from({ length: 40 }, (_, i) => [`row ${i}`]) })
    const tallFrame = localGridFrame(page, 'Local header'), tallHeight = await headerHeight()
    // The scroller as wide as the columns and half a scroll bar, whatever the frame's border: beside the vertical bar they
    // overflow, without it they would fit. The columns can still settle narrower after the first measure (a slow runner), so
    // each poll sizes the frame again from the head's current width until the scroller overflows only beside the bar.
    const sizes = () => tallFrame.locator(gridPart.scroller).evaluate(element => `${element.scrollWidth} in ${element.clientWidth} of ${element.offsetWidth}`)
    const fit = async () => {
      const measured = await tallFrame.evaluate((element, [half, parts]) => {
        const scroller = element.querySelector(parts.scroller), head = element.querySelector(parts.head)
        element.parentElement.style.width = `${element.parentElement.offsetWidth - scroller.offsetWidth + Math.ceil(head.getBoundingClientRect().width) + half}px`
        return `${scroller.scrollWidth} in ${scroller.clientWidth} of ${scroller.offsetWidth}`
      }, [Math.floor(scrollbar / 2), { scroller: gridPart.scroller, head: gridPart.head }])
      const [scroll, client, offset] = measured.split(/ in | of /).map(Number)
      return scroll > client && offset > scroll || measured
    }
    await expect.poll(fit, { timeout: 15_000 }).toBe(true)
    // Generous: a slow runner's resize frame can lag, and columns that settle narrower still drop the bar, so a poll that
    // finds no overflow sizes the frame again; on failure the message carries the scroller's sizes.
    await expect.poll(async () => {
      const height = await headerHeight()
      if (Math.abs(height - (tallHeight + scrollbar)) < 0.5) return true
      const sized = await sizes(), [scroll, client] = sized.split(/ in | of /).map(Number)
      if (scroll <= client) await fit()
      return `${height} (scroller ${sized})`
    }, { timeout: 15_000 }).toBe(true)
    await tallFrame.evaluate(element => { element.parentElement.style.width = '640px' })
    await expect.poll(headerHeight).toBeCloseTo(tallHeight, 0)
  } else console.log('Results checks: local card scroll bar room skipped (overlay scroll bars take none).')
  await page.evaluate(() => window.__variaGrid.unmountLocal())
  await expect(page.locator(part.localGrid)).toHaveCount(0)
  expect(await aliveLocal()).toBe(0)
  console.log('Results checks: local grids select, copy and copy with headers as results grids do, sort numbers by value, show Query Output\'s menu, save a page through main and say when they are empty.')

  // The statistics remount opens and closes a second query. Do that before counting session closes for value tabs.
  await checkClientStatistics(page, expect, run, false, application)

  // 9. Values: XML, JSON and plan cells are links. A click opens the whole value, formatted, in a new tab named as SSMS
  // names it, in its language, not dirty and with no connection, where Execute and F5 do nothing and the output pane
  // has no results; Enter opens a plan; a value tab saves with its own filter and closes without a SQL session; a 2 MB
  // value fills in without a long task.
  const valueTab = name => queryTabs().filter({ hasText: name })
  const editorLanguage = () => page.locator('[data-mode-id]').first().getAttribute('data-mode-id')
  /** The active document's whole text, copied from the editor as a user would. */
  const editorText = async () => {
    await textbox().focus()
    await setClipboard('')
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Control+C')
    let text = ''
    await expect.poll(async () => (text = await clipboard())).not.toBe('')
    return text.replaceAll('\r\n', '\n')
  }
  const calls = async method => (await readFile(join(control, 'calls.jsonl'), 'utf8')).split('\n').filter(line => line.includes(`"method":"${method}"`)).length
  const lastLine = async () => Math.max(...(await page.locator('.margin-view-overlays .line-numbers').allTextContents()).map(Number))
  await run('SELECT 1 -- FOR_XML_FIXTURE')
  const forXml = cell(0, 0)
  await expect(matching(forXml, gridPart.linkCell)).toHaveCount(1)
  expect((await computed(forXml)).color).toBe(await tokenColor('resultsGrid.linkForeground'))
  await forXml.hover()
  await expect(forXml).toHaveAttribute('title', 'Preview cell (Enter)')
  const sessionCloses = await calls('query.session.close'), executes = await calls('query.execute')
  // Clicking an XML link opens Cell Preview beside the grid; Open Value in New Tab promotes it to a full XML tab.
  await forXml.click()
  await expect(cellPreview(page)).toBeVisible()
  await expect(cellPreview(page).getByRole('textbox')).toBeVisible()
  await expect(textbox()).toHaveCount(1)
  await expect(queryTabs()).toHaveCount(1)
  await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
  const forXmlName = 'XML_F52E2B61-18A1-11d1-B105-00805F49916B1.xml'
  await expect(valueTab(forXmlName)).toHaveAttribute('aria-selected', 'true')
  await page.waitForTimeout(300)
  await expect(queryTabs()).toHaveCount(2)
  await expect(textbox()).toBeFocused()
  expect(await editorLanguage()).toBe('xml')
  await expect(queryStatus(page)).toHaveText('XML document')
  // A value's tab shows its kind by icon, not a text badge.
  await expect(kindIcon(activeDocument(page), 'XML document')).toHaveAttribute('data-icon', 'code')
  await expect(activeDocument(page)).toHaveAccessibleName(forXmlName)
  await expect(unsavedMark(activeDocument(page))).toHaveCount(0)
  // A value has no server and never executes: it has no query bar.
  await expect(queryBar(page)).toHaveCount(0)
  await expect(server()).toHaveCount(0)
  // A value has no query-output shortcuts. Focus stays on its own editor.
  await expect(outputPane(page)).toHaveCount(0)
  await page.keyboard.press('Control+R')
  await page.keyboard.press('F6')
  await expect(textbox()).toBeFocused()
  await expect(outputPane(page)).toHaveCount(0)
  const queryRequired = toasts(page).filter({ hasText: 'Open a query first.' })
  await expect(queryRequired).toBeVisible()
  await queryRequired.getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  await expect(queryRequired).toHaveCount(0)
  const forXmlText = '<objects>\n  <o>\n    <name>Orders</name>\n    <object_id>1</object_id>\n  </o>\n  <o>\n    <name>Customers</name>\n    <object_id>2</object_id>\n  </o>\n</objects>'
  expect(await editorText()).toBe(forXmlText)
  await textbox().focus()
  await page.keyboard.press('F5')
  // Save offers XML; closing needs no SQL session.
  await choose(join(saveDir, 'objects.xml'))
  await page.keyboard.press('Control+S')
  await expect(valueTab('objects.xml')).toHaveAttribute('aria-selected', 'true')
  expect(await calls('query.execute')).toBe(executes)
  expect(await lastDialog()).toMatchObject({ title: 'Save XML document', defaultPath: expect.stringMatching(/XML_F52E2B61-18A1-11d1-B105-00805F49916B1\.xml$/), filters: [{ name: 'XML files', extensions: ['xml'] }] })
  expect(await readFile(join(saveDir, 'objects.xml'), 'utf8')).toBe(forXmlText)
  await page.keyboard.press('Control+W')
  await expect(valueTab('objects.xml')).toHaveCount(0)
  await cellPreview(page).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  await expect(cellPreview(page)).toHaveCount(0)
  expect(await calls('query.session.close')).toBe(sessionCloses)
  // Enter on a plan cell opens it as an execution plan, in XML.
  await run('SELECT 1 -- XML_PLAN_FIXTURE')
  await cell(0, 0, grid('Result 2')).click({ modifiers: ['Shift'] })
  await expect(queryTabs()).toHaveCount(1)
  await page.keyboard.press('Enter')
  // The session's second plan document: the Execution plan view opened the first (section 4b).
  await expect(valueTab('ExecutionPlan2.sqlplan')).toHaveAttribute('aria-selected', 'true')
  expect(await editorLanguage()).toBe('xml')
  await expect(queryStatus(page)).toHaveText('Execution plan')
  await expect(kindIcon(activeDocument(page), 'Execution plan')).toHaveAttribute('data-icon', 'execution-plan')
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  expect(await editorText()).toContain('SELECT SUM(Amount)')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  const planTrigger = queryPlanButton(page)
  await expect(planTrigger).toHaveText('Plan')
  await clickQueryPlanOption(page, 'Include Actual Plan')
  await expect(planTrigger).toHaveText('Actual Plan')
  await run('SELECT 42 -- ACTUAL_PLAN_FIXTURE')
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(cell(0, 0)).toHaveText('42')
  await expect(outputTab(/^Execution plan/)).toHaveAccessibleName('Execution plan, 2 plans')
  await outputTab(/^Execution plan/).click()
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  await expect(planViewer(page).getByRole('combobox', { name: 'Plan Statement' }).getByRole('option')).toHaveCount(4)
  await planViewer(page).getByRole('button', { name: 'Open Plan Document', exact: true }).click()
  await expect(valueTab('ExecutionPlan3.sqlplan')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  await expect(planTrigger).toHaveText('Actual Plan')
  await run('SELECT 42 -- ACTUAL_PLAN_FIXTURE UNREADABLE_PLAN')
  await outputTab(/^Execution plan/).click()
  await expect(planViewer(page).getByRole('status').filter({ hasText: 'Plan 2 · Batch 2' })).toBeVisible()
  await expect(planViewer(page).getByRole('combobox', { name: 'Plan Statement' }).getByRole('option')).toHaveCount(2)
  await planViewer(page).getByRole('combobox', { name: 'Plan XML Source' }).selectOption({ label: 'Plan 2 · Batch 2' })
  await planViewer(page).getByRole('button', { name: 'Open Plan Document', exact: true }).click()
  await expect(valueTab('ExecutionPlan4.sqlplan')).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  expect(await editorText()).toContain('<unavailable-plan')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  // Its only grid closed, the run keeps its captured plans (hasResults) but has no result set (hasResultSets): the palette
  // offers Close Results, and shows Find, Find Next and Save Results As disabled, not as commands that do nothing.
  await outputTab(/^Results/).click()
  await resultClose(page, 'Result 1').click()
  await expect(outputEmpty(page)).toHaveText('Results were closed. Execute the query again to see them.')
  await expect(outputTab(/^Execution plan/)).toHaveAccessibleName('Execution plan, 2 plans')
  for (const [typed, name, disabled] of [['find in results', 'Find in Results', true], ['find next in results', 'Find Next in Results', true], ['save results as', 'Save Results As…', true], ['close results', 'Close Results', false]]) {
    await page.keyboard.press('F1')
    await page.keyboard.type(typed)
    const option = quickInput(page).getByRole('option', { name: new RegExp(`^Query: ${name}(,|$)`) })
    await expect(option).toHaveCount(1)
    if (disabled) await expect(option).toHaveAttribute('aria-disabled', 'true')
    else await expect(option).not.toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Escape')
    await expect(quickInput(page)).toHaveCount(0)
  }
  const holdPlans = join(control, 'hold', 'mixed-plan-summary')
  await writeFile(holdPlans, '')
  await run('SELECT 42 -- MIXED_PLAN_FIXTURE', { running: true })
  await expect(outputTab(/^Execution plan/)).toHaveAccessibleName('Execution plan, 2 plans')
  await outputTab(/^Execution plan/).click()
  const xmlSource = planViewer(page).getByRole('combobox', { name: 'Plan XML Source' })
  const planStatement = planViewer(page).getByRole('combobox', { name: 'Plan Statement' })
  await expect(planStatement.getByRole('option')).toHaveCount(4)
  await planStatement.selectOption({ index: 2 })
  await xmlSource.selectOption({ label: 'Result 2, plan 1' })
  await rm(holdPlans)
  await expect(status()).toContainText(/^Completed · /)
  await expect(xmlSource.getByRole('option')).toHaveCount(3)
  await expect(xmlSource.locator('option:checked')).toHaveText('Result 2, plan 1')
  await expect(planStatement.locator('option:checked')).toHaveText(/^5\. 1 warning · Est\. 31% of batch · SELECT SUM/)
  await expect(planStatement.getByRole('option').first()).toHaveText('1. 1 warning · Est. 31% of batch · SELECT · Batch 1, repetition 2')
  await planViewer(page).getByRole('button', { name: 'Open Plan Document', exact: true }).click()
  await page.getByRole('radio', { name: 'XML source', exact: true }).click()
  expect(await editorText()).toContain('dbo.PickedPlan')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  await textbox().focus()
  await page.keyboard.press('Control+M')
  await expect(planTrigger).toHaveText('Plan')
  await run('SELECT 42 -- ACTUAL_PLAN_FIXTURE')
  await expect(outputTab(/^Execution plan/)).toHaveCount(0)
  console.log('Results checks: actual plan capture keeps data grids separate, shows multiple plans on one canvas, and can be toggled off for the next run.')

  // A JSON value opens in Cell Preview first, and Open Value in New Tab opens it formatted in JSON.
  await run('-- varia-fake: sets=L1*3')
  await cell(0, 2).click()
  await expect(cellPreview(page)).toBeVisible()
  await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
  await expect(valueTab('data1.json')).toHaveAttribute('aria-selected', 'true')
  expect(await editorLanguage()).toBe('json')
  await expect(queryStatus(page)).toHaveText('JSON document')
  expect((await editorText()).startsWith('{\n  "items": [\n    {\n      "id": 1,\n      "name": "Item 1",\n')).toBe(true)
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  // Stepping through a value longer than the panel, forward and back, Find shows each match clear of its box.
  await cell(0, 1).click()
  await expect(cellPreview(page)).toContainText('</name>')
  await cellPreview(page).getByRole('button', { name: 'Find in Cell Preview', exact: true }).click()
  await page.keyboard.insertText('<name>')
  await expect(cellPreviewFindCount(page)).toHaveText(/^1 of \d+$/)
  const matches = Number((await cellPreviewFindCount(page).textContent()).split(' of ')[1])
  expect(matches).toBeGreaterThan(10)
  for (let match = 2; match <= matches; match++) {
    await page.keyboard.press('Enter')
    await expect.poll(() => cellPreviewMatchShown(page)).toBe(`${match} of ${matches}`)
  }
  for (let match = matches - 1; match >= 1; match--) {
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => cellPreviewMatchShown(page)).toBe(`${match} of ${matches}`)
  }
  await page.keyboard.press('Escape')
  // A 2 MB XML value (about 2.9 million characters formatted) fills in a chunk a frame without blocking the window. Closing
  // it draws the query's tab again in one task, whatever the value's size. That task takes 5 to 10 plain blocks, which came to
  // 75 ms on a slow runner.
  const items = shapes.L1.row(2)[1].split('<item ').length - 1
  let opened = 0
  await measured('opening a 2 MB value', async () => {
    await cell(2, 1).click()
    await expect(cellPreview(page)).toBeVisible()
    await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
    await expect(valueTab(`doc${++opened}.xml`)).toHaveAttribute('aria-selected', 'true', { timeout: 30000 })
    await expect.poll(async () => { await textbox().focus(); await page.keyboard.press('Control+End'); return lastLine() }, { timeout: 30000 }).toBe(2 + 4 * items)
    await expect(unsavedMark(activeDocument(page))).toHaveCount(0)
    await page.keyboard.press('Control+W')
    await expect(queryTabs()).toHaveCount(1)
  }, undefined, 12)
  await cellPreview(page).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  await expect(cellPreview(page)).toHaveCount(0)
  expect(await calls('query.session.close')).toBe(sessionCloses)
  // macOS overlay scroll bars take no room: they lie over the cells, and a press on one targets the scroller itself.
  // Hidden bars in a small scroller give Linux that geometry. The press a scroll-bar drag sends there (at the edge, and
  // 40 px in, where a zoomed-out window's bar still is) selects nothing and opens nothing; the same press on the plan
  // cell under it selects the cell and opens the plan.
  const overlayStyle = await page.addStyleTag({ content: `[data-result-grid] ${gridPart.scroller} { max-width: 520px; max-height: 80px; scrollbar-width: none } [data-result-grid] ${gridPart.scroller}::-webkit-scrollbar { width: 0; height: 0 }` })
  // Scroll a numeric cell into view and press it in the same task, before a scroll event or frame can update the grid.
  // The previous offset would put this point over the XML column: the press must select the numeric cell, opening no tab.
  const firstColumnWidth = await cell(0, 0).evaluate(element => element.getBoundingClientRect().width)
  await scroller().evaluate((element, width) => { element.scrollLeft = width }, firstColumnWidth)
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect(await scroller().evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  await grid().evaluate((root, { parts, selector }) => {
    root.querySelector(parts.scroller).scrollLeft = 0
    const target = root.querySelector(selector), box = target.getBoundingClientRect()
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, button: 0, detail: 1 }
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true }
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, ...pointer, buttons: 1 }))
    target.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }))
    target.dispatchEvent(new PointerEvent('pointerup', { ...init, ...pointer, buttons: 0 }))
    target.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }))
  }, { parts: gridPart, selector: gridCellSelector(0, 0) })
  await expect.poll(() => active()).toMatchObject({ row: 0, column: 0 })
  await expect(queryTabs()).toHaveCount(1)
  await cell(0, 0).click()
  await page.keyboard.press('End')
  await settled()
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  const beforeOverlayPress = await active()
  const overlayBar = await scroller().evaluate((element, gridPart) => {
    const box = element.getBoundingClientRect(), row = element.querySelector(gridPart.row + '[aria-rowindex="3"]').getBoundingClientRect()
    const x = box.left + element.clientWidth - 5, y = row.top + row.height / 2, under = document.elementFromPoint(x, y)?.closest(gridPart.cell)
    const inner = document.elementFromPoint(x - 35, y)?.closest(gridPart.cell)
    return {
      x, y, inner: inner === under, overlay: element.offsetWidth === element.clientWidth && element.offsetHeight === element.clientHeight,
      overflows: element.scrollWidth > element.clientWidth && element.scrollHeight > element.clientHeight,
      inView: y < box.top + element.clientHeight, link: !!under?.matches(gridPart.linkCell), column: under?.getAttribute('aria-colindex')
    }
  }, gridPart)
  expect(overlayBar).toMatchObject({ inner: true, overlay: true, overflows: true, inView: true, link: true, column: '5' })
  const pressAt = (on, x = overlayBar.x) => scroller().evaluate((element, { x, y, on }) => {
    const target = on === 'scroller' ? element : document.elementFromPoint(x, y)
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 }
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true }
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, ...pointer, buttons: 1 }))
    target.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }))
    target.dispatchEvent(new PointerEvent('pointerup', { ...init, ...pointer, buttons: 0 }))
    target.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }))
  }, { x, y: overlayBar.y, on })
  await pressAt('scroller')
  await pressAt('scroller', overlayBar.x - 35)
  await page.waitForTimeout(300)
  await expect(queryTabs()).toHaveCount(1)
  expect(await active()).toEqual(beforeOverlayPress)
  await pressAt('cell')
  await expect(queryTabs()).toHaveCount(2)
  await expect(queryStatus(page)).toHaveText('Execution plan')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  expect(await active()).toMatchObject({ row: 1, column: 3 })
  await overlayStyle.evaluate(node => node.remove())
  console.log('Results checks: XML, JSON and plan values open formatted in their own tabs, save as XML, and close without a session; a 2 MB value fills in without a long task; a press on an overlay scroll bar selects and opens nothing.')

  // 10. Messages stream while the script runs; errors are red and in order; the completion time and the error badge.
  await writeFile(join(control, 'hold', 'query.execute'), '')
  await run('-- varia-fake: sets=N1*10 messages=3 errors=2 hold', { running: true })
  await outputTab(/^Messages/).click()
  await expect(messages(page)).toContainText('Message 3')
  await expect(status()).toContainText(/^Executing · /)
  // The results head's executing icon turns (Icon's spin), and stops under the smoke runs' reduced motion. The run's state
  // shows there only: the status bar keeps the connection's facts.
  await expect(queryStatus(page).locator('[data-icon="loading"]')).toHaveCount(0)
  const spinner = status().locator('[data-icon="loading"]')
  await expect(spinner).toHaveClass(/\bcodicon-modifier-spin\b/)
  const turning = () => spinner.evaluate(element => getComputedStyle(element).animationName)
  expect(await turning()).toBe('none')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  expect(await turning()).toBe('codicon-spin')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await rm(join(control, 'hold', 'query.execute'))
  await expect(status()).toContainText(/^Completed with errors · /)
  // Seeing the errors clears the unread dot, while their indicator stays until a new run replaces them.
  await page.keyboard.press('Control+R')
  await expect(showOutput(page)).toHaveAccessibleName(`Output Hidden. Show Output for ${await activeDocumentName(page)}, contains errors`)
  await showOutput(page).press('Enter')
  await expect(outputTab(/^Messages/)).toBeFocused()
  const readEntries = () => messageLines(page).evaluateAll((items, error) => items
    .map(item => ({ top: Number.parseFloat(item.style.top) || 0, kind: item.matches(error) || !!item.querySelector(error) ? 'error' : 'info', text: (item.textContent ?? '').replaceAll('\u00a0', ' ') }))
    .sort((a, b) => a.top - b.top)
    .map(({ kind, text }) => [kind, text]), part.errorMessage)
  // The completion line can be drawn a frame after the status bar says the run ended.
  await expect.poll(async () => (await readEntries()).at(-1)?.[1] ?? '').toMatch(/^Completion time: \d{4}-\d\d-\d\dT/)
  const entries = await readEntries()
  expect(entries.slice(0, 7)).toEqual([
    ['info', 'Message 1'],
    ['info', 'Message 2'],
    ['info', 'Message 3'],
    ['error', 'Msg 50000, Level 16, State 1, Line 1'],
    ['error', 'Fake error 1.'],
    ['error', 'Msg 50000, Level 16, State 1, Line 2'],
    ['error', 'Fake error 2.']
  ])
  expect((await computed(errorMessages(page).first())).color).toBe(await tokenColor('errorForeground'))
  await expect(outputTab(/^Messages/).locator(part.errorCount)).toHaveText('!')
  // UI-140: With output on the right (narrow pane < 800 px), the error mark on Messages stays visible.
  await outputPosition(page).click()
  await expect(outputTab(/^Messages/).locator(part.errorCount)).toBeVisible()
  await outputPosition(page).click()
  // The badges are drawn; the tabs' names say what they mean.
  await expect(outputTab(/^Messages/)).toHaveAccessibleName('Messages, contains errors')
  await expect(outputTab(/^Results/)).toHaveAccessibleName('Results, 1 result set')
  // Results and Messages are tabs: one Tab stop, and the arrow keys, Home and End show the tab they reach.
  await outputTab(/^Results/).click()
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(outputTab(/^Messages/)).toBeFocused()
  await expect(outputTab(/^Messages/)).toHaveAttribute('aria-selected', 'true')
  expect([await outputTab(/^Results/).getAttribute('tabindex'), await outputTab(/^Messages/).getAttribute('tabindex')]).toEqual(['-1', '0'])
  const panel = outputPane(page).getByRole('tabpanel')
  await expect(panel.getByRole('log', { name: /^Messages — / })).toBeVisible()
  expect(await panel.getAttribute('aria-labelledby')).toBe(await outputTab(/^Messages/).getAttribute('id'))
  expect(await outputTab(/^Messages/).getAttribute('aria-controls')).toBe(await panel.getAttribute('id'))
  await page.keyboard.press('Home')
  await expect(outputTab(/^Results/)).toBeFocused()
  await expect(anyResultGrid(panel)).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await expect(outputTab(/^Messages/)).toBeFocused()
  // UI-138: First visit to the full Messages tab on a finished run with many messages + errors jumps to the first error,
  // and later visits keep the reader's scroll place.
  await run('-- varia-fake: sets=W1*50 messages=30 errors=2')
  await outputTab(/^Messages/).click()
  await expect(errorMessages(page).first()).toBeInViewport()
  await messages(page).click()
  await page.keyboard.press('Control+Home')
  await expect(messageLines(page).filter({ hasText: 'Message 1' }).first()).toBeInViewport()
  await outputTab(/^Results/).click()
  await outputTab(/^Messages/).click()
  await expect(messageLines(page).filter({ hasText: 'Message 1' }).first()).toBeInViewport()
  await run('-- varia-fake: sets=W1*0')
  await outputTab(/^Results/).click()
  await expect(outputPane(page).getByRole('status').filter({ hasText: /^No rows$/ })).toBeVisible()
  await outputTab(/^Messages/).click()
  await expect(messages(page)).toContainText('Commands completed successfully.')
  // Ctrl+A in Messages is the catalogue's output.selectAll (messagesFocus): it selects only the Monaco Messages model text,
  // never the window chrome, and Ctrl+C copies it cleanly; Ctrl+F opens Monaco's Find widget inside Messages.
  await messages(page).click()
  await page.keyboard.press('Control+A')
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toContain('Commands completed successfully.')
  const selectedMessages = await clipboard()
  expect(selectedMessages).not.toContain('Object Explorer')
  // Copying an empty Monaco selection can copy the current line. Require both lines after the editor remounts.
  expect(selectedMessages).toContain('Completion time:')
  const messagesBox = messages(page).getByRole('textbox')
  await expect(messagesBox).toBeVisible()
  await expect(textbox()).toHaveCount(1)
  const previousLog = await messagesBox.elementHandle()
  await outputTab(/^Results/).click()
  await expect.poll(() => previousLog.evaluate(element => element.isConnected)).toBe(false)
  await previousLog.dispose()
  await outputTab(/^Messages/).click()
  await expect(messages(page)).toContainText('Completion time:')
  await messagesBox.focus()
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(selectedMessages)
  await page.keyboard.press('Control+F')
  await expect(messages(page).locator('.find-widget.visible')).toBeVisible()
  await page.keyboard.press('Escape')
  console.log('Results checks: Messages stream, show errors in red and in order, and end with the completion time; Ctrl+A selects only their text.')

  // A result that stopped keeping rows (its budget full) while the script runs: the strip offers Stop query, reached by
  // Tab and Enter, which cancels the run as Cancel Executing Query does; it goes with the run and gives the focus back to
  // the grid. The row limit, the user's own cap, says so with no button.
  await writeFile(join(control, 'hold', 'query.execute'), '')
  await run('-- varia-fake: sets=W1*100 truncated=queryBudget hold', { running: true })
  await outputTab(/^Results/).click()
  const stopQuery = strip().getByRole('button', { name: 'Stop query', exact: true })
  await expect(strip()).toContainText('Only the first 100 of 200 rows are shown: the result memory budget')
  await expect(stopQuery).toBeVisible()
  await expect(stopQuery).toHaveAttribute('title', /^Cancel Executing Query/)
  await grid().focus()
  await page.keyboard.press('Tab')
  await expect(stopQuery).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(status()).toContainText(/^Canceled · /)
  await expect(stopQuery).toHaveCount(0)
  await expect(grid()).toBeFocused()
  await run('-- varia-fake: sets=W1*100 truncated=rowLimit hold', { running: true })
  await expect(strip()).toContainText('the limit on rows kept per execution was reached')
  await expect(strip().getByRole('button')).toHaveCount(0)
  await rm(join(control, 'hold', 'query.execute'))
  await expect(status()).toContainText(/^Completed · /)
  console.log('Results checks: a result past its budget offers Stop query while the script runs, by keyboard, and it cancels the run; the row limit offers none.')

  // 11. Lifecycle: running again frees the last run's windows, closing a tab disposes its grids, and results outlive
  // Disconnect.
  await run('-- varia-fake: sets=W1*5000')
  await cell(0, 0).click()
  await page.keyboard.press('Control+End')
  await expect.poll(async () => (await stats()).client.uiWindows).toBeGreaterThan(1)
  await run('-- varia-fake: sets=M1*1')
  await expect(cell(0, 0)).toHaveText('0')
  await expect.poll(async () => (await stats()).client.uiWindows).toBe(1)
  const baseline = await stats()
  await page.keyboard.press('Control+N')
  await expect(queryTabs()).toHaveCount(2)
  if (!(await server().inputValue())) await server().selectOption({ index: 1 })
  await run('-- varia-fake: sets=W1*100,N1*10')
  await expect(anyResultGrid(page)).toHaveCount(2)
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  await expect.poll(async () => { const now = await stats(); return [now.grids, now.client.uiWindows] }).toEqual([baseline.grids, baseline.client.uiWindows])
  await run('-- varia-fake: sets=W1*3')
  const resultsConnection = await server().inputValue()
  const resultsServerLabel = await server().locator('option:checked').textContent()
  await server().selectOption('')
  await expect(server()).toHaveValue(/^remembered:.+$/)
  const rememberedResultsTarget = await server().inputValue()
  await expect(server().locator('option:checked')).toHaveText(`${resultsServerLabel} Disconnected`)
  await expect(server().locator('option:checked')).toBeDisabled()
  await expect(cell(2, 1)).toHaveText(w1(2)[1])
  await cell(0, 0).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv([0, 1, 2].map(w1)))
  await expect(server()).toHaveValue(rememberedResultsTarget)
  console.log('Results checks: results are freed on re-run and tab close, and stay readable and copyable after Disconnect.')

  // 12. Memory: both backend budgets, with a preview on hover and a pinned breakdown on click.
  await server().selectOption(resultsConnection)
  await expect(server()).toHaveValue(resultsConnection)
  await run('-- varia-fake: sets=W1*10 memory=0.92')
  const memory = memoryIndicator(page)
  const memoryDetails = memoryBreakdown(page)
  const resultsMemory = memoryUsage(page, 'results')
  // Preview dismissal follows pointer/focus events immediately. Read its admission and both boxes in one renderer
  // task: a visible assertion followed by separate boundingBox calls can read a panel that has already disappeared.
  const previewGeometry = () => memory.evaluate(trigger => {
    const details = trigger.ownerDocument.getElementById(trigger.getAttribute('aria-controls') ?? '')
    // Nerd metrics is the panel's first button; only a preview keeps it out of the tab order.
    const state = { hovered: trigger.matches(':hover'), expanded: trigger.getAttribute('aria-expanded') === 'true',
      preview: details?.querySelector('button')?.tabIndex === -1,
      visible: !!details && !details.hidden && details.checkVisibility({ visibilityProperty: true }) && details.getClientRects().length > 0 }
    if (!state.hovered || !state.expanded || !state.preview || !state.visible || !trigger.checkVisibility({ visibilityProperty: true })) return { admitted: false, ...state }
    return { admitted: true, triggerBox: trigger.getBoundingClientRect().toJSON(), detailsBox: details.getBoundingClientRect().toJSON() }
  })
  await expect(memory).toHaveAttribute('data-level', 'warning')
  await expect(memory).toHaveAccessibleName(/Results 91%|Results 92%/)
  await expect(memory.locator('.codicon-warning')).toHaveCount(1)
  await expect(memoryDetails).toBeHidden()
  await memory.hover()
  let geometry
  await expect.poll(async () => { geometry = await previewGeometry(); return geometry.admitted || geometry }).toBe(true)
  expect(geometry.detailsBox.y + geometry.detailsBox.height).toBeCloseTo(geometry.triggerBox.y, 0)
  expect(geometry.detailsBox.x).toBeGreaterThanOrEqual(0)
  await expect(memoryDetails).toBeVisible()
  await expect(memoryDetails).toContainText('New results may be truncated.')
  // A preview keeps Nerd metrics' heading out of the tab order: the next Tab from the window's last control wraps to the
  // menubar, as before (menus-smoke).
  await expect(memoryDetails.getByRole('button', { name: 'Nerd metrics', exact: true })).toHaveAttribute('tabindex', '-1')
  await expect(memoryUsage(page, 'index')).toHaveText(/^[1-9]\d* MB \/ 512 MB$/)
  // The saved index, as main configured it under the key store's key: what is on disk against the default limit.
  await expect(memorySaved(page)).toHaveText(/^Saved on disk[1-9]\d* units? · [1-9]\d* MB \/ 2,048 MBEncrypted$/)
  await expect(resultsMemory).toHaveText('236 MB / 256 MB')
  await memoryDetails.hover()
  await expect(memoryDetails).toBeVisible()
  await page.mouse.move(5, 80)
  await expect(memoryDetails).toBeHidden()
  expect(await previewGeometry()).toMatchObject({ admitted: false, hovered: false, expanded: false, visible: false })
  await memory.click()
  expect(await previewGeometry()).toMatchObject({ admitted: false, expanded: true, preview: false, visible: true })
  await page.mouse.move(5, 80)
  await expect(memoryDetails).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(memoryDetails).toBeHidden()
  await memory.press('Enter')
  await expect(memoryDetails).toBeVisible()
  // Nerd metrics start collapsed; the heading opens them (a saved setting) with what the store holds, nothing compressed,
  // and the largest results named by their tab and Results caption.
  const nerd = memoryDetails.getByRole('button', { name: 'Nerd metrics', exact: true })
  await expect(nerd).toHaveAttribute('aria-expanded', 'false')
  // Pinned by Enter, the panel's heading is the next stop after the Memory control.
  await page.keyboard.press('Tab')
  await expect(nerd).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(nerd).toHaveAttribute('aria-expanded', 'true')
  await expect(memoryDetails.getByRole('img', { name: 'In memory now: 236 MB. Raw pages 236 MB', exact: true })).toBeVisible()
  const biggest = memoryDetails.getByRole('list', { name: 'Biggest results', exact: true }).getByRole('listitem')
  await expect(biggest).toHaveCount(1)
  await expect(biggest.first()).toContainText(/ · Result \d+.*Raw$/)
  await expect(memoryDetails).toContainText('Compression off')
  // Below the results' part, the Search Indexer's: the connected server's definitions, packed, and what that saved.
  const indexMetrics = memoryDetails.getByRole('region', { name: 'Search Indexer metrics', exact: true })
  await expect(indexMetrics.getByRole('img', { name: /^Budget used: [1-9]\d* MB\. Records [1-9]\d* MB, Names [1-9]\d* MB, Definitions [1-9]\d* MB$/ })).toBeVisible()
  await expect(indexMetrics).toContainText(/Packed40%.*Ratio7\.00×zstd frames.*Saved[1-9][\d,]*MB/)
  // No tile note, label or counter is cut short at the panel's width.
  expect(await indexMetrics.evaluate(region => [...region.querySelectorAll('*')].filter(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis').map(node => node.textContent))).toEqual([])
  await expect(indexMetrics).toContainText('SQLite (outside limit)')
  await indexMetrics.scrollIntoViewIfNeeded()
  for (const mode of ['light', 'dark']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await memoryDetails.screenshot({ path: resolve('artifacts', mode === 'dark' ? 'memory-nerd-metrics.png' : 'memory-nerd-metrics-light.png') })
  }
  await page.keyboard.press('Space')
  await expect(nerd).toHaveAttribute('aria-expanded', 'false')
  await backendReady(page, 'fake').click()
  await expect(memoryDetails).toBeHidden()
  await run('-- varia-fake: sets=W1*10 memory=0.96')
  await expect(memory).toHaveAttribute('data-level', 'critical')
  // Script As's segment, then the query's facts, give way to a long text; the editor's segments (Ln/Col, INS, EOL,
  // encoding) only after all of them; the backend status, the indicator and the bell keep their size. Every segment keeps one line (step 17 fits a long server name
  // into a small window).
  expect(await statusBar(page).locator(`:scope > :not(${part.statusSegment})`).evaluateAll(parts => parts.map(part => getComputedStyle(part).flexShrink + ' ' + getComputedStyle(part).whiteSpace)))
    .toEqual(['0 nowrap', '100000 nowrap', '1 nowrap', '0 nowrap', '0 nowrap'])
  // Closing the results releases them; the backend reports the fall before it answers, and the Results ring empties. Run
  // while a grid has focus, it moves focus to the Results tab, which stays, rather than dropping it with the grid.
  await cell(0, 0).click()
  await expect(grid()).toBeFocused()
  await page.keyboard.press('F1')
  await page.keyboard.type('close results')
  await expect(quickInputActive(page)).toContainText('Query: Close Results')
  await page.keyboard.press('Enter')
  await expect(resultsMemory).toHaveText('0 MB / 256 MB')
  await expect(memory).not.toHaveAttribute('data-level', /warning|critical/)
  await expect(anyResultGrid(page)).toHaveCount(0)
  await expect(outputTab(/^Results/)).toBeFocused()
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true)
  // A small run after the store emptied shows up again and closing it empties the ring.
  const closeResults = async () => {
    await resultsToolbar(page).getByRole('button', { name: 'Close Results', exact: true }).click()
    await expect(outputTab(/^Results/)).toBeFocused()
  }
  await run('-- varia-fake: sets=W1*10 memory=0.1')
  await expect(resultsMemory).toHaveText('26 MB / 256 MB')
  await closeResults()
  await expect(resultsMemory).toHaveText('0 MB / 256 MB')
  // Two tabs' results add up, and closing one tab's leaves the other's.
  await run('-- varia-fake: sets=W1*10 memory=0.1')
  await expect(resultsMemory).toHaveText('26 MB / 256 MB')
  await page.keyboard.press('Control+N')
  await expect(queryTabs()).toHaveCount(2)
  if (!(await server().inputValue())) await server().selectOption({ index: 1 })
  await run('-- varia-fake: sets=W1*10 memory=0.1')
  await expect(resultsMemory).toHaveText('51 MB / 256 MB')
  await closeResults()
  await expect(resultsMemory).toHaveText('26 MB / 256 MB')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  await expect(resultsMemory).toHaveText('26 MB / 256 MB')
  await closeResults()
  await expect(resultsMemory).toHaveText('0 MB / 256 MB')
  await run('-- varia-fake: sets=W1*10 memory=0')
  await expect(resultsMemory).toHaveText('0 MB / 256 MB')
  // Closing a tab of hundreds of sets frees every one of them: one request closes them all, where one request each ran
  // into main's limit of 64 outstanding and left most of them held.
  await page.keyboard.press('Control+N')
  await expect(queryTabs()).toHaveCount(2)
  if (!(await server().inputValue())) await server().selectOption({ index: 1 })
  await run('-- varia-fake: sets=M1*300 memory=0.5')
  await expect(resultsMemory).toHaveText('128 MB / 256 MB')
  await page.keyboard.press('Control+W')
  await expect(queryTabs()).toHaveCount(1)
  await expect(resultsMemory).toHaveText('0 MB / 256 MB')
  console.log('Results checks: both memory rings, hover and click details, Nerd metrics, the 90 % and 95 % Results thresholds, and memory released on close.')

  // 13. Menu: Shift+F10 on the grid lists its commands; a right-click on an unselected cell selects it first.
  await cell(1, 1).click()
  await page.keyboard.press('Shift+F10')
  const outputMenu = page.getByRole('menu', { name: 'Query output', exact: true })
  await expect(outputMenu).toBeVisible()
  expect(await menuItemNames(outputMenu)).toEqual(['Copy', 'Copy with Headers', 'Copy Special', 'Copy Column Name', 'Preview Cell', 'Select All', 'Sort Ascending', 'Sort Descending', 'Then Sort', 'Clear Sort', 'Filter', 'Highlight', 'Compare with Previous Result', 'Compare Results…', 'Pin as Baseline…', 'Pivot', 'Transpose', 'Fit Column', 'Columns', 'View', 'Save Results As…', 'Export All Results to Excel…', 'Close Just This Result', 'Close Results'])
  await page.keyboard.press('Escape')
  await expect(outputMenu).toHaveCount(0)
  // Shift+F10 right after a click opens at the cell just clicked, though the grid paints it as active only on its next
  // frame: below it (or above, when there is no room), from its left edge (or to its right edge, near the window's).
  for (const [row, column] of [[2, 1], [5, 3], [3, 2], [6, 1], [1, 3], [4, 2]]) {
    await cell(row, column).click()
    await page.keyboard.press('Shift+F10')
    await expect(outputMenu).toBeVisible()
    const menuBox = await outputMenu.boundingBox(), cellBox = await cell(row, column).boundingBox()
    expect(Math.min(Math.abs(menuBox.x - cellBox.x - 8), Math.abs(menuBox.x + menuBox.width - cellBox.x - cellBox.width)), `the menu's side for cell ${row}, ${column}`).toBeLessThanOrEqual(2)
    expect(Math.min(Math.abs(menuBox.y - cellBox.y - cellBox.height), Math.abs(menuBox.y + menuBox.height - cellBox.y)), `the menu's edge for cell ${row}, ${column}`).toBeLessThanOrEqual(2)
    await page.keyboard.press('Escape')
    await expect(outputMenu).toHaveCount(0)
  }
  await cell(3, 2).click({ button: 'right' })
  await expect(outputMenu).toBeVisible()
  await expect(cell(3, 2)).toHaveAttribute('aria-selected', 'true')
  await expect(cell(4, 2)).toHaveAttribute('aria-selected', 'false')
  await page.keyboard.press('Escape')
  await expect(outputMenu).toHaveCount(0)

  await cell(3, 2).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Close Results', exact: true }).click()
  await expect(anyResultGrid(page)).toHaveCount(0)
  await expect(outputTab(/^Results/)).toBeFocused()
  await outputTab(/^Messages/).click()
  await expect(messageLines(page).first()).toBeVisible()

  // Closing results from Messages returns to the Results tab.
  await run('-- varia-fake: sets=N1*3 messages=1')
  await outputTab(/^Messages/).click()
  await messages(page).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Close Results', exact: true }).click()
  await expect(anyResultGrid(page)).toHaveCount(0)
  await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
  await expect(outputTab(/^Results/)).toBeFocused()
  await outputTab(/^Messages/).click()
  await expect(messageLines(page).first()).toBeVisible()

  // 13b. Column profile and row size: the results toolbar's Profile opens a card per column, computed by the backend over
  // the set (results.profile), and closes from the panel; Row size draws a bar behind each row number with its bytes in
  // the tooltip, and hides it when turned off.
  await run('-- varia-fake: sets=W1*100')
  await settled()
  const show = name => resultsToolbar(page).getByRole('group', { name: 'Show', exact: true }).getByRole('button', { name, exact: true })
  // The toolbar fits the output pane at the window's size (the runners' 1024 px included): nothing in it is clipped.
  expect(await resultsToolbar(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  // A window that narrow folds Show into ⋯, so the checks of its buttons, to the end of Pivot, have a wider one.
  await resize(Math.max(1280, fullSize[0]), Math.max(800, fullSize[1]))
  await expect(show('Column Profile')).toHaveAttribute('aria-pressed', 'false')
  // The panel takes its width from the grid, which keeps the cell it had in view.
  await gridCell(anyResultGrid(page), 0, 0).click()
  for (let column = 1; column < liveColumns.length; column++) await page.keyboard.press('ArrowRight')
  const lastCell = gridCell(anyResultGrid(page), 0, liveColumns.length - 1)
  await expect(lastCell).toHaveAttribute('aria-selected', 'true')
  await show('Column Profile').click()
  await expect(columnProfile(page)).toBeVisible()
  await expect(show('Column Profile')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => {
    const [panel, box] = [await columnProfile(page).boundingBox(), await lastCell.boundingBox()]
    return !!box && box.x + box.width <= panel.x + 1
  }).toBe(true)
  await anyResultGrid(page).press('Control+Home')
  await expect(columnProfile(page)).toContainText('100 rows')
  await expect.poll(() => profileFigures(profileCard(page, 'id'))).toMatchObject({ NULLs: '0', Distinct: '100 · unique', Min: '0', Max: '99' })
  await expect.poll(() => profileFigures(profileCard(page, 'score'))).toMatchObject({ NULLs: '20 (20%)' })
  expect(await profileFigures(profileCard(page, 'name'))).toHaveProperty('Length')
  // The panel follows the grid's selection: a cell marks its column's card, Selected Columns Only lists just that card
  // (Show all lists every one again), and a click on a card selects its column in the grid.
  await gridCell(anyResultGrid(page), 0, 1).click()
  await expect(profileCard(page, 'name')).toHaveAttribute('aria-current', 'true')
  const selectedOnly = columnProfile(page).getByRole('button', { name: 'Selected Columns Only', exact: true })
  await selectedOnly.click()
  await expect(selectedOnly).toHaveAttribute('aria-pressed', 'true')
  await expect(columnProfile(page).getByRole('region')).toHaveCount(1)
  await columnProfile(page).getByRole('button', { name: 'Show All', exact: true }).click()
  await expect(selectedOnly).toHaveAttribute('aria-pressed', 'false')
  await expect(columnProfile(page).getByRole('region')).toHaveCount(liveColumns.length)
  await profileCard(page, 'id').click()
  await expect(profileCard(page, 'id')).toHaveAttribute('aria-current', 'true')
  await expect(profileCard(page, 'name')).not.toHaveAttribute('aria-current', 'true')
  // Running again with the panel open replaces the run's grids rather than leaving the last run's beside them.
  await run('-- varia-fake: sets=W1*100')
  await settled()
  await run('-- varia-fake: sets=W1*100')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(columnProfile(page)).toHaveCount(1)
  await expect(columnProfile(page)).toContainText('100 rows')
  // Its side and width (queryResults.grid.columnProfilePosition, columnProfileWidth): the palette docks it on the left of the
  // grid, its sash widens it from the keyboard, its right-click menu moves it back to the right, and its head's Move button
  // goes both ways. A move keeps the panel's element (its cards are not profiled again) and the grid's focus and scroll, and
  // puts the sash first in Tab order docked right, last docked left. A wide window gives the panel room to grow past its
  // 300 px default whatever the runner's display.
  await resize(1280, 800)
  const sideOf = async () => {
    const [panel, grid] = await Promise.all([columnProfile(page).boundingBox(), anyResultGrid(page).boundingBox()])
    return panel.x < grid.x ? 'left' : 'right'
  }
  const sashAt = () => columnProfile(page).evaluate(element => element.firstElementChild?.getAttribute('role') === 'separator' ? 'first' : element.lastElementChild?.getAttribute('role') === 'separator' ? 'last' : 'elsewhere')
  const panelKept = () => columnProfile(page).evaluate(element => element.dataset.smokeProbe === 'kept')
  expect(await sideOf()).toBe('right')
  expect(await sashAt()).toBe('first')
  await columnProfile(page).evaluate(element => { element.dataset.smokeProbe = 'kept' })
  await cell(0, 1).click()
  await expect(grid()).toBeFocused()
  await scroller().evaluate(element => { element.scrollTop = Math.round(element.scrollHeight / 3) })
  const scrolledTo = await scroller().evaluate(element => element.scrollTop)
  expect(scrolledTo).toBeGreaterThan(0)
  await page.keyboard.press('F1')
  await page.keyboard.type('column profile dock on left')
  await expect(quickInputActive(page)).toContainText('Column Profile: Dock on Left')
  await page.keyboard.press('Enter')
  await expect.poll(sideOf).toBe('left')
  expect(await panelKept()).toBe(true)
  expect(await sashAt()).toBe('last')
  await expect(grid()).toBeFocused()
  expect(await scroller().evaluate(element => element.scrollTop)).toBe(scrolledTo)
  await expect(columnProfile(page)).toContainText('100 rows')
  const sash = columnProfile(page).getByRole('separator', { name: 'Resize column profile', exact: true })
  await expect(sash).toHaveAttribute('aria-valuenow', '300')
  const narrower = (await columnProfile(page).boundingBox()).width
  await sash.focus()
  await page.keyboard.press('ArrowRight')
  await expect(sash).toHaveAttribute('aria-valuenow', '316')
  await expect.poll(async () => (await columnProfile(page).boundingBox()).width).toBeGreaterThan(narrower)
  await columnProfile(page).getByText('Column profile', { exact: true }).click({ button: 'right' })
  const profileMenu = page.getByRole('menu', { name: 'Column profile', exact: true })
  await expect(profileMenu).toBeVisible()
  expect(await menuItemNames(profileMenu)).toEqual(['Move to Right', 'Selected Columns Only', 'Close Column Profile'])
  await profileMenu.getByRole('menuitem', { name: 'Move to Right' }).click()
  await expect.poll(sideOf).toBe('right')
  expect(await panelKept()).toBe(true)
  expect(await sashAt()).toBe('first')
  // The head's button: its name says where it goes, and it keeps the focus as the panel moves.
  await columnProfile(page).getByRole('button', { name: 'Move to Left', exact: true }).click()
  await expect.poll(sideOf).toBe('left')
  await expect(columnProfile(page).getByRole('button', { name: 'Move to Right', exact: true })).toBeFocused()
  await columnProfile(page).getByRole('button', { name: 'Move to Right', exact: true }).click()
  await expect.poll(sideOf).toBe('right')
  await expect(columnProfile(page).getByRole('button', { name: 'Move to Left', exact: true })).toBeFocused()
  expect(await panelKept()).toBe(true)
  // The width is one for both sides, and the panel kept its cards through the move.
  await expect(sash).toHaveAttribute('aria-valuenow', '316')
  await expect(columnProfile(page)).toContainText('100 rows')
  // The query keeps the width when the panel closes. Double-clicking the sash restores the Options default.
  await columnProfile(page).getByRole('button', { name: 'Close Column Profile', exact: true }).click()
  await expect(columnProfile(page)).toHaveCount(0)
  await show('Column Profile').click()
  await expect(sash).toHaveAttribute('aria-valuenow', '316')
  await sash.dblclick()
  await expect(sash).toHaveAttribute('aria-valuenow', '300')
  await expect(columnProfile(page)).toContainText('100 rows')
  // Back to the grid's first rows for the row-size checks below.
  await scroller().evaluate(element => { element.scrollTop = 0 })
  await resize(Math.max(1280, fullSize[0]), Math.max(800, fullSize[1]))
  await columnProfile(page).getByRole('button', { name: 'Close Column Profile', exact: true }).click()
  await expect(columnProfile(page)).toHaveCount(0)
  await expect(show('Column Profile')).toHaveAttribute('aria-pressed', 'false')
  // The Close button that had the focus went with the panel: the grid takes it.
  await expect(grid()).toBeFocused()
  await expect(show('Row Size')).toHaveAttribute('aria-pressed', 'true')
  await expect(rowNumber(0)).toHaveAttribute('title', /^Row 1: [\d,]+ bytes/)
  expect(Number(await rowNumber(0).evaluate(element => element.style.getPropertyValue('--rg-rs')))).toBeGreaterThan(0)
  await show('Row Size').click()
  await expect(show('Row Size')).toHaveAttribute('aria-pressed', 'false')
  await expect(rowNumber(0)).not.toHaveAttribute('title', /bytes/)
  await show('Row Size').click()
  await expect(rowNumber(0)).toHaveAttribute('title', /^Row 1: /)
  console.log('Results checks: the column profile panel shows the figures the backend computes for each column, docks left or right with one resizable width, and the row-size bar shows and hides with its bytes.')

  // 13b1b. Cell Preview: double-clicking a data cell opens Cell Preview beside the grid; it docks left or right,
  // resizes via its inner sash, and when sharing a side with Column Profile, Column Profile stays closest to the grid.
  await cell(0, 1).dblclick()
  await expect(cellPreview(page)).toBeVisible()
  await expect(show('Cell Preview Panel')).toHaveAttribute('aria-pressed', 'true')
  await expect(cellPreview(page)).toContainText('Row 1')
  // Find leaves the value it searches in view, with its count.
  await cellPreview(page).getByRole('button', { name: 'Find in Cell Preview', exact: true }).click()
  await page.keyboard.insertText('Customer')
  await expect(cellPreviewFindCount(page)).toBeVisible()
  await expect(cellPreviewFindCount(page)).toHaveText('1 of 1')
  await expect.poll(() => cellPreviewFindClear(page)).toBe(true)
  await page.keyboard.press('Escape')
  // Also when it opens again.
  await cellPreview(page).getByRole('button', { name: 'Find in Cell Preview', exact: true }).click()
  await expect(cellPreviewFindCount(page)).toBeVisible()
  await expect.poll(() => cellPreviewFindClear(page)).toBe(true)
  await page.keyboard.press('Escape')
  // Both on right: grid < column profile < cell preview.
  await show('Column Profile').click()
  await expect(columnProfile(page)).toBeVisible()
  const rightOrder = async () => {
    const [gBox, pBox, cBox] = await Promise.all([grid().boundingBox(), columnProfile(page).boundingBox(), cellPreview(page).boundingBox()])
    return gBox.x < pBox.x && pBox.x < cBox.x
  }
  await expect.poll(rightOrder).toBe(true)
  // Both on left: cell preview < column profile < grid (Column Profile stays closest to the grid).
  await columnProfile(page).getByRole('button', { name: 'Move to Left', exact: true }).click()
  await cellPreview(page).getByRole('button', { name: 'Move to Left', exact: true }).click()
  const leftOrder = async () => {
    const [gBox, pBox, cBox] = await Promise.all([grid().boundingBox(), columnProfile(page).boundingBox(), cellPreview(page).boundingBox()])
    return cBox.x < pBox.x && pBox.x < gBox.x
  }
  await expect.poll(leftOrder).toBe(true)
  // Restore defaults and close both drawers cleanly before Pivot checks.
  await columnProfile(page).getByRole('button', { name: 'Move to Right', exact: true }).click()
  await cellPreview(page).getByRole('button', { name: 'Move to Right', exact: true }).click()
  await expect.poll(rightOrder).toBe(true)
  await columnProfile(page).getByRole('button', { name: 'Close Column Profile', exact: true }).click()
  await cellPreview(page).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  await expect(columnProfile(page)).toHaveCount(0)
  await expect(cellPreview(page)).toHaveCount(0)
  console.log('Results checks: Cell Preview opens on double-click, docks left or right, and keeps Column Profile closest to the grid on either side.')

  // 13b2. Pivot: the results toolbar's Pivot opens the builder on the grid's group; a row group (active: 1 for every third
  // id) with a Count of rows and a Max of id, built in the backend (results.pivot), shows as the group's Pivot, under its
  // Table. The builder names its source and has nothing to pick; from the Pivot's own grid it edits that Pivot, and
  // building again replaces it, so no pivot is made of a pivot and a group never has two.
  await expect(show('Pivot Results')).toHaveAttribute('aria-pressed', 'false')
  await show('Pivot Results').click()
  const pivoting = pivotPanel(page)
  await expect(pivoting).toBeVisible()
  await expect(show('Pivot Results')).toHaveAttribute('aria-pressed', 'true')
  await expect(pivotSource(page)).toHaveText('Result 1')
  // The rows its source holds, not the none it had when it opened.
  await expect(pivotFacts(page)).toHaveText('100 rows')
  await expect(pivoting.getByRole('combobox', { name: 'Pivot source', exact: true })).toHaveCount(0)
  await pivoting.getByRole('combobox', { name: 'Add Row Group', exact: true }).selectOption({ label: 'active' })
  await expect(pivoting.getByRole('button', { name: 'Remove Row Group active', exact: true })).toBeVisible()
  await pivoting.getByRole('button', { name: 'Add Value', exact: true }).click()
  await pivoting.getByRole('combobox', { name: 'Value 2 aggregate', exact: true }).selectOption({ label: 'Max' })
  await expect(pivoting.getByRole('combobox', { name: 'Value 2 column', exact: true })).toHaveValue('0')
  // Sum and Average take only numbers: the text name column is not offered for them.
  await pivoting.getByRole('combobox', { name: 'Value 1 aggregate', exact: true }).selectOption({ label: 'Sum' })
  await expect(pivoting.getByRole('combobox', { name: 'Value 1 column', exact: true }).getByRole('option', { name: 'name', exact: true })).toBeDisabled()
  await pivoting.getByRole('combobox', { name: 'Value 1 aggregate', exact: true }).selectOption({ label: 'Count' })
  await pivoting.getByRole('combobox', { name: 'Value 1 column', exact: true }).selectOption({ label: '(Rows)' })
  await pivoting.getByRole('button', { name: 'Build Pivot', exact: true }).click()
  const pivoted = resultGrid(page, 'Result 1', 'pivot')
  await expect(cell(1, 2, pivoted)).toHaveText('99')
  for (const name of ['active', 'Count of rows', 'Max of id']) await expect(pivoted.getByRole('columnheader', { name: new RegExp(`^${name}`) })).toHaveCount(1)
  expect(await Promise.all([0, 1].map(row => Promise.all([0, 1, 2].map(column => cell(row, column, pivoted).textContent()))))).toEqual([['0', '66', '98'], ['1', '34', '99']])
  await expect(strip('Pivot of Result 1')).toContainText('Pivot of Result 1: 100 rows in 2 row groups.')
  await expect(page.getByRole('button', { name: 'Pivot of Result 1', exact: true })).toBeVisible()
  await expect(resultGrid(page, 'Result 1', 'table')).toHaveCount(1)
  await page.screenshot({ path: resolve('artifacts', 'results-pivot.png') })
  // The Pivot's own menu opens the builder on its group: the source is still Result 1, and it says what building does.
  await cell(0, 0, pivoted).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Pivot', exact: true }).click()
  await page.getByRole('menu', { name: 'Pivot', exact: true }).getByRole('menuitem', { name: 'Pivot Results…', exact: true }).click()
  await expect(pivotSource(page)).toHaveText('Result 1')
  await expect(pivoting).toContainText('Building again replaces Pivot of Result 1 once the new one is built.')
  // A second build, without Max of id, replaces the group's Pivot in place: still one Pivot, in the same slot (its entry
  // key), now of two columns.
  const pivotEntry = await resultEntryKey(pivoted)
  await pivoting.getByRole('button', { name: 'Remove Value 2', exact: true }).click()
  await pivoting.getByRole('button', { name: 'Build Pivot', exact: true }).click()
  await expect(pivoted.getByRole('columnheader', { name: /^Count of rows/ })).toHaveCount(1)
  await expect(pivoted.getByRole('columnheader', { name: /^Max of id/ })).toHaveCount(0)
  await expect(anyResultGrid(page)).toHaveCount(2)
  await expect(pivoted).toHaveCount(1)
  expect(await resultEntryKey(pivoted)).toBe(pivotEntry)
  // A Pivot follows its Table's filters: filtering the Table (Keep Selected Rows on its first ten) rebuilds its Pivot by
  // itself, a small and quick build that is shown, from its own recipe over the filtered Table, in the same slot, with no
  // mark in between that stays.
  const updatePivot = page.getByRole('button', { name: 'Update Pivot of Result 1', exact: true })
  const pivotToggle = page.getByRole('button', { name: 'Pivot of Result 1', exact: true })
  await expect(updatePivot).toHaveCount(0)
  const pivotTable = resultGrid(page, 'Result 1', 'table')
  await pivotTable.locator(gridPart.scroller).evaluate(element => { element.scrollLeft = 0 })
  await cell(0, 0, pivotTable).click()
  await cell(9, 0, pivotTable).click({ modifiers: ['Shift'] })
  await cell(9, 0, pivotTable).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Filter', exact: true }).click()
  await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name: 'Keep Selected Rows', exact: true }).click()
  await expect(strip('Pivot of Result 1')).toContainText('Pivot of Result 1 (as sorted and filtered): 10 rows in 2 row groups.')
  await expect(strip('Pivot of Result 1')).not.toContainText('Out of date')
  await expect(updatePivot).toHaveCount(0)
  expect(await resultEntryKey(pivoted)).toBe(pivotEntry)
  // Collapsed, the Pivot is hidden: removing the filter marks it out of date on its caption, and it waits. Update there
  // builds it again from the Table as it is now.
  await pivotToggle.click()
  await expect(pivotToggle).toHaveAttribute('aria-expanded', 'false')
  const pivotFilters = outputPane(page).getByRole('group', { name: 'Filters of Result 1', exact: true })
  await pivotFilters.getByRole('button', { name: 'Remove Filter 10 selected rows', exact: true }).click()
  await expect(updatePivot).toBeEnabled()
  await updatePivot.click()
  await expect(updatePivot).toHaveCount(0)
  await pivotToggle.click()
  await expect(strip('Pivot of Result 1')).toContainText('Pivot of Result 1: 100 rows in 2 row groups.')
  expect(await resultEntryKey(pivoted)).toBe(pivotEntry)
  // A filter made again of the same values is no change: W1's active is 1 for ids 0 and 3. With the Pivot collapsed
  // (so nothing rebuilds by itself), filtering by id 0's value marks it and Update Pivot on the Table's grid menu builds
  // it; removing the filter marks it again, and filtering by id 3's leaves it up to date, as the backend resolves a value
  // to its lowest row whichever cell named it.
  // The grid draws only the columns in view, and a narrow window may leave active out: scroll to the last columns first.
  const activeCell = async row => {
    await pivotTable.locator(gridPart.scroller).evaluate(element => { element.scrollLeft = element.scrollWidth })
    const found = cell(row, 6, pivotTable)
    await expect(found).toBeVisible()
    return found
  }
  const filterActive = async (row, name) => {
    const target = await activeCell(row)
    await target.click()
    await target.click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: 'Filter', exact: true }).click()
    await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name, exact: true }).click()
  }
  await pivotToggle.click()
  await expect(pivotToggle).toHaveAttribute('aria-expanded', 'false')
  await filterActive(0, 'Filter for Selected Values')
  await expect(updatePivot).toBeEnabled()
  await (await activeCell(0)).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Pivot', exact: true }).click()
  await page.getByRole('menu', { name: 'Pivot', exact: true }).getByRole('menuitem', { name: 'Update Pivot', exact: true }).click()
  await expect(updatePivot).toHaveCount(0)
  await pivotFilters.getByRole('button', { name: "Remove Filter active = '1'", exact: true }).click()
  await expect(updatePivot).toBeVisible()
  await filterActive(3, 'Filter for Selected Values')
  await expect(pivotFilters).toContainText("active = '1'")
  await expect(updatePivot).toHaveCount(0)
  // Likewise the header funnel: values ticked again in a new value list are no change. Its list of active, built and
  // updated, then other values ticked (out of date) and the first ones ticked again leaves the Pivot up to date.
  const tickActive = async (check, uncheck) => {
    await (await activeCell(0)).click()
    await page.keyboard.press('Alt+ArrowDown')
    const list = page.getByRole('dialog', { name: 'Filter active', exact: true })
    await list.getByRole('option', { name: check, exact: true }).check()
    await list.getByRole('option', { name: uncheck, exact: true }).uncheck()
    await list.getByRole('button', { name: 'OK', exact: true }).click()
    await expect(list).toHaveCount(0)
  }
  await tickActive('0 (66)', '1 (34)')
  await expect(pivotFilters).toContainText("active = '0'")
  await expect(updatePivot).toBeEnabled()
  await updatePivot.click()
  await expect(updatePivot).toHaveCount(0)
  await tickActive('1 (34)', '0 (66)')
  await expect(pivotFilters).toContainText("active = '1'")
  await expect(updatePivot).toBeVisible()
  await tickActive('0 (66)', '1 (34)')
  await expect(pivotFilters).toContainText("active = '0'")
  await expect(updatePivot).toHaveCount(0)
  // The Pivot filtered by two of its own columns, for its caption's width below.
  const ownFilters = outputPane(page).getByRole('group', { name: 'Filters of Pivot of Result 1', exact: true })
  await pivotToggle.click()
  for (const [column, count] of [[0, 1], [1, 2]]) {
    await cell(0, column, pivoted).click()
    await cell(0, column, pivoted).click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: 'Filter', exact: true }).click()
    await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name: 'Filter for Selected Values', exact: true }).click()
    await expect(ownFilters.getByRole('button', { name: /^Remove Filter / })).toHaveCount(count)
  }
  await pivotToggle.click()
  await expect(pivotToggle).toHaveAttribute('aria-expanded', 'false')
  // The filter removed while it is collapsed: marked, and expanding it shows it, so it rebuilds by itself.
  await pivotFilters.getByRole('button', { name: "Remove Filter active = '0'", exact: true }).click()
  await expect(updatePivot).toBeVisible()
  // In a narrow pane its filters are cut off, never Update, Save and Close after them.
  expect(await captionButtonsCut(pivotToggle, 460)).toEqual([])
  await ownFilters.getByRole('button', { name: 'Clear Filters', exact: true }).click()
  await expect(ownFilters).toHaveCount(0)
  await pivotToggle.click()
  await expect(strip('Pivot of Result 1')).toContainText('Pivot of Result 1: 100 rows in 2 row groups.')
  await expect(strip('Pivot of Result 1')).not.toContainText('Out of date')
  await expect(updatePivot).toHaveCount(0)
  expect(await resultEntryKey(pivoted)).toBe(pivotEntry)
  console.log('Results checks: filtering a Table rebuilds its shown Pivot by itself in its slot; collapsed, the Pivot is marked out of date, Update (caption or grid menu) builds it again, and expanding it rebuilds it; filtering again by the same values, from other cells or the header funnel, does not mark it.')
  // The Table's close button says the Pivot goes with it; the Pivot's closes the Pivot alone.
  await expect(resultClose(page, 'Result 1')).toHaveAttribute('title', 'Close Result 1 and its Pivot')
  await resultClose(page, 'Pivot of Result 1').click()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(pivoted).toHaveCount(0)
  await expect(resultClose(page, 'Result 1')).toHaveAttribute('title', 'Close Result 1')
  await pivoting.getByRole('button', { name: 'Close Pivot', exact: true }).click()
  await expect(pivotPanel(page)).toHaveCount(0)
  await expect(show('Pivot Results')).toHaveAttribute('aria-pressed', 'false')
  // A pivot past its bounds is refused, not shown in part: 300 ids as column groups say so in the panel, which keeps the
  // draft, and add no result. Running again releases the pivot with the run's other results.
  await run('-- varia-fake: sets=W1*300')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await show('Pivot Results').click()
  await expect(pivoting.getByRole('button', { name: 'Remove Row Group active', exact: true })).toBeVisible()
  await pivoting.getByRole('combobox', { name: 'Column Group', exact: true }).selectOption({ label: 'id' })
  await pivoting.getByRole('button', { name: 'Build Pivot', exact: true }).click()
  // The builder has two live regions (its error, and its waiting notes): the refusal is in one of them.
  await expect(pivoting.getByRole('status').filter({ hasText: 'The column group has 300 distinct values, and a pivot can have at most 256 column groups.' })).toBeVisible()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await pivoting.getByRole('button', { name: 'Close Pivot', exact: true }).click()
  await resize(...fullSize)
  await run('-- varia-fake: sets=W1*100')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  console.log('Results checks: Pivot groups the rows of a group\'s Table by a column in the backend and shows the counts and maxima as the group\'s Pivot under it, replaces that Pivot when built again (from the Table or from the Pivot), offers Sum only for numeric columns and refuses a pivot past its bounds in the builder.')

  // 13b3. Transposed: the results toolbar's Transposed (and the grid menu's Transpose › Transposed) draws the grid's 8
  // columns as rows and its 100 rows as columns. It is the same grid over the same result: nothing is added to the run,
  // its highlights, sort and filters stay, and the commands on its cells and names act on the result's own rows and
  // columns. Using Column as Headers heads the drawn columns with a column's values, Choose Headers goes back to row
  // numbers, Selected Rows keeps the selected rows first, and past 4,095 rows the strip and Find Next say so.
  const transposeMenu = async (target, name, role = 'menuitem') => {
    await target.click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: 'Transpose', exact: true }).click()
    return page.getByRole('menu', { name: 'Transpose', exact: true }).getByRole(role, { name, exact: true })
  }
  const turned = () => matching(grid(), transposedGridSelector)
  const nameCell = name => grid().locator(gridPart.nameCell).filter({ visible: true }).filter({ hasText: new RegExp(`^${name}`) })
  const drawnHeader = name => grid().getByRole('columnheader', { name: new RegExp(`^${name}\\b`) }).first()
  const firstName = await cell(0, 1).textContent()
  // A highlighted row, to follow through the turn.
  await cell(1, 1).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Highlight', exact: true }).click()
  await page.getByRole('menu', { name: 'Highlight', exact: true }).getByRole('menuitem', { name: 'Yellow', exact: true }).click()
  await expect(grid().locator(gridPart.highlightedRow)).toHaveCount(1)
  // A toolbar too narrow for every tool (Windows CI's display) folds Transposed into ⋯; the grid's menu has it too. Where
  // there is no room for Headers beside it, Headers is chosen from the grid's menu as well.
  const headersTool = name => resultsToolbar(page).getByRole('button', { name: `Headers: ${name}`, exact: true })
  const byToolbar = await show('Transposed').isVisible()
  if (byToolbar) {
    await expect(show('Transposed')).toHaveAttribute('aria-pressed', 'false')
    await show('Transposed').click()
    // Headers shows beside it where there is room; it never folds Transposed away.
    await expect(show('Transposed')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await resultsToolbarFit(page)).fits).toBe(true)
    await expect(show('Transposed')).toBeVisible()
  } else await (await transposeMenu(cell(0, 0), 'Transposed', 'menuitemcheckbox')).click()
  const headersByToolbar = byToolbar && await headersTool('Row number').isVisible()
  await expect(turned()).toHaveCount(1)
  // Still the run's one grid: the result's cells by their own row and column, its columns named down the frozen column.
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(transposedCell(grid(), 0, 0)).toHaveText('0')
  expect(await Promise.all([[0, 0], [1, 0], [2, 0], [0, 1]].map(([row, column]) => transposedCell(grid(), row, column).textContent()))).toEqual(['0', '1', '2', firstName])
  await expect(transposedName(grid(), 0)).toHaveText(/^id/)
  for (const name of ['id', 'name', 'active', 'score']) await expect(nameCell(name)).toHaveCount(1)
  for (const name of ['Row 1', 'Row 2']) await expect(drawnHeader(name)).toBeVisible()
  await expect(grid()).toHaveAttribute('aria-colcount', '101')
  // The highlighted row is a tinted column now, and its header says so.
  await expect(grid().locator(gridPart.highlightBand).filter({ visible: true })).toHaveCount(1)
  await expect(grid().getByRole('columnheader', { name: /^Row 2\b/ }).first()).toHaveAttribute('aria-description', /Highlighted yellow/)
  await page.screenshot({ path: resolve('artifacts', 'results-transpose.png') })
  // The menu reads as a toggle, and the commands on a name act on that column of the result: id descending puts row 99
  // in the first drawn column.
  await expect(await transposeMenu(transposedCell(grid(), 0, 0), 'Transposed', 'menuitemcheckbox')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await nameCell('id').click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Sort Descending', exact: true }).click()
  await expect(transposedCell(grid(), 0, 0)).toHaveText('99')
  await expect(turned()).toHaveCount(1)
  await nameCell('id').click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Clear Sort', exact: true }).click()
  await expect(transposedCell(grid(), 0, 0)).toHaveText('0')
  // Using Column as Headers, from the name column's own name: each drawn column is headed by its row's name.
  await (await transposeMenu(nameCell('name'), 'Using Column as Headers')).click()
  await expect(grid().getByRole('columnheader', { name: new RegExp(`^${firstName}`) })).toHaveCount(1)
  await expect(drawnHeader('Row 1')).toHaveCount(0)
  if (headersByToolbar) await expect(headersTool('name')).toBeVisible()
  // The header column is still drawn as a row.
  await expect(transposedCell(grid(), 0, 1)).toHaveText(firstName)
  // Choose Headers lists Row number and the columns, on the current one; Row number brings "Row N" back.
  if (headersByToolbar) await headersTool('name').click()
  else await (await transposeMenu(transposedCell(grid(), 0, 0), 'Choose Headers…')).click()
  await expect(quickInputActive(page)).toContainText('name')
  await quickInputRows(page).filter({ hasText: 'Row number' }).click()
  await expect(drawnHeader('Row 1')).toBeVisible()
  // Turned back: the table as it was, its highlighted row still highlighted.
  await (await transposeMenu(transposedCell(grid(), 0, 0), 'Transposed', 'menuitemcheckbox')).click()
  await expect(turned()).toHaveCount(0)
  await expect(cell(0, 0)).toHaveText('0')
  await expect(grid().locator(gridPart.highlightedRow)).toHaveCount(1)
  if (byToolbar) await expect(show('Transposed')).toHaveAttribute('aria-pressed', 'false')
  // Highlights follow a re-run, so this one comes off before the next.
  await cell(1, 1).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Highlight', exact: true }).click()
  await page.getByRole('menu', { name: 'Highlight', exact: true }).getByRole('menuitem', { name: 'Clear All Highlights', exact: true }).click()
  await expect(grid().locator(gridPart.highlightedRow)).toHaveCount(0)
  // Selected Rows keeps rows 3 and 4 (a Keep Selected Rows filter) and turns the grid: a record view of two columns.
  await cell(2, 0).click()
  await cell(3, 0).click({ modifiers: ['Shift'] })
  await (await transposeMenu(cell(3, 0), 'Selected Rows')).click()
  await expect(turned()).toHaveCount(1)
  await expect(grid()).toHaveAttribute('aria-colcount', '3')
  // The turned grid reads its tiles after it is built: wait for the cells' text, not one read of it.
  await expect(transposedCell(grid(), 0, 0)).toHaveText('2')
  await expect(transposedCell(grid(), 1, 0)).toHaveText('3')
  await expect(anyResultGrid(page)).toHaveCount(1)
  // Past 4,095 rows: the first ones are drawn, the strip says so, and Find Next onto a match in a row past them says so
  // in the toolbar and moves nothing.
  await run('-- varia-fake: sets=W1*5000')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(turned()).toHaveCount(0)
  await (await transposeMenu(cell(0, 0), 'Transposed', 'menuitemcheckbox')).click()
  await expect(turned()).toHaveCount(1)
  await expect(strip()).toContainText('Showing the first 4,095 of 5,000 rows as columns. Filter the Table to see other rows.')
  await expect(grid()).toHaveAttribute('aria-colcount', '4096')
  const findBox = resultsToolbar(page).getByRole('textbox', { name: 'Search Results', exact: true })
  await findBox.fill('Note 4999:')
  await expect(resultsSearchCount(page)).toContainText('of 1')
  await findBox.press('Enter')
  await expect(jobNotice(page)).toContainText('The match is in row 5,000, and a transposed grid draws only the first 4,095 rows.')
  await expect(transposedCell(grid(), 0, 0)).toHaveText('0')
  await findBox.press('Escape')
  await run('-- varia-fake: sets=W1*100')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(turned()).toHaveCount(0)
  console.log('Results checks: Transposed draws a grid with its columns as rows by command and back, storing nothing: cells, names, sort from a name, the header column and its picker, highlights through the turn, Selected Rows, the 4,095-row strip and Find Next past it.')

  // 13c. Filters: the grid menu's Filter submenu filters by the selected cells' values, without NULL, between the lowest and
  // highest selected value and to duplicates; the caption counts the rows kept and lists each filter, named by its values,
  // with a Remove button, and Clear filters takes them all off. W1's active is 1 for every third id; its score is NULL for
  // ids ending in 4 or 9.
  const filterMenu = async (row, column, name, of = grid()) => {
    await cell(row, column, of).click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: 'Filter', exact: true }).click()
    await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name, exact: true }).click()
  }
  const filterList = outputPane(page).getByRole('group', { name: 'Filters of Result 1', exact: true })
  const caption = outputPane(page).locator(part.resultCaption)
  // Clicking a far column scrolls the grid sideways, and a narrow window then leaves id out of the rendered columns. Each
  // menu opens on a cell already in view, since a scroll closes it.
  const idInView = () => scroller().evaluate(element => { element.scrollLeft = 0 })
  await cell(0, 6).click()
  await filterMenu(0, 6, 'Filter for Selected Values')
  await expect(caption).toContainText('34 of 100 rows')
  await expect(filterList).toContainText("active = '1'")
  // With side panels open a caption can be this narrow: its filter is cut off, and Save and Close stay.
  expect(await captionButtonsCut(resultToggle(page, 'Result 1'), 200)).toEqual([])
  await filterMenu(0, 7, 'Exclude NULLs')
  await expect(caption).toContainText('27 of 100 rows')
  await expect(filterList).toContainText('score is not NULL')
  await idInView()
  await expect(cell(1, 0)).toHaveText('3')
  // Ids 3, 6 and 12 selected in the filtered grid: Between keeps ids 3 to 12 that pass the other filters.
  await idInView()
  await cell(1, 0).click()
  await cell(3, 0).click({ modifiers: ['Shift'] })
  await filterMenu(3, 0, 'Filter Between Lowest and Highest Selected')
  await expect(filterList).toContainText("id between '3' and '12'")
  await expect(caption).toContainText('3 of 100 rows')
  // Without the first filter, ids 3 to 12 with a score: 3, 5, 6, 7, 8, 10, 11, 12.
  await filterList.getByRole('button', { name: "Remove Filter active = '1'", exact: true }).click()
  await expect(caption).toContainText('8 of 100 rows')
  // Duplicates in active: every row repeats a value, each group together in the order of its first row (1s, then 0s).
  await cell(0, 6).click()
  await filterMenu(0, 6, 'Filter for Duplicates in Selected Columns')
  await expect(filterList).toContainText('Duplicates in active')
  await idInView()
  await expect(cell(2, 0)).toHaveText('12')
  await expect(cell(3, 0)).toHaveText('5')
  await expect(caption).toContainText('8 of 100 rows')
  await page.screenshot({ path: resolve('artifacts', 'results-filters.png') })
  // However narrow the caption, it draws the row count or gives its room to the filters.
  const narrowing = Array.from({ length: 24 }, (_, at) => 700 - at * 25)
  const drawnAt = await captionAt(resultToggle(page, 'Result 1'), narrowing)
  expect(drawnAt.filter(({ blank }) => blank > 1)).toEqual([])
  expect(drawnAt[0].drawn).toMatch(/^8 of 100 rows · /)
  expect(drawnAt.at(-1).drawn).toBe('')
  // Tab scrolls each button of the filters that are cut off into view, and the first filter is back once focus leaves them.
  expect(await tabThroughFilters(resultToggle(page, 'Result 1'), 250)).toEqual({ hidden: [], scrolled: true, after: 0 })
  await filterList.getByRole('button', { name: 'Clear Filters', exact: true }).click()
  await expect(filterList).toHaveCount(0)
  // The focused button went with the filters: focus is on the result's caption, not lost to the page.
  await expect(outputPane(page).getByRole('button', { name: 'Result 1', exact: true })).toBeFocused()
  await expect(caption).toContainText('100 rows')
  await expect(caption).not.toContainText(' of ')
  await idInView()
  await expect(cell(1, 0)).toHaveText('1')
  console.log('Results checks: the Filter submenu filters by selected values, NULL, a range and duplicates; the caption counts the rows and removes and clears filters.')
  // Stacked sets shrink to fit their rows. A visible text box can still be clipped between the header and scrollbar.
  const insideGridBody = locator => locator.evaluate((element, parts) => {
    const scroll = element.closest(parts.frame).querySelector(parts.scroller), head = scroll.querySelector(parts.head)
    const box = element.getBoundingClientRect()
    return !!head && box.height > 0 && box.top >= head.getBoundingClientRect().bottom && box.bottom <= scroll.getBoundingClientRect().top + scroll.clientHeight
  }, gridPart)
  await run('-- varia-fake: sets=W1*0,W1*1')
  const noRows = outputPane(page).getByRole('status').filter({ hasText: /^No rows$/ })
  await expect.poll(() => insideGridBody(noRows)).toBe(true)
  const secondGrid = grid('Result 2')
  await cell(0, 0, secondGrid).click()
  await filterMenu(0, 0, 'Exclude Selected Values', secondGrid)
  const noMatches = outputPane(page).getByRole('status').filter({ hasText: /^No rows match the filters$/ })
  const clearEmpty = outputPane(page).getByRole('button', { name: 'Clear Filters', exact: true })
  await expect.poll(() => insideGridBody(noMatches)).toBe(true)
  await expect.poll(() => insideGridBody(clearEmpty)).toBe(true)
  await clearEmpty.click()
  await expect(noMatches).toHaveCount(0)
  await expect(secondGrid).toBeFocused()
  await expect(cell(0, 0, secondGrid)).toHaveText('0')
  // A named result's caption: its filter's words give way before its name, and its number before its row count.
  await run('-- varia-fake: sets=W1*100 names=Orders%20by%20region')
  const named = namedResultGrid(page, 'Orders by region', 1), namedToggle = resultToggle(page, 'Orders by region, Result 1')
  await expect(cell(0, 1, named)).toBeVisible()
  await cell(0, 1, named).click()
  await cell(0, 1, named).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Filter', exact: true }).click()
  await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name: 'Exclude Selected Values', exact: true }).click()
  await expect(caption).toContainText('99 of 100 rows')
  // The count can arrive while the chip still says "name: filtering…". Measure the actual excluded value,
  // including widths either side of 300px where the row count gives its room to the filter on Windows.
  await expect(caption.getByRole('button', { name: "Remove Filter name ≠ 'Customer 0000000000 GmbH'", exact: true })).toBeVisible()
  const namedAt = await captionAt(namedToggle, narrowing.flatMap(width => width === 300 ? [310, 305, 300, 295, 290] : width))
  expect(namedAt.filter(({ nameCut, wordsCut }) => nameCut && !wordsCut)).toEqual([])
  expect(namedAt.some(({ nameCut, wordsCut }) => wordsCut && !nameCut)).toBe(true)
  expect(namedAt.filter(({ drawn }) => drawn && !drawn.includes('99 of 100 rows'))).toEqual([])
  expect(namedAt.some(({ drawn }) => drawn.startsWith('99 of 100 rows'))).toBe(true)
  expect(await captionButtonsCut(namedToggle, 300)).toEqual([])
  expect(await tabThroughFilters(namedToggle, 300)).toMatchObject({ hidden: [], after: 0 })
  await run('-- varia-fake: sets=W1*100')
  await settled()
  await expect(anyResultGrid(page)).toHaveCount(1)
  console.log('Results checks: a narrow caption shortens its filters before the name, keeps the row count longest and leaves no blank room; Tab reaches the filters that are cut off.')

  // 13c2. Keep Selected Rows: the rows the selection covers, whatever their values, as one filter whose chip counts them.
  // A sort keeps them, and keeping a selection of the kept rows replaces the filter instead of adding another.
  await idInView()
  await cell(1, 0).click()
  await cell(3, 0).click({ modifiers: ['Shift'] })
  await filterMenu(3, 0, 'Keep Selected Rows')
  await expect(filterList).toContainText('3 selected rows')
  await expect(caption).toContainText('3 of 100 rows')
  await expect(cell(0, 0)).toHaveText('1')
  await expect(cell(2, 0)).toHaveText('3')
  await cell(1, 0).click()
  await filterMenu(1, 0, 'Keep Selected Rows')
  await expect(filterList).toContainText('1 selected row')
  await expect(filterList).not.toContainText('3 selected rows')
  await expect(caption).toContainText('1 of 100 rows')
  await expect(cell(0, 0)).toHaveText('2')
  await page.screenshot({ path: resolve('artifacts', 'results-keep-rows.png') })
  await filterList.getByRole('button', { name: 'Remove Filter 1 selected row', exact: true }).click()
  await expect(filterList).toHaveCount(0)
  await expect(caption).toContainText('100 rows')
  await expect(caption).not.toContainText(' of ')
  console.log('Results checks: Keep Selected Rows filters a grid to its selected rows, counts them in its chip, and a new one replaces it.')

  // 13d. The header funnel (results.distinct): its popover lists a column's distinct values with their counts as a
  // checklist; OK filters by the values ticked, the funnel stays filled while its column is filtered, Alt+Down opens it
  // for the active cell's column, NULL is an entry, a search narrows the list, a custom condition filters between two
  // values, the list reflects what the column's filter keeps, Clear filter takes the column's filters off and Escape
  // closes it unchanged. In W1, active is 1 for every third id (34 rows) and 0 for the rest (66).
  const funnel = name => page.getByRole('dialog', { name: `Filter ${name}`, exact: true })
  // A wide header's funnel opens on a click (a narrow one leaves clicks to selecting its column); Cancel changes nothing.
  await idInView()
  await header('name').hover()
  await header('name').locator(gridPart.funnelButton).click()
  await expect(funnel('name').getByRole('option', { name: 'Customer 0000000001 GmbH (1)', exact: true })).toBeChecked()
  await expect(funnel('name').getByRole('searchbox', { name: 'Search Values', exact: true })).toBeFocused()
  await expect(funnel('name')).toContainText('100 values in 100 rows.')
  // It opens beside its column, covering none of it, and its corner grip resizes it; the size is remembered (a setting).
  const across = async box => { const column = await header('name').boundingBox(); return box.x >= column.x + column.width || box.x + box.width <= column.x }
  const funnelBox = await funnel('name').boundingBox()
  if (!await across(funnelBox)) throw new Error(`The funnel popover covers its column: ${JSON.stringify(funnelBox)}`)
  const grip = await funnel('name').locator(gridPart.funnelGrip).boundingBox()
  // Inset the strokes from the rounded corner without shrinking the pointer target.
  expect([grip.width, grip.height]).toEqual([12, 12])
  await expect(funnel('name').locator(gridPart.funnelGrip)).toHaveCSS('background-size', '9px 9px')
  const towards = grip.x > funnelBox.x + funnelBox.width / 2 ? 1 : -1
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  // Narrower, which always fits: a drag never grows it past the room on its side, which a small window may not have.
  await page.mouse.move(grip.x + grip.width / 2 - 40 * towards, grip.y + grip.height / 2 + 30, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await funnel('name').boundingBox()).width)).toBe(Math.round(funnelBox.width) - 40)
  await funnel('name').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(funnel('name')).toHaveCount(0)
  await header('name').hover()
  await header('name').locator(gridPart.funnelButton).click()
  await expect.poll(async () => Math.round((await funnel('name').boundingBox()).width)).toBe(Math.round(funnelBox.width) - 40)
  if (!await across(await funnel('name').boundingBox())) throw new Error('The resized funnel popover covers its column.')
  await funnel('name').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(funnel('name')).toHaveCount(0)
  // A second press on the open funnel closes it, as a menu button does.
  await header('name').hover()
  await header('name').locator(gridPart.funnelButton).click()
  await expect(funnel('name')).toBeVisible()
  await header('name').locator(gridPart.funnelButton).click()
  await expect(funnel('name')).toHaveCount(0)
  await expect(caption).not.toContainText(' of ')
  await cell(0, 6).click()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(funnel('active').getByRole('option', { name: '0 (66)', exact: true })).toBeChecked()
  // The keyboard alone: Down from the search enters the list on its first value, Down moves to the next, Space unticks
  // it, Tab leaves the list (one stop) for the condition and Shift+Tab comes back, and Enter in the list is OK.
  const activeValues = funnel('active').getByRole('listbox', { name: 'Values', exact: true })
  const activeOption = () => activeValues.evaluate(list => list.ownerDocument.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.getAttribute('aria-label'))
  await page.keyboard.press('ArrowDown')
  await expect(activeValues).toBeFocused()
  await expect.poll(activeOption).toBe('0 (66)')
  await page.keyboard.press('ArrowDown')
  await expect.poll(activeOption).toBe('1 (34)')
  await page.keyboard.press('Space')
  await expect(funnel('active').getByRole('option', { name: '1 (34)', exact: true })).not.toBeChecked()
  await expect(funnel('active').getByRole('option', { name: '0 (66)', exact: true })).toBeChecked()
  // Selecting is not ticking: Shift+Up selects both rows, and Space ticks the selection (one was unticked, so both).
  const selectedValues = activeValues.getByRole('option', { selected: true })
  await page.keyboard.press('Shift+ArrowUp')
  await expect(selectedValues).toHaveCount(2)
  await page.keyboard.press('Space')
  await expect(funnel('active').getByRole('option', { name: '1 (34)', exact: true })).toBeChecked()
  // Left enters the action list, which offers the selection's actions first; Untick all runs from the keyboard and the
  // focus stays there; Right goes back to the values.
  const actionList = funnel('active').getByRole('listbox', { name: 'Actions', exact: true })
  const activeAction = () => actionList.evaluate(list => list.ownerDocument.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.getAttribute('aria-label'))
  await page.keyboard.press('ArrowLeft')
  await expect(actionList).toBeFocused()
  await expect.poll(activeAction).toBe('Tick the Selected (2)')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect.poll(activeAction).toBe('Untick All (2)')
  await page.keyboard.press('Enter')
  await expect(funnel('active').getByRole('option', { name: '0 (66)', exact: true })).not.toBeChecked()
  await expect(funnel('active').getByRole('option', { name: '1 (34)', exact: true })).not.toBeChecked()
  await expect(actionList).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(activeValues).toBeFocused()
  // Ctrl+A selects every value (no shortcut elsewhere takes it); Home selects the first alone and Space ticks it.
  await page.keyboard.press('ControlOrMeta+a')
  await expect(selectedValues).toHaveCount(2)
  await page.keyboard.press('Home')
  await expect(selectedValues).toHaveCount(1)
  await page.keyboard.press('Space')
  await expect(funnel('active').getByRole('option', { name: '0 (66)', exact: true })).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(funnel('active').getByRole('combobox', { name: 'Condition', exact: true })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(activeValues).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(funnel('active')).toHaveCount(0)
  await expect(caption).toContainText('66 of 100 rows')
  await expect(filterList).toContainText("active = '0'")
  await expect(header('active').locator(gridPart.funnelOn)).toBeVisible()
  // Score in the 66 rows: NULL for ids ending in 4 or 9 that are not a multiple of 3, 13 of them.
  await cell(0, 7).click()
  await page.keyboard.press('Alt+ArrowDown')
  const score = funnel('score')
  await expect(score.getByRole('option', { name: 'NULL (13)', exact: true })).toBeChecked()
  await score.getByRole('searchbox', { name: 'Search Values', exact: true }).fill('zzz')
  await expect(score).toContainText('No values match.')
  await score.getByRole('searchbox', { name: 'Search Values', exact: true }).fill('')
  await score.getByRole('option', { name: /^Untick All \(/ }).click()
  await expect(score.getByRole('option', { name: 'NULL (13)', exact: true })).not.toBeChecked()
  await score.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(score.getByRole('alert')).toHaveText('Select at least one value.')
  await score.getByRole('option', { name: 'NULL (13)', exact: true }).check()
  await score.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(caption).toContainText('13 of 100 rows')
  await expect(filterList).toContainText('score is NULL')
  // The grid has the focus back: Alt+Down opens score again, whose Clear filter takes its filter off.
  await page.keyboard.press('Alt+ArrowDown')
  await score.getByRole('button', { name: 'Clear Filter', exact: true }).click()
  await expect(caption).toContainText('66 of 100 rows')
  await expect(header('score').locator(gridPart.funnelOn)).toHaveCount(0)
  // A custom condition, from the ids the 66 rows hold: id between 2 and 13 keeps 2, 4, 5, 7, 8, 10, 11 and 13.
  await idInView()
  await cell(0, 0).click()
  await page.keyboard.press('Alt+ArrowDown')
  await funnel('id').getByRole('combobox', { name: 'Condition', exact: true }).selectOption({ label: 'Between' })
  await expect(funnel('id').getByRole('listbox', { name: 'Values', exact: true }).getByRole('option').first()).toBeDisabled()
  await funnel('id').getByRole('combobox', { name: 'Lowest value', exact: true }).selectOption({ label: '2' })
  await funnel('id').getByRole('combobox', { name: 'Highest value', exact: true }).selectOption({ label: '13' })
  const [orderBox, conditionBox, lowBox, highBox] = await Promise.all(['Order Values By', 'Condition', 'Lowest value', 'Highest value'].map(name =>
    funnel('id').getByRole('combobox', { name, exact: true }).boundingBox()))
  expect(new Set([orderBox.height, conditionBox.height, lowBox.height, highBox.height]).size).toBe(1)
  expect(lowBox.y).toBeGreaterThanOrEqual(conditionBox.y + conditionBox.height)
  expect(highBox.y).toBe(lowBox.y)
  expect(highBox.x).toBeGreaterThan(lowBox.x + lowBox.width)
  expect(Math.abs(lowBox.width - highBox.width)).toBeLessThanOrEqual(1)
  await funnel('id').getByRole('button', { name: 'OK', exact: true }).click()
  await expect(caption).toContainText('8 of 100 rows')
  await expect(filterList).toContainText("id between '2' and '13'")
  // Active's list now covers the ids 2 to 13 (its own filter left out), with only the value its filter keeps ticked.
  await cell(0, 6).click()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(funnel('active').getByRole('option', { name: '0 (8)', exact: true })).toBeChecked()
  await expect(funnel('active').getByRole('option', { name: '1 (4)', exact: true })).not.toBeChecked()
  await page.screenshot({ path: resolve('artifacts', 'results-funnel.png') })
  await page.keyboard.press('Escape')
  await expect(funnel('active')).toHaveCount(0)
  await expect(grid()).toBeFocused()
  await expect(caption).toContainText('8 of 100 rows')
  // Clear Filters' key (Ctrl+Shift+L, ⇧⌘L on macOS) takes both filters off from the grid.
  await page.keyboard.press('ControlOrMeta+Shift+L')
  await expect(caption).not.toContainText(' of ')
  await expect(header('active').locator(gridPart.funnelOn)).toHaveCount(0)
  console.log('Results checks: the header funnel opens beside its column at its remembered size, lists distinct values with counts, filters by the values ticked, NULL, a search, a range and Clear filter, opens with Alt+Down, and Ctrl+Shift+L clears every filter.')

  // 14. Styling: NULL, truncation, read errors and the selection (focused or not) take their tokens; a theme change
  // recolours the same nodes.
  await run('-- varia-fake: sets=N1*20')
  const nullCell = cell(1, 1)
  await nullCell.evaluate(element => { element.dataset.identity = 'kept' })
  for (const mode of ['dark', 'light']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await textbox().focus()
    // The set's rows are painted a frame or more after the run completes.
    const nullColors = { color: await tokenColor('resultsGrid.nullForeground'), background: await tokenColor('resultsGrid.nullBackground') }
    await expect.poll(() => computed(nullCell)).toEqual(nullColors)
    expect(await nullCell.evaluate(element => getComputedStyle(element).fontStyle)).toBe('italic')
    expect((await computed(cell(1, 3), '::after')).color).toBe(await tokenColor('resultsGrid.truncationForeground'))
    expect((await computed(cell(2, 4))).color).toBe(await tokenColor('errorForeground'))
    // The selection is a translucent layer over the cell's own colour, which it keeps.
    const own = (await computed(cell(0, 0))).background
    await cell(0, 0).click()
    await expect.poll(() => computed(cell(0, 0))).toEqual({ color: await tokenColor('resultsGrid.foreground'), background: own })
    const selection = await tokenColor('resultsGrid.selectionOverlay')
    await expect.poll(() => layers(cell(0, 0))).toContain(selection)
    await page.screenshot({ path: resolve('artifacts', `results-${mode}.png`) })
    await textbox().focus()
    const inactive = await tokenColor('resultsGrid.inactiveSelectionOverlay')
    await expect.poll(() => layers(cell(0, 0))).toContain(inactive)
    expect(await layers(cell(0, 0))).not.toContain(selection)
    // A selected NULL takes the grid's text color while the grid is not focused: its tint is too faint on that fill.
    await nullCell.click()
    await textbox().focus()
    await expect.poll(() => computed(nullCell)).toEqual({ color: await tokenColor('resultsGrid.foreground'), background: nullColors.background })
    await expect.poll(() => layers(nullCell)).toContain(inactive)
    await cell(0, 0).click()
    await expect(nullCell).toHaveAttribute('data-identity', 'kept')
  }
  // In forced colors a selected value's truncation marker and the selection's column and row headers take the system's
  // selection colors, as the selected cells do.
  await page.emulateMedia({ forcedColors: 'active' })
  await cell(1, 3).click()
  // The grid paints the selection on its next frame.
  await expect(cell(1, 3)).toHaveAttribute('aria-selected', 'true')
  const selectedCell = await computed(cell(1, 3))
  await expect.poll(() => computed(cell(1, 3), '::after')).toEqual(selectedCell)
  await expect.poll(async () => (await computed(header('clipped'))).background).toBe(selectedCell.background)
  expect(selectedCell.background).not.toBe((await computed(header('id'))).background)
  await expect.poll(async () => (await computed(rowNumber(1))).background).toBe(selectedCell.background)
  // NULL's tint is dropped too: its dimmed text still tells it from a value.
  expect((await computed(nullCell)).color).not.toBe((await computed(cell(1, 0))).color)
  await page.emulateMedia({ forcedColors: null })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  console.log('Results checks: NULL, truncated, failed and selected cells take their theme tokens, and a theme change keeps the grid\'s nodes.')

  // 14b. White space: the results toolbar's progressive-disclosure popover marks spaces and tabs, then line breaks and
  // invisible characters too. The marks are drawn only: the active cell's name and Copy keep the value, and the grid's
  // menu checks the choice that is on. A window as narrow as CI's 1024 px displays may fold White space into ⋯; its
  // trigger still reports the choice, and the grid's menu then makes it.
  const whitespaceButton = resultsToolbar(page).getByRole('button', { name: /^White Space:/, includeHidden: true })
  const whitespaceMenu = page.getByRole('menu', { name: 'White Space', exact: true })
  const choice = name => whitespaceMenu.getByRole('menuitemradio', { name: new RegExp(`^${name}\\b`) })
  const whitespaceFolded = !(await whitespaceButton.isVisible())
  const fromGridMenu = async name => {
    await cell(1, 0).click({ button: 'right' })
    await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'View', exact: true }).click()
    await page.getByRole('menuitemcheckbox', { name }).click()
  }
  const cellText = (row, column) => cell(row, column).evaluate(element => element.textContent)
  await expect(whitespaceButton).toHaveAttribute('aria-label', 'White Space: Off')
  expect(await cellText(3, 2)).toBe('😀 astral')
  if (whitespaceFolded) await fromGridMenu(/^Show Spaces and Tabs/)
  else {
    await whitespaceButton.click()
    await expect(whitespaceMenu).toBeVisible()
    await choice('Spaces').click()
  }
  await expect(whitespaceButton).toHaveAttribute('aria-label', 'White Space: Spaces')
  await expect.poll(() => cellText(3, 2)).toBe('😀·astral')
  // A line break Spaces does not mark stays one line, as it shows when off.
  expect(await cellText(5, 2)).toBe('tab→line quote"\\')
  // Asked again: the expanded non-default chip widens the toolbar, so a pane that only just fitted may have folded it.
  if (whitespaceFolded || !(await whitespaceButton.isVisible())) await fromGridMenu(/^Show All White Space/)
  else {
    await whitespaceButton.press('ArrowDown')
    await expect(whitespaceMenu).toBeVisible()
    await page.keyboard.press('End')
    await expect(choice('All')).toBeFocused()
    await page.keyboard.press('Enter')
  }
  await expect(whitespaceButton).toHaveAttribute('aria-label', 'White Space: All')
  await expect.poll(() => cellText(5, 2)).toBe('tab→lineLFquote"\\')
  await expect(cell(5, 2).locator(gridPart.whitespaceBadge)).toHaveText('LF')
  expect(await cellText(4, 2)).toBe('BOMbom')
  expect((await computed(cell(5, 2).locator(gridPart.whitespaceMark).first())).color).toBe(await tokenColor('resultsGrid.whitespaceForeground'))
  await cell(3, 2).click()
  await expect(cell(3, 2)).toHaveAttribute('aria-label', /^😀 astral/)
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe('😀 astral')
  await page.keyboard.press('Shift+F10')
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'View', exact: true }).click()
  const shownAll = page.getByRole('menuitemcheckbox', { name: /^Show All White Space/ })
  await expect(shownAll).toHaveAttribute('aria-checked', 'true')
  await shownAll.click()
  await expect(whitespaceButton).toHaveAttribute('aria-label', 'White Space: Off')
  await expect(grid().locator(gridPart.whitespaceMark)).toHaveCount(0)
  expect(await cellText(5, 2)).toBe('tab line quote"\\')
  console.log('Results checks: White space marks spaces, tabs, line breaks and a BOM, from the toolbar and the grid\'s menu, while Copy and the cell\'s name keep the value.')

  // 14c. Sorting: a header's sort button sorts ascending, then descending, and Shift+click adds a key; the header says
  // so with aria-sort and the button with its arrow and place. A narrow header keeps its clicks for selecting the column,
  // and the grid's menu sorts it. Copy follows the order shown; Clear Sort shows the rows as SQL Server sent them.
  const sortButton = name => header(name).locator(gridPart.sortButton)
  const menuSort = async (column, name) => {
    await cell(0, column).click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click()
  }
  // Even a short name and two-digit values leave room for both buttons at the first automatic width.
  const numericHeader = header('id')
  expect(await widthOf(numericHeader)).toBeGreaterThanOrEqual(64)
  await numericHeader.hover()
  await numericHeader.locator(gridPart.funnelButton).click()
  await expect(funnel('id').getByRole('searchbox', { name: 'Search Values', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(funnel('id')).toHaveCount(0)
  await numericHeader.hover()
  await sortButton('id').click()
  await expect(numericHeader).toHaveAttribute('aria-sort', 'ascending')
  await header('clipped').hover()
  await sortButton('clipped').click()
  await expect(header('clipped')).toHaveAttribute('aria-sort', 'ascending')
  await expect(cell(0, 0)).toHaveText('0')
  await sortButton('clipped').click()
  await expect(header('clipped')).toHaveAttribute('aria-sort', 'descending')
  // Text order, not row order: the stored prefixes "truncated pre" first (rows 1, 5, …), then "complete 8" down to
  // "complete 0", ties in row order (rows past the pane are not drawn).
  await expect(cell(0, 0)).toHaveText('1')
  await expect(cell(5, 0)).toHaveText('8')
  await expect(cell(6, 0)).toHaveText('7')
  // The button took the presses: the selection is still the one cell White space left selected.
  await expect(grid().locator(gridPart.selectedCell)).toHaveCount(1)
  await cell(0, 0).click()
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe('1')
  // Switching to Messages retains this sorted grid, without any of its controls showing through the log.
  const coveredByMessages = async () => {
    await outputTab(/^Messages/).click()
    const output = outputPane(page, { panel: 'messages' })
    await expect(messages(output)).toBeVisible()
    const retained = resultGrid(output)
    await expect(retained).toBeHidden()
    await expect.poll(() => inactiveGridState(retained)).toEqual({ retainsSize: true, inert: true, opacity: '0', hit: false })
  }
  await coveredByMessages()
  await outputTab(/^Results/).click()
  await expect(header('clipped')).toHaveAttribute('aria-sort', 'descending')
  await expect.poll(active).toMatchObject({ row: 0, column: 0, selected: 'true', text: '1' })
  // Drag id just below the threshold. Even a click where the funnel was now selects the whole column.
  const resizeNumeric = async amount => {
    const box = await numericHeader.boundingBox(), x = box.x + box.width - 1, y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await expect(matching(grid(), gridPart.borderHover)).toHaveCount(1)
    await page.mouse.down()
    await page.mouse.move(x + amount, y, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => widthOf(numericHeader)).toBeCloseTo(box.width + amount, 0)
  }
  await resizeNumeric(63 - await widthOf(numericHeader))
  await numericHeader.hover()
  await expect(sortButton('id')).toBeHidden()
  await expect(numericHeader.locator(gridPart.funnelButton)).toBeHidden()
  const narrowBox = await numericHeader.boundingBox()
  await page.mouse.click(narrowBox.x + narrowBox.width - 12, narrowBox.y + narrowBox.height / 2)
  await expect(grid().locator(gridPart.selectedColumnHeader)).toHaveAttribute('aria-colindex', '2')
  await expect(cell(1, 0)).toHaveAttribute('aria-selected', 'true')
  await expect(header('clipped')).toHaveAttribute('aria-sort', 'descending')
  await numericHeader.click({ button: 'right' })
  await expect(outputMenu.getByRole('menuitem', { name: 'Filter', exact: true })).toBeEnabled()
  await outputMenu.getByRole('menuitem', { name: 'Sort Ascending', exact: true }).click()
  await expect(numericHeader).toHaveAttribute('aria-sort', 'ascending')
  await expect(cell(0, 0)).toHaveText('0')
  expect(await widthOf(numericHeader)).toBe(63)
  // NULL sorts lowest; Shift+click adds "clipped" after "maybe", numbered on both buttons.
  await menuSort(1, 'Sort Ascending')
  await expect(header('maybe')).toHaveAttribute('aria-sort', 'ascending')
  await expect(header('clipped')).not.toHaveAttribute('aria-sort', /./)
  await expect(cell(0, 1)).toHaveText('NULL')
  await header('clipped').hover()
  await sortButton('clipped').click({ modifiers: ['Shift'] })
  await expect(sortButton('clipped').locator(gridPart.sortOrder)).toHaveText('2')
  await expect(sortButton('maybe').locator(gridPart.sortOrder)).toHaveText('1')
  await expect(header('maybe')).toHaveAttribute('aria-sort', 'ascending')
  await menuSort(0, 'Clear Sort')
  await expect(header('maybe')).not.toHaveAttribute('aria-sort', /./)
  await expect(grid().locator(gridPart.sortedButton)).toHaveCount(0)
  await expect(cell(0, 0)).toHaveText('0')
  await expect(cell(5, 0)).toHaveText('5')
  console.log('Results checks: id starts with a sort button and funnel, a manually narrowed header selects the column and keeps its menu, sort buttons add keys, Copy follows the order, and Clear Sort restores it.')

  // 14c2. A sort in progress, in a 1024-wide window as on CI's displays: the backend's op.progress shows in the toolbar's strip (phase, a rising percentage, Cancel),
  // as a ring with the percentage on the sorted column's button and a bar along the grid. Sorting and filtering wait: a
  // second click is refused, not queued. Cancel keeps the order the grid had and says so; the controls are live again.
  await resize(1024, 740)
  // Give a numeric header room for its right-aligned name and SQL type as well as the busy ring.
  await resizeNumeric(112)
  const holdSort = join(control, 'hold', 'results.view')
  await writeFile(holdSort, '')
  await numericHeader.hover()
  await sortButton('id').click()
  await openOutputProgress(page)
  const sorting = operationProgress(page, 'Sorting Result 1')
  await expect(sorting).toBeVisible()
  await expect.poll(async () => Number(await sorting.getAttribute('aria-valuenow'))).toBeGreaterThan(5)
  await expect(sorting).toHaveAttribute('aria-valuetext', /^(Reading keys|Sorting), \d+%$/)
  await page.keyboard.press('Escape')
  await expect(outputProgress(page)).toHaveCount(0)
  await expect(numericHeader.locator(gridPart.busySortButton)).toHaveCount(1)
  await expect(sortButton('id').locator(gridPart.busyPercent)).toHaveText(/^\d+%$/)
  await expect(numericHeader.locator(gridPart.columnType)).toHaveText('int')
  await expect.poll(() => numericHeader.evaluate((header, gridPart) => {
    const name = header.querySelector(gridPart.columnName).getBoundingClientRect()
    const type = header.querySelector(gridPart.columnType).getBoundingClientRect()
    const ring = header.querySelector(gridPart.busySortButton).getBoundingClientRect()
    return name.width > 0 && type.width > 0 && ring.width > 0 && Math.max(name.right, type.right) <= ring.left + 0.5
  }, gridPart)).toBe(true)
  await expect(grid().locator('xpath=..').locator(gridPart.operationBar)).toBeVisible()
  await expect(grid()).toHaveAttribute('aria-busy', 'true')
  await header('maybe').hover()
  await sortButton('maybe').click()
  // Only a refusal says why: a click wrongly taken would start a sort of its own, which says nothing of the kind.
  await expect(outputAnnouncer(page)).toHaveText(/^Sorting Result 1. Sorting and filtering wait until it finishes; Cancel stops it.​?$/)
  await expect(numericHeader.locator(gridPart.busySortButton)).toHaveCount(1)
  await expect(header('maybe')).not.toHaveAttribute('aria-sort', /./)
  // A pane too narrow for the strip and every tool folds Sort text by into ⋯; held, its trigger says so either way.
  await expect(resultsToolbar(page).getByRole('button', { name: /^Sort Text By:/, includeHidden: true })).toHaveAttribute('aria-disabled', 'true')
  // A mounted Results grid must never expose its busy controls through Messages.
  await coveredByMessages()
  await expect(grid().locator(gridPart.busySortButton)).toHaveCount(1)
  await expect(grid().locator(gridPart.busySortButton)).toBeHidden()
  await outputTab(/^Results/).click()
  await openOutputProgress(page)
  await operationCancel(page, 'Cancel sort, Result 1').click()
  await resize(...fullSize)
  await expect(grid()).toHaveAttribute('aria-busy', 'false')
  // Cancellation returns focus to the grid. Reopen its progress details to inspect the final notice.
  await openOutputProgress(page)
  await expect(sorting).toHaveCount(0)
  await expect(operationNotice(page)).toHaveText('Sort canceled. The grid kept its previous order.')
  await page.keyboard.press('Escape')
  await expect(numericHeader).not.toHaveAttribute('aria-sort', /./)
  await resizeNumeric(-112)
  await rm(holdSort)
  await header('maybe').hover()
  await sortButton('maybe').click()
  await expect(header('maybe')).toHaveAttribute('aria-sort', 'ascending')
  await menuSort(0, 'Clear Sort')
  await expect(header('maybe')).not.toHaveAttribute('aria-sort', /./)
  console.log('Results checks: a sort in progress shows its phase and percentage in the toolbar, a ring on its column and a bar along the grid, holds further sorting off, and Cancel keeps the previous order.')

  // 14d. Highlights: Ctrl+Shift+H colours the selected rows (yellow at first) and the grid's Highlight submenu picks a
  // colour; each follows its row by the key the backend picked (id) through a sort and a re-run of the query, and the row
  // header names it for screen readers. Clear All Highlights takes them off.
  const highlighted = () => grid().locator(gridPart.highlightedRow)
  const rowHeaderAt = row => grid().locator(`[role="row"][aria-rowindex="${row + 2}"] > ${gridPart.rowHeader}`)
  const highlightMenu = async (row, name) => {
    await cell(row, 1).click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: 'Highlight', exact: true }).click()
    await page.getByRole('menu', { name: 'Highlight', exact: true }).getByRole('menuitem', { name, exact: true }).click()
  }
  await cell(1, 0).click()
  await page.keyboard.press('Control+Shift+H')
  await expect(rowHeaderAt(1)).toHaveAttribute('aria-description', 'Highlighted yellow')
  await highlightMenu(3, 'Green')
  await expect(rowHeaderAt(3)).toHaveAttribute('aria-description', 'Highlighted green')
  await expect(highlighted()).toHaveCount(2)
  // Sorted by id descending, ids 3 and 1 are rows 17 and 19 of 20: the highlights moved with them.
  await menuSort(0, 'Sort Descending')
  await expect(cell(0, 0)).toHaveText('19')
  await page.keyboard.press('Control+End')
  await expect(cell(18, 0)).toHaveText('1')
  await expect(rowHeaderAt(18)).toHaveAttribute('aria-description', 'Highlighted yellow')
  await expect(rowHeaderAt(16)).toHaveAttribute('aria-description', 'Highlighted green')
  await expect(rowHeaderAt(17)).not.toHaveAttribute('aria-description', /./)
  // The same query again: its new result's rows are told apart by id, and the highlights find their rows there.
  await run('-- varia-fake: sets=N1*20')
  await expect(rowHeaderAt(1)).toHaveAttribute('aria-description', 'Highlighted yellow')
  await expect(rowHeaderAt(3)).toHaveAttribute('aria-description', 'Highlighted green')
  // Ctrl+Shift+H uses the colour last picked (green); again on rows that all have it, it takes it off.
  await cell(1, 0).click()
  await page.keyboard.press('Control+Shift+H')
  await expect(rowHeaderAt(1)).toHaveAttribute('aria-description', 'Highlighted green')
  await page.keyboard.press('Control+Shift+H')
  await expect(rowHeaderAt(1)).not.toHaveAttribute('aria-description', /./)
  await expect(highlighted()).toHaveCount(1)
  await highlightMenu(0, 'Clear All Highlights')
  await expect(highlighted()).toHaveCount(0)
  console.log('Results checks: Highlight Rows and the Highlight submenu colour rows, which keep their colours through a sort and a re-run, and Clear All Highlights clears them.')

  // 14e. Search in results: Ctrl+F in a grid puts the focus in the toolbar's search box; the backend finds the cells
  // (results.search) and the grid marks them, the active one outlined. Enter, Shift+Enter and F3 step through them, a
  // sort searches again through its order, Columns matches column names, and Escape clears it all.
  const searchBox = resultsToolbar(page).getByRole('textbox', { name: 'Search Results', exact: true })
  const searchCount = resultsSearchCount(page), searchAnnouncer = resultsSearchAnnouncer(page)
  const searchMode = name => resultsToolbar(page).getByRole('group', { name: 'Search In', exact: true }).getByRole('button', { name, exact: true })
  // Pooled slots out of view keep their last classes while hidden, so only shown marks count.
  const marked = selector => grid().locator(selector).filter({ visible: true })
  const currentMatch = marked(gridPart.searchCurrent)
  // The menu opens on the active match, in "clipped" and in view: a cell out of view would scroll the grid, which closes
  // menus; a step's reveal may still be scrolling as it opens, so it opens again until it stays.
  const searchSort = name => expect(async () => {
    await currentMatch.click({ button: 'right' })
    await outputMenu.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  // A 1024-wide window, as on a CI display: the box keeps its buttons clear of the groups after it.
  await resize(1024, 700)
  const clear = () => resultsToolbar(page).evaluate(toolbar => {
    const search = toolbar.querySelector('[role="group"][aria-label="Search In"]').parentElement
    let next = search.nextElementSibling
    while (next && next.getBoundingClientRect().width === 0) next = next.nextElementSibling
    return !!next && search.getBoundingClientRect().right <= next.getBoundingClientRect().left + 0.5
  })
  // The magnifier fits at some font sizes. The grouped-results suite also forces the compact toolbar.
  await expect.poll(async () => {
    const { fold } = await resultsToolbarFit(page)
    return await resultsToolbar(page).locator(part.resultsSearchIcon).isVisible() === !/\btight\b/.test(fold)
  }).toBe(true)
  // With the box empty every group fits, including Close Results. Report geometry and fonts on a failure.
  const toolsLayout = await resultsToolbar(page).evaluate(tools => {
    const last = [...tools.children].filter(child => child.getBoundingClientRect().width > 0).at(-1)
    const right = tools.getBoundingClientRect().right, lastRight = last.getBoundingClientRect().right
    return { fits: lastRight <= right + 0.5, right, lastRight, width: tools.clientWidth, scroll: tools.scrollWidth, font: getComputedStyle(tools).font,
      groups: [...tools.children].filter(child => child.getBoundingClientRect().width > 0).map(child => ({ name: child.getAttribute('aria-label'), width: child.getBoundingClientRect().width })) }
  })
  expect(toolsLayout.fits, JSON.stringify(toolsLayout)).toBe(true)
  // Tabs gives way in a narrow window (it stays in the palette and the Window menu), so the rest of the toolbar fits
  // (including Close Results); narrower panes fold Compare and Transposed too (grouped-results-smoke.mjs).
  await expect(resultsToolbar(page).getByRole('button', { name: 'Results as Tabs', exact: true })).toBeHidden()
  await expect(resultsToolbar(page).getByRole('button', { name: 'Close Results', exact: true })).toBeInViewport({ ratio: 1 })
  await cell(0, 0).click()
  await page.keyboard.press('Control+F')
  await expect(searchBox).toBeFocused()
  // The live region says each count once it settles, not "Searching…" and every keystroke's count on the way (#347).
  await searchAnnouncer.evaluate(element => {
    window.__variaSearchSaid = []
    window.__variaSearchObserver = new MutationObserver(() => { if (element.textContent) window.__variaSearchSaid.push(element.textContent) })
    window.__variaSearchObserver.observe(element, { childList: true, characterData: true, subtree: true })
  })
  // "complete 10" to "complete 19" in "clipped", but for rows 13 and 17, stored as "truncated pre".
  await page.keyboard.type('COMPLETE 1')
  await expect(searchCount).toHaveText('1 of 8')
  await expect(currentMatch).toHaveText('complete 10')
  await expect(currentMatch).toHaveAttribute('aria-colindex', '5')
  await expect(searchAnnouncer).toHaveText('1 of 8 matches')
  expect(await page.evaluate(() => { window.__variaSearchObserver.disconnect(); return window.__variaSearchSaid })).toEqual(['1 of 8 matches'])
  // The Enter that commits an IME composition neither steps nor searches (#348).
  await searchBox.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })))
  await page.keyboard.press('Enter')
  await expect(searchCount).toHaveText('2 of 8')
  await expect(currentMatch).toHaveText('complete 11')
  await expect(marked(gridPart.searchMatch)).not.toHaveCount(0)
  await page.keyboard.press('Shift+Enter')
  await expect(searchCount).toHaveText('1 of 8')
  // Steps from the box leave the grid's active cell where it was (the cell pressed before Ctrl+F), and the focus in the box.
  expect(await active()).toMatchObject({ row: 0, column: 0 })
  await expect(searchBox).toBeFocused()
  // F3 from the grid, on the active match (in view in this short pane, where the first rows may not be), makes the next
  // match the active cell too, so it is announced and Ctrl+C copies it (#347).
  await currentMatch.click()
  await page.keyboard.press('F3')
  await expect(searchCount).toHaveText('2 of 8')
  await expect(currentMatch).toHaveText('complete 11')
  await expect.poll(async () => (await active()).text).toBe('complete 11')
  await expect(grid()).toBeFocused()
  await page.keyboard.press('Shift+F3')
  await expect(searchCount).toHaveText('1 of 8')
  await expect.poll(async () => (await active()).text).toBe('complete 10')
  await page.keyboard.press('F3')
  await expect.poll(async () => (await active()).text).toBe('complete 11')
  // Sorted descending, the matches follow the text order ("complete 19" first); the active one keeps its place.
  // A search again keeps the active match's place without scrolling; a step there and back shows it.
  const stepThereAndBack = async () => {
    await searchBox.press('Enter')
    await expect(searchCount).toHaveText('3 of 8')
    await searchBox.press('Shift+Enter')
    await expect(searchCount).toHaveText('2 of 8')
  }
  await searchSort('Sort Descending')
  await expect(header('clipped')).toHaveAttribute('aria-sort', 'descending')
  await expect(searchCount).toHaveText('2 of 8')
  await stepThereAndBack()
  await expect(currentMatch).toHaveText('complete 18')
  await searchSort('Clear Sort')
  await expect(header('clipped')).not.toHaveAttribute('aria-sort', /./)
  await expect(searchCount).toHaveText('2 of 8')
  await stepThereAndBack()
  await expect(currentMatch).toHaveText('complete 11')
  // Columns: id, unicode, clipped and failed hold an "i"; the others fade.
  await searchMode('Columns').click()
  await expect(searchMode('Columns')).toHaveAttribute('aria-pressed', 'true')
  const columnBox = resultsToolbar(page).getByRole('textbox', { name: 'Search Column Names', exact: true })
  // UI-175: clicking a search mode button keeps keyboard focus in the search input.
  await expect(columnBox).toBeFocused()
  await columnBox.fill('I')
  // UI-251: Columns mode shows match position ("3 of 4" starting at clipped) and keeps total columns in the tooltip.
  await expect(searchCount).toHaveText('3 of 4')
  await expect(searchCount).toHaveAttribute('title', '4 of 7 columns')
  await columnBox.press('Enter')
  await expect(searchCount).toHaveText('4 of 4')
  expect(await clear()).toBe(true)
  await expect(marked(gridPart.searchColumn)).toHaveCount(4)
  await expect(marked(gridPart.searchDimmedHeader)).toHaveCount(3)
  await expect(marked(gridPart.searchMatch)).toHaveCount(0)
  // UI-251 & UI-279: with no matching column name, says "No matches" and leaves every header unfaded.
  await columnBox.fill('zzz')
  await expect(searchCount).toHaveText('No matches')
  await expect(marked(gridPart.searchDimmedHeader)).toHaveCount(0)
  await columnBox.press('Escape')
  await expect(columnBox).toHaveValue('')
  await expect(searchCount).toHaveText('')
  await expect(marked(gridPart.searchColumn)).toHaveCount(0)
  await expect(marked(gridPart.searchDimmedHeader)).toHaveCount(0)
  // Both: matches column headers ("unicode", "clipped") AND cells in "clipped" and hex "bytes" (0x...0C...), keeping "bytes" undimmed while dimming the other 4 columns; steps header -> header -> cell, and Clear search clears & refocuses.
  await searchMode('Both').click()
  await expect(searchMode('Both')).toHaveAttribute('aria-pressed', 'true')
  const bothBox = resultsToolbar(page).getByRole('textbox', { name: 'Search Cells and Columns', exact: true })
  await bothBox.fill('c')
  // The active cell is in "clipped", the second matching header: the search starts there.
  await expect(searchCount).toHaveText(/^2 of \d+$/)
  await expect(marked(gridPart.searchColumn)).toHaveCount(2)
  await expect(marked(gridPart.searchMatch)).not.toHaveCount(0)
  await expect(marked(gridPart.searchDimmedHeader)).toHaveCount(4)
  await expect(marked(gridPart.searchColumn).filter({ hasText: /^bytes\b/ })).toHaveCount(0)
  await expect(marked(gridPart.searchDimmedHeader).filter({ hasText: /^bytes\b/ })).toHaveCount(0)
  // Back to the first matching header, then past both onto the first matching cell.
  await bothBox.press('Shift+Enter')
  await expect(searchCount).toHaveText(/^1 of \d+$/)
  await bothBox.press('Enter')
  await expect(searchCount).toHaveText(/^2 of \d+$/)
  await bothBox.press('Enter')
  await expect(searchCount).toHaveText(/^3 of \d+$/)
  await expect(currentMatch).toHaveText('complete 0')
  const clearSearch = resultsToolbar(page).getByRole('button', { name: 'Clear Search', exact: true })
  await expect(clearSearch).toBeVisible()
  await clearSearch.click()
  await expect(bothBox).toHaveValue('')
  await expect(bothBox).toBeFocused()
  await expect(clearSearch).toHaveCount(0)
  await expect(marked(gridPart.searchColumn)).toHaveCount(0)
  await expect(marked(gridPart.searchDimmedHeader)).toHaveCount(0)
  await searchMode('Cells').click()
  expect(await clear()).toBe(true)
  // A run from the editor keeps the focus there, though the box took it for Ctrl+F before and is shown again.
  await run('-- varia-fake: sets=N1*20,N1*20,N1*20')
  await expect(cell(0, 1)).toBeVisible()
  await expect(textbox()).toBeFocused()
  // Several grids: Shift+Enter from the first match wraps to the last, in the last grid, which the stack scrolls into
  // view with the match in it, though the grid was built already below the fold.
  await searchBox.click()
  await page.keyboard.type('COMPLETE 1')
  await expect(searchCount).toHaveText('1 of 24')
  await page.keyboard.press('Shift+Enter')
  await expect(searchCount).toHaveText('24 of 24')
  const lastMatch = grid('Result 3').locator(gridPart.searchCurrent).filter({ visible: true })
  await expect(lastMatch).toHaveText('complete 19')
  await expect(lastMatch).toBeInViewport({ ratio: 1 })
  await searchBox.press('Escape')
  await expect(searchBox).toHaveValue('')
  await expect(searchBox).toBeFocused()
  // Escape in the empty box goes back to the grid that last had the focus (#347).
  await searchBox.press('Escape')
  await expect(matching(anyResultGrid(page), ':focus')).toHaveCount(1)
  await resize(...fullSize)
  await enlargeOutput(page)
  console.log('Results checks: Ctrl+F searches every grid in the backend, Enter, Shift+Enter and F3 step through the marked matches (F3 in a grid moving its active cell, an IME Enter doing nothing), the live region says only settled counts, a sort searches again in its order, Columns matches column names, and Escape clears it, then returns to the grid.')

  // 14e2. The toolbar holds still: while a query runs again its tools wait in place, disabled, a text typed in the search
  // box moves nothing after it. Its two menus work from the keyboard
  // (a real browser refuses the focus to a menu not placed yet, which the vitest checks cannot show).
  // The toolbar folds tools into ⋯ when it is narrow (a CI runner's window can be), so the window is made wide enough.
  await resize(1440, 900)
  const toolPlaces = () => resultsToolbar(page).getByRole('button').filter({ visible: true }).evaluateAll(buttons => buttons.filter(button => button.getAttribute('aria-label') !== 'Clear Search')
    .map(button => { const box = button.getBoundingClientRect(); return `${button.getAttribute('aria-label')} ${Math.round(box.left)} ${Math.round(box.width)}` }))
  const pivotTool = resultsToolbar(page).getByRole('button', { name: 'Pivot Results', exact: true })
  await run('-- varia-fake: sets=W1*2000')
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  await expect(pivotTool).toBeEnabled()
  const idle = await toolPlaces()
  const holdExecute = join(control, 'hold', 'query.execute')
  await writeFile(holdExecute, '')
  await run('-- varia-fake: sets=W1*2000', { running: true })
  await expect(pivotTool).toBeDisabled()
  expect(await toolPlaces()).toEqual(idle)
  await rm(holdExecute)
  await expect(status()).toContainText(/^Completed/)
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  expect(await toolPlaces()).toEqual(idle)
  await searchBox.fill('1')
  await expect(searchCount).toHaveText(/^1 of /)
  expect(await toolPlaces()).toEqual(idle)
  await searchBox.fill('1999')
  await expect(searchCount).toHaveText(/^1 of \d+$/)
  expect(await toolPlaces()).toEqual(idle)
  await searchBox.press('Escape')
  for (const [name, first, second] of [['White Space', 'Off', 'Spaces'], ['Sort Text By', 'Value', 'Chars']]) {
    const trigger = resultsToolbar(page).getByRole('button', { name: new RegExp(`^${name}: `) })
    const choice = label => page.getByRole('menu', { name, exact: true }).getByRole('menuitemradio', { name: new RegExp(`^${label}`) })
    for (const key of ['Enter', 'ArrowDown']) {
      await trigger.focus()
      await page.keyboard.press(key)
      await expect(choice(first)).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(choice(second)).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu', { name, exact: true })).toHaveCount(0)
      await expect(trigger).toBeFocused()
    }
    // Tab and Shift+Tab leave the menu for the control they reach from its button, not for either end of the window.
    const focused = () => page.evaluate(() => { const element = document.activeElement; return `${element.tagName} ${element.getAttribute('aria-label') ?? element.textContent}` })
    for (const key of ['Tab', 'Shift+Tab']) {
      await trigger.focus()
      await page.keyboard.press(key)
      const next = await focused()
      await trigger.focus()
      await page.keyboard.press('Enter')
      await expect(choice(first)).toBeFocused()
      await page.keyboard.press(key)
      await expect(page.getByRole('menu', { name, exact: true })).toHaveCount(0)
      expect(await focused()).toBe(next)
    }
  }
  // While a tool group is left to fold, the run's rows stay beside its outcome, "Completed with errors" too, and in a
  // window of the default size so does the time it takes. A text of eight letters shows whole in the tightened search box.
  const summaryRoom = async () => ({ fold: (await resultsToolbarFit(page)).fold, shown: (await runSummaryShown(page)).join(' ') })
  await resize(1440, 900)
  await writeFile(holdExecute, '')
  await run('-- varia-fake: sets=W1*60000@20000 hold', { running: true })
  await expect.poll(summaryRoom).toMatchObject({ fold: expect.not.stringContaining('show'), shown: expect.stringMatching(/^Executing · 60,000 rows · \d\d:\d\d:\d\d/) })
  await rm(holdExecute)
  await expect.poll(summaryRoom).toMatchObject({ shown: expect.stringMatching(/^Completed · 60,000 rows · [\d.]+ s/) })
  await run('-- varia-fake: sets=W1*103299 messages=3 errors=2')
  for (const width of [1440, 1200]) {
    await resize(width, 900)
    await expect.poll(summaryRoom).toMatchObject({ fold: expect.not.stringContaining('show'), shown: expect.stringMatching(/^Completed with errors · 103,299 rows/) })
  }
  expect((await resultsToolbarFit(page)).fold).toContain('tight')
  // Transposed adds the long Headers label: Export and Tabs fold for it, and it is cut short, before the outcome loses a word.
  const transposeTool = resultsToolbar(page).getByRole('button', { name: 'Transposed', exact: true })
  await resize(1440, 900)
  await transposeTool.click()
  await expect(resultsToolbar(page).getByRole('button', { name: /^Headers/ })).toBeVisible()
  for (const width of [1440, 1280]) {
    await resize(width, 900)
    await expect.poll(summaryRoom).toMatchObject({ fold: expect.not.stringContaining('show'), shown: expect.stringMatching(/^Completed with errors(?!…)/) })
  }
  await resize(1440, 900)
  await transposeTool.click()
  await expect(transposeTool).toHaveAttribute('aria-pressed', 'false')
  await resize(1200, 900)
  await searchBox.fill('customer')
  await expect(searchCount).toHaveText(/^1 of /)
  expect(await searchTextFit(page)).toBe(true)
  await searchBox.press('Escape')
  // Output progress comes and goes in the summary's room: at no width, however near a fold, does it fold or move a tool.
  const places = async width => {
    await resize(width, 900)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    return [(await resultsToolbarFit(page)).fold, ...await toolPlaces()]
  }
  const placesAt = async (at = Array.from({ length: 13 }, (_, step) => 1440 - step * 20)) => { const all = []; for (const width of at) all.push([width, ...await places(width)]); return all }
  // Of the widths that fold alike, the narrowest has the least room to spare, so a change that folds a tool shows there.
  const tightest = all => all.filter(([, fold], at) => all[at + 1]?.[1] !== fold)
  const progressButton = outputPane(page).getByRole('button', { name: 'Output Progress', exact: true })
  await run('-- varia-fake: sets=W1*6000 messages=3')
  await expect(progressButton).toHaveCount(0)
  const still = tightest(await placesAt()), widths = still.map(([width]) => width)
  expect(new Set(still.map(([, fold]) => fold)).size).toBeGreaterThan(1)
  await writeFile(holdSort, '')
  await header('name').hover()
  await sortButton('name').click()
  await expect(progressButton).toBeVisible()
  expect(await placesAt(widths)).toEqual(still)
  await rm(holdSort)
  await expect(progressButton).toHaveCount(0)
  expect(await places(widths[0])).toEqual(still[0].slice(1))
  // So does the label of a tool that is not at its default: showing spaces or pinning a column folds nothing and moves no
  // tool up to its own button, at any of those widths.
  const chosen = async change => { await change(); return placesAt(widths) }
  const upTo = (all, name) => all.map(([width, fold, ...tools]) => { const at = tools.findIndex(tool => tool.startsWith(name)); return [width, fold, tools.length, ...tools.slice(0, Math.max(0, at))] })
  const spaceTool = resultsToolbar(page).getByRole('button', { name: /^White Space: / }), columnsTool = resultsToolbar(page).getByRole('button', { name: /^Choose Columns/ })
  const chooseSpace = async mode => { await resize(1440, 900); await spaceTool.click(); await page.getByRole('menu', { name: 'White Space', exact: true }).getByRole('menuitemradio', { name: new RegExp(`^${mode}`) }).click(); await expect(spaceTool).toHaveAccessibleName(`White Space: ${mode}`) }
  const pinName = async verb => {
    await resize(1440, 900)
    await columnsTool.click()
    const picker = page.getByRole('dialog', { name: 'Choose Columns', exact: true })
    await picker.getByRole('button', { name: `${verb} name`, exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(columnsTool).toHaveAccessibleName(verb === 'Pin' ? /1 pinned/ : 'Choose Columns')
  }
  expect(upTo(await chosen(() => chooseSpace('Spaces')), 'White Space')).toEqual(upTo(still, 'White Space'))
  await chooseSpace('Off')
  expect(upTo(await chosen(() => pinName('Pin')), 'Choose Columns')).toEqual(upTo(still, 'Choose Columns'))
  // Transposed comes and goes at one place: Headers beside it moves no tool up to it, a pinned column's label among them,
  // so a second press there turns it off and never lands on another tool.
  const turnTool = resultsToolbar(page).getByRole('button', { name: 'Transposed', exact: true })
  const throughTransposed = all => { const at = all.findIndex(tool => tool.startsWith('Transposed ')); return all.slice(1, at + 1) }
  let turns = 0
  for (const width of new Set([1440, 1320, ...widths])) {
    const before = await places(width)
    if (!await turnTool.isVisible()) continue
    const box = await turnTool.boundingBox(), press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await press()
    await expect(turnTool).toHaveAttribute('aria-pressed', 'true')
    expect(throughTransposed(await places(width)), `${width} px`).toEqual(throughTransposed(before))
    expect((await resultsToolbarFit(page)).fits, `${width} px`).toBe(true)
    await press()
    await expect(turnTool).toHaveAttribute('aria-pressed', 'false')
    expect(await places(width)).toEqual(before)
    turns++
  }
  // At 1440 and 1320 px at least, it has a button.
  expect(turns).toBeGreaterThanOrEqual(2)
  await pinName('Unpin')
  expect(await places(widths[0])).toEqual(still[0].slice(1))
  // A run of a million rows that ended with errors has the longest summary: its tools keep their places through the next run too.
  const longest = '-- varia-fake: sets=W1*1203299 messages=3 errors=2'
  await run(longest)
  const ended = tightest(await placesAt())
  await writeFile(holdExecute, '')
  await run(longest, { running: true })
  await expect(pivotTool).toBeDisabled()
  expect(await placesAt(ended.map(([width]) => width))).toEqual(ended)
  await rm(holdExecute)
  await expect(status()).toContainText(/^Completed with errors/)
  await resize(...fullSize)
  console.log('Results checks: the results toolbar keeps every tool in place while a query runs again, while a search counts and while a sort shows its progress, folds none for the label of a tool, its run summary keeps the rows and the elapsed time, and its White space and Sort text by menus work from the keyboard.')

  // 14f. Compare with Previous Result: the second result against the first, aligned by ItemId in the backend, adds their
  // diff as a third result, one row per entry by default: the changed price drawn as its old value struck through, an arrow
  // and the new one, named with both for screen readers. Its toolbar's Two rows replaces it in place with the two-row
  // layout: a changed row as its old row (−) then its new one (+) with the changed price marked, a
  // name changed only in case underlined (equal by the collation), a removed and an added row, a row of context between.
  // Only the data columns are columns: the change marker and each input's row number are drawn in the row header's gutter
  // (no Change, R1 or R2 header), which names the row's kind and both rows for screen readers.
  await run('SELECT * FROM Items -- DIFF_FIXTURE')
  await expect(cell(3, 0, grid('Result 2'))).toHaveText('5')
  // The query, comparison and selection share a live region. Check each before the next action replaces it.
  await expect(outputAnnouncer(page)).toContainText('Query executed successfully. 2 result sets, 8 rows.')
  await cell(0, 0, grid('Result 2')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare with Previous Result', exact: true }).click()
  const diff = grid('Result 3'), diffTools = comparisonTools(page, 'Result 3')
  await expect(outputAnnouncer(page)).toContainText('Comparison ready: matched by ItemId, 1 changed, 1 added, 1 removed.')
  await expect(cell(4, 0, diff)).toHaveText('5')
  await expect(diff.getByRole('columnheader')).toHaveCount(4)
  // Nor are the names of its sides: the tools after them fold away first.
  expect(await comparisonSidesCut(diffTools)).toEqual([])
  // Sized by the grid, no header is cut: its key or change mark has room beside the name.
  await expect.poll(() => diff.locator(gridPart.columnHeader).evaluateAll(headers => headers.filter(header => header.scrollWidth > header.clientWidth).map(header => header.textContent))).toEqual([])
  expect(await Promise.all([0, 1, 2, 3, 4].map(row => Promise.all([0, 1, 2].map(column => cell(row, column, diff).textContent()))))).toEqual([
    ['1', 'apple', '1.50\u21921.75'],
    ['2', 'PEAR', '2.00'],
    ['3', 'plum', '3.00'],
    ['4', 'fig', '4.00'],
    ['5', 'kiwi', '5.00']
  ])
  await expect(diff.locator(gridPart.changedCell)).toHaveCount(1)
  // Its gutter names the changed entry as changed, numbered in the new result.
  await expect(diff.getByRole('rowheader').first()).toHaveAccessibleName(/^Changed; row 1 in Result 1, row 1 in Result 2$/)
  await cell(0, 2, diff).click()
  await expect(cell(0, 2, diff)).toHaveAttribute('aria-label', 'Price, changed from 1.50 to 1.75')
  await expect(outputAnnouncer(page)).toContainText('1 row, 1 column selected')
  // At the minimum width, leave room for the new value or its ellipsis. Escape restores the full change.
  const changedPrice = cell(0, 2, diff), priceHeader = diff.getByRole('columnheader', { name: /^Price/ })
  const priceBox = await priceHeader.boundingBox(), priceY = priceBox.y + priceBox.height / 2
  const arrow = changedPrice.locator(gridPart.changeArrow), newPrice = changedPrice.locator(gridPart.changedNewValue)
  await expect(arrow).toBeVisible()
  await page.mouse.move(priceBox.x + priceBox.width - 1, priceY)
  await expect(matching(diff, gridPart.borderHover)).toHaveCount(1)
  await page.mouse.down()
  await page.mouse.move(priceBox.x, priceY, { steps: 5 })
  await expect(changedPrice).toHaveCSS('width', '32px')
  await expect(arrow).toBeHidden()
  await expect(newPrice).toHaveText('1.75')
  await expect(newPrice).toHaveCSS('text-overflow', 'ellipsis')
  expect(await widthOf(newPrice)).toBeGreaterThanOrEqual(18)
  await expect(changedPrice).toHaveAttribute('aria-label', 'Price, changed from 1.50 to 1.75')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(() => widthOf(priceHeader)).toBeCloseTo(priceBox.width, 0)
  await expect(arrow).toBeVisible()
  // Changes only and back, each answer held: no control of the toolbar moves while the rows are compared again, or after.
  const controlPlaces = await comparisonControls(diffTools)
  for (const checked of ['true', 'false']) {
    await writeFile(join(control, 'hold', 'results.diff'), '')
    await moreResultsTools(page).click()
    const changesOnly = resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'Changes Only', exact: true })
    await changesOnly.click()
    await moreResultsTools(page).click()
    await expect(changesOnly).toHaveAttribute('aria-checked', checked)
    await page.keyboard.press('Escape')
    await expect(resultsToolsMenu(page)).toHaveCount(0)
    expect(await comparisonControls(diffTools)).toEqual(controlPlaces)
    await rm(join(control, 'hold', 'results.diff'))
    await expect(diff.getByRole('rowheader')).toHaveCount(checked === 'true' ? 4 : 5)
    expect(await comparisonControls(diffTools)).toEqual(controlPlaces)
  }
  // Nor does pressing Exact text or a kind, whose words turn bold.
  for (const name of ['Exact text', /^1 removed/]) {
    const pressed = diffTools.getByRole('button', { name, exact: true })
    if (!await pressed.isVisible()) continue
    for (const state of ['true', 'false']) {
      await pressed.click()
      await expect(pressed).toHaveAttribute('aria-pressed', state)
      await expect.poll(() => comparisonControls(diffTools)).toEqual(controlPlaces)
    }
  }
  await expect(diff.getByRole('rowheader')).toHaveCount(5)
  // Just too narrow for the chips' words (past what Match gives up first), and just wide enough: a kind, a move to the next
  // difference, and Changes only and back after it change the position beside the arrows, and neither fold the words nor bring
  // them back. Pressed without the pointer, which would scroll a toolbar wider than its pane.
  await setComparisonToolsWidth(page, 2400)
  await expect.poll(() => comparisonToolsNeed(diffTools)).toBeGreaterThan(0)
  const toolsNeed = await comparisonToolsNeed(diffTools), diffPosition = diffTools.getByRole('group', { name: 'Differences', exact: true })
  const pressTool = name => diffTools.getByRole('button', { name, exact: true }).dispatchEvent('click')
  for (const [width, fold] of [[toolsNeed - 30, 'chips'], [toolsNeed + 2, '']]) {
    await setComparisonToolsWidth(page, width)
    await expect.poll(() => comparisonToolsFold(diffTools)).toBe(fold)
    const places = await comparisonControls(diffTools)
    for (const rows of [1, 5]) {
      await pressTool('1 changed')
      await expect(diff.getByRole('rowheader')).toHaveCount(rows)
      await expect.poll(() => comparisonControls(diffTools)).toEqual(places)
    }
    await pressTool('Next Difference')
    await expect(diffPosition).toContainText(/Change \d of 3/)
    await expect.poll(() => comparisonControls(diffTools)).toEqual(places)
    for (const [rows, count] of [['Changes only', 4], ['All rows', 5]]) {
      await pressTool(rows)
      await expect(diff.getByRole('rowheader')).toHaveCount(count)
      await expect.poll(() => comparisonControls(diffTools)).toEqual(places)
    }
  }
  await setComparisonToolsWidth(page, undefined)
  await cell(0, 2, diff).click()
  // Exact text and Layout are the first controls ComparisonToolbar folds into ⋯ on a narrow pane (Linux 1024x768 has wider fonts).
  const oneRowButton = diffTools.getByRole('button', { name: 'One row', exact: true })
  const exactButton = diffTools.getByRole('button', { name: 'Exact text', exact: true })
  const layoutFolded = !(await oneRowButton.isVisible())
  const exactFolded = !(await exactButton.isVisible())
  if (!layoutFolded) await expect(oneRowButton).toHaveAttribute('aria-pressed', 'true')
  if (!exactFolded) await expect(exactButton).toHaveAttribute('aria-pressed', 'false')
  if (layoutFolded || exactFolded) {
    await moreResultsTools(page).click()
    if (layoutFolded) await expect(resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'One Row per Entry', exact: true })).toHaveAttribute('aria-checked', 'true')
    if (exactFolded) await expect(resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'Exact Text', exact: true })).toHaveAttribute('aria-checked', 'false')
    await page.keyboard.press('Escape')
    await expect(resultsToolsMenu(page)).toHaveCount(0)
  }
  if (!layoutFolded) {
    await diffTools.getByRole('button', { name: 'Two rows', exact: true }).click()
  } else {
    await moreResultsTools(page).click()
    await resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'One Row per Entry', exact: true }).click()
  }
  await expect(cell(5, 0, diff)).toHaveText('5')
  const twoRowsButton = diffTools.getByRole('button', { name: 'Two rows', exact: true })
  if (await twoRowsButton.isVisible()) {
    await expect(twoRowsButton).toHaveAttribute('aria-pressed', 'true')
  } else {
    await moreResultsTools(page).click()
    await expect(resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'One Row per Entry', exact: true })).toHaveAttribute('aria-checked', 'false')
    await page.keyboard.press('Escape')
    await expect(resultsToolsMenu(page)).toHaveCount(0)
  }
  await expect(outputAnnouncer(page)).toContainText('Comparison updated: matched by ItemId, 1 changed, 1 added, 1 removed.')
  for (const name of ['ItemId', 'Name', 'Price']) await expect(diff.getByRole('columnheader', { name: new RegExp(`^${name}`) })).toHaveCount(1)
  for (const name of ['Change', 'R1', 'R2', 'Old row', 'New row']) await expect(diff.getByRole('columnheader', { name: new RegExp(`^${name}`) })).toHaveCount(0)
  // The row-number corner and the three data columns.
  await expect(diff.getByRole('columnheader')).toHaveCount(4)
  const diffRows = () => Promise.all([0, 1, 2, 3, 4, 5].map(row => Promise.all([0, 1, 2].map(column => cell(row, column, diff).textContent()))))
  expect(await diffRows()).toEqual([
    ['1', 'apple', '1.50'],
    ['1', 'apple', '1.75'],
    ['2', 'PEAR', '2.00'],
    ['3', 'plum', '3.00'],
    ['4', 'fig', '4.00'],
    ['5', 'kiwi', '5.00']
  ])
  // The gutter: each row's mark and its number in its own input (the old one's on a − row), its name on the row's header
  // and in the tooltip. Both halves of the changed entry name both rows.
  const gutters = [
    ['\u22121', 'Changed, old values; row 1 in Result 1, row 1 in Result 2'],
    ['+1', 'Changed, new values; row 1 in Result 1, row 1 in Result 2'],
    ['2', 'Unchanged; row 2 in Result 1, row 2 in Result 2'],
    ['\u22123', 'Removed; row 3 in Result 1'],
    ['3', 'Unchanged; row 4 in Result 1, row 3 in Result 2'],
    ['+4', 'Added; row 4 in Result 2']
  ]
  for (const [row, [drawn, name]] of gutters.entries()) {
    await expect(diff.locator(`[aria-rowindex="${row + 2}"] ${gridPart.rowHeader}`)).toHaveText(name)
    await expect(diff.locator(`${gridPart.rowNumber}[title^="${name}"]`)).toHaveText(drawn)
  }
  await expect(diff.locator(gridPart.diffMark).filter({ hasText: /^[\u2212+]$/ })).toHaveCount(4)
  // The changed entry's halves are not added and removed rows: only their changed values are coloured, struck through on
  // the old half and bold on the new; the removed and added rows keep a wash over every cell, and unchanged rows none.
  await expect(diff.locator(gridPart.removedRow)).toHaveCount(1)
  await expect(diff.locator(gridPart.addedRow)).toHaveCount(1)
  await expect(diff.locator(gridPart.changedOldRow)).toHaveCount(1)
  await expect(diff.locator(gridPart.changedNewRow)).toHaveCount(1)
  await expect(diff.locator(gridPart.changedCell)).toHaveCount(2)
  const transparent = 'rgba(0, 0, 0, 0)'
  const fill = locator => locator.evaluate(element => getComputedStyle(element).backgroundColor)
  const look = locator => locator.evaluate(element => { const style = getComputedStyle(element); return { weight: style.fontWeight, line: style.textDecorationLine } })
  expect(await fill(cell(0, 2, diff))).toBe(await tokenColor('resultsGrid.diffChangedRemovedBackground'))
  expect(await fill(cell(1, 2, diff))).toBe(await tokenColor('resultsGrid.diffChangedAddedBackground'))
  expect(await look(cell(0, 2, diff))).toEqual({ weight: '400', line: 'line-through' })
  expect(await look(cell(1, 2, diff))).toEqual({ weight: '600', line: 'none' })
  for (const [row, column] of [[0, 0], [1, 1], [2, 0], [4, 2]]) expect(await fill(cell(row, column, diff)), `${row}, ${column}`).toBe(transparent)
  for (const column of [0, 1, 2]) expect(await fill(cell(3, column, diff))).toBe(await tokenColor('resultsGrid.diffRemovedBackground'))
  for (const column of [0, 1, 2]) expect(await fill(cell(5, column, diff))).toBe(await tokenColor('resultsGrid.diffAddedBackground'))
  await expect(cell(0, 2, diff).and(diff.locator(gridPart.changedCell))).toHaveCount(1)
  await expect(cell(1, 2, diff).and(diff.locator(gridPart.changedCell))).toHaveCount(1)
  await expect(cell(2, 1, diff).and(diff.locator(gridPart.softCell))).toHaveCount(1)
  await expect(strip('Result 3')).toContainText('Result 1 \u2192 Result 2, rows matched by ItemId: 1 changed row, 1 added row, 1 removed row, 2 unchanged.')
  await expect(page.getByText('Differences: Result 1 \u2192 Result 2', { exact: true })).toBeVisible()
  // The active cell names a changed value by its column and its half's value for screen readers.
  await cell(0, 2, diff).click()
  await expect(cell(0, 2, diff)).toHaveAttribute('aria-label', 'Price, old value 1.50')
  await cell(1, 2, diff).click()
  await expect(cell(1, 2, diff)).toHaveAttribute('aria-label', 'Price, new value 1.75')
  // Where the features meet, nothing hides the diff's colour: the selection, a highlight and a search match are layers
  // over it, in that order from the top.
  const changedTint = await tokenColor('resultsGrid.diffChangedAddedBackground')
  expect(await fill(cell(1, 2, diff))).toBe(changedTint)
  await expect.poll(() => layers(cell(1, 2, diff))).toContain(await tokenColor('resultsGrid.selectionOverlay'))
  // Row 3 can sit at the grid's bottom edge (the comparison toolbar takes room): a click brings it into view first, as
  // the grid scrolling to a right-clicked row's active cell closes the menu it opened.
  await cell(3, 1, diff).click()
  await cell(3, 1, diff).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Highlight', exact: true }).click()
  await page.getByRole('menu', { name: 'Highlight', exact: true }).getByRole('menuitem', { name: 'Blue', exact: true }).click()
  const highlightedRemoved = diff.locator(gridPart.highlightedRow).and(diff.locator(gridPart.removedRow))
  await expect(highlightedRemoved).toHaveCount(1)
  const blue = await tokenColor('resultsGrid.highlightBlueBackground')
  await expect.poll(() => layers(cell(3, 0, diff))).toContain(blue)
  expect(await fill(cell(3, 0, diff))).toBe(await tokenColor('resultsGrid.diffRemovedBackground'))
  // The highlighted, selected removed row: both layers, the selection's first (on top).
  const selectionLayers = [await tokenColor('resultsGrid.selectionOverlay'), await tokenColor('resultsGrid.inactiveSelectionOverlay')]
  const removedLayers = await layers(cell(3, 1, diff))
  const selectedAt = Math.max(...selectionLayers.map(color => removedLayers.indexOf(color)))
  expect(selectedAt, removedLayers).toBeGreaterThanOrEqual(0)
  expect(selectedAt).toBeLessThan(removedLayers.indexOf(blue))
  expect(await fill(cell(3, 1, diff))).toBe(await tokenColor('resultsGrid.diffRemovedBackground'))
  await searchBox.click()
  await page.keyboard.type('1.75')
  const changedMatch = cell(1, 2, diff).and(diff.locator(gridPart.searchMatch))
  await expect(changedMatch).toHaveCount(1)
  await expect.poll(() => layers(changedMatch)).toContain(await tokenColor('resultsGrid.hitOverlay'))
  expect(await fill(changedMatch)).toBe(changedTint)
  // Both themes, for review: the changed values, a highlighted and selected removed row, and a search match.
  await cell(3, 1, diff).click()
  for (const mode of ['dark', 'light']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => fill(cell(1, 2, diff))).toBe(await tokenColor('resultsGrid.diffChangedAddedBackground'))
    await diff.screenshot({ path: resolve('artifacts', `results-compare-${mode}.png`) })
  }
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await searchBox.click()
  await searchBox.press('Escape')
  await cell(3, 1, diff).click()
  await cell(3, 1, diff).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Highlight', exact: true }).click()
  await page.getByRole('menu', { name: 'Highlight', exact: true }).getByRole('menuitem', { name: 'Clear All Highlights', exact: true }).click()
  await expect(diff.locator(gridPart.highlightedRow)).toHaveCount(0)
  // Moving between differences: Alt+F5 and Alt+Shift+F5 in the grid step through its change units (the changed price on
  // the + half, the removed row, the added row), wrapping round; the live region and the toolbar say "Change n of 3", and
  // an added or removed row is selected whole. The toolbar's buttons and the grid's menu do the same. The overview strip
  // marks where the changes are while the grid shows all of the comparison's rows; under a chip the counts are the view's.
  const nav = diffTools.getByRole('group', { name: 'Differences', exact: true }), spoken = outputAnnouncer(page)
  const activeAt = (row, column) => expect(cell(row, column, diff).and(diff.locator(gridPart.activeCell))).toHaveCount(1)
  await expect(nav).toContainText('3 changes')
  await cell(0, 0, diff).click()
  await page.keyboard.press('Alt+F5')
  await expect(spoken).toContainText('Change 1 of 3')
  await activeAt(1, 2)
  await page.keyboard.press('Alt+F5')
  await expect(spoken).toContainText('Change 2 of 3')
  await activeAt(3, 0)
  await expect(diff.locator(`[aria-rowindex="5"] ${gridPart.selectedCell}`)).toHaveCount(3)
  await page.keyboard.press('Alt+F5')
  await expect(spoken).toContainText('Change 3 of 3')
  await activeAt(5, 0)
  await page.keyboard.press('Alt+F5')
  await expect(spoken).toContainText('Change 1 of 3')
  await activeAt(1, 2)
  await expect(nav).toContainText('Change 1 of 3')
  await page.keyboard.press('Alt+Shift+F5')
  await expect(spoken).toContainText('Change 3 of 3')
  await activeAt(5, 0)
  await nav.getByRole('button', { name: 'Previous Difference', exact: true }).click()
  await expect(spoken).toContainText('Change 2 of 3')
  await activeAt(3, 0)
  await cell(2, 0, diff).click()
  await cell(2, 0, diff).click({ button: 'right' })
  await expect(outputMenu.getByRole('menuitem', { name: 'Go to Possible Match', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await outputMenu.getByRole('menuitem', { name: 'Go to Next Difference', exact: true }).click()
  await activeAt(3, 0)
  await expect(diff).toBeFocused()
  const overview = diff.locator(gridPart.overview)
  await expect(overview).toBeVisible()
  await expect(overview).toHaveAttribute('aria-hidden', 'true')
  await expect(overview.locator(gridPart.overviewMark)).toHaveCount(3)
  await diffTools.getByRole('button', { name: '1 added', exact: true }).click()
  await expect(diff.getByRole('rowheader')).toHaveCount(1)
  await expect(overview).toBeHidden()
  await cell(0, 0, diff).click()
  await page.keyboard.press('Alt+F5')
  await expect(spoken).toContainText('Change 1 of 1 shown')
  await expect(nav).toContainText('Change 1 of 1 shown')
  await diffTools.getByRole('button', { name: '1 added', exact: true }).click()
  await expect(diff.getByRole('rowheader')).toHaveCount(6)
  await expect(overview).toBeVisible()
  console.log('Results checks: Alt+F5 and Alt+Shift+F5, the comparison toolbar and the grid menu step through its differences, wrapping, saying "Change n of m" (of those shown under a chip); the overview strip marks them over the comparison\'s own rows.')
  console.log('Results checks: Compare with Previous Result adds a diff of the two results one row per entry, a changed value drawn old struck through then new; Two rows replaces it in place, aligned by their key, with changed, soft, added and removed rows marked, its marker and row numbers in the gutter rather than columns; highlights, search matches and the selection lie over its colours without hiding them.')

  // 14g. The Compare popover: on Result 1's grid it offers the other Table, Result 2 (never the comparison), as the old
  // side with Result 1 as the new. With one target it shows no list, only the two sides, and says nothing that does not
  // apply. Escape closes it and gives the focus back to the grid; the toolbar's Compare opens and closes it. Swapped, it is
  // the comparison the run has, so Show It goes to it and the popover closes; opened again it offers that choice again, and
  // the other way round makes a second one, whose strip links to its inputs and reads one closed once it is closed.
  await cell(0, 0, grid('Result 1')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Compare', exact: true })
  await expect(picker).toBeVisible()
  // At the top right of Result 1's grid (opened from its menu).
  const [gridBox, openBox] = [await grid('Result 1').boundingBox(), await picker.boundingBox()]
  expect(openBox.y, JSON.stringify({ gridBox, openBox })).toBeGreaterThanOrEqual(gridBox.y)
  expect(openBox.x + openBox.width, JSON.stringify({ gridBox, openBox })).toBeLessThanOrEqual(gridBox.x + gridBox.width)
  await expect(picker.getByRole('radio')).toHaveCount(0)
  await expect(picker.getByRole('group', { name: 'Old side' })).toContainText('Result 2')
  await expect(picker.getByRole('group', { name: 'New side' })).toContainText('Result 1')
  await expect(picker).not.toContainText('Not compared')
  await expect(picker).not.toContainText('sorted or filtered')
  await expect(picker.getByRole('button', { name: 'Compare', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(grid('Result 1')).toBeFocused()
  // The toolbar folds Compare into ⋯ when it is narrow (a CI runner's window can be), so the window is made wide enough.
  await resize(1440, 800)
  const compareTool = resultsToolbar(page).getByRole('button', { name: 'Compare Results', exact: true })
  // A hidden window unmounts its result tools. Restore must recreate Compare in its enabled state.
  // Restore native focus as well so subsequent Monaco input reaches this query.
  await focusQueryWindow(application, page)
  await expect(compareTool).toBeEnabled()
  await withHiddenWindow(application, page, async () => {
    await expect(resultsToolbar(page)).toHaveCount(0)
    await expect(compareTool).toHaveCount(0)
  })
  await focusQueryWindow(application, page)
  await expect(compareTool).toBeEnabled()
  await compareTool.click()
  await expect(picker).toBeVisible()
  await expect(compareTool).toHaveAttribute('aria-expanded', 'true')
  // Under the button, inside the window; Escape gives the focus back to the button.
  const [toolBox, pickerBox] = [await compareTool.boundingBox(), await picker.boundingBox()]
  expect(pickerBox.y, JSON.stringify({ toolBox, pickerBox })).toBeGreaterThanOrEqual(toolBox.y + toolBox.height)
  expect(pickerBox.x + pickerBox.width, JSON.stringify({ toolBox, pickerBox })).toBeLessThanOrEqual(toolBox.x + toolBox.width + 1)
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(compareTool).toBeFocused()
  await compareTool.click()
  await expect(picker).toBeVisible()
  await compareTool.click()
  await expect(picker).toHaveCount(0)
  await expect(compareTool).toHaveAttribute('aria-expanded', 'false')
  await resize(...fullSize)
  await cell(0, 0, grid('Result 1')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  await picker.getByRole('button', { name: 'Swap Old and New' }).click()
  await expect(picker.getByRole('group', { name: 'Old side' })).toContainText('Result 1')
  await picker.getByRole('button', { name: 'Show It', exact: true }).click()
  await expect(diff).toBeFocused()
  await expect(picker).toHaveCount(0)
  // Opened again on Result 1 it offers the last choice made there: swapped, Show It.
  await cell(0, 0, grid('Result 1')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  await expect(picker.getByRole('group', { name: 'Old side' })).toContainText('Result 1')
  await expect(picker.getByRole('button', { name: 'Show It', exact: true })).toBeVisible()
  await picker.getByRole('button', { name: 'Swap Old and New' }).click()
  await expect(picker.getByRole('group', { name: 'Old side' })).toContainText('Result 2')
  // Enter on Exact text compares, as in a form with one button.
  await picker.getByRole('checkbox', { name: 'Exact text' }).press('Enter')
  const second = grid('Result 4')
  await expect(second).toBeFocused()
  await expect(picker).toHaveCount(0)
  await expect(page.getByText('Differences: Result 2 → Result 1', { exact: true })).toBeVisible()
  // Result 3's ⇄ goes to the comparison the run has the other way round (Result 4) rather than making another one.
  await diffTools.getByRole('button', { name: 'Swap Sides', exact: true }).click()
  await expect(second).toBeFocused()
  await expect(page.getByText('Differences: Result 1 → Result 2', { exact: true })).toBeVisible()
  // The comparison toolbar folds Exact text, Layout, Rows and Match into ⋯ when narrow (a CI runner's window can be), so
  // the window is wide enough for them until 14i is done.
  await resize(1440, 800)
  // Result 3's Exact text replaces it in place, renamed for it.
  await diffTools.getByRole('button', { name: 'Exact text', exact: true }).click()
  await expect(diffTools.getByRole('button', { name: 'Exact text', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Differences: Result 1 → Result 2 (exact text)', { exact: true })).toBeVisible()
  await expect(diff.getByRole('columnheader')).toHaveCount(4)
  await expect(strip('Result 4')).toContainText('Result 2 → Result 1, rows matched by ItemId:')
  await strip('Result 4').getByRole('button', { name: 'Result 2', exact: true }).click()
  await expect(grid('Result 2')).toBeFocused()
  await cell(0, 0, grid('Result 2')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Close Just This Result', exact: true }).click()
  await expect(strip('Result 4')).toContainText('Result 2 (closed) → Result 1')
  await expect(strip('Result 4').getByRole('button', { name: 'Result 2', exact: true })).toHaveCount(0)
  await expect(strip('Result 4').getByRole('button', { name: 'Result 1', exact: true })).toHaveCount(1)
  // With an input closed, each toolbar control that runs the comparison again is unavailable and says why (D10); the open
  // side still links to its input.
  const secondTools = comparisonTools(page, 'Result 4')
  await expect(secondTools.getByRole('group', { name: 'Sides' })).toContainText('Result 2 (closed)')
  for (const name of ['Swap Sides', 'One row', 'Two rows', 'Exact text']) {
    await expect(secondTools.getByRole('button', { name, exact: true })).toHaveAttribute('aria-disabled', 'true')
    await expect(secondTools.getByRole('button', { name, exact: true })).toHaveAttribute('title', /unavailable because Result 2 is closed$/)
  }
  await secondTools.getByRole('button', { name: 'Result 1', exact: true }).click()
  await expect(grid('Result 1')).toBeFocused()
  console.log('Results checks: the Compare popover offers the other Table only, says only what applies, closes on Escape giving the focus back, opens and closes from the toolbar, shows a comparison the run has and makes a new one that takes the focus as it closes, offers the last choice again, and its strip links to its inputs and reads a closed one closed; the comparison toolbar swaps onto the pair the run has, applies Exact text in place, and is unavailable while an input is closed.')

  // 14h. Results with no column unique in both (repeated rows, NULLs) compare by whole rows: Compare counts each side's
  // rows as the grid does, and Compare makes the comparison instead of saying the results could not be compared.
  // The stack can finish revealing Result 1 on the next frame. A real key supersedes that focus
  // request, while a programmatic textbox.focus() alone could lose focus again before typing.
  await page.keyboard.press('F6')
  await expect(textbox()).toBeFocused()
  await run('SELECT high, name FROM Values -- DIFF_WHOLE_ROWS_FIXTURE')
  await expect(cell(3, 1, grid('Result 2'))).toHaveText('online')
  await expect(outputAnnouncer(page)).toContainText('Query executed successfully. 2 result sets, 8 rows.')
  await cell(0, 0, grid('Result 1')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  await expect(picker.getByRole('group', { name: 'Old side' })).toHaveText(/Result 2\s*4 rows$/)
  await expect(picker.getByRole('group', { name: 'New side' })).toHaveText(/Result 1\s*4 rows$/)
  await picker.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(picker).toHaveCount(0)
  await expect(grid('Result 3')).toBeFocused()
  await expect(strip('Result 3')).toContainText('Result 2 → Result 1, whole rows matched: 0 changed rows, 1 added row, 1 removed row, 3 unchanged.')
  await expect(outputAnnouncer(page)).toContainText('Comparison ready: matched by whole rows, 0 changed, 1 added, 1 removed.')
  console.log('Results checks: results with no shared unique column compare by whole rows from Compare, which counts each side by its stored rows.')

  // 14i. The comparison's Rows, chips, match menu and live region: Changes only leaves the unchanged rows out, naming the
  // rows left out on the row header after the dashed rule; a chip shows only its kind; the match menu (keyboard only)
  // matches by row position, then by a key column, and the pair remembers it when it is compared again.
  const wholeTools = comparisonTools(page, 'Result 3'), whole = grid('Result 3')
  await expect(wholeTools.getByRole('button', { name: 'All rows', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await wholeTools.getByRole('button', { name: 'Changes only', exact: true }).click()
  await expect(wholeTools.getByRole('button', { name: 'Changes only', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(outputAnnouncer(page)).toContainText('Comparison updated: matched by whole rows, 0 changed, 1 added, 1 removed.')
  await expect(whole.getByRole('rowheader')).toHaveCount(2)
  await expect(whole.getByRole('rowheader', { name: /unchanged rows? hidden/ }).first()).toBeAttached()
  await expect(wholeTools).toContainText('3 unchanged (3 hidden)')
  // A chip shows only its kind's rows, and says so by being pressed; a chip with no rows is unavailable.
  await expect(wholeTools.getByRole('button', { name: '0 changed', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await wholeTools.getByRole('button', { name: '1 added', exact: true }).click()
  await expect(wholeTools.getByRole('button', { name: '1 added', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(whole.getByRole('rowheader')).toHaveCount(1)
  await expect(whole.getByRole('rowheader').first()).toHaveAccessibleName(/^Added;/)
  await wholeTools.getByRole('button', { name: '1 added', exact: true }).click()
  await expect(whole.getByRole('rowheader')).toHaveCount(2)
  // The match menu, by keyboard: Row position.
  const matchTool = wholeTools.getByRole('button', { name: /^Match rows/ })
  await expect(matchTool).toHaveText('Automatic: whole rows')
  await matchTool.focus()
  await page.keyboard.press('Enter')
  const matchMenu = page.getByRole('dialog', { name: 'Match rows by', exact: true })
  await expect(matchMenu).toBeVisible()
  await expect(matchMenu.getByRole('radio', { name: /^Automatic/ })).toBeFocused()
  await expect(matchMenu.getByRole('listbox', { name: 'Key columns' })).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('ArrowDown')
  await expect(matchMenu.getByRole('radio', { name: /^Row position/ })).toBeChecked()
  await matchMenu.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(matchMenu).toHaveCount(0)
  await expect(wholeTools.getByRole('button', { name: /^Match rows/ })).toHaveText('Row position')
  await expect(wholeTools.getByRole('button', { name: /^Match rows/ })).toBeFocused()
  await expect(outputAnnouncer(page)).toContainText('Comparison updated: matched by position')
  // A key column, ticked with Space in the checklist.
  await page.keyboard.press('Enter')
  await expect(matchMenu).toBeVisible()
  await matchMenu.getByRole('radio', { name: /^Key columns/ }).check()
  const keyList = matchMenu.getByRole('listbox', { name: 'Key columns' })
  await keyList.focus()
  await page.keyboard.press('Space')
  await expect(keyList.getByRole('option', { name: /^high/ })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Enter')
  await expect(matchMenu).toHaveCount(0)
  await expect(wholeTools.getByRole('button', { name: 'Match rows by key columns: high' })).toHaveText('high')
  await expect(outputAnnouncer(page)).toContainText('Comparison updated: matched by high')
  // Go to Possible Match: matched by high, the removed row (high 8) looks like the added offline row, its key changed (? in
  // both row headers); the grid's menu on one selects the other, whole, and gives the grid the focus.
  const rowOf = async header => Number(await header.evaluate(element => element.closest('[aria-rowindex]').getAttribute('aria-rowindex'))) - 2
  const lookAlike = whole.getByRole('rowheader', { name: /^Removed.*possible match with row/ }), partner = whole.getByRole('rowheader', { name: /^Added.*possible match with row/ })
  await expect(lookAlike).toHaveCount(1)
  await expect(partner).toHaveCount(1)
  const [from, to] = [await rowOf(lookAlike), await rowOf(partner)]
  await cell(from, 0, whole).click()
  await cell(from, 0, whole).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Go to Possible Match', exact: true }).click()
  await expect(cell(to, 0, whole).and(whole.locator(gridPart.activeCell))).toHaveCount(1)
  await expect(whole.locator(`[aria-rowindex="${to + 2}"] ${gridPart.selectedCell}`)).toHaveCount(2)
  await expect(whole).toBeFocused()
  // Closed and compared again, the pair matches by its remembered key column, and the popover says so. The click first
  // settles the grid's focus, which would otherwise close the menu the right-click opens.
  await cell(0, 0, whole).click()
  await expect(whole).toBeFocused()
  await cell(0, 0, whole).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Close Just This Result', exact: true }).click()
  await expect(grid('Result 3')).toHaveCount(0)
  await cell(0, 0, grid('Result 1')).click({ button: 'right' })
  await outputMenu.getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  await expect(picker).toContainText('Match rows by: ⚷ high (remembered)')
  await picker.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(picker).toHaveCount(0)
  await expect(grid('Result 4')).toBeFocused()
  await expect(comparisonTools(page, 'Result 4').getByRole('button', { name: 'Match rows by key columns: high' })).toHaveText('high')
  await resize(...fullSize)
  console.log('Results checks: a comparison Changes only leaves its unchanged rows out and names them after the dashed rule, a chip shows only its kind, the match menu matches by row position and by a key column from the keyboard, the live region says each change, and the pair remembers its key column.')

  // 15. Panes and tabs: F6 goes to the results and back; Ctrl+R hides and shows them keeping scroll, selection and a
  // resized column; a tab switch restores all three.
  await run('-- varia-fake: sets=W1*2000')
  await expect(cell(0, 1)).toHaveText(w1(0)[1])
  // F6 into a fresh grid lands on its first cell, the current cell: screen readers hear it, Ctrl+C copies it, and the
  // grid's focus ring shows above its sticky headers.
  await textbox().focus()
  await page.keyboard.press('F6')
  await expect(grid()).toBeFocused()
  await expect.poll(async () => { const state = await active(); return [state.resolved, state.row, state.column, state.selected] }).toEqual([true, 0, 0, 'true'])
  await setClipboard('')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(w1(0)[0])
  await expect.poll(focusRingPixels).toBeGreaterThan(100)
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => { const state = await active(); return [state.row, state.column] }).toEqual([1, 0])
  let idBox
  await expect.poll(async () => { const now = JSON.stringify(await header('id').boundingBox()), same = now === idBox; idBox = now; return same }, { intervals: [100] }).toBe(true)
  idBox = JSON.parse(idBox)
  await page.mouse.move(idBox.x + idBox.width - 1, idBox.y + idBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(idBox.x + idBox.width + 39, idBox.y + idBox.height / 2, { steps: 4 })
  await page.mouse.up()
  const resized = idBox.width + 40
  await expect.poll(() => widthOf(header('id'))).toBeCloseTo(resized, 0)
  await cell(0, 0).click()
  for (let press = 0; press < 3; press++) await page.keyboard.press('PageDown')
  const scrollTop = () => scroller().evaluate(element => element.scrollTop)
  const kept = await settled(), keptTop = await scrollTop()
  expect(kept.row).toBeGreaterThan(0)
  expect(keptTop).toBeGreaterThan(0)
  await textbox().focus()
  await page.keyboard.press('F6')
  await expect(grid()).toBeFocused()
  await page.keyboard.press('F6')
  await expect(textbox()).toBeFocused()
  // Ctrl+R keeps the selected view, scroll and column sizing even when a grid remounts.
  const checkRestore = async () => {
    await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
    await expect(outputViews(page).getByRole('tab', { selected: true })).toHaveCount(1)
    await expect.poll(scrollTop).toBe(keptTop)
    await expect.poll(active).toMatchObject({ row: kept.row, column: kept.column, selected: 'true' })
    await expect.poll(() => widthOf(header('id'))).toBeCloseTo(resized, 0)
  }
  await page.keyboard.press('Control+R')
  await expect(outputPane(page)).toHaveCount(0)
  await expect(showOutput(page)).toBeVisible()
  await page.keyboard.press('Control+R')
  await checkRestore()
  await expect(showOutput(page)).toHaveCount(0)
  // Dispatch both shortcuts in one frame. React can batch them or detach and recreate the old grid.
  const rapidToggle = () => textbox().evaluate(async element => {
    const press = () => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', ctrlKey: true, bubbles: true, cancelable: true }))
    const hide = !press()
    await Promise.resolve()
    return hide && !press()
  })
  await textbox().focus()
  expect(await rapidToggle()).toBe(true)
  await checkRestore()
  await expect.poll(async () => { const [first, last] = await visibleRows(); return first <= kept.row + 1 && last >= kept.row + 1 }).toBe(true)
  // The pane's live region reads out only what happens while a tab is shown: switching tabs repeats no sentence.
  const liveRegion = outputAnnouncer(page)
  await page.keyboard.press('Control+N')
  await expect(queryTabs()).toHaveCount(2)
  await expect(liveRegion).toHaveText('')
  await queryTabs().first().click()
  await expect(liveRegion).toHaveText('')
  await expect.poll(scrollTop).toBe(keptTop)
  expect(await active()).toMatchObject({ row: kept.row, column: kept.column, selected: 'true' })
  await expect.poll(() => widthOf(header('id'))).toBeCloseTo(resized, 0)
  // Press a real cell immediately after another rapid toggle, at its previous viewport coordinates.
  const [firstVisible, lastVisible] = await visibleRows()
  expect(firstVisible).toBeGreaterThan(1)
  const hitRow = Math.min(firstVisible + 1, lastVisible - 1)
  const hit = await cell(hitRow, 1).boundingBox()
  await textbox().focus()
  expect(await rapidToggle()).toBe(true)
  await expect(grid()).toBeVisible()
  await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2)
  await expect.poll(active).toMatchObject({ row: hitRow, column: 1, selected: 'true' })
  await expect.poll(scrollTop).toBe(keptTop)
  // A press on the grid's scroll bar leaves the focus on the grid, so the arrow keys move a cell screen readers hear. The
  // bar is pressed where it shows once the dock has laid the pane out (a classic bar; an overlay one takes no width).
  const scrollBar = () => scroller().evaluate(element => {
    const box = element.getBoundingClientRect(), width = element.offsetWidth - element.clientWidth
    const x = box.left + element.clientWidth + width / 2, y = box.top + element.clientHeight * 0.75
    return { x, y, width, shown: width === 0 || document.elementFromPoint(x, y) === element }
  })
  await expect.poll(async () => (await scrollBar()).shown).toBe(true)
  const bar = await scrollBar()
  if (bar.width > 0) {
    await textbox().focus()
    await page.mouse.click(bar.x, bar.y)
    await expect(grid()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect.poll(async () => (await active()).resolved).toBe(true)
    await expect(grid()).toBeFocused()
  }
  // The focus ring closes on every side: beside Object Explorer, and in a group with a divider at its right or bottom edge.
  const wholeRing = { left: 2, right: 2, top: 2, bottom: 2 }
  const command = async title => {
    await page.keyboard.press('F1')
    await page.keyboard.type(title)
    await expect(quickInputActive(page)).toContainText(title)
    await page.keyboard.press('Enter')
    await expect(quickInput(page)).toHaveCount(0)
  }
  const ringShown = async () => {
    // Focus from the keyboard, with two editors on screen while the groups are split.
    await page.keyboard.press('Shift')
    await grid().focus()
    await page.keyboard.press('ArrowDown')
    await expect(grid()).toBeFocused()
    await expect.poll(() => focusRingSides(page, grid())).toEqual(wholeRing)
  }
  await ringShown()
  for (const split of ['Split Editor Right', 'Split Editor Down']) {
    await queryTabs().nth(1).click()
    await command(split)
    await expect(editorGroups(page)).toHaveCount(2)
    await queryTabs().first().click()
    await ringShown()
    await command('Join All Editor Groups')
    await expect(editorGroups(page)).toHaveCount(1)
  }
  await queryTabs().first().click()
  console.log('Results checks: the grid\'s focus ring closes on all four sides beside Object Explorer and at the dividers between editor groups.')
  console.log('Results checks: F6 goes to the results and back; Ctrl+R and tab switches keep scroll, selection and column widths.')

  // 11 (continued). A backend crash makes the shown results unavailable, without a page error.
  await writeFile(join(control, 'crash-next'), '')
  await queryTabs().nth(1).click()
  if (!(await server().inputValue())) await server().selectOption({ index: 1 })
  await typeSql('SELECT 1;')
  await page.keyboard.press('F5')
  await expect.poll(() => errorMessagesText(page), { timeout: 30000 }).toContain('The SQL backend stopped')
  await queryTabs().first().click()
  await expect(page.locator(gridPart.overlay)).toHaveText('These results are no longer available because the SQL backend stopped.', { timeout: 30000 })
  // Nothing is left to save.
  await textbox().focus()
  await page.keyboard.press('F1')
  await page.keyboard.type('save results as')
  await expect(quickInputActive(page)).toContainText('Save Results As')
  await expect(quickInputActive(page)).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toHaveCount(0)
  console.log('Results checks: a backend crash marks the shown results unavailable, and Save Results As is disabled.')

  // 17. At a small window the output toolbar, the grid's strip and the status bar stay inside it.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 700))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1024)
  await queryTabs().nth(1).click()
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await lostServerRows(page).getByRole('button', { name: /^Reconnect/ }).click()
  await expect(server().locator('option:checked')).toHaveText(resultsServerLabel)
  await expect(server().locator('option:checked')).not.toBeDisabled()
  // Reconnect deliberately reveals and focuses Explorer on its next frame; wait for that before focusing the editor.
  await expect(explorerTree(page)).toBeFocused()
  // A cancelled run keeps the rows it read, marked incomplete in the grid's strip.
  await run('-- varia-fake: sets=W1*200000@20000', { running: true })
  await expect(cell(0, 0)).toHaveText('0')
  // More rows arrive while hidden. Their indicator names this query, and Enter returns to its selected view.
  const queryName = await activeDocumentName(page)
  await page.keyboard.press('Control+R')
  await expect(showOutput(page)).toHaveAccessibleName(`Output Hidden. Show Output for ${queryName}, new output`)
  await expect(outputPane(page)).toHaveCount(0)
  await showOutput(page).press('Enter')
  await expect(outputTab(/^Results/)).toBeFocused()
  await expect(showOutput(page)).toHaveCount(0)
  // While the server takes its time to stop, the button and the status line say the press was taken, in the same place.
  await writeFile(join(control, 'hold', 'query.cancel'), '')
  const cancelBox = await queryBarButton(page, 'Cancel').boundingBox()
  await queryBarButton(page, 'Cancel').press('Enter')
  const canceling = queryBarButton(page, 'Canceling…')
  await expect(canceling).toHaveAttribute('aria-disabled', 'true')
  await expect(canceling).toBeFocused()
  expect(await canceling.boundingBox()).toEqual(cancelBox)
  await expect(status()).toContainText(/^Canceling… · /)
  await rm(join(control, 'hold', 'query.cancel'))
  await expect(status()).toContainText(/^Canceled · /)
  await outputTab(/^Results/).click()
  await expect(strip()).toContainText('Canceled. These are the rows read before that.')
  // A grid holds only its rows: the strip (a status, here with no Retry) is outside the table structure.
  await expect(grid().locator('[role="status"], button')).toHaveCount(0)
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  for (const locator of [outputToolbar(page), strip(), statusBar(page)]) {
    const box = await locator.boundingBox()
    expect(box.x).toBeGreaterThanOrEqual(-1)
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)
  }
  await page.screenshot({ path: resolve('artifacts', 'results-small.png') })
  // Both Cancel actions remain available in the progress overlay without moving the grid.
  await run('-- varia-fake: sets=W1*5000')
  await writeFile(join(control, 'hold', 'results.export'), '')
  await writeFile(join(control, 'hold', 'results.copy'), '')
  await choose(join(saveDir, 'Quarterly revenue by region and product category for the board 2026-10-10.csv'))
  await cell(0, 0).click()
  await page.keyboard.press('Control+S')
  const gridBeforeProgress = await grid().boundingBox()
  await openOutputProgress(page)
  const strips = jobProgress(page)
  await expect(strips).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(outputProgress(page)).toHaveCount(0)
  await grid().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+C')
  await openOutputProgress(page)
  await expect(strips).toHaveCount(2)
  expect(await grid().boundingBox()).toEqual(gridBeforeProgress)
  const cancelSave = strips.getByRole('button', { name: /^Cancel Saving / })
  const cancelCopy = strips.getByRole('button', { name: /^Cancel Copying Result 1/ })
  await expect(cancelSave).toBeVisible()
  await expect(cancelCopy).toBeVisible()
  for (const locator of [...await outputToolbar(page).locator(':scope > *').filter({ visible: true }).all(), cancelSave, cancelCopy]) {
    const box = await locator.boundingBox()
    expect(box.x).toBeGreaterThanOrEqual(-1)
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
  }
  await expect(outputProgress(page)).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: resolve('artifacts', 'results-small-jobs.png') })
  await rm(join(control, 'hold', 'results.copy'))
  await rm(join(control, 'hold', 'results.export'))
  await expect(strips).toHaveCount(0, { timeout: 30000 })
  // A long server name is cut short in the query status bar, whole in its tooltip; its other segments keep their size
  // inside the bar, as the backend status, the editor's segments and the memory indicator do in the IDE status bar, and
  // the page never scrolls.
  const longServer = 'sqlprod-analytics-warehouse-cluster-01.' + 'reporting-'.repeat(10) + 'corp.contoso.com\\INSTANCE01,1433'
  await toolbarButton(page, 'Connect').click()
  const { window: longWin, dialog: longDialog } = await connectDialogWindow(application)
  await longDialog.getByLabel('Server Name', { exact: true }).fill(longServer)
  await longDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(longWin, longDialog)
  await server().selectOption({ label: longServer })
  await run('-- varia-fake: sets=W1*10 memory=0.5')
  await expect(memoryUsage(page, 'results')).toHaveText('128 MB / 256 MB')
  await expect(queryStatus(page)).toHaveAttribute('title', new RegExp(`^${longServer.replace(/[\\.]/g, '\\$&')}( \\(\\d+\\.\\d+\\))? \\| \\S`))
  expect(await page.evaluate(([part, facts]) => {
    const fits = bar => { const box = bar.getBoundingClientRect(); return [...bar.querySelectorAll(':scope > *, ' + part.querySegment)].every(child => { const rect = child.getBoundingClientRect(); return rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5 }) }
    const server = document.querySelector(facts.server), database = document.querySelector(facts.database)
    return {
      fits: fits(document.querySelector(part.statusBar)) && fits(document.querySelector(part.queryStatus)), rows: !!document.querySelector(facts.rows),
      overflow: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight, cut: server.scrollWidth > server.clientWidth,
      // The server gives way before the database, which stays whole while the server can shrink.
      database: database.scrollWidth <= database.clientWidth
    }
  }, [part, queryFacts])).toEqual({ fits: true, rows: false, overflow: false, cut: true, database: true })
  await page.screenshot({ path: resolve('artifacts', 'results-small-status.png') })
  // Script As requests held in the backend keep Cancel and the start of their text: the editor's segments give way,
  // no segment covers another, and the text keeps a gap from the backend status even when it fills its segment (two
  // requests), so the two do not read as one phrase.
  await writeFile(join(control, 'hold', 'scripting.script'), '')
  const ordersPath = [longServer, 'Databases', 'AppData', 'Tables', 'dbo.Orders']
  await expandExplorerPath(page, ...ordersPath.slice(0, -1))
  const contextMenu = name => page.getByRole('menu', { name, exact: true })
  const scriptOrders = async (verb, destination) => {
    await (await explorerRow(page, ...ordersPath)).click({ button: 'right', force: true })
    await contextMenu('Object Explorer').getByRole('menuitem', { name: 'Script Table as', exact: true }).click({ force: true })
    await contextMenu('Script Table as').getByRole('menuitem', { name: verb, exact: true }).click({ force: true })
    await contextMenu(verb).getByRole('menuitem', { name: destination, exact: true }).click({ force: true })
  }
  const statusLayout = () => page.evaluate(part => {
    const bar = document.querySelector(part.statusBar), box = bar.getBoundingClientRect()
    const parts = { backend: bar.firstElementChild, cancel: bar.querySelector('button[aria-label="Cancel Scripting"]'), place: bar.querySelector(part.editorStatus), memory: bar.querySelector(part.memory) }
    const boxes = Object.entries(parts).map(([name, element]) => [name, element.getBoundingClientRect()])
    const overlaps = boxes.flatMap(([name, a], i) => boxes.slice(i + 1).filter(([, b]) => a.left < b.right - 0.5 && b.left < a.right - 0.5).map(([other]) => name + '/' + other))
    const text = bar.querySelector(part.statusSegmentText).getBoundingClientRect(), gap = text.left - parts.backend.getBoundingClientRect().right
    return {
      overlaps, inside: boxes.every(([, rect]) => rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5),
      text: text.width >= 40, gap: gap >= 8 || gap, placeShown: parts.place.getBoundingClientRect().width >= 40
    }
  }, part)
  await scriptOrders('CREATE To', 'Clipboard')
  const cancelScripting = page.getByRole('button', { name: 'Cancel Scripting', exact: true })
  await expect(cancelScripting).toBeVisible()
  expect(await statusLayout()).toEqual({ overlaps: [], inside: true, text: true, gap: true, placeShown: true })
  await statusBar(page).screenshot({ path: resolve('artifacts', 'results-small-scripting.png') })
  await scriptOrders('DROP To', 'New Query Editor Window')
  await expect(statusSegment(page).locator(part.statusSegmentMore)).toHaveText('(+1 more)')
  expect(await statusLayout()).toEqual({ overlaps: [], inside: true, text: true, gap: true, placeShown: true })
  await statusBar(page).screenshot({ path: resolve('artifacts', 'results-small-scripting-2.png') })
  await rm(join(control, 'hold', 'scripting.script'))
  await expect(cancelScripting).toHaveCount(0)
  expect(failures).toEqual([])
  console.log('Results checks passed: streaming, a million rows past the scroll cap, wide results, stacked sets, ARIA, selection and copy, resizing, Save Results As, values in their own tabs, Messages, lifecycle, memory, the menu, styling, F6, Ctrl+R, tabs and a small window.')

  // Part B: a real SQL Server through the Release backend. The first rows of a million show within a second while the
  // script still runs; Cancel keeps them and Ctrl+End reaches the last; Save Results As writes every one as CSV; a copy
  // of 100,000 rows matches the server's rows; a FOR XML PATH value opens in its own tab; and a SQL error sits between
  // the messages printed around it.
  if (process.env.VARIA_TEST_SQL_SERVER) {
    await application.close().catch(() => {})
    const liveProfile = await mkdtemp(resolve('artifacts', 'results-live-profile-')), liveSaves = await mkdtemp(resolve('artifacts', 'results-live-save-'))
    cleanups.push(() => rm(liveProfile, { recursive: true, force: true }), () => rm(liveSaves, { recursive: true, force: true }))
    const liveEnv = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: liveProfile }
    delete liveEnv.ELECTRON_RUN_AS_NODE
    application = await electron.launch({ args: ['.'], env: liveEnv, chromiumSandbox: process.getuid?.() !== 0 })
    child = application.process()
    child.stderr?.on('data', chunk => { for (const line of chunk.toString().split(/\r?\n/)) if (line.startsWith('Results close prompt: ')) console.error(line) })
    page = await application.firstWindow()
    page.setDefaultTimeout(30000)
    page.on('pageerror', error => failures.push(error.message))
    await pinStackedResults(page)
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
    await application.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (...args) => {
        const { title, buttons } = args.at(-1)
        if (title !== 'Unsaved query') process.stderr.write('Results close prompt: ' + JSON.stringify({ title, buttons }) + '\n')
        return { response: 1, checkboxChecked: false }
      }
    })
    await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
    await connectLive(application, page, expect)
    // Open the session and wait for its grid before sizing output for the timed run.
    await run('SELECT 1 AS warm;')
    await expect(cell(0, 0)).toHaveText('1')
    await enlargeOutput(page)
    await checkClientStatistics(page, expect, run, true, application)
    const liveText = n => liveRow(n).map(value => value ?? 'NULL')
    // Row 1 painted, timed in the page from just before F5 (a poll from here would add its own interval). The server holds
    // a part-filled packet until the batch ends, so RAISERROR WITH NOWAIT sends the last rows before the wait.
    await typeSql(`${liveRowsSql(1_000_000)}\nRAISERROR(N'All rows sent.', 0, 1) WITH NOWAIT;\nWAITFOR DELAY '00:05:00';`)
    await page.evaluate(({ first, cell, grid }) => {
      window.__variaLiveFirst = new Promise(done => {
        const started = performance.now()
        const check = () => {
          const element = document.querySelector(grid + ' ' + cell)
          if (element?.textContent === first) done(performance.now() - started)
          else if (performance.now() - started < 30000) requestAnimationFrame(check)
          else done(Infinity)
        }
        requestAnimationFrame(check)
      })
    }, { first: liveText(1)[1], cell: gridCellSelector(0, 1), grid: `${part.activeEditorGroup} ${gridPart.root}` })
    await page.keyboard.press('F5')
    const firstRows = await page.evaluate(() => window.__variaLiveFirst)
    console.log(`Results live: the first rows of a million painted ${Math.round(firstRows)} ms after F5.`)
    expect(firstRows).toBeLessThan(1000)
    await expect(status()).toContainText(/^Executing · /)
    const rowsRead = async () => Number((await status().textContent()).match(/· ([\d,]+) rows?/)?.[1].replaceAll(',', '') ?? 0)
    await expect.poll(rowsRead, { timeout: 120000 }).toBe(1_000_000)
    await expect(status()).toContainText(/^Executing · /)
    await page.screenshot({ path: resolve('artifacts', 'results-live.png') })
    await queryBarButton(page, 'Cancel').click()
    await expect(status()).toContainText(/^Canceled · /, { timeout: 30000 })
    await outputTab(/^Results/).click()
    await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 1,000,000 rows, 8 columns')
    await cell(0, 0).click()
    await page.keyboard.press('Control+End')
    await page.keyboard.press('Home')
    await expect.poll(async () => (await active()).text, { timeout: 30000 }).toBe(liveText(1_000_000)[0])
    expect(await active()).toMatchObject({ row: 999_999, column: 0, selected: 'true' })
    // The set ended before the cancel, so it saves whole: a header row (Include column headers when saving the results, on
    // by default) and a million rows, as the server sent them.
    const csvPath = join(liveSaves, 'million.csv')
    await application.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, csvPath)
    await page.keyboard.press('Control+S')
    await expect(jobNotice(page)).toHaveText('Saved 1,000,000 rows to million.csv.', { timeout: 120000 })
    const saved = await readFile(csvPath)
    let lines = 0
    for (let index = saved.indexOf(10); index !== -1; index = saved.indexOf(10, index + 1)) lines++
    expect(lines).toBe(1_000_001)
    const csvLine = values => values.map(csvField).join(',') + '\r\n'
    expect(saved.subarray(0, 4096).toString('utf8').startsWith('\uFEFF' + csvLine(liveColumns) + csvLine(liveRow(1)))).toBe(true)
    expect(saved.subarray(saved.lastIndexOf(10, saved.length - 2) + 1).toString('utf8')).toBe(csvLine(liveRow(1_000_000)))
    // Copy: every row, in order, as the server sent them.
    await run(liveRowsSql(100_000))
    await expect(grid()).toHaveAttribute('aria-label', 'Result 1 of 1, 100,000 rows, 8 columns')
    await cell(0, 0).click()
    await page.keyboard.press('Control+A')
    await setClipboard('')
    await page.keyboard.press('Control+C')
    const copied = () => application.evaluate(async ({ clipboard }, separator) => {
      const lines = (await clipboard.readText()).split(separator)
      return { count: lines.length, first: lines[0], last: lines.at(-1) }
    }, eol)
    await expect.poll(async () => (await copied()).count, { timeout: 60000 }).toBe(100_000)
    expect(await copied()).toEqual({ count: 100_000, first: tsv([liveText(1)]), last: tsv([liveText(100_000)]) })
    // FOR XML PATH arrives as rows of about 2,000 characters; the grid shows one link, which opens the whole value.
    await run(`SELECT TOP (200) name, object_id FROM sys.all_objects ORDER BY object_id FOR XML PATH('o'), ROOT('objects');`)
    await expect(matching(cell(0, 0), gridPart.linkCell)).toHaveCount(1)
    await cell(0, 0).click()
    await expect(cellPreview(page)).toBeVisible()
    await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
    await expect(queryTabs().filter({ hasText: 'XML_F52E2B61-18A1-11d1-B105-00805F49916B1.xml' })).toHaveAttribute('aria-selected', 'true')
    const xml = await editorText()
    expect(xml.startsWith('<objects>\n  <o>\n    <name>')).toBe(true)
    expect(xml.endsWith('</objects>')).toBe(true)
    expect(xml.split('<o>').length - 1).toBe(200)
    await page.keyboard.press('Control+W')
    await expect(queryTabs()).toHaveCount(1)
    await cellPreview(page).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
    await expect(cellPreview(page)).toHaveCount(0)
    // A statement's error is reported in place, between the messages before and after it; the run keeps its (empty) set
    // on Results, and the Messages strip opens under it.
    await run(`PRINT 'before';\nSELECT 1/0 AS boom;\nPRINT 'after';`)
    await expect(status()).toContainText(/^Completed with errors · /)
    await expect(outputTab(/^Results/)).toHaveAttribute('aria-selected', 'true')
    await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(() => errorMessagesText(page)).toContain('Msg 8134, Level 16, State 1, Line 2')
    // Full Messages tab renders all lines including Completion time (the compact 4-line strip virtualizes below its fold).
    await outputTab(/^Messages/).click()
    await expect(messageLines(page).filter({ hasText: /Completion[\s\u00a0]+time:/ })).toBeVisible()
    const messages = await messageLines(page).evaluateAll((items, error) => items
      .map(item => ({ top: Number.parseFloat(item.style.top) || 0, kind: item.matches(error) || !!item.querySelector(error) ? 'error' : 'info', text: (item.textContent ?? '').replaceAll('\u00a0', ' ') }))
      .sort((a, b) => a.top - b.top)
      .map(({ kind, text }) => [kind, text]), part.errorMessage)
    expect(messages.slice(0, 4)).toEqual([['info', 'before'], ['error', 'Msg 8134, Level 16, State 1, Line 2'], ['error', 'Divide by zero error encountered.'], ['info', 'after']])
    expect(messages.at(-1)[1]).toMatch(/^Completion time: \d{4}-\d\d-\d\dT/)
    // Memory: Close Results in one tab races the summary of a 1,000-set run in another. The summary takes its figure
    // before it is serialized, so the close's fall can arrive first; the indicator must still end on what the backend
    // holds, which the next summary (SELECT 1) reports.
    const memory = memoryIndicator(page)
    const shown = () => memoryUsage(page, 'results').textContent()
    const wideColumns = Array.from({ length: 30 }, (_, c) => `${c + 1} AS [c${String(c + 1).padStart(3, '0')}_${'x'.repeat(110)}]`).join(', ')
    const thousandSets = `SET NOCOUNT ON; DECLARE @i int = 0; WHILE @i < 1000 BEGIN SELECT ${wideColumns}; WAITFOR DELAY '00:00:00.002'; SET @i += 1; END`
    await page.evaluate(() => {
      const client = window.__variaResults, race = window.__variaRace = { log: [], fired: false, trigger: undefined }
      client.onMemory(report => race.log.push(['event', report.seq, report.usedBytes]))
      const applySummary = client.applySummary.bind(client)
      client.applySummary = summary => { race.log.push(['summary', summary.budget.seq, summary.budget.usedBytes, summary.resultSets.length]); return applySummary(summary) }
    })
    let raced = 0
    for (let attempt = 1; attempt <= 3 && raced === 0; attempt++) {
      await queryTabs().first().click()
      await run('SELECT TOP (200000) a.name AS n1, b.name AS n2 FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b;')
      await expect(memory).toBeVisible()
      if (await queryTabs().count() < 2) {
        await page.keyboard.press('Control+N')
        await expect(queryTabs()).toHaveCount(2)
        if (!(await server().inputValue())) await server().selectOption({ index: 1 })
      } else await queryTabs().nth(1).click()
      await typeSql(thousandSets)
      // The trigger listens to the run's own events, ahead of the results view.
      await page.evaluate(() => {
        const client = window.__variaResults, race = window.__variaRace
        Object.assign(race, { log: [], fired: false, trigger: undefined })
        client.onQueryEvent = (queryId, listener) => {
          delete client.onQueryEvent
          client.onQueryEvent(queryId, event => {
            if (event.type !== 'resultSet.closed' || event.descriptor.index !== 999 || race.fired || !race.trigger) return
            race.fired = true
            race.log.push(['close'])
            race.trigger()
          })
          return client.onQueryEvent(queryId, listener)
        }
      })
      await page.keyboard.press('F5')
      await expect(status()).toContainText(/^Executing · /)
      // Close Results for tab 1 from the palette; Enter goes the moment tab 2's last set closes.
      await queryTabs().first().click()
      await page.keyboard.press('F1')
      await page.keyboard.type('close results')
      await expect(quickInputActive(page)).toContainText('Query: Close Results')
      await page.evaluate(() => {
        const input = document.activeElement
        window.__variaRace.trigger = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
      })
      await page.waitForFunction(() => window.__variaRace.log.some(entry => entry[0] === 'summary' && entry[3] === 1000), null, { timeout: 120000 })
      if (!(await page.evaluate(() => window.__variaRace.fired))) await page.keyboard.press('Enter')
      await expect(quickInput(page)).toHaveCount(0)
      await page.waitForTimeout(1500)
      const log = await page.evaluate(() => window.__variaRace.log)
      const summaryAt = log.findIndex(entry => entry[0] === 'summary' && entry[3] === 1000), summarySeq = log[summaryAt][1]
      // The race happened when the close's report, newer than the summary, arrived before it.
      if (log.slice(0, summaryAt).some(entry => entry[0] === 'event' && entry[1] > summarySeq)) raced++
      const afterRace = await shown()
      await run('SELECT 1 AS truth;')
      const truth = await shown()
      console.log(`Results live: attempt ${attempt}, ${raced ? 'the close overtook the summary' : 'no overtaking'}; shown ${afterRace}, held ${truth} (${log.map(entry => entry.join(' ')).join(', ')}).`)
      expect(afterRace).toBe(truth)
    }
    if (!raced) console.log('Results live: Close Results never overtook the 1,000-set summary in 3 attempts; the ordering was not exercised on this machine.')
    await queryTabs().nth(1).click()
    await page.keyboard.press('Control+W')
    await expect(queryTabs()).toHaveCount(1)
    // Results can publish completion before the query service releases its execution reservation.
    await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
    expect(failures).toEqual([])
    console.log('Results live checks passed: rows show while a million stream, Cancel keeps them, Save Results As and Copy match the server, FOR XML opens in a tab, errors keep their order, and the memory indicator survives a close racing a summary.')
  }
} catch (error) {
  await page.screenshot({ path: resolve('artifacts', 'results-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await application.close().catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
  for (const cleanup of cleanups) await cleanup().catch(() => {})
}
