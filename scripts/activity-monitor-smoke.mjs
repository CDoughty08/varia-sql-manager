// The Activity Monitor document in the real app on the fake backend's activity source (tests/fixtures/backend.mjs,
// workbench mode): with no server connected it opens the Connect dialog and then the monitor; it opens from Object
// Explorer's server menu, the View menu, the palette and the toolbar, one tab per connection, and takes the whole document area (the query keeps its own output size);
// its tiles fill after two samples and two charts are open (all eight may be); Sessions shows the sessions probe's rows in the results grid and its filters, funnels and sort reach the backend; Blocking and Active Expensive Queries show its other tables; Resource Waits and Data File I/O show the resources probe's tables and their chips reach the backend; and a failed sample keeps them and says why; Pause stops sampling and Resume starts it again; the
// interval and the chart window reach the live layer; a tab switch pauses it while hidden and keeps its choices; the
// panes, Split View and F6 work; the header, tiles and panes fit common window sizes; a login without server state gets
// the permission message and its GRANT statement; a lost backend reports it and reconnecting with another account
// leaves the original monitor stopped; an explicitly opened monitor uses the new account; Shift+Esc and closing the tab end its subscription. Screenshots in Dark and Light. With
// VARIA_TEST_SQL_SERVER set, a second run on the Release backend opens the monitor on that server: the real overview
// probe fills the tiles, and Pause stops it.
import { electron, expect, within } from './fixtures/smoke.mjs'
import {
  backendReady, bufferPoolGrid, bufferPoolSurface, chartTable, chartTooltip, connectDialogWindow, documentActions, documentContent, documentFrame, documentTab, documentTabs, documentTitle, explorerTree, gridCell, gridCellSelector, gridPart, inspectorTab, livePill, memoryClerksGrid, outputPane, pane, quickInput, serverRows, staleBadge, submitConnect, tempdbFilesGrid, tempdbMemoryTools, tempdbSessionsGrid, tileCaptions, tileCharts, tileValues, toolbarButton, seeToast
} from './fixtures/ui.mjs'
import { chooseExplorerMenuItem } from './fixtures/explorer-tree.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseCalls } from './fixtures/call-log.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'activity-profile-'))
const control = await mkdtemp(resolve('artifacts', 'activity-control-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
let step = 'launch'
let app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error(`Activity Monitor suite timed out during: ${step}.`); app.process()?.kill(); process.exit(1) }, 420_000)
let page = await app.firstWindow()
const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
page.setDefaultTimeout(15000)
/** Resizes the window itself (not an emulated viewport), so container queries and the panes' measure see real sizes. */
async function size(width, height) {
  const display = await app.evaluate(({ BrowserWindow, screen }, [w, h]) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setContentSize(w, h)
    return screen.getDisplayMatching(window.getBounds()).size
  }, [width, height])
  const inner = () => page.evaluate(() => [window.innerWidth, window.innerHeight])
  if (width < display.width && height < display.height) return expect.poll(inner).toEqual([width, height])
  // X11 keeps a window inside its screen (Linux CI's 1600 x 1000 xvfb screen left 1599 x 999), while Windows lets it grow
  // past its 1024 x 768 display: a size the display cannot hold settles at most a few pixels inside it.
  const near = (got, wanted, limit) => got <= wanted && got >= Math.min(wanted, limit) - 8
  await expect.poll(async () => { const [w, h] = await inner(); return near(w, width, display.width) && near(h, height, display.height) }).toBe(true)
}
await size(1500, 960)
const failures = []
page.on('pageerror', error => failures.push(error.message))

const live = (method, ...args) => page.evaluate(([name, values]) => window.__variaLive[name](...values), [method, args])
const handles = async () => (await live('snapshot')).handles.filter(handle => handle.source === 'activity')
const frames = id => live('frames', id)
const viewOf = id => live('snapshot', id)
const calls = async method => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method)
const backendState = () => app.evaluate(() => globalThis.__variaTest.state())
const sleep = ms => new Promise(done => setTimeout(done, ms))
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const queryTabs = () => documentTabs(page).getByRole('tab')
// Only the active document renders, so the one frame by that name is the shown monitor's.
const monitor = () => documentFrame(page, 'Activity Monitor')
const charts = () => monitor().getByRole('region', { name: 'Charts', exact: true })
const chartTitles = () => charts().getByRole('heading', { level: 2 })
const tile = caption => monitor().getByRole('group', { name: new RegExp('^' + caption.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + ':') })
async function menu(id) {
  await app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId)
    if (!item) throw new Error('Menu item missing: ' + itemId)
    item.click()
  }, id)
}
async function connect(server, password = 'activity-smoke-password', login = 'reader') {
  const existing = await Promise.all(app.windows().map(async candidate => !candidate.isClosed() && await candidate.getByRole('dialog', { name: 'Connect', exact: true }).count().catch(() => 0)))
  if (!existing.some(Boolean)) await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
  await dialog.getByLabel('Login', { exact: true }).fill(login)
  await dialog.getByLabel('Password', { exact: true }).fill(password)
  await dialog.getByLabel('Trust server certificate', { exact: true }).check()
  await submitConnect(window, dialog)
}
/** The view's ticks stay where they are for `ms`: nothing is sampled. */
async function stays(id, ms = 800) {
  const before = (await frames(id)).ticks
  await sleep(ms)
  expect((await frames(id)).ticks).toBe(before)
}

/** Where an element sits on screen, or undefined when it is not drawn. */
const box = locator => locator.boundingBox()
/** Eight open charts: the rows reserved match the columns the grid resolved, and each plot keeps a usable height. */
async function expectAllCharts(where) {
  await expect.poll(() => charts().evaluate(element => {
    const columns = getComputedStyle(element).gridTemplateColumns.split(' ').filter(track => parseFloat(track) > 0).length
    return Number(element.style.getPropertyValue('--activity-chart-rows')) === Math.ceil(8 / columns) && columns > 0
  }), `chart rows ${where}`).toBe(true)
  await expect.poll(async () => Math.min(...await Promise.all((await charts().locator('canvas').all()).map(async canvas => (await box(canvas)).height))), `smallest of eight charts ${where}`).toBeGreaterThanOrEqual(60)
}
/** The header's pieces at the window's size: the title cut or not, whether its state reaches into the controls on their row
 *  (a narrow document puts them on a row of their own), and whether the controls pass the document's right edge. */
async function header() {
  const [title, pill, badge, actions] = await Promise.all([box(documentTitle(monitor())), box(livePill(monitor())), box(staleBadge(monitor())), box(documentActions(monitor(), 'Activity Monitor'))])
  const right = await documentContent(monitor()).evaluate(element => Math.min(element.getBoundingClientRect().right, window.innerWidth))
  return {
    titleCut: await documentTitle(monitor()).evaluate(element => element.scrollWidth > element.clientWidth + 1),
    titleWidth: Math.round(title.width), clipped: Math.round(actions.x + actions.width - right),
    overlap: actions.y >= title.y + title.height ? -1 : Math.round(Math.max(title.x + title.width, pill.x + pill.width, badge.x + badge.width) - actions.x)
  }
}
/** Resizes the window and waits for the dock to lay the monitor out at the new width (it reaches the window's right edge). */
async function fit(width, height) {
  await size(width, height)
  await expect.poll(() => monitor().evaluate(element => Math.round(element.getBoundingClientRect().right) === window.innerWidth)).toBe(true)
}
/** The tiles' captions that are cut (three lines at most, each in its tile). */
const cutCaptions = () => tileCaptions(monitor()).evaluateAll(elements => elements.filter(element => element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1).map(element => element.textContent))
/** The tiles' captions whose text reaches under their tile's chart button, or touches it. */
async function captionsUnderButtons() {
  const under = []
  for (const caption of await tileCaptions(monitor()).all()) {
    const name = await caption.textContent()
    const button = await box(monitor().getByRole('button', { name: `${name} chart`, exact: true }))
    const lines = await caption.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return [...range.getClientRects()].map(({ left, top, right, bottom }) => ({ left, top, right, bottom })) })
    if (lines.some(line => line.right > button.x - 3 && line.left < button.x + button.width && line.bottom > button.y + 1 && line.top < button.y + button.height - 1)) under.push(name)
  }
  return under
}
/** The tiles' values stand on one line, and their charts end on one. */
async function tilesLevel(where) {
  const ends = async parts => [...new Set((await parts.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().bottom))).map(Math.round))]
  for (const [what, parts] of [['values', tileValues(monitor())], ['charts', tileCharts(monitor())]]) await expect.poll(() => ends(parts), `the tiles' ${what} ${where}`).toHaveLength(1)
}
/** The tiles' values, with their units, that reach into their tile's padding. */
const valuesPastTiles = () => tileValues(monitor()).evaluateAll(elements => elements.filter(element => {
  const text = document.createRange()
  text.selectNodeContents(element)
  return text.getBoundingClientRect().right > element.getBoundingClientRect().right + 0.5
}).map(element => element.textContent))
/** Draws the UI in `family`, or in the theme's own fonts again without one. */
const uiFont = family => page.evaluate(family => family ? document.documentElement.style.setProperty('--varia-font-ui', family) : document.documentElement.style.removeProperty('--varia-font-ui'), family)
/** Linux draws the UI in DejaVu Sans when none of the theme's fonts is installed (CI's runner); Verdana, which Windows
 *  and macOS have, matches its widths within about 2 %, so this stack measures that wider face on every platform. */
const wideFont = "Verdana, 'DejaVu Sans', sans-serif"

try {
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })

  step = 'open without a connection'
  // With no server connected, the monitor asks for one, then opens on it: no query tab comes with it.
  // The first query opens after the backend is ready, so wait for it before noting the tabs.
  await expect(queryTabs()).toHaveText(['SQLQuery1.sql'])
  const before = await queryTabs().allTextContents()
  await menu('activity.open')
  await connect('activity-server')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })).toHaveCount(1)
  expect((await queryTabs().allTextContents()).filter(name => !name.includes('Activity Monitor'))).toEqual(before)
  await expect.poll(async () => (await handles()).length).toBe(1)
  await page.keyboard.press(mod + '+W')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(0)
  await expect.poll(async () => (await handles()).length).toBe(0)
  console.log('Opening without a connection passed: the Connect dialog, then the monitor on the new connection and no query tab.')

  step = 'open from Object Explorer'
  const serverRow = explorerTree(page).getByRole('treeitem').filter({ hasText: 'activity-server' }).first()
  await serverRow.click({ button: 'right' })
  await page.getByRole('menu', { name: 'Object Explorer', exact: true }).getByRole('menuitem', { name: 'Activity Monitor', exact: true }).click()
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })).toHaveCount(1)
  await expect(page.getByRole('region', { name: 'Activity Monitor', exact: true })).toBeVisible()
  // Focus goes to the monitor, so its keys (F5, F6, Shift+Esc) work at once.
  await expect(monitor().getByRole('button', { name: '% Processor Time chart', exact: true })).toBeFocused()
  await expect.poll(async () => (await handles()).length).toBe(1)
  const [{ id }] = await handles()
  const subscribed = await calls('live.subscribe')
  expect(subscribed.at(-1).params).toMatchObject({
    source: 'activity',
    args: { filters: [{ table: 'sessions', view: 'all', showSystem: false, showVaria: false }, { table: 'waitCategories', hideBenign: true }, { table: 'waitTypes', hideBenign: true }, { table: 'recentQueries', showVaria: false }, { table: 'files', fileView: 'all', latencyWarningMs: 20, latencyErrorMs: 50 }] },
    probes: [{ probe: 'activity.overview', intervalMs: 2000 }, { probe: 'activity.sessions', intervalMs: 2000 }, { probe: 'activity.resources', intervalMs: 5000 }, { probe: 'activity.queries', intervalMs: 30000, paused: true }, { probe: 'activity.memory', intervalMs: 5000, paused: true }]
  })
  // Sessions and Resource Waits show on first open, so their probes run from the start.
  expect(subscribed.at(-1).params.probes.slice(0, 3).map(probe => probe.paused)).toEqual([undefined, undefined, undefined])
  // The View menu and the palette open the same monitor: one per connection.
  await queryTabs().filter({ hasText: 'SQLQuery1' }).click()
  await expect(queryTabs().filter({ hasText: 'SQLQuery1' })).toHaveAttribute('aria-selected', 'true')
  await menu('activity.open')
  // Main sends the menu's command to the page, which can take F1 first (input outranks other tasks on a busy page); the
  // command would then close the palette, as any command run from elsewhere does. The monitor coming forward shows it ran.
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('F1')
  // Typing before the palette has focus loses the keys (a Windows CI run found no option).
  await expect(page.getByRole('combobox', { name: 'Command Palette', exact: true })).toBeFocused()
  // The monitor focuses itself once drawn, and the hidden window's throttled frame can come after F1 opened the palette,
  // which keeps focus (moving it closed the palette). A page timer set now runs after the monitor's.
  await page.evaluate(() => new Promise(done => setTimeout(done, 100)))
  await expect(page.getByRole('combobox', { name: 'Command Palette', exact: true })).toBeFocused()
  await page.keyboard.type('Activity Monitor')
  await expect(page.getByRole('option', { name: /^Tools: Activity Monitor/ }).first()).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(1)
  await toolbarButton(page, 'Activity Monitor').click()
  await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(1)
  expect(await handles()).toHaveLength(1)
  console.log('Opening passed: from the server menu, View, the palette and the toolbar, one monitor and one subscription per connection.')

  step = 'document area'
  // Activity Monitor fills the document. Only a query can request and reclaim output space.
  const queryTab = queryTabs().filter({ hasText: 'SQLQuery1' }), monitorTab = queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })
  await expect(monitorTab).toHaveAttribute('aria-selected', 'true')
  await expect(outputPane(page)).toHaveCount(0)
  await expect.poll(async () => Math.round((await box(pane(page, 'editor'))).height)).toBeGreaterThan(0)
  const filled = Math.round((await box(pane(page, 'editor'))).height)
  await queryTab.click()
  await expect(outputPane(page)).toHaveCount(0)
  await menu('window.results')
  await expect(outputPane(page)).toBeVisible()
  const resultsHeight = Math.round((await box(outputPane(page))).height)
  expect(resultsHeight).toBeGreaterThan(50)
  expect(Math.round((await box(pane(page, 'editor'))).height)).toBe(filled)
  await monitorTab.click()
  await expect(outputPane(page)).toHaveCount(0)
  await expect.poll(async () => Math.round((await box(pane(page, 'editor'))).height)).toBe(filled)
  await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('window.results').enabled)).toBe(false)
  await queryTab.click()
  await expect(outputPane(page)).toBeVisible()
  await expect.poll(async () => Math.round((await box(outputPane(page))).height)).toBe(resultsHeight)
  await monitorTab.click()
  await expect(outputPane(page)).toHaveCount(0)
  console.log('Activity Monitor fills its document. Results returns at its previous size for a query.')

  step = 'tiles'
  // Rates have a value from the second sample.
  await expect(tile('% Processor Time')).toHaveAccessibleName(/^% Processor Time: \d+(\.\d)? %/, { timeout: 10000 })
  await expect(tile('Waiting Tasks')).toHaveAccessibleName(/^Waiting Tasks: [\d.]+ tasks/)
  await expect(tile('Database I/O')).toHaveAccessibleName(/^Database I\/O: [\d.]+ MB\/s, Read latency 4 ms · Write latency 2 ms/)
  await expect(tile('Active Requests')).toHaveAccessibleName(/^Active Requests: 12, User sessions 87 · Logins 3\/s/)
  await expect(monitor().getByRole('region', { name: 'Server overview', exact: true }).getByRole('group')).toHaveCount(8)
  // SSMS's first two charts are open, and only they.
  await expect(chartTitles()).toHaveCount(2)
  await expect(chartTitles()).toHaveText(['% Processor Time', 'Waiting Tasks'])
  await expect(monitor().getByRole('button', { name: 'Waiting Tasks chart', exact: true })).toHaveAttribute('aria-pressed', 'true')
  // Every chart may be open at once: each keeps a usable plot, and the panes keep their height below them.
  const captions = ['% Processor Time', 'Waiting Tasks', 'Database I/O', 'Batch Requests/sec', 'Blocked Sessions', 'Active Requests', 'CPU Pressure', 'Memory Grants Pending']
  for (const caption of captions.slice(2)) await monitor().getByRole('button', { name: `${caption} chart`, exact: true }).click()
  await expect(chartTitles()).toHaveText(captions)
  await expectAllCharts('at 1500 x 960')
  for (const caption of [captions[0], ...captions.slice(3)]) await monitor().getByRole('button', { name: `${caption} chart`, exact: true }).click()
  await expect(chartTitles()).toHaveText(['Waiting Tasks', 'Database I/O'])
  await expect(monitor().getByRole('button', { name: '% Processor Time chart', exact: true })).toHaveAttribute('aria-pressed', 'false')
  // Tiles in one row share their lines, with a figure under the value or without, and so do the header's words.
  await tilesLevel('at 1500 x 960')
  const wordsEnd = words => words.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element.lastElementChild ?? element); return range.getBoundingClientRect().bottom })
  expect(Math.abs(await wordsEnd(livePill(monitor())) - await wordsEnd(staleBadge(monitor())))).toBeLessThan(1)
  // Blocking: the tile and the Blocking tab's badge say so, and the tile is outlined once the wait is long. No tab moves for it.
  const tabStarts = () => monitor().getByRole('tablist', { name: 'First pane', exact: true }).getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.getBoundingClientRect().left))
  const tabsBefore = await tabStarts()
  await writeFile(join(control, 'activity-blocked'), '')
  await expect(tile('Blocked Sessions')).toHaveAccessibleName(/^Blocked Sessions: 2, Longest block 41,200 ms, above its critical threshold$/)
  await expect(monitor().getByRole('tab', { name: /^Blocking 2/ }).first()).toBeVisible()
  expect(await tabStarts()).toEqual(tabsBefore)
  // The tile draws the figure whole, in seconds; its name and tooltip keep the exact one.
  await expect(tile('Blocked Sessions').getByText('41.2 s longest', { exact: true })).toBeVisible()
  await rm(join(control, 'activity-blocked'))
  await expect(tile('Blocked Sessions')).toHaveAccessibleName(/^Blocked Sessions: 0/)
  // View as table, from the chart's title row, gives several rows their room in the plot's place.
  const waitingChart = charts().locator(':scope > *').first()
  const showTable = waitingChart.getByRole('button', { name: 'View as table', exact: true })
  const plot = await box(waitingChart.getByRole('img'))
  await page.mouse.move(plot.x + plot.width - 4, plot.y + plot.height / 2)
  await expect(chartTooltip(waitingChart)).toBeVisible()
  const reading = await box(chartTooltip(waitingChart))
  expect(reading.x + reading.width).toBeLessThan((await box(showTable)).x)
  expect(reading.y + reading.height).toBeLessThan(plot.y + 8)
  await showTable.click()
  const waitingTable = chartTable(waitingChart)
  await expect.poll(async () => { const [grid, row] = await Promise.all([waitingTable.boundingBox(), gridCell(waitingTable, 0, 0).boundingBox()]); return Math.floor((grid.height - row.height) / row.height) }).toBeGreaterThanOrEqual(3)
  await waitingChart.getByRole('button', { name: 'View as chart', exact: true }).click()
  await expect(waitingTable).toHaveCount(0)
  // The fact line names what the connection reported.
  await expect(monitor().getByRole('definition').first()).toHaveText('activity-server')
  // A failed sample: the tiles keep their last values and their place, the header's Stale chip opens why, and it goes once a
  // sample succeeds.
  const staleChip = monitor().getByRole('button', { name: /^Stale/ }), tileTop = (await box(tile('Active Requests'))).y
  await writeFile(join(control, 'activity-failing'), '')
  await expect(staleChip).toBeVisible()
  await staleChip.click()
  await expect(page.getByRole('dialog', { name: 'Why the data is out of date', exact: true }).getByText('Overview: The overview waited too long for a lock and will try again.', { exact: true })).toBeVisible()
  await expect(tile('Active Requests')).toHaveAccessibleName(/^Active Requests: 12/)
  expect((await box(tile('Active Requests'))).y).toBe(tileTop)
  await rm(join(control, 'activity-failing'))
  await expect(staleChip).toHaveCount(0)
  await page.screenshot({ path: join('artifacts', 'activity-monitor-dark.png') })
  console.log('Tiles passed: values with units after two samples, two charts open, all eight open at once, and blocking tints its tile.')

  step = 'pause'
  const pickerLeft = async () => (await box(monitor().getByLabel('Refresh interval', { exact: true }))).x, pickerBefore = await pickerLeft()
  await monitor().getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(monitor().getByRole('button', { name: 'Resume', exact: true })).toBeVisible()
  await expect(livePill(monitor())).toHaveText('Paused')
  await expect.poll(async () => (await viewOf(id)).status).toBe('paused')
  // How old the figures are stays, and counts on.
  await expect(monitor().getByText(/^Updated \d+ s ago$/)).toBeVisible()
  await stays(id)
  // The sample cost and Resume label reserve room, so the pickers keep their place.
  expect(await pickerLeft()).toBe(pickerBefore)
  // Refresh Now is not offered while paused.
  await expect(monitor().getByRole('button', { name: 'Refresh Now', exact: true })).toBeDisabled()
  await monitor().getByRole('button', { name: 'Resume', exact: true }).click()
  const resumed = (await frames(id)).ticks
  await expect.poll(async () => (await frames(id)).ticks).toBeGreaterThan(resumed + 1)
  await expect(livePill(monitor())).toHaveText('Live · every 2 s')
  expect((await calls('live.update')).map(call => call.params.paused).filter(paused => paused !== undefined)).toEqual([true, false])
  console.log('Pause passed: no samples while paused, Refresh Now disabled, Resume samples again.')

  step = 'interval and window'
  await monitor().getByLabel('Refresh interval', { exact: true }).selectOption('1')
  await expect.poll(async () => (await calls('live.update')).some(call => call.params.probes?.some(probe => probe.probe === 'activity.overview' && probe.intervalMs === 1000))).toBe(true)
  await expect(livePill(monitor())).toHaveText('Live · every 1 s')
  // The chart window is one choice, a picker as the interval is.
  await monitor().getByLabel('Chart window', { exact: true }).selectOption({ label: 'Last 5 min' })
  await expect(monitor().getByLabel('Chart window', { exact: true })).toHaveValue('5')
  // A chart's name changes at most every 5 s, which is also the default wait.
  await expect(charts().locator('canvas').first()).toHaveAttribute('aria-label', /over the last 5 minutes$/, { timeout: 15000 })
  // F5 in the monitor refreshes it.
  await monitor().getByRole('button', { name: 'Waiting Tasks chart', exact: true }).focus()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await calls('live.update')).some(call => call.params.refresh === true)).toBe(true)
  console.log('Interval and window passed: 1 s reaches the overview probe, the charts show 5 minutes, and F5 refreshes.')

  step = 'tab switch'
  await page.keyboard.press(mod + '+N')
  await expect.poll(async () => (await viewOf(id)).status, { timeout: 6000 }).toBe('paused')
  expect((await viewOf(id)).pausedBy).toBe('hidden')
  await stays(id)
  await queryTabs().filter({ hasText: 'Activity Monitor' }).click()
  await expect.poll(async () => (await viewOf(id)).status).toBe('live')
  // The monitor kept its choices while another tab showed.
  await expect(chartTitles()).toHaveText(['Waiting Tasks', 'Database I/O'])
  await expect(monitor().getByLabel('Refresh interval', { exact: true })).toHaveValue('1')
  await expect(monitor().getByLabel('Chart window', { exact: true })).toHaveValue('5')
  console.log('Tab switch passed: hidden, the monitor paused; shown again, it resumed with its charts, interval and window.')

  step = 'sessions'
  // Sessions (SSMS's Processes) draws the sessions probe's rows in the results grid; system sessions and Varia's pools are
  // hidden by default.
  const sessionsGrid = monitor().getByRole('grid', { name: /^Sessions/ })
  const filters = monitor().getByRole('toolbar', { name: 'Sessions filters', exact: true })
  const columnHeader = name => sessionsGrid.locator(gridPart.columnHeader).filter({ hasText: new RegExp(`^${name}$`) })
  const loginAt = row => sessionsGrid.locator(gridCellSelector(row, 2))
  await expect(sessionsGrid).toBeVisible()
  await expect(monitor().getByText(/^3 sessions · system sessions and Varia's own hidden$/)).toBeVisible()
  await expect(sessionsGrid.getByRole('gridcell', { name: 'svc_reporting', exact: true })).toBeVisible()
  // A header sized to its name shows it whole where grids show no column types.
  await expect.poll(() => sessionsGrid.locator(gridPart.columnHeader).filter({ visible: true }).evaluateAll(headers => ({
    some: headers.length > 3, cut: headers.filter(header => !header.hasAttribute('aria-sort') && header.scrollWidth > header.clientWidth).map(header => header.textContent) }))).toEqual({ some: true, cut: [] })
  // The view segmented control goes to the backend as args: Blocked leaves the session waiting on 57.
  await filters.getByRole('radio', { name: 'Blocked', exact: true }).click()
  await expect(filters.getByRole('radio', { name: 'Blocked', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(monitor().getByText(/^1 session · 1 filter on/)).toBeVisible()
  await filters.getByRole('radio', { name: 'All', exact: true }).click()
  // The Show chips are chips too: Varia's own shows the Object Explorer pool session.
  const showVaria = filters.getByRole('group', { name: 'Show', exact: true }).getByRole('button', { name: "Varia's own", exact: true })
  await showVaria.click()
  await expect(showVaria).toHaveAttribute('aria-pressed', 'true')
  await expect(monitor().getByText(/^4 sessions · system sessions hidden$/)).toBeVisible()
  await showVaria.click()
  // Filtering out the selected session clears the selection instead of jumping to a neighbour, and clearing the filter
  // leaves nothing selected; column selection via header click and Ctrl+Space still works.
  const livePlan = filters.getByRole('button', { name: 'Live Plan', exact: true })
  const cachedPlan = filters.getByRole('button', { name: 'Cached Plan', exact: true })
  await expect(livePlan).toBeDisabled()
  await expect(cachedPlan).toBeDisabled()
  await sessionsGrid.getByRole('gridcell', { name: 'app_orders', exact: true }).click()
  await expect(livePlan).toBeEnabled()
  await expect(cachedPlan).toBeEnabled()
  // The filter box matches the text columns once typing settles.
  await filters.getByRole('searchbox', { name: 'Filter sessions', exact: true }).fill('billing')
  await expect(monitor().getByText(/^1 session · 1 filter on/)).toBeVisible()
  await expect(sessionsGrid.getByRole('gridcell', { name: 'app_billing', exact: true })).toBeVisible()
  await expect(livePlan).toBeDisabled()
  await expect(cachedPlan).toBeDisabled()
  await expect(sessionsGrid.getByRole('gridcell', { selected: true })).toHaveCount(0)
  await filters.getByRole('button', { name: 'Clear filters', exact: true }).click()
  await expect(filters.getByRole('searchbox', { name: 'Filter sessions', exact: true })).toHaveValue('')
  // A facet column's header has the results grid's funnel: its popover lists the values with their counts from the
  // facets, and OK sends the ticked values to the backend as the source's args. A column the source cannot filter has none.
  await expect(monitor().getByText(/^3 sessions/)).toBeVisible()
  await expect(livePlan).toBeDisabled()
  await expect(cachedPlan).toBeDisabled()
  await expect(sessionsGrid.getByRole('gridcell', { selected: true })).toHaveCount(0)
  // Clicking a column header and pressing Ctrl+Space both select the whole column.
  await columnHeader('Login').click({ position: { x: 8, y: 10 } })
  for (const row of [0, 1, 2]) await expect(loginAt(row)).toHaveAttribute('aria-selected', 'true')
  await sessionsGrid.getByRole('gridcell', { name: 'app_orders', exact: true }).click()
  await expect(loginAt(1)).toHaveAttribute('aria-selected', 'false')
  await page.keyboard.press('Control+Space')
  for (const row of [0, 1, 2]) await expect(loginAt(row)).toHaveAttribute('aria-selected', 'true')
  await columnHeader('Session ID').hover()
  await expect(columnHeader('Session ID').locator(gridPart.funnelButton)).toBeHidden()
  await columnHeader('Database').hover()
  await columnHeader('Database').locator(gridPart.funnelButton).click()
  const funnel = page.getByRole('dialog', { name: 'Filter Database', exact: true })
  await expect(funnel.getByRole('option', { name: 'SalesDb (2)', exact: true })).toBeChecked()
  await expect(funnel.getByRole('searchbox', { name: 'Search values', exact: true })).toBeFocused()
  await page.screenshot({ path: join('artifacts', 'activity-monitor-sessions.png') })
  await funnel.getByRole('option', { name: /^Untick all \(/ }).click()
  await funnel.getByRole('option', { name: 'BillingDb (1)', exact: true }).check()
  await funnel.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(funnel).toHaveCount(0)
  await expect(monitor().getByText(/^1 session · 1 filter on/)).toBeVisible()
  await expect(columnHeader('Database').locator(gridPart.funnelOn)).toHaveCount(1)
  await expect.poll(async () => (await calls('live.update')).some(call => JSON.stringify(call.params.args ?? {}).includes('"column":"database","values":["BillingDb"]'))).toBe(true)
  // Alt+Down (output.filterColumnValues) opens the active column's funnel, as in a results grid; Escape closes it and gives
  // the grid the focus back.
  // A rare Windows CI timeout here found the only BillingDb cell drawn but never visible: on failure, say what the grid drew.
  await sessionsGrid.getByRole('gridcell', { name: 'BillingDb', exact: true }).click().catch(async error => {
    const drawn = await sessionsGrid.evaluate((grid, { row, cell }) => ({
      scroll: [grid.scrollLeft, grid.scrollTop], rows: grid.getAttribute('aria-rowcount'),
      drawn: [...grid.querySelectorAll(row)].map(item => ({ index: item.getAttribute('aria-rowindex'), shown: item.getClientRects().length > 0, cells: [...item.querySelectorAll(cell)].map(node => `${node.getAttribute('aria-colindex')}${node.getClientRects().length > 0 ? '' : '(hidden)'}:${node.textContent}`) }))
    }), { row: gridPart.row, cell: gridPart.cell }).catch(reason => String(reason))
    console.error('Sessions grid when BillingDb could not be clicked:', JSON.stringify(drawn))
    throw error
  })
  await page.keyboard.press('Alt+ArrowDown')
  await expect(funnel.getByRole('option', { name: 'BillingDb (1)', exact: true })).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(funnel).toHaveCount(0)
  await expect(sessionsGrid).toBeFocused()
  // The grid's keys are Query Output's catalogue commands (outputGridFocus): Find in Results (Ctrl+F) moves to the pane's
  // filter box, since a live view has no Find of its own.
  await page.keyboard.press(`${mod}+F`)
  await expect(filters.getByRole('searchbox', { name: 'Filter sessions', exact: true })).toBeFocused()
  // A chosen value the facets no longer list (Blocked leaves no BillingDb row) stays listed, ticked, so it can be taken
  // off; a press outside closes the popover unchanged.
  await filters.getByRole('radio', { name: 'Blocked', exact: true }).click()
  await expect(monitor().getByText(/^0 sessions · 2 filters on/)).toBeVisible()
  await expect(monitor().getByText('No sessions match the filters.', { exact: true })).toBeVisible()
  await columnHeader('Database').hover()
  await columnHeader('Database').locator(gridPart.funnelButton).click()
  await expect(funnel.getByRole('option', { name: 'BillingDb (0)', exact: true })).toBeChecked()
  // At the line's left end: the popover covers its middle.
  await monitor().getByText(/^0 sessions · 2 filters on/).click({ position: { x: 4, y: 4 } })
  await expect(funnel).toHaveCount(0)
  await filters.getByRole('button', { name: 'Clear filters', exact: true }).click()
  await expect(monitor().getByText(/^3 sessions/)).toBeVisible()
  await expect(columnHeader('Database').locator(gridPart.funnelOn)).toHaveCount(0)
  // Unticking one value of several leaves just that one out (an excluding filter), so values the facets never listed pass.
  await columnHeader('Login').hover()
  await columnHeader('Login').locator(gridPart.funnelButton).click()
  const loginFunnel = page.getByRole('dialog', { name: 'Filter Login', exact: true })
  await loginFunnel.getByRole('option', { name: 'app_billing (1)', exact: true }).uncheck()
  await loginFunnel.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(monitor().getByText(/^2 sessions · 1 filter on/)).toBeVisible()
  await expect.poll(async () => (await calls('live.update')).some(call => (text => text.includes('"column":"login","values":["app_billing"]') && text.includes('"exclude":true'))(JSON.stringify(call.params.args ?? {})))).toBe(true)
  await filters.getByRole('button', { name: 'Clear filters', exact: true }).click()
  await expect(monitor().getByText(/^3 sessions/)).toBeVisible()
  // The toolbar keeps to one row in a pane 800 px wide (two panes side by side): its chips are dense, the Show chips are
  // chips (no raw checkboxes), and what does not fit scrolls sideways behind arrows rather than wrap.
  const rows = await filters.evaluate(element => {
    const width = element.style.width
    element.style.width = '800px'
    const shown = [...element.children].map(child => child.getBoundingClientRect()).filter(rect => rect.width > 0)
    const tops = new Set(shown.map(rect => Math.round(rect.top + rect.height / 2)))
    element.style.width = width
    return { rows: tops.size, widths: shown.map(rect => Math.round(rect.width)) }
  })
  expect(rows.rows, `Sessions toolbar rows at 800 px: ${JSON.stringify(rows.widths)}`).toBe(1)
  await expect(filters.getByRole('checkbox')).toHaveCount(0)
  // In a pane 330 px wide (a monitor split in a small window) the chosen view is whole, and the filter box, an icon there,
  // opens over the choices without moving them.
  const filterBox = filters.getByRole('searchbox', { name: 'Filter sessions', exact: true })
  await filters.evaluate(element => { element.style.width = '330px' })
  for (const view of ['Blocked', 'All']) {
    const option = filters.getByRole('radio', { name: view, exact: true })
    await option.evaluate(element => element.click())
    await expect(option).toHaveAttribute('aria-checked', 'true')
    await expect(option, `${view} in a 330 px pane`).toBeInViewport({ ratio: 0.995 })
  }
  const allAt = () => box(filters.getByRole('radio', { name: 'All', exact: true })), closed = await box(filterBox), chipAt = await allAt()
  await filterBox.focus()
  await expect.poll(async () => (await box(filterBox)).width, 'the open filter box').toBeGreaterThan(closed.width * 3)
  expect(await allAt()).toEqual(chipAt)
  await filterBox.evaluate(element => element.blur())
  await expect.poll(() => box(filterBox), 'the closed filter box').toEqual(closed)
  await filters.evaluate((element, width) => { element.style.width = width }, '')
  // The header's sort button sorts in the backend (the probe's sort), as a results grid's header does: Login ascending,
  // then descending; Query Output's context menu (the results grid's own) Clear Sort and Sort Ascending do the same.
  await columnHeader('Login').hover()
  await columnHeader('Login').locator(gridPart.sortButton).click()
  await expect(loginAt(0)).toHaveText('app_billing')
  await expect(columnHeader('Login')).toHaveAttribute('aria-sort', 'ascending')
  await expect.poll(async () => (await calls('live.update')).some(call => call.params.probes?.some(probe => probe.probe === 'activity.sessions' && probe.sort?.[0]?.column === 'login'))).toBe(true)
  await columnHeader('Login').locator(gridPart.sortButton).click()
  await expect(loginAt(0)).toHaveText('svc_reporting')
  await sessionsGrid.getByRole('gridcell', { name: 'app_orders', exact: true }).click({ button: 'right' })
  const gridMenu = page.getByRole('menu', { name: 'Query output', exact: true })
  await expect(gridMenu.getByRole('menuitem', { name: /^Copy with Headers/ })).toBeVisible()
  await gridMenu.getByRole('menuitem', { name: /^Clear Sort/ }).click()
  await expect(columnHeader('Login')).not.toHaveAttribute('aria-sort', /./)
  await expect(loginAt(0)).toHaveText('app_orders')
  await sessionsGrid.getByRole('gridcell', { name: 'app_orders', exact: true }).click({ button: 'right' })
  await gridMenu.getByRole('menuitem', { name: /^Sort Ascending/ }).click()
  await expect(loginAt(0)).toHaveText('app_billing')
  await sessionsGrid.getByRole('gridcell', { name: 'app_billing', exact: true }).click({ button: 'right' })
  await gridMenu.getByRole('menuitem', { name: /^Clear Sort/ }).click()
  await expect(loginAt(0)).toHaveText('app_orders')
  console.log('Sessions passed: rows from the sessions probe; the view and Show chips, filter box, header funnels and header sort reach the backend; the context menu sorts; Clear filters resets them.')

  step = 'blocking and active'
  // Blocking and Active Expensive Queries read the sessions probe's other tables: no new probe, no extra SQL.
  const firstTabs = monitor().getByRole('tablist', { name: 'First pane', exact: true })
  const updatesBefore = (await calls('live.update')).length
  await firstTabs.getByRole('tab', { name: /^Blocking/ }).click()
  const chains = monitor().getByRole('grid', { name: /^Blocking/ })
  await expect(chains).toBeVisible()
  await expect(monitor().getByText('No blocking: no session waits on another.', { exact: true })).toBeVisible()
  await expect(monitor().getByText(/^No blocking right now\./)).toBeVisible()
  // A chain appears with the next sample, lead blocker first, and goes when the blocking ends.
  await writeFile(join(control, 'activity-blocked'), '')
  await expect(monitor().getByText('2 sessions in blocking chains', { exact: true })).toBeVisible()
  await expect(monitor().getByText(/^No blocking right now\./)).toHaveCount(0)
  // The first columns, in view at any width: the waiter indented under its lead blocker, and its wait.
  await expect(chains.getByRole('gridcell', { name: '└─ 61', exact: true })).toBeVisible()
  await expect(chains.getByRole('gridcell', { name: 'LCK_M_S', exact: true })).toBeVisible()
  // Its order is the chains', so its header has no sort buttons; Active Expensive Queries' header sorts.
  await expect(chains.locator(gridPart.sortButton)).toHaveCount(0)
  await rm(join(control, 'activity-blocked'))
  await expect(monitor().getByText('No blocking: no session waits on another.', { exact: true })).toBeVisible()
  await firstTabs.getByRole('tab', { name: 'Active Expensive Queries', exact: true }).click()
  const active = monitor().getByRole('grid', { name: /^Active Expensive Queries/ })
  await expect(active).toBeVisible()
  await expect(monitor().getByText('2 running requests', { exact: true })).toBeVisible()
  await expect(active.getByRole('gridcell', { name: 'BillingDb', exact: true })).toBeVisible()
  await expect(active.locator(gridPart.sortButton).first()).toBeAttached()
  // A pane change sends its probe states after the live service's short debounce; two ticks later it has gone, and no
  // probe may have resumed.
  const ticksAfterPanes = (await frames(id)).ticks
  await expect.poll(async () => (await frames(id)).ticks).toBeGreaterThan(ticksAfterPanes + 1)
  expect((await calls('live.update')).slice(updatesBefore).flatMap(call => call.params.probes ?? []).filter(probe => probe.paused === false)).toEqual([])
  await firstTabs.getByRole('tab', { name: 'Sessions', exact: true }).click()
  console.log('Blocking and active passed: the chain shows with its lead blocker and goes when blocking ends, running requests list, and neither starts a probe.')

  step = 'resource waits and file io'
  // Resource Waits shows in the second pane from the start, by category with benign waits hidden. Wait Category and Wait
  // Type are the first columns, in view at any width.
  // A filter change shows with the resources probe's next sample, up to its interval (5 s) away, so those waits are longer.
  const nextSample = { timeout: 15_000 }
  const secondTabs = monitor().getByRole('tablist', { name: 'Second pane', exact: true })
  await expect(secondTabs.getByRole('tab', { name: 'Resource Waits', exact: true })).toHaveAttribute('aria-selected', 'true')
  const waitTools = monitor().getByRole('toolbar', { name: 'Resource Waits filters', exact: true })
  const categories = monitor().getByRole('grid', { name: /^Wait categories/ })
  await expect(categories.getByRole('gridcell', { name: 'Lock', exact: true })).toBeVisible()
  await expect(monitor().getByText('4 wait categories · benign waits hidden', { exact: true })).toBeVisible()
  await expect(categories.getByRole('gridcell', { name: 'Idle', exact: true })).toHaveCount(0)
  // Hide benign waits off: the backend filters the next sample, and Idle shows.
  const refreshNow = monitor().getByRole('button', { name: 'Refresh Now', exact: true })
  await waitTools.getByRole('button', { name: 'Hide benign waits', exact: true }).click()
  await expect.poll(async () => (await calls('live.update')).some(call => JSON.stringify(call.params.args ?? {}).includes('{"table":"waitTypes","hideBenign":false}'))).toBe(true)
  await refreshNow.click()
  await expect(monitor().getByText('5 wait categories', { exact: true })).toBeVisible(nextSample)
  await expect(categories.getByRole('gridcell', { name: 'Idle', exact: true })).toBeVisible(nextSample)
  // By type shows the other table of the same sample: no args change, so nothing is sent.
  const argsBefore = (await calls('live.update')).filter(call => call.params.args).length
  await waitTools.getByRole('radio', { name: 'By type', exact: true }).click()
  const types = monitor().getByRole('grid', { name: /^Wait types/ })
  await expect(types.getByRole('gridcell', { name: 'LCK_M_S', exact: true })).toBeVisible()
  await expect(monitor().getByText('5 wait types', { exact: true })).toBeVisible()
  expect((await calls('live.update')).filter(call => call.params.args).length).toBe(argsBefore)
  const hideOnUpdates = (await calls('live.update')).length
  await waitTools.getByRole('button', { name: 'Hide benign waits', exact: true }).click()
  await expect.poll(async () => (await calls('live.update')).length).toBeGreaterThan(hideOnUpdates)
  await refreshNow.click()
  await expect(monitor().getByText('4 wait types · benign waits hidden', { exact: true })).toBeVisible(nextSample)
  await expect(types.getByRole('gridcell', { name: 'SLEEP_TASK', exact: true })).toHaveCount(0, nextSample)
  await waitTools.getByRole('radio', { name: 'By category', exact: true }).click()
  await expect(monitor().getByText('4 wait categories · benign waits hidden', { exact: true })).toBeVisible()
  // Data File I/O reads the same probe, so showing it beside Resource Waits starts nothing new.
  const fileUpdates = (await calls('live.update')).length
  await firstTabs.getByRole('tab', { name: 'Data File I/O', exact: true }).click()
  const fileGrid = monitor().getByRole('grid', { name: /^Data File I\/O/ })
  await expect(fileGrid.getByRole('gridcell', { name: 'SalesDb', exact: true }).first()).toBeVisible()
  await expect(monitor().getByText('5 files · warning at 20 ms, error at 50 ms', { exact: true })).toBeVisible()
  expect((await calls('live.update')).slice(fileUpdates).flatMap(call => call.params.probes ?? []).filter(probe => probe.paused === false)).toEqual([])
  // Over threshold keeps the files the backend toned (SalesDb's log at 61.5 ms and data at 34 ms); Log keeps the logs.
  const fileTools = monitor().getByRole('toolbar', { name: 'Data File I/O filters', exact: true })
  await fileTools.getByRole('radio', { name: 'Over threshold', exact: true }).click()
  await expect.poll(async () => (await calls('live.update')).some(call => JSON.stringify(call.params.args ?? {}).includes('"fileView":"overThreshold"'))).toBe(true)
  await refreshNow.click()
  await expect(monitor().getByText('2 files · Over threshold only · warning at 20 ms, error at 50 ms', { exact: true })).toBeVisible(nextSample)
  await expect(fileGrid.getByRole('gridcell', { name: 'master', exact: true })).toHaveCount(0, nextSample)
  const overOffUpdates = (await calls('live.update')).length
  await fileTools.getByRole('radio', { name: 'All', exact: true }).click()
  await expect.poll(async () => (await calls('live.update')).length).toBeGreaterThan(overOffUpdates)
  await refreshNow.click()
  await expect(monitor().getByText('5 files · warning at 20 ms, error at 50 ms', { exact: true })).toBeVisible(nextSample)
  // Paused, a view or a threshold setting changes the args at once; while the rows predate the filter, the status line
  // counts them and says they are updating. The settings reach an open monitor.
  await monitor().getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(livePill(monitor())).toHaveText('Paused')
  await fileTools.getByRole('radio', { name: 'Log', exact: true }).click()
  await expect(monitor().getByText('5 files · Log only · warning at 20 ms, error at 50 ms · updating…', { exact: true })).toBeVisible()
  await expect.poll(async () => (await calls('live.update')).some(call => JSON.stringify(call.params.args ?? {}).includes('"fileView":"log"'))).toBe(true)
  expect(await page.evaluate(() => window.varia.updateSettings({ 'activityMonitor.fileLatencyWarningMs': 70 }))).toMatchObject({ ok: true })
  await expect(monitor().getByText('5 files · Log only · warning at 70 ms, error at 70 ms · updating…', { exact: true })).toBeVisible()
  await expect.poll(async () => (await calls('live.update')).some(call => JSON.stringify(call.params.args ?? {}).includes('"latencyWarningMs":70,"latencyErrorMs":50'))).toBe(true)
  // Resumed, the first sample has no interval: Log's rows without latencies or tones, and the line says when they come.
  await monitor().getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(monitor().getByText('2 files · Log only · warning at 70 ms, error at 70 ms · latencies and tones from the next sample', { exact: true })).toBeVisible(nextSample)
  await expect(fileGrid.getByRole('gridcell', { name: '/var/opt/mssql/data/SalesDb.mdf', exact: true })).toHaveCount(0)
  await refreshNow.click()
  await expect(monitor().getByText('2 files · Log only · warning at 70 ms, error at 70 ms', { exact: true })).toBeVisible(nextSample)
  const resetWarningUpdates = (await calls('live.update')).length
  expect(await page.evaluate(() => window.varia.updateSettings({ 'activityMonitor.fileLatencyWarningMs': null }))).toMatchObject({ ok: true })
  await expect.poll(async () => (await calls('live.update')).length).toBeGreaterThan(resetWarningUpdates)
  await refreshNow.click()
  await expect(monitor().getByText('2 files · Log only · warning at 20 ms, error at 50 ms', { exact: true })).toBeVisible(nextSample)
  const logOffUpdates = (await calls('live.update')).length
  await fileTools.getByRole('radio', { name: 'All', exact: true }).click()
  await expect.poll(async () => (await calls('live.update')).length).toBeGreaterThan(logOffUpdates)
  await refreshNow.click()
  await expect(monitor().getByText('5 files · warning at 20 ms, error at 50 ms', { exact: true })).toBeVisible(nextSample)
  await page.screenshot({ path: join('artifacts', 'activity-monitor-resources.png') })
  await firstTabs.getByRole('tab', { name: 'Sessions', exact: true }).click()
  console.log('Resource waits and file I/O passed: categories and types from one sample, Hide benign waits, the file chips and the latency settings reach the backend and say so until the next sample, a sample without rates says so, and Data File I/O starts no probe beside Resource Waits.')

  step = 'session actions'
  // Details… and Kill Process… head Query Output's menu on a session row (Sessions, Blocking, Active Expensive Queries).
  const sessionMenu = async (grid, cell) => {
    // A click selects the row first, so the menu's enablement reads that row's session.
    const target = typeof cell === 'string' ? grid.getByRole('gridcell', { name: cell, exact: true }) : cell
    await expect(target).toBeVisible()
    await target.click()
    await target.click({ button: 'right' })
    await expect(gridMenu).toBeVisible()
    return gridMenu
  }
  const tileWidth = (await box(tile('Active Requests'))).width
  await (await sessionMenu(sessionsGrid, 'app_orders')).getByRole('menuitem', { name: /^Details…/ }).click()
  const details = monitor().getByRole('dialog', { name: /^Session 57/ })
  await expect(details).toBeVisible()
  await expect(details).toBeFocused()
  // It lies over the monitor: the tiles, charts and panes stay as wide as they were.
  expect((await box(tile('Active Requests'))).width).toBe(tileWidth)
  await expect(details.getByRole('heading', { name: 'Identity and Now', exact: true })).toBeVisible()
  await expect(details.getByText('BEGIN TRAN; UPDATE dbo.Orders SET Status = 2 WHERE OrderId = 1', { exact: true })).toBeVisible()
  // A section a permission kept out says why; the others show.
  await expect(details.getByText('tempdb usage needs VIEW SERVER STATE.', { exact: true })).toBeVisible()
  await expect.poll(async () => (await calls('activity.details')).at(-1)?.params).toMatchObject({ sessionId: 57, loginTime: '2026-11-09T08:00:00.000' })
  // Waits, Transactions and Locks are card grids: Select all and Copy with Headers write them as a results grid copies.
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  const detailsGrid = name => details.getByRole('grid', { name: new RegExp(`^${name}(?:, |$)`) })
  const copyGrid = async grid => {
    await gridCell(grid, 0, 0).click()
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Control+Shift+C')
  }
  await expect(detailsGrid('Session waits')).toHaveAttribute('aria-label', /^Session waits, 1 row, 5 columns/)
  await copyGrid(detailsGrid('Session waits'))
  await expect.poll(readClipboard).toBe(['Wait type\tTasks\tWait (ms)\tMax (ms)\tSignal (ms)', 'LCK_M_S\t1\t41,200\t41,200\t0'].join(eol))
  await expect(detailsGrid('Transactions')).toHaveAttribute('aria-label', /^Transactions, 1 row, 7 columns/)
  await copyGrid(detailsGrid('Transactions'))
  await expect.poll(readClipboard).toBe(['ID\tName\tType\tState\tDatabase\tBegin time\tLog used (bytes)', '90211\tuser_transaction\treadWrite\tactive\tSalesDb\t2026-11-09 08:00:05.000\t2,048'].join(eol))
  await details.getByRole('button', { name: 'Load locks', exact: true }).click()
  await expect(detailsGrid('Locks')).toHaveAttribute('aria-label', /^Locks, 1 row, 5 columns/)
  await copyGrid(detailsGrid('Locks'))
  await expect.poll(readClipboard).toBe(['Resource\tDatabase\tMode\tStatus\tCount', 'KEY\tSalesDb\tX\tGRANT\t1'].join(eol))
  expect((await calls('activity.details')).at(-1).params.locks).toBe(true)
  // Focus goes back to the flyout, whose Escape closes it below.
  await details.focus()
  // The monitor keeps sampling under it (nonmodal), and Escape closes it, back on the session's row.
  await expect(monitor().getByText(/^3 sessions/)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(details).toHaveCount(0)
  await expect(sessionsGrid.locator('css=:scope:focus, :scope :focus')).toHaveCount(1)
  // From Active Expensive Queries: the hidden identity columns name the session.
  await firstTabs.getByRole('tab', { name: 'Active Expensive Queries', exact: true }).click()
  await (await sessionMenu(active, 'BillingDb')).getByRole('menuitem', { name: /^Details…/ }).click()
  const billing = monitor().getByRole('dialog', { name: /^Session 66/ })
  await expect(billing.getByText('app_billing', { exact: true }).first()).toBeVisible()
  await billing.getByRole('button', { name: 'Close details', exact: true }).click()
  await expect(billing).toHaveCount(0)
  // From Blocking: the lead blocker, named by its hidden identity columns, as Kill would name it.
  await writeFile(join(control, 'activity-blocked'), '')
  await firstTabs.getByRole('tab', { name: /^Blocking/ }).click()
  await expect(chains.getByRole('gridcell', { name: '└─ 61', exact: true })).toBeVisible({ timeout: 15_000 })
  await (await sessionMenu(chains, gridCell(chains, 0, 0))).getByRole('menuitem', { name: /^Details…/ }).click()
  const lead = monitor().getByRole('dialog', { name: /^Session 57/ })
  await expect(lead).toBeVisible()
  await expect.poll(async () => (await calls('activity.details')).at(-1)?.params).toMatchObject({ sessionId: 57, loginTime: '2026-11-09T08:00:00.000' })
  // Tab passes over the controls it covers, and Escape closes it from the pane under it too.
  await gridCell(chains, 0, 0).click()
  for (let stop = 0; stop < 12; stop++) {
    await page.keyboard.press('Shift+Tab')
    const [focused, over] = await Promise.all([box(monitor().locator('css=:focus')), box(lead)])
    expect(focused.x + Math.min(120, focused.width / 2), `stop ${stop} before the pane`).toBeLessThanOrEqual(focused.y + focused.height <= over.y ? Infinity : over.x + 1)
  }
  await gridCell(chains, 0, 0).click()
  await page.keyboard.press('Escape')
  await expect(lead).toHaveCount(0)
  await rm(join(control, 'activity-blocked'))
  await firstTabs.getByRole('tab', { name: 'Sessions', exact: true }).click()
  // A new live sample can retire the row while its identity is read. The action safely refuses that stale read;
  // select the same named session again until its non-mutating confirmation opens, never retrying Kill itself.
  const kill = page.getByRole('dialog', { name: 'Kill Process', exact: true })
  async function openKillDialog(grid, name) {
    let unexpectedDialog = false
    await expect(async () => {
      if (unexpectedDialog) return
      if (!await kill.isVisible()) {
        if (await page.getByRole('dialog').count()) { unexpectedDialog = true; return }
        await (await sessionMenu(grid, name)).getByRole('menuitem', { name: /^Kill Process…/ }).click()
      }
      await expect(kill).toBeVisible({ timeout: 500 })
    }).toPass({ timeout: 15_000 })
    expect(unexpectedDialog, 'no unrelated dialog while selecting the session').toBe(false)
  }

  // Kill Process asks first, naming the session, and Cancel (which has focus) kills nothing.
  await openKillDialog(sessionsGrid, 'app_billing')
  await expect(kill.getByText('Kill session 66?', { exact: true })).toBeVisible()
  await expect(kill.getByText('APP-07', { exact: true })).toBeVisible()
  await expect(kill.getByText(/rolls back, which can take as long as the work it undoes/)).toBeVisible()
  await expect(kill.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(kill).toHaveCount(0)
  expect(await calls('activity.kill')).toEqual([])
  // Without ALTER ANY CONNECTION (canKill 0 in the next sample) the confirm refuses, with the reason.
  await writeFile(join(control, 'activity-no-kill'), '')
  await openKillDialog(sessionsGrid, 'app_billing')
  await expect(kill.getByRole('alert')).toHaveText(/needs ALTER ANY CONNECTION/, { timeout: 15_000 })
  await expect(kill.getByRole('button', { name: 'Kill Process', exact: true })).toBeDisabled()
  await kill.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(await calls('activity.kill')).toEqual([])
  await rm(join(control, 'activity-no-kill'))
  // Confirmed: the backend gets the row's identity, the outcome is reported, and the session leaves Sessions.
  await openKillDialog(sessionsGrid, 'app_billing')
  await expect(kill.getByRole('button', { name: 'Kill Process', exact: true })).toBeEnabled({ timeout: 15_000 })
  await kill.getByRole('button', { name: 'Kill Process', exact: true }).click()
  await expect(kill).toHaveCount(0)
  await seeToast(page, 'Session 66 was killed.')
  expect((await calls('activity.kill')).map(call => call.params.sessions)).toEqual([[{ sessionId: 66, loginTime: '2026-11-09T08:02:00.000', hostProcessId: 6300 }]])
  await expect(monitor().getByText(/^2 sessions/)).toBeVisible()
  // Varia's own pool sessions are never offered to Kill.
  await showVaria.click()
  await expect(async () => {
    await sessionMenu(sessionsGrid, 'Varia SQL Manager - Object Explorer')
    try { await expect(gridMenu.getByRole('menuitem', { name: /^Kill Process…/ })).toBeDisabled({ timeout: 500 }) } finally { await page.keyboard.press('Escape') }
  }).toPass()
  await showVaria.click()
  console.log('Session actions passed: Details opens from Sessions and Active Expensive Queries with its sections and locks; Kill asks, cancels, refuses without permission or for Varia\'s own, and reports a kill.')

  step = 'agent job links'
  // AG-16: SQL Server Agent runs step 2 of Nightly. Its session's Agent Job cell is a link to the job's document at History;
  // the row menu's Stop Job sends AG-2's guarded stopJob with the id the program name carries.
  await writeFile(join(control, 'activity-agent-job'), '')
  // Active, a link cell's name adds ", link, press Enter to open".
  const jobLink = sessionsGrid.getByRole('gridcell', { name: /^Nightly, step 2 \(Load\)/ })
  await expect(jobLink).toBeVisible({ timeout: 15_000 })
  const jobMenu = await sessionMenu(sessionsGrid, 'NT SERVICE\\SQLSERVERAGENT')
  await expect(jobMenu.getByRole('menuitem', { name: /^Open Job/ })).toBeEnabled()
  await jobMenu.getByRole('menuitem', { name: /^Stop Job/ }).click()
  await seeToast(page, 'Stop requested for job Nightly.')
  expect((await calls('actions.execute')).filter(call => call.params.action === 'stopJob').at(-1)?.params)
    .toMatchObject({ target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: 'A1B2C3D4-0000-4000-8000-000000000001' } })
  // Another session's row offers neither.
  await sessionMenu(sessionsGrid, 'app_orders')
  await expect(gridMenu.getByRole('menuitem', { name: /^Open Job/ })).toBeDisabled()
  await page.keyboard.press('Escape')
  await jobLink.click()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(inspectorTab(documentFrame(page, 'Nightly'), 'History')).toHaveAttribute('aria-selected', 'true')
  // Back on the monitor, the link again focuses the one tab rather than opening another.
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  await jobLink.click()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close Job Properties - Nightly', exact: true }).click()
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  await rm(join(control, 'activity-agent-job'))
  await expect(jobLink).toHaveCount(0, { timeout: 15_000 })
  console.log('Agent job links passed: a job step\'s session links to its job at History, focused if open, and Stop Job sends the guarded verb with its id.')

  step = 'recent queries'
  // Recent Expensive Queries reads the query statistics probe: it resumes only while the pane shows, at its own interval.
  const queriesUpdates = (await calls('live.update')).length
  const queriesPatches = async () => (await calls('live.update')).slice(queriesUpdates).flatMap(call => call.params.probes ?? []).filter(probe => probe.probe === 'activity.queries')
  await firstTabs.getByRole('tab', { name: 'Recent Expensive Queries', exact: true }).click()
  await expect.poll(async () => (await queriesPatches()).some(probe => probe.paused === false)).toBe(true)
  const recent = monitor().getByRole('grid', { name: /^Recent Expensive Queries/ })
  await expect(recent).toBeVisible()
  await expect(monitor().getByText('3 queries by query hash · Varia\'s own hidden', { exact: true })).toBeVisible()
  // The first sample has no window: its rows go by total CPU. Query is the first column, in view at any width.
  const queryAt = row => recent.locator(gridCellSelector(row, 0))
  await expect(queryAt(0)).toHaveText(/^SELECT c\.CustomerId/)
  const rankBy = monitor().getByRole('radiogroup', { name: 'Rank by', exact: true })
  await expect(rankBy.getByRole('radio', { name: 'CPU', exact: true })).toHaveAttribute('aria-checked', 'true')
  // Refresh Now brings a sample with rates (the first has none, so every rate ties), still by CPU.
  const beforeRefresh = (await calls('live.update')).length
  await rankBy.getByRole('radio', { name: 'CPU', exact: true }).focus()
  await page.keyboard.press('F5')
  // The refresh is sent before the segment is chosen below, so it does not count as its own.
  await expect.poll(async () => (await calls('live.update')).slice(beforeRefresh).some(call => call.params.refresh === true)).toBe(true)
  // The top row's CPU rate (the third column) is blank in the first sample: it reads 96.5 only once a sample with rates is drawn.
  await expect(recent.locator(gridCellSelector(0, 2))).toHaveText('96.5')
  await expect(queryAt(0)).toHaveText(/^SELECT c\.CustomerId/)
  const rankUpdates = (await calls('live.update')).length
  // A rank segment is the table's sort, sent to the probe, which re-sorts its last sample at once: most executions first, well
  // before the 30 s probe samples again, and with no refresh.
  await rankBy.getByRole('radio', { name: 'Executions', exact: true }).click()
  await expect(rankBy.getByRole('radio', { name: 'Executions', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(rankBy.getByRole('radio', { name: 'CPU', exact: true })).toHaveAttribute('aria-checked', 'false')
  await expect.poll(async () => (await queriesPatches()).map(probe => probe.sort).filter(Boolean).at(-1)).toEqual([{ column: 'executionsPerMinute', descending: true, table: 0 }])
  await expect(queryAt(0)).toHaveText(/^UPDATE dbo\.Invoices/)
  await expect(monitor().getByText('3 queries by query hash · Varia\'s own hidden', { exact: true })).toBeVisible()
  expect((await calls('live.update')).slice(rankUpdates).some(call => call.params.refresh)).toBe(false)
  // Varia's own queries are left out until the Show chip lists them, in their place in the order; no chip or row area moves.
  const ownQueries = monitor().getByRole('tabpanel', { name: 'Recent Expensive Queries', exact: true }).getByRole('button', { name: "Varia's own", exact: true })
  const gridTop = (await recent.boundingBox()).y
  await ownQueries.click()
  await expect(ownQueries).toHaveAttribute('aria-pressed', 'true')
  await expect(monitor().getByText('4 queries by query hash', { exact: true })).toBeVisible()
  await expect(queryAt(1)).toHaveText(/^SELECT s\.session_id/)
  expect((await recent.boundingBox()).y).toBe(gridTop)
  await ownQueries.click()
  await expect(monitor().getByText('3 queries by query hash · Varia\'s own hidden', { exact: true })).toBeVisible()
  // Leaving the pane pauses the probe again: the plan cache is read only for a pane someone can see.
  await firstTabs.getByRole('tab', { name: 'Sessions', exact: true }).click()
  await expect.poll(async () => (await queriesPatches()).at(-1)?.paused).toBe(true)
  console.log('Recent queries passed: the probe runs only while the pane shows, rows arrive by CPU, a rank chip reorders the rows at once, and Varia\'s own show only when asked for.')

  step = 'tempdb, plan peek and buffer pool'
  // View Cached Plan from the Sessions context menu opens a .sqlplan tab with connection and database context.
  await (await sessionMenu(sessionsGrid, 'svc_reporting')).getByRole('menuitem', { name: /^View Cached Plan/ }).click()
  const cachedPlanTab = queryTabs().filter({ hasText: 'Cached Plan - SPID 61.sqlplan' })
  await expect(cachedPlanTab).toHaveCount(1)
  await expect(cachedPlanTab).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => (await calls('activity.sessionPlan')).at(-1)?.params).toMatchObject({ mode: 'cached', sessionId: 61 })
  await page.keyboard.press(mod + '+W')
  await expect(cachedPlanTab).toHaveCount(0)
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  await expect(sessionsGrid).toBeVisible()

  // Large cached plan (> 8 MiB graph limit): opens cleanly in XML source fallback without freezing.
  await writeFile(join(control, 'activity-large-plan'), '')
  const largePlanStart = Date.now()
  await (await sessionMenu(sessionsGrid, 'svc_reporting')).getByRole('menuitem', { name: /^View Cached Plan/ }).click()
  await expect(cachedPlanTab).toHaveCount(1, { timeout: 20_000 })
  await expect(cachedPlanTab).toHaveAttribute('aria-selected', 'true')
  const largePlanElapsedMs = Date.now() - largePlanStart
  await page.keyboard.press(mod + '+W')
  await expect(cachedPlanTab).toHaveCount(0)
  await rm(join(control, 'activity-large-plan'))
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  await expect(sessionsGrid).toBeVisible()

  // TempDB & Memory pane: resumes activity.memory only while shown, renders TempDB Files, TempDB Sessions, and Memory Clerks.
  const memoryUpdates = (await calls('live.update')).length
  const memoryPatches = async () => (await calls('live.update')).slice(memoryUpdates).flatMap(call => call.params.probes ?? []).filter(probe => probe.probe === 'activity.memory')
  await firstTabs.getByRole('tab', { name: 'TempDB & Memory', exact: true }).click()
  await expect.poll(async () => (await memoryPatches()).some(probe => probe.paused === false)).toBe(true)
  await expect(tempdbFilesGrid(monitor())).toBeVisible()
  await expect(tempdbFilesGrid(monitor()).getByRole('gridcell', { name: 'tempdev', exact: true })).toBeVisible()
  const memTools = tempdbMemoryTools(monitor())
  await memTools.getByRole('radio', { name: 'TempDB Sessions', exact: true }).click()
  await expect(tempdbSessionsGrid(monitor()).getByRole('gridcell', { name: 'app_billing', exact: true })).toBeVisible()
  await memTools.getByRole('radio', { name: 'Memory Clerks', exact: true }).click()
  await expect(memoryClerksGrid(monitor()).getByRole('gridcell', { name: 'MEMORYCLERK_SQLBUFFERPOOL', exact: true })).toBeVisible()

  // Buffer Pool Snapshot: strictly manual one-shot (pauses activity.memory while shown), confirm -> Cancel runs nothing,
  // confirm -> Capture Buffer Pool Snapshot captures and renders the database breakdown.
  await memTools.getByRole('radio', { name: 'Buffer Pool', exact: true }).click()
  await expect(bufferPoolSurface(monitor())).toHaveAttribute('data-activity-buffer-pool', 'idle')
  await expect.poll(async () => (await memoryPatches()).at(-1)?.paused).toBe(true)
  // What the page is for is read whole in a pane at its smallest.
  const paneSplitter = monitor().getByRole('separator', { name: 'Resize the panes', exact: true })
  await paneSplitter.press('Home')
  await expect.poll(() => bufferPoolSurface(monitor()).evaluate(surface => surface.scrollHeight - surface.clientHeight), 'the Buffer Pool page fits the smallest pane').toBeLessThanOrEqual(0)
  await paneSplitter.dblclick()
  expect(await calls('activity.bufferPoolSnapshot')).toEqual([])
  const captureSnapshot = memTools.getByRole('button', { name: 'Capture Buffer Pool Snapshot…', exact: true })
  const snapshotConfirm = page.getByRole('alertdialog', { name: 'Capture Buffer Pool Snapshot', exact: true })
  await captureSnapshot.click()
  await expect(snapshotConfirm.getByText(/Estimated buffer pool size: 400 MB/)).toBeVisible()
  await expect(snapshotConfirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(snapshotConfirm).toHaveCount(0)
  await expect(captureSnapshot).toBeFocused()
  await expect(bufferPoolSurface(monitor())).toHaveAttribute('data-activity-buffer-pool', 'idle')
  expect(await calls('activity.bufferPoolSnapshot')).toEqual([])
  await captureSnapshot.click()
  await snapshotConfirm.getByRole('button', { name: 'Capture Buffer Pool Snapshot', exact: true }).click()
  await expect(bufferPoolSurface(monitor())).toHaveAttribute('data-activity-buffer-pool', 'ready')
  expect(await calls('activity.bufferPoolSnapshot')).toHaveLength(1)
  await expect(bufferPoolGrid(monitor()).getByRole('gridcell', { name: 'SalesDb', exact: true })).toBeVisible()
  await expect(monitor().getByText(/400\.00 MB cached/)).toBeVisible()
  await firstTabs.getByRole('tab', { name: 'Sessions', exact: true }).click()
  // So is what a filter that matches nothing says, with its button.
  const sessionFilter = monitor().getByRole('searchbox', { name: 'Filter sessions', exact: true })
  await sessionFilter.fill('matches nothing')
  const noSessions = monitor().getByText('No sessions match the filters.', { exact: true })
  await expect(noSessions).toBeVisible()
  await paneSplitter.press('Home')
  const clearEmpty = noSessions.locator('..').getByRole('button', { name: 'Clear filters', exact: true })
  for (const shown of [noSessions, clearEmpty]) await expect.poll(() => shown.evaluate(element => {
    const own = element.getBoundingClientRect(), rows = element.parentElement.parentElement.getBoundingClientRect()
    return own.top >= rows.top && own.bottom <= rows.bottom
  }), 'the empty Sessions list fits the smallest pane').toBe(true)
  await paneSplitter.dblclick()
  await clearEmpty.click()
  await expect(sessionFilter).toHaveValue('')
  console.log(`TempDB, plan peek and buffer pool passed: View Cached Plan opened .sqlplan tab (large ~8.5 MiB plan opened in ${largePlanElapsedMs} ms), TempDB & Memory grids rendered, and Buffer Pool confirm/cancel/capture worked.`)

  step = 'panes'
  const first = monitor().getByRole('tablist', { name: 'First pane', exact: true })
  await expect(first.getByRole('tab', { name: 'Sessions', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(monitor().getByRole('tablist', { name: 'Second pane', exact: true }).getByRole('tab', { name: 'Resource Waits', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(monitor().getByRole('grid', { name: /^Wait categories/ })).toBeVisible()
  await first.getByRole('tab', { name: 'Sessions', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(first.getByRole('tab', { name: /^Blocking/ })).toHaveAttribute('aria-selected', 'true')
  await expect(first.getByRole('tab', { name: /^Blocking/ })).toBeFocused()
  // F6 moves on to the second pane, then round to the tiles.
  await page.keyboard.press('F6')
  await expect(monitor().getByRole('tablist', { name: 'Second pane', exact: true }).getByRole('tab', { name: 'Resource Waits', exact: true })).toBeFocused()
  await page.keyboard.press('F6')
  await expect(monitor().getByRole('button', { name: '% Processor Time chart', exact: true })).toBeFocused()
  await page.keyboard.press('Shift+F6')
  await expect(monitor().getByRole('tablist', { name: 'Second pane', exact: true }).getByRole('tab', { name: 'Resource Waits', exact: true })).toBeFocused()
  const split = monitor().getByRole('button', { name: 'Split View', exact: true })
  await expect(split).toHaveAttribute('aria-pressed', 'true')
  const splitUpdates = (await calls('live.update')).length
  await split.click()
  await expect(split).toHaveAttribute('aria-pressed', 'false')
  await expect(monitor().getByRole('tablist', { name: 'Second pane', exact: true })).toHaveCount(0)
  // With Resource Waits gone (Blocking reads the sessions probe), the resources probe pauses.
  await expect.poll(async () => (await calls('live.update')).slice(splitUpdates).flatMap(call => call.params.probes ?? []).some(probe => probe.probe === 'activity.resources' && probe.paused === true)).toBe(true)
  await split.click()
  await expect(monitor().getByRole('separator', { name: 'Resize the panes', exact: true })).toBeVisible()
  // Resource Waits' probe runs again with the second pane.
  await expect.poll(async () => (await viewOf(id)).probes['activity.resources']?.state).toBe('fresh')
  console.log('Panes passed: tabs with arrow keys, F6 and Shift+F6 between regions, and Split View, the resources probe pausing without the second pane and sampling again with it.')

  step = 'pane rows'
  // Side by side, too narrow for every tab: arrows instead of a scroll bar, the chosen tab whole, and both panes' rows level.
  await fit(1920, 1080)
  await first.getByRole('tab', { name: 'Sessions', exact: true }).click()
  // The filter box and Clear filters never scroll away: a filter that is on always shows.
  const filterRow = monitor().getByRole('toolbar', { name: 'Sessions filters', exact: true })
  for (const control of [filterRow.getByRole('searchbox', { name: 'Filter sessions', exact: true }), filterRow.getByRole('button', { name: 'Clear filters', exact: true })]) await expect(control).toBeInViewport({ ratio: 0.995 })
  expect((await box(filterRow.getByRole('button', { name: 'Clear filters', exact: true }).locator('[data-icon]'))).width, 'the Clear filters icon').toBeGreaterThan(10)
  const secondPicked = await secondTabs.getByRole('tab', { selected: true }).textContent()
  await secondTabs.getByRole('tab', { name: 'TempDB & Memory', exact: true }).click()
  // The strip scrolls by whole pixels and tabs are as wide as their text, so a fraction of one may stay outside.
  await expect(secondTabs.getByRole('tab', { name: 'TempDB & Memory', exact: true })).toBeInViewport({ ratio: 0.995 })
  await expect(monitor().getByRole('button', { name: 'Scroll Second pane tabs left', exact: true })).toBeEnabled()
  const level = await Promise.all([monitor().getByRole('toolbar', { name: 'Sessions filters', exact: true }), tempdbMemoryTools(monitor())].map(box))
  expect([level[1].y, level[1].height]).toEqual([level[0].y, level[0].height])
  await secondTabs.getByRole('tab', { name: secondPicked, exact: true }).click()
  await first.getByRole('tab', { name: /^Blocking/ }).click()
  await size(1500, 960)
  console.log('Pane rows passed: the tabs scroll behind arrows, the chosen one stays whole, and both toolbars are level side by side.')

  step = 'layout'
  // The header keeps its title whole, and its state never reaches into its controls, at 1280 x 800 and in the smallest
  // window; the controls stay inside the document. The verbs keep their names for assistive technology.
  for (const [width, height] of [[1280, 800], [1024, 768]]) {
    await fit(width, height)
    const fits = await header()
    expect(Math.max(fits.overlap, fits.clipped), `header at ${width} x ${height}: ${JSON.stringify(fits)}`).toBeLessThanOrEqual(0)
    expect(fits.titleWidth).toBeGreaterThan(0)
    expect(fits.titleCut).toBe(false)
    await expect(monitor().getByRole('button', { name: 'Split View', exact: true })).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: join('artifacts', `activity-monitor-${width}.png`) })
  }
  // Every tile's caption reads whole, clear of its chart button, in one row of eight or two of four, in the theme's font
  // and in a wider one (Linux's fallback); the tiles stay short enough that, stacked in split view, the first pane's tabs
  // show inside the document, and both panes keep a pane's height.
  await first.getByRole('tab', { name: 'Sessions', exact: true }).click()
  for (const [width, height] of [[1600, 1000], [1440, 900], [1280, 800], [1024, 768]]) {
    await fit(width, height)
    expect(await cutCaptions(), `captions at ${width} x ${height}`).toEqual([])
    expect(await captionsUnderButtons(), `captions under their buttons at ${width} x ${height}`).toEqual([])
    await uiFont(wideFont)
    expect(await cutCaptions(), `captions in ${wideFont} at ${width} x ${height}`).toEqual([])
    expect(await captionsUnderButtons(), `captions under their buttons in ${wideFont} at ${width} x ${height}`).toEqual([])
    // In one row of eight the values stay level however many lines a caption takes.
    if (width >= 1280) await tilesLevel(`in ${wideFont} at ${width} x ${height}`)
    await uiFont()
    if (width >= 1280) await tilesLevel(`at ${width} x ${height}`)
    expect(await valuesPastTiles(), `values past their tiles at ${width} x ${height}`).toEqual([])
    // The expanded charts give way only down to a usable plot each, side by side or stacked.
    for (const canvas of await charts().locator('canvas').all()) expect((await box(canvas)).height, `chart at ${width} x ${height}`).toBeGreaterThanOrEqual(60)
    if (width === 1024) continue
    await documentContent(monitor()).evaluate(element => { element.scrollTop = 0 })
    const content = await box(documentContent(monitor()))
    const [firstBox, secondBox] = await Promise.all([box(monitor().getByRole('region', { name: 'First pane', exact: true })), box(monitor().getByRole('region', { name: 'Second pane', exact: true }))])
    expect(firstBox.y + 40, `first pane at ${width} x ${height}`).toBeLessThan(content.y + content.height)
    expect(Math.min(firstBox.height, secondBox.height)).toBeGreaterThanOrEqual(141)
    expect(secondBox.y).toBeGreaterThan(firstBox.y + firstBox.height)
    // With the two charts a monitor opens with, the page fits this window whole.
    if (width === 1440) {
      await expect(chartTitles()).toHaveCount(2)
      await expect.poll(() => documentContent(monitor()).evaluate(element => element.scrollHeight - element.clientHeight), 'what the page scrolls at 1440 x 900').toBeLessThanOrEqual(0)
    }
    // The splitter moves at every one of these sizes, and its value is the share it is drawn at.
    const splitter = monitor().getByRole('separator', { name: 'Resize the panes', exact: true })
    const share = async () => { const [a, b] = await Promise.all([box(monitor().getByRole('region', { name: 'First pane', exact: true })), box(monitor().getByRole('region', { name: 'Second pane', exact: true }))]); return a.height / (a.height + b.height) * 100 }
    await splitter.focus()
    const reached = []
    for (const key of ['Home', 'End']) {
      await page.keyboard.press(key)
      await expect.poll(async () => Math.abs(await share() - Number(await splitter.getAttribute('aria-valuenow'))), `${key} at ${width} x ${height}`).toBeLessThanOrEqual(1)
      reached.push(await share())
      // At its smallest too, a pane shows its grid's header and a row.
      for (const grid of [sessionsGrid, monitor().getByRole('grid', { name: /^Wait categories/ })]) {
        await expect(grid.locator(gridPart.columnHeader).first(), `header after ${key} at ${width} x ${height}`).toBeVisible()
        await expect(gridCell(grid, 0, 0), `row after ${key} at ${width} x ${height}`).toBeVisible()
      }
    }
    // High contrast has the system's thicker scroll bar: the row above it is still whole.
    if (width === 1440) {
      await splitter.press('Home')
      await page.emulateMedia({ forcedColors: 'active' })
      await expect.poll(async () => gridCell(sessionsGrid, 0, 0).evaluate(cell => {
        const row = cell.getBoundingClientRect()
        for (let at = cell.parentElement; at; at = at.parentElement) if (at.scrollWidth > at.clientWidth && getComputedStyle(at).overflowX !== 'visible') return at.getBoundingClientRect().top + at.clientTop + at.clientHeight - row.bottom
        return -1
      }), 'the row clear of the scroll bar in high contrast').toBeGreaterThanOrEqual(-1)
      await page.emulateMedia({ forcedColors: null })
      await splitter.press('End')
    }
    expect(reached[1] - reached[0], `splitter travel at ${width} x ${height}`).toBeGreaterThan(20)
  }
  // In the smallest window, fewer chart columns: all eight still get a row each with a usable plot.
  const chartCaptions = ['% Processor Time', 'Batch Requests/sec', 'Blocked Sessions', 'Active Requests', 'CPU Pressure', 'Memory Grants Pending']
  for (const caption of chartCaptions) await monitor().getByRole('button', { name: `${caption} chart`, exact: true }).click()
  await expect(chartTitles()).toHaveCount(8)
  await expectAllCharts('at 1024 x 768')
  for (const caption of chartCaptions) await monitor().getByRole('button', { name: `${caption} chart`, exact: true }).click()
  await expect(chartTitles()).toHaveCount(2)
  await fit(1600, 1000)
  await page.screenshot({ path: join('artifacts', 'activity-monitor-1600.png') })
  await size(1500, 960)
  console.log('Layout passed: the header fits at 1280 x 800 and 1024 x 768, captions read whole, and stacked panes keep their height.')

  step = 'permission'
  // The fake server reports this login, which needs quoting in the GRANT statement.
  await connect('no-permission', 'activity-smoke-password', 'odd]reader')
  await menu('activity.open')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - no-permission' })).toHaveCount(1)
  await expect(monitor().getByText('Activity Monitor needs VIEW SERVER PERFORMANCE STATE to show server activity and other sessions.')).toBeVisible()
  await expect(tile('% Processor Time')).toHaveAccessibleName(/^% Processor Time: no data yet, No permission$/)
  await expect(monitor().getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  await monitor().getByRole('button', { name: 'Copy GRANT statement', exact: true }).click()
  await expect(monitor().getByText('GRANT statement copied. Varia never runs it.', { exact: true })).toBeVisible()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('GRANT VIEW SERVER PERFORMANCE STATE TO [odd]]reader];')
  // Shift+Esc closes it, and its subscription ends.
  await monitor().getByRole('button', { name: '% Processor Time chart', exact: true }).focus()
  await page.keyboard.press('Shift+Escape')
  await expect(queryTabs().filter({ hasText: 'no-permission' })).toHaveCount(0)
  await expect.poll(async () => (await handles()).length).toBe(1)
  console.log('Permission passed: the monitor opens, says which permission it needs, offers Retry, and Shift+Esc closes it.')

  step = 'disconnected'
  const leaving = 'disconnect-server.reporting.example.com', tilesTop = async () => Math.round((await box(monitor().getByRole('region', { name: 'Server overview', exact: true }))).y)
  await connect(leaving)
  await menu('activity.open')
  await expect(tile('% Processor Time')).toHaveAccessibleName(/^% Processor Time: \d/, { timeout: 10000 })
  await size(1024, 768)
  const narrowTop = await tilesTop()
  await size(1500, 960)
  const wideTop = await tilesTop()
  await chooseExplorerMenuItem(page, [leaving], 'Disconnect')
  await page.getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
  await expect(monitor().getByRole('button', { name: 'Reconnect…', exact: true })).toBeVisible()
  // The server line stays, and says at its end what happened: the tiles are where they were.
  await expect(monitor().getByText(leaving, { exact: true }).last()).toBeVisible()
  expect(await tilesTop(), 'the tiles after a disconnect').toBe(wideTop)
  await size(1024, 768)
  expect(await tilesTop(), 'the tiles after a disconnect at 1024 px').toBe(narrowTop)
  await size(1500, 960)
  await monitor().getByRole('button', { name: '% Processor Time chart', exact: true }).focus()
  await page.keyboard.press('Shift+Escape')
  await expect(queryTabs().filter({ hasText: `Activity Monitor - ${leaving}` })).toHaveCount(0)
  await expect.poll(async () => (await handles()).length).toBe(1)
  console.log('Disconnect passed: the server line stays with Reconnect… at its end, and the tiles do not move.')

  step = 'backend lost'
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  const runningTop = await tilesTop()
  const lostGeneration = (await backendState()).generation
  await app.evaluate(() => globalThis.__variaTest.kill())
  await expect.poll(async () => (await viewOf(id)).status, { timeout: 30000 }).toBe('lost')
  await expect(livePill(monitor())).toHaveText('Stopped · backend unavailable')
  await expect(monitor().getByRole('button', { name: 'Reconnect…', exact: true })).toBeVisible()
  expect(await tilesTop(), 'the tiles after a backend loss').toBe(runningTop)
  await monitor().getByRole('tablist', { name: 'First pane', exact: true }).getByRole('tab', { name: 'Sessions', exact: true }).click()
  // What needs a running monitor is off, with the reason, and no count is left of the rows that went.
  for (const name of ['Pause', 'Refresh Now', 'Live Plan', 'Cached Plan']) {
    const control = monitor().getByRole('button', { name, exact: true })
    await expect(control).toBeDisabled()
    await expect(control).toHaveAttribute('title', /Reconnect to the server first\./)
  }
  const lostPane = monitor().getByRole('region', { name: 'First pane', exact: true })
  const stoppedNote = lostPane.getByText('No rows: the monitor stopped sampling.', { exact: true })
  await expect(stoppedNote).toBeVisible()
  await expect(stoppedNote).toHaveCSS('text-align', 'center')
  await expect(lostPane.getByText(/^\d+ sessions?\b/)).toHaveCount(0)
  await expect(lostPane.getByRole('grid')).toHaveCount(0)
  // At a pane's smallest the note has less room than it needs: none of it lies over the pane's status line.
  await size(1440, 900)
  await monitor().getByRole('separator', { name: 'Resize the panes', exact: true }).press('Home')
  await expect.poll(() => lostPane.getByText('Stopped', { exact: true }).evaluate(line => {
    const { left, top, width } = line.getBoundingClientRect()
    return [0.5, 2, 4].every(down => line.contains(document.elementFromPoint(left + width / 2, top + down)))
  }), 'the status line clear of the grid').toBe(true)
  await size(1500, 960)
  await expect.poll(async () => { const state = await backendState(); return state.status === 'ready' && state.generation > lostGeneration }, { timeout: 30000 }).toBe(true)
  await monitor().getByRole('button', { name: 'Reconnect…', exact: true }).click()
  const { window: reconnectWin, dialog } = await connectDialogWindow(app)
  await expect(dialog.getByLabel('Server Name', { exact: true })).toHaveValue('activity-server')
  await dialog.getByLabel('Login', { exact: true }).fill('another-reader')
  await dialog.getByLabel('Password', { exact: true }).fill('activity-smoke-password')
  await submitConnect(reconnectWin, dialog)
  // A server-name match cannot move a monitor onto another account.
  await expect.poll(async () => (await viewOf(id)).status).toBe('lost')
  // Connecting the distinct account opens its query; the original monitor remains on its own stopped tab.
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })).toHaveCount(1)
  await queryTabs().filter({ hasText: 'Activity Monitor - activity-server' }).click()
  await expect(livePill(monitor())).toHaveText('Stopped · backend unavailable')
  await stays(id)
  await page.keyboard.press(mod + '+W')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(0)
  await expect.poll(async () => (await handles()).length).toBe(0)
  // Only the newly connected account is live after backend loss; explicitly open its own monitor.
  await menu('activity.open')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor - activity-server' })).toHaveCount(1)
  await expect.poll(async () => (await handles()).length).toBe(1)
  const [freshMonitor] = await handles()
  expect(freshMonitor.id).not.toBe(id)
  await expect.poll(async () => (await viewOf(freshMonitor.id)).status, { timeout: 15000 }).toBe('live')
  await expect(tile('% Processor Time')).toHaveAccessibleName(/^% Processor Time: \d/, { timeout: 10000 })
  console.log('Backend loss passed: reconnecting as another account kept the original monitor stopped; explicitly opening a fresh monitor sampled the new account.')

  step = 'light'
  const background = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--varia-editor-background').trim())
  const dark = await background()
  await menu('theme.mode.light')
  await expect.poll(background).not.toBe(dark)
  await sleep(500)
  await page.screenshot({ path: join('artifacts', 'activity-monitor-light.png') })

  step = 'close'
  await page.keyboard.press(mod + '+W')
  await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(0)
  await expect.poll(async () => (await handles()).length).toBe(0)
  await expect.poll(() => page.evaluate(() => window.__variaResults.liveStreams)).toBe(0)
  expect(failures).toEqual([])
  console.log('Activity Monitor passed on the fake backend.')

  if (process.env.VARIA_TEST_SQL_SERVER) {
    step = 'real server'
    await app.close()
    const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
    const realEnv = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
    delete realEnv.ELECTRON_RUN_AS_NODE
    delete realEnv.VARIA_TEST_BACKEND
    app = await electron.launch({ args: ['.'], env: realEnv, chromiumSandbox: process.getuid?.() !== 0 })
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => failures.push(error.message))
    await expect(backendReady(page)).toBeVisible({ timeout: 60000 })
    await toolbarButton(page, 'Connect').click()
    const { window: liveWin, dialog } = await connectDialogWindow(app)
    await dialog.getByLabel('Server Name', { exact: true }).fill(process.env.VARIA_TEST_SQL_SERVER)
    if (liveUser) {
      await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
      await dialog.getByLabel('Login', { exact: true }).fill(liveUser)
      await dialog.getByLabel('Password', { exact: true }).fill(process.env.VARIA_TEST_SQL_PASSWORD ?? '')
    } else await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
    await dialog.getByLabel('Trust server certificate', { exact: true }).check()
    await submitConnect(liveWin, dialog, { timeout: 30000 })
    // A menu command does nothing while a modal is open (a dialog the connect left behind), and the monitor opens only on a
    // live connection: click once the server's row shows it connected (its version) and nothing modal is left.
    await expect(explorerTree(page).getByRole('treeitem', { level: 1, name: /\(SQL Server \d/ })).toHaveCount(1, { timeout: 30000 })
    await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)
    // The command's precondition and live-connection check can trail the row's version; the toolbar button is enabled by the
    // same check, so a click once it is enabled cannot fall through as a no-op.
    await expect(toolbarButton(page, 'Activity Monitor')).toBeEnabled({ timeout: 30000 })
    await menu('activity.open')
    try { await expect(queryTabs().filter({ hasText: 'Activity Monitor' })).toHaveCount(1) } catch (error) {
      // Each way activity.open can end without a tab leaves a trace: the Connect dialog again, the server picker, a banner.
      // Bounded and caught: a page that crashed or hangs must not replace the failure it explains.
      const look = async () => ({ dialogs: await page.getByRole('dialog').evaluateAll(dialogs => dialogs.map(dialog => dialog.getAttribute('aria-label') ?? document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent ?? null)), picker: await quickInput(page).isVisible(), banners: await page.getByRole('alert').allInnerTexts(), servers: await serverRows(page).allInnerTexts(), tabs: await queryTabs().allInnerTexts() })
      const seen = await within(look(), 5000, () => ({ unavailable: 'no answer within 5 s' })).catch(failure => ({ unavailable: failure instanceof Error ? failure.message : String(failure) }))
      const note = `\nAfter activity.open: ${JSON.stringify(seen)}`
      error.message += note
      error.stack = `${error.stack}${note}`
      throw error
    }
    // Rates need two samples on the server's clock; a login without server state gets the permission message instead.
    const permission = monitor().getByText(/^Activity Monitor needs VIEW SERVER/)
    const cpu = async () => (await tile('% Processor Time').getAttribute('aria-label')) ?? ''
    await expect.poll(async () => await permission.isVisible() || /^% Processor Time: \d/.test(await cpu()), { timeout: 20000 }).toBe(true)
    if (await permission.isVisible()) console.log('Real server: the login lacks server state, and the monitor says which permission it needs.')
    else {
      await expect(tile('Batch Requests/sec')).toHaveAccessibleName(/^Batch Requests\/sec: [\d,.]+ \/s/)
      await expect(tile('Active Requests')).toHaveAccessibleName(/^Active Requests: \d+, User sessions \d+/)
      const [real] = await handles()
      await monitor().getByRole('button', { name: 'Pause', exact: true }).click()
      await expect.poll(async () => (await viewOf(real.id)).status).toBe('paused')
      await stays(real.id, 2500)
      await monitor().getByRole('button', { name: 'Resume', exact: true }).click()
      await expect.poll(async () => (await viewOf(real.id)).status).toBe('live')
      await page.screenshot({ path: join('artifacts', 'activity-monitor-real.png') })
      console.log('Real server passed: the overview probe filled the tiles, and Pause stopped it.')
    }
    await page.keyboard.press(mod + '+W')
    await expect.poll(async () => (await handles()).length).toBe(0)
    expect(failures).toEqual([])
  }
  console.log('Activity Monitor passed.')
} catch (error) {
  await page.screenshot({ path: join('artifacts', 'activity-monitor-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  await within(app.close(), 15000, () => app.process()?.kill()).catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
