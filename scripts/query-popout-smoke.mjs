// End-to-end Electron smoke checks for OS Query Popout Windows (docs/popout-windows.md, docs/editor-groups.md):
// Monaco editing + undo/redo preserved across popout & dock-back, Quick Find, theme sync, full Dockview splits +
// TabShelves pinned shelf + F2 rename + window-scoped Join All Editor Groups, multi-popout tear-off & cross-popout
// move, per-tab dirty prompt vs OS × dock-back, Cross-Engine Dual-Dialect Split + <= 680 px responsive auto-stack +
// MultiTargetPopover + Messages Go to line inside an OS query popout, and Results-in-popout coordination (F5/F6/F8).
import { electron, expect, within } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { explorerStatics } from './fixtures/explorer-tree.mjs'
import {
  activeDocumentName, activeGroupEditorText, backendReady, closeDocumentButton, connectDialogWindow, crossEngineGuardStrip, crossEnginePane, dockQueryPopoutBack,
  documentTab, documentTabId, editorGroupForDocument, editorGroups, editorStatus, editorTextbox, editorViewLines, expectEditorShown, explorerTree, gridCell, messages, movePane,
  multiTargetPopover, multiTargetTrigger, newQueryInGroupButton, openMenus, outputPane, outputStatus,
  pinDocumentButton, popoutTabs, pressToClose, quickInput, quickInputBox, quickInputRows, resultGrid, resultIdOf, selectOpenDocument,
  submitConnect, tabNameBox, toolbarButton
} from './fixtures/ui.mjs'
import { pinStackedResults } from './fixtures/results-pane.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'query-popout-profile-'))
const env = {
  ...process.env,
  VARIA_SMOKE_TEST: '1',
  VARIA_TEST_USER_DATA: profile,
  VARIA_BACKEND_TEST_HOOKS: '1',
  VARIA_RESULT_BUDGET_BYTES: String(256 * 1024 * 1024),
  VARIA_TEST_BIGQUERY_ENDPOINT: 'http://127.0.0.1:9050'
}
delete env.ELECTRON_RUN_AS_NODE
delete env.VARIA_TEST_BACKEND
delete env.VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const nbsp = '\u00a0'
let application, watchdog, page
const failures = []

const windowCount = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
const variable = (target, name) => target.evaluate(key => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name)
const editorText = target => activeGroupEditorText(target).then(t => t.replaceAll(nbsp, ' '))

async function openQueryPopout(trigger) {
  const opened = application.waitForEvent('window', { timeout: 30000 })
  opened.catch(() => {})
  await trigger()
  const win = await opened
  win.setDefaultTimeout(30000)
  win.on('pageerror', error => failures.push(error.message))
  await expect(win.locator('[data-query-popout]').first()).toBeVisible({ timeout: 30000 })
  return win
}

async function tabMenuItem(target, tab, name) {
  await documentTab(target, tab).click({ button: 'right' })
  await expect(openMenus(target)).toBeVisible()
  await openMenus(target).getByRole('menuitem', { name, exact: true }).click()
}

try {
  application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  watchdog = setTimeout(() => { console.error('Query popout suite exceeded its time limit.'); application?.process()?.kill(); process.exit(1) }, 180_000)
  watchdog.unref?.()
  page = await application.firstWindow()
  page.setDefaultTimeout(30000)
  page.on('pageerror', error => failures.push(error.message))

  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  await pinStackedResults(page)

  // Stub backend IPC & dialogs so the entire multi-window suite runs deterministically in seconds.
  await application.evaluate(({ ipcMain, dialog }, statics) => {
    const ok = value => ({ ok: true, value })
    const folders = (owner, ids) => ids.map(folder => ({ ref: { type: 'folder', owner, folder }, label: statics.labels[folder], icon: 'folder', hasChildren: true }))
    const byConnId = new Map()
    globalThis.__qpState = { prompts: [], promptAnswer: 2, multiCalls: 0, executeCalls: 0, unhandled: [] }
    dialog.showMessageBox = async (_window, options) => {
      const prompt = options ?? _window
      globalThis.__qpState.prompts.push(prompt.message)
      return { response: globalThis.__qpState.promptAnswer, checkboxChecked: false }
    }
    ipcMain.removeHandler('varia:connections-accept')
    ipcMain.handle('varia:connections-accept', () => ok({ accepted: true, retained: true }))
    ipcMain.removeHandler('varia:request')
    ipcMain.handle('varia:request', async (_event, method, params, context) => {
      switch (method) {
        case 'system.health':
          return ok({ protocolVersion: 2, runtime: 'stub', platform: process.platform, smoVersion: 'stub', sqlClientVersion: 'stub', sqliteVersion: '3.0.0' })
        case 'connections.connect': {
          const isBq = params.provider === 'bigquery'
          const key = isBq ? params.project : params.server
          const id = crypto.randomUUID()
          byConnId.set(id, { key, isBq })
          return ok({
            id,
            providerId: isBq ? 'bigquery' : 'sqlserver',
            server: key,
            database: isBq ? 'sales_prod' : 'OrdersDB',
            environment: 'Production',
            serverVersion: isBq ? 'BigQuery' : '16.00.4135',
            productVersion: isBq ? 'BigQuery' : '16.00.4135.4',
            login: isBq ? 'analytics@corp.iam.gserviceaccount.com' : 'sa',
            engineEdition: isBq ? undefined : 3,
            generation: 1,
            targetId: context?.targetId ?? crypto.randomUUID(),
            principalId: isBq ? 'bigquery:gcloud:analytics@corp.iam.gserviceaccount.com' : 'sid:01020304',
            authentication: isBq
              ? { principal: { provider: 'bigquery', project: key, principal: 'bigquery:gcloud:analytics@corp.iam.gserviceaccount.com' } }
              : { principal: { provider: 'sqlserver', authentication: params.authentication || 'windows', id: 'sid:01020304' } }
          })
        }
        case 'connections.disconnect':
          return ok({ disconnected: true })
        case 'connections.identity':
          return ok({})
        case 'databases.list': {
          const info = byConnId.get(params.connectionId)
          return ok(info?.isBq
            ? [{ name: 'sales_prod', isSystem: false, isSnapshot: false }]
            : [{ name: 'OrdersDB', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }])
        }
        case 'bigquery.account':
          return ok({ kind: 'emulator', account: 'analytics@corp.iam.gserviceaccount.com' })
        case 'bigquery.projects':
        case 'bigquery.connectionProjects':
          return ok({ projects: [] })
        case 'bigquery.indexEstimate':
          return ok({ bytesProcessed: 0 })
        case 'bigquery.dryRun':
          return ok({ bytesProcessed: 1024 })
        case 'live.subscribe':
          return ok({ subscriptionId: crypto.randomUUID(), intervalMs: 10000 })
        case 'live.unsubscribe':
          return ok({ unsubscribed: true })
        case 'language.status':
          return ok({ providers: [{ id: 'sqlserver', configured: true, completion: true, hover: true, refresh: true, diagnostics: true }] })
        case 'language.diagnostics':
          return ok({ version: params.version, items: [], isIncomplete: false })
        case 'language.classifySafety': {
          const dialect = params?.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
          const sql = String(params?.sql ?? '').trim()
          const line = Math.max(1, Number(params?.startLine) || 1)
          const statements = sql ? [{ category: 'readOnly', kind: 'SELECT', startLine: line, startColumn: 1, endLine: line, endColumn: Math.max(1, sql.length), batchNumber: 1, tempOnly: false, readOnlyAllowed: true, summary: 'SELECT query' }] : []
          return ok({ dialect, statements, hasSyntaxErrors: false, readOnlySafe: true })
        }
        case 'language.complete':
          return ok({ items: [], isIncomplete: false })
        case 'language.hover':
          return ok(null)
        case 'language.close':
        case 'language.refresh':
          return ok({ closed: true, refreshed: true })
        case 'explorer.indexStatus':
        case 'explorer.index':
          return ok({ status: { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true, builtAt: '2026-11-29T12:00:00Z' }, elapsedMs: 1 })
        case 'explorer.children':
          return ok({ nodes: params.node.type === 'object' ? folders(params.node.object, statics.objects[params.node.object.kind] ?? []) : [], total: 0, elapsedMs: 1 })
        case 'query.executeMulti':
          globalThis.__qpState.multiCalls++
          return ok({ cancelled: false, rolledBack: false, elapsedMs: 12, targets: [] })
        case 'query.execute': {
          globalThis.__qpState.executeCalls++
          const synth = await globalThis.__variaTest.synthesize('W1', 3)
          return ok({
            status: 'completed',
            elapsedMs: 12,
            recordsAffected: 3,
            completedBatches: 1,
            totalBatches: 1,
            database: 'OrdersDB',
            messages: [{ kind: 'info', text: '(3 rows affected)', batchNumber: 1, iteration: 1 }],
            messagesTruncated: false,
            resultSets: [{ ...synth, index: 0, kind: 'rows' }],
            discardedResultSets: 0,
            budget: { usedBytes: 2048, globalBytes: 256 * 1024 * 1024, queryBytes: 128 * 1024 * 1024, generation: 1, seq: 1 }
          })
        }
        case 'query.session.close':
          return ok({ closed: true })
        case 'query.session.state':
          return ok({ transactionCount: 0, checked: true })
        case 'results.visibility':
          return ok({ applied: true })
        case 'results.close':
          return ok({ closed: true, budget: { usedBytes: 0, globalBytes: 256 * 1024 * 1024, queryBytes: 0, generation: 1, seq: 2 } })
        default:
          globalThis.__qpState.unhandled.push(method)
          return { ok: false, error: 'Unsupported stub operation: ' + method }
      }
    })
  }, explorerStatics())

  // 1. Monaco editing + undo/redo preserved across popout & dock-back, Quick Find, no-preload, and theme sync.
  const redoKey = process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y'
  const movePrevGroupKey = process.platform === 'darwin' ? 'Control+Meta+ArrowLeft' : 'Control+Alt+ArrowLeft'
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('SELECT 101 AS popout_undo_check')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('SELECT 102 AS undo_boundary')
  await expect.poll(() => editorText(page)).toContain('SELECT 102 AS undo_boundary')

  const popA = await openQueryPopout(() => tabMenuItem(page, 'SQLQuery1.sql', 'Move into New Window'))
  expect(await popA.evaluate(() => typeof window.varia)).toBe('undefined')
  expect(await windowCount()).toBe(2)

  // Verify Undo & Redo inside popA act across the pre-popout edit boundary (proving Monaco model + undo stack survived popout).
  await editorTextbox(popA).focus()
  await popA.keyboard.press(`${mod}+z`)
  await expect.poll(() => editorText(popA)).not.toContain('SELECT 102 AS undo_boundary')
  await expect.poll(() => editorText(popA)).toContain('SELECT 101 AS popout_undo_check')
  await popA.keyboard.press(redoKey)
  await expect.poll(() => editorText(popA)).toContain('SELECT 102 AS undo_boundary')

  // Quick Find opens inside popA, not Main.
  await popA.keyboard.press(`${mod}+f`)
  await expect(popA.locator('.find-widget.visible')).toBeVisible()
  await expect(page.locator('.find-widget.visible')).toHaveCount(0)
  await popA.keyboard.press('Escape')

  // Theme changes propagate into popA.
  const bgVar = '--varia-dock-background'
  const darkBg = await variable(page, bgVar)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('theme.mode.light').click())
  await expect.poll(() => variable(popA, bgVar)).not.toBe(darkBg)
  expect(await variable(popA, bgVar)).toBe(await variable(page, bgVar))
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('theme.mode.dark').click())
  await expect.poll(() => variable(popA, bgVar)).toBe(darkBg)
  console.log('Query popout checks: Monaco editing, undo/redo, Quick Find, no-preload, and theme sync work.')

  // 2. Full Dockview splits, pinned shelf, F2 rename, and window-scoped Join All Editor Groups.
  // First create 2 split groups in Main so we prove Join inside popA never touches Main's split groups.
  await toolbarButton(page, 'New query').click()
  await toolbarButton(page, 'New query').click()
  await selectOpenDocument(page, 'SQLQuery3.sql')
  await page.keyboard.press(`${mod}+\\`)
  await expect(editorGroups(page)).toHaveCount(2)

  // Capture both identities before giving the split queries the same name.
  await newQueryInGroupButton(editorGroups(popA).first()).click()
  await expect(documentTab(popA, 'SQLQuery4.sql')).toBeVisible()
  const original = editorGroupForDocument(popA, { id: await documentTabId(documentTab(popA, 'SQLQuery1.sql')) })
  const split = editorGroupForDocument(popA, { id: await documentTabId(documentTab(popA, 'SQLQuery4.sql')) })
  await expect(original).toHaveCount(0)
  await pinDocumentButton(popA, 'SQLQuery1.sql').click()
  await expect(pinDocumentButton(popA, 'SQLQuery1.sql', true)).toBeVisible()
  await documentTab(popA, 'SQLQuery4.sql').focus()
  await popA.keyboard.press('F2')
  await expect(tabNameBox(popA)).toBeFocused()
  await popA.keyboard.insertText('Popout Split')
  await popA.keyboard.press('Enter')
  await expect(documentTab(popA, 'Popout Split')).toBeVisible()
  await documentTab(popA, 'Popout Split').focus()
  await popA.keyboard.press(`${mod}+\\`)
  await expect(editorGroups(popA)).toHaveCount(2)
  await documentTab(split, 'Popout Split').focus()
  await popA.keyboard.press('F2')
  await expect(tabNameBox(split)).toBeFocused()
  await tabNameBox(split).fill('SQLQuery1.sql')
  await popA.keyboard.press('Enter')
  await expect(documentTab(popA, 'SQLQuery1.sql')).toHaveCount(2)
  await expect(editorViewLines(original)).toContainText('undo_boundary')
  await editorTextbox(split).focus()
  await expect(editorTextbox(split)).toBeFocused()
  await expect(editorViewLines(split)).not.toContainText('undo_boundary')
  await documentTab(split, 'SQLQuery1.sql').focus()
  await popA.keyboard.press('F2')
  await expect(tabNameBox(split)).toBeFocused()
  await tabNameBox(split).fill('Popout Split')
  await popA.keyboard.press('Enter')
  await expect(documentTab(split, 'Popout Split')).toBeVisible()

  // Window-scoped Join All Editor Groups inside popA collapses popA to 1 group while Main keeps its 2 groups.
  await popA.keyboard.press('F1')
  await expect(quickInput(popA)).toBeVisible()
  await quickInputBox(popA).fill('>Join All Editor Groups')
  await expect(quickInputRows(popA).filter({ hasText: 'Join All Editor Groups' })).toBeVisible()
  await quickInputBox(popA).press('Enter')
  await expect(editorGroups(popA)).toHaveCount(1)
  await expect(editorGroups(page)).toHaveCount(2)
  console.log('Query popout checks: pinned shelf, F2 rename, Dockview split, and window-scoped Join All Editor Groups work.')

  // 3. Multi-popout tear-off (Popout A -> Popout B), cross-popout move back, per-tab dirty prompt vs OS × dock-back.
  const popB = await openQueryPopout(() => tabMenuItem(popA, 'Popout Split', 'Move into New Window'))
  expect(await windowCount()).toBe(3)
  await expect(documentTab(popB, 'Popout Split')).toBeVisible()
  // Move Popout Split back into Popout A via Move Editor into Previous Group -> Popout B auto-closes!
  await documentTab(popB, 'Popout Split').focus()
  await pressToClose(popB, movePrevGroupKey)
  await expect.poll(windowCount).toBe(2)
  await expect(documentTab(popA, 'Popout Split')).toBeVisible()

  // Per-tab × on dirty SQLQuery1.sql inside popA prompts to save (stubbed Cancel keeps tab open).
  await application.evaluate(() => { globalThis.__qpState.prompts.length = 0; globalThis.__qpState.promptAnswer = 2 })
  await closeDocumentButton(popA, 'SQLQuery1.sql').click()
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.prompts.length)).toBe(1)
  await expect(documentTab(popA, 'SQLQuery1.sql')).toBeVisible()

  // Closing popA's OS window (× / Alt+F4) docks ALL tabs back into Main with ZERO prompts and preserves undo stack across dock-back.
  await application.evaluate(() => { globalThis.__qpState.prompts.length = 0 })
  await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'about:blank')
    win?.close()
  })
  await expect.poll(windowCount).toBe(1)
  expect(await application.evaluate(() => globalThis.__qpState.prompts)).toEqual([])
  await expect(documentTab(page, 'SQLQuery1.sql')).toBeVisible()
  await expect(documentTab(page, 'Popout Split')).toBeVisible()
  await selectOpenDocument(page, 'SQLQuery1.sql')
  await expect.poll(() => editorText(page)).toContain('SELECT 102 AS undo_boundary')
  await page.getByRole('tabpanel', { name: 'SQLQuery1.sql', exact: true }).getByRole('textbox', { name: 'Editor content', exact: true }).focus()
  await page.keyboard.press(`${mod}+z`)
  await expect.poll(() => editorText(page)).not.toContain('SELECT 102 AS undo_boundary')
  await expect.poll(() => editorText(page)).toContain('SELECT 101 AS popout_undo_check')
  await page.keyboard.press(redoKey)
  await expect.poll(() => editorText(page)).toContain('SELECT 102 AS undo_boundary')
  console.log('Query popout checks: multi-popout tear-off, cross-popout move, per-tab dirty prompt, and OS × dock-back with undo/redo preservation work.')

  // 4. Cross-Engine Dual-Dialect Split inside an OS query popout: <= 680 px auto-stack, MultiTargetPopover, Guard + Go to line.
  await toolbarButton(page, 'Connect').click()
  const { window: connectSqlWin, dialog: connectSql } = await connectDialogWindow(application)
  await connectSql.getByLabel('Server Name', { exact: true }).fill('prod-sql-01')
  await connectSql.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectSqlWin, connectSql)

  await toolbarButton(page, 'Connect').click()
  const { window: connectBqWin, dialog: connectBq } = await connectDialogWindow(application)
  await connectBq.getByRole('group', { name: 'Server type', exact: true }).getByRole('button', { name: 'BigQuery', exact: true }).click()
  await expect(connectBq.getByText(/^Emulator account /)).toBeVisible({ timeout: 15000 })
  await connectBq.getByLabel('Project', { exact: true }).fill('bq-analytics-01')
  await submitConnect(connectBqWin, connectBq)

  await page.keyboard.press('F1')
  await quickInputBox(page).fill('>New Cross-Engine SELECT')
  await expect(quickInputRows(page).filter({ hasText: 'New Cross-Engine SELECT' })).toBeVisible()
  await quickInputBox(page).press('Enter')
  await expect(crossEnginePane(page, 'sqlserver')).toBeVisible()
  await expect(crossEnginePane(page, 'bigquery')).toBeVisible()

  const crossTabName = await activeDocumentName(page)
  const crossPop = await openQueryPopout(() => tabMenuItem(page, crossTabName, 'Move into New Window'))
  await expect(crossEnginePane(crossPop, 'sqlserver')).toBeVisible()
  await expect(crossEnginePane(crossPop, 'bigquery')).toBeVisible()

  // Resize crossPop wider (> 680 px) then narrow (<= 680 px) inside workArea (safe on 1024×768 CI runners).
  const setPopoutContentSize = (width, height) => application.evaluate(({ BrowserWindow, screen }, size) => {
    const win = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'about:blank')
    if (!win) return
    const area = screen.getPrimaryDisplay().workArea
    win.setPosition(area.x + 20, area.y + 20)
    win.setContentSize(Math.min(size.width, Math.max(420, area.width - 40)), Math.min(size.height, Math.max(280, area.height - 60)))
  }, { width, height })
  await setPopoutContentSize(900, 560)
  await expect.poll(async () => {
    const sqlBox = await crossEnginePane(crossPop, 'sqlserver').boundingBox()
    const bqBox = await crossEnginePane(crossPop, 'bigquery').boundingBox()
    return !!sqlBox && !!bqBox && bqBox.x > sqlBox.x + 50
  }).toBe(true)
  await setPopoutContentSize(600, 560)
  await expect.poll(async () => {
    const sqlBox = await crossEnginePane(crossPop, 'sqlserver').boundingBox()
    const bqBox = await crossEnginePane(crossPop, 'bigquery').boundingBox()
    return !!sqlBox && !!bqBox && bqBox.y > sqlBox.y + 50
  }).toBe(true)
  await setPopoutContentSize(900, 560)

  // MultiTargetPopover opens inside the OS query popout window.
  await multiTargetTrigger(crossPop).click()
  await expect(multiTargetPopover(crossPop)).toBeVisible()
  await crossPop.keyboard.press('Escape')
  await expect(multiTargetPopover(crossPop)).toHaveCount(0)

  // Read-only guard in popped-out Cross-Engine tab blocks mutating SQL with zero IPC and logs clickable Go to line in Messages.
  const tsqlPane = crossEnginePane(crossPop, 'sqlserver')
  const bqPane = crossEnginePane(crossPop, 'bigquery')
  await bqPane.locator('.monaco-editor .view-lines').first().click()
  await crossPop.keyboard.press(`${mod}+a`)
  await crossPop.keyboard.insertText('SELECT 1;')
  await tsqlPane.locator('.monaco-editor .view-lines').first().click()
  await crossPop.keyboard.press(`${mod}+a`)
  await crossPop.keyboard.insertText('SELECT 1;\nDELETE FROM dbo.Orders;')
  await expect(crossEngineGuardStrip(tsqlPane)).toBeVisible()
  await crossPop.keyboard.press('F5')
  expect(await application.evaluate(() => globalThis.__qpState.multiCalls)).toBe(0)
  const crossId = await documentTabId(documentTab(crossPop, crossTabName))
  const messagesLog = messages(outputPane(page, { panel: 'messages', documentId: crossId }))
  await expect(messagesLog).toContainText('READ_ONLY_VIOLATION')
  // Move caret to GoogleSQL pane Ln 1 first so clicking Go to line 2 proves cross-dialect focus & caret jump to T-SQL Ln 2.
  await bqPane.locator('.monaco-editor .view-lines').first().click()
  await expect(editorStatus(crossPop)).toContainText('Ln 1')
  await messagesLog.getByRole('button', { name: /Line 2/i }).first().click()
  await expect(tsqlPane.locator('.monaco-editor [role="textbox"]').first()).toBeFocused()
  await expect(editorStatus(crossPop)).toContainText('Ln 2')
  await dockQueryPopoutBack(crossPop)
  await expect.poll(windowCount).toBe(1)
  console.log('Query popout checks: Cross-Engine Dual-Dialect Split, <= 680 px auto-stack, MultiTargetPopover, and guard + Messages Go to line work.')

  // 5. Results coordination: F5 from popped-out query with Results docked in Main AND with Results popped out in a 2nd OS window (F8/F6).
  await selectOpenDocument(page, 'SQLQuery2.sql')
  const documentId = await documentTabId(documentTab(page, 'SQLQuery2.sql'))
  const queryPop = await openQueryPopout(() => tabMenuItem(page, 'SQLQuery2.sql', 'Move into New Window'))
  const query = editorGroupForDocument(queryPop, { id: documentId })
  const docked = outputPane(page, { panel: 'results', documentId })
  await queryPop.getByRole('combobox', { name: 'Query server', exact: true }).selectOption({ label: 'prod-sql-01' })
  await editorTextbox(query).focus()
  await queryPop.keyboard.press(`${mod}+a`)
  await queryPop.keyboard.insertText('SELECT 4242 AS popout_val')
  await queryPop.keyboard.press('F5')
  await expect(outputStatus(docked)).toContainText(/^Completed/)
  await expect(gridCell(resultGrid(docked), 0, 1)).toBeVisible()
  await expect(outputPane(page, { documentId: crossId })).toHaveCount(0)
  const firstResultId = await resultIdOf(resultGrid(docked))
  const resultsPop = await (async () => {
    const opened = application.waitForEvent('window', { timeout: 30000 })
    opened.catch(() => {})
    await movePane(page, 'results', 'window')
    const win = await opened
    win.setDefaultTimeout(30000)
    win.on('pageerror', error => failures.push(error.message))
    await expect(popoutTabs(win)).toBeVisible()
    return win
  })()
  expect(await windowCount()).toBe(3)
  const detached = outputPane(resultsPop, { panel: 'results', documentId })
  await expect(docked).toHaveCount(0)
  await expect.poll(() => resultIdOf(resultGrid(detached))).toBe(firstResultId)
  await editorTextbox(query).focus()
  await queryPop.keyboard.press('F5')
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(2)
  await expect.poll(() => resultIdOf(resultGrid(detached))).not.toBe(firstResultId)
  await expect(outputStatus(detached)).toContainText(/^Completed/)
  await expect(gridCell(resultGrid(detached), 0, 1)).toBeVisible()
  // F8 focuses Object Explorer in Main Window; F6 moves focus into popped-out Results, and F6 again returns focus to popped-out query.
  await queryPop.keyboard.press('F8')
  await expect(explorerTree(page)).toBeFocused()
  await page.keyboard.press('F6')
  await expect.poll(() => resultsPop.evaluate(() => !!document.activeElement?.closest('[data-pane="results"]'))).toBe(true)
  await resultsPop.keyboard.press('F6')
  await expect(editorTextbox(query)).toBeFocused()
  console.log('Query popout checks: F5 with popped-out Results + popped-out query and F8/F6 coordination work.')

  expect(await application.evaluate(() => globalThis.__qpState.unhandled)).toEqual([])
  expect(failures).toEqual([])
  console.log('Query popout suite passed.')
} catch (error) {
  if (page) await page.screenshot({ path: resolve('artifacts', 'query-popout-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await application?.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  if (application) {
    const closed = await within(application.close().then(() => true, () => true), 20_000, () => false)
    if (!closed) application.process()?.kill()
  }
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
