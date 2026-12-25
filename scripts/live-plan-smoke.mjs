// Real Electron + SQL Server through the normal query toolbar and output tabs. Uses an isolated app profile.
import { electron, expect, within } from './fixtures/smoke.mjs'
import { connectLive } from './fixtures/live-rows.mjs'
import { enlargeOutput } from './fixtures/results-pane.mjs'
import { checkLargePlan } from './fixtures/large-plan.mjs'
import { checkCaptureRecovery } from './fixtures/capture-recovery.mjs'
import { backendReady, clickQueryPlanOption, documentTabs, estimateChip, gridCell, localGrid, outputPane, outputStatus, outputView, planCanvas, planViewer, queryBarButton, queryPlanButton, editorTextbox } from './fixtures/ui.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

if (!process.env.VARIA_TEST_SQL_SERVER) { console.log('Live Plan SQL smoke skipped: set VARIA_TEST_SQL_SERVER to run it.'); process.exit(0) }
await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'live-plan-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
const application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const page = await application.firstWindow()
page.setDefaultTimeout(30_000)
const errors = []
page.on('pageerror', error => errors.push(error.message))
let step = 'startup'
const watchdog = setTimeout(() => { console.error(`Live Plan timed out during ${step}.`); application.process()?.kill('SIGKILL'); process.exit(1) }, 180_000)
async function sql(text) {
  const editor = editorTextbox(page)
  // Use ordinary paste: Monaco can auto-close quotes around Playwright's Input.insertText on Windows.
  await application.evaluate(({ clipboard }, sql) => clipboard.writeText(sql), text)
  await editor.focus(); await page.keyboard.press('Control+A'); await page.keyboard.press('Control+V')
  await page.keyboard.press('F5')
}
try {
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await expect(backendReady(page)).toBeVisible({ timeout: 30_000 })
  await connectLive(application, page, expect)
  await clickQueryPlanOption(page, 'Include Live Plan')
  await expect(queryPlanButton(page)).toHaveText('Live Plan')
  await expect(queryPlanButton(page)).toHaveAttribute('data-active', '')
  await queryBarButton(page, 'Include Client Statistics').click()
  step = 'first live sample'
  // Bound the work independently of the SQL Server version's metadata count while retaining observable live progress (~7 s on CI).
  const aggregate = "WITH source AS (SELECT TOP (950) object_id FROM sys.all_objects ORDER BY object_id) SELECT SUM(CONVERT(bigint,CHECKSUM(HASHBYTES('SHA2_256',CONCAT(a.object_id,':',b.object_id))))) AS measured FROM source a CROSS JOIN source b OPTION(MAXDOP 1);"
  await sql('SET STATISTICS XML ON; ' + aggregate)
  await expect(outputStatus(page)).toContainText(/^Executing/)
  await enlargeOutput(page)
  await outputView(page, /^Execution plan/).click()
  const viewer = planViewer(page), canvas = planCanvas(page)
  await expect(canvas.locator('canvas')).toHaveCount(1)
  await expect(viewer.getByRole('radio', { name: 'Live', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.screenshot({ path: resolve('artifacts/live-plan-running.png') })
  step = 'selecting the live operator'
  const operator = viewer.getByRole('treeitem').filter({ hasText: /Nested Loops/ }).first()
  await operator.click()
  const selected = await operator.getAttribute('id')
  await canvas.evaluate(element => { window.__beforeCollapseCanvas = element.querySelector('canvas') })
  await viewer.getByRole('button', { name: 'Collapse inputs', exact: true }).click()
  await expect(operator).toHaveAttribute('aria-expanded', 'false')
  await expect(operator).toContainText('Inputs collapsed')
  await expect(viewer.getByRole('button', { name: 'Expand inputs', exact: true })).toBeVisible()
  expect(await canvas.evaluate(element => element.querySelector('canvas') === window.__beforeCollapseCanvas)).toBe(true)
  await expect(operator).toContainText('Live partial')
  await expect(viewer.getByRole('button', { name: 'Go to XML', exact: true })).toBeDisabled()
  await viewer.getByRole('button', { name: 'Reset zoom to 100%', exact: true }).click()
  await viewer.getByRole('button', { name: 'Zoom in', exact: true }).click()
  const zoom = await viewer.getByRole('button', { name: 'Reset zoom to 100%', exact: true }).innerText()
  await canvas.evaluate(element => { window.__livePlanCanvas = element.querySelector('canvas') })
  const rowValue = () => viewer.locator('dt').filter({ hasText: /^Actual rows · total$/ }).locator('+ dd').innerText()
  step = 'changing live rows'
  const before = await rowValue()
  await expect.poll(rowValue, { timeout: 15_000 }).not.toBe(before)
  console.log('Live Plan: operator rows changed while executing.')
  expect(await canvas.evaluate(element => window.__livePlanCanvas === element.querySelector('canvas'))).toBe(true)
  await expect(page.locator(`[id="${selected}"]`)).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`[id="${selected}"]`)).toHaveAttribute('aria-expanded', 'false')
  await expect(viewer.getByRole('button', { name: 'Reset zoom to 100%', exact: true })).toHaveText(zoom)
  step = 'actual completion'
  await expect(outputStatus(page)).toContainText(/^Completed/, { timeout: 60_000 })
  await expect(viewer.getByRole('radio', { name: 'Actual', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator(`[id="${selected}"]`)).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator(`[id="${selected}"]`)).toHaveAttribute('aria-expanded', 'false')
  await expect(viewer.getByRole('button', { name: 'Reset zoom to 100%', exact: true })).toHaveText(zoom)
  expect(await canvas.evaluate(element => window.__livePlanCanvas === element.querySelector('canvas'))).toBe(true)
  await expect(viewer.getByText('Partial live snapshot', { exact: true })).toHaveCount(0)
  await expect(viewer.getByRole('button', { name: 'Open plan document', exact: true })).toBeEnabled()
  await expect(viewer.getByRole('button', { name: 'Go to XML', exact: true })).toBeEnabled()
  await expect(page.locator(`[id="${selected}"]`)).toContainText('Actual')
  await page.screenshot({ path: resolve('artifacts/live-plan-actual.png') })
  console.log('Live Plan: actual capture preserved canvas, selection and zoom.')
  const origin = await documentTabs(page).getByRole('tab', { selected: true }).getAttribute('aria-label')
  await viewer.getByRole('button', { name: 'Go to XML', exact: true }).click()
  await expect(page.getByRole('radio', { name: 'XML source', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('radio', { name: 'Graph', exact: true }).click()
  await expect(planViewer(page).getByRole('treeitem', { selected: true })).toContainText('Nested Loops')
  await documentTabs(page).getByRole('tab', { name: origin, exact: true }).click()
  step = 'client statistics'
  await outputView(page, 'Client Statistics').click()
  const statistics = localGrid(outputPane(page), 'Client statistics comparison')
  // The report's fifth row (the provider's order): its Run column.
  await expect(gridCell(statistics, 4, 0)).toHaveText('Server round trips')
  await expect(gridCell(statistics, 4, 1)).toHaveText('1')
  await expect(page.getByLabel('Statistics execution').getByRole('option')).toContainText(['live plan'])
  // Cancel a later long statement: earlier completed plans and every GO repetition remain distinct.
  step = 'canceling repeated batches'
  await sql("SET STATISTICS XML OFF; SELECT TOP (1) name AS before_live FROM sys.all_objects ORDER BY object_id;\nGO 2\n" + aggregate.replace('CROSS JOIN source b', 'CROSS JOIN source b CROSS JOIN source c'))
  await outputView(page, /^Execution plan/).click()
  await expect(planViewer(page).getByRole('radio', { name: 'Live', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  await queryBarButton(page, 'Cancel').click()
  await expect(outputStatus(page)).toContainText(/^Canceled/, { timeout: 30_000 })
  await expect(planViewer(page).getByRole('combobox', { name: 'Plan statement' }).getByRole('option')).toHaveCount(3)
  await page.screenshot({ path: resolve('artifacts/live-plan-partial.png') })
  console.log('Live Plan: cancellation preserved GO repetitions and partial data.')
  // Estimating after a live execution preserves its results and toggles; the next F5 returns to Live/Actual output.
  step = 'estimation after live capture'
  const editor = editorTextbox(page)
  await editor.focus(); await page.keyboard.press('Control+A'); await page.keyboard.insertText('SELECT 1 AS estimated_after_live;')
  await clickQueryPlanOption(page, 'Display Estimated Plan')
  await expect(estimateChip(page)).toHaveText('Estimated · Isolated')
  await expect(planCanvas(page).locator('canvas')).toHaveCount(1)
  await expect(planViewer(page).getByRole('radio', { name: 'Live', exact: true })).toHaveCount(0)
  await expect(queryPlanButton(page)).toHaveText('Live Plan')
  await sql('SELECT name AS executed_after_estimate FROM sys.databases WHERE database_id = 1;')
  await expect(outputStatus(page)).toContainText(/^Completed/)
  await outputView(page, /^Execution plan/).click()
  await expect(outputPane(page).locator('[data-estimated-plan]')).toHaveCount(0)
  await expect(estimateChip(page)).toHaveCount(0)
  await expect(planViewer(page).getByRole('radio', { name: 'Actual', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(planViewer(page).getByRole('combobox', { name: 'Plan statement' }).getByRole('option')).toHaveCount(1)
  expect(errors).toEqual([])
  step = 'backend loss and collector recovery'
  await checkCaptureRecovery({ application, page, expect, run: sql, aggregate })
  step = 'large saved plan'
  await checkLargePlan({ application, page, profile, expect })
  expect(errors).toEqual([])
  console.log('Live Plan: changing real operator rows; stable Pixi canvas, zoom and selection through actual capture; canceled partial plan and GO repetitions.')
} catch (error) {
  console.error(`Live Plan failed during ${step}.`)
  console.error(error)
  await page.screenshot({ path: resolve('artifacts/live-plan-failure.png'), timeout: 5000 }).catch(() => {})
  throw error
} finally {
  // A failed assertion can leave SQL running. Close may be refused by Keep Running; never hide the failure behind teardown.
  const closed = await within(application.close().then(() => true), 10_000, () => false).catch(() => false)
  if (!closed) { console.error('Live Plan: app shutdown did not complete.'); application.process()?.kill('SIGKILL'); process.exitCode = 1 }
  clearTimeout(watchdog)
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
