// Integration Services Operations against the fake backend's SSIS catalog (tests/fixtures/backend.mjs, VARIA_TEST_BACKEND=workbench):
// the SSISDB node's Active Operations and reports open one live document per connection; tiles count and filter, the
// filter bar reads the window again, the grid updates in place with the selection kept on the same operation, Stop Operation
// asks, stops and shows Stopping then Canceled, F5, Pause and Copy act on it, Open drills down in place to a failed execution's
// run page (its messages filtered by SSIS event and task, copied), Back and Forward (keys, buttons, the mouse's back button)
// step through the history without reading again, the package crumb and the package node's Executions and Last Execution open the
// package's runs, hiding the tab pauses it and closing ends it,
// a server with no catalog says so in place of its rows (in view in a short window), and a view the catalog refuses offers
// Refresh, which subscribes again; and typing Execute Package's last required value moves nothing at any width, and choosing a missing value shows its field in a short document. Screenshots in Dark and Light go to artifacts/.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expandExplorerPath, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { connectDialogWindow, documentFrame, documentState, documentTab, documentTabs, emptyState, expectChoiceAlignment, gridPart, gridTones, liveGrid, liveGridSelector, localGrid, menuItemNames, ssisPage, statusBar, submitConnect, toolbarButton } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'ssis-operations-profile-'))
const control = await mkdtemp(resolve('artifacts', 'ssis-operations-backend-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('SSIS Operations suite exceeded its time limit.'); app.process()?.kill(); process.exitCode = 1 }, 300000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
let step = 'start'
page.on('pageerror', error => failures.push(error.message))

const title = 'Operations'
const frame = () => documentFrame(page, title)
/** The document's history bar: Back, Forward and where it is (the steps before the shown one are buttons). */
const history = () => page.getByRole('navigation', { name: 'Integration Services history', exact: true })
const crumbs = () => history().getByRole('list', { name: 'Location', exact: true }).getByRole('listitem')
const grid = () => liveGrid(page, 'Operations')
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const parts = { grid: liveGridSelector('Operations'), row: gridPart.row, cell: gridPart.cell, tones: gridTones }
/** The operations shown, top to bottom: id, type, status and folder (the grid draws only the columns in view), and tone. */
const rows = () => page.evaluate(({ grid, row, cell, tones }) => {
  const toneOf = element => Object.keys(tones).find(tone => element.matches(tones[tone])) ?? 'none'
  const text = (element, column) => [...element.querySelectorAll(cell)].find(item => item.style.display !== 'none' && item.getAttribute('aria-colindex') === String(column + 2))?.textContent
  return [...document.querySelectorAll(`${grid} ${row}`)].filter(element => element.style.display !== 'none' && element.hasAttribute('aria-rowindex'))
    .map(element => ({ index: Number(element.getAttribute('aria-rowindex')) - 2, id: text(element, 0), type: text(element, 1), status: text(element, 2), folder: text(element, 3), tone: toneOf(element) }))
    .sort((a, b) => a.index - b.index)
}, parts)
/** The active cell's row: its operation id, as the grid tells a screen reader. */
const activeId = () => page.evaluate(({ grid, cell }) => {
  const root = document.querySelector(grid), active = root && document.getElementById(root.getAttribute('aria-activedescendant') ?? '')
  const row = active?.closest('[role="row"]')
  return row ? [...row.querySelectorAll(cell)].find(item => item.getAttribute('aria-colindex') === '2')?.textContent ?? null : null
}, parts)
const calls = async method => parseCalls(await readFile(resolve(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method).map(call => call.params)
const operationsUpdates = async () => (await calls('live.update')).filter(update => update.args || update.refresh || update.paused !== undefined)
const views = () => page.evaluate(() => window.__variaLive.snapshot().handles.filter(handle => handle.source === 'ssis.operations'))
const tile = name => frame().getByRole('group', { name: 'Operation counts', exact: true }).getByRole('button', { name: new RegExp(`^${name}: `) })
const chip = (group, name) => frame().getByRole('group', { name: group, exact: true }).getByRole('button', { name: new RegExp(`^${name}$`) })
/** What stands in place of the tiles, filters and rows once the view stopped. */
const problem = () => emptyState(frame().locator('*'))
const verb = name => frame().getByRole('group', { name: `${title} actions`, exact: true }).getByRole('button', { name, exact: true })
/** Package and execution tools share the height of the standard Refresh action. */
async function expectHeaderHeights(document, title) {
  const actions = document.getByRole('group', { name: `${title} actions`, exact: true })
  const refresh = await actions.getByRole('button', { name: 'Refresh', exact: true }).boundingBox()
  const heights = await actions.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height))
  expect(heights.length).toBeGreaterThan(1)
  expect([...new Set(heights)]).toEqual([refresh.height])
}
const menuNamed = name => page.getByRole('menu', { name, exact: true })
const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())

/** Clicks operation `id`'s row until the grid's active row is that operation: an arrival can move the row down between
 * finding it and the click landing, which then selects the operation that took its place. */
async function selectOperation(id) {
  await expect(async () => {
    await grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: new RegExp(`^${id}$`) }) }).locator(gridPart.cell).nth(2).click()
    await expect.poll(activeId, { timeout: 1000 }).toBe(id)
  }).toPass({ timeout: 20000 })
}
/** Whether nothing paints over a run history card near its bottom edge. The card lets the pointer through, so it is hit-tested
 * alone for this probe. */
const cardOnTop = card => card.evaluate(element => {
  element.style.pointerEvents = 'auto'
  const box = element.getBoundingClientRect(), top = element.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 6))
  element.style.pointerEvents = ''
  return top
})
const size = (width, height) => resizeContent(app, page, width, height)
/** Whether the header shows the server's crumb whole: its text is not cut. */
const serverCrumbWhole = () => crumbs().first().evaluate(item => { const text = item.firstElementChild; return !!text && text.clientWidth > 0 && text.scrollWidth <= text.clientWidth })
async function connect(server) {
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, dialog, { timeout: 30000 })
}
/** Right-click the server's SSISDB node and choose `item`. */
async function fromCatalog(server, item) {
  await expandExplorerPath(page, server, 'Integration Services Catalogs')
  await (await revealExplorerRow(page, server, 'Integration Services Catalogs', 'SSISDB')).click({ button: 'right', force: true })
  const menu = menuNamed('Object Explorer')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: item, exact: true }).click()
}

try {
  step = 'open'
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
  // A small display (a Windows runner's) opens the window narrow, where the filters are folded away.
  await size(1600, 1000)
  // Samples every second, so the suite sees several within its waits.
  expect(await page.evaluate(() => window.varia.updateSettings({ 'integrationServices.operationsRefreshSeconds': 1 }))).toMatchObject({ ok: true })
  await connect('server-a')
  await expandExplorerPath(page, 'server-a', 'Integration Services Catalogs')
  await (await revealExplorerRow(page, 'server-a', 'Integration Services Catalogs', 'SSISDB')).click({ button: 'right', force: true })
  expect((await menuItemNames(menuNamed('Object Explorer'))).slice(0, 5)).toEqual(['New Folder…', 'Active Operations', 'All Executions', 'All Validations', 'All Operations'])
  await page.keyboard.press('Escape')
  await fromCatalog('server-a', 'Active Operations')
  await expect(documentTab(page, 'Operations - server-a')).toHaveAttribute('aria-selected', 'true')
  await expect(frame()).toBeVisible()
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB'])
  await expect(frame()).toContainText('Active Operations')
  await expect(frame()).toContainText(/Live · every 1 s/)
  // Active Operations lists what has not ended: the running execution and the pending validation, newest first.
  // Open operations carry no tint: the grid's running tone is the selection's hue, and would read as a selected block.
  await expect.poll(async () => (await rows()).map(row => `${row.id} ${row.status} ${row.tone}`).slice(-2)).toEqual(['108 Running none', '107 Pending none'])
  await expect(grid()).toHaveAttribute('aria-label', /^Operations, \d+ rows, 14 columns$/)
  expect((await calls('live.subscribe')).at(-1)).toMatchObject({ source: 'ssis.operations', args: { statuses: [1, 2, 5, 8], windowHours: 24, limit: 1000 }, probes: [{ probe: 'ssis.operations.list', intervalMs: 1000 }] })
  await expect(tile('Failed')).toHaveAttribute('aria-label', 'Failed: 1, Last 24 hours, needs attention')
  await expect(tile('Pending')).toHaveAttribute('aria-label', 'Pending: 1, Now')
  // The chip rows are labelled for sight, and Status lists the open statuses first, as the tiles do.
  await expect(frame().getByRole('group', { name: 'Status', exact: true }).getByRole('button').first()).toHaveAccessibleName('Running')
  await page.screenshot({ path: 'artifacts/ssis-operations-dark.png' })
  // At 1280 px the header still says which server the document is for.
  await size(1280, 800)
  await expect.poll(serverCrumbWhole).toBe(true)
  await size(1600, 1000)
  console.log('Open passed: SSISDB › Active Operations opens a live document of open operations with counts.')

  step = 'in place'
  // A new execution arrives at the top; the selection stays on the same operation as its row moves down.
  await selectOperation('107')
  const first = (await rows()).findIndex(row => row.id === '107')
  await expect.poll(async () => (await rows()).findIndex(row => row.id === '107'), { timeout: 20000 }).toBeGreaterThan(first)
  expect(await activeId()).toBe('107')
  await expect(tile('Running')).toHaveAttribute('aria-label', /^Running: [2-9]/)
  console.log('In place passed: new operations arrive at the top and the selection stays on its operation.')
  // No more arrivals: the rows the next steps click stay where they are.
  await writeFile(resolve(control, 'ssis-quiet'), '')

  step = 'stop'
  // Stop Operation from the grid's menu asks first; Escape keeps it running and sends nothing.
  await selectOperation('108')
  const gridTop = async () => Math.round((await grid().boundingBox()).y)
  const restingTop = await gridTop()
  // The grid's active row is read back before the verb offers itself: a running execution can be stopped.
  await expect(verb('Stop Operation')).toBeEnabled()
  await grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^108$/ }) }).locator(gridPart.cell).nth(2).click({ button: 'right' })
  const operationsMenu = menuNamed('Integration Services Operations')
  await expect(operationsMenu).toBeVisible()
  expect(await menuItemNames(operationsMenu)).toEqual(['Open', 'Open in Tab', 'Compare With…', 'Open Beside', 'Stop Operation', 'Copy', 'Copy with Headers', 'Refresh', 'Pause'])
  await operationsMenu.getByRole('menuitem', { name: 'Stop Operation', exact: true }).click()
  const question = page.getByRole('alertdialog', { name: 'Stop Operation', exact: true })
  await expect(question).toContainText('Stop Daily.dtsx? It stops after its current work.')
  await expect(question).toContainText('server-a')
  await expect(question).toContainText('Execution #108')
  await expect(question.getByRole('button', { name: 'Keep Running', exact: true })).toBeFocused()
  // The question floats over the page: the rows stay where they are.
  expect(await gridTop()).toBe(restingTop)
  await page.keyboard.press('Escape')
  await expect(question).toHaveCount(0)
  expect(await calls('ssis.execute')).toEqual([])
  // The header's verb asks again; Stop Operation stops it: Stopping (stopped by the login), then it leaves Active Operations.
  await verb('Stop Operation').click()
  await question.getByRole('button', { name: 'Stop Operation', exact: true }).click()
  await expect(page.getByText(/Stop Operation sent for operation 108\./).first()).toBeAttached()
  expect((await calls('ssis.execute')).map(call => call.action)).toEqual([{
    verb: 'stopOperation', operationId: 108, expectedExecution: { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' }
  }])
  await expect.poll(async () => (await rows()).find(row => row.id === '108')?.status ?? 'gone').toBe('Stopping')
  expect((await rows()).find(row => row.id === '108')).toMatchObject({ tone: 'warning' })
  expect(await gridTop()).toBe(restingTop)
  await expect(verb('Stop Operation')).toBeDisabled()
  await page.screenshot({ path: 'artifacts/ssis-operations-stopping.png' })
  await expect.poll(async () => (await rows()).some(row => row.id === '108'), { timeout: 20000 }).toBe(false)
  console.log('Stop passed: Stop Operation asks, Escape keeps the package running, and a stop shows Stopping, then it ends.')

  step = 'filters'
  // All Operations on the same server shows the same document with its own filters.
  const tabCount = await documentTabs(page).getByRole('tab').count()
  await fromCatalog('server-a', 'All Operations')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(tabCount)
  await expect(frame()).toContainText('All Operations')
  await expect.poll(async () => (await rows()).some(row => row.id === '101')).toBe(true)
  await expect.poll(async () => (await rows()).find(row => row.id === '108')?.status).toBe('Canceled')
  // A kind chip reads the window again: only the deployment. Chosen, it is checked, and no chip moves, nor its row's label.
  const filterGroup = frame().getByRole('group', { name: 'Filters', exact: true })
  const filterControls = [filterGroup.getByLabel('Folder', { exact: true }), filterGroup.getByLabel('Window', { exact: true }), filterGroup.getByRole('button', { name: 'Clear Filters', exact: true })]
  for (const control of filterControls) await expect(control).toBeVisible()
  const filterHeights = await Promise.all(filterControls.map(control => control.evaluate(node => node.getBoundingClientRect().height)))
  expect(new Set(filterHeights).size).toBe(1)
  const chipBoxes = () => frame().getByRole('group', { name: 'Filters', exact: true }).evaluate(filters => [...filters.querySelectorAll('button[aria-pressed], :has(+ [role="group"])')].map(item => { const { x, y, width, height } = item.getBoundingClientRect(); return [x, y, width, height] }))
  const chipsAt = await chipBoxes()
  await chip('Kind', 'Deployments').click()
  await expect(chip('Kind', 'Deployments')).toHaveAttribute('aria-pressed', 'true')
  expect(await chipBoxes()).toEqual(chipsAt)
  await expect.poll(async () => (await rows()).map(row => row.type)).toEqual(['Deploy project'])
  expect((await operationsUpdates()).at(-1)?.args).toEqual({ kinds: ['deploy'], windowHours: 24, limit: 1000 })
  await chip('Kind', 'Deployments').click()
  // The Failed tile filters to failures in the last 24 hours, and pressed again shows every status.
  await tile('Failed').click()
  await expect(tile('Failed')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await rows()).map(row => `${row.id} ${row.status} ${row.tone}`)).toEqual(['103 Failed error'])
  await tile('Failed').click()
  await expect(tile('Failed')).toHaveAttribute('aria-pressed', 'false')
  // A folder typed by its start with Names start with: nothing is sent until Enter.
  await frame().getByRole('checkbox', { name: 'Names start with', exact: true }).check()
  await frame().getByLabel('Folder', { exact: true }).fill('Fin')
  const sent = (await operationsUpdates()).length
  await expect.poll(async () => (await operationsUpdates()).length).toBe(sent)
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await operationsUpdates()).at(-1)?.args).toEqual({ folder: 'Fin', prefix: true, windowHours: 24, limit: 1000 })
  await expect.poll(async () => { const shown = await rows(); return shown.length > 0 && shown.every(row => row.folder === 'Finance') }).toBe(true)
  // A filter nothing passes says so, and Clear Filters brings every operation back.
  await frame().getByLabel('Caller', { exact: true }).fill('nobody')
  await page.keyboard.press('Enter')
  await expect(frame().getByText('No operations match the filters', { exact: true })).toBeVisible()
  await frame().getByRole('button', { name: 'Clear Filters', exact: true }).first().click()
  await expect.poll(async () => (await operationsUpdates()).at(-1)?.args).toEqual({ windowHours: 24, limit: 1000 })
  await expect(frame().getByLabel('Folder', { exact: true })).toHaveValue('')
  await expect.poll(async () => (await rows()).some(row => row.id === '101')).toBe(true)
  console.log('Filters passed: kinds, tiles and names read the window again, and Clear Filters shows everything.')

  step = 'slow filters'
  // On a view that updates once a minute a filter still applies at once: new args read the window again in the backend, never
  // on a renderer timer. The waits stay well inside the minute, so only that immediate read can pass them.
  expect(await page.evaluate(() => window.varia.updateSettings({ 'integrationServices.operationsRefreshSeconds': 60 }))).toMatchObject({ ok: true })
  await expect(frame()).toContainText(/Live · every 1 min/)
  const ids = async () => (await rows()).map(row => row.id).join(',')
  await chip('Kind', 'Executions').click()
  // The first chip of a row is the one its label stands beside.
  await expect(chip('Kind', 'Executions')).toHaveAttribute('aria-pressed', 'true')
  expect(await chipBoxes()).toEqual(chipsAt)
  await expect.poll(async () => { const shown = await rows(); return shown.length >= 4 && shown.every(row => row.type === 'Create and start execution') }, { timeout: 10000 }).toBe(true)
  await frame().getByLabel('Package', { exact: true }).fill('Daily.dtsx')
  await page.keyboard.press('Enter')
  await expect.poll(ids, { timeout: 10000 }).toBe('108,103,102')
  // A partial name matches nothing (names match whole), and the empty window says how to match the start of one.
  await frame().getByLabel('Package', { exact: true }).fill('Daily')
  await page.keyboard.press('Enter')
  await expect(frame().getByText('No operations match the filters', { exact: true })).toBeVisible({ timeout: 10000 })
  await expect(frame()).toContainText('Folder, Project and Package match whole names. Check Names start with to match names that start with the text.')
  await frame().getByRole('checkbox', { name: 'Names start with', exact: true }).check()
  await expect.poll(ids, { timeout: 10000 }).toBe('108,103,102')
  await frame().getByRole('button', { name: 'Clear Filters', exact: true }).first().click()
  await expect.poll(async () => (await rows()).some(row => row.id === '101'), { timeout: 10000 }).toBe(true)
  expect(await page.evaluate(() => window.varia.updateSettings({ 'integrationServices.operationsRefreshSeconds': 1 }))).toMatchObject({ ok: true })
  await expect(frame()).toContainText(/Live · every 1 s/)
  console.log('Slow filters passed: on a once-a-minute view chips and names apply at once, and a partial name says names match whole.')

  step = 'verbs'
  // F5 in the document refreshes it; Pause stops reading and says so; Copy with Headers copies the selected rows.
  await selectOperation('103')
  await page.keyboard.press('F5')
  await expect.poll(async () => (await operationsUpdates()).some(update => update.refresh)).toBe(true)
  await verb('Pause').click()
  await expect(verb('Pause')).toHaveAttribute('aria-pressed', 'true')
  await expect(frame()).toContainText('Paused')
  await expect.poll(async () => (await views())[0]?.status).toBe('paused')
  await verb('Pause').click()
  await expect(verb('Pause')).toHaveAttribute('aria-pressed', 'false')
  await expect(frame()).toContainText(/Live · every 1 s/)
  // The row header selects the whole row, as in a results grid.
  await grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^103$/ }) }).locator(gridPart.rowHeader).click({ button: 'right', force: true })
  await operationsMenu.getByRole('menuitem', { name: 'Copy with Headers', exact: true }).click()
  await expect.poll(clipboard).toMatch(/^ID\tType\tStatus\tFolder.*\r?\n103\tCreate and start execution\tFailed\tFinance/s)
  console.log('Verbs passed: F5 refreshes, Pause stops and resumes, Copy with Headers copies the selected operation.')

  step = 'run page'
  // Open on a failed execution drills down in place to its run page: the facts, what failed, the task timeline and every
  // message in a core grid, newest first. The SSIS event chips and a task read it again with only those messages.
  await selectOperation('103')
  await verb('Open').click()
  const execution = documentFrame(page, 'Execution 103')
  await expect(execution).toBeVisible()
  await expect(documentTab(page, 'Operations - server-a')).toHaveAttribute('aria-selected', 'true')
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB', 'Finance', 'Loads', 'Daily.dtsx', 'Execution 103'])
  await expect(history()).toContainText('2 of 2')
  await expect(execution).toContainText('Failed at Load facts')
  await expectHeaderHeights(execution, 'Execution 103')
  const messages = localGrid(page, 'Messages')
  await expect(messages).toHaveAttribute('aria-label', /^Messages, 6 rows, 7 columns$/)
  // The package link's title, execution number and close button share a padded row.
  await execution.getByRole('button', { name: 'Open in SSIS Studio', exact: true }).first().click()
  const linkDialog = page.getByRole('dialog', { name: 'Open Package in SSIS Studio' })
  await expect(linkDialog).toBeVisible()
  const [linkBox, linkTitleBox, badgeBox, closeBox, linkCancelBox] = await Promise.all([
    linkDialog.boundingBox(), linkDialog.getByRole('heading').boundingBox(),
    linkDialog.getByText('Execution #103', { exact: true }).boundingBox(),
    linkDialog.getByRole('button', { name: 'Close Open in SSIS Studio' }).boundingBox(),
    linkDialog.getByRole('button', { name: 'Cancel', exact: true }).boundingBox()
  ])
  const titleCenter = linkTitleBox.y + linkTitleBox.height / 2
  expect(linkTitleBox.x - linkBox.x).toBeGreaterThanOrEqual(8)
  for (const box of [badgeBox, closeBox]) expect(Math.abs(box.y + box.height / 2 - titleCenter)).toBeLessThanOrEqual(1)
  expect(closeBox.x).toBeGreaterThan(badgeBox.x + badgeBox.width)
  expect(linkCancelBox.width).toBeGreaterThanOrEqual(78)
  await page.keyboard.press('Escape')
  await expect(linkDialog).toHaveCount(0)
  const execReadsAfterOpen = (await calls('ssis.execution')).length
  expect((await calls('ssis.execution')).at(-1)).toMatchObject({ executionId: 103 })
  const events = execution.getByRole('group', { name: 'Message events', exact: true })
  await events.getByRole('button', { name: /^Error/ }).click()
  await expect(messages).toHaveAttribute('aria-label', /^Messages, 1 rows?, 7 columns$/)
  // H8: finished untruncated execution filters messages locally with zero extra ssis.execution SQL queries.
  expect((await calls('ssis.execution')).length).toBe(execReadsAfterOpen)
  await messages.locator(gridPart.cell).filter({ hasText: /^Violation of PRIMARY KEY/ }).click()
  await page.keyboard.press(`${mod}+c`)
  await expect.poll(clipboard).toMatch(/^Violation of PRIMARY KEY constraint 'PK_Fact'/)
  // The selected message shows whole beside the grid, with its own Copy.
  const pane = execution.getByRole('region', { name: 'Message', exact: true })
  await expect(pane.getByLabel('Message text', { exact: true })).toHaveText("Violation of PRIMARY KEY constraint 'PK_Fact'. Cannot insert duplicate key.")
  await expect(pane).toContainText('Error')
  // At this size the run page fits: nothing between the grid and the document region scrolls, and the summary (the run
  // history over the tasks) takes the height it needs instead of scrolling on its own.
  expect(await execution.getByRole('region', { name: 'Tasks', exact: true }).evaluate(region => { const parent = region.parentElement; return getComputedStyle(parent).overflowY !== 'auto' && parent.scrollHeight <= parent.clientHeight })).toBe(true)
  expect(await messages.evaluate(grid => {
    const scrolling = []
    for (let element = grid.parentElement; element && element.getAttribute('role') !== 'region'; element = element.parentElement) {
      const overflow = getComputedStyle(element).overflowY
      if ((overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight) scrolling.push(element.tagName)
    }
    return scrolling
  })).toEqual([])
  await events.getByRole('button', { name: /^All/ }).click()
  // A task narrows the messages with a tag after the chips: the grid under them, and the chips, stay where they are.
  const eventBoxes = () => events.getByRole('button').evaluateAll(items => items.map(item => { const { x, y, width } = item.getBoundingClientRect(); return [x, y, width] }))
  const eventsAt = await eventBoxes(), messagesAt = (await messages.boundingBox()).y
  await execution.getByRole('table', { name: 'Tasks', exact: true }).getByRole('button', { name: 'Load facts', exact: true }).click()
  await expect(execution.getByRole('button', { name: 'Task: Load facts', exact: true })).toBeVisible()
  expect(await eventBoxes()).toEqual(eventsAt)
  expect((await messages.boundingBox()).y).toBe(messagesAt)
  await expect(messages).toHaveAttribute('aria-label', /^Messages, 4 rows, 7 columns$/)
  expect((await calls('ssis.execution')).length).toBe(execReadsAfterOpen)
  // Details shows the run's facts and the parameters it used in place of the messages, without reading again.
  const runView = execution.getByRole('tablist', { name: 'Run view', exact: true })
  const readsBefore = (await calls('ssis.execution')).length
  await runView.getByRole('tab', { name: 'Details' }).click()
  await expect(localGrid(page, 'Parameters used')).toHaveAttribute('aria-label', /^Parameters used, 2 rows, /)
  await expect(execution.getByLabel('Details', { exact: true })).toContainText('SERVER-A')
  // Only the page scrolls: nothing around the document can be scrolled, which would take its header out of the frame.
  expect(await execution.evaluate(frame => {
    const past = []
    for (let around = frame.parentElement; around; around = around.parentElement) if (around.scrollHeight > around.clientHeight + 1 && around.clientHeight > 0) past.push(around.className)
    return past
  })).toEqual([])
  expect((await calls('ssis.execution')).length).toBe(readsBefore)
  await runView.getByRole('tab', { name: /^Messages/ }).click()
  await expect(messages).toHaveAttribute('aria-label', /^Messages, 4 rows, 7 columns$/)
  // This run against the package's runs before it: a bar per run, this one marked; hovering a bar shows its card.
  const runHistory = execution.getByRole('region', { name: 'This run and the one before it', exact: true })
  const runBars = runHistory.getByRole('group', { name: 'This run of Daily.dtsx and the one before it', exact: true }).getByRole('button')
  await expect(runBars).toHaveCount(2)
  await expect(runBars.nth(1)).toHaveAttribute('aria-current', 'true')
  // This run is named in words over the plot, where no bar reaches, and within its width, and the bar's accessible name stays its run's description.
  const thisRun = runBars.nth(1).getByText('This run', { exact: true })
  await expect(thisRun).toBeVisible()
  await expect(runBars.nth(1)).toHaveAccessibleName(/^Execution 103 \(this run\): Failed/)
  const [labelBox, barBox, plotBox] = await Promise.all([thisRun.boundingBox(), runBars.nth(1).boundingBox(), runHistory.getByRole('group', { name: /^This run of Daily\.dtsx/ }).boundingBox()])
  expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(plotBox.y + 1)
  expect(labelBox.x + labelBox.width).toBeGreaterThanOrEqual(barBox.x)
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(plotBox.x + plotBox.width + 1)
  // The median's value is in the legend, over the plot and the marks.
  const medianLabel = await runHistory.getByText('Median 00:00:03', { exact: true }).boundingBox()
  expect(medianLabel.y + medianLabel.height).toBeLessThanOrEqual(labelBox.y)
  await runBars.nth(0).hover()
  await expect(runHistory.getByRole('tooltip')).toContainText('Execution 102')
  await expect(runHistory).toContainText('Failed after 00:00:06, +100% against the median 00:00:03')
  // The tasks sit under the chart, each the document's width; each section folds to one line and stays folded for every run page (a setting).
  const tasksRegion = execution.getByRole('region', { name: 'Tasks', exact: true })
  const tasksToggle = tasksRegion.getByRole('button', { name: 'Tasks', exact: true })
  await tasksToggle.click()
  await expect(tasksToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(tasksRegion.getByRole('table', { name: 'Tasks', exact: true })).toHaveCount(0)
  await expect(tasksRegion).toContainText('Failed at Load facts · 1 did not run · 3 tasks')
  await tasksToggle.click()
  await expect(tasksRegion.getByRole('table', { name: 'Tasks', exact: true })).toBeVisible()
  const [chartBox, tasksBox] = await Promise.all([runHistory.boundingBox(), tasksRegion.boundingBox()])
  expect(tasksBox.y).toBeGreaterThanOrEqual(chartBox.y + chartBox.height)
  expect(Math.abs(tasksBox.width - chartBox.width)).toBeLessThan(2)
  // In a short window the page scrolls; with the chart at the top of the view there is no room over it, so the card sits
  // under the chart instead of being cut off.
  // With Tasks folded the card reaches over the messages grid, and draws over it.
  await size(1600, 620)
  await tasksToggle.click()
  await runHistory.evaluate(region => region.scrollIntoView({ block: 'start' }))
  await runHistory.getByRole('button', { name: /^Execution 102/ }).hover()
  const runCard = runHistory.getByRole('tooltip')
  await expect(runCard).toHaveAttribute('data-place', 'below')
  expect(await cardOnTop(runCard)).toBe(true)
  // Scrolling the page closes a hover's card, which was placed for the old position.
  await page.mouse.wheel(0, 60)
  await expect(runCard).toHaveCount(0)
  await page.mouse.move(0, 0)
  await tasksToggle.click()
  await runHistory.evaluate(region => region.scrollIntoView({ block: 'end' }))
  await size(1600, 1000)
  await page.screenshot({ path: 'artifacts/ssis-execution-dark.png' })
  console.log('Run page passed: Open drills down to the run, the event chips and a task filter its messages, the selected message shows whole, Details swaps in place, the page scrolls as one only when the messages would be cramped, and a card under the chart draws over the grid.')

  step = 'compare'
  // Compare with Previous Succeeded opens in place using the already-loaded run + one lean summaryOnly read,
  // shows the summary (its header has Refresh, the summary Swap Sides), swaps offline in memory, and Back returns to Execution 103.
  const compareReadsBefore = (await calls('ssis.execution')).length
  await execution.getByRole('button', { name: 'Compare with Previous Succeeded', exact: true }).click()
  const compareFrame = documentFrame(page, 'Compare #102 vs #103')
  await expect(compareFrame).toBeVisible()
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB', 'Finance', 'Loads', 'Daily.dtsx', 'Compare #102 vs #103'])
  await expect(compareFrame.getByRole('group', { name: 'What changed', exact: true })).toContainText(/^Status changed/)
  await expect(compareFrame.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(1)
  // Only execution 102 should be fetched (with summaryOnly: true), reusing the already-loaded finished execution 103.
  await expect.poll(async () => (await calls('ssis.execution')).slice(compareReadsBefore)).toEqual([
    expect.objectContaining({ executionId: 102, summaryOnly: true })
  ])
  // Every column fits beside a changed status in a small window and in one just wide enough for wide columns, however long a
  // task's name is; the name keeps enough to be told apart.
  const taskTable = compareFrame.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Executable / Task', exact: true }) })
  await taskTable.locator('tbody tr').first().getByRole('cell').first().evaluate(cell => { cell.firstElementChild.textContent = 'Load the customer dimension from staging into warehouse '.repeat(2) })
  for (const [width, height] of [[1024, 700], [1240, 800]]) {
    await size(width, height)
    await expect.poll(() => taskTable.evaluate(table => {
      const wrap = table.parentElement, name = table.querySelector('tbody td')
      return { over: wrap.scrollWidth - wrap.clientWidth, name: name.offsetWidth >= 140, columns: table.querySelectorAll('thead th').length }
    })).toEqual({ over: 0, name: true, columns: 7 })
  }
  // Narrower than the columns, as in a split group, the table scrolls and the name still keeps its room.
  const narrowed = await taskTable.evaluate(table => {
    const page = table.closest('[data-ssis-page="compare"]'), name = table.querySelector('tbody td')
    page.style.maxWidth = '480px'
    const found = { scrolls: table.parentElement.scrollWidth > table.parentElement.clientWidth, name: name.offsetWidth }
    page.style.maxWidth = ''
    return found
  })
  expect(narrowed.scrolls).toBe(true)
  expect(narrowed.name).toBeGreaterThanOrEqual(160)
  await size(1600, 1000)
  await compareFrame.getByRole('button', { name: 'Swap Sides', exact: true }).click()
  const swappedFrame = documentFrame(page, 'Compare #103 vs #102')
  await expect(swappedFrame).toBeVisible()
  expect((await calls('ssis.execution')).length).toBe(compareReadsBefore + 1)
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  await expect(documentFrame(page, 'Execution 103')).toBeVisible()
  console.log('Compare passed: Compare with Previous Succeeded reuses loaded run with one lean read, renders the summary, swaps in place, and Back returns.')

  step = 'history'
  // Back returns to the list as it was, Forward to the run without reading it again; the mouse's back button steps too.
  const reads = (await calls('ssis.execution')).length
  await execution.getByRole('region', { name: 'Tasks', exact: true }).click({ position: { x: 2, y: 2 } })
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+BracketLeft' : 'Alt+ArrowLeft')
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB'])
  await expect(history()).toContainText('1 of 3')
  await history().getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB', 'Finance', 'Loads', 'Daily.dtsx', 'Execution 103'])
  await expect(execution.getByRole('button', { name: 'Task: Load facts', exact: true })).toBeVisible()
  expect((await calls('ssis.execution')).length).toBe(reads)
  await execution.getByRole('region', { name: 'Tasks', exact: true }).dispatchEvent('mouseup', { button: 3, bubbles: true })
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB'])
  await history().getByRole('button', { name: 'Forward', exact: true }).click()
  // The package crumb opens the package's runs; a run's row opens that run, as a new step after it.
  await history().getByRole('button', { name: 'Daily.dtsx', exact: true }).click()
  const daily = documentFrame(page, 'Daily.dtsx')
  await expect(daily).toBeVisible()
  await expect(crumbs()).toHaveText(['server-a', 'SSISDB', 'Finance', 'Loads', 'Daily.dtsx'])
  const runs = localGrid(page, 'Runs')
  await expect(runs).toHaveAttribute('aria-label', /^Runs, 4 rows, /)
  await expect.poll(async () => (await calls('ssis.packageRuns')).at(-1)).toMatchObject({ folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' })
  await runs.locator(gridPart.cell).filter({ hasText: /^48214$/ }).dblclick()
  await expect(documentFrame(page, 'Execution 48214')).toBeVisible()
  await expect(history()).toContainText('4 of 4')
  // The package's run history: its tiles, a bar per run (the Runs control's choice), and a bar opens its run in place of the step ahead.
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  const packageHistory = daily.getByRole('region', { name: 'Run history', exact: true })
  await expect(packageHistory.getByRole('group', { name: 'Success rate: 50%, 2 of 4 finished', exact: true })).toBeVisible()
  await expect(packageHistory.getByRole('group', { name: 'Failed: 2, last 2026-11-15, needs attention', exact: true })).toBeVisible()
  await expectHeaderHeights(daily, 'Daily.dtsx')
  const runsShown = packageHistory.getByRole('radiogroup', { name: 'Runs', exact: true })
  await expect(runsShown.getByRole('radio', { name: '50', exact: true })).toHaveAttribute('aria-checked', 'true')
  await runsShown.getByRole('radio', { name: 'All 4', exact: true }).click()
  await expect(runsShown.getByRole('radio', { name: 'All 4', exact: true })).toHaveAttribute('aria-checked', 'true')
  const packageBars = packageHistory.getByRole('group', { name: 'The last 4 runs of Daily.dtsx', exact: true }).getByRole('button')
  await expect(packageBars).toHaveCount(4)
  // Two runs picked to compare are numbered over the plot, and picking them moves no bar.
  const barBoxes = () => packageBars.evaluateAll(bars => bars.map(bar => { const { x, y, width, height } = bar.getBoundingClientRect(); return [x, y, width, height] }))
  const barsAt = await barBoxes()
  const selectRuns = packageHistory.getByRole('button', { name: 'Select 2 Runs', exact: true })
  await selectRuns.click()
  await packageBars.nth(2).click()
  await packageBars.nth(1).click()
  await expect(packageBars).toHaveText(['', '1', '2', ''])
  expect(await barBoxes()).toEqual(barsAt)
  expect(await packageBars.nth(1).evaluate(bar => bar.firstElementChild.getBoundingClientRect().bottom <= bar.parentElement.getBoundingClientRect().top + 1)).toBe(true)
  await packageHistory.getByRole('button', { name: 'Cancel Pick', exact: true }).click()
  await expect(packageBars).toHaveText(['', '', '', ''])
  // Clear disappears on Enter. The next keyboard action belongs to Select 2 Runs.
  await selectRuns.click()
  await packageBars.nth(2).click()
  await packageBars.nth(1).click()
  await expect(packageBars).toHaveText(['', '1', '2', ''])
  await packageHistory.getByRole('button', { name: 'Clear', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(selectRuns).toBeFocused()
  await expect(packageBars).toHaveText(['', '', '', ''])
  // A hovered bar keeps its outcome's colour (the buttons' hover background does not replace it).
  const resting = await packageBars.nth(1).evaluate(bar => getComputedStyle(bar).backgroundColor)
  await packageBars.nth(1).hover()
  await expect.poll(() => packageBars.nth(1).evaluate(bar => getComputedStyle(bar).backgroundColor)).toBe(resting)
  // A run is pointed at, and opened, from anywhere in its column: here well over the shortest bar.
  const columns = await packageBars.evaluateAll(bars => bars.map(bar => { const { x, y, width, bottom } = bar.getBoundingClientRect(); return { x: x + width / 2, y, bottom } }))
  const lowest = columns.reduce((low, bar) => bar.y > low.y ? bar : low), highest = Math.min(...columns.map(bar => bar.y))
  expect(lowest.y - highest).toBeGreaterThan(8)
  await page.mouse.move(lowest.x, highest + 2)
  await expect(packageHistory.getByRole('tooltip')).toBeVisible()
  expect(await packageBars.nth(columns.indexOf(lowest)).evaluate((bar, [x, y]) => document.elementFromPoint(x, y) === bar, [lowest.x, highest + 2])).toBe(true)
  await page.mouse.move(0, 0)
  // In a short document the page scrolls as one and the grid keeps a usable height instead of being cut off.
  await size(1600, 560)
  await expect.poll(async () => (await ssisPage(daily).boundingBox())?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(560)
  await expect.poll(async () => (await localGrid(page, 'Runs').boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(230)
  // Scrolled with the chart at the top, a card goes under the chart and draws over the grid, not under it.
  await packageBars.first().evaluate(bar => bar.scrollIntoView({ block: 'start' }))
  await packageBars.nth(1).hover()
  const underCard = packageHistory.getByRole('tooltip')
  await expect(underCard).toHaveAttribute('data-place', 'below')
  expect(await cardOnTop(underCard)).toBe(true)
  await page.mouse.move(0, 0)
  await size(1600, 1000)
  // One tab stop: the arrow keys move along the bars and Enter opens the one reached. The focused bar shows the focus ring
  // even when it is the grid's selected run, whose own outline would otherwise hide it, and is described by its card.
  await packageBars.nth(3).focus()
  await expect(packageBars.nth(3)).toHaveAttribute('data-selected', '')
  await page.keyboard.press('ArrowLeft')
  await expect(packageBars.nth(2)).toBeFocused()
  await expect(packageBars.nth(2)).toHaveAttribute('tabindex', '0')
  await expect(packageBars.nth(3)).toHaveAttribute('tabindex', '-1')
  await page.keyboard.press('End')
  await expect(packageBars.nth(3)).toBeFocused()
  expect(await packageBars.nth(3).evaluate(bar => getComputedStyle(bar).outlineWidth)).toBe('2px')
  await page.keyboard.press('Home')
  await expect(packageBars.nth(0)).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(packageBars.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(packageBars.nth(0)).toBeFocused()
  const packageCard = packageHistory.getByRole('tooltip')
  await expect(packageCard).toContainText('Execution 102')
  await expect(packageBars.nth(0)).toHaveAttribute('aria-describedby', await packageCard.getAttribute('id'))
  // The card stays inside the document: it never starts above its top.
  const [cardBox, pageBox] = await Promise.all([packageCard.boundingBox(), daily.boundingBox()])
  expect(cardBox.y).toBeGreaterThanOrEqual(pageBox.y)
  await page.screenshot({ path: 'artifacts/ssis-package-dark.png' })
  await page.keyboard.press('Enter')
  await expect(documentFrame(page, 'Execution 102')).toBeVisible()
  await expect(history()).toContainText('4 of 4')
  console.log('History passed: Back, Forward and the mouse button step without reading again, and the package crumb lists its runs.')

  step = 'package node'
  // The package node's Executions and Last Execution open the same document at the package and at its newest run.
  const finance = ['server-a', 'Integration Services Catalogs', 'SSISDB', 'Finance']
  await expandExplorerPath(page, ...finance, 'Projects', 'Loads', 'Packages')
  const packageMenu = async item => {
    await (await revealExplorerRow(page, ...finance, 'Projects', 'Loads', 'Packages', 'Daily.dtsx')).click({ button: 'right', force: true })
    await menuNamed('Object Explorer').getByRole('menuitem', { name: item, exact: true }).click()
  }
  await packageMenu('Executions')
  await expect(documentFrame(page, 'Daily.dtsx')).toBeVisible()
  await expect(history()).toContainText('5 of 5')
  await packageMenu('Last Execution')
  await expect(documentFrame(page, 'Execution 48214')).toBeVisible()
  await expect(history()).toContainText('6 of 6')
  await history().getByRole('button', { name: 'SSISDB', exact: true }).click()
  await expect(frame()).toBeVisible()
  console.log('Package node passed: Executions and Last Execution open the package and its newest run in the document.')

  step = 'independent execution tabs'
  await selectOperation('103')
  await verb('Open in Tab').click()
  // The run takes the focus once it is read, wherever its tab is placed.
  const runMessages = localGrid(page, 'Messages')
  await expect(runMessages).toBeFocused()
  const runTab = documentTab(page, 'Daily.dtsx #103 - server-a')
  await expect(runTab).toHaveAttribute('aria-selected', 'true')
  await expect(documentFrame(page, 'Execution 103')).toContainText('Failed at Load facts')
  await documentTab(page, 'Operations - server-a').click()
  await selectOperation('103')
  await verb('Open Beside').click()
  await expect(documentFrame(page, 'Execution 103')).toBeVisible()
  await expect(frame()).toBeVisible()
  await expect(runMessages).toBeFocused()
  await expect(runTab).toHaveCount(1)
  await page.getByRole('button', { name: 'Close Daily.dtsx #103 - server-a', exact: true }).click()
  await expect(runTab).toHaveCount(0)
  await expect(frame()).toBeVisible()
  expect((await calls('ssis.execute')).length).toBe(1)

  step = 'execution preview and compact picker'
  await size(1610, 940)
  await fromCatalog('server-a', 'All Executions')
  // The preview's place is kept from the start: the row pressed first is still under the pointer when a slow double-click's
  // second press comes, and it opens the run.
  await expect(page.getByRole('region', { name: 'Execution preview', exact: true })).toContainText('No preview open')
  const pressed = grid().locator(gridPart.cell, { hasText: /^102$/ })
  // The list is the executions' own once its first read is in, and a cell is drawn again as rows come and go.
  await expect.poll(async () => { const shown = await rows(); return shown.length > 0 && shown.every(row => row.type === 'Create and start execution') }).toBe(true)
  let target
  await expect.poll(async () => { const last = target; target = await pressed.boundingBox(); return !!target && JSON.stringify(target) === JSON.stringify(last) }).toBe(true)
  const at = [target.x + target.width / 2, target.y + target.height / 2]
  await page.mouse.click(...at)
  await expect(page.getByRole('region', { name: 'Preview of execution 102', exact: true })).toContainText('Load facts')
  expect(await pressed.boundingBox()).toEqual(target)
  await page.mouse.move(...at)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await expect(documentFrame(page, 'Execution 102')).toBeVisible()
  // The page led to has the focus on its rows, and so has the list on the way back.
  await expect(documentFrame(page, 'Execution 102').getByRole('grid', { name: /^Messages/ })).toBeFocused()
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(grid()).toBeFocused()
  await selectOperation('103')
  const preview = page.getByRole('region', { name: 'Preview of execution 103', exact: true })
  await expect(preview).toContainText('Failed at Load facts')
  await expect(preview.getByRole('button', { name: 'Open in SSIS Studio', exact: true }).first()).toBeEnabled()
  await expect(preview.getByRole('button', { name: 'Open in Tab', exact: true })).toBeEnabled()
  // The preview's verbs are the run page's: a finished run has nothing to stop. Close stays at the pane's top right.
  await expect(preview.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  await expect(preview.getByRole('button', { name: 'Stop Operation', exact: true })).toHaveCount(0)
  const paneBox = await preview.boundingBox(), closeAt = await preview.getByRole('button', { name: 'Close Preview', exact: true }).boundingBox()
  expect(paneBox.x + paneBox.width - closeAt.x - closeAt.width).toBeLessThan(32)
  expect(closeAt.y - paneBox.y).toBeLessThan(32)
  await expect(frame()).toBeVisible()
  await page.screenshot({ path: 'artifacts/ssis-execution-preview.png' })
  await preview.getByRole('button', { name: 'Compare with Previous Succeeded', exact: true }).click()
  await expect(compareFrame).toBeVisible()
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  await expect(frame()).toBeVisible()
  await selectOperation('103')
  await expect(preview).toContainText('Failed at Load facts')
  const readsBeforeEnter = (await calls('ssis.execution')).length
  await grid().focus()
  await page.keyboard.press('Enter')
  await expect(preview).toHaveCount(0)
  await expect(documentFrame(page, 'Execution 103')).toContainText('Failed at Load facts')
  expect((await calls('ssis.execution')).length).toBe(readsBeforeEnter)
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  await selectOperation('103')
  await expect(preview).toBeVisible()
  await size(920, 760)
  await page.getByRole('button', { name: 'Choose Another Execution' }).click()
  await expect(frame()).toBeVisible()
  await page.getByRole('button', { name: 'Return to Execution #103' }).click()
  await expect(preview).toBeVisible()
  const previewTools = preview.getByRole('button', { name: /^(Compare with Previous Succeeded|Compare With…|All Runs)$/ })
  await expect(previewTools).toHaveCount(3)
  await expect.poll(async () => {
    const bounds = await preview.boundingBox()
    if (!bounds) return false
    return previewTools.evaluateAll((tools, { x, width }) => tools.length === 3 && tools.every(button => {
      const rect = button.getBoundingClientRect()
      return rect.width > 0 && rect.left >= x && rect.right <= x + width
    }), bounds)
  }).toBe(true)
  await preview.getByRole('button', { name: 'Close Preview' }).click()
  await expect(frame()).toBeVisible()
  // In a narrow, short window the rows have most of the page: the filters fold, and nothing leads back to a preview not open.
  await size(1024, 700)
  await expect(page.getByRole('button', { name: /^(?:Choose Another Execution|Select an execution)/ })).toHaveCount(0)
  await expect.poll(async () => (await grid().boundingBox())?.height ?? 0).toBeGreaterThan(300)
  const rowsBox = await grid().boundingBox()
  await page.getByRole('button', { name: 'Filters, 1 on', exact: true }).click()
  const folded = page.getByRole('dialog', { name: 'Filters', exact: true })
  await expect(folded.getByRole('combobox', { name: 'Window', exact: true })).toBeVisible()
  expect(await grid().boundingBox()).toEqual(rowsBox)
  await page.keyboard.press('Escape')
  await expect(folded).toHaveCount(0)
  await size(1440, 900)
  // UI-015: Open Beside from a preview splits the group narrow, keeping the list visible beside the opened run tab.
  await selectOperation('103')
  await expect(preview).toContainText('Failed at Load facts')
  await preview.getByRole('button', { name: 'Open Beside', exact: true }).click()
  const besideRun = documentFrame(page, 'Execution 103')
  await expect(besideRun).toContainText('Failed at Load facts')
  await expect(besideRun.getByRole('grid', { name: /^Messages/ })).toBeFocused()
  await expect(runTab).toHaveAttribute('aria-selected', 'true')
  await expect(frame()).toBeVisible()
  await expect(grid()).toBeVisible()
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Choose Another Execution', exact: true })).toHaveCount(0)
  await expect(page.getByText('This execution is open in its own tab.')).toHaveCount(0)
  const [splitGridBox, besideRunBox] = await Promise.all([grid().boundingBox(), besideRun.boundingBox()])
  expect(splitGridBox.width).toBeGreaterThan(200)
  expect(splitGridBox.height).toBeGreaterThan(150)
  expect(splitGridBox.x + splitGridBox.width).toBeLessThanOrEqual(besideRunBox.x + 2)
  // Choosing another run in the visible list still previews in compact mode; choosing the already-owned run keeps the list.
  await selectOperation('102')
  const preview102 = page.getByRole('region', { name: 'Preview of execution 102', exact: true })
  await expect(preview102).toContainText('Load facts')
  await page.getByRole('button', { name: 'Choose Another Execution', exact: true }).click()
  // The previewed run's row brings its preview back, for Space as for a click.
  await expect(grid()).toBeFocused()
  await page.keyboard.press('Space')
  await expect(preview102).toBeVisible()
  await page.getByRole('button', { name: 'Choose Another Execution', exact: true }).click()
  await expect(grid()).toBeVisible()
  // A half-width list keeps all five counts on one row, including Canceled.
  const counts = frame().getByRole('group', { name: 'Operation counts', exact: true }).getByRole('button')
  await expect(counts).toHaveCount(5)
  expect(await counts.evaluateAll(tiles => new Set(tiles.map(tile => tile.getBoundingClientRect().top)).size)).toBe(1)
  expect(await counts.evaluateAll(tiles => tiles.every(tile => tile.scrollWidth <= tile.clientWidth))).toBe(true)
  // The way back to 102 goes with the first press on 103, and no row moves: the second press of a slow double-click is on 103 too.
  const wayBack = page.getByRole('button', { name: 'Return to Execution #102', exact: true }), owned = grid().locator(gridPart.cell, { hasText: /^103$/ })
  await expect(wayBack).toBeVisible()
  let ownedAt
  await expect.poll(async () => { const last = ownedAt; ownedAt = await owned.boundingBox(); return !!ownedAt && JSON.stringify(ownedAt) === JSON.stringify(last) }).toBe(true)
  const press = [ownedAt.x + ownedAt.width / 2, ownedAt.y + ownedAt.height / 2]
  await page.mouse.click(...press)
  await expect(wayBack).toHaveCount(0)
  expect(await owned.boundingBox()).toEqual(ownedAt)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await expect(besideRun.getByRole('grid', { name: /^Messages/ })).toBeFocused()
  await expect(preview102).toHaveCount(0)
  await expect(grid()).toBeVisible()
  await expect(preview).toHaveCount(0)
  await expect(page.getByText('This execution is open in its own tab.')).toHaveCount(0)
  // Closing the run's tab leaves the list where it is while the group stays narrow, also once it has the window to itself.
  await size(1200, 800)
  await page.getByRole('button', { name: 'Close Daily.dtsx #103 - server-a', exact: true }).click()
  await expect(runTab).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Return to Execution #103', exact: true })).toBeVisible()
  await expect(grid()).toBeVisible()
  // Its row previews it again, as any other run's does.
  await selectOperation('103')
  await expect(preview).toContainText('Failed at Load facts')
  await expect(grid()).toHaveCount(0)
  await size(1440, 900)
  await expect(preview).toContainText('Failed at Load facts')
  await expect(grid()).toBeVisible()
  // Open Beside from another row's menu keeps the list too: the run previewed stays a button away, not in the list's place.
  await grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^102$/ }) }).locator(gridPart.cell).nth(2).click({ button: 'right' })
  await expect(operationsMenu).toBeVisible()
  await operationsMenu.getByRole('menuitem', { name: 'Open Beside', exact: true }).click()
  await expect(documentFrame(page, 'Execution 102').getByRole('grid', { name: /^Messages/ })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Return to Execution #103', exact: true })).toBeVisible()
  await expect(grid()).toBeVisible()
  await expect(preview).toHaveCount(0)
  await page.getByRole('button', { name: 'Close Daily.dtsx #102 - server-a', exact: true }).click()
  await expect(documentFrame(page, 'Execution 102')).toHaveCount(0)
  await expect(preview).toContainText('Failed at Load facts')
  await preview.getByRole('button', { name: 'Close Preview', exact: true }).click()
  await expect(preview).toHaveCount(0)

  step = 'stop on a run page'
  // A running run's title is whole beside its live controls, and asking, stopping and ending move nothing on the page.
  await mkdir(resolve(control, 'ssis'), { recursive: true })
  await writeFile(resolve(control, 'ssis', 'running'), '')
  const runningId = (await rows()).find(row => row.status === 'Running').id
  await selectOperation(runningId)
  const runningPreview = page.getByRole('region', { name: `Preview of execution ${runningId}`, exact: true })
  await expect(runningPreview.getByRole('button', { name: 'Stop Operation', exact: true })).toBeEnabled()
  // Stop Operation's question stays at its button when the tab turns narrow, where the preview has the list's place, and wide again.
  const previewStop = runningPreview.getByRole('button', { name: 'Stop Operation', exact: true })
  await previewStop.click()
  const besideStop = async () => { const [asked, button] = await Promise.all([question.boundingBox(), previewStop.boundingBox()]); return !!asked && !!button && Math.abs(asked.x - button.x) <= 1 && Math.abs(asked.y - button.y - button.height - 6) <= 1 }
  await expect.poll(besideStop).toBe(true)
  const wideAt = (await previewStop.boundingBox()).x
  await size(1024, 700)
  await expect.poll(async () => (await previewStop.boundingBox()).x).toBeLessThan(wideAt - 100)
  await expect.poll(besideStop).toBe(true)
  await size(1440, 900)
  await expect.poll(async () => (await previewStop.boundingBox()).x).toBe(wideAt)
  await expect.poll(besideStop).toBe(true)
  await question.getByRole('button', { name: 'Keep Running', exact: true }).click()
  await expect(question).toHaveCount(0)
  // At a laptop's width the list beside the preview is narrow: what its header holds before a stop, for the check below.
  await size(1330, 800)
  const listLayout = async () => (await Promise.all([frame().getByRole('heading', { level: 1 }), frame().getByText(/^Live · every/), grid()].map(item => item.boundingBox()))).map(({ x, y }) => [Math.round(x), Math.round(y)])
  const listed = await listLayout()
  await size(1440, 900)
  await grid().focus()
  await page.keyboard.press('Enter')
  await expect(runningPreview).toHaveCount(0)
  const runningRun = documentFrame(page, `Execution ${runningId}`)
  const stop = runningRun.getByRole('button', { name: 'Stop Operation', exact: true })
  await expect(stop).toBeEnabled()
  const runTitle = runningRun.getByRole('heading', { level: 1 })
  expect(await runTitle.evaluate(heading => heading.scrollWidth <= heading.clientWidth)).toBe(true)
  const layout = async () => (await Promise.all([runTitle, stop, runningRun.getByRole('button', { name: 'Refresh', exact: true }), runningRun.getByRole('region', { name: 'Tasks', exact: true })]
    .map(item => item.boundingBox()))).map(({ x, y }) => [Math.round(x), Math.round(y)])
  const settled = await layout()
  await mkdir(resolve(control, 'hold'), { recursive: true })
  await writeFile(resolve(control, 'hold', 'ssis.execute'), '')
  await stop.click()
  await expect(question.getByRole('button', { name: 'Keep Running', exact: true })).toBeFocused()
  expect(await layout()).toEqual(settled)
  // Another tab in front takes the question back rather than leaving it pending, and the verb asks again.
  await page.keyboard.press('Control+Tab')
  await expect(runningRun).toHaveCount(0)
  await expect(question).toHaveCount(0)
  await documentTab(page, 'Operations - server-a').click()
  await expect(stop).toBeEnabled()
  await expect(question).toHaveCount(0)
  await stop.click()
  // So does SSIS Studio over it.
  await expect(question.getByRole('button', { name: 'Keep Running', exact: true })).toBeFocused()
  await page.keyboard.press(`${mod}+Shift+W`)
  await expect(question).toHaveCount(0)
  await page.keyboard.press(`${mod}+Shift+W`)
  await expect(stop).toBeEnabled()
  await stop.click()
  await question.getByRole('button', { name: 'Stop Operation', exact: true }).click()
  await expect(runningRun.getByRole('button', { name: `Stopping operation ${runningId}…`, exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('grid')
  expect(await layout()).toEqual(settled)
  // The list's header shows it too, and its rows stay where they were.
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  await size(1330, 800)
  await expect(frame().getByRole('button', { name: `Stopping operation ${runningId}…`, exact: true })).toBeVisible()
  expect(await listLayout()).toEqual(listed)
  await size(1440, 900)
  await history().getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(runningRun).toBeVisible()
  await rm(resolve(control, 'ssis', 'running'))
  await rm(resolve(control, 'hold', 'ssis.execute'))
  await expect(runningRun.getByRole('button', { name: `Stopping operation ${runningId}…`, exact: true })).toHaveCount(0)
  await runningRun.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(documentState(runningRun)).toHaveText('Failed')
  await expect(stop).toBeDisabled()
  // A finished run's page may put its verdict above the chart, which only the run's end brings.
  expect((await layout()).slice(0, 3)).toEqual(settled.slice(0, 3))
  await history().getByRole('button', { name: 'Back', exact: true }).click()
  await expect(frame()).toBeVisible()
  console.log('Stop on a run page passed: the title is whole, and asking, stopping and ending move nothing.')

  step = 'light'
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await page.screenshot({ path: 'artifacts/ssis-operations-light.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))

  step = 'hidden'
  // Another tab hides the document: its view pauses after the hidden delay, and resumes when shown again.
  await page.keyboard.press(`${mod}+n`)
  await expect.poll(async () => (await views())[0]?.status, { timeout: 20000 }).toBe('paused')
  await documentTab(page, 'Operations - server-a').click()
  await expect.poll(async () => (await views())[0]?.status).toBe('live')
  // Closing it ends its view.
  await page.getByRole('button', { name: 'Close Operations - server-a', exact: true }).click()
  await expect.poll(async () => (await views()).length).toBe(0)
  console.log('Hidden passed: a hidden document pauses, comes back, and closing it ends its view.')

  step = 'single-use package launch'
  await packageMenu('Execute…')
  const form = documentFrame(page, 'Daily.dtsx')
  const execute = form.getByRole('button', { name: 'Execute', exact: true })
  await expect(execute).toBeEnabled()
  // Typing the last value a run needs moves nothing, however narrow the document: at each width, a field and the title are where they were.
  await mkdir(resolve(control, 'ssis'), { recursive: true })
  await writeFile(resolve(control, 'ssis', 'required'), '')
  await form.getByRole('button', { name: 'Refresh', exact: true }).click()
  await form.getByRole('textbox', { name: 'Region', exact: true }).fill('EMEA')
  const ledger = form.getByRole('textbox', { name: 'Ledger', exact: true })
  const places = () => ledger.evaluate(field => {
    const document = field.closest('[data-document-frame]'), title = document.querySelector('h1'), at = []
    for (let width = 360; width <= 1100; width += width < 760 ? 2 : 10) {
      document.style.maxWidth = `${width}px`
      const box = title.getBoundingClientRect()
      at.push([width, field.getBoundingClientRect().top, box.left, box.width])
    }
    document.style.maxWidth = ''
    return at
  })
  await expect(form.getByRole('button', { name: '1 required', exact: true })).toBeVisible()
  const waiting = await places()
  // Beside the title or below it, the path gives way alone: the package's name is never cut.
  expect(new Set(waiting.filter(([width]) => width > 640).map(([, , , width]) => width.toFixed(2))).size).toBe(1)
  // In a short, narrow document with the Script drawer open, the page scrolls to keep rows in view: the list of missing
  // values goes to a field that shows, from another tab too.
  await size(1024, 640)
  await form.evaluate(document => { document.style.maxWidth = '500px' })
  await form.getByRole('button', { name: 'Script', exact: true }).click()
  // The Presets popover stays at its button as the page scrolls, and goes with it.
  const presets = form.getByRole('button', { name: 'Presets', exact: true }), saved = page.getByRole('dialog', { name: 'Parameter Presets', exact: true })
  await presets.click()
  const gap = async () => { const button = await presets.boundingBox(); return Math.round((await saved.boundingBox()).y - button.y - button.height) }
  const before = [await gap(), (await presets.boundingBox()).y]
  const settings = form.getByLabel('Package settings', { exact: true })
  await settings.evaluate(element => { element.scrollTop = 12 })
  await expect.poll(async () => [await gap(), (await presets.boundingBox()).y]).toEqual([before[0], before[1] - 12])
  await settings.evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect(saved).toHaveCount(0)
  await form.getByRole('tab', { name: 'Advanced', exact: true }).click()
  const overrides = form.getByRole('region', { name: 'Property overrides', exact: true })
  const addOverride = overrides.getByRole('button', { name: 'Add Override', exact: true })
  const removeOverride = overrides.getByRole('button', { name: 'Remove', exact: true })
  await addOverride.click()
  await addOverride.click()
  await removeOverride.first().press('Enter')
  await expect(removeOverride).toHaveCount(1)
  await expect(removeOverride).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(addOverride).toBeFocused()
  await form.getByRole('button', { name: '1 required', exact: true }).click()
  await page.getByRole('dialog', { name: 'Values needed', exact: true }).getByRole('button', { name: /^Ledger/ }).click()
  await expect(ledger).toBeFocused()
  await expect(ledger).toBeInViewport({ ratio: 0.99 })
  await page.screenshot({ path: 'artifacts/ssis-execute-short.png' })
  await form.getByRole('button', { name: 'Script', exact: true }).click()
  await form.evaluate(document => { document.style.maxWidth = '' })
  await size(1440, 900)
  await ledger.fill('7')
  await expect(documentState(form)).toHaveText('Ready')
  expect(await places()).toEqual(waiting)
  await rm(resolve(control, 'ssis', 'required'))
  await form.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(ledger).toHaveCount(0)
  await expect(execute).toBeEnabled()
  const openMonitor = form.getByRole('checkbox', { name: 'Open live run monitor after starting' })
  await expectChoiceAlignment(form.getByRole('checkbox', { name: '32-bit runtime', exact: true }))
  await expectChoiceAlignment(openMonitor)
  await openMonitor.uncheck()
  const holdStart = resolve(control, 'hold', 'ssis.execute')
  await mkdir(resolve(control, 'hold'), { recursive: true })
  await writeFile(holdStart, '')
  const writes = (await calls('ssis.execute')).length
  await execute.focus()
  await page.keyboard.down('Enter')
  const starting = form.getByText('Starting package', { exact: true })
  await expect(starting).toBeFocused()
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.keyboard.press('F5')
  const cancelStart = form.getByRole('button', { name: 'Cancel start request', exact: true })
  await expect(cancelStart).toBeEnabled()
  // The receipt's title, guidance and action share a text column inset from the document edge.
  const [formBox, titleBox, guidanceBox, cancelBox] = await Promise.all([
    form.boundingBox(), starting.boundingBox(), form.getByText(/^Waiting for SQL Server\./).boundingBox(), cancelStart.boundingBox()
  ])
  expect(titleBox.x - formBox.x).toBeGreaterThanOrEqual(16)
  expect(Math.abs(titleBox.x - guidanceBox.x)).toBeLessThan(1)
  expect(Math.abs(titleBox.x - cancelBox.x)).toBeLessThan(1)
  expect(cancelBox.y - guidanceBox.y - guidanceBox.height).toBeGreaterThanOrEqual(8)
  await rm(holdStart)
  await expect(documentTab(page, 'Execute: Daily.dtsx')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'View run', exact: true })).toBeVisible()
  expect((await calls('ssis.execute')).length).toBe(writes + 1)
  await expect(documentTab(page, 'Operations - server-a')).toHaveCount(0)
  console.log('Package start passed. Held Enter sent one request and the form closed without navigating.')

  step = 'package launch dispatch boundary'
  const origin = (await calls('ssis.execute')).at(-1).connectionId
  const checked = await page.evaluate(connectionId => window.varia.executionSsis({
    connectionId, requestId: crypto.randomUUID(), executionId: 48213, verifyStart: true
  }), origin)
  expect(checked).toMatchObject({ ok: true, value: { verification: { id: 48213, package: 'Daily.dtsx' } } })
  expect(checked.value.model).toBeUndefined()
  // Use the real preload and main handler. A valid oversized request is rejected before the wire.
  const dispatch = oversized => page.evaluate(({ connectionId, oversized }) => {
    const value = '密'.repeat(4000)
    return window.varia.executeSsis({ connectionId, requestId: crypto.randomUUID(), action: {
      verb: 'executePackage', folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', use32bit: false,
      parameters: oversized ? Array.from({ length: 256 }, (_, i) => ({ objectType: 30, dataType: 'String', name: 'Parameter' + i, value, sensitive: true })) : [],
      propertyOverrides: oversized ? Array.from({ length: 128 }, (_, i) => ({ path: 'Property' + i, value, sensitive: true })) : []
    } })
  }, { connectionId: origin, oversized })
  expect(await dispatch(true)).toMatchObject({ ok: true, value: { startDisposition: 'notStarted', steps: [], error: { code: 'INVALID_PARAMS' } } })
  expect((await calls('ssis.execute')).length).toBe(writes + 1)
  await writeFile(resolve(control, 'ssis-after-dispatch-loss'), '')
  expect(await dispatch(false)).toMatchObject({ ok: false, code: 'CONNECTION_LOST' })
  expect((await calls('ssis.execute')).length).toBe(writes + 2)

  step = 'unconfirmed package start'
  await packageMenu('Execute…')
  await writeFile(resolve(control, 'ssis-after-dispatch-loss'), '')
  await execute.click()
  const unconfirmed = form.getByText('Start unconfirmed', { exact: true })
  await expect(unconfirmed).toBeFocused()
  await form.getByRole('button', { name: 'Prepare another execution…' }).press('Enter')
  await expect(form.getByRole('button', { name: 'Discard values and prepare' })).toBeVisible()
  await expect(unconfirmed).toBeFocused()
  // As in every group of actions, the button that backs out is the last.
  await page.keyboard.press('Tab')
  await expect(form.getByRole('button', { name: 'Discard values and prepare' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(form.getByRole('button', { name: 'Go back' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(form.getByRole('button', { name: 'Check Operations' })).toBeVisible()
  await expect(unconfirmed).toBeFocused()
  await form.getByRole('button', { name: 'Prepare another execution…' }).press('Enter')
  await form.getByRole('button', { name: 'Discard values and prepare' }).press('Enter')
  await expect(form.getByLabel('Package settings', { exact: true })).toBeFocused()
  await expect(execute).toBeEnabled()
  await page.getByRole('button', { name: 'Close Execute: Daily.dtsx', exact: true }).click()
  expect((await calls('ssis.execute')).length).toBe(writes + 3)

  step = 'no catalog'
  // A short window: what the document says must be in view, not scrolled away by the grid taking focus.
  await size(1024, 700)
  await connect('no-ssisdb')
  await fromCatalog('no-ssisdb', 'All Executions')
  await expect(documentTab(page, 'Operations - no-ssisdb')).toHaveAttribute('aria-selected', 'true')
  const noCatalog = frame().getByRole('status').filter({ hasText: 'This server has no SSIS Catalog.' })
  await expect(noCatalog).toBeVisible()
  await expect(noCatalog).toBeInViewport()
  await expect(frame()).toContainText('No SSIS Catalog')
  await expect(frame()).toContainText(/Stopped/)
  // Nothing in place of the rows suggests the view still runs: no tiles, filters, Refresh or Pause.
  await expect(frame().getByRole('group', { name: 'Operation counts', exact: true })).toHaveCount(0)
  await expect(frame().getByRole('group', { name: 'Filters', exact: true })).toHaveCount(0)
  await expect(problem().getByRole('button')).toHaveCount(0)
  await expect(frame()).not.toContainText('Waiting for data')
  await expect(verb('Refresh')).toBeDisabled()
  await expect(verb('Pause')).toBeDisabled()
  await page.screenshot({ path: 'artifacts/ssis-operations-no-catalog.png' })
  console.log('No catalog passed: a server without SSISDB says so where the rows would be, and offers nothing that cannot work.')

  step = 'refused'
  // A login the catalog refuses: the document says why and offers Refresh, which subscribes again.
  await connect('ssis-denied')
  await fromCatalog('ssis-denied', 'Active Operations')
  await expect(documentTab(page, 'Operations - ssis-denied')).toHaveAttribute('aria-selected', 'true')
  const refresh = problem().getByRole('button', { name: 'Refresh', exact: true })
  await expect(frame()).toContainText('This login cannot read the SSIS Catalog.')
  await expect(refresh).toBeInViewport()
  await expect(verb('Refresh')).toBeEnabled()
  const subscribed = (await calls('live.subscribe')).filter(call => call.source === 'ssis.operations').length
  await refresh.click()
  await expect.poll(async () => (await calls('live.subscribe')).filter(call => call.source === 'ssis.operations').length).toBe(subscribed + 1)
  await expect(refresh).toBeVisible()
  console.log('Refused passed: a refused view says why, and Refresh subscribes again.')

  if (failures.length) throw new Error('Page errors: ' + failures.join(' | '))
  console.log('SSIS Operations suite passed.')
} catch (error) {
  console.error(`SSIS Operations suite failed at "${step}":`, error)
  await page.screenshot({ path: 'artifacts/ssis-operations-failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await app.close().catch(() => app.process()?.kill())
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
