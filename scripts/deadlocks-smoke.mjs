// Deadlock Graph Viewer smoke suite (QOL-17) on the fake backend: opens a fixture .xdl file and finds the graph
// toolbar, node strip, and inspector (SQL input buffer + Lock Matrix) by ARIA role; verifies File: Open Deadlock Graph…
// opens the file dialog with "Deadlock graphs (*.xdl)" first under a deadlock title; connects to the fake backend and
// opens Tools: View Recent Deadlocks… to verify live list + graph rendering.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  activeDocument, backendReady, caretStatus, connectDialogWindow, deadlockEvents, deadlockInspector, deadlockNodes, deadlockToolbar, inputModeStatus,
  quickInputBox, quickInputRows, submitConnect, toolbarButton
} from './fixtures/ui.mjs'

const fixtureXdl = `<deadlock-list>
  <deadlock victim="procA">
    <victim-list><victimProcess id="procA" /></victim-list>
    <process-list>
      <process id="procA" spid="54" loginname="app_orders" hostname="APP-WEST-01" clientapp="OrderService" waittime="1420" isolationlevel="read committed (2)" currentdbname="SalesDb">
        <executionStack><frame procname="SalesDb.dbo.usp_UpdateOrder" line="42">UPDATE dbo.Orders SET Status = 'Shipped' WHERE OrderId = @Id;</frame></executionStack>
        <inputbuf>EXEC dbo.usp_UpdateOrder @OrderId = 9001;</inputbuf>
      </process>
      <process id="procB" spid="61" loginname="svc_batch" hostname="BATCH-02" clientapp="ReconcileJob" waittime="1180" isolationlevel="serializable (4)" currentdbname="SalesDb">
        <executionStack><frame procname="SalesDb.dbo.usp_Reconcile" line="19">UPDATE dbo.Inventory SET Qty = Qty - 1 WHERE SkuId = @SkuId;</frame></executionStack>
        <inputbuf>EXEC dbo.usp_Reconcile @BatchId = 44;</inputbuf>
      </process>
    </process-list>
    <resource-list>
      <keylock hobtid="72057594043105280" dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" id="lock1" mode="X">
        <owner-list><owner id="procB" mode="X" /></owner-list>
        <waiter-list><waiter id="procA" mode="U" requestType="wait" /></waiter-list>
      </keylock>
      <keylock hobtid="72057594043170816" dbid="7" objectname="SalesDb.dbo.Inventory" indexname="PK_Inventory" id="lock2" mode="X">
        <owner-list><owner id="procA" mode="X" /></owner-list>
        <waiter-list><waiter id="procB" mode="X" requestType="wait" /></waiter-list>
      </keylock>
    </resource-list>
  </deadlock>
</deadlock-list>`

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'deadlocks-profile-'))
const folder = await mkdtemp(resolve('artifacts', 'deadlocks-files-'))
const xdlPath = join(folder, 'sample-deadlock.xdl')
await writeFile(xdlPath, fixtureXdl, 'utf8')
await writeFile(join(folder, 'deadlock-long-fields'), '')

const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_BACKEND_DIR: folder, VARIA_TEST_NODE: process.execPath }
delete env.ELECTRON_RUN_AS_NODE
const chromiumSandbox = process.getuid?.() !== 0
const application = await electron.launch({ args: ['.', xdlPath], env, chromiumSandbox })
const watchdog = setTimeout(() => { console.error('Deadlocks suite exceeded its time limit.'); application.process()?.kill(); process.exit(1) }, 180_000)
const failures = []

async function runPaletteCommand(page, query, expectedLabel) {
  await page.keyboard.press('F1')
  const box = quickInputBox(page)
  await expect(box).toBeVisible()
  await box.fill(`>${query}`)
  const item = quickInputRows(page).filter({ hasText: expectedLabel }).first()
  await expect(item).toBeVisible()
  await item.click()
}

try {
  const page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })

  // 1. Fixture .xdl launched on command line opens directly in the Deadlock Graph Viewer.
  await expect(activeDocument(page)).toHaveAttribute('aria-label', 'sample-deadlock.xdl')
  await expect(deadlockToolbar(page)).toBeVisible()
  await expect(deadlockNodes(page).getByRole('option', { name: /SPID 54/ })).toBeVisible()
  await expect(deadlockNodes(page).getByRole('option', { name: /SalesDb\.dbo\.Orders/ })).toBeVisible()
  // The opened file has the keyboard, on its selected node, whose arrow keys move between nodes.
  await expect(deadlockNodes(page).getByRole('option', { selected: true })).toBeFocused()
  const inspector = deadlockInspector(page)
  await expect(inspector).toBeVisible()
  await expect(inspector).toContainText('EXEC dbo.usp_UpdateOrder @OrderId = 9001;')

  // Switch inspector tab to Lock Matrix by ARIA role.
  await inspector.getByRole('tab', { name: /Lock Matrix/ }).click()
  await expect(inspector.getByRole('table', { name: 'Deadlock lock matrix', exact: true })).toBeVisible()
  const fileViews = page.getByRole('group', { name: 'Deadlock graph document views' })
  await expect(caretStatus(page)).toHaveCount(0)
  await expect(inputModeStatus(page)).toHaveCount(0)
  await fileViews.getByRole('radio', { name: 'XML source', exact: true }).click()
  await expect(caretStatus(page)).toBeVisible()
  await expect(inputModeStatus(page)).toBeVisible()
  await fileViews.getByRole('radio', { name: 'Graph', exact: true }).click()
  await expect(caretStatus(page)).toHaveCount(0)
  await expect(inputModeStatus(page)).toHaveCount(0)
  console.log('Deadlocks checks: opened fixture .xdl and verified graph toolbar, nodes, inspector, and Lock Matrix by ARIA role.')

  // 2. Verify File: Open Deadlock Graph… passes deadlock title and .xdl first filter to Electron's open dialog.
  await application.evaluate(({ dialog }) => {
    globalThis.variaDeadlockOpenCalls = []
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.variaDeadlockOpenCalls.push({ title: options.title, filters: options.filters })
      return { canceled: true, filePaths: [] }
    }
  })
  await runPaletteCommand(page, 'Open Deadlock Graph', 'Open Deadlock Graph…')
  await expect.poll(() => application.evaluate(() => globalThis.variaDeadlockOpenCalls.length)).toBe(1)
  const [openCall] = await application.evaluate(() => globalThis.variaDeadlockOpenCalls)
  expect(openCall.title).toBe('Open Deadlock Graph')
  expect(openCall.filters[0]).toEqual({ name: 'Deadlock graphs', extensions: ['xdl'] })
  console.log('Deadlocks checks: Open Deadlock Graph… sets deadlock title and Deadlock graphs (*.xdl) as filter[0].')

  // 3. Connect to the fake backend and run Tools: View Recent Deadlocks…
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog } = await connectDialogWindow(application)
  await dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, dialog)
  await expect(page.getByRole('tree', { name: 'Object Explorer', exact: true })).toContainText('server-a')

  await runPaletteCommand(page, 'View Recent Deadlocks', 'View Recent Deadlocks…')
  await expect(activeDocument(page)).toHaveAttribute('aria-label', 'Recent Deadlocks - server-a')
  await expect(deadlockEvents(page)).toBeVisible()
  await expect(deadlockEvents(page).getByRole('option').first()).toContainText('SPID 54')
  // Opened from the palette, the page takes the focus, on its list once the events are read.
  await expect(deadlockEvents(page).getByRole('option').first()).toBeFocused()
  await expect(deadlockInspector(page)).toContainText('OrderService')
  // The victim badge must fit without making its process chip taller than its neighbours.
  const chips = deadlockNodes(page).getByRole('option')
  await expect(chips).toHaveCount(4)
  expect(await chips.evaluateAll(nodes => nodes.map(node => node.offsetHeight))).toEqual([24, 24, 24, 24])
  console.log('Deadlocks checks: View Recent Deadlocks… loaded fake backend deadlocks.list + deadlocks.get graph.')

  // The page takes the focus it is given: coming back to it from Object Explorer lands on the selected deadlock.
  await page.getByRole('tree', { name: 'Object Explorer', exact: true }).getByRole('treeitem').first().click()
  await expect(deadlockEvents(page).getByRole('option').first()).not.toBeFocused()
  await runPaletteCommand(page, 'Show Query Editor', 'Show Query Editor')
  await expect(deadlockEvents(page).getByRole('option').first()).toBeFocused()

  const toolbar = deadlockToolbar(page)
  const zoom = toolbar.getByRole('button', { name: 'Reset zoom to 100%' })
  const canvas = page.getByLabel('Deadlock graph canvas', { exact: true }).filter({ visible: true })
  await expect(canvas.locator('canvas')).toBeVisible()
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 700))
  // The inspector goes below the graph, which keeps the viewer's whole width and enough height to read the cards.
  await expect.poll(() => canvas.evaluate(el => el.clientWidth)).toBeGreaterThan(600)
  await expect.poll(async () => (await deadlockEvents(page).boundingBox()).width).toBeGreaterThan(600)
  const share = async () => Number.parseFloat(await zoom.textContent())
  await expect.poll(share).toBeGreaterThan(60)
  // A fitted graph follows the window: it was larger in the wider one.
  await expect.poll(share).toBeLessThan(75)
  const fitted = await zoom.textContent()
  await toolbar.getByRole('button', { name: 'Fit to view', exact: true }).click()
  await expect(zoom).toHaveText(fitted)
  await toolbar.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await expect(zoom).not.toHaveText(fitted)
  const manual = await zoom.textContent()
  // The shorter live toolbar fits at more widths. Force a split narrow enough for its scroll arrows.
  const region = page.getByRole('region', { name: 'Recent Deadlocks', exact: true })
  await region.evaluate(el => { el.style.maxWidth = '520px' })
  const right = toolbar.getByRole('button', { name: 'Scroll Deadlock graph controls right' })
  await expect(right).toBeEnabled()
  // The number of steps to the last action depends on the system font.
  await expect.poll(async () => {
    if (await right.isEnabled()) await right.press('Enter')
    return right.isDisabled()
  }).toBe(true)
  await expect(right).toBeFocused()
  await expect(toolbar.getByRole('button', { name: /Save .xdl/ })).toBeInViewport({ ratio: 1 })
  await region.evaluate(el => { el.style.maxWidth = '' })
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 960))
  await expect.poll(() => canvas.evaluate(el => el.clientWidth)).toBeGreaterThan(550)
  await expect(zoom).toHaveText(manual)

  // Long login and database names must not push the timestamp or summary out of a split pane.
  const event = deadlockEvents(page).getByRole('option').first()
  for (const width of [700, 500, 380]) {
    await region.evaluate((el, width) => { el.style.maxWidth = width + 'px' }, width)
    await expect.poll(() => event.evaluate(el => el.clientWidth)).toBeLessThan(width)
    await expect.poll(() => event.getByTitle(/^SPID 54/).evaluate(el => el.clientWidth)).toBeGreaterThan(120)
    await expect.poll(() => event.getByText(/2026-12-13/).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    for (const label of ['app_orders'.repeat(10), 'SalesDb'.repeat(15)]) {
      await expect.poll(() => event.getByTitle(label).evaluate(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)).toBe(true)
    }
  }

  expect(failures).toEqual([])
  console.log('Deadlocks smoke checks passed.')
} finally {
  clearTimeout(watchdog)
  await application.close().catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(folder, { recursive: true, force: true }).catch(() => {})
}
