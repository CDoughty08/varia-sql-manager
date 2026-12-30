// End-to-end Electron smoke checks for OS Query Popout Windows (docs/popout-windows.md, docs/editor-groups.md):
// Monaco editing + undo/redo preserved across popout & dock-back, Quick Find, theme sync, full Dockview splits +
// TabShelves pinned shelf + F2 rename + window-scoped Join All Editor Groups, multi-popout tear-off & cross-popout
// move, per-tab dirty prompt vs OS × dock-back, Cross-Engine Dual-Dialect Split + <= 680 px responsive auto-stack +
// MultiTargetPopover + Messages Go to line inside an OS query popout, Results-in-popout coordination (F5/F6/F8), and
// per-query BigQuery cost, safety guardrail and Run Mode prompts shown in the query's own window.
import { electron, expect, within } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { expandExplorerPath, explorerMenu, explorerRow, explorerStatics, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import {
  activeDocument, activeDocumentName, activeGroupEditorText, backendReady, caretStatus, closeDocumentButton, connectDialogWindow, crossEngineGuardStrip, crossEnginePane, dockQueryPopoutBack,
  documentTab, documentTabId, editorGroupForDocument, editorGroups, focusQueryWindow, toasts, editorStatus, editorTextbox, editorViewLines, executingMark, expectEditorShown, explorerMultiBar, explorerTree, gridCell, menubar, messages, moveQueryToWindow, withHiddenWindow, outputSash, outputPosition, outputToolbar, outputView, outputViews, showOutput, editorSlotMismatches, queryServer,
  multiExecuteDialog, multiTargetPopover, multiTargetTrigger, newQueryInGroupButton, openMenus, outputPane, outputStatus, pageSelected,
  pinDocumentButton, pressToClose, queryBarButton, queryStatus, quickInput, quickInputBox, quickInputRows, resultGrid, resultIdOf, saveToolbarDot, selectOpenDocument,
  queryFacts, queryHintLabels, serverTypeChoice, statusBar, statusFactsRead, statusTransactionChip, submitConnect, tabNameBox, toolbarButton,
  queryCostPrompt, queryCostPromptName, querySafetyPrompt
} from './fixtures/ui.mjs'
import { pinStackedResults } from './fixtures/results-pane.mjs'
import { underXvfb } from './fixtures/xvfb.mjs'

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
    globalThis.__qpState = { prompts: [], promptAnswer: 2, multiCalls: 0, executeCalls: 0, executed: [], saveDialogs: [], unhandled: [] }
    dialog.showMessageBox = async (_window, options) => {
      const prompt = options ?? _window
      globalThis.__qpState.prompts.push(prompt.message)
      return { response: globalThis.__qpState.promptAnswer, checkboxChecked: false }
    }
    dialog.showSaveDialog = async (_window, options) => {
      const opts = options ?? _window
      globalThis.__qpState.saveDialogs.push(opts?.defaultPath ?? '')
      return { canceled: true }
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
          return ok({ bytesProcessed: globalThis.__qpState.dryRunBytes ?? 1024 })
        case 'live.subscribe':
          return ok({ subscriptionId: crypto.randomUUID(), intervalMs: 10000 })
        case 'live.unsubscribe':
          return ok({ unsubscribed: true })
        case 'language.status':
          return ok({ providers: [{ id: 'sqlserver', configured: true, completion: true, hover: true, refresh: true, diagnostics: true }] })
        case 'language.diagnostics':
          return ok({ version: params.version, items: [], isIncomplete: false })
        case 'language.queryHints': {
          const { text, context, families, version } = params
          const items = []
          if (text === 'SELECT Quantity AS first_query FROM dbo.Orders' && context.connectionId
            && context.providerId === 'sqlserver' && families.includes('outputType')) {
            items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true },
              { id: 1, ordinal: 1, kind: 'output', scope: 0, form: 'column',
                span: { start: text.indexOf('Quantity'), end: text.indexOf(' AS') }, aliasEnd: text.indexOf(' FROM'),
                name: { value: 'first_query', evidence: 'syntax' }, type: { value: { base: 'int' }, evidence: 'index' } })
          }
          return ok({ version, provider: context.providerId, items, edges: [], isIncomplete: false, reasons: [],
            ...context.connectionId ? { attachSequence: 0 } : {} })
        }
        case 'language.classifySafety': {
          // Held while the test minimizes the main window, so the confirmation opens unseen (section 7).
          if (globalThis.__qpState.holdSafety) await new Promise(release => { globalThis.__qpState.releaseSafety = release })
          const dialect = params?.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
          const sql = String(params?.sql ?? '').trim()
          const line = Math.max(1, Number(params?.startLine) || 1)
          // A DELETE with no WHERE is unscoped DML, which Production's guardrails confirm (section 7).
          const unscoped = /^DELETE\b(?![\s\S]*\bWHERE\b)/i.test(sql)
          const statements = !sql ? [] : unscoped
            ? [{ category: 'dmlUnscoped', kind: 'DELETE', startLine: line, startColumn: 1, endLine: line, endColumn: Math.max(1, sql.length), batchNumber: 1, tempOnly: false, readOnlyAllowed: false, summary: 'DELETE without WHERE' }]
            : [{ category: 'readOnly', kind: 'SELECT', startLine: line, startColumn: 1, endLine: line, endColumn: Math.max(1, sql.length), batchNumber: 1, tempOnly: false, readOnlyAllowed: true, summary: 'SELECT query' }]
          return ok({ dialect, statements, hasSyntaxErrors: false, readOnlySafe: !unscoped })
        }
        case 'language.complete':
          return ok({ items: [], isIncomplete: false })
        case 'language.hover':
          return ok(null)
        case 'language.lookup':
          return ok({ index: 'none', answers: (params?.requests ?? []).map(request => ({ state: 'absent', path: request.path ?? [], items: [], truncated: false })) })
        case 'language.close':
        case 'language.refresh':
          return ok({ closed: true, refreshed: true })
        case 'explorer.indexStatus':
        case 'explorer.index':
          return ok({ status: { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true, builtAt: '2026-11-29T12:00:00Z' }, elapsedMs: 1 })
        case 'explorer.children': {
          const { node } = params
          if (node.type === 'object') {
            const list = folders(node.object, statics.objects[node.object.kind] ?? [])
            return ok({ nodes: list, total: list.length, elapsedMs: 1 })
          }
          const owner = node.owner
          if (node.folder === 'databases') {
            const list = [...folders(owner, statics.folders.databases ?? []), { ref: { type: 'object', object: { kind: 'database', name: 'OrdersDB' } }, label: 'OrdersDB', icon: 'database', hasChildren: true }]
            return ok({ nodes: list, total: list.length, elapsedMs: 1 })
          }
          if (node.folder === 'tables') {
            const fixed = folders(owner, statics.folders.tables ?? [])
            const tables = Array.from({ length: 100 }, (_, i) => ({
              ref: { type: 'object', object: { kind: 'table', database: owner.name, schema: 'dbo', name: `table${i + 1}` } },
              label: `dbo.table${i + 1}`,
              icon: 'table',
              hasChildren: true
            }))
            return ok({ nodes: [...fixed, ...tables], total: fixed.length + tables.length, elapsedMs: 1 })
          }
          return ok({ nodes: [], total: 0, elapsedMs: 1 })
        }
        case 'query.executeMulti':
          globalThis.__qpState.multiCalls++
          return ok({ cancelled: false, rolledBack: false, elapsedMs: 12, targets: [] })
        case 'query.execute': {
          globalThis.__qpState.executeCalls++
          globalThis.__qpState.executed.push({ sql: params.sql, server: byConnId.get(params.connectionId)?.key })
          const hold = globalThis.__qpState.waitFor
          if (hold) { globalThis.__qpState.waitFor = undefined; await hold }
          const synth = await globalThis.__variaTest.synthesize('W1', 3)
          globalThis.__qpState.completed = globalThis.__qpState.executeCalls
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
            ...globalThis.__qpState.transaction ? { tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() } : { tranCount: 0, tranState: 'none', xactState: 'none' },
            budget: { usedBytes: 2048, globalBytes: 256 * 1024 * 1024, queryBytes: 128 * 1024 * 1024, generation: 1, seq: 1 }
          })
        }
        case 'query.session.close':
          return ok({ closed: true })
        case 'query.session.state':
          return ok({ transactionCount: 0, checked: true })
        case 'results.visibility':
          globalThis.__qpState.visible = params.visible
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
  await documentTab(popA, 'SQLQuery1.sql').click()
  await expect(editorTextbox(popA)).toBeFocused()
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

  // A colored first line must not mask a plain second or third line on the first frame of the new theme.
  const bgVar = '--varia-dock-background'
  const darkBg = await variable(page, bgVar)
  for (const [mode, count] of [['light', 1], ['dark', 3]]) {
    await popA.keyboard.press(`${mod}+a`)
    await popA.keyboard.insertText(Array(count).fill("SELECT 101 AS popout_undo_check, N'x' AS label").join('\n'))
    const previous = await variable(popA, bgVar)
    await expect.poll(() => popA.evaluate(count => {
      const lines = document.querySelector('.view-lines')
      const colors = () => [...lines.querySelectorAll('.view-line')].map(line => new Set([...line.querySelectorAll('span span')].map(span => span.className)).size)
      const initial = colors()
      if (initial.length !== count || Math.min(...initial) <= 2) return false
      window.fewestTokenClasses = Infinity
      window.tokenObserver = new MutationObserver(() => {
        const current = colors()
        window.fewestTokenClasses = current.length === count ? Math.min(window.fewestTokenClasses, ...current) : 0
      })
      window.tokenObserver.observe(lines, { childList: true, subtree: true, attributeFilter: ['class'] })
      return true
    }, count)).toBe(true)
    await application.evaluate(({ Menu }, mode) => Menu.getApplicationMenu().getMenuItemById('theme.mode.' + mode).click(), mode)
    await expect.poll(() => variable(popA, bgVar)).not.toBe(previous)
    expect(await variable(popA, bgVar)).toBe(await variable(page, bgVar))
    await expect.poll(() => popA.evaluate(() => window.fewestTokenClasses)).toBeLessThan(Infinity)
    expect(await popA.evaluate(() => { window.tokenObserver.disconnect(); return window.fewestTokenClasses })).toBeGreaterThan(2)
  }
  expect(await variable(popA, bgVar)).toBe(darkBg)
  // The two lines again, with their undo stop between them, for the checks below.
  await popA.keyboard.press(`${mod}+a`)
  await popA.keyboard.insertText('SELECT 101 AS popout_undo_check')
  await popA.keyboard.press('Enter')
  await popA.keyboard.insertText('SELECT 102 AS undo_boundary')
  await expect.poll(() => editorText(popA)).toContain('SELECT 102 AS undo_boundary')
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
  await serverTypeChoice(connectBq, 'BigQuery').click()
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
  const messagesLog = messages(outputPane(crossPop, { panel: 'messages', documentId: crossId }))
  await expect(outputPane(page, { documentId: crossId })).toHaveCount(0)
  await expect(outputPosition(crossPop)).toHaveCount(0)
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

  // 5. Two queries with identical display names stay independent. Capture identities before renaming.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show())
  await selectOpenDocument(page, 'SQLQuery2.sql')
  const aId = await documentTabId(activeDocument(page))
  const a = editorGroupForDocument(page, { id: aId })
  const aOutput = outputPane(page, { documentId: aId })
  const visible = (...ids) => expect.poll(() => application.evaluate(() => globalThis.__qpState.visible))
    .toEqual(ids.sort((a, b) => a - b))
  const execute = async (group, sql) => {
    await queryServer(group).selectOption({ label: 'prod-sql-01' })
    await editorTextbox(group).focus()
    await page.keyboard.press(`${mod}+a`)
    await page.keyboard.insertText(sql)
    await page.keyboard.press('F5')
  }
  await execute(a, 'SELECT Quantity AS first_query FROM dbo.Orders')
  await expect(gridCell(resultGrid(aOutput), 0, 1)).toBeVisible()
  const initialId = await resultIdOf(resultGrid(aOutput))
  await visible(initialId)
  await newQueryInGroupButton(a).click()
  const bName = await activeDocumentName(page)
  const bId = await documentTabId(activeDocument(page))
  await tabMenuItem(page, bName, 'Split Right')
  const b = editorGroupForDocument(page, { id: bId })
  const bOutput = outputPane(page, { documentId: bId })
  await documentTab(b, bName).focus()
  await page.keyboard.press('F2')
  await tabNameBox(b).fill('SQLQuery2.sql')
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'SQLQuery2.sql')).toHaveCount(2)
  await execute(b, 'SELECT 888 AS second_query')
  await expect(gridCell(resultGrid(bOutput), 0, 1)).toBeVisible()
  const bResult = await resultIdOf(resultGrid(bOutput))
  expect(bResult).not.toBe(initialId)
  await visible(initialId, bResult)
  // The tabs have the same title. A click in the other group focuses that group's editor.
  await documentTab(a, 'SQLQuery2.sql').click()
  await expect(editorTextbox(a)).toBeFocused()
  for (const output of [aOutput, bOutput]) {
    await expect(output).toHaveAccessibleName(/SQLQuery2/)
    await expect(outputToolbar(output)).toHaveAccessibleName(/SQLQuery2/)
    await expect(outputViews(output)).toHaveAccessibleName(/SQLQuery2/)
    await expect(outputSash(output)).toHaveAccessibleName(/Resize output.*SQLQuery2/i)
    await expect(outputViews(output).getByRole('tab', { selected: true })).toHaveCount(1)
    await expect(outputViews(output).locator('[tabindex="0"]')).toHaveCount(1)
  }
  expect(await aOutput.getAttribute('aria-label')).not.toBe(await bOutput.getAttribute('aria-label'))
  const tabA = outputView(aOutput, /^Results/), tabB = outputView(bOutput, /^Results/)
  expect(await tabA.getAttribute('id')).not.toBe(await tabB.getAttribute('id'))
  expect(await tabA.getAttribute('aria-controls')).not.toBe(await tabB.getAttribute('aria-controls'))
  await gridCell(resultGrid(bOutput), 1, 1).click()
  await outputView(aOutput, /^Messages/).click()
  await expect(messages(aOutput)).toHaveAccessibleName(/SQLQuery2/)
  await expect(tabB).toHaveAttribute('aria-selected', 'true')
  await visible(bResult)
  await page.keyboard.press(`${mod}+r`)
  await expect(aOutput).toHaveCount(0)
  await expect(editorTextbox(a)).toBeFocused()
  await expect(showOutput(a)).toHaveAccessibleName(/SQLQuery2/)
  await showOutput(a).click()
  await expect(outputView(aOutput, /^Messages/)).toBeFocused()
  await expect(gridCell(resultGrid(bOutput), 1, 1)).toHaveAttribute('aria-selected', 'true')
  await tabA.click()
  await visible(initialId, bResult)

  // A hidden, inactive run still opens on completion, without stealing the other editor's caret.
  await application.evaluate(() => {
    globalThis.__qpState.waitFor = new Promise(resolve => { globalThis.__qpState.release = resolve })
  })
  await editorTextbox(a).focus()
  await page.keyboard.press('F5')
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(3)
  await page.keyboard.press(`${mod}+r`)
  await expect(aOutput).toHaveCount(0)
  await newQueryInGroupButton(a).click()
  const coverName = await activeDocumentName(page)
  await expect(a).toHaveCount(0)
  await editorTextbox(b).focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await expect(caretStatus(page)).toHaveText('Ln 1Col 2Ch 2')
  await application.evaluate(() => globalThis.__qpState.release())
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.completed)).toBe(3)
  await expect(editorTextbox(b)).toBeFocused()
  await expect(caretStatus(page)).toHaveText('Ln 1Col 2Ch 2')
  await expect(a).toHaveCount(0)
  await closeDocumentButton(page, coverName).click()
  await expect(gridCell(resultGrid(aOutput), 0, 1)).toBeVisible()
  await expect.poll(() => editorSlotMismatches(page)).toEqual([])
  const aResult = await resultIdOf(resultGrid(aOutput))
  expect(aResult).not.toBe(initialId)
  await visible(aResult, bResult)

  // Move A to an OS window. Visibility follows the two actual windows, including main behind SSIS Studio.
  const queryPop = await moveQueryToWindow(application, documentTab(a, 'SQLQuery2.sql'))
  queryPop.on('pageerror', error => failures.push(error.message))
  expect(await queryPop.evaluate(() => typeof window.varia)).toBe('undefined')
  const child = editorGroupForDocument(queryPop, { id: aId })
  const detached = outputPane(queryPop, { documentId: aId })
  await expect(aOutput).toHaveCount(0)
  await expect.poll(() => resultIdOf(resultGrid(detached))).toBe(aResult)
  await visible(aResult, bResult)
  // Smoke launches keep windows hidden. Expose the child before exercising real minimize/restore.
  const showChild = await application.browserWindow(queryPop)
  try {
    await showChild.evaluate(win => { if (!win.isVisible()) win.showInactive() })
  } finally { await showChild.dispose() }
  await expect.poll(() => queryPop.evaluate(() => document.visibilityState)).toBe('visible')
  for (const target of [queryPop, page]) {
    let mirrored = false
    try {
      await withHiddenWindow(application, target, async nativeHidden => {
        if (target === queryPop) {
          // Playwright can keep a minimized page in the foreground even with focus emulation off.
          // Prefer Electron's own visibilitychange. If masked, mirror only the verified native state.
          try {
            await target.waitForFunction(() => document.hidden, undefined, { polling: 50, timeout: 1500 })
          } catch (error) {
            if (error.name !== 'TimeoutError' || !await nativeHidden()) throw error
            mirrored = await target.evaluate(() => {
              if (document.hidden) return false
              Object.defineProperties(document, {
                visibilityState: { configurable: true, value: 'hidden' },
                hidden: { configurable: true, value: true }
              })
              document.dispatchEvent(new Event('visibilitychange'))
              return true
            })
            if (mirrored) console.log('Playwright masked the hidden query window. Mirrored its native state for visibilitychange.')
          }
        }
        await visible(target === queryPop ? bResult : aResult)
      })
    } finally {
      if (mirrored) await target.evaluate(() => {
        delete document.visibilityState
        delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
      })
    }
    await visible(aResult, bResult)
  }
  const switcher = page.getByRole('tablist', { name: 'Workspace Switcher' })
  await switcher.getByRole('tab', { name: 'SSIS Studio' }).click()
  await visible(aResult)
  // Its own bar still acts on its query, though Execute belongs to the other workspace.
  await expect(queryBarButton(child, 'Execute')).toBeEnabled()
  await editorTextbox(child).focus()
  // A popout stays independently active when the main SQL workspace is hidden.
  const localHint = queryHintLabels(child).filter({ hasText: /^\s*int\s*$/i })
  await expect(localHint).toBeVisible()
  await expect(queryHintLabels(page)).toHaveCount(0)
  const hintBox = await localHint.boundingBox()
  const windowWidth = await queryPop.evaluate(() => window.innerWidth)
  await queryPop.screenshot({ path: 'artifacts/query-hints-popout.png', clip: {
    x: 0, y: 0, width: windowWidth, height: Math.ceil(hintBox.y + hintBox.height + 32)
  } })
  await queryPop.keyboard.press('F6')
  await expect(resultGrid(detached)).toBeFocused()
  await queryPop.keyboard.press(`${mod}+r`)
  await expect(editorTextbox(child)).toBeFocused()
  await expect(detached).toHaveCount(0)
  await visible()
  await queryPop.keyboard.press('F6')
  await expect(resultGrid(detached)).toBeFocused()
  await visible(aResult)
  await queryPop.keyboard.press('Shift+F6')
  await expect(editorTextbox(child)).toBeFocused()
  await expect(switcher.getByRole('tab', { name: 'SSIS Studio' })).toHaveAttribute('aria-selected', 'true')
  await switcher.getByRole('tab', { name: /SQL Workbench/ }).click()
  await visible(aResult, bResult)
  await editorTextbox(b).focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  // A click, as the driver gives both windows the focus: its editor already has it, so focusing it again says nothing.
  await editorViewLines(child).first().click()
  await queryPop.keyboard.press(`${mod}+Home`)
  // Each status bar gives its own window's query and caret.
  await expect(caretStatus(queryPop)).toHaveText('Ln 1Col 1Ch 1')
  await expect(caretStatus(page)).toHaveText('Ln 1Col 2Ch 2')
  // So does what it says of the run: only the query window's query runs, in its bar and not in either of the main window's.
  const mainQueryBar = on => page.evaluate(value => window.varia.updateSettings({ 'textEditor.statusBar.queryWindow': value }), on)
  expect(await mainQueryBar(true)).toMatchObject({ ok: true })
  await expect(queryStatus(page)).toHaveAttribute('data-location', 'bottom')
  await expect(queryStatus(page)).toHaveAttribute('data-tone', 'ready')
  await expect(statusBar(page)).toHaveAttribute('data-state', 'ready')
  await application.evaluate(() => {
    globalThis.__qpState.waitFor = new Promise(resolve => { globalThis.__qpState.release = resolve })
  })
  await queryPop.keyboard.press('F5')
  await expect(queryBarButton(child, 'Cancel')).toBeVisible()
  await expect(queryStatus(page)).toHaveAttribute('data-tone', 'ready')
  await expect(statusBar(page)).toHaveAttribute('data-state', 'ready')
  await application.evaluate(() => globalThis.__qpState.release())
  expect(await mainQueryBar(null)).toMatchObject({ ok: true })
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(4)
  await expect(outputStatus(detached)).toContainText(/^Completed/)
  await expect.poll(() => resultIdOf(resultGrid(detached))).not.toBe(aResult)
  const nextId = await resultIdOf(resultGrid(detached))
  await visible(nextId, bResult)
  await queryPop.keyboard.press('F8')
  await expect(explorerTree(page)).toBeFocused()
  await dockQueryPopoutBack(queryPop)
  await expect.poll(windowCount).toBe(1)
  await expect.poll(() => resultIdOf(resultGrid(aOutput))).toBe(nextId)
  expect(await application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(4)
  console.log('Split and popped-out output keeps query identity, independent focus, visibility and execution across moves.')

  // 6. A BigQuery query's cost prompt shows over its own editor in the window that holds it: an OS query window's prompt
  // opens in that window (never behind it in main, never as a main-window modal), and a second query's prompt in main
  // shows beside it instead of queueing out of sight. Both are cancelled, so no query.execute is sent.
  await application.evaluate(() => { globalThis.__qpState.dryRunBytes = Math.round(14.6 * 1024 ** 3) })
  const executesBeforeCost = await application.evaluate(() => globalThis.__qpState.executeCalls)
  const costPrompt = target => queryCostPrompt(target)
  const waitingMark = (target, name) => documentTab(target, name).getByRole('img', { name: 'Waiting for cost confirmation', exact: true })
  const newBigQuery = async sql => {
    await toolbarButton(page, 'New query').click()
    const id = await documentTabId(activeDocument(page))
    const name = await activeDocumentName(page)
    const group = editorGroupForDocument(page, { id })
    await queryServer(group).selectOption({ label: 'bq-analytics-01' })
    await expect(group.getByLabel('Query dataset', { exact: true })).toBeVisible()
    await editorTextbox(group).focus()
    await page.keyboard.press(`${mod}+a`)
    await page.keyboard.insertText(sql)
    return { id, name }
  }
  const popped = await newBigQuery('SELECT order_id FROM sales_prod.orders')
  const bqPop = await moveQueryToWindow(application, documentTab(page, popped.name))
  bqPop.on('pageerror', error => failures.push(error.message))
  const poppedGroup = editorGroupForDocument(bqPop, { id: popped.id })
  await editorTextbox(poppedGroup).focus()
  await bqPop.keyboard.press('F5')
  await expect(costPrompt(bqPop)).toBeVisible()
  await expect(costPrompt(bqPop)).toContainText('bq-analytics-01')
  await expect(costPrompt(bqPop)).toContainText('14.60 GiB')
  // F5 was pressed in its editor, so the prompt takes the keyboard there: its Cancel, in the OS query window's document.
  await expect(costPrompt(bqPop).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  const dontAsk = costPrompt(bqPop).getByRole('checkbox', { name: "Don't ask again", exact: true })
  const scope = costPrompt(bqPop).getByRole('combobox', { name: "Where Don't ask again applies", exact: true })
  await dontAsk.check()
  const runCost = costPrompt(bqPop).getByRole('button', { name: 'Run', exact: true })
  const beforeScope = await runCost.boundingBox()
  await scope.selectOption('connection')
  await expect(dontAsk).toHaveAccessibleDescription('Saved per connection. Turn it back on in Advanced Properties.')
  expect(await runCost.boundingBox()).toEqual(beforeScope)
  await scope.selectOption('tab')
  await dontAsk.uncheck()
  await expect(waitingMark(bqPop, popped.name)).toBeVisible()
  await expect(costPrompt(page)).toHaveCount(0)
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)

  // A second BigQuery query, run in main while the popout's prompt waits, asks in main at once.
  const local = await newBigQuery('SELECT customer_id FROM sales_prod.customers')
  const localGroup = editorGroupForDocument(page, { id: local.id })
  await page.keyboard.press('F5')
  await expect(costPrompt(page)).toHaveCount(1)
  await expect(costPrompt(page)).toBeVisible()
  await expect(costPrompt(bqPop)).toHaveCount(1)
  await expect(costPrompt(bqPop)).toBeVisible()
  await expect(waitingMark(page, local.name)).toBeVisible()
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)
  await expect(costPrompt(page).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  // Each is named for its query, so the two can be told apart.
  expect(await queryCostPromptName(costPrompt(page))).not.toBe(await queryCostPromptName(costPrompt(bqPop)))
  await documentTab(page, local.name).click()
  await expect(costPrompt(page).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()

  // Cancel each in its own window: main's by Escape (the keyboard goes back to its editor), the popout's by a click. Both
  // close, neither query runs, and each can execute again.
  await page.keyboard.press('Escape')
  await expect(costPrompt(page)).toHaveCount(0)
  await expect(editorTextbox(localGroup)).toBeFocused()
  await expect(costPrompt(bqPop)).toBeVisible()
  await costPrompt(bqPop).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(costPrompt(bqPop)).toHaveCount(0)
  for (const [target, group, name] of [[bqPop, poppedGroup, popped.name], [page, localGroup, local.name]]) {
    await expect(waitingMark(target, name)).toHaveCount(0)
    await expect(executingMark(documentTab(target, name))).toHaveCount(0)
    await expect(queryBarButton(group, 'Execute')).toBeEnabled()
  }
  // With keyboard focus on a query tab, pressing Execute with the mouse gives focus to its prompt.
  const localTab = documentTab(page, local.name)
  // The keyboard shows the tab beside it first: a narrow window's strip has room for one tab, and the others can share a name.
  await localTab.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(localTab).toHaveAttribute('aria-selected', 'false')
  await selectOpenDocument(page, local.name)
  await localTab.focus()
  await expect(localTab).toBeFocused()
  await queryBarButton(localGroup, 'Execute').click()
  await expect(costPrompt(page).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(costPrompt(page)).toHaveCount(0)
  await expect(localTab).toBeFocused()
  expect(await application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(executesBeforeCost)
  await application.evaluate(() => { globalThis.__qpState.dryRunBytes = undefined })
  await dockQueryPopoutBack(bqPop)
  await expect.poll(windowCount).toBe(1)
  console.log('Query popout checks: each BigQuery query asks its cost prompt in its own window, side by side, and Cancel leaves both idle.')

  // 7. Production's safety confirmation and the Run Mode prompt show over their own query in the window that holds it,
  // never as a main-window modal behind an OS query window, and a second query's confirmation shows beside the first.
  const safetyPrompt = target => querySafetyPrompt(target)
  const safetyMark = (target, name) => documentTab(target, name).getByRole('img', { name: 'Waiting for safety confirmation', exact: true })
  const executesBeforeSafety = await application.evaluate(() => globalThis.__qpState.executeCalls)
  const newSqlQuery = async sql => {
    await toolbarButton(page, 'New query').click()
    const id = await documentTabId(activeDocument(page))
    const name = await activeDocumentName(page)
    const group = editorGroupForDocument(page, { id })
    await queryServer(group).selectOption({ label: 'prod-sql-01' })
    await editorTextbox(group).focus()
    await page.keyboard.press(`${mod}+a`)
    await page.keyboard.insertText(sql)
    return { id, name }
  }
  const guarded = await newSqlQuery('DELETE FROM dbo.Orders')
  const safetyPop = await moveQueryToWindow(application, documentTab(page, guarded.name))
  safetyPop.on('pageerror', error => failures.push(error.message))
  const guardedGroup = editorGroupForDocument(safetyPop, { id: guarded.id })
  await editorTextbox(guardedGroup).focus()
  await safetyPop.keyboard.press('F5')
  await expect(safetyPrompt(safetyPop)).toBeVisible()
  await expect(safetyPrompt(safetyPop)).toContainText('DELETE without WHERE')
  await expect(safetyPrompt(page)).toHaveCount(0)
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)
  await expect(safetyPop.locator('[aria-modal="true"]')).toHaveCount(0)
  await expect(safetyMark(safetyPop, guarded.name)).toBeVisible()
  // Production opens on Cancel, so a stray Enter never runs the statement.
  await expect(safetyPrompt(safetyPop).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()

  // A second guarded query, run in main while the popout's confirmation waits, asks in main at once.
  const guardedLocal = await newSqlQuery('DELETE FROM dbo.Customers')
  const guardedLocalGroup = editorGroupForDocument(page, { id: guardedLocal.id })
  await page.keyboard.press('F5')
  await expect(safetyPrompt(page)).toHaveCount(1)
  await expect(safetyPrompt(page)).toBeVisible()
  await expect(safetyPrompt(safetyPop)).toBeVisible()
  await expect(safetyMark(page, guardedLocal.name)).toBeVisible()
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)
  // A prompt keeps its keys to itself, but Select All there still does not highlight labels across the window.
  await expect(safetyPrompt(page).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press(`${mod}+a`)
  expect(await pageSelected(page)).toBe(false)
  // Neither query runs yet, so neither window's status bar takes the color of one that does.
  for (const target of [safetyPop, page]) await expect(statusBar(target)).not.toHaveAttribute('data-state', 'executing')

  await safetyPrompt(safetyPop).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(safetyPrompt(safetyPop)).toHaveCount(0)
  await expect(safetyPrompt(page)).toBeVisible()
  await safetyPrompt(page).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(safetyPrompt(page)).toHaveCount(0)
  for (const [target, group, name] of [[safetyPop, guardedGroup, guarded.name], [page, guardedLocalGroup, guardedLocal.name]]) {
    await expect(safetyMark(target, name)).toHaveCount(0)
    await expect(executingMark(documentTab(target, name))).toHaveCount(0)
    await expect(queryBarButton(group, 'Execute')).toBeEnabled()
  }
  expect(await application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(executesBeforeSafety)

  // A main-window query's confirmation that opens while main is minimized (a query window is open, so main's page stays
  // visible) says so in a notification in the query window, whose Show restores main with focus on the prompt.
  await application.evaluate(() => { globalThis.__qpState.holdSafety = true })
  try {
    await editorTextbox(guardedLocalGroup).focus()
    await page.keyboard.press('F5')
    await expect.poll(() => application.evaluate(() => typeof globalThis.__qpState.releaseSafety)).toBe('function')
    // A bare X server has no window manager to minimize with: there main is hidden, which its page reports the same way.
    const mainWindow = await application.browserWindow(page), bare = underXvfb()
    try {
      await mainWindow.evaluate((win, bare) => bare ? win.hide() : win.minimize(), bare)
      await expect.poll(() => mainWindow.evaluate(win => !win.isVisible() || win.isMinimized())).toBe(true)
      await focusQueryWindow(application, safetyPop)
      await application.evaluate(() => { globalThis.__qpState.holdSafety = false; globalThis.__qpState.releaseSafety?.(); globalThis.__qpState.releaseSafety = undefined })
      const notice = toasts(safetyPop).filter({ hasText: `${guardedLocal.name} is waiting for safety confirmation.` })
      await expect(notice).toBeVisible()
      await notice.getByRole('button', { name: 'Show', exact: true }).click()
      await expect.poll(() => mainWindow.evaluate(win => win.isVisible() && !win.isMinimized())).toBe(true)
      await expect(safetyPrompt(page).getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
    } finally {
      await mainWindow.evaluate(win => { if (win.isMinimized()) win.restore(); if (!win.isVisible()) win.show() }).catch(() => {})
      await mainWindow.dispose()
    }
  } finally {
    await application.evaluate(() => { globalThis.__qpState.holdSafety = false; globalThis.__qpState.releaseSafety?.(); globalThis.__qpState.releaseSafety = undefined })
  }
  await safetyPrompt(page).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(safetyPrompt(page)).toHaveCount(0)
  expect(await application.evaluate(() => globalThis.__qpState.executeCalls)).toBe(executesBeforeSafety)

  // The query window's status bar starts at the left like main's: an open transaction's chip goes after the facts of a
  // Production query and moves none of them.
  const factLefts = () => statusBar(safetyPop).evaluate((bar, facts) => facts.map(fact => Math.round(bar.querySelector(fact).getBoundingClientRect().left)), [queryFacts.server, queryFacts.database])
  await application.evaluate(() => { globalThis.__qpState.transaction = true })
  await focusQueryWindow(application, safetyPop)
  await editorTextbox(guardedGroup).focus()
  await safetyPop.keyboard.press(`${mod}+a`)
  await safetyPop.keyboard.insertText('SELECT 1 AS open_transaction')
  await expect(editorViewLines(guardedGroup)).toContainText('open_transaction')
  const safetyWindow = await application.browserWindow(safetyPop), safetySize = await safetyWindow.evaluate(win => win.getContentSize())
  // In the smallest query window the server and the database are there to read, with and without the chip.
  const factsReadSmallest = async chip => {
    await safetyWindow.evaluate(win => win.setContentSize(420, win.getContentSize()[1]))
    await expect.poll(() => safetyPop.evaluate(() => innerWidth)).toBeLessThan(460)
    await expect.poll(() => statusFactsRead(safetyPop)).toEqual({ server: true, database: true, chip })
    await safetyWindow.evaluate((win, size) => win.setContentSize(...size), safetySize)
    await expect.poll(() => safetyPop.evaluate(() => innerWidth)).toBe(safetySize[0])
  }
  await factsReadSmallest(false)
  const restingFacts = await factLefts()
  // The pointer press makes this window's query the active one, which main's was.
  await queryBarButton(guardedGroup, 'Execute').click()
  await expect(statusTransactionChip(safetyPop)).toBeVisible()
  await expect(queryBarButton(guardedGroup, 'Execute')).toBeEnabled()
  expect(await factLefts()).toEqual(restingFacts)
  await factsReadSmallest(true)
  await safetyWindow.dispose()
  await application.evaluate(() => { globalThis.__qpState.transaction = false })
  await queryBarButton(guardedGroup, 'Execute').click()
  await expect(statusTransactionChip(safetyPop)).toHaveCount(0)
  await dockQueryPopoutBack(safetyPop)
  await expect.poll(windowCount).toBe(1)

  // A Multi-Server query's Run Mode prompt shows in its OS query window too.
  await toolbarButton(page, 'Connect').click()
  const { window: connectStageWin, dialog: connectStage } = await connectDialogWindow(application)
  await connectStage.getByLabel('Server Name', { exact: true }).fill('prod-sql-02')
  await connectStage.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectStageWin, connectStage)
  await (await explorerRow(page, 'prod-sql-01')).click()
  await (await explorerRow(page, 'prod-sql-02')).click({ modifiers: [mod] })
  await explorerMultiBar(page).getByRole('button', { name: 'New Query', exact: true }).click()
  await expect(multiTargetTrigger(page)).toContainText('2 SQL Servers')
  const multiName = await activeDocumentName(page)
  const multiId = await documentTabId(activeDocument(page))
  const multiPop = await moveQueryToWindow(application, documentTab(page, multiName))
  multiPop.on('pageerror', error => failures.push(error.message))
  const multiGroup = editorGroupForDocument(multiPop, { id: multiId })
  await editorTextbox(multiGroup).focus()
  await multiPop.keyboard.press(`${mod}+a`)
  await multiPop.keyboard.insertText('SELECT 1 AS fleet_check')
  const multiCallsBefore = await application.evaluate(() => globalThis.__qpState.multiCalls)
  await multiPop.keyboard.press('F5')
  await expect(multiExecuteDialog(multiPop)).toBeVisible()
  await expect(multiExecuteDialog(page)).toHaveCount(0)
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0)
  await expect(multiPop.locator('[aria-modal="true"]')).toHaveCount(0)
  await expect(documentTab(multiPop, multiName).getByRole('img', { name: 'Waiting for Run Mode choice', exact: true })).toBeVisible()
  await multiExecuteDialog(multiPop).getByRole('radio').first().focus()
  await multiPop.keyboard.press(`${mod}+a`)
  expect(await pageSelected(multiPop)).toBe(false)
  await multiExecuteDialog(multiPop).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(multiExecuteDialog(multiPop)).toHaveCount(0)
  await expect(queryBarButton(multiGroup, 'Execute')).toBeEnabled()
  expect(await application.evaluate(() => globalThis.__qpState.multiCalls)).toBe(multiCallsBefore)
  await dockQueryPopoutBack(multiPop)
  await expect.poll(windowCount).toBe(1)
  console.log('Query popout checks: safety confirmations and the Run Mode prompt ask over their own query, in its window, side by side; Show restores a minimized main window onto its prompt.')

  // 8. Returning from an OS query window to Object Explorer in the main window makes the main window's shown query
  // active: Query > Execute, Standard toolbar Save, Ctrl+S and the Save button's unsaved dot all act on main's query.
  const popSql = await newSqlQuery('SELECT 1 AS popout_query_ui001')
  const ui001Pop = await moveQueryToWindow(application, documentTab(page, popSql.name))
  ui001Pop.on('pageerror', error => failures.push(error.message))
  const popSqlGroup = editorGroupForDocument(ui001Pop, { id: popSql.id })
  await focusQueryWindow(application, page)
  await toolbarButton(page, 'New query').click()
  const mainSqlId = await documentTabId(activeDocument(page))
  const mainSqlName = await activeDocumentName(page)
  const mainSqlGroup = editorGroupForDocument(page, { id: mainSqlId })
  await queryServer(mainSqlGroup).selectOption({ label: 'prod-sql-02' })
  // Clean main query while popped-out query is dirty and active: main's Save dot follows main's shown query (no dot).
  await focusQueryWindow(application, ui001Pop)
  await editorViewLines(popSqlGroup).first().click()
  await editorTextbox(popSqlGroup).focus()
  await expect(saveToolbarDot(page)).toHaveCount(0)

  // Dirty main's query with distinct SQL, then work in the popout again so popSql is active.
  await focusQueryWindow(application, page)
  await editorTextbox(mainSqlGroup).focus()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('SELECT 2 AS main_query_ui001')
  await expect(editorViewLines(mainSqlGroup)).toContainText('main_query_ui001')
  await focusQueryWindow(application, ui001Pop)
  await editorViewLines(popSqlGroup).first().click()
  await editorTextbox(popSqlGroup).focus()
  await expect(saveToolbarDot(page)).toHaveCount(1)

  // Return to main by clicking Object Explorer (not the editor) on a scrolled tree: passive activation must NOT jump
  // Object Explorer to prod-sql-02 mid-gesture, so right-click, click, and double-click all land on dbo.table46.
  await focusQueryWindow(application, page)
  await expandExplorerPath(page, 'prod-sql-01', 'Databases', 'OrdersDB', 'Tables')
  const scrollToTable46FromPopout = async () => {
    await focusQueryWindow(application, ui001Pop)
    await editorViewLines(popSqlGroup).first().click()
    await editorTextbox(popSqlGroup).focus()
    const row = await revealExplorerRow(page, 'prod-sql-01', 'Databases', 'OrdersDB', 'Tables', 'dbo.table46')
    await expect(row).toBeVisible()
    const beforeTop = await explorerTree(page).evaluate(el => el.scrollTop)
    expect(beforeTop).toBeGreaterThan(200)
    await focusQueryWindow(application, page)
    return { row, beforeTop }
  }

  // Right-click dbo.table46 returning from popout: scroll stays put and the table context menu opens for dbo.table46.
  {
    const { row, beforeTop } = await scrollToTable46FromPopout()
    await row.click({ button: 'right' })
    const menu = explorerMenu(page)
    await expect(menu).toBeVisible()
    expect(await explorerTree(page).evaluate(el => el.scrollTop)).toBe(beforeTop)
    await expect(row).toHaveAttribute('data-menu-target', '')
    await expect(menu.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
  }

  // Left-click dbo.table46 returning from popout: scroll stays put and dbo.table46 is selected.
  {
    const { row, beforeTop } = await scrollToTable46FromPopout()
    await row.click()
    await expect(explorerTree(page)).toBeFocused()
    expect(await explorerTree(page).evaluate(el => el.scrollTop)).toBe(beforeTop)
    await expect(row).toHaveAttribute('aria-selected', 'true')
  }

  // Double-click dbo.table46 returning from popout: scroll stays put and dbo.table46 expands (Columns visible).
  {
    const { row, beforeTop } = await scrollToTable46FromPopout()
    await row.dblclick()
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    await expect(explorerTree(page).locator('[role="treeitem"][aria-level="6"]', { hasText: 'Columns' }).first()).toBeVisible()
    expect(Math.abs((await explorerTree(page).evaluate(el => el.scrollTop)) - beforeTop)).toBeLessThan(80)
  }

  // Now choose Query > Execute after returning via Object Explorer: it must run main's shown query on prod-sql-02.
  await application.evaluate(() => { globalThis.__qpState.executed.length = 0; globalThis.__qpState.saveDialogs.length = 0 })
  {
    const { row } = await scrollToTable46FromPopout()
    await row.click()
    await expect(explorerTree(page)).toBeFocused()
  }
  if (process.platform === 'darwin') {
    await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('query.execute').click())
  } else {
    await menubar(page).getByRole('menuitem', { name: 'Query', exact: true }).click()
    await expect(openMenus(page)).toBeVisible()
    await openMenus(page).getByRole('menuitem', { name: 'Execute', exact: true }).click()
  }
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.executed)).toEqual([
    { sql: 'SELECT 2 AS main_query_ui001', server: 'prod-sql-02' }
  ])
  await expect(gridCell(resultGrid(outputPane(page, { documentId: mainSqlId })), 0, 1)).toBeVisible()
  await expect(outputPane(ui001Pop, { documentId: popSql.id })).toHaveCount(0)

  // Work in the query window again, click Object Explorer in main, then click Save on the Standard toolbar.
  {
    const { row } = await scrollToTable46FromPopout()
    await row.click()
    await expect(explorerTree(page)).toBeFocused()
  }
  await toolbarButton(page, 'Save').click()
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.saveDialogs.length)).toBe(1)
  expect(basename(await application.evaluate(() => globalThis.__qpState.saveDialogs[0]))).toBe(mainSqlName)

  // Work in the query window again, click Object Explorer in main, then press Ctrl+S / Cmd+S.
  {
    const { row } = await scrollToTable46FromPopout()
    await row.click()
    await expect(explorerTree(page)).toBeFocused()
  }
  await page.keyboard.press(`${mod}+s`)
  await expect.poll(() => application.evaluate(() => globalThis.__qpState.saveDialogs.length)).toBe(2)
  expect(basename(await application.evaluate(() => globalThis.__qpState.saveDialogs[1]))).toBe(mainSqlName)

  await dockQueryPopoutBack(ui001Pop)
  await expect.poll(windowCount).toBe(1)
  console.log('Query popout checks: returning to main through a scrolled Object Explorer keeps the target row under the pointer and activates main\'s shown query for Execute, Save, Ctrl+S and the Save unsaved dot.')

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
