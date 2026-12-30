// Real Electron entry points; optional part B uses SQL Server and an isolated profile. No renderer test hook starts an estimate.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { connectLive } from './fixtures/live-rows.mjs'
import { enlargeOutput, sizeOutput } from './fixtures/results-pane.mjs'
import { focusRingSides } from './fixtures/focus-ring.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { checkCanvasUx } from './fixtures/plan-canvas-ux.mjs'
import { backendReady, caretStatus, inputModeStatus, clickQueryPlanOption, connectDialogWindow, localGrid, estimateChip, estimateDetails, planCanvas, planViewer, queryBarButton, queryPlanButton, queryPlanOption, documentTabs, editorGroups, editorSlotMismatches, outputPane, outputPosition, outputSash, outputView, outputViews, selectOpenDocument, submitConnect, editorTextbox, toasts } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

await mkdir('artifacts', { recursive: true })
let application, page
const failures = []
const watchdog = setTimeout(() => { console.error('Estimated plan suite timed out.'); application?.process()?.kill(); process.exitCode = 1 }, 180_000)
const textbox = () => editorTextbox(page)
async function text(sql) { await textbox().focus(); await page.keyboard.press('Control+A'); await page.keyboard.insertText(sql) }
async function close() {
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
}
try {
  for (const live of process.env.VARIA_TEST_SQL_SERVER ? [false, true] : [false]) {
    const profile = await mkdtemp(resolve('artifacts', 'estimated-profile-'))
    const control = await mkdtemp(resolve('artifacts', 'estimated-control-'))
    const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
    delete env.ELECTRON_RUN_AS_NODE
    if (!live) Object.assign(env, { VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control })
    else delete env.VARIA_TEST_BACKEND
    application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
    page = await application.firstWindow()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => failures.push(error.message))
    await expect(backendReady(page, live ? /\.NET \d+\./ : 'fake')).toBeVisible({ timeout: 30_000 })
    // Windows CI has a 1024x768 display. Exercise that layout everywhere instead of relying on the host's screen.
    await resizeContent(application, page, 1024, 700)
    await queryPlanButton(page).click()
    await expect(queryPlanOption(page, 'Display Estimated Plan')).toBeDisabled()
    await page.keyboard.press('Escape')
    if (live) await connectLive(application, page, expect)
    else {
      await page.getByRole('button', { name: 'Connect', exact: true }).first().click()
      const { window: connectWin, dialog } = await connectDialogWindow(application)
      await dialog.getByLabel('Server Name', { exact: true }).fill('estimated-test')
      // Fake connections must not depend on Windows identity or a Kerberos ticket on the host.
      await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
      await dialog.getByLabel('Login', { exact: true }).fill('reader')
      await dialog.getByLabel('Password', { exact: true }).fill('unused')
      await submitConnect(connectWin, dialog)
    }
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    // All three features coexist: an estimate preserves ordinary grids, actual capture and the statistics trial.
    await clickQueryPlanOption(page, 'Include Actual Plan')
    await queryBarButton(page, 'Include Client Statistics').click()
    await text(live ? 'SELECT COUNT_BIG(*) AS first_value FROM sys.objects;\nGO\nSELECT COUNT_BIG(*) AS second_value FROM sys.columns;' : 'ACTUAL_PLAN_FIXTURE')
    await page.keyboard.press('F5')
    // Execute morphs to Cancel while live Actual Plan capture runs; allow generous time under CI load.
    await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 20_000 })
    await expect(outputView(page, 'Execution plan, 2 plans')).toBeVisible()
    const firstCell = outputPane(page).getByRole('grid', { name: /^Result 1 of/ }).getByRole('gridcell').first()
    // The result summary can arrive before the worker paints this cell's page.
    await expect(firstCell).toHaveText(/^\d+$/)
    const retainedValue = await firstCell.innerText()
    if (!live) {
      // Beside the editor the pane has two toolbar rows. Its four tabs stay in place whichever is chosen.
      await outputPosition(page).click()
      await expect(outputSash(page)).toHaveAttribute('aria-orientation', 'vertical')
      const tabs = outputViews(page).getByRole('tab')
      await expect(tabs).toHaveCount(4)
      for (const width of [380, 330]) {
        await expect.poll(() => sizeOutput(page, width)).toBe(width)
        const places = () => tabs.evaluateAll(items => items.map(item => { const box = item.getBoundingClientRect(); return [box.x, box.width].map(value => Math.round(value * 10) / 10) }))
        await tabs.first().click()
        const before = await places()
        for (const at of [1, 2, 3, 0]) {
          await tabs.nth(at).click()
          await expect(tabs.nth(at)).toHaveAttribute('aria-selected', 'true')
          expect(await places(), `tab ${at} at ${width} px`).toEqual(before)
        }
      }
      await outputPosition(page).click()
      await expect(outputSash(page)).toHaveAttribute('aria-orientation', 'horizontal')
    }
    await outputView(page, 'Client Statistics').click()
    const statistics = localGrid(outputPane(page), 'Client statistics comparison')
    // The live sys.objects plan can have a budget notice.
    if (!live) await writeFile(join(control, 'estimate-notice'), '')
    await expect(statistics.getByRole('columnheader', { name: 'Run 1', exact: true })).toBeVisible()
    await text('SELECT name FROM sys.objects;')
    await page.keyboard.press(`${mod}+l`)
    await expect(estimateChip(page)).toHaveText('Estimated · Isolated')
    if (!live) {
      const notice = planViewer(page).getByRole('button', { name: '1 Plan Notice', exact: true })
      // In view beside the controls a narrow toolbar scrolls, not among them.
      await expect(notice).toBeInViewport({ ratio: 1 })
      await notice.click()
      await expect(page.getByRole('listitem').filter({ hasText: /Some plan text, properties or diagnostic details/ })).toBeInViewport()
      await page.keyboard.press('Escape')
      await expect(notice).toBeFocused()
    }
    // The toolbar keeps to one row, so the graph has most of even a short output.
    await expect(planCanvas(page).locator('canvas')).toBeInViewport({ ratio: 0.95, timeout: 15_000 })
    await expect.poll(async () => (await planCanvas(page).boundingBox())?.height).toBeGreaterThanOrEqual(48)
    console.log('Compact estimated plan height:', (await planCanvas(page).boundingBox()).height)
    await page.screenshot({ path: resolve('artifacts', live ? 'estimated-plan-compact-live.png' : 'estimated-plan-compact.png') })
    const compactOperator = planViewer(page).getByRole('treeitem').first()
    await compactOperator.scrollIntoViewIfNeeded()
    await expect(compactOperator).toBeInViewport()
    const estimateTab = outputView(page, 'Execution plan, Estimated')
    await expect(estimateTab).toHaveAttribute('aria-selected', 'true')
    // Narrow output keeps its accessible name and folds the count. A wider editor draws the badge again.
    const planCount = estimateTab.getByText('1', { exact: true })
    await expect(planCount).toBeHidden()
    await resizeContent(application, page, 1430, 700)
    await expect(planCount).toBeVisible()
    await resizeContent(application, page, 1024, 700)
    await expect(queryPlanButton(page)).toHaveText('Actual Plan')
    await expect(queryBarButton(page, 'Include Client Statistics')).toHaveAttribute('aria-pressed', 'true')
    await outputView(page, 'Client Statistics').click()
    await expect(statistics.getByRole('columnheader', { name: 'Run 1', exact: true })).toBeVisible()
    await expect(statistics.getByRole('columnheader', { name: /Previous \(run/ })).toHaveCount(0)
    await outputView(page, /^Results,/).click()
    await expect(firstCell).toHaveText(retainedValue)
    // Returning to a query keeps the output the user selected, even while that query retains an estimate.
    await page.keyboard.press(`${mod}+n`)
    await selectOpenDocument(page, /^SQLQuery1/)
    await expect(outputView(page, /^Results,/)).toHaveAttribute('aria-selected', 'true')
    await expect(firstCell).toHaveText(retainedValue)
    await outputView(page, 'Execution plan, Estimated').click()
    // Leave room below wrapped plan tools for the outline rows.
    await enlargeOutput(page)
    await expect(planViewer(page).getByRole('treeitem').first()).toBeVisible()
    await expect(planViewer(page).getByRole('treeitem').first()).toBeInViewport()
    await planViewer(page).getByRole('treeitem').first().click()
    await expect(planViewer(page).getByRole('complementary', { name: 'Plan properties' })).toContainText('Estimated rows')
    // The outline copies its selected operator as one tab-separated row (Operator, Object, Estimated subtree cost, Rows):
    // Ctrl+C in the tree, or Copy on a row's menu, with a header line only when Include column headers when copying is on.
    const clipboardText = () => application.evaluate(({ clipboard }) => clipboard.readText())
    const operatorTree = planViewer(page).getByRole('tree', { name: 'Plan operators', exact: true })
    const firstOperator = planViewer(page).getByRole('treeitem').first()
    // The row shows the operator first, then its object and rows on a second line.
    const nameOf = async item => (await item.innerText()).split(/\n| · /)[0].trim()
    const rowOf = name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\t[^\\t\\r\\n]*\\t[^\\t\\r\\n]+\\t(Est\\.|Actual|Live partial|Rows unavailable)[^\\t\\r\\n]*$`)
    const operatorRow = rowOf(await nameOf(firstOperator))
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await operatorTree.focus()
    await page.keyboard.press(`${mod}+c`)
    await expect.poll(clipboardText).toMatch(operatorRow)
    // Its focus ring is clear of the divider beside Object Explorer, and drawn over the selected first row, whose own 1 px
    // outline lies above it. The click gave it focus from the mouse, and neither focus() nor Ctrl+C counts as the keyboard,
    // so a plain key has to come first for the ring to show.
    await page.keyboard.press('Shift')
    await expect(operatorTree).toBeFocused()
    await expect.poll(() => focusRingSides(page, operatorTree)).toMatchObject({ left: 2, right: 2, top: 3 })
    // Edit › Copy reaches the focused outline as a copy event, and copies the operator as Ctrl+C does.
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await operatorTree.dispatchEvent('copy')
    await expect.poll(clipboardText).toMatch(operatorRow)
    expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.copyColumnHeaders': true }))).ok).toBe(true)
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    // A right-click on another operator selects it and copies that one.
    const secondOperator = planViewer(page).getByRole('treeitem').nth(1)
    const secondRow = rowOf(await nameOf(secondOperator))
    await secondOperator.click({ button: 'right' })
    await expect(secondOperator).toHaveAttribute('aria-selected', 'true')
    await page.getByRole('menu', { name: 'Plan outline', exact: true }).getByRole('menuitem', { name: /^Copy/ }).click()
    await expect.poll(async () => (await clipboardText()).split(/\r?\n/)).toEqual(['Operator\tObject\tEstimated subtree cost\tRows', expect.stringMatching(secondRow)])
    await firstOperator.click()
    expect((await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.copyColumnHeaders': null }))).ok).toBe(true)
    // Properties: Copy Value copies the value of the fact right-clicked, and Copy its name and value.
    const planProperties = planViewer(page).getByRole('complementary', { name: 'Plan properties' })
    const rowsFact = planProperties.getByText('Estimated rows per execution', { exact: true })
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await rowsFact.click({ button: 'right' })
    await page.getByRole('menu', { name: 'Plan properties', exact: true }).getByRole('menuitem', { name: 'Copy Value', exact: true }).click()
    await expect.poll(clipboardText).not.toBe('before')
    const rowsValue = await clipboardText()
    expect(rowsValue).not.toMatch(/[\t\r\n]/)
    await rowsFact.click({ button: 'right' })
    await page.getByRole('menu', { name: 'Plan properties', exact: true }).getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await expect.poll(clipboardText).toBe(`Estimated rows per execution\t${rowsValue}`)
    // Text selected across two facts by a drag: Copy takes both.
    const executionsFact = planProperties.getByText('Estimated executions', { exact: true })
    const from = await rowsFact.boundingBox(), to = await executionsFact.locator('xpath=..').boundingBox()
    await page.mouse.move(from.x + 1, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width - 2, to.y + to.height - 2, { steps: 8 })
    await page.mouse.up()
    expect(await page.evaluate(() => getSelection()?.toString() ?? '')).toContain('Estimated executions')
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await rowsFact.click({ button: 'right' })
    await page.getByRole('menu', { name: 'Plan properties', exact: true }).getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await expect.poll(async () => (await clipboardText()).split(/\r?\n/)).toEqual([`Estimated rows per execution\t${rowsValue}`, expect.stringMatching(/^Estimated executions\t[^\t]+$/)])
    // Edit › Copy (Electron's copy role) with the outline focused copies the operator, not the facts still selected.
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await operatorTree.focus()
    // The page's own window, found by its title: a test window may not hold the system's focus.
    const pageTitle = await page.title()
    expect(await application.evaluate(({ BrowserWindow }, title) => { const window = BrowserWindow.getAllWindows().find(item => item.getTitle() === title); window?.webContents.copy(); return !!window }, pageTitle)).toBe(true)
    await expect.poll(clipboardText).toMatch(operatorRow)
    await page.evaluate(() => getSelection()?.removeAllRanges())
    console.log('Plan copy checks: the outline copies its operator with Ctrl+C and its menu, and Properties copies a value or a name and value.')
    await planViewer(page).getByRole('button', { name: 'Fit Batch', exact: true }).click()
    await page.screenshot({ path: resolve('artifacts', live ? 'estimated-plan-live.png' : 'estimated-plan-fake.png') })
    await planViewer(page).getByRole('button', { name: 'Open Plan Document', exact: true }).click()
    await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText('Estimated Plan 1')
    const save = join(control, 'estimated.sqlplan')
    await application.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, save)
    await page.keyboard.press(`${mod}+s`)
    await expect.poll(() => readFile(save, 'utf8').catch(() => '')).toContain('ShowPlanXML')
    if (live) expect(await readFile(save, 'utf8')).not.toContain('RunTimeCountersPerThread')
    await selectOpenDocument(page, /^SQLQuery1/)
    // A toolbar click keeps Monaco's selection: the erroneous first line must not be submitted.
    await text('SELECT * FROM dbo.VariaEstimateMissing;\nSELECT name FROM sys.objects;')
    await page.keyboard.press('Home'); await page.keyboard.press('Shift+End')
    await clickQueryPlanOption(page, 'Display Estimated Plan')
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
    if (!live) {
      const calls = parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8'))
      expect(calls.filter(call => call.method === 'plans.estimate').at(-1).params).toMatchObject({ sql: 'SELECT name FROM sys.objects;', startLine: 2 })
      expect(calls.filter(call => call.method === 'query.execute')).toHaveLength(1)
    }
    if (live) {
      await text('SET SHOWPLAN_XML OFF\nGO\nSELECT 1;')
      await clickQueryPlanOption(page, 'Display Estimated Plan')
      await expect(outputPane(page).locator('[data-estimated-plan]').getByRole('alert')).toContainText('Remove SHOWPLAN', { timeout: 15_000 })
      await text('CREATE TABLE #estimate_ui(n int); INSERT #estimate_ui VALUES(42); SET ARITHABORT OFF; SET TEXTSIZE 1234; BEGIN TRAN;')
      await page.keyboard.press('F5')
      // Execute morphs to Cancel while live Actual Plan capture runs; wait generously for execution to settle.
      await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 20_000 })
      await text('SELECT * FROM dbo.VariaEstimateMissing;\nSELECT n FROM #estimate_ui;')
      await page.keyboard.press('Home'); await page.keyboard.press('Shift+End')
      await clickQueryPlanOption(page, 'Display Estimated Plan')
      await expect(outputPane(page).locator('[data-estimated-plan]').getByRole('alert')).toContainText('#estimate_ui', { timeout: 15_000 })
      // Switch mode through the header's chip. The second line stays selected and can see the original session's temp table.
      await estimateChip(page).click()
      await page.getByRole('button', { name: 'Estimate in Query Session', exact: true }).click()
      await expect(estimateChip(page)).toHaveText('Estimated · Query session', { timeout: 15_000 })
      await estimateChip(page).click()
      await expect(estimateDetails(page)).toContainText('@@ROWCOUNT and @@ERROR')
      await page.keyboard.press('Escape')
      await expect(estimateDetails(page)).toHaveCount(0)
      await expect(planCanvas(page).locator('canvas')).toHaveCount(1, { timeout: 15_000 })
      await page.screenshot({ path: resolve('artifacts', 'estimated-plan-session-live.png') })
      // The dedicated Query menu action uses the same selected statement and session mode.
      await page.getByRole('menubar', { name: 'Application menu', exact: true }).getByRole('menuitem', { name: 'Query', exact: true }).click()
      await page.getByRole('menu', { name: 'Query', exact: true }).getByRole('menuitem', { name: 'Display Estimated Plan in Query Session', exact: true }).click()
      await expect(planCanvas(page).locator('canvas')).toHaveCount(1, { timeout: 15_000 })
      await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 20_000 })
      await text('SELECT @@TRANCOUNT AS open_transactions, n FROM #estimate_ui;')
      await page.keyboard.press('F5')
      await expect(outputPane(page).getByRole('gridcell', { name: '42', exact: true })).toBeVisible({ timeout: 20_000 })
      await expect(outputPane(page).getByRole('gridcell', { name: '1', exact: true })).toBeVisible({ timeout: 20_000 })
      await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 20_000 })
      await text('ROLLBACK; SELECT 42 AS ordinary;')
      await page.keyboard.press('F5')
      await expect(outputPane(page).getByRole('gridcell', { name: '42', exact: true })).toBeVisible({ timeout: 20_000 })
      await expect(outputPane(page).locator('[data-estimated-plan]')).toHaveCount(0)
      // A streamed row can precede actual-capture cleanup; close only after the execution has settled.
      await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled({ timeout: 20_000 })
    }
    // A query with only an estimate has no ordinary ResultsService run to supply its Ctrl+R restore view.
    await selectOpenDocument(page, /^SQLQuery2/)
    await text('SELECT name FROM sys.objects;')
    await page.keyboard.press(`${mod}+l`)
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
    await textbox().focus()
    await page.keyboard.press(`${mod}+r`)
    await expect(planViewer(page)).toBeHidden()
    await page.keyboard.press(`${mod}+r`)
    await expect(planViewer(page)).toBeVisible()
    await editorTextbox(page).focus()
    await page.keyboard.press('F6')
    await expect(planCanvas(page)).toBeFocused()
    await page.keyboard.press('Shift+F6')
    await expect(editorTextbox(page)).toBeFocused()
    // A saved plan is often one long line. Go to XML scrolls to an operator past the columns Monaco draws on its own.
    // The comment makes the fake backend answer with these node ids.
    const oneLinePlan = statements => `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5"><!-- large-outline --><BatchSequence><Batch><Statements><StmtSimple StatementText="${'SELECT 1; '.repeat(statements)}" StatementType="SELECT"><QueryPlan><RelOp NodeId="0" PhysicalOp="Stream Aggregate" LogicalOp="Aggregate" EstimateRows="1"><StreamAggregate><RelOp NodeId="1" PhysicalOp="Index Scan" LogicalOp="Index Scan" EstimateRows="1" /></StreamAggregate></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`
    const element = page.getByRole('code').getByText('"Index Scan"', { exact: true }).first(), read = page.getByRole('code').getByText('"Stream Aggregate"', { exact: true }).first()
    const goToElement = async (name, statements) => {
      const file = join(control, name)
      await writeFile(file, oneLinePlan(statements))
      await application.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, file)
      await page.keyboard.press(`${mod}+o`)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText(name)
      await planViewer(page).getByRole('treeitem').filter({ hasText: 'Index Scan' }).first().click()
      await planViewer(page).getByRole('button', { name: 'Go to XML', exact: true }).click()
      await expect(element).toBeInViewport()
    }
    // Read on along the line, away from the operator, and to another tab: the plan comes back where it was being read.
    const readOnAndReturn = async name => {
      await element.hover()
      // Some hundred pixels at a time and no pause between: the way there is long, and the two are a few hundred apart.
      await expect(async () => {
        await page.mouse.wheel(-120, 0)
        await expect(element).not.toBeInViewport({ timeout: 50 })
      }).toPass({ intervals: [0], timeout: 15000 })
      await expect(read).toBeInViewport()
      await selectOpenDocument(page, /^SQLQuery2/)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText('SQLQuery2')
      await documentTabs(page).getByRole('tab', { name, exact: true }).click()
      await expect(read).toBeInViewport()
      await expect(element).not.toBeInViewport()
      await page.keyboard.press(`${mod}+w`)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).not.toContainText(name)
    }
    // A line Monaco draws whole by itself returns to its caret unless the place is kept.
    await goToElement('short-line.sqlplan', 500)
    await readOnAndReturn('short-line.sqlplan')
    await goToElement('one-line.sqlplan', 1_200)
    // Each editor group has its own editor: the one the plan moves to draws the line as far and shows the same place.
    const planTab = documentTabs(page).getByRole('tab', { name: 'one-line.sqlplan', exact: true })
    for (const [item, groups] of [['Split Right', 2], ['Move to Previous Group', 1]]) {
      await planTab.click({ button: 'right' })
      await page.getByRole('menu', { name: 'Query tab', exact: true }).getByRole('menuitem', { name: item, exact: true }).click()
      await expect(editorGroups(page)).toHaveCount(groups)
      await expect(element).toBeInViewport()
    }
    await readOnAndReturn('one-line.sqlplan')
    if (live) {
      // Saved XML uses the same parser and diagnostic UI as captured plans, through the normal Open entry point.
      await application.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, resolve('tests/fixtures/plans/diagnostics.sqlplan'))
      await page.keyboard.press(`${mod}+o`)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText('diagnostics.sqlplan')
      // A saved plan owns its whole document area. Query shortcuts leave that document in place.
      await expect(outputPane(page)).toHaveCount(0)
      // Each says why, in a notification that would lie over the end of the plan's properties read below.
      const queryRequired = toasts(page).filter({ hasText: 'Open a query first.' })
      for (const key of [`${mod}+r`, 'F6']) {
        await page.keyboard.press(key)
        await queryRequired.getByRole('button', { name: 'Dismiss notification', exact: true }).click()
        await expect(queryRequired).toHaveCount(0)
      }
      await expect(outputPane(page)).toHaveCount(0)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText('diagnostics.sqlplan')
      const viewer = planViewer(page), properties = viewer.getByRole('complementary', { name: 'Plan properties' })
      await viewer.getByRole('treeitem').filter({ hasText: 'Index Seek' }).click()
      await properties.getByText('Predicates (3)', { exact: true }).click()
      await expect(properties).toContainText('Seek Prefix')
      await expect(properties).toContainText('Residual')
      // The operator's facts come first; the statement's wait in a closed section below them.
      await properties.getByText(/^Statement properties/).click()
      await properties.getByText('Parameters (2)', { exact: true }).click()
      await expect(properties).toContainText("N'完了'")
      await properties.getByText('Missing indexes (1)', { exact: true }).click()
      await expect(properties).toContainText('INCLUDE')
      await viewer.getByRole('combobox', { name: 'Operator Ranking' }).selectOption('cpu')
      await expect(viewer.getByRole('treeitem').first()).toContainText('Sort · Warning · 18 ms')
      await expect(viewer.getByRole('treeitem').nth(1)).toContainText('Index Seek · 0 ms')
      await viewer.getByRole('treeitem').first().click()
      await properties.getByText('Spill details (2)', { exact: true }).click()
      await expect(properties).toContainText('WritesToTempDb')
      await properties.getByText('Thread runtime (3 entries)', { exact: true }).click()
      await expect(properties.getByText('Thread 0 · entry 1', { exact: true })).toBeVisible()
      await viewer.getByRole('combobox', { name: 'Operator Ranking' }).selectOption('rows')
      await expect(viewer.getByRole('treeitem').first()).toContainText('5× underestimate')
      await expect(caretStatus(page)).toHaveCount(0)
      await expect(inputModeStatus(page)).toHaveCount(0)
      await page.screenshot({ path: resolve('artifacts', 'plan-diagnostics.png') })
      await page.getByRole('group', { name: 'Execution plan document views' }).getByRole('radio', { name: 'XML source', exact: true }).click()
      await expect(page.getByRole('code')).toContainText('ShowPlanXML')
      await expect(caretStatus(page)).toBeVisible()
      await expect(inputModeStatus(page)).toBeVisible()
      await page.screenshot({ path: resolve('artifacts', 'plan-diagnostics-source.png') })
      await page.getByRole('radio', { name: 'Graph', exact: true }).click()
      await expect(caretStatus(page)).toHaveCount(0)
      await expect(inputModeStatus(page)).toHaveCount(0)
      // A document-tab round trip while XML source is showing leaves the graph selection independent of the unmoved XML caret.
      const views = page.getByRole('group', { name: 'Execution plan document views' })
      await viewer.getByRole('treeitem').filter({ hasText: 'Sort' }).first().click()
      await viewer.getByRole('button', { name: 'Go to XML', exact: true }).click()
      await expect(views.getByRole('radio', { name: 'XML source', exact: true })).toHaveAttribute('aria-checked', 'true')
      await views.getByRole('radio', { name: 'Graph', exact: true }).click()
      await expect(viewer.getByRole('treeitem', { selected: true })).toContainText('Sort')
      await viewer.getByRole('treeitem').filter({ hasText: 'Index Seek' }).first().click()
      await views.getByRole('radio', { name: 'XML source', exact: true }).click()
      await page.keyboard.press(`${mod}+n`)
      await expect(documentTabs(page).getByRole('tab', { selected: true })).not.toContainText('diagnostics.sqlplan')
      await selectOpenDocument(page, /diagnostics\.sqlplan/)
      await expect(views.getByRole('radio', { name: 'XML source', exact: true })).toHaveAttribute('aria-checked', 'true')
      await views.getByRole('radio', { name: 'Graph', exact: true }).click()
      await expect(viewer.getByRole('treeitem', { selected: true })).toContainText('Index Seek')
      await checkCanvasUx({ application, page, expect })
    }
    // Two plan documents showing XML share their group's editor. The tools row above it is rendered back after the editor
    // moves in, so the editor is measured again once the row is there and ends the size of its slot.
    const planViews = page.getByRole('group', { name: 'Execution plan document views' })
    for (const file of ['diagnostics.sqlplan', 'multiple.sqlplan']) {
      // The live part above leaves the first plan open.
      if (await documentTabs(page).getByRole('tab').filter({ hasText: file }).count()) await selectOpenDocument(page, new RegExp(file.replace('.', '\\.')))
      else {
        await application.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, resolve('tests/fixtures/plans', file))
        await page.keyboard.press(`${mod}+o`)
      }
      await expect(documentTabs(page).getByRole('tab', { selected: true })).toContainText(file)
      await planViews.getByRole('radio', { name: 'XML source', exact: true }).click()
      await expect(page.getByRole('code')).toContainText('ShowPlanXML')
    }
    await selectOpenDocument(page, /diagnostics\.sqlplan/)
    await expect(planViews.getByRole('radio', { name: 'XML source', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect.poll(() => editorSlotMismatches(page)).toEqual([])
    await close()
    console.log(`Estimated plan Electron checks passed (${live ? 'SQL Server' : 'fake backend'}).`)
  }
  expect(failures).toEqual([])
} catch (error) {
  console.error(error)
  await page?.screenshot({ path: resolve('artifacts', 'estimated-plan-failure.png') }).catch(() => {})
  process.exitCode = 1
  await close().catch(() => application?.process()?.kill())
} finally { clearTimeout(watchdog) }
