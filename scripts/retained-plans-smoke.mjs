// Normal query, history, file and palette entry points in isolated Electron profiles; optional real SQL Server lane.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { connectLive } from './fixtures/live-rows.mjs'
import { enlargeOutput } from './fixtures/results-pane.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { checkLargeComparison } from './fixtures/plan-comparison.mjs'
import { activeDocumentName, backendReady, clickQueryPlanOption, closeDocumentButton, closePaneButton, connectDialogWindow, dockQueryPopoutBack, documentTab, documentTabFullyShown, documentTabs, estimateChip, gridCell, localGrid, openMenus, outputPane, pane, planCanvas, planViewer, queryBarButton, quickInputActive, selectOpenDocument, submitConnect, editorTextbox } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
let application, page, queryName
const errors = []
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const editor = () => editorTextbox(page)
const history = () => page.getByRole('region', { name: 'Retained plans', exact: true })
const snapshots = () => history().getByRole('combobox', { name: 'Retained plan', exact: true })
async function text(sql) { await editor().focus(); await page.keyboard.press(`${mod}+a`); await page.keyboard.insertText(sql) }
async function execute(sql) { await text(sql); await page.keyboard.press('F5'); await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled() }
async function palette(text, expected) { await page.keyboard.press('F1'); await page.keyboard.type(text); await expect(quickInputActive(page)).toContainText(expected); await page.keyboard.press('Enter') }
const historyTab = () => documentTab(page, 'Plan History')
const query = () => selectOpenDocument(page, queryName)
async function expectHistorySelected() {
  await expect(historyTab()).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => documentTabFullyShown(historyTab())).toBe(true)
}
async function showHistory() {
  await palette('plan history', 'View: Plan History')
  await expect(history()).toBeVisible()
  await expect(historyTab()).toHaveCount(1)
  await expectHistorySelected()
}
async function checkOpeners() {
  const ssis = page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: 'SSIS Studio' })
  const menu = id => application.evaluate(({ Menu }, command) => Menu.getApplicationMenu().getMenuItemById(command).click(), id)
  await palette('show execution plan', 'View: Show Execution Plan')
  await expect(page.getByRole('button', { name: 'Plan history (2)', exact: true })).toBeVisible()
  await menu('window.togglePanelTabs')
  await closePaneButton(page, 'editor').click()
  await expect(pane(page, 'editor')).toBeHidden()
  await ssis.click()
  await expect(ssis).toHaveAttribute('aria-selected', 'true')
  await menu('window.planHistory')
  await expectHistorySelected()
  await expect(snapshots()).toBeFocused()
  await menu('window.togglePanelTabs')
  await query()
  await palette('show execution plan', 'View: Show Execution Plan')
  await documentTab(page, queryName).click({ button: 'right' })
  const [child] = await Promise.all([application.waitForEvent('window'),
    openMenus(page).getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()])
  child.on('pageerror', error => errors.push(error.message))
  const opener = child.getByRole('button', { name: /^Plan history \(/ })
  await expect(opener).toBeVisible()
  await ssis.click()
  await expect(ssis).toHaveAttribute('aria-selected', 'true')
  await opener.click()
  await expectHistorySelected()
  await expect(snapshots()).toBeFocused()
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
  await expect(documentTab(child, queryName)).toBeVisible()
  await expect(documentTab(page, queryName)).toHaveCount(0)
  await dockQueryPopoutBack(child)
  await expect(documentTab(page, queryName)).toBeVisible()
}
async function checkEditorPopout() {
  await documentTab(page, 'Actual Plan.sqlplan').click({ button: 'right' })
  const [child] = await Promise.all([application.waitForEvent('window'),
    openMenus(page).getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()])
  child.on('pageerror', error => errors.push(error.message))
  await expect(documentTab(child, 'Actual Plan.sqlplan')).toBeVisible()
  const ssis = page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: 'SSIS Studio' })
  await ssis.click()
  await expect(ssis).toHaveAttribute('aria-selected', 'true')
  await child.getByRole('button', { name: /^Plan history \(/ }).click()
  await expectHistorySelected()
  await expect(snapshots()).toBeFocused()
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
  await expect(documentTab(child, 'Actual Plan.sqlplan')).toBeVisible()
  await dockQueryPopoutBack(child)
}
async function compareHistory(savedFile, actualVersusEstimate = false) {
  const pinnedId = await snapshots().inputValue()
  await history().getByRole('button', { name: 'Compare plans', exact: true }).click()
  const comparison = page.getByRole('region', { name: 'Plan comparison', exact: true })
  const left = comparison.getByRole('combobox', { name: 'Left comparison input', exact: true })
  const right = comparison.getByRole('combobox', { name: 'Right comparison input', exact: true })
  await left.selectOption('snapshot:' + pinnedId)
  if (savedFile) {
    await application.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, savedFile)
    await comparison.getByRole('button', { name: 'Open saved plan…', exact: true }).click()
    await expect(documentTab(page, 'original.sqlplan')).toHaveAttribute('aria-selected', 'true')
    await page.getByRole('button', { name: /^Plan history \(/ }).click()
    await expect(right.getByRole('option').filter({ hasText: /^Document · original.sqlplan/ })).toHaveCount(1)
    await right.selectOption({ label: 'Document · original.sqlplan' })
  } else if (actualVersusEstimate) await right.selectOption({ index: 1 })
  else await right.selectOption('snapshot:' + pinnedId)
  await comparison.getByRole('button', { name: 'Compare selected plans', exact: true }).click()
  await expect(comparison.getByRole('status').filter({ hasText: /paired statements?\b/ })).toContainText(/[1-9]\d* paired operators?\b/)
  const l = comparison.getByRole('region', { name: 'Left plan view', exact: true }), r = comparison.getByRole('region', { name: 'Right plan view', exact: true })
  // Keep both graphs in view until checking the differences table.
  const differences = comparison.getByRole('button', { name: 'Differences', exact: true })
  if (await differences.getAttribute('aria-pressed') === 'true') await differences.click()
  await expect(planCanvas(l).locator('canvas')).toHaveCount(1)
  await expect(planCanvas(r).locator('canvas')).toHaveCount(1)
  await l.getByRole('treeitem').first().click()
  await expect(r.getByRole('treeitem', { selected: true })).toHaveCount(1)
  await l.getByRole('button', { name: 'Zoom in', exact: true }).click()
  const zoom = scope => scope.getByRole('button', { name: 'Reset zoom to 100%', exact: true })
  await expect.poll(async () => [await zoom(l).textContent(), await zoom(r).textContent()]).toEqual([await zoom(l).textContent(), await zoom(l).textContent()])
  await comparison.getByLabel('Link selection, zoom and pan', { exact: true }).uncheck()
  const prior = await zoom(r).textContent()
  await l.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await expect(zoom(r)).toHaveText(prior)
  if (savedFile) {
    // Editing and saving the source after Compare must not mutate either frozen comparison input.
    await selectOpenDocument(page, 'original.sqlplan')
    await page.getByRole('radio', { name: 'XML source', exact: true }).click()
    await editor().focus(); await page.keyboard.press(`${mod}+End`); await page.keyboard.insertText('\ncomparison source edited after freeze')
    await page.keyboard.press(`${mod}+s`)
    await expect.poll(() => readFile(savedFile, 'utf8')).toContain('comparison source edited after freeze')
    await closeDocumentButton(page, 'original.sqlplan').click()
    await selectOpenDocument(page, 'Plan History')
    await expect(comparison.getByRole('button', { name: 'Compare selected plans', exact: true })).toBeDisabled()
    const rightInput = comparison.getByRole('button', { name: /^Right · / })
    await rightInput.click()
    await comparison.getByRole('button', { name: 'Open right comparison XML', exact: true }).click()
    await expect(documentTab(page, 'Right comparison.sqlplan')).toHaveAttribute('aria-selected', 'true')
    await expect(planViewer(page).getByRole('treeitem').first()).toBeVisible()
    await selectOpenDocument(page, 'Plan History')
    await expect(comparison.getByLabel('Link selection, zoom and pan', { exact: true })).not.toBeChecked()
    await expect(comparison.getByRole('button', { name: 'Open right comparison XML', exact: true })).toBeVisible()
    await rightInput.click()
    await expect(comparison.getByRole('status').filter({ hasText: /paired statements?\b/ })).toContainText(/[1-9]\d* paired operators?\b/)
    for (const side of [l, r]) await expect(side.getByRole('treeitem', { selected: true })).toHaveCount(1)
    await expect(zoom(r)).toHaveText(prior)
  }
  await comparison.getByRole('button', { name: 'Swap plans', exact: true }).click()
  await expect(comparison.getByRole('status').filter({ hasText: /paired statements?\b/ })).toContainText(/[1-9]\d* paired operators?\b/)
  if (savedFile) {
    for (const side of [l, r]) await expect(planCanvas(side).locator('canvas')).toBeVisible()
    await page.screenshot({ path: resolve('artifacts/plan-history-comparison.png') })
  }
  await comparison.getByRole('button', { name: 'Differences', exact: true }).click()
  await expect.poll(async () => (await l.getByRole('tree', { name: 'Plan operators', exact: true }).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(32)
  // Each Differences table is the results grid (LocalGrid, page): Copy with Headers takes its rows as shown. Swapped, the
  // plans have no operator selected yet, so there is no table of them.
  const operators = localGrid(comparison, 'Operator differences')
  await expect(comparison).toContainText('Select an operator in either view or in the pairing list.')
  await expect(operators).toHaveCount(0)
  await l.getByRole('treeitem').first().click()
  await expect(operators).toContainText('Elapsed (ms, max thread)')
  const changeColumn = operators.getByRole('columnheader', { name: /^Delta \/ change/ })
  await expect.poll(async () => { const [column, grid] = [await changeColumn.boundingBox(), await operators.boundingBox()]; return !!column && !!grid && column.x + column.width <= grid.x + grid.width + 1 }).toBe(true)
  // Half the window is enough for only some of each view's toolbar, and the zoom is always part of it.
  for (const side of [l, r]) for (const name of ['Zoom out', 'Zoom in', 'Fit batch']) await expect(side.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  await application.evaluate(({ clipboard }) => clipboard.writeText(''))
  await gridCell(operators, 0, 0).click()
  await page.keyboard.press('Control+A'); await page.keyboard.press('Control+Shift+C')
  await expect.poll(() => application.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/^Operator metric \/ property\tLeft\tRight\tDelta \/ change\r?\nActual rows \(total across threads\)\t/)
  // The statements' table shows on demand, under the operators'.
  const statements = localGrid(comparison, 'Statement differences')
  const statementsToggle = comparison.getByRole('button', { name: 'Statement estimates, parameters, memory grants and warnings', exact: true })
  await expect(statements).toHaveCount(0)
  await statementsToggle.click()
  await expect(statementsToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(statements).toContainText('Estimated statement cost (optimizer units)')
  await expect(operators).toBeVisible()
  await statementsToggle.click()
  await expect(statements).toHaveCount(0)
  if (savedFile) {
    await expect(comparison).toContainText(/revision \d+/)
    await expect(comparison).not.toContainText('Capture provenance unavailable')
    await page.screenshot({ path: resolve('artifacts/plan-comparison.png') })
  }
  if (actualVersusEstimate) { await expect(comparison).toContainText('Estimated'); await expect(comparison).toContainText('Actual') }
  await comparison.getByRole('button', { name: 'Close comparison', exact: true }).click()
  await expect(history()).toBeVisible()
  await expect(comparison).toHaveCount(0)
}
async function close() {
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
}
const watchdog = setTimeout(() => { console.error('Retained plan smoke timed out.'); application?.process()?.kill(); process.exitCode = 1 }, 240_000)
try {
  for (const live of process.env.VARIA_TEST_SQL_SERVER ? [false, true] : [false]) {
    const profile = await mkdtemp(resolve('artifacts', 'retained-profile-')), control = await mkdtemp(resolve('artifacts', 'retained-control-'))
    const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
    delete env.ELECTRON_RUN_AS_NODE
    if (!live) Object.assign(env, { VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control })
    else delete env.VARIA_TEST_BACKEND
    application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
    page = await application.firstWindow(); page.setDefaultTimeout(20_000)
    page.on('pageerror', error => errors.push(error.message))
    await expect(backendReady(page, live ? /\.NET \d+\./ : 'fake')).toBeVisible({ timeout: 30_000 })
    await resizeContent(application, page, 1024, 700)
    if (live) await connectLive(application, page, expect)
    else {
      await page.getByRole('button', { name: 'Connect', exact: true }).first().click()
      const { window: connectWin, dialog } = await connectDialogWindow(application)
      await dialog.getByLabel('Server Name', { exact: true }).fill('retained-test')
      await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
      await dialog.getByLabel('Login', { exact: true }).fill('reader')
      await dialog.getByLabel('Password', { exact: true }).fill('unused')
      await submitConnect(connectWin, dialog)
    }
    await clickQueryPlanOption(page, 'Include Actual Plan')
    await queryBarButton(page, 'Include Client Statistics').click()
    const originalSql = live ? 'SELECT TOP (1) name AS retained_original FROM sys.objects;\nGO 2' : 'ACTUAL_PLAN_FIXTURE'
    await execute(originalSql)
    await enlargeOutput(page)
    queryName = await activeDocumentName(page)
    if (!live) await checkOpeners()
    await showHistory()
    await expect(snapshots().getByRole('option')).toHaveCount(2)
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
    if (!live) await page.screenshot({ path: resolve('artifacts/plan-history.png') })
    const pinned = await snapshots().inputValue()
    await history().getByRole('button', { name: 'Pin snapshot', exact: true }).click()
    await history().locator('summary').first().click()
    await expect(history().getByLabel('Captured SQL context')).toHaveText(originalSql)
    const originalFile = join(control, 'original.sqlplan')
    await application.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, originalFile)
    await history().getByRole('button', { name: 'Save plan as…', exact: true }).click()
    await expect.poll(() => readFile(originalFile, 'utf8').catch(() => '')).toContain('ShowPlanXML')
    const originalXml = await readFile(originalFile, 'utf8')
    await compareHistory()
    // Backend BeginQuery releases the old session's results; history must continue to open/save original XML.
    await query()
    await execute(live ? 'SELECT TOP (2) name AS replaced FROM sys.columns;' : 'ACTUAL_PLAN_FIXTURE')
    await showHistory(); await snapshots().selectOption(pinned)
    const afterFile = join(control, 'after-reexecution.xml')
    await application.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, afterFile)
    await history().getByRole('button', { name: 'Save plan as…', exact: true }).click()
    await expect.poll(() => readFile(afterFile, 'utf8').catch(() => '')).toBe(originalXml)
    // Close Results is a normal command, with no history side effects.
    await query()
    await palette('close results', 'Query: Close Results')
    await showHistory(); await snapshots().selectOption(pinned)
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
    await query()
    await execute(live ? 'SELECT name FROM sys.objects;' : 'ACTUAL_PLAN_FIXTURE')
    // A toolbar estimate must keep just the selected SQL context even if the rest of the editor is invalid.
    await text('SELECT * FROM dbo.VariaRetainedMissing;\nSELECT name FROM sys.objects;')
    await page.keyboard.press('Home'); await page.keyboard.press('Shift+End')
    await clickQueryPlanOption(page, 'Display Estimated Plan')
    await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
    await showHistory(); await snapshots().selectOption({ index: 0 })
    await expect(history().getByLabel('Captured SQL context')).toHaveCount(1)
    await history().locator('summary').first().click()
    await expect(history().getByLabel('Captured SQL context')).toHaveText('SELECT name FROM sys.objects;')
    await expect(history()).toContainText('Selected SQL, starting at line 2')
    await expect(history().locator('summary').first()).toContainText('Estimated')
    if (live) await compareHistory(undefined, true)
    const removed = await snapshots().inputValue()
    await history().getByRole('button', { name: 'Remove snapshot', exact: true }).click()
    await expect(snapshots().getByRole('option').filter({ hasText: 'Estimated' })).toHaveCount(0)
    expect(await snapshots().inputValue()).not.toBe(removed)
    // Mode and returned session identity are retained with a session-aware estimate after history removal.
    await query()
    await estimateChip(page).click()
    await page.getByRole('button', { name: 'Estimate in query session', exact: true }).click()
    await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
    await showHistory(); await snapshots().selectOption({ index: 0 })
    await expect(history().locator('summary').first()).toContainText('Estimated · Query session')
    await history().locator('summary').first().click()
    await expect(history().getByLabel('Captured SQL context')).toHaveText('SELECT name FROM sys.objects;')
    if (live) await expect(history().getByText(/^SPID \d+/)).toBeVisible()
    await history().getByRole('button', { name: 'Remove snapshot', exact: true }).click()
    await expect(snapshots().getByRole('option').filter({ hasText: 'Estimated' })).toHaveCount(0)
    if (live) {
      await query()
      await text("SELECT TOP (1) name AS before_cancel FROM sys.objects;\nGO\nWAITFOR DELAY '00:00:30';")
      await page.keyboard.press('F5')
      await expect(outputPane(page).getByRole('gridcell').first()).toBeVisible()
      await queryBarButton(page, 'Cancel').click()
      await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 30_000 })
      await showHistory(); await snapshots().selectOption({ index: 0 })
      await expect(history().locator('summary').first()).toContainText('canceled · Partial execution')
      await compareHistory()
    }
    await history().getByRole('button', { name: 'Clear unpinned', exact: true }).click()
    await expect(snapshots().getByRole('option')).toHaveCount(1)
    await expect(snapshots()).toHaveValue(pinned)
    // Close every originating document; history is still reachable through Window / palette.
    await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
    await palette('close all', 'File: Close All')
    await showHistory()
    await expect(snapshots()).toHaveValue(pinned)
    // Backend crash invalidates every result handle, without invalidating retained XML.
    await application.evaluate(() => globalThis.__variaTest.kill())
    await expect.poll(() => application.evaluate(() => globalThis.__variaTest.state().generation), { timeout: 30_000 }).toBe(2)
    await expect(backendReady(page, live ? /\.NET \d+\./ : 'fake')).toBeVisible({ timeout: 30_000 })
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
    await history().getByRole('button', { name: 'Open snapshot document', exact: true }).click()
    await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText('Actual Plan.sqlplan')
    await expect(planViewer(page).getByRole('treeitem').first()).toBeVisible()
    await page.screenshot({ path: resolve('artifacts', `retained-plan-${live ? 'live' : 'fake'}.png`) })
    if (!live) await checkEditorPopout()
    await showHistory()
    await expect(snapshots()).toHaveValue(pinned)
    await compareHistory(originalFile)
    await checkLargeComparison({ application, page, folder: control, expect, live })
    await close()
    // A new window/profile launch has no retained history, even with hot-exit documents on disk.
    application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
    page = await application.firstWindow(); page.setDefaultTimeout(20_000)
    await expect(backendReady(page, live ? /\.NET \d+\./ : 'fake')).toBeVisible({ timeout: 30_000 })
    await expect(historyTab()).toHaveCount(0)
    await showHistory(); await expect(history()).toContainText('0 / 32 snapshots')
    await close()
    console.log(`Retained plans passed (${live ? 'SQL Server' : 'fake backend'}): pin, original XML save, re-execution, Close Results, selection context, close tabs, backend loss, reopen, remove, window reset.`)
  }
  expect(errors).toEqual([])
} catch (error) {
  console.error(error)
  await page?.screenshot({ path: resolve('artifacts/retained-plan-failure.png') }).catch(() => {})
  process.exitCode = 1
  await close().catch(() => application?.process()?.kill())
} finally { clearTimeout(watchdog) }
