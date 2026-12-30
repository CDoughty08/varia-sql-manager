import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { expandExplorerPath, explorerLines, explorerRow, explorerTree, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { explorerStubData, installExplorerStub } from './fixtures/explorer-stub.mjs'
import {
  anyResultGrid, closeDocumentButton, connectDialogWindow, dialogWindow, documentFrame, documentTab, gridCell, activeDocumentName, activeServerRows, backendReady, connectionDot, copyOutcome, documentTabs, editorText as editorTextOf, editorTextIn, emptyState, emptyStateDetail, emptyStateIcon, explorerEmpty, explorerFault,
  explorerFooter, explorerFreshness, explorerFreshnessScope, explorerLabel, explorerName, explorerSearchCheck, explorerSearchField, explorerSearchCurrent, explorerSearchHits, explorerSearchOptions, explorerSearchPopover, explorerSearchSplitter, explorerSearchToggle, explorerSearchTypeSummary, explorerSearchTypes, explorerServerCount, explorerDropLine, pressToClose, searchHitApproximate, explorerSublabel, explorerToolbar, explorerFilterToolbar, itemCount,
  dependenciesDialog, dependenciesTree, dependencyNode, expectPeekColumnsShortcut, inspectorTab, localGrid, menuItemNames, movePane, objectSearchBox, objectSearchGroup, objectSearchHits, objectSearchIndexLines, explorerSearchIndexLine, documentVerb, objectSearchSelected, objectSearchServer, objectSearchServerOptions, objectSearchSummary, paneMenuButton, part, peekDefinitionText, peekEditorWidgetHosts, dockPopoutBack, queryEditorText, primaryAction, quickInput, selectOpenDocument, serverRows, staleBadge, statusChips, submitConnect, toolbarButton as mainToolbarButton, expectEditorShown, dialogClosed, editorTextbox } from './fixtures/ui.mjs'
import { runScratchBatch } from './fixtures/live-rows.mjs'
import { pinStackedResults } from './fixtures/results-pane.mjs'
import { activeDocument, emptyQueryStripPoint, explorerMultiBar, memoryIndicator, memorySaved, multiTargetTrigger, queryDatabase, queryServer, serverDropCard, toasts } from './fixtures/ui.mjs'
import { databaseBytes, databaseFamily, databaseLook, databaseNumber, storeFile, storeFiles } from './fixtures/saved-index.mjs'

// Same rules as the backend live checks: SQL authentication when a test login is supplied, otherwise Windows authentication.
const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
if (process.env.VARIA_TEST_SQL_SERVER && liveUser && process.env.VARIA_TEST_SQL_PASSWORD === undefined) throw new Error('VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.')
await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'explorer-profile-'))
// The backend's test hooks let the stub answer Peek's Preview Rows with synthetic rows the real results grid reads.
// Off Windows a headless run has no keyring, so the saved index's key is protected by the reversible test cipher (the live slice
// below checks what a real build saves); Windows uses DPAPI itself.
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_BACKEND_TEST_HOOKS: '1', ...process.platform === 'win32' ? {} : { VARIA_TEST_SAFE_STORAGE: 'test' } }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
// No renderer task may block for this long while Object Explorer streams, scrolls, searches, expands or refreshes.
const longTaskLimit = process.platform === 'win32' ? 100 : 50
let application
let page
const failures = []
const watchdog = setTimeout(() => { console.error('Object Explorer suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 420000)

async function launch() {
  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  // These steps read the stacked results layout; scripts/grouped-results-smoke.mjs covers Tabs.
  await pinStackedResults(page)
  // Unsaved queries make exit ask first; answer Don't Save.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
}
const stubCalls = (method = 'explorer.children') => application.evaluate((_electron, name) => globalThis.variaStub.calls.filter(call => call.method === name).map(call => call.params), method)
const setStub = values => application.evaluate((_electron, changes) => { Object.assign(globalThis.variaStub, changes) }, values)
const cancels = () => application.evaluate(() => globalThis.variaStub.cancels)
const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText())
const tree = () => explorerTree(page)
const textbox = () => editorTextbox(page)
const editorText = () => editorTextOf(page)
/** Monaco draws spaces and tabs as no-break spaces, and only the lines in view: short texts compare with white space collapsed. */
const normalized = text => text.replace(/\s+/g, ' ').trim()
/** The stub's CREATE script for dbo.Orders (explorer-stub.mjs), which Peek shows and Script to New Query opens. */
const ordersScript = 'CREATE TABLE [dbo].[Orders](\n\t[Id] [int] NOT NULL\n)\nGO\n'
const tabs = () => documentTabs(page).getByRole('tab')
const toolbarButton = name => explorerToolbar(page).getByRole('button', { name, exact: true })
const filterButton = name => explorerFilterToolbar(page).getByRole('button', { name, exact: true })
const menu = name => page.getByRole('menu', { name, exact: true })
const openExplorerMenu = async () => {
  await paneMenuButton(page, 'explorer').click()
  const panelMenu = menu('Object Explorer menu')
  await expect(panelMenu).toBeVisible()
  return panelMenu
}
const searchBox = () => page.getByRole('searchbox', { name: 'Search in Object Explorer', exact: true })
/** With no search text, the closed Search options button, the inline filter/view toolbar and any top-band shortcuts sit between the box and tree. */
async function tabPastExplorerShortcuts(key) {
  const count = await page.getByRole('group', { name: 'Servers above', exact: true }).getByRole('button').count()
  for (let step = 0; step < count + 3; step++) await page.keyboard.press(key)
}
const backToSearchBox = async () => { await tabPastExplorerShortcuts('Shift+Tab'); await expect(searchBox()).toBeFocused() }
const searchBoxToTree = async () => { await tabPastExplorerShortcuts('Tab'); await expect(tree()).toBeFocused() }
/** Whether the stub holds a search for `text` (holdSearch), and that search's answer let through. A slow runner may search the
 *  text typed on the way there too: only the search for `text` counts. */
const heldSearchFor = text => application.evaluate((_electron, wanted) => {
  const stub = globalThis.variaStub
  return stub.calls.filter(call => call.method === 'explorer.search' && call.params.text === wanted).map(call => call.params.requestId).findLast(id => stub.held.has(id)) ?? null
}, text)
const searchHeld = async text => (await heldSearchFor(text)) !== null
const releaseSearch = async text => {
  const id = await heldSearchFor(text)
  await application.evaluate((_electron, held) => { const stub = globalThis.variaStub; stub.held.get(held)(); stub.held.delete(held) }, id)
}
const isFolder = (params, folder) => params.node.type === 'folder' && params.node.folder === folder
/** The row `aria-activedescendant` names, as a screen reader finds it. */
const active = () => page.evaluate(text => {
  const id = document.querySelector('[data-explorer-tree]')?.getAttribute('aria-activedescendant')
  const row = id ? document.getElementById(id) : null
  return row && { id, label: row.querySelector(text)?.textContent ?? '', selected: row.getAttribute('aria-selected'), level: Number(row.getAttribute('aria-level')), expanded: row.getAttribute('aria-expanded') }
}, part.explorerRowText)
/** Presses a key in the tree, waits for the selection to land on `label`, and checks the active row is the selected one. */
async function press(key, label) {
  await page.keyboard.press(key)
  if (label !== undefined) await expect.poll(async () => (await active())?.label, { message: `${key} selects ${label}` }).toBe(label)
  expect((await active())?.selected).toBe('true')
}
/** Clicks a row's label, which selects it and focuses the tree without toggling it. */
async function select(...path) {
  return selectRow(await explorerRow(page, ...path))
}
/** As select, for a row whose ancestors may be scrolled out of the tree's window (a short tree, as on a 1024×768 display). */
async function selectRevealed(...path) {
  return selectRow(await revealExplorerRow(page, ...path))
}
async function selectRow(row) {
  await row.locator(part.explorerRowText).first().click()
  await expect(tree()).toBeFocused()
  await expect.poll(async () => (await active())?.id).toBe(await row.getAttribute('id'))
  return row
}
/** Connects from the main toolbar, or with `keyboard` from the empty state's Connect button by Enter, submitting by Enter. */
async function connect(server, { keyboard = false } = {}) {
  if (keyboard) {
    await page.getByRole('button', { name: 'Connect to server', exact: true }).focus()
    await page.keyboard.press('Enter')
  } else await mainToolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog } = await connectDialogWindow(application)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  if (server === process.env.VARIA_TEST_SQL_SERVER && liveUser) {
    await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
    await dialog.getByLabel('Login', { exact: true }).fill(liveUser)
    await dialog.getByLabel('Password', { exact: true }).fill(process.env.VARIA_TEST_SQL_PASSWORD)
  } else await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  if (server === process.env.VARIA_TEST_SQL_SERVER) await dialog.getByLabel('Trust server certificate', { exact: true }).check()
  if (keyboard) {
    await dialog.getByLabel('Server Name', { exact: true }).focus()
    await pressToClose(connectWin, 'Enter')
    await dialogClosed(connectWin, 'Connect', { timeout: 30000 })
  } else await submitConnect(connectWin, dialog, { timeout: 30000 })
}
/** Records renderer long tasks (50 ms or more, the shortest Chromium reports) from now on, by the phase they fell in. */
const startLongTasks = () => page.evaluate(() => {
  window.__variaLongTasks?.observer.disconnect()
  const record = { entries: [], phases: [['start', performance.now()]], observer: new PerformanceObserver(list => { for (const entry of list.getEntries()) record.entries.push([entry.startTime, Math.round(entry.duration)]) }) }
  record.observer.observe({ type: 'longtask' })
  window.__variaLongTasks = record
})
const phase = name => page.evaluate(value => { window.__variaLongTasks.phases.push([value, performance.now()]) }, name)
/** Each long task as `{ phase, ms }`. */
const longTasks = () => page.evaluate(() => {
  const { entries, phases } = window.__variaLongTasks
  return entries.map(([start, ms]) => ({ phase: phases.filter(([, at]) => at <= start).at(-1)[0], ms }))
})
const renderedRows = () => explorerTree(page).getByRole('treeitem').count()
/** Rendered rows that show inside the tree's scrolled view. */
const rowsInView = () => page.evaluate(() => {
  const tree = document.querySelector('[data-explorer-tree]'), box = tree.getBoundingClientRect(), style = getComputedStyle(tree)
  return [...tree.querySelectorAll('[role="treeitem"]')].filter(row => { const rect = row.getBoundingClientRect(); return rect.bottom > box.top + parseFloat(style.scrollPaddingTop) && rect.top < box.top + tree.clientHeight - parseFloat(style.scrollPaddingBottom) }).length
})
/** Whether the outermost left and right pixels of an element, where its focus outline is, show: nothing of the dock lies over them. */
const edgesShow = locator => locator.evaluate(element => {
  const box = element.getBoundingClientRect(), middle = box.top + box.height / 2
  return [Math.ceil(box.left), Math.floor(box.right) - 1].map(x => element.parentElement.contains(document.elementFromPoint(x, middle)))
})
const liveRegion = () => page.locator('[data-explorer-tree] + [role="status"]')
/** The enabled toolbar buttons' names, in order, and the focused one's. */
const enabledTools = () => explorerToolbar(page).evaluate(toolbar => [...toolbar.querySelectorAll('button:not(:disabled)')].map(button => button.getAttribute('aria-label')))
const focusedTool = () => page.evaluate(toolbar => document.activeElement?.closest(toolbar) ? document.activeElement.getAttribute('aria-label') : null, part.explorerToolbar)
/** Waits until Object Explorer has nothing loading or queued (the tree's aria-busy). */
const idle = (timeout = 30000) => expect(tree()).toHaveAttribute('aria-busy', 'false', { timeout })
/** Whether the row `aria-activedescendant` names is inside the tree's scrolled view. */
const activeInView = () => page.evaluate(() => {
  const tree = document.querySelector('[data-explorer-tree]'), row = document.getElementById(tree.getAttribute('aria-activedescendant') ?? '')
  if (!row) return false
  const box = tree.getBoundingClientRect(), rect = row.getBoundingClientRect(), style = getComputedStyle(tree)
  return rect.top >= box.top + parseFloat(style.scrollPaddingTop) - 1 && rect.bottom <= box.top + tree.clientHeight - parseFloat(style.scrollPaddingBottom) + 1
})
/** The labels of the rendered children of the row at `path`, in order. */
const childLabels = (...path) => page.evaluate(({ path, part }) => {
  const rows = [...document.querySelectorAll(part.explorerTree + ' [role="treeitem"]')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
  const stack = [], children = []
  let inside = false
  for (const row of rows) {
    const level = Number(row.getAttribute('aria-level')), label = row.querySelector(part.explorerRowText)?.textContent ?? ''
    if (inside && level <= path.length) break
    if (inside && level === path.length + 1) children.push(label)
    stack.length = level - 1
    stack[level - 1] = label
    if (!inside && level === path.length && path.every((name, index) => stack[index] === name)) inside = true
  }
  return children
}, { path, part })
/**
 * Presses F5 on the selected folder (`folder` at `path`) and waits until the refresh has reconciled its rows: its first
 * page was requested and the folder lists exactly `objects` (its rows that are not static folders). Until then, rows the
 * first page is about to remove are still listed.
 */
async function refreshTo(folder, path, objects) {
  const from = (await stubCalls()).length
  await press('F5')
  await expect.poll(async () => (await stubCalls()).slice(from).some(params => isFolder(params, folder) && !params.cursor)).toBe(true)
  await idle()
  await expect.poll(async () => (await childLabels(...path)).filter(label => label.startsWith('dbo.'))).toEqual(objects)
}
/** Reloads a selected folder from its first page: F5 when it is expanded, else expanding it (F5 on a collapsed folder only forgets its rows). */
async function reload(...path) {
  const row = await select(...path)
  await press(await row.getAttribute('aria-expanded') === 'true' ? 'F5' : 'ArrowRight')
}

try {
  await launch()
  await application.evaluate(installExplorerStub, explorerStubData())
  await expect(page.getByText('Connect to SQL Server or BigQuery to browse databases and objects.')).toBeVisible()
  // The empty pane is the states kit's centred empty state, with Connect as its one filled action.
  const emptyExplorer = emptyState(explorerEmpty(page))
  // Varia's own server icon, as on the server nodes.
  await expect(emptyStateIcon(emptyExplorer)).toHaveAttribute('data-icon', 'server')
  await expect(emptyStateDetail(emptyExplorer)).toHaveText('Connect to SQL Server or BigQuery to browse databases and objects.')
  await expect(primaryAction(emptyExplorer)).toHaveText(['Connect to server'])
  await expect(emptyExplorer).toHaveCSS('justify-content', 'center')
  // A toolbar toggle stays visibly selected after hover and focus leave, in both themes and Windows contrast themes.
  const groupBySchema = filterButton('Group by Schema')
  const toggleStyle = () => groupBySchema.evaluate(button => {
    const style = getComputedStyle(button)
    return { fill: style.backgroundColor, border: style.borderTopColor, borderStyle: style.borderTopStyle, width: style.borderTopWidth, color: style.color }
  })
  for (const mode of ['dark', 'light']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await expect(groupBySchema).toHaveAttribute('aria-pressed', 'false')
    await expect(groupBySchema).toHaveAttribute('title', 'Group by Schema: Off')
    await toolbarButton('Connect Object Explorer').focus()
    await page.mouse.move(0, 0)
    const off = await toggleStyle()
    await groupBySchema.click()
    await expect(groupBySchema).toHaveAttribute('aria-pressed', 'true')
    await expect(groupBySchema).toHaveAttribute('title', 'Group by Schema: On')
    await toolbarButton('Connect Object Explorer').focus()
    await page.mouse.move(0, 0)
    const on = await toggleStyle()
    expect(on.fill).not.toBe(off.fill)
    expect(on.border).not.toBe(off.border)
    expect(on.borderStyle).toBe('solid')
    expect(on.width).toBe('1px')
    await groupBySchema.hover()
    expect(await toggleStyle()).toEqual(on)
    await page.screenshot({ path: resolve('artifacts', `explorer-toolbar-toggle-${mode}.png`) })
    await groupBySchema.focus()
    await page.keyboard.press('Space')
    await expect(groupBySchema).toHaveAttribute('aria-pressed', 'false')
  }
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await groupBySchema.click()
  await expect(groupBySchema).toHaveAttribute('aria-pressed', 'true')
  await page.emulateMedia({ forcedColors: 'active' })
  const contrastToggle = await toggleStyle()
  expect(contrastToggle.fill).not.toBe(contrastToggle.color)
  expect(contrastToggle.border).toBe(contrastToggle.fill)
  await expect(groupBySchema).toHaveCSS('forced-color-adjust', 'none')
  await page.emulateMedia({ forcedColors: null })
  await groupBySchema.click()
  await expect(groupBySchema).toHaveAttribute('aria-pressed', 'false')

  // 1. One focusable ARIA tree: a new server is expanded, its folders are collapsed, and nothing below them is loaded.
  // Connecting the first server by keyboard from the empty state moves focus to the tree, which replaced the button.
  await connect('server-a', { keyboard: true })
  const serverAQuery = await activeDocumentName(page)
  await expect(tree()).toBeFocused()
  const serverA = await explorerRow(page, 'server-a')
  await expect(serverA).toHaveAttribute('aria-level', '1')
  await expect(serverA).toHaveAttribute('aria-expanded', 'true')
  await expect(serverA).toHaveAttribute('aria-label', 'server-a (SQL Server 16.0.4135.4 - sa)')
  for (const label of ['Databases', 'Security', 'Server Objects']) await expect(await explorerRow(page, 'server-a', label)).toHaveAttribute('aria-expanded', 'false')
  expect((await stubCalls()).map(params => params.node)).toEqual([{ type: 'object', object: { kind: 'server' } }])
  await expect(tree()).toHaveAttribute('tabindex', '0')
  await tree().focus()
  expect(await active()).toMatchObject({ label: 'server-a', selected: 'true', level: 1, expanded: 'true' })
  await connect('server-b')
  const serverBQuery = await activeDocumentName(page)
  await expect(await explorerRow(page, 'server-b')).toHaveAttribute('aria-expanded', 'true')
  console.log('Object Explorer checks: the ARIA tree, focused after the first server is connected by keyboard, two servers expanded on connect, and nothing loaded below their folders.')

  // 2. The Windows tree's keys, type-ahead, and `*`.
  await select('server-a')
  await expect(filterButton('Filter Settings')).toBeDisabled()
  await expect(filterButton('Filter Settings')).toHaveAttribute('title', /Select a folder such as Tables, Views, Databases, or Logins/)
  await press('ArrowDown', 'Databases')
  await expect(filterButton('Filter Settings')).toBeEnabled()
  await press('ArrowRight', 'Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases')).toHaveAttribute('aria-expanded', 'true')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'System Databases')).toBeVisible()
  await press('ArrowRight', 'System Databases')
  await press('ArrowLeft', 'Databases')
  await press('ArrowLeft', 'Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases')).toHaveAttribute('aria-expanded', 'false')
  await press('NumpadAdd', 'Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases')).toHaveAttribute('aria-expanded', 'true')
  await press('NumpadSubtract', 'Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases')).toHaveAttribute('aria-expanded', 'false')
  await press('End', 'Integration Services Catalogs')
  expect((await active()).level).toBe(2)
  await press('Home', 'server-a')
  await press('PageDown', 'Integration Services Catalogs')
  await press('PageUp', 'server-a')
  await page.keyboard.type('sec')
  await expect.poll(async () => (await active())?.label).toBe('Security')
  // After a pause the buffer starts again: one letter moves to the next row that starts with it, and repeats cycle.
  await page.waitForTimeout(1100)
  await press('s', 'Server Objects')
  await press('s', 'server-b')
  // A space inside a type-ahead name types (explorerTypeAhead) rather than running Peek's Space.
  await page.waitForTimeout(1100)
  await press('Home', 'server-a')
  await page.keyboard.type('server o')
  await expect.poll(async () => (await active())?.label).toBe('Server Objects')
  await expect(page.getByRole('dialog', { name: /^Peek/ })).toHaveCount(0)
  expect((await stubCalls()).some(params => isFolder(params, 'serverSecurity'))).toBe(false)
  await select('server-a', 'Databases')
  await press('*', 'Databases')
  for (const label of ['Databases', 'Security', 'Server Objects']) await expect(await explorerRow(page, 'server-a', label)).toHaveAttribute('aria-expanded', 'true')
  // Security's folders were requested only now, when `*` expanded it.
  expect((await stubCalls()).filter(params => isFolder(params, 'serverSecurity'))).toHaveLength(1)
  // A folder that fails shows why as a row; Enter and its Retry button take the same recovery path.
  await select('server-a', 'Security', 'Audits')
  await press('ArrowRight')
  const auditsError = 'You do not have permission to view Audits. Press Enter to retry.'
  await expect(await explorerRow(page, 'server-a', 'Security', 'Audits', auditsError)).toBeVisible()
  await press('ArrowDown', auditsError)
  // The live region says why; a retry that fails again says it again, as a new node, so screen readers repeat it.
  const auditsSentence = 'Could not load Audits: You do not have permission to view Audits.'
  await expect(liveRegion()).toHaveText(auditsSentence)
  await page.evaluate(() => {
    window.__variaLiveChanges = 0
    new MutationObserver(records => { window.__variaLiveChanges += records.length }).observe(document.querySelector('[data-explorer-tree] + [role="status"]'), { childList: true, subtree: true, characterData: true })
  })
  // A recovery button's menu selects its row and returns keyboard focus to the tree, even with another row selected before.
  await select('server-a', 'Security')
  await (await explorerRow(page, 'server-a', 'Security', 'Audits', auditsError)).getByRole('button', { name: 'Retry', exact: true }).click({ button: 'right' })
  await expect(menu('Object Explorer')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(tree()).toBeFocused()
  expect((await active())?.label).toBe(auditsError)
  await press('ArrowLeft', 'Audits')
  await press('ArrowDown', auditsError)
  await expect(tree()).toBeFocused()
  await press('Enter')
  await expect.poll(() => page.evaluate(() => window.__variaLiveChanges)).toBeGreaterThan(0)
  await expect(liveRegion()).toHaveText(auditsSentence)
  await select('server-a', 'Security', 'Audits', auditsError)
  await setStub({ auditsOk: true })
  await (await explorerRow(page, 'server-a', 'Security', 'Audits', auditsError)).getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(await explorerRow(page, 'server-a', 'Security', 'Audits', 'LoginAudit')).toBeVisible()
  console.log('Object Explorer checks: arrows, Home, End, Page Up and Down, Numpad plus and minus, type-ahead with cycling, *, and Enter on an error row, announced again when it fails again.')
  // A login peeks too, with the tabs its catalogue entry declares: its lists come with the facts, and it has no Dependencies.
  // (Here, while the tree is short: later steps expand thousands of views above Security.)
  await expandExplorerPath(page, 'server-a', 'Security', 'Logins')
  await select('server-a', 'Security', 'Logins', 'sa')
  await page.keyboard.press('Space')
  const loginCard = page.getByRole('dialog', { name: 'Peek: sa', exact: true })
  await expect(loginCard).toBeFocused()
  await expect(loginCard.getByRole('region', { name: 'General', exact: true })).toContainText('SQL Server authentication')
  await expect(loginCard.getByRole('region', { name: 'Capabilities', exact: true })).toContainText('Enforce password policy')
  expect((await stubCalls('explorer.peek')).at(-1).target).toMatchObject({ kind: 'login', name: 'sa' })
  const loginTabs = loginCard.getByRole('tablist', { name: 'Object sections', exact: true })
  await expect(loginTabs.getByRole('tab')).toHaveCount(4)
  const dependencyCalls = (await stubCalls('explorer.peekDependencies')).length
  await loginTabs.getByRole('tab', { name: /^Server roles\b/ }).click()
  await expect(gridCell(localGrid(loginCard, 'Server roles'), 0, 0)).toHaveText('sysadmin')
  await loginTabs.getByRole('tab', { name: /^User mapping\b/ }).click()
  await expect(gridCell(localGrid(loginCard, 'User mapping'), 0, 0)).toHaveText('AppData')
  await expect(loginCard.getByRole('tabpanel')).toContainText('1 database could not be read.')
  expect(await stubCalls('explorer.peekDependencies')).toHaveLength(dependencyCalls)
  await page.keyboard.press('Escape')
  await expect(loginCard).toBeHidden()
  await expect(tree()).toBeFocused()
  console.log('Object Explorer checks: Peek opens on a login with its General and Capabilities overview, its Server roles and User mapping tabs and no Dependencies.')

  // 3. Lazy loading and cancellation: collapsing a folder whose load is running cancels it in the backend.
  await select('server-a', 'Server Objects', 'Linked Servers')
  const linkedCalls = async () => (await stubCalls()).filter(params => isFolder(params, 'linkedServers'))
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await linkedCalls()).length).toBe(1)
  const [held] = await linkedCalls()
  await expect.poll(cancels).toContain(held.requestId)
  await expect(await explorerRow(page, 'server-a', 'Server Objects', 'Linked Servers')).toHaveAttribute('aria-expanded', 'false')
  await press('ArrowRight')
  await expect.poll(async () => (await linkedCalls()).length).toBe(2)
  expect((await linkedCalls())[1].requestId).not.toBe(held.requestId)
  await application.evaluate(() => globalThis.variaStub.release())
  await expect(await explorerRow(page, 'server-a', 'Server Objects', 'Linked Servers', 'REMOTE1')).toBeVisible()
  // Stop during streaming: the folder says how far it got, and its Continue loading button resumes it. Small, slow pages keep the
  // folder's last row in view.
  await setStub({ pageDelayMs: 1000, pageSize: 5 })
  await expandExplorerPath(page, 'server-a', 'Databases', 'AppData', 'Tables')
  await expect(explorerTree(page).getByRole('treeitem', { name: /^Loading… \d+ of 120,005$/ })).toBeVisible()
  const stopMenu = await openExplorerMenu()
  await expect(stopMenu.getByRole('menuitem', { name: 'Stop', exact: true })).toBeEnabled()
  await stopMenu.getByRole('menuitem', { name: 'Stop', exact: true }).click()
  const stopped = explorerTree(page).getByRole('treeitem', { name: /^Stopped after \d+ of 120,005 items\. Press Enter to continue loading\.$/ })
  await expect(stopped).toBeVisible()
  const stoppedMenu = await openExplorerMenu()
  await expect(stoppedMenu.getByRole('menuitem', { name: 'Stop', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  const before = (await stubCalls()).length
  await stopped.getByRole('button', { name: 'Continue loading', exact: true }).click()
  await expect.poll(async () => (await stubCalls()).length).toBeGreaterThan(before)
  await expect(explorerTree(page).locator(part.explorerProgressRow)).toBeVisible()
  // Stop by keyboard through the header's ⋯ menu: focus returns to ⋯, and Tab moves cleanly through the search row to the tree.
  await expect(tree()).toBeFocused()
  await backToSearchBox()
  await page.keyboard.press('Shift+Tab')
  await expect(paneMenuButton(page, 'explorer')).toBeFocused()
  await page.keyboard.press('Enter')
  const keyboardMenu = menu('Object Explorer menu')
  await expect(keyboardMenu).toBeVisible()
  const stopItem = keyboardMenu.getByRole('menuitem', { name: 'Stop', exact: true })
  await expect(stopItem).toBeEnabled()
  for (let step = 0; step < 12 && await stopItem.getAttribute('data-active') === null; step++) await page.keyboard.press('ArrowDown')
  await expect(stopItem).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(stopped).toBeVisible()
  await expect(paneMenuButton(page, 'explorer')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(searchBox()).toBeFocused()
  await searchBoxToTree()
  console.log('Object Explorer checks: folders load only when expanded, collapsing cancels a running load, Stop (from the panel menu by mouse and keyboard) shows how far a folder got, and Enter continues.')

  // 4. F5 in the tree reconciles the selected folder: rows still there keep their row, and what is expanded below them
  // stays expanded and reloads too; the live region says what changed.
  await setStub({ pageDelayMs: 0, pageSize: 2000, tables: 3 })
  await select('server-a', 'Databases', 'AppData', 'Tables')
  await refreshTo('tables', ['server-a', 'Databases', 'AppData', 'Tables'], ['dbo.Orders', 'dbo.table1', 'dbo.table2'])
  await expect(explorerTree(page).locator(part.explorerSyntheticRow)).toHaveCount(0)
  await expandExplorerPath(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
  const ordersRow = await (await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')).getAttribute('id')
  await select('server-a', 'Databases', 'AppData', 'Tables')
  await setStub({ tables: 4 })
  const refreshedFrom = (await stubCalls()).length
  await press('F5', 'Tables')
  const reloaded = async () => (await stubCalls()).slice(refreshedFrom).map(params => params.node.type === 'folder' ? params.node.folder : `${params.node.object.kind} ${params.node.object.name}`)
  await expect.poll(reloaded).toEqual(['tables', 'table Orders'])
  await expect(liveRegion()).toHaveText('Tables: 1 added')
  await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.table3')
  const kept = await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
  expect(await kept.getAttribute('id')).toBe(ordersRow)
  await expect(kept).toHaveAttribute('aria-expanded', 'true')
  await page.waitForTimeout(200)
  expect(await reloaded()).toEqual(['tables', 'table Orders'])
  // Later steps start from what they found before: dbo.Orders collapsed, three tables.
  await kept.locator(part.explorerTwistie).click({ force: true })
  await expect(kept).toHaveAttribute('aria-expanded', 'false')
  await setStub({ tables: 3 })
  await select('server-a', 'Databases', 'AppData', 'Tables')
  await refreshTo('tables', ['server-a', 'Databases', 'AppData', 'Tables'], ['dbo.Orders', 'dbo.table1', 'dbo.table2'])
  await expect(liveRegion()).toHaveText('Tables: 1 removed')
  // F5 in the query editor still executes the query.
  const executed = (await stubCalls('query.execute')).length
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 1')
  await page.keyboard.press('F5')
  await expect.poll(async () => (await stubCalls('query.execute')).length).toBe(executed + 1)
  console.log('Object Explorer checks: F5 reconciles the selected folder, keeping its rows and what is expanded below them, which reloads too, and announces what changed; F5 in the editor executes.')

  // 5. Speed: stream 120,000 tables, scroll, End and Home, type-ahead, `*` over 10,000 views, and refresh 2,000 tables.
  const perf = { limitMs: longTaskLimit, attempts: [] }
  async function speedSegment() {
    // A hidden window draws about once a second, so scrolling would never re-window the tree: show it, without focus.
    // It stays shown: hiding it again would stop the frames later screenshots wait for.
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
    await startLongTasks()
    let rows = 0, jumps = []
    await setStub({ tables: 120_000 })
    await tree().focus()
    await press('Home', 'server-a')
    await phase('stream 120,000 tables')
    await reload('server-a', 'Databases', 'AppData', 'Tables')
    // The folder stops at 100,000 children and says how to narrow it.
    const capped = explorerTree(page).getByRole('treeitem', { name: 'Showing the first 100,000 of 120,005 items in Tables. Use Filter Settings to narrow the list.', exact: true })
    await idle(60000)
    await expect.poll(async () => (await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')).getAttribute('aria-expanded')).toBe('true')
    await phase('scroll')
    // Each jump waits for the rows in view, so the re-windowing happens while long tasks are observed.
    jumps = await page.evaluate(async () => {
      const element = document.querySelector('[data-explorer-tree]'), counts = []
      const inView = () => { const box = element.getBoundingClientRect(); return [...element.querySelectorAll('[role="treeitem"]')].filter(row => { const rect = row.getBoundingClientRect(); return rect.bottom > box.top && rect.top < box.bottom }).length }
      for (let jump = 1; jump <= 20; jump++) {
        element.scrollTop = element.scrollHeight * ((jump * 7919) % 20) / 20
        const deadline = performance.now() + 3000
        do await new Promise(resolve => requestAnimationFrame(() => resolve()))
        while (inView() < 5 && performance.now() < deadline)
        counts.push(inView())
      }
      return counts
    })
    rows = Math.max(rows, await renderedRows())
    // The capped row's Filter button opens Filter Settings for its folder, as Enter does.
    await phase('capped row')
    await page.evaluate(() => {
      const element = document.querySelector('[data-explorer-tree]')
      element.scrollTop = (6 + 100_000) * 22 - element.clientHeight / 2
    })
    // It is not aria-disabled: Enter acts on it. Escape returns to it, still in view.
    expect(await capped.getAttribute('aria-disabled')).toBeNull()
    await capped.getByRole('button', { name: 'Filter…', exact: true }).click()
    const cappedDialog = page.getByRole('dialog', { name: 'Filter Settings - Tables', exact: true })
    await expect(cappedDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(cappedDialog).toHaveCount(0)
    await expect(tree()).toBeFocused()
    await expect.poll(async () => (await active())?.label).toBe('Showing the first 100,000 of 120,005 items in Tables. Use Filter Settings to narrow the list.')
    expect(await activeInView()).toBe(true)
    await phase('End and Home')
    await press('End')
    await expect.poll(async () => (await active())?.label).toBe('Integration Services Catalogs')
    expect((await active()).level).toBe(2)
    await expect.poll(rowsInView).toBeGreaterThan(5)
    rows = Math.max(rows, await renderedRows())
    await press('Home', 'server-a')
    await expect.poll(rowsInView).toBeGreaterThan(5)
    await phase('type-ahead')
    await page.keyboard.type('table119')
    await expect.poll(async () => (await active())?.label).toBe('dbo.table119')
    rows = Math.max(rows, await renderedRows())
    // Left moves to Tables and collapses it (its 100,000 rows stay loaded), so Views comes into view.
    await phase('collapse Tables')
    await press('ArrowLeft', 'Tables')
    await press('ArrowLeft', 'Tables')
    // `*` on one of 10,000 views expands 50 of them (a request each) and skips the rest.
    const viewsFrom = (await stubCalls()).length
    await phase('load 10,000 views')
    await reload('server-a', 'Databases', 'AppData', 'Views')
    await expect.poll(async () => (await stubCalls()).slice(viewsFrom).filter(params => isFolder(params, 'views')).length, { timeout: 30000 }).toBe(5)
    await idle()
    await select('server-a', 'Databases', 'AppData', 'Views', 'dbo.view0')
    const starFrom = (await stubCalls()).length
    await phase('* over 10,000 views')
    await press('*', 'dbo.view0')
    // Views' two static subfolders are siblings too: 48 views and both folders.
    await expect.poll(async () => (await stubCalls()).slice(starFrom).length).toBe(50)
    await idle()
    await page.waitForTimeout(200)
    expect((await stubCalls()).slice(starFrom).filter(params => params.node.type === 'object' && params.node.object.kind === 'view')).toHaveLength(48)
    rows = Math.max(rows, await renderedRows())
    // Refreshing a folder of 100,000 rows to 2,000: the old rows are deleted in slices.
    await setStub({ tables: 1995 })
    await select('server-a', 'Databases', 'AppData', 'Tables')
    await phase('expand 100,000 tables')
    await press('ArrowRight')
    const refreshFrom = (await stubCalls()).length
    await phase('refresh to 2,000 tables')
    await press('F5')
    await expect.poll(async () => (await stubCalls()).slice(refreshFrom).filter(params => isFolder(params, 'tables')).length).toBe(1)
    await idle()
    await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.table5')).toBeVisible()
    rows = Math.max(rows, await renderedRows())
    const tasks = await longTasks()
    return { maxLongTaskMs: Math.max(0, ...tasks.map(task => task.ms)), longTasks: tasks, maxRenderedRows: rows, rowsInViewPerJump: jumps }
  }
  perf.attempts.push(await speedSegment())
  // A shared runner can stall one task (garbage collection, another process); the segment runs again once.
  if (perf.attempts[0].maxLongTaskMs >= longTaskLimit) perf.attempts.push(await speedSegment())
  await writeFile(resolve('artifacts', 'explorer-perf.json'), JSON.stringify(perf, null, 2) + '\n')
  const last = perf.attempts.at(-1)
  expect(last.maxLongTaskMs, `renderer long tasks: ${perf.attempts.map(attempt => attempt.longTasks.map(task => `${task.ms} ms (${task.phase})`).join(', ') || 'none').join(' / ')}`).toBeLessThan(longTaskLimit)
  for (const attempt of perf.attempts) expect(attempt.maxRenderedRows).toBeLessThanOrEqual(80)
  // Every scroll jump drew rows where it landed, so the long-task limit covered real re-windowing.
  for (const attempt of perf.attempts) expect(Math.min(...attempt.rowsInViewPerJump), JSON.stringify(attempt.rowsInViewPerJump)).toBeGreaterThanOrEqual(5)
  console.log(`Object Explorer checks: 120,000 tables capped at 100,000, 20 scroll jumps, End, Home, type-ahead, * over 10,000 views (50 requests), and a 2,000-table refresh with the longest task ${last.maxLongTaskMs} ms and at most ${Math.max(...perf.attempts.map(attempt => attempt.maxRenderedRows))} rows in the DOM.`)

  // 6. Filter Settings from the toolbar narrows a folder; Remove Filter from its menu restores it.
  await setStub({ tables: 3 })
  await select('server-a', 'Databases', 'AppData', 'Tables')
  // Space does nothing, as in the Windows tree, rather than scrolling Tables' 2,000 rows a page past the selection.
  const scrollTop = () => page.evaluate(() => document.querySelector('[data-explorer-tree]').scrollTop)
  const top = await scrollTop()
  await page.keyboard.press('Space')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await scrollTop()).toBe(top)
  expect(await active()).toMatchObject({ label: 'Tables', selected: 'true' })
  expect(await activeInView()).toBe(true)
  await refreshTo('tables', ['server-a', 'Databases', 'AppData', 'Tables'], ['dbo.Orders', 'dbo.table1', 'dbo.table2'])
  await expect(filterButton('Filter Settings')).toBeEnabled()
  await filterButton('Filter Settings').click()
  const filterDialog = page.getByRole('dialog', { name: 'Filter Settings - Tables', exact: true })
  await expect(filterDialog).toBeVisible()
  await expect(filterDialog.getByLabel('Name value', { exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(filterDialog).toHaveCount(0)
  await expect(tree()).toBeFocused()
  const filterFrom = (await stubCalls()).length
  await filterButton('Filter Settings').click()
  await expect(filterDialog.getByLabel('Name operator', { exact: true })).toHaveValue('contains')
  await filterDialog.getByLabel('Creation Date operator', { exact: true }).selectOption('between')
  await filterDialog.getByLabel('Creation Date', { exact: true }).fill('2026-02-01')
  const filterBox = await filterDialog.boundingBox()
  await filterDialog.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(filterDialog.getByText('Enter the second date.')).toBeVisible()
  // Said once, at the missing date alone, which takes the focus; the dialog and its buttons stay where they were.
  await expect(filterDialog.getByLabel('Creation Date, second date', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await expect(filterDialog.getByLabel('Creation Date, second date', { exact: true })).toBeFocused()
  await expect(filterDialog.locator('[aria-invalid="true"]')).toHaveCount(1)
  await expect(filterDialog.getByRole('alert')).toHaveCount(0)
  expect(await filterDialog.boundingBox()).toEqual(filterBox)
  await page.screenshot({ path: resolve('artifacts', 'explorer-filter.png') })
  await filterDialog.getByLabel('Creation Date', { exact: true }).fill('')
  await filterDialog.getByLabel('Name value', { exact: true }).fill('Ord')
  await page.keyboard.press('Enter')
  await expect(filterDialog).toHaveCount(0)
  await expect(tree()).toBeFocused()
  await expect.poll(async () => (await active())?.label).toBe('Tables')
  expect(await activeInView()).toBe(true)
  await expect.poll(async () => (await stubCalls()).slice(filterFrom).map(params => params.filter)).toEqual([{ name: { op: 'contains', value: 'Ord' } }])
  const tablesRow = await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')
  await expect(tablesRow).toHaveAttribute('aria-label', 'Tables (filtered)')
  await expect(tablesRow.locator(part.explorerFiltered)).toHaveText('(filtered)')
  await expect(filterButton('Filter Settings').locator('.codicon-filter-filled')).toHaveCount(1)
  // The filtered first page replaces the old rows, dbo.Orders's included.
  await expect.poll(async () => (await childLabels('server-a', 'Databases', 'AppData', 'Tables')).filter(label => label.startsWith('dbo.'))).toEqual(['dbo.Orders'])
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')).toBeVisible()
  // At every row width and depth, widening never shortens a folder's name or takes back "(filtered)" or the count, each of
  // which shows whole beside the whole name, or not at all; a filtered folder without the word has its icon's filter badge.
  const sweepFolder = folderRow => folderRow.evaluate((row, part) => {
    const problems = [], copy = row.cloneNode(true), query = selector => copy.querySelector(selector)
    copy.removeAttribute('id')
    copy.style.right = 'auto'
    row.parentElement.append(copy)
    const label = query(part.explorerLabel), count = query(part.explorerCount), word = query(part.explorerFiltered), badge = word?.querySelector(part.explorerBadge)
    const seen = { word: false, noWord: false, count: false, noCount: false }
    for (const [level, name, digits] of [[4, 'Tables', '1'], [5, 'Stored Procedures', '1,234'], [6, 'Scalar-valued Functions', '48'], [7, 'Scalar-valued Functions', '312'], [8, 'Scalar-valued Functions', '2']]) {
      const indent = `${(level - 1) * 16}px`
      copy.style.setProperty('--oe-indent', indent)
      copy.firstElementChild.style.width = indent
      label.textContent = name
      count.textContent = digits
      let before = { name: 0, word: false, count: false }
      for (let width = 190; width <= 460; width++) {
        copy.style.width = `${width}px`
        const own = copy.getBoundingClientRect(), icon = query(part.explorerIcon).getBoundingClientRect()
        const inside = element => { const box = element.getBoundingClientRect(); return box.top >= own.top - 0.5 && box.bottom <= own.bottom + 0.5 && box.right <= own.right + 0.5 }
        const outside = element => { const box = element.getBoundingClientRect(); return box.top >= own.bottom - 0.5 || box.bottom <= own.top + 0.5 }
        const now = { name: label.getBoundingClientRect().width, word: !!word && inside(word), count: inside(count) }
        const whole = label.scrollWidth <= label.clientWidth, report = problem => problems.push(`level ${level}, ${width} px: ${problem}`)
        if (now.name < before.name - 0.5) report('the name shrank')
        if (now.name < 20 || !inside(label)) report(`the name has ${now.name} px`)
        if (before.word && !now.word || before.count && !now.count) report('a part went away again')
        if ((now.word || now.count) && !whole) report('a part shows beside a cut name')
        if (!now.count && !outside(count) || word && !now.word && !outside(word)) report('a part is cut')
        if (word && now.count && !now.word) report('the count shows without (filtered)')
        if (badge && (now.word ? !outside(badge) : !inside(badge) || Math.abs(badge.getBoundingClientRect().right - icon.right - 3) > 0.5)) report('the filter badge is wrong')
        if (word) seen[now.word ? 'word' : 'noWord'] = true
        seen[now.count ? 'count' : 'noCount'] = true
        before = now
      }
    }
    copy.remove()
    return { problems, seen }
  }, part)
  expect(await sweepFolder(tablesRow)).toEqual({ problems: [], seen: { word: true, noWord: true, count: true, noCount: true } })
  await tablesRow.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'Remove Filter', exact: true }).click()
  await expect(tablesRow).toHaveAttribute('aria-label', 'Tables')
  await expect(itemCount(tablesRow)).toBeVisible()
  expect(await sweepFolder(tablesRow)).toEqual({ problems: [], seen: { word: false, noWord: false, count: true, noCount: true } })
  await expect.poll(async () => (await stubCalls()).at(-1)).toMatchObject({ node: { type: 'folder', folder: 'tables' } })
  expect((await stubCalls()).at(-1)).not.toHaveProperty('filter')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.table2')).toBeVisible()
  console.log('Object Explorer checks: Space keeps the selection in view; Filter Settings from the toolbar (Escape cancels, a missing date is explained, Enter applies and keeps the folder in view), the (filtered) marker, and Remove Filter from the menu.')

  // 7. Dragging a table into the query inserts its quoted name as one undo step; Dockview shows no drop overlay.
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Delete')
  await expect.poll(editorText).toBe('')
  await page.evaluate(() => {
    window.__variaDockOverlay = false
    const observer = new MutationObserver(() => { if (document.querySelector('.dv-drop-target, .dv-drop-target-dropzone')) window.__variaDockOverlay = true })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true })
    window.__variaDockObserver = observer
  })
  const orders = await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
  await expect(orders).toHaveAttribute('draggable', 'true')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')).not.toHaveAttribute('draggable', 'true')
  await orders.dragTo(page.locator('.monaco-editor .view-lines'), { targetPosition: { x: 20, y: 8 } }).catch(() => {})
  let dragged = 'dragTo'
  const dropped = await expect.poll(editorText, { timeout: 3000 }).toContain('[dbo].[Orders]').then(() => true, () => false)
  if (!dropped) {
    // Where the platform's drag does not reach the page, the same events with a real DataTransfer.
    dragged = 'synthetic DragEvent'
    await page.evaluate(id => {
      const row = document.getElementById(id), target = document.querySelector('.monaco-editor .view-lines')
      const box = target.getBoundingClientRect(), at = { clientX: box.left + 20, clientY: box.top + 8, bubbles: true, cancelable: true }
      const dataTransfer = new DataTransfer()
      row.dispatchEvent(new DragEvent('dragstart', { ...at, dataTransfer }))
      for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { ...at, dataTransfer }))
      row.dispatchEvent(new DragEvent('dragend', { ...at, dataTransfer }))
    }, await orders.getAttribute('id'))
  }
  await expect.poll(editorText).toBe('[dbo].[Orders]')
  await expect(textbox()).toBeFocused()
  expect(await page.evaluate(() => { window.__variaDockObserver.disconnect(); return window.__variaDockOverlay })).toBe(false)
  await page.keyboard.press('Control+Z')
  await expect.poll(editorText).toBe('')
  console.log(`Object Explorer checks: dragging dbo.Orders into the editor (${dragged}) inserts [dbo].[Orders] as one undo step, with no docking overlay.`)

  // 8. Ctrl+C in the tree copies the selected node's name.
  await expandExplorerPath(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns')
  const id = await select('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns', 'Id')
  await expect(id).toHaveAttribute('aria-label', 'Id (PK, int, not null)')
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe('[Id]')
  // A fully loaded Columns folder copies (and drags) its column list.
  const columnsFolder = await select('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns')
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe('[Id], [CustomerName]')
  // So does Copy Name in its menu.
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await columnsFolder.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
  await expect.poll(clipboard).toBe('[Id], [CustomerName]')
  console.log('Object Explorer checks: Ctrl+C copies a column\'s quoted name, and Ctrl+C and Copy Name a loaded Columns folder\'s list.')

  // 8b. Peek: Space opens the card on the selected table and focuses it; Esc closes it and returns to the tree. The menu's
  // Peek opens it too, and Ctrl (Cmd on macOS) resting on a row opens it without taking focus.
  const peekCard = page.getByRole('dialog', { name: 'Peek: dbo.Orders', exact: true })
  const peekRow = await select('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
  const tabKey = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press('Space')
  await expect(peekCard).toBeVisible()
  await expect(peekCard).toBeFocused()
  // Overview opens first with General facts, and the right Vitals rail shows compact storage vitals.
  await expect(peekCard.getByRole('region', { name: 'General', exact: true })).toContainText('Non temporal table')
  await expect(peekCard.getByRole('complementary', { name: 'Vitals', exact: true })).toContainText('12,345')
  await expectPeekColumnsShortcut(peekCard, 2, 'Columns 2')
  // Ctrl+3 (Cmd+3 on macOS) jumps directly to Storage & Layout; Ctrl+2 jumps to Definition.
  const peekVitals = peekCard.getByRole('complementary', { name: 'Vitals', exact: true })
  const railWidth = (await peekVitals.boundingBox()).width
  await page.keyboard.press(`${tabKey}+3`)
  await expect(peekCard.getByRole('region', { name: 'Storage', exact: true })).toContainText('12,345')
  await expect(peekCard.getByRole('region', { name: 'Storage', exact: true })).toContainText('2.00 MB')
  await expect(peekVitals).toContainText('Last modified')
  await expect(peekVitals).not.toContainText(/12,345|Space allocation|Filegroup|Data compression/)
  expect((await peekVitals.boundingBox()).width).toBe(railWidth)
  await page.keyboard.press(`${tabKey}+1`)
  await expect(peekVitals).toContainText('12,345')
  await peekCard.getByRole('button', { name: 'Hide Vitals panel', exact: true }).click()
  await inspectorTab(peekCard, 'Storage & Layout').click()
  await expect(peekVitals).toBeHidden()
  await inspectorTab(peekCard, 'Overview').click()
  await expect(peekVitals).toBeHidden()
  await peekCard.getByRole('button', { name: 'Show Vitals panel', exact: true }).click()
  await expect(peekVitals).toContainText('12,345')
  expect((await peekVitals.boundingBox()).width).toBe(railWidth)
  await page.keyboard.press(`${tabKey}+2`)
  // The definition is in the query editor (Monaco, read-only): typing changes nothing.
  await expect(peekCard.getByRole('tabpanel')).toContainText('CREATE TABLE [dbo].[Orders]')
  await expect.poll(async () => normalized(await editorTextIn(peekCard))).toBe(normalized(ordersScript))
  const peeked = (await stubCalls('explorer.peek')).at(-1)
  expect(peeked.target).toMatchObject({ kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' })
  expect((await stubCalls('scripting.script')).at(-1)).toMatchObject({ verb: 'create', targets: [{ kind: 'table', name: 'Orders' }] })
  // Tab stays trapped inside the card, so Esc keeps reaching it, including from Monaco's read-only definition editor.
  await peekDefinitionText(peekCard).focus()
  await expect(peekDefinitionText(peekCard)).toBeFocused()
  await page.keyboard.type('x')
  expect(normalized(await editorTextIn(peekCard))).toBe(normalized(ordersScript))
  // Find is Monaco's own in Peek: Ctrl+F (Cmd+F) opens it on the definition; Esc closes it and leaves the card open.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+F' : 'Control+F')
  await expect(peekCard.locator('.find-widget.visible')).toBeVisible()
  // Tab past Find's last control (Close: a read-only editor shows no Replace) goes on through the card, never out of it.
  await peekCard.locator('.find-widget').getByRole('button', { name: /^Close/ }).focus()
  await page.keyboard.press('Tab')
  await expect.poll(() => peekCard.evaluate(card => card.contains(document.activeElement) && !document.activeElement.closest('.find-widget'))).toBe(true)
  await peekCard.locator('.find-widget .find-part textarea').focus()
  await page.keyboard.press('Escape')
  await expect(peekCard.locator('.find-widget.visible')).toHaveCount(0)
  await expect(peekCard).toBeVisible()
  await peekDefinitionText(peekCard).focus()
  // F5 in Peek's editor refreshes the Peek; it never executes the query tab behind the card.
  const peekReads = (await stubCalls('explorer.peek')).length, executes = (await stubCalls('query.execute')).length
  await page.keyboard.press('F5')
  await expect.poll(async () => (await stubCalls('explorer.peek')).length).toBe(peekReads + 1)
  expect(await stubCalls('query.execute')).toHaveLength(executes)
  await expect.poll(async () => normalized(await editorTextIn(peekCard))).toBe(normalized(ordersScript))
  await peekDefinitionText(peekCard).focus()
  // A read-only editor lets Tab move focus within the card without leaving it.
  await page.keyboard.press('Tab')
  await expect.poll(() => peekCard.evaluate(card => card.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(peekCard).toBeHidden()
  await expect(tree()).toBeFocused()
  await peekRow.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'Peek', exact: true }).click()
  await expect(peekCard).toBeFocused()
  // Properties: Copy in their menu writes every fact as Name<TAB>Value lines, or only those whose text is selected.
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  const peekProperties = peekCard.getByRole('region', { name: 'Properties', exact: true })
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await peekProperties.focus()
  await page.keyboard.press('Shift+F10')
  await menu('Peek properties').getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toMatch(new RegExp(`^Schema\tdbo${eol}Created\t2024-01-02 03:04${eol}`))
  expect((await clipboard()).split(eol)).toContain('Lock escalation\tTable')
  await peekProperties.getByText('Lock escalation', { exact: true }).evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range) })
  await peekProperties.focus()
  await page.keyboard.press('Shift+F10')
  await menu('Peek properties').getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toBe('Lock escalation\tTable')
  // A selection dragged with the mouse, then the menu from the keyboard (which KeybindingService takes before the pane sees it).
  await page.evaluate(() => getSelection().removeAllRanges())
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  const temporal = await peekProperties.getByText('Temporal', { exact: true }).boundingBox()
  await page.mouse.move(temporal.x + 1, temporal.y + temporal.height / 2)
  await page.mouse.down()
  await page.mouse.move(temporal.x + temporal.width - 1, temporal.y + temporal.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => getSelection().toString())).not.toBe('')
  await page.keyboard.press('Shift+F10')
  await menu('Peek properties').getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toBe('Temporal\tNon temporal table')
  // A right-click with nothing selected copies every fact, though macOS selects the word under the pointer as it opens the menu.
  await page.evaluate(() => getSelection().removeAllRanges())
  await peekProperties.getByText('Lock escalation', { exact: true }).click({ button: 'right' })
  await menu('Peek properties').getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toMatch(new RegExp(`^Schema\tdbo${eol}Created\t2024-01-02 03:04${eol}`))
  await expect(peekCard).toBeVisible()
  // The tabs: Columns is a grid of the list that came with the facts (no request of its own), each row with its declaration;
  // Dependencies both ways (a dependency in this database peeks in the same card, and Back returns), and Preview Rows runs only
  // once chosen, in the results grid. Arrow keys only move focus: passing Preview Rows on the way to Dependencies reads nothing.
  const peekTabs = peekCard.getByRole('tablist', { name: 'Object sections', exact: true })
  const childrenCalls = (await stubCalls('explorer.children')).length
  await peekTabs.getByRole('tab', { name: /^Columns\b/ }).click()
  const peekColumns = localGrid(peekCard, 'Columns')
  await expect(peekColumns).toHaveAttribute('aria-label', /^Columns, 2 rows, 8 columns/)
  await expect(gridCell(peekColumns, 1, 0)).toHaveText('CustomerName')
  expect(await stubCalls('explorer.children')).toHaveLength(childrenCalls)
  // Select all and Copy with Headers write the list as a results grid copies it, the Definition column ready to paste.
  await gridCell(peekColumns, 0, 0).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe([['Name', 'Type', 'Nullable', 'Key', 'Identity', 'Computed', 'Default', 'Definition'],
    ['Id', 'int', 'False', 'PK', '1, 1', '', '', '[Id] int IDENTITY(1,1) NOT NULL'],
    ['CustomerName', 'nvarchar(50)', 'True', '', '', '', "(N'')", "[CustomerName] nvarchar(50) NULL DEFAULT (N'')"]].map(row => row.join('\t')).join(eol))
  // A card's list has no Save Results As (a Peek tab's does).
  await gridCell(peekColumns, 0, 0).click({ button: 'right' })
  expect(await menuItemNames(menu('Query output'), { disabled: true })).toContain('Save Results As…')
  await page.keyboard.press('Escape')
  await expect(peekCard).toBeVisible()
  await peekTabs.getByRole('tab', { name: /^Columns\b/ }).focus()
  expect(await stubCalls('explorer.peekDependencies')).toHaveLength(0)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(peekTabs.getByRole('tab', { name: 'Preview Rows', exact: true })).toBeFocused()
  await expect(peekTabs.getByRole('tab', { name: /^Columns\b/ })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(peekTabs.getByRole('tab', { name: /^Dependencies\b/ })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(peekTabs.getByRole('tab', { name: /^Dependencies\b/ })).toHaveAttribute('aria-selected', 'true')
  await expect(peekCard.getByRole('region', { name: 'Uses', exact: true })).toContainText('Crm.dbo.Customers')
  await expect(peekCard.getByRole('region', { name: 'Used by', exact: true })).toContainText('Foreign key')
  const topRowRuns = async () => (await stubCalls('query.execute')).filter(call => call.maxRows === 10)
  expect(await topRowRuns()).toHaveLength(0)
  await peekCard.getByRole('button', { name: 'Peek dbo.vOrders', exact: true }).click()
  const followed = page.getByRole('dialog', { name: 'Peek: dbo.vOrders', exact: true })
  await followed.getByRole('tablist', { name: 'Object sections', exact: true }).getByRole('tab', { name: 'Definition', exact: true }).click()
  await expect(followed.getByRole('tabpanel')).toContainText('CREATE VIEW dbo.vOrders')
  await followed.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(peekTabs.getByRole('tab', { name: /^Dependencies\b/ })).toHaveAttribute('aria-selected', 'true')
  await peekTabs.getByRole('tab', { name: 'Preview Rows', exact: true }).click()
  // A failed run offers Retry, which keeps focus in the card (on the tab), so Esc still closes it.
  await expect(peekCard.getByRole('alert')).toContainText('Query timeout expired.')
  await peekCard.getByRole('button', { name: 'Retry', exact: true }).click()
  // Select Top N Rows' script with N = 10, in a session of the card's own that closes once the run ends, in the results grid.
  const cardRows = anyResultGrid(peekCard)
  await expect(gridCell(cardRows, 0, 1)).toHaveText('Customer 0000000000 GmbH')
  await expect(gridCell(cardRows, 9, 0)).toHaveText('9')
  await expect(peekTabs.getByRole('tab', { name: 'Preview Rows', exact: true })).toBeFocused()
  const runs = await topRowRuns()
  expect(runs).toHaveLength(2)
  expect(runs[1]).toMatchObject({ database: 'AppData', maxResultSets: 1, sql: expect.stringMatching(/\nSELECT TOP \(10\) \[Id\][\s\S]*\[CustomerName\][\s\S]*FROM \[AppData\]\.\[dbo\]\.\[Orders\]/) })
  expect(runs[1].sessionId).not.toBe(runs[0].sessionId)
  expect((await stubCalls('query.session.close')).map(call => call.sessionId)).toEqual(expect.arrayContaining(runs.map(run => run.sessionId)))
  // Open as Tab on a SQL Server table promotes Peek directly into the unified Table Properties document on the matching tab.
  await peekCard.getByRole('button', { name: 'Open as Tab', exact: true }).click()
  await expect(peekCard).toBeHidden()
  const peekDocument = documentFrame(page, 'dbo.Orders')
  await expect(documentTab(page, 'Table Properties - dbo.Orders')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(anyResultGrid(peekDocument), 0, 1)).toHaveText('Customer 0000000000 GmbH')
  expect(await topRowRuns()).toHaveLength(3)
  const peekActions = peekDocument.getByRole('group', { name: 'dbo.Orders actions', exact: true })
  await expect(peekActions.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  // Table Properties' Columns tab fills the tab and saves: Save Results As is in its menu.
  await inspectorTab(peekDocument, 'Columns').click()
  await gridCell(localGrid(peekDocument, 'Columns'), 0, 0).click({ button: 'right' })
  expect(await menuItemNames(menu('Query output'), { disabled: true })).not.toContain('Save Results As…')
  expect(await menuItemNames(menu('Query output'))).toContain('Save Results As…')
  await page.keyboard.press('Escape')
  await inspectorTab(peekDocument, 'Preview Rows').click()
  await peekActions.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect.poll(async () => (await topRowRuns()).length).toBe(4)
  await expect(gridCell(anyResultGrid(peekDocument), 0, 1)).toHaveText('Customer 0000000000 GmbH')
  await closeDocumentButton(page, 'Table Properties - dbo.Orders').click()
  await expect(peekDocument).toHaveCount(0)
  expect((await stubCalls('query.session.close')).map(call => call.sessionId)).toEqual(expect.arrayContaining((await topRowRuns()).map(run => run.sessionId)))
  // Ctrl+Enter (Cmd+Enter on macOS) promotes the open card into Table Properties on its Definition tab.
  await selectRow(peekRow)
  await page.keyboard.press('Space')
  await expect(peekCard).toBeFocused()
  await page.keyboard.press(`${tabKey}+2`)
  await expect.poll(async () => normalized(await editorTextIn(peekCard))).toBe(normalized(ordersScript))
  await page.keyboard.press(`${tabKey}+Enter`)
  await expect(peekCard).toBeHidden()
  const definitionTab = documentFrame(page, 'dbo.Orders')
  await expect(documentTab(page, 'Table Properties - dbo.Orders')).toHaveAttribute('aria-selected', 'true')
  await expect(peekDefinitionText(definitionTab)).toHaveCount(1)
  await expect.poll(async () => normalized(await editorTextIn(definitionTab))).toBe(normalized(ordersScript))
  // Open in New Query opens the whole definition in a real query tab.
  const queriesBefore = await documentTabs(page).getByRole('tab').count()
  await definitionTab.getByRole('button', { name: 'Open in New Query', exact: true }).click()
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(queriesBefore + 1)
  await expect.poll(async () => normalized(await queryEditorText(page))).toContain(normalized(ordersScript))
  const scripted = await activeDocumentName(page)
  expect(scripted).not.toBe('Table Properties - dbo.Orders')
  await closeDocumentButton(page, scripted).click()
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(queriesBefore)
  await closeDocumentButton(page, 'Table Properties - dbo.Orders').click()
  // Ctrl+click (Cmd+click) on a table row opens Table Properties straight away.
  await peekRow.locator(part.explorerRowText).first().click({ modifiers: [tabKey] })
  await expect(documentTab(page, 'Table Properties - dbo.Orders')).toHaveAttribute('aria-selected', 'true')
  await expect(peekCard).toBeHidden()
  await closeDocumentButton(page, 'Table Properties - dbo.Orders').click()
  await expect(documentFrame(page, 'dbo.Orders')).toHaveCount(0)
  await peekRow.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'Peek', exact: true }).click()
  await expect(peekCard).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(peekCard).toBeHidden()
  const peekKey = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.down(peekKey)
  await peekRow.locator(part.explorerRowText).first().hover()
  await peekRow.locator(part.explorerRowText).first().hover({ position: { x: 4, y: 4 } })
  await expect(peekCard).toBeVisible()
  await page.keyboard.up(peekKey)
  await expect(tree()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(peekCard).toBeHidden()
  // Ctrl pressed with the pointer already resting on the row peeks at once, with no move, and shows the peek cursor until
  // it goes up; the open card stays, so the pointer can move into it.
  await peekRow.locator(part.explorerRowText).first().hover({ position: { x: 8, y: 4 } })
  await expect(peekRow).toHaveCSS('cursor', 'default')
  await page.keyboard.down(peekKey)
  await expect(peekCard).toBeVisible()
  await expect(peekRow).toHaveCSS('cursor', 'zoom-in')
  await page.keyboard.up(peekKey)
  await expect(peekRow).toHaveCSS('cursor', 'default')
  await expect(peekCard).toBeVisible()
  // A hovered card never takes focus, so a row hovered while typing in a query leaves focus in the editor: Esc there closes
  // the card too.
  const queryText = page.getByRole('textbox', { name: 'Editor content', exact: true })
  await queryText.focus()
  await expect(peekCard).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(peekCard).toBeHidden()
  await expect(queryText).toBeFocused()
  // 8c. View Dependencies: the menu opens Object Dependencies on the table. Its tree reads the root's level at once and a node's
  // only when it expands, marks the table met again below its view as a cycle, and the other choice starts again from the root.
  await peekRow.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'View Dependencies', exact: true }).click()
  const dependencies = dependenciesDialog(page, 'dbo.Orders')
  await expect(dependencies).toBeVisible()
  await expect(dependenciesTree(dependencies)).toBeFocused()
  await expect(dependencies.getByRole('radio', { name: 'Objects that depend on dbo.Orders', exact: true })).toBeChecked()
  await expect(dependencyNode(dependencies, 'dbo.vOrders')).toBeVisible()
  await expect(dependencyNode(dependencies, 'dbo.OrderLines')).toBeVisible()
  expect(await stubCalls('explorer.dependencies')).toEqual([expect.objectContaining({ direction: 'usedBy', target: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } })])
  await page.keyboard.press('End')
  await expect(dependencyNode(dependencies, 'dbo.vOrders')).toHaveAttribute('aria-selected', 'true')
  const selectedObject = dependencies.getByRole('region', { name: 'Selected object', exact: true })
  await expect(selectedObject).toContainText('View')
  await expect(selectedObject).toContainText('Schema-bound')
  await page.keyboard.press('ArrowRight')
  await expect(dependencyNode(dependencies, 'dbo.vOrders')).toHaveAttribute('aria-expanded', 'true')
  await expect(dependencyNode(dependencies, 'dbo.Orders, Cycle: already above on this branch')).toBeVisible()
  expect((await stubCalls('explorer.dependencies')).map(call => call.target.name)).toEqual(['Orders', 'vOrders'])
  await dependencies.getByRole('radio', { name: 'Objects on which dbo.Orders depends', exact: true }).check()
  const remoteDep = dependencyNode(dependencies, 'Crm.dbo.Customers, In another database: not followed')
  await expect(remoteDep).toBeVisible()
  // UI-230: selecting a leaf dependency keeps the dialog height and selected-object fact count unchanged.
  const depHeightBefore = Math.round((await dependencies.boundingBox()).height)
  await remoteDep.click()
  expect(Math.round((await dependencies.boundingBox()).height)).toBe(depHeightBefore)
  expect((await stubCalls('explorer.dependencies')).at(-1)).toMatchObject({ direction: 'uses' })
  await page.keyboard.press('Escape')
  await expect(dependencies).toBeHidden()
  await expect(tree()).toBeFocused()
  // Enter on a node selects it in Object Explorer and closes the dialog: here the table itself.
  await peekRow.click({ button: 'right' })
  await menu('Object Explorer').getByRole('menuitem', { name: 'View Dependencies', exact: true }).click()
  await expect(dependenciesTree(dependencies)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dependencies).toBeHidden()
  await expect(tree()).toBeFocused()
  expect((await active())?.label).toBe('dbo.Orders')
  console.log('Object Explorer checks: View Dependencies opens Object Dependencies from the menu, reads a level as a node expands, marks a cycle and another database, switches its choice, and Enter selects the node in Object Explorer.')
  console.log('Object Explorer checks: Peek opens on dbo.Orders by Space, the menu, Ctrl+hover and Ctrl pressed over a resting pointer (with the peek cursor while Ctrl is held), shows its properties and CREATE script, its Columns, Dependencies (followed and back) and Preview Rows tabs (Preview Rows in the results grid, its session closed), opens as a tab by its button, Ctrl+Enter and Ctrl+click (Refresh runs it again, closing releases it), and Esc returns to the tree.')

  // 9. An offline database is listed, dimmed, with no chevron.
  await select('server-a', 'Databases', 'AppData')
  await press('ArrowLeft', 'AppData')
  const legacy = await explorerRow(page, 'server-a', 'Databases', 'Legacy')
  expect(await legacy.getAttribute('aria-expanded')).toBeNull()
  await expect(legacy).toHaveAttribute('aria-label', 'Legacy (Offline), unavailable')
  await expect(legacy.locator(part.explorerBadge)).toHaveAttribute('data-badge', 'unavailable')
  // Forced colors keep it dimmed (GrayText), unlike AppData.
  const labelColor = path => explorerRow(page, ...path).then(row => explorerLabel(row).evaluate(label => getComputedStyle(label).color))
  await page.emulateMedia({ forcedColors: 'active' })
  const dimmedColor = await labelColor(['server-a', 'Databases', 'Legacy']), plainColor = await labelColor(['server-a', 'Databases', 'AppData'])
  await page.emulateMedia({ forcedColors: null })
  expect(dimmedColor).not.toBe(plainColor)
  // Screen readers hear the name once: the description is the tooltip without it.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Accessibility.enable')
  const items = (await cdp.send('Accessibility.getFullAXTree')).nodes.filter(node => node.role?.value === 'treeitem').map(node => ({ name: node.name?.value ?? '', description: node.description?.value ?? '' }))
  await cdp.detach()
  expect(items.find(item => item.name === 'Legacy (Offline), unavailable')?.description).toMatch(/^Database\s+The database is not available\./)
  expect(items.filter(item => item.description && item.description.startsWith(item.name.replace(/,.*$/, '')))).toEqual([])
  console.log('Object Explorer checks: an offline database is dimmed without a chevron, in forced colors too, and rows describe themselves without repeating their names.')

  // 10. Ctrl+N in the tree opens a query on the selected database; F8 returns to the tree; the palette lists Filter Settings.
  await select('server-a', 'Databases', 'AppData')
  const tabCount = await tabs().count()
  await page.keyboard.press('Control+N')
  await expect(tabs()).toHaveCount(tabCount + 1)
  await expect(queryDatabase(page)).toHaveValue('AppData')
  await textbox().focus()
  await page.keyboard.press('F8')
  await expect(tree()).toBeFocused()
  if (process.platform !== 'darwin') {
    await page.keyboard.press('F1')
    const palette = page.getByRole('combobox', { name: 'Command Palette', exact: true })
    await expect(palette).toBeFocused()
    await page.keyboard.type('filter settings')
    await expect(quickInput(page).getByRole('option', { name: /^Object Explorer: Filter Settings…/ })).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(tree()).toBeFocused()
  }
  // The toolbar is one tab stop: Shift+Tab from the tree reaches it past the search box and the header's ⋯ button, the
  // arrows, Home and End move between its enabled buttons (wrapping), Tab goes on to ⋯, the box and then the tree, and the
  // toolbar remembers the button last used.
  await tree().focus()
  await backToSearchBox()
  await page.keyboard.press('Shift+Tab')
  await expect(paneMenuButton(page, 'explorer')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  const tools = await enabledTools(), first = tools.indexOf(await focusedTool())
  expect(first).toBeGreaterThanOrEqual(0)
  expect(await explorerToolbar(page).locator('button[tabindex="0"]').count()).toBe(1)
  await page.keyboard.press('ArrowRight')
  expect(await focusedTool()).toBe(tools[(first + 1) % tools.length])
  await page.keyboard.press('Home')
  expect(await focusedTool()).toBe(tools[0])
  await page.keyboard.press('ArrowLeft')
  expect(await focusedTool()).toBe(tools.at(-1))
  await page.keyboard.press('Home')
  await page.keyboard.press('End')
  expect(await focusedTool()).toBe(tools.at(-1))
  await page.keyboard.press('Tab')
  await expect(paneMenuButton(page, 'explorer')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(searchBox()).toBeFocused()
  await searchBoxToTree()
  // Back past the search box, Search options and ⋯ to the toolbar's remembered button, and forward again.
  await backToSearchBox()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Shift+Tab')
  expect(await focusedTool()).toBe(tools.at(-1))
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(searchBox()).toBeFocused()
  await searchBoxToTree()
  console.log('Object Explorer checks: Ctrl+N on a database, F8, Filter Settings in the palette, and the toolbar\'s arrow keys.')

  // 10b. The server row, item counts, the footer's freshness and the search box.
  await setStub({ tables: 3 })
  await expandExplorerPath(page, 'server-a', 'Databases', 'AppData', 'Tables')
  await select('server-a', 'Databases', 'AppData', 'Tables')
  await refreshTo('tables', ['server-a', 'Databases', 'AppData', 'Tables'], ['dbo.Orders', 'dbo.table1', 'dbo.table2'])
  const serverRow = await explorerRow(page, 'server-a'), tablesFolder = await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')
  // Servers are 44 px 2-line bands with their version and login in brief and a filled dot; other rows are 22 px, in 13 px text.
  expect(await serverRow.evaluate(row => row.getBoundingClientRect().height)).toBe(44)
  expect(await tablesFolder.evaluate(row => row.getBoundingClientRect().height)).toBe(22)
  await expect(explorerLabel(tablesFolder)).toHaveCSS('font-size', '13px')
  await expect(explorerSublabel(serverRow)).toHaveText('16.0 · sa')
  await expect(serverRow).toHaveAttribute('title', /^server-a \(SQL Server 16\.0\.4135\.4 - sa\)/)
  await expect(connectionDot(serverRow)).toHaveAttribute('data-state', 'online')
  // One server, the active query's, ends with the accent glyph; no tint marks it, so it never passes for a selected or hovered row.
  await expect(activeServerRows(page)).toHaveCount(1)
  await expect(activeServerRows(page)).toHaveAttribute('aria-selected', 'false')
  const fills = await activeServerRows(page).evaluate(row => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--varia-sideBar-background)'
    document.body.append(probe)
    const sideBar = getComputedStyle(probe).backgroundColor
    probe.remove()
    return { row: row.matches(':hover') ? 'hovered' : getComputedStyle(row).backgroundColor, sideBar }
  })
  expect(fills.row).toBe(fills.sideBar)
  // The row below a server row starts where it ends.
  const gap = await page.evaluate(selector => {
    const [server, next] = [...document.querySelectorAll(selector + ' [role="treeitem"]')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    return next.getBoundingClientRect().top - server.getBoundingClientRect().bottom
  }, part.explorerTree)
  expect(gap).toBe(0)
  // Tables lists 3 objects after its static folders; the count is muted and right-aligned, and the tooltip says it.
  await expect(itemCount(tablesFolder)).toHaveText('3')
  await expect(tablesFolder).toHaveAttribute('title', /\n3 items/)
  await expect(tablesFolder).toHaveAttribute('aria-description', '3 items')
  const ends = await tablesFolder.evaluate((row, selector) => ({ count: row.querySelector(selector).getBoundingClientRect().right, row: row.getBoundingClientRect().right }), part.explorerCount)
  expect(ends.row - ends.count).toBeLessThan(16)
  // The footer: the selected folder's listing was just loaded, and a row is described by the listing it is in.
  await expect(explorerFreshness(page)).toHaveText(/^Tables·Updated (just now|\d+ s ago)$/)
  await select('server-a', 'Databases', 'AppData', 'Tables', 'dbo.table1')
  await expect(explorerFreshnessScope(page)).toHaveText('Tables')
  await expect(explorerServerCount(page)).toHaveText('2 connected servers')
  // UI-182: clicking Object Explorer's title or footer keeps keyboard focus on the tree so ArrowDown moves selection.
  const selectedBeforeTitleClick = (await active())?.label
  await page.locator(part.explorerHeader).getByText('Object Explorer', { exact: true }).click()
  await expect(tree()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  const selectedAfterTitleDown = (await active())?.label
  expect(selectedAfterTitleDown).not.toBe(selectedBeforeTitleClick)
  await explorerFooter(page).click()
  await expect(tree()).toBeFocused()
  await page.keyboard.press('ArrowUp')
  expect((await active())?.label).toBe(selectedBeforeTitleClick)
  // The search box searches the server's object index, as Search Objects does, and leaves the tree as it is: no listing is
  // asked for, and the selection (which ORD does not match) stays selected.
  const listings = async () => (await stubCalls()).length
  const listed = await listings()
  const topOfTree = async () => (await tree().boundingBox()).y
  const beforeSearch = await topOfTree()
  await searchBox().click()
  // The field shows the controls' 2 px ring inside its edge, around the field rather than the input.
  expect(await explorerSearchField(page).evaluate(element => { const style = getComputedStyle(element); return [style.outlineStyle, style.outlineWidth, style.outlineOffset] })).toEqual(['solid', '2px', '-2px'])
  await page.keyboard.type('ORD')
  await expect(explorerSearchHits(page).first()).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.Orders')
  await expect(explorerSearchHits(page)).toHaveCount(3)
  expect(await listings()).toBe(listed)
  expect(await active()).toMatchObject({ label: 'dbo.table1', selected: 'true' })
  await page.screenshot({ path: resolve('artifacts', 'explorer-search.png') })
  // The splitter under the hits sizes the band: End gives it most of the pane, a drag moves it, Up shrinks it a step, and a
  // double-click fits it to its results again. The tree keeps the rest.
  const splitter = explorerSearchSplitter(page)
  const band = () => page.locator(part.explorerSearch).evaluate(element => ({ share: element.getBoundingClientRect().height / element.parentElement.getBoundingClientRect().height, sized: element.hasAttribute('data-sized') }))
  await expect(splitter).toHaveAttribute('aria-valuetext', 'Fits the results')
  // When even the controls need to scroll, they stay reachable above the splitter and the footer stays in the pane.
  const checkShortPane = async (height, checkKeys) => {
    const paneSearch = page.locator(part.explorerSearch)
    await paneSearch.evaluate((element, height) => { element.parentElement.style.height = `${height}px` }, height)
    const bounds = await paneSearch.evaluate(element => {
      const pane = element.parentElement.getBoundingClientRect(), footer = element.parentElement.lastElementChild.getBoundingClientRect()
      return { height: pane.height, footerFits: footer.height > 0 && footer.bottom <= pane.bottom + 1, bottom: element.getBoundingClientRect().bottom }
    })
    expect(bounds.height).toBeCloseTo(height, 0)
    expect(bounds.footerFits).toBe(true)
    const split = await splitter.boundingBox()
    expect(split.y + split.height).toBeCloseTo(bounds.bottom, 0)
    for (const control of [paneSearch.getByRole('radio', { name: 'Definitions', exact: true }), searchBox()]) {
      await control.focus()
      await expect(control).toBeFocused()
      await expect(control).toBeInViewport({ ratio: 0.75 })
      expect((await splitter.boundingBox()).y).toBeCloseTo(split.y, 0)
    }
    await checkKeys?.()
    await paneSearch.evaluate(element => { element.parentElement.style.height = '' })
    return split.y
  }
  // A shorter answer and then no matches leave the tree and the splitter where the first results put them.
  const belowResults = await topOfTree(), splitAt = (await splitter.boundingBox()).y
  expect(belowResults).toBeGreaterThan(beforeSearch)
  await searchBox().fill('ShipOrders')
  await expect(explorerSearchHits(page)).toHaveCount(1)
  expect(await topOfTree()).toBeCloseTo(belowResults, 0)
  await searchBox().fill('ShipOrdersX')
  await expect(page.getByText('No objects match', { exact: true })).toBeVisible()
  expect(await topOfTree()).toBeCloseTo(belowResults, 0)
  expect((await splitter.boundingBox()).y).toBeCloseTo(splitAt, 0)
  // A fresh search with just one short hit must not grow when the longer no-match hint replaces it.
  await searchBox().fill('')
  await expect(splitter).toHaveCount(0)
  expect(await topOfTree()).toBeCloseTo(beforeSearch, 0)
  await searchBox().fill('table1')
  await expect(explorerSearchHits(page)).toHaveCount(1)
  const belowOne = await topOfTree(), shortSplit = await checkShortPane(100, async () => {
    // Enter keeps the box visible. Only moving focus down into the list scrolls the controls away.
    await page.keyboard.press('Enter')
    await expect(explorerSearchCurrent(page)).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table1')
    await expect(searchBox()).toBeFocused()
    await expect(searchBox()).toBeInViewport({ ratio: 0.75 })
    await page.keyboard.press('ArrowDown')
    await expect(explorerSearchCurrent(page)).toBeFocused()
    await expect(explorerSearchCurrent(page)).toBeInViewport({ ratio: 0.4 })
    await page.keyboard.press('Escape')
    await expect(searchBox()).toBeFocused()
    await expect(searchBox()).toBeInViewport({ ratio: 0.75 })
  })
  await searchBox().fill('table1x')
  await expect(page.getByText('No objects match', { exact: true })).toBeInViewport({ ratio: 1 })
  expect(await topOfTree()).toBeCloseTo(belowOne, 0)
  expect(await checkShortPane(100)).toBeCloseTo(shortSplit, 0)
  expect(await topOfTree()).toBeCloseTo(belowOne, 0)
  await searchBox().fill('ORD')
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await splitter.focus()
  await page.keyboard.press('End')
  await expect(splitter).toHaveAttribute('aria-valuenow', '85')
  expect((await band()).share).toBeGreaterThan(0.8)
  await expect(tree()).toBeVisible()
  await checkShortPane(160)
  await splitter.focus()
  await page.keyboard.press('Enter')
  await expect(splitter).toHaveAttribute('aria-valuetext', 'Fits the results')
  await expect(splitter).toBeFocused()
  await page.keyboard.press('End')
  await expect(splitter).toHaveAttribute('aria-valuenow', '85')
  await page.keyboard.press('ArrowUp')
  await expect(splitter).toHaveAttribute('aria-valuenow', '80')
  const box = await splitter.boundingBox(), column = await page.locator(part.explorerSearch).evaluate(element => { const r = element.parentElement.getBoundingClientRect(); return { top: r.top, height: r.height } })
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, column.top + column.height * 0.5, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => Number(await splitter.getAttribute('aria-valuenow'))).toBeLessThan(60)
  await splitter.dblclick()
  await expect(splitter).toHaveAttribute('aria-valuetext', 'Fits the results')
  expect(await band()).toMatchObject({ sized: false })
  // The four match options share one popover and still run the same searches as the tab's toggles.
  const optionsButton = explorerSearchOptions(page)
  await optionsButton.click()
  const wholeWord = explorerSearchCheck(page, 'Match Whole Word')
  await wholeWord.check()
  await expect(wholeWord).toBeChecked()
  await expect(explorerSearchHits(page)).toHaveCount(0)
  await expect(page.getByText('No objects match', { exact: true })).toBeVisible()
  await expect(optionsButton).toHaveAccessibleName('Search options: active')
  await wholeWord.uncheck()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  const matchCase = explorerSearchCheck(page, 'Match Case')
  await matchCase.check()
  await expect(explorerSearchHits(page)).toHaveCount(0)
  await matchCase.uncheck()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await explorerSearchCheck(page, 'Use Regular Expression').check()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  // Fuzzy Match asks for approximate names, marks them apart, and cannot go with Regex (it keeps its setting meanwhile).
  const fuzzy = explorerSearchCheck(page, 'Fuzzy Match')
  await expect(fuzzy).toBeDisabled()
  await explorerSearchCheck(page, 'Use Regular Expression').uncheck()
  await expect(fuzzy).toBeEnabled()
  await fuzzy.check()
  const lastSearch = async () => (await stubCalls('explorer.search')).at(-1)
  // Typing in the box may light-dismiss the popover; the options open again where it did.
  const reopen = async () => { if (!await fuzzy.isVisible()) await optionsButton.click() }
  await expect.poll(lastSearch).toMatchObject({ text: 'ORD', match: 'fuzzy' })
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await expect(searchHitApproximate(explorerSearchHits(page).first())).toHaveCount(0)
  await searchBox().fill('tbl1')
  await expect(explorerSearchHits(page)).toHaveCount(1)
  await expect(searchHitApproximate(explorerSearchHits(page).first())).toHaveText('table1')
  await reopen()
  await explorerSearchCheck(page, 'Use Regular Expression').check()
  await expect(fuzzy).not.toBeChecked()
  await expect.poll(lastSearch).toMatchObject({ text: 'tbl1', regex: true })
  expect((await lastSearch()).match).toBeUndefined()
  await expect(explorerSearchHits(page)).toHaveCount(0)
  await explorerSearchCheck(page, 'Use Regular Expression').uncheck()
  await expect(fuzzy).toBeChecked()
  await searchBox().fill('ORD')
  await reopen()
  await fuzzy.uncheck()
  await expect.poll(lastSearch).toMatchObject({ text: 'ORD' })
  expect((await lastSearch()).match).toBeUndefined()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await page.keyboard.press('Escape')
  await expect(optionsButton).toBeFocused()
  await expect(optionsButton).toHaveAttribute('aria-expanded', 'false')
  await expect(explorerSearchPopover(page, 'Search options')).toHaveCount(0)
  // It closes as the other workspace covers it, and its button has the keyboard on return.
  await page.keyboard.press('Enter')
  await expect(explorerSearchPopover(page, 'Search options').locator(':focus')).toHaveCount(1)
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(optionsButton).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(optionsButton).toBeFocused()
  await expect(explorerSearchPopover(page, 'Search options')).toHaveCount(0)
  // Types combine in a nonmodal popover, with a visible summary after it closes; no expanded chip wall.
  const typesButton = explorerSearchTypes(page), typePicker = explorerSearchPopover(page, 'Object types')
  const filter = name => explorerSearchCheck(page, name)
  await typesButton.focus()
  await page.keyboard.press('Enter')
  await expect(filter('All Types')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(filter('Tables')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(filter('All Types')).not.toBeChecked()
  await expect(explorerSearchHits(page)).toHaveCount(1)
  await filter('Triggers').check()
  await expect(explorerSearchHits(page)).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(typesButton).toBeFocused()
  await expect(typesButton).toHaveAccessibleName('Object types: Tables, Triggers')
  await expect(explorerSearchTypeSummary(page)).toHaveText('Tables, TriggersClear')
  // Scope stays available at every width. Opening the picker never changes the band height, even at 160 px, and its
  // top-layer box stays within the viewport and the field's width; resizing an open picker moves and resizes it too.
  for (const width of [420, 360, 280, 220, 160]) {
    await page.locator(part.explorerSearch).evaluate((element, width) => { element.style.width = `${width}px` }, width)
    await expect(page.locator(part.explorerSearch).getByRole('radio', { name: 'Definitions', exact: true })).toBeVisible()
    expect(await page.locator(part.explorerSearch).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    const height = await page.locator(part.explorerSearch).evaluate(element => element.getBoundingClientRect().height)
    await typesButton.click()
    await expect(typePicker).toBeVisible()
    const fits = await typePicker.evaluate((element, selector) => {
      const box = element.getBoundingClientRect(), pane = element.closest(selector).getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && box.width <= pane.width
    }, part.explorerSearch)
    expect(fits).toBe(true)
    expect(await page.locator(part.explorerSearch).evaluate(element => element.getBoundingClientRect().height)).toBe(height)
    await page.keyboard.press('Escape')
    await expect(typesButton).toBeFocused()
    await expect(typesButton).toHaveAttribute('aria-expanded', 'false')
  }
  await typesButton.click()
  await page.locator(part.explorerSearch).evaluate(element => { element.style.width = '220px' })
  const filterRowWidth = await page.locator(part.explorerSearchFilters).evaluate(element => {
    const style = getComputedStyle(element)
    return element.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  })
  await expect.poll(async () => (await typePicker.boundingBox()).width).toBeCloseTo(filterRowWidth, 0)
  await page.screenshot({ path: resolve('artifacts', 'explorer-search-filters.png') })
  await filter('Columns').check()
  await filter('Functions').check()
  await filter('Schemas').check()
  await page.keyboard.press('Escape')
  await expect(explorerSearchTypeSummary(page)).toHaveText('Tables + 4 moreClear')
  // A click outside dismisses without stealing focus, and Clear restores every type in one action.
  await typesButton.click()
  await searchBox().click()
  await expect(typePicker).toHaveCount(0)
  await expect(searchBox()).toBeFocused()
  await explorerSearchToggle(page, 'Clear object type filters').click()
  await expect(typesButton).toBeFocused()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await expect(typesButton).toHaveAccessibleName('Object types: All Types')
  await expect(explorerSearchTypeSummary(page)).toHaveCount(0)
  await typesButton.click()
  await filter('Tables').check()
  await filter('All Types').check()
  await expect(explorerSearchHits(page)).toHaveCount(3)
  await typePicker.getByRole('button', { name: 'Close object types', exact: true }).click()
  await expect(typesButton).toBeFocused()
  await page.locator(part.explorerSearch).evaluate(element => { element.style.width = '' })
  await expect(page.locator(part.explorerSearch).getByRole('radiogroup')).toHaveCount(1)
  // ↓ moves to the first hit; Enter reveals it in the tree below, which selects it.
  await searchBox().focus()
  await page.keyboard.press('ArrowDown')
  await expect(explorerSearchHits(page).first()).toBeFocused()
  await expect(explorerSearchHits(page).first()).toHaveAttribute('aria-selected', 'true')
  // The band's hits are one tab stop that follows the selection, as the tab's are: End and Page Up walk them, Escape returns
  // to the box, and ↓ comes back to the selected hit.
  const bandStops = () => explorerSearchHits(page).evaluateAll(buttons => buttons.map(button => button.tabIndex))
  expect(await bandStops()).toEqual([0, -1, -1])
  await page.keyboard.press('End')
  await expect(explorerSearchHits(page).nth(2)).toBeFocused()
  expect(await bandStops()).toEqual([-1, -1, 0])
  await page.keyboard.press('Escape')
  await expect(searchBox()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(explorerSearchHits(page).nth(2)).toBeFocused()
  await page.keyboard.press('PageUp')
  await expect(explorerSearchHits(page).first()).toBeFocused()
  expect(await bandStops()).toEqual([0, -1, -1])
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await active())?.label).toBe('dbo.Orders')
  expect((await active())?.selected).toBe('true')
  await expect(explorerSearchHits(page).first()).toBeFocused()
  // A click on a result leaves focus in the list, so the next arrow walks hits rather than the tree.
  await searchBox().focus()
  await explorerSearchHits(page).first().click()
  await expect(explorerSearchHits(page).first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(explorerSearchHits(page).nth(1)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(searchBox()).toBeFocused()
  // Escape clears the text and hides the hits; Escape in the empty box returns to the tree.
  await page.keyboard.press('Escape')
  await expect(searchBox()).toHaveValue('')
  await expect(searchBox()).toBeFocused()
  await expect(explorerSearchHits(page)).toHaveCount(0)
  expect(await topOfTree()).toBeCloseTo(beforeSearch, 0)
  await page.keyboard.press('Escape')
  await expect(tree()).toBeFocused()
  // Enter in the box reveals the next hit in the tree and keeps focus in the box, wrapping round; Shift+Enter goes back.
  await searchBox().focus()
  await page.keyboard.type('table')
  await expect(explorerSearchHits(page)).toHaveCount(2)
  for (const [key, label] of [['Enter', 'dbo.table1'], ['Enter', 'dbo.table2'], ['Enter', 'dbo.table1'], ['Shift+Enter', 'dbo.table2']]) {
    await page.keyboard.press(key)
    await expect.poll(async () => (await active())?.label).toBe(label)
    await expect(explorerSearchCurrent(page)).toHaveAttribute('title', `Reveal in Object Explorer: ${label}`)
    await expect(searchBox()).toBeFocused()
  }
  // Search in Object Explorer's key, from the tree, selects the box's text, so typing replaces it.
  await tree().focus()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+F' : 'Control+Shift+F')
  await expect(searchBox()).toBeFocused()
  expect(await searchBox().evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([0, 5])
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(tree()).toBeFocused()
  // Ctrl+F (⌘F) in the tree does the same; in the query editor it stays Monaco's Find. (Escape above cleared the box.)
  await searchBox().fill('Order')
  await tree().focus()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+F' : 'Control+F')
  await expect(searchBox()).toBeFocused()
  expect(await searchBox().evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([0, 5])
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(tree()).toBeFocused()
  if (process.platform !== 'darwin') {
    // The palette's Search in Object Explorer focuses the box.
    await page.keyboard.press('F1')
    await page.keyboard.type('search in object')
    await expect(quickInput(page).getByRole('option', { name: /^Object Explorer: Search in Object Explorer/ })).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(searchBox()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(tree()).toBeFocused()
    // A database's Search Objects menu scopes the existing search request; its chip clears the scope and returns focus.
    await selectRevealed('server-a', 'Databases', 'AppData')
    await (await explorerRow(page, 'server-a', 'Databases', 'AppData')).click({ button: 'right' })
    await menu('Object Explorer').getByRole('menuitem', { name: 'Search Objects…', exact: true }).click()
    const databaseScope = () => page.locator(part.objectSearchTab).getByRole('group', { name: 'Database scope', exact: true })
    await expect(databaseScope()).toBeVisible()
    await objectSearchBox(page).fill('table')
    await expect.poll(lastSearch).toMatchObject({ text: 'table', database: 'AppData' })
    await databaseScope().getByRole('button', { name: 'Clear database scope: AppData', exact: true }).click()
    await expect(databaseScope()).toHaveCount(0)
    await expect(objectSearchBox(page)).toBeFocused()
    await expect.poll(async () => (await lastSearch())?.database ?? null).toBeNull()
    await page.keyboard.press('Control+w')
    // Choosing another server also drops a scope that belonged to the original server.
    await selectRevealed('server-a', 'Databases', 'AppData')
    await (await explorerRow(page, 'server-a', 'Databases', 'AppData')).click({ button: 'right' })
    await menu('Object Explorer').getByRole('menuitem', { name: 'Search Objects…', exact: true }).click()
    await expect(databaseScope()).toBeVisible()
    await objectSearchServer(page).click()
    await objectSearchServerOptions(page).filter({ hasText: 'server-b' }).click()
    await expect(databaseScope()).toHaveCount(0)
    await page.keyboard.press('Control+w')
    await tree().focus()
    // The Search Objects tab: a click selects a hit and keeps focus in the list, so the arrows walk the hits; Enter and a
    // double-click reveal in Object Explorer without taking focus from the list. (A click used to reveal and focus the tree.)
    await page.keyboard.press('F1')
    await page.keyboard.type('search objects')
    await quickInput(page).getByRole('option', { name: /^Object Explorer: Search Objects…/ }).click()
    await expect(objectSearchBox(page)).toBeFocused()
    // With two servers connected the palette's tab searches all servers; these checks walk one server's hits.
    // The server picker is a themed combobox: a click opens its listbox, and a click on a server chooses it.
    await expect(objectSearchServer(page)).toContainText('All servers')
    await objectSearchServer(page).click()
    await expect(objectSearchServer(page)).toHaveAttribute('aria-expanded', 'true')
    await objectSearchServerOptions(page).filter({ hasText: 'server-a' }).click()
    await expect(objectSearchServer(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(objectSearchServer(page)).toContainText('server-a')
    await objectSearchBox(page).focus()
    // The details button is at the row's end before the first answer too.
    const detailsButton = page.locator(part.objectSearchTab).getByRole('button', { name: 'Details pane', exact: true }), detailsAt = (await detailsButton.boundingBox()).x
    await page.keyboard.type('table')
    const tabHits = objectSearchHits(page)
    await expect(tabHits).toHaveCount(2)
    expect((await detailsButton.boundingBox()).x).toBe(detailsAt)
    // The index ran short of memory: the tab's index line says how many definitions were left out, a
    // note under it says what to do, and Object Explorer's band (which hides a healthy index's line) shows the line and carries
    // the note in its details. A rebuild that fits takes both away.
    const rebuildIndex = () => documentVerb(documentFrame(page, 'Search Objects'), 'Search Objects', 'Rebuild Search Index').click()
    const indexLines = objectSearchIndexLines(page)
    await expect(indexLines).toHaveCount(1)
    await expect(indexLines).not.toContainText('left out')
    await setStub({ indexLeftOut: { leftOut: 1204, leftOutIn: 2 } })
    await rebuildIndex()
    await expect(indexLines).toHaveText([/ · 1,204 definitions left out \(not enough index memory\)$/,
      'The index does not have enough memory, so a search inside definitions misses the ones left out. Raise Index memory limit in Tools › Options › SQL Server Object Explorer › Commands, then rebuild the index.'])
    await expect(tabHits).toHaveCount(2)
    for (const mode of ['light', 'dark']) {
      await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
      await page.screenshot({ path: resolve('artifacts', `explorer-search-memory-tab-${mode}.png`) })
    }
    const bandText = await searchBox().inputValue()
    await searchBox().fill('ORD')
    await expect(explorerSearchHits(page)).toHaveCount(3)
    await expect(explorerSearchIndexLine(page)).toHaveText(/ · 1,204 definitions left out \(not enough index memory\)$/)
    await page.locator(part.explorerSearch).getByRole('button', { name: 'Search and index details', exact: true }).click()
    const memoryDetails = explorerSearchPopover(page, 'Search details')
    await expect(memoryDetails).toContainText('1,204 definitions left out (not enough index memory)')
    await expect(memoryDetails).toContainText('Raise Index memory limit in Tools › Options › SQL Server Object Explorer › Commands, then rebuild the index.')
    for (const mode of ['light', 'dark']) {
      await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
      await page.screenshot({ path: resolve('artifacts', `explorer-search-memory-band-${mode}.png`) })
    }
    await page.keyboard.press('Escape')
    await expect(memoryDetails).toHaveCount(0)
    // T-6 disk-cache states: stub-only units searched on disk, left-out units with causes, store-held-elsewhere,
    // and the disk-limit note whose link opens Options directly on Saved index disk limit.
    await setStub({ indexLeftOut: { databases: 6, indexed: 6, onDiskUnits: 4, leftOutUnits: 2, leftOutCauses: ['diskSpace', 'diskLimit'], storeState: 'heldElsewhere' } })
    await rebuildIndex()
    await expect(indexLines).toHaveText([
      / · 4 databases searched on disk · 2 databases have parts left out \(disk space, larger than saved index disk limit\) · saved index is in use elsewhere$/,
      /The saved index reached its disk limit, so some parts could not be saved or were left out\. Raise Saved index disk limit in Tools › Options › SQL Server Object Explorer › Commands\./
    ])
    for (const mode of ['light', 'dark']) {
      await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
      await page.screenshot({ path: resolve('artifacts', `explorer-search-t6-tab-${mode}.png`) })
    }
    await documentFrame(page, 'Search Objects').getByRole('button', { name: 'Open Saved index disk limit', exact: true }).click()
    const optionsWin = await dialogWindow(application, 'Options')
    const optionsDialog = optionsWin.getByRole('dialog', { name: 'Options', exact: true })
    await expect(optionsDialog).toBeVisible()
    await expect(optionsDialog.getByLabel('Saved index disk limit', { exact: true })).toBeFocused()
    for (const mode of ['light', 'dark']) {
      await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
      await expect.poll(() => optionsWin.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
      await optionsWin.screenshot({ path: resolve('artifacts', `options-search-objects-${mode}.png`) })
    }
    await pressToClose(optionsWin, 'Escape')
    await dialogClosed(optionsWin, 'Options')
    await setStub({ indexLeftOut: undefined })
    await rebuildIndex()
    await expect(indexLines).toHaveCount(1)
    await expect(indexLines).not.toContainText('left out')
    await expect(explorerSearchIndexLine(page)).toHaveCount(0)
    await searchBox().fill(bandText)
    await objectSearchBox(page).focus()
    // The tree's selection is elsewhere first, so a reveal of dbo.table1 would show.
    await selectRevealed('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
    const revealed = (await active())?.label
    expect(revealed).not.toBe('dbo.table1')
    await tabHits.first().click()
    await expect(tabHits.first()).toBeFocused()
    await expect(objectSearchSelected(page)).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table1')
    // A seek down loaded rows selects at once, so two frames after the click a reveal would have moved the tree's selection.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    expect((await active())?.label).toBe(revealed)
    // One tab stop: only the selected hit is in the tab order.
    expect(await tabHits.evaluateAll(buttons => buttons.map(button => button.tabIndex))).toEqual([0, -1])
    await page.keyboard.press('ArrowDown')
    await expect(tabHits.nth(1)).toBeFocused()
    await expect(objectSearchSelected(page)).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table2')
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await active())?.label).toBe('dbo.table2')
    await expect(tabHits.nth(1)).toBeFocused()
    await page.keyboard.press('Home')
    await expect(tabHits.first()).toBeFocused()
    // Shift+Enter reveals as Enter does.
    await page.keyboard.press('Shift+Enter')
    await expect.poll(async () => (await active())?.label).toBe('dbo.table1')
    await expect(tabHits.first()).toBeFocused()
    await page.keyboard.press('PageDown')
    await expect(tabHits.nth(1)).toBeFocused()
    await page.keyboard.press('PageUp')
    await expect(tabHits.first()).toBeFocused()
    await page.keyboard.press('End')
    await expect(tabHits.nth(1)).toBeFocused()
    // A focused result's outline, and the tree's, show both sides beside a splitter, whichever side Object Explorer is on.
    await searchBox().fill('ORD')
    await expect(explorerSearchHits(page)).toHaveCount(3)
    const outlines = async () => ({ tab: await edgesShow(tabHits.nth(1).locator('..')), band: await edgesShow(explorerSearchHits(page).first().locator('..')), tree: await edgesShow(tree()) })
    const whole = { tab: [true, true], band: [true, true], tree: [true, true] }
    expect(await outlines()).toEqual(whole)
    const toggleDetailsPane = page.locator(part.objectSearchTab).getByRole('button', { name: 'Details pane', exact: true })
    await movePane(page, 'explorer', 'right')
    await toggleDetailsPane.click()
    await expect.poll(async () => (await tree().boundingBox()).x > (await tabHits.nth(1).boundingBox()).x).toBe(true)
    expect(await outlines()).toEqual(whole)
    await toggleDetailsPane.click()
    await movePane(page, 'explorer', 'left')
    await expect.poll(async () => (await tree().boundingBox()).x).toBe(0)
    await searchBox().fill(bandText)
    await tabHits.nth(1).focus()
    // Page Down goes to the last hit in view first, then a page on; Page Up to the first hit in view. Five hits, three in view.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+A')
    await page.keyboard.type('e')
    await expect(tabHits).toHaveCount(5)
    const hitList = page.locator(part.objectSearchTab).getByRole('listbox', { name: 'Results', exact: true })
    await hitList.evaluate(list => { list.style.flex = 'none'; list.style.height = [...list.children].slice(0, 3).reduce((sum, row) => sum + row.offsetHeight, 0) + 'px' })
    await tabHits.nth(1).click()
    await page.keyboard.press('PageDown')
    await expect(tabHits.nth(2)).toBeFocused()
    await page.keyboard.press('PageDown')
    await expect(tabHits.nth(4)).toBeFocused()
    await page.keyboard.press('PageUp')
    await expect(tabHits.nth(2)).toBeFocused()
    await hitList.evaluate(list => { list.style.flex = ''; list.style.height = '' })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+A')
    await page.keyboard.type('table')
    await expect(tabHits).toHaveCount(2)
    await selectRevealed('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
    await tabHits.first().dblclick()
    await expect.poll(async () => (await active())?.label).toBe('dbo.table1')
    await expect(tabHits.first()).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(objectSearchBox(page)).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(tabHits.first()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(objectSearchBox(page)).toBeFocused()
    // The same search run again keeps the selection; an answer that drops the focused hit hands focus to the list's tab stop,
    // and one with no hits left hands it to the box.
    const rerun = async () => { await page.keyboard.press('Backspace'); await page.keyboard.type('e'); await expect.poll(() => searchHeld('table')).toBe(true) }
    await setStub({ holdSearch: true, searchHidden: ['table1'] })
    await rerun()
    await page.keyboard.press('ArrowDown')
    await expect(tabHits.first()).toBeFocused()
    await releaseSearch('table')
    await expect(tabHits).toHaveCount(1)
    await expect(tabHits.first()).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table2')
    await expect(tabHits.first()).toBeFocused()
    await page.keyboard.press('Escape')
    await setStub({ searchHidden: ['table1', 'table2'] })
    await rerun()
    await page.keyboard.press('ArrowDown')
    await expect(tabHits.first()).toBeFocused()
    await releaseSearch('table')
    await expect(tabHits).toHaveCount(0)
    await expect(objectSearchBox(page)).toBeFocused()
    await setStub({ holdSearch: false, searchHidden: [] })
    await page.keyboard.press('Backspace')
    await page.keyboard.type('e')
    await expect(tabHits).toHaveCount(2)
    // A search run again that keeps the selection leaves the list where the user scrolled it.
    const results = page.locator(part.objectSearchTab).getByRole('listbox', { name: 'Results', exact: true })
    await tabHits.first().click()
    await objectSearchBox(page).focus()
    const scrolled = await results.evaluate(list => { list.style.flex = 'none'; list.style.height = '30px'; list.scrollTop = list.scrollHeight; return list.scrollTop })
    expect(scrolled).toBeGreaterThan(0)
    await setStub({ holdSearch: true })
    await rerun()
    await releaseSearch('table')
    await expect(objectSearchSummary(page)).toHaveText(/^2 results/)
    expect(await results.evaluate(list => list.scrollTop)).toBe(scrolled)
    // With focus on the selected hit too: the search runs again while the hit has focus and the list is scrolled past it.
    await page.keyboard.press('Backspace')
    await page.keyboard.type('e')
    await expect.poll(() => searchHeld('table')).toBe(true)
    await objectSearchSelected(page).evaluate(button => button.focus({ preventScroll: true }))
    await results.evaluate((list, top) => { list.scrollTop = top }, scrolled)
    await releaseSearch('table')
    await expect(objectSearchSummary(page)).toHaveText(/^2 results/)
    expect(await results.evaluate(list => list.scrollTop)).toBe(scrolled)
    await objectSearchBox(page).focus()
    await expect(objectSearchSelected(page)).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table1')
    await results.evaluate(list => { list.style.flex = ''; list.style.height = '' })
    await setStub({ holdSearch: false })
    // A hit's menu is Object Explorer's for its kind, on the hit it opens on (which it selects), plus Reveal and Copy; it leaves
    // Rename, Delete and Properties to the tree.
    await tabHits.nth(1).click({ button: 'right' })
    const hitMenu = menu('Search result')
    await expect(hitMenu).toBeVisible()
    await expect(objectSearchSelected(page)).toHaveAttribute('title', 'Reveal in Object Explorer: dbo.table2')
    expect(await menuItemNames(hitMenu)).toEqual(['Reveal in Object Explorer', 'Select Top 1000 Rows', 'Script Table as', 'Compare With…', 'Copy'])
    await page.keyboard.press('Escape')
    await expect(hitMenu).toHaveCount(0)
    await expect(tabHits.nth(1)).toBeFocused()
    // Ctrl+C copies the name and Ctrl+Shift+C the fully qualified name; Shift+F10 opens the menu, whose Copy has the other forms.
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await page.keyboard.press('Control+C')
    await expect.poll(clipboard).toBe('table2')
    await page.keyboard.press('Control+Shift+C')
    await expect.poll(clipboard).toBe('AppData.dbo.table2')
    await page.keyboard.press('Shift+F10')
    await hitMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await menu('Copy').getByRole('menuitem', { name: 'Bracketed Name', exact: true }).click()
    await expect.poll(clipboard).toBe('[AppData].[dbo].[table2]')
    await expect(tabHits.nth(1)).toBeFocused()
    // Edit › Copy is Electron's copy role: its copy event on the focused hit copies the name too.
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.copy())
    await expect.poll(clipboard).toBe('table2')
    // Reveal from the menu selects the object in the tree, and focus comes back to the hit.
    await selectRevealed('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
    await tabHits.nth(1).click({ button: 'right' })
    await hitMenu.getByRole('menuitem', { name: 'Reveal in Object Explorer', exact: true }).click()
    await expect.poll(async () => (await active())?.label).toBe('dbo.table2')
    await expect(tabHits.nth(1)).toBeFocused()
    console.log('Object Explorer checks: a Search Objects hit menu offers the commands for its kind, Reveal and Copy; Ctrl+C and Ctrl+Shift+C copy its names.')
    // The tab's details pane follows the selection: the hit's place at once, then Peek's properties and a table's CREATE script.
    const details = page.locator(part.objectSearchTab).getByRole('region', { name: /^Details: / })
    await tabHits.first().click()
    await expect(details).toHaveAccessibleName('Details: dbo.table1')
    await expect(details.getByLabel('Properties', { exact: true })).toContainText('12,345')
    await expect(details.getByLabel('Definition', { exact: true })).toContainText('CREATE TABLE [dbo].[table1]')
    await page.keyboard.press('ArrowDown')
    await expect(tabHits.nth(1)).toBeFocused()
    await expect(details).toHaveAccessibleName('Details: dbo.table2')
    await expect(details.getByLabel('Definition', { exact: true })).toContainText('CREATE TABLE [dbo].[table2]')
    // A table's columns are Peek's Columns list, which came with its properties (no read of its own), in a card grid with
    // Peek's columns: Select all and Copy with Headers write it as a results grid copies it.
    const searchChildren = (await stubCalls('explorer.children')).length
    await details.getByRole('radio', { name: 'Columns', exact: true }).click()
    const searchColumns = localGrid(details, 'Columns')
    await expect(searchColumns).toHaveAttribute('aria-label', /^Columns, 1 row, 8 columns/)
    await gridCell(searchColumns, 0, 0).click()
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Control+Shift+C')
    const searchEol = process.platform === 'win32' ? '\r\n' : '\n'
    await expect.poll(clipboard).toBe([['Name', 'Type', 'Nullable', 'Key', 'Identity', 'Computed', 'Default', 'Definition'], ['Id', 'int', 'False', '', '', '', '', '[Id] int NOT NULL']].map(row => row.join('\t')).join(searchEol))
    expect(await stubCalls('explorer.children')).toHaveLength(searchChildren)
    await details.getByRole('radio', { name: 'Definition', exact: true }).click()
    // The Details pane button hides the pane (and its reads) and shows it again on the selection, with a visible pressed fill (UI-156).
    const toggleDetails = page.locator(part.objectSearchTab).getByRole('button', { name: 'Details pane', exact: true })
    const pressedBg = await toggleDetails.evaluate(button => getComputedStyle(button).backgroundColor)
    await toggleDetails.click()
    await expect(details).toHaveCount(0)
    await expect(toggleDetails).toHaveAttribute('aria-pressed', 'false')
    await page.mouse.move(0, 0)
    const unpressedBg = await toggleDetails.evaluate(button => getComputedStyle(button).backgroundColor)
    expect(pressedBg).not.toBe(unpressedBg)
    await toggleDetails.click()
    await expect(details).toHaveAccessibleName('Details: dbo.table2')
    // A procedure's text comes with its properties, the matched line in view.
    await objectSearchBox(page).fill('shipped')
    await expect(tabHits).toHaveCount(1)
    await tabHits.first().click()
    await expect(details).toHaveAccessibleName('Details: dbo.usp_ShipOrders')
    await expect(details.getByLabel('Definition', { exact: true })).toContainText('UPDATE dbo.Orders SET shipped = 1;')
    await page.screenshot({ path: resolve('artifacts', 'explorer-search-details.png') })
    await objectSearchBox(page).fill('table')
    await expect(tabHits).toHaveCount(2)
    console.log('Object Explorer checks: the Search Objects details pane follows the selection with properties, a definition or script, and columns, and hides and shows.')
    // All servers: one search per server, each server's hits a list of its own below a header that collapses it; the arrows
    // walk across the groups, and a hit reveals on its own server.
    // The picker from the keyboard: Home opens it on All servers, Enter chooses it, and focus stays on the combobox.
    await objectSearchServer(page).focus()
    await page.keyboard.press('Home')
    await expect(objectSearchServer(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(objectSearchServerOptions(page).first()).toHaveAttribute('data-active', '')
    await page.keyboard.press('Enter')
    await expect(objectSearchServer(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(objectSearchServer(page)).toBeFocused()
    await expect(objectSearchGroup(page, 'server-a').getByRole('option')).toHaveCount(2)
    await expect(objectSearchGroup(page, 'server-b').getByRole('option')).toHaveCount(2)
    await expect(objectSearchSummary(page)).toContainText('2 servers · 4 results')
    // Each option shows its results for the search, read from the answers already in; ↓ walks them and Escape closes unchosen.
    await page.keyboard.press('ArrowDown')
    await expect(objectSearchServerOptions(page)).toHaveCount(3)
    await expect(objectSearchServerOptions(page).nth(0)).toHaveAccessibleName('All servers, 4 results')
    await expect(objectSearchServerOptions(page).nth(1)).toHaveAccessibleName(/^server-a, .*2 results$/)
    await expect(objectSearchServerOptions(page).nth(2)).toHaveAccessibleName(/^server-b, .*2 results$/)
    await page.keyboard.press('ArrowDown')
    await expect(objectSearchServerOptions(page).nth(1)).toHaveAttribute('data-active', '')
    await page.screenshot({ path: resolve('artifacts', 'explorer-search-server-picker.png') })
    await page.keyboard.press('Escape')
    await expect(objectSearchServer(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(objectSearchServer(page)).toContainText('All servers')
    await selectRevealed('server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
    // The arrows walk the group headers too, as a tree grid's rows: ↓ from a's last hit reaches b's header, then b's first hit.
    const groupHead = page.locator(part.objectSearchTab).getByRole('button', { name: /^server-a/ })
    const groupHeadB = page.locator(part.objectSearchTab).getByRole('button', { name: /^server-b/ })
    await objectSearchGroup(page, 'server-a').getByRole('option').nth(1).click()
    await page.keyboard.press('ArrowDown')
    await expect(groupHeadB).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').first()).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(await explorerRow(page, 'server-b', 'Databases', 'AppData', 'Tables', 'dbo.table1')).toHaveAttribute('aria-selected', 'true')
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').first()).toBeFocused()
    // Home, End and the Page keys count the headers too, the same from a hit as from a header: Home from a hit in the later
    // group reaches the first group's header, and End reaches the last hit from that header and from a hit.
    await page.keyboard.press('Home')
    await expect(groupHead).toBeFocused()
    await page.keyboard.press('End')
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').nth(1)).toBeFocused()
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true')
    // Page Up moves at least one stop each time, whatever the list's height shows, so one press per stop ends on the first
    // header (on hits alone it would end on the first hit).
    for (let stop = 0; stop < 6; stop++) await page.keyboard.press('PageUp')
    await expect(groupHead).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(objectSearchGroup(page, 'server-a').getByRole('option').first()).toBeFocused()
    await page.keyboard.press('End')
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').nth(1)).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').first()).toBeFocused()
    // ↑ on a group's first hit reaches its header, ← on a hit its own header, and ← and → on a header collapse and expand it. A
    // group that collapses on the selected hit hands the selection to the next shown hit.
    await page.keyboard.press('ArrowUp')
    await expect(groupHeadB).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(objectSearchGroup(page, 'server-a').getByRole('option').nth(1)).toBeFocused()
    await expect(objectSearchGroup(page, 'server-a').getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowLeft')
    await expect(groupHead).toBeFocused()
    await expect(groupHead).toHaveAttribute('aria-expanded', 'true')
    // The list's one tab stop roves to the focused header, off the selected hit below it, so Tab leaves the list from here.
    await expect(groupHead).toHaveAttribute('tabindex', '0')
    await expect(objectSearchGroup(page, 'server-a').getByRole('option').nth(1)).toHaveAttribute('tabindex', '-1')
    await page.keyboard.press('ArrowLeft')
    await expect(groupHead).toHaveAttribute('aria-expanded', 'false')
    await expect(groupHead).toBeFocused()
    await expect(objectSearchGroup(page, 'server-a')).toHaveCount(0)
    await expect(objectSearchGroup(page, 'server-b').getByRole('option')).toHaveCount(2)
    await expect(objectSearchGroup(page, 'server-b').getByRole('option').first()).toHaveAttribute('aria-selected', 'true')
    await page.screenshot({ path: resolve('artifacts', 'explorer-search-all-servers.png') })
    await page.keyboard.press('ArrowRight')
    await expect(groupHead).toHaveAttribute('aria-expanded', 'true')
    await expect(objectSearchGroup(page, 'server-a').getByRole('option')).toHaveCount(2)
    await page.keyboard.press('ArrowRight')
    await expect(objectSearchGroup(page, 'server-a').getByRole('option').first()).toBeFocused()
    // The tab stop moves back to the hit that has focus: the header leaves the tab order.
    await expect(groupHead).toHaveAttribute('tabindex', '-1')
    await objectSearchServer(page).click()
    await objectSearchServerOptions(page).filter({ hasText: 'server-a' }).click()
    await expect(tabHits).toHaveCount(2)
    console.log('Object Explorer checks: an All servers search groups each server\'s hits under a header that collapses them, walks them with the arrows, and reveals a hit on its own server.')
    // Forced colors drop the selection's fill, so the selected hit keeps an outline once focus leaves the list.
    await tabHits.first().click()
    await objectSearchBox(page).focus()
    await page.emulateMedia({ forcedColors: 'active' })
    expect(await objectSearchSelected(page).evaluate(button => getComputedStyle(button.parentElement).outlineStyle)).toBe('solid')
    await page.emulateMedia({ forcedColors: null })
    // A reveal from the tab raises a popout that holds Object Explorer only while that window is hidden (raising it takes focus).
    // The tree's thousands of rows are what this needs. Laid out before the window's style sheet loads, it once drew them all and froze every window.
    expect(await explorerTree(page).evaluate(tree => tree.scrollHeight), 'the height of all rows').toBeGreaterThan(100_000)
    await explorerTree(page).evaluate(tree => {
      const count = () => { globalThis.mostMovedRows = Math.max(globalThis.mostMovedRows, tree.querySelectorAll('[role="treeitem"]').length) }
      globalThis.mostMovedRows = 0
      count()
      globalThis.movedRows = new MutationObserver(count)
      globalThis.movedRows.observe(tree, { childList: true, subtree: true })
    })
    const opened = application.waitForEvent('window', { timeout: 30000 })
    await movePane(page, 'explorer', 'window')
    const popout = await opened
    await expect(explorerTree(popout)).toBeVisible()
    await expect.poll(() => popout.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].every(link => link.sheet))).toBe(true)
    expect(await page.evaluate(() => { globalThis.movedRows.disconnect(); return globalThis.mostMovedRows }), 'rows drawn as the panel moved').toBeLessThanOrEqual(80)
    const popoutActive = () => popout.evaluate(text => {
      const id = document.querySelector('[data-explorer-tree]')?.getAttribute('aria-activedescendant')
      return (id && document.getElementById(id)?.querySelector(text)?.textContent) ?? ''
    }, part.explorerRowText)
    // Main raises it, restored when minimized, without activating it; the page never focuses the window itself.
    await popout.evaluate(() => { globalThis.focused = 0; globalThis.ownFocus = window.focus; window.focus = () => { globalThis.focused++ } })
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'about:blank')
      globalThis.popoutRaise = { moved: 0, shown: 0, minimized: false }
      window.moveTop = () => { globalThis.popoutRaise.moved++ }
      window.showInactive = () => { globalThis.popoutRaise.shown++; globalThis.popoutRaise.minimized = false }
      window.isMinimized = () => globalThis.popoutRaise.minimized
    })
    const raised = () => application.evaluate(() => ({ moved: globalThis.popoutRaise.moved, shown: globalThis.popoutRaise.shown }))
    await tabHits.nth(1).dblclick()
    await expect.poll(popoutActive).toBe('dbo.table2')
    await expect.poll(raised).toEqual({ moved: 1, shown: 0 })
    await application.evaluate(() => { globalThis.popoutRaise.minimized = true })
    await tabHits.first().dblclick()
    await expect.poll(popoutActive).toBe('dbo.table1')
    await expect.poll(raised).toEqual({ moved: 2, shown: 1 })
    expect(await popout.evaluate(() => globalThis.focused)).toBe(0)
    await expect(tabHits.first()).toBeFocused()
    // The spies go before the window does, so nothing else in the suite meets them.
    await popout.evaluate(() => { window.focus = globalThis.ownFocus })
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'about:blank')
      delete window.moveTop; delete window.showInactive; delete window.isMinimized
    })
    // Peek in the popout: its card and query editor are made in that window, where the text shows, takes focus and finds.
    await explorerTree(popout).focus()
    await expect.poll(popoutActive).toBe('dbo.table1')
    await popout.keyboard.press('Space')
    const popoutPeek = popout.getByRole('dialog', { name: 'Peek: dbo.table1', exact: true })
    await expect(popoutPeek).toBeFocused()
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await popout.keyboard.press(`${modifier}+2`)
    await expect.poll(async () => normalized(await editorTextIn(popoutPeek))).toBe(normalized('CREATE TABLE [dbo].[table1](\n\t[Id] [int] NOT NULL\n)\nGO\n'))
    await peekDefinitionText(popoutPeek).focus()
    await expect(peekDefinitionText(popoutPeek)).toBeFocused()
    await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await popout.keyboard.press(`${modifier}+A`)
    await popout.keyboard.press(`${modifier}+C`)
    await expect.poll(async () => normalized(await application.evaluate(({ clipboard }) => clipboard.readText()))).toBe(normalized('CREATE TABLE [dbo].[table1](\n\t[Id] [int] NOT NULL\n)\nGO\n'))
    // Find shows only when the editor has width: a slim popout's card hides the Vitals rail below 680 px to leave it room.
    await popout.keyboard.press(`${modifier}+F`)
    await expect(popoutPeek.locator('.find-widget.visible')).toBeVisible()
    await expect(popoutPeek.locator('.find-widget .find-part textarea')).toBeFocused()
    await popout.keyboard.type('Id')
    await expect(popoutPeek.locator('.find-widget .matchesCount')).toHaveText(/^1 of 1$/)
    await popout.keyboard.press('Escape')
    await expect(popoutPeek.locator('.find-widget.visible')).toHaveCount(0)
    await expect(peekDefinitionText(popoutPeek)).toBeFocused()
    // Esc in the editor first clears the Ctrl+A selection, as Monaco does everywhere; the next Esc closes the card.
    await popout.keyboard.press('Escape')
    await expect(popoutPeek).toBeVisible()
    await popout.keyboard.press('Escape')
    await expect(popoutPeek).toBeHidden()
    await expect(peekEditorWidgetHosts(popout)).toHaveCount(0)
    await expect(peekEditorWidgetHosts(page)).toHaveCount(0)
    console.log('Object Explorer checks: Peek in a popped-out Object Explorer hides the Vitals rail in a slim window, switches tabs via Ctrl+2, and its editor copies, takes focus and finds.')
    await dockPopoutBack(popout)
    await expect(tree()).toBeVisible()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+W' : 'Control+F4')
    await expect(objectSearchBox(page)).toHaveCount(0)
  }
  // Forced colors: the dot keeps its shape, in the system's text colour. The reveal above scrolled the server row away.
  await explorerTree(page).evaluate(element => { for (let node = element; node; node = node.parentElement) if (node.scrollTop) { node.scrollTop = 0; break } element.scrollTop = 0 })
  await expect(serverRow).toBeVisible()
  await page.emulateMedia({ forcedColors: 'active' })
  const dot = await connectionDot(serverRow).evaluate(element => { const style = getComputedStyle(element); return { background: style.backgroundColor, border: style.borderTopColor } })
  await page.emulateMedia({ forcedColors: null })
  expect(dot.background).toBe(dot.border)
  expect(dot.background).not.toBe('rgba(0, 0, 0, 0)')
  // A refresh that fails keeps the old rows: the footer says since when they are stale, at the height it had, and the
  // lost connection turns the server's dot into a ring, in forced colors too. The next load clears both.
  await select('server-a', 'Databases', 'AppData', 'Tables')
  const footer = explorerFooter(page), footerHeight = () => footer.evaluate(element => element.getBoundingClientRect().height)
  const freshHeight = await footerHeight()
  await setStub({ tablesError: 'CONNECTION_LOST' })
  await press('F5')
  await expect(staleBadge(footer)).toHaveText(/^Stale since /)
  await expect(staleBadge(footer)).toHaveAttribute('data-stale', '')
  expect(await footerHeight()).toBe(freshHeight)
  await expect(connectionDot(serverRow)).toHaveAttribute('data-state', 'error')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.table2')).toBeVisible()
  await page.emulateMedia({ forcedColors: 'active' })
  const ring = await connectionDot(serverRow).evaluate(element => { const style = getComputedStyle(element); return { background: style.backgroundColor, border: style.borderTopColor } })
  await page.emulateMedia({ forcedColors: null })
  expect(ring.background).not.toBe(ring.border)
  expect(ring.border).not.toBe('rgba(0, 0, 0, 0)')
  await setStub({ tablesError: undefined })
  await refreshTo('tables', ['server-a', 'Databases', 'AppData', 'Tables'], ['dbo.Orders', 'dbo.table1', 'dbo.table2'])
  await expect(explorerFreshness(page)).toHaveText(/^Tables·Updated (just now|\d+ s ago)$/)
  await expect(connectionDot(serverRow)).toHaveAttribute('data-state', 'online')
  expect(await footerHeight()).toBe(freshHeight)
  // Later steps start from what they found before: AppData collapsed (which also brings Server Objects into view).
  await select('server-a', 'Databases', 'AppData')
  await press('ArrowLeft', 'AppData')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData')).toHaveAttribute('aria-expanded', 'false')
  // The footer never shows a fragment: the server count and the listing's age show whole beside a long listing name, or not
  // at all, at the default width and in a 200 px pane, which drops whole words and cuts none. The tree lists disconnected servers
  // too, so the count always says it counts connected ones: in words, or by the dot their rows have.
  const serverObjects = await explorerRow(page, 'server-a', 'Server Objects'), wasExpanded = await serverObjects.getAttribute('aria-expanded')
  await expandExplorerPath(page, 'server-a', 'Server Objects')
  await select('server-a', 'Server Objects')
  await expect(explorerFreshnessScope(page)).toHaveText('Server Objects')
  // The focused tree's outline is on its last pixels, which the pane's splitter, drawn over the pane's edge, leaves uncovered.
  expect(await edgesShow(tree())).toEqual([true, true])
  // The default width fits a short server name whole. A long one gives way, and nothing else does. scrollWidth is whole
  // pixels, but a fraction of one is enough to end the age in an ellipsis, so its text is measured.
  const footerFit = name => page.evaluate(({ part, name }) => {
    const footer = document.querySelector(part.explorerFooter), box = footer.getBoundingClientRect(), bottom = box.bottom - parseFloat(getComputedStyle(footer).paddingBottom)
    const count = footer.querySelector(part.explorerServers), servers = count.getBoundingClientRect(), clipped = element => element.scrollWidth > element.clientWidth
    const scope = footer.querySelector(part.explorerFreshnessScope), badge = footer.querySelector(part.staleBadge), text = badge.firstChild
    const before = [scope.firstChild.nodeValue, text.nodeValue]
    scope.firstChild.nodeValue = name; text.nodeValue = 'Updated 23 min ago'
    const range = document.createRange()
    range.selectNodeContents(badge)
    const fit = {
      servers: servers.top >= box.bottom ? 'hidden' : servers.bottom <= bottom && servers.right <= box.right && !clipped(count) ? 'whole' : 'fragment',
      says: count.querySelector(part.explorerDot).checkVisibility() ? 'dot' : count.innerText,
      clipped: [...clipped(scope) ? ['name'] : [], ...range.getBoundingClientRect().width > badge.getBoundingClientRect().width + 0.01 ? ['age'] : []]
    }
    scope.firstChild.nodeValue = before[0]; text.nodeValue = before[1]
    return fit
  }, { part, name })
  // A live status notice takes the count's place (the stub has none, so it is drawn with ExplorerPane's markup): whole at
  // every width, with the listing's age beside it whole or not at all. A wider pane never takes the age away again, and the
  // name shows only with room for some of it. Only what is past the footer's own edge is hidden: its padding still shows.
  const liveSweep = (state, words, age, widths) => page.evaluate(({ part, state, words, age, widths }) => {
    const footer = document.querySelector(part.explorerFooter), pane = footer.parentElement, count = footer.querySelector(part.explorerServers), badge = footer.querySelector(part.staleBadge), scope = footer.querySelector(part.explorerFreshnessScope)
    const element = (className, ...children) => { const made = document.createElement('span'); made.className = className; made.append(...children); return made }
    const stale = text => { const made = element(part.staleBadge.slice(1), element('codicon codicon-warning'), element('', text)); made.dataset.stale = ''; return made }
    const notice = element(`${part.explorerLive.slice(1)} ${part.livePill.slice(1)}`, ...state === 'waiting' ? [stale(words)] : [element(part.liveDot.slice(1)), element('', words)])
    notice.dataset.state = state
    const drawn = age.startsWith('Stale') ? stale(age) : element(part.staleBadge.slice(1), age)
    const before = pane.style.width, range = document.createRange(), found = { faults: [], age: '' }
    count.replaceWith(notice); badge.replaceWith(drawn)
    const text = owner => { range.selectNodeContents(owner); return range.getBoundingClientRect().width }
    const shows = (owner, words = owner) => {
      const box = footer.getBoundingClientRect(), own = owner.getBoundingClientRect(), bottom = box.bottom - parseFloat(getComputedStyle(footer).paddingBottom)
      return own.top >= box.bottom || own.bottom <= box.top ? 'hidden' : own.top >= box.top && own.bottom <= bottom + 0.01 && own.right <= box.right && text(words) <= words.getBoundingClientRect().width + 0.01 ? 'whole' : 'fragment'
    }
    for (const width of widths) {
      pane.style.width = width ? `${width}px` : before
      const own = shows(drawn, drawn.lastElementChild ?? drawn), name = scope.getBoundingClientRect(), nameShows = scope.checkVisibility() && name.top < drawn.getBoundingClientRect().bottom
      if (shows(notice) !== 'whole') found.faults.push(`${width}: notice ${shows(notice)}`)
      if (own === 'fragment' || own === 'hidden' && found.age === 'whole') found.faults.push(`${width}: age ${own}`)
      if (own === 'whole' && nameShows && name.width < Math.min(text(scope), 40) - 0.01) found.faults.push(`${width}: ${name.width} px of the name`)
      found.age = own
    }
    pane.style.width = before; drawn.replaceWith(badge); notice.replaceWith(count)
    return found
  }, { part, state, words, age, widths })
  const pane = explorerFooter(page).locator('..')
  for (const width of [undefined, 232, 200]) {
    if (width) await pane.evaluate((element, value) => { element.style.width = value }, `${width}px`)
    const says = width ? 'dot' : '2 connected'
    expect(await footerFit('server-a')).toEqual({ servers: 'whole', says, clipped: [] })
    // The narrow pane shows no name at all.
    expect(await footerFit('sql-reporting-production-01.warehouse.example.com')).toEqual({ servers: 'whole', says, clipped: width ? [] : ['name'] })
  }
  await pane.evaluate(element => { element.style.width = '' })
  // Every width from the narrowest pane up, then the default one.
  const widths = Array.from({ length: 221 }, (_, index) => 180 + index)
  for (const [state, words] of [['waiting', 'Live status waiting'], ['slowed', 'Slowed to 6 s'], ['slowed', 'Slowed to 1 min'], ['slowed', 'Live status slowed to 6 s']]) {
    for (const age of ['Updated 23 min ago', 'Stale since 15:20:33']) {
      expect(await liveSweep(state, words, age, widths), `${words}, ${age}`).toEqual({ faults: [], age: 'whole' })
      // The short notice leaves the default width room for the age in any platform's font; the wider ones may not.
      if (words.startsWith('Slowed') && age.startsWith('Updated')) expect(await liveSweep(state, words, age, [undefined]), `${words}, ${age} at the default width`).toEqual({ faults: [], age: 'whole' })
    }
  }
  await pane.evaluate(element => { element.style.width = '200px' })
  // What the narrow pane leaves out is in the tooltips.
  await expect(explorerFreshnessScope(page)).toBeHidden()
  await expect(explorerFreshness(page)).toHaveAttribute('title', 'Server Objects')
  await expect(explorerServerCount(page)).toHaveAttribute('title', '2 connected servers')
  await pane.evaluate(element => { element.style.width = '' })
  // RowEnd's slot holds E2's environment tag and E3's live chips (none here: the stub's connections have no live status):
  // with the tag's own markup and rules, a custom label shows whole within its cap, and in a 200 px pane gives way
  // (ellipsized) while the dot stays inside the row. Two things cut it. E2's cap: 40% of the row (less the active server's
  // glyph) or 12em. And E3's share for the server's name: short of room, the name keeps the smaller of its text and
  // min(35cqw, 10em) (.oe-label), and the row's end, the tag in it, takes what is left. So the pill is as wide as its label
  // needs, or as the cap, or as the room the name's share leaves, whichever is least. Which one cuts depends on the font:
  // Linux's fallback, DejaVu Sans, sets PRODUCTION about 12 px wider than Segoe UI, past the cap of the active server's
  // row in the default pane. Widths are fractional layout boxes, since a label within a pixel of its box can report a
  // scrollWidth past its clientWidth.
  await expect(statusChips(serverRow)).toHaveCount(0)
  const tagFit = text => serverRow.evaluate((row, { text, part }) => {
    const preset = text === 'STAGING'
    const make = value => {
      const tag = document.createElement('span'), pill = document.createElement('span'), label = document.createElement('span')
      tag.className = part.environmentTag.slice(1)
      tag.dataset.place = 'explorer'
      if (!preset) tag.dataset.custom = ''
      pill.className = part.statusPill.slice(1) + ' tag small'
      pill.dataset.tone = 'neutral'
      label.className = part.statusPillLabel.slice(1)
      label.textContent = value
      pill.append(label)
      tag.append(pill)
      return { tag, pill, label }
    }
    const top = row.querySelector(part.explorerServerTop), end = top.querySelector(part.explorerEnd), name = top.querySelector(part.explorerLabel), style = getComputedStyle(top), rowStyle = getComputedStyle(row)
    const width = element => element.getBoundingClientRect().width
    const outer = element => { const box = getComputedStyle(element); return width(element) + parseFloat(box.marginLeft) + parseFloat(box.marginRight) }
    /** An element's width out of the row's flow, sized by its own text alone. */
    const unconstrained = element => {
      Object.assign(element.style, { position: 'absolute', left: '0', top: '0', width: 'auto', maxWidth: 'none', visibility: 'hidden' })
      row.append(element)
      const size = width(element)
      element.remove()
      return size
    }
    // What the pill needs, and what the server's name needs.
    const needed = unconstrained(make(text).pill), nameNeeded = unconstrained(name.cloneNode(true))
    // The cap, as the rule gives it (cqw is a share of the row's content box) and as the longest label a profile takes
    // meets it. On the 2-line server band, the active-query glyph lives on Line 2 so Line 1's tag uses the full 40cqw cap.
    const widest = make('W'.repeat(32))
    end.prepend(widest.tag)
    const content = width(row) - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight)
    const rule = Math.min(0.4 * content, 12 * parseFloat(getComputedStyle(widest.tag).fontSize))
    // The room the name's share leaves the tag on Line 1: Line 1's width less what comes before the name (chevron, icon),
    // the name's share, the gap to the end, the end's padding, and the end's other parts (the dot) with their gaps.
    const share = Math.min(0.35 * content, 10 * parseFloat(getComputedStyle(name).fontSize)), kept = Math.min(nameNeeded, share)
    const inFlow = [...top.children].filter(element => getComputedStyle(element).position !== 'absolute'), from = inFlow.indexOf(name), to = inFlow.indexOf(end)
    const gap = parseFloat(style.columnGap), endStyle = getComputedStyle(end), endGap = parseFloat(endStyle.columnGap)
    const before = name.getBoundingClientRect().left - top.getBoundingClientRect().left
    const between = inFlow.slice(from + 1, to).reduce((sum, element) => sum + outer(element), gap * (to - from))
    const others = [...end.children].filter(element => element !== widest.tag).reduce((sum, element) => sum + outer(element) + endGap, 0)
    const room = width(top) - before - kept - between - parseFloat(endStyle.paddingLeft) - others
    const limit = Math.min(rule, room)
    const cap = width(widest.pill), capped = widest.label.scrollWidth > widest.label.clientWidth, nameAtCap = width(name)
    widest.tag.remove()
    const { tag, pill } = make(text)
    end.prepend(tag)
    const shown = width(pill)
    const result = { whole: shown >= needed - 0.5, shown, needed, cap, rule, room, limit, capped, nameNeeded, share, kept, nameAtCap, dotInside: row.querySelector(part.explorerDot).getBoundingClientRect().right <= row.getBoundingClientRect().right, label: width(name) }
    tag.remove()
    return result
  }, { text, part })
  /** The cap is the least of the rule and the room the name's share leaves; where that room cuts the tag, the name keeps exactly its share. */
  const exact = fit => {
    expect(fit.cap, JSON.stringify(fit)).toBeCloseTo(fit.limit, 0)
    if (fit.room < fit.rule) expect(fit.nameAtCap, JSON.stringify(fit)).toBeCloseTo(fit.kept, 0)
  }
  // A short custom label is well inside the cap in any font, and shows whole.
  const short = await tagFit('QA EAST')
  expect(short).toMatchObject({ whole: true, capped: true, dotInside: true })
  exact(short)
  expect(short.needed).toBeLessThan(short.cap - 8)
  // PRODUCTION shows whole where the cap leaves it room (Segoe UI), and otherwise takes all of the cap.
  const production = await tagFit('PRODUCTION')
  expect(production).toMatchObject({ capped: true, dotInside: true })
  exact(production)
  expect(production.shown, JSON.stringify(production)).toBeCloseTo(Math.min(production.needed, production.limit), 0)
  // In a 200 px pane the server's name keeps its share, and the tag gives way to it: the room that share leaves, not the
  // 40% rule, is what cuts the label.
  await pane.evaluate(element => { element.style.width = '200px' })
  const narrow = await tagFit('PRODUCTION EU WEST')
  // A preset's word is never cut, and a database's chip has its whole word there where that fits, or its glyph, or is gone, never a slice.
  expect(await tagFit('STAGING')).toMatchObject({ whole: true, dotInside: true })
  const chipFit = await (await explorerRow(page, 'server-a', 'Databases', 'AppData')).evaluate((row, part) => [['RO', '215px'], ['OFFLINE', '180px'], ['OFFLINE', '90px']].map(([word, width]) => {
    const end = row.querySelector(part.explorerEnd), chips = document.createElement('span'), pill = document.createElement('span'), glyph = document.createElement('span'), label = document.createElement('span'), space = document.createElement('span')
    space.className = part.explorerChipsRoom.slice(1)
    row.classList.add(part.explorerChipsRow.slice(1))
    // As the row's own chips set them: where its name starts, less its arrow, icon and gaps.
    row.style.setProperty('--oe-indent', `${row.firstElementChild.getBoundingClientRect().width}px`)
    row.style.width = width
    end.before(space)
    chips.className = part.explorerChips.slice(1)
    pill.className = part.statusPill.slice(1) + ' small'
    glyph.className = 'codicon codicon-warning'
    label.className = part.statusPillLabel.slice(1)
    label.textContent = word
    pill.append(glyph, label)
    chips.append(pill)
    end.append(chips)
    const box = row.getBoundingClientRect(), shown = pill.getBoundingClientRect(), mark = glyph.getBoundingClientRect()
    // The word's box holds the gap before it, which its text is indented by.
    const range = row.ownerDocument.createRange()
    range.selectNodeContents(label)
    const letters = range.getBoundingClientRect(), wordBox = label.getBoundingClientRect(), whole = mark.left >= Math.max(box.left, shown.left) - 0.5 && mark.right <= Math.min(box.right, shown.right) + 0.5
    const state = shown.top >= box.bottom || shown.bottom <= box.top ? 'gone' : !whole ? 'slice' : wordBox.width <= parseFloat(getComputedStyle(label).textIndent) + 1 ? 'glyph'
      : letters.right <= Math.min(wordBox.right, box.right) + 0.5 ? 'word' : 'slice'
    chips.remove()
    space.remove()
    row.classList.remove(part.explorerChipsRow.slice(1))
    row.style.removeProperty('--oe-indent')
    row.style.width = ''
    return state
  }), part)
  expect(chipFit).toEqual(['word', 'glyph', 'gone'])
  await pane.evaluate(element => { element.style.width = '' })
  expect(narrow).toMatchObject({ whole: false, capped: true, dotInside: true })
  exact(narrow)
  expect(narrow.room, JSON.stringify(narrow)).toBeLessThan(narrow.rule)
  expect(narrow.shown).toBeCloseTo(narrow.limit, 0)
  expect(narrow.label, JSON.stringify(narrow)).toBeCloseTo(narrow.kept, 0)
  if (wasExpanded === 'false') { await select('server-a', 'Server Objects'); await press('ArrowLeft', 'Server Objects') }
  await page.screenshot({ path: resolve('artifacts', 'explorer-visuals.png') })
  console.log('Object Explorer checks: 30 px server rows with version, login, connection dot and active-query glyph, muted item counts, the environment tag\'s slot, the footer\'s freshness, the Filter loaded objects box by keyboard and from the palette, the search band\'s splitter, and compact search popovers at 160–420 px with keyboard focus, outside dismissal and combined type filters, and the Search Objects tab\'s hits walked by click, arrows, Enter and double-click with focus kept in the list.')

  // 11. Disconnecting a server while one of its folders streams cancels the load and removes its rows.
  await setStub({ tables: 120_000, pageDelayMs: 250 })
  await select('server-a', 'Databases', 'AppData')
  await press('ArrowRight', 'AppData')
  await reload('server-a', 'Databases', 'AppData', 'Tables')
  await expect(tree()).toHaveAttribute('aria-busy', 'true')
  await expect.poll(async () => (await stubCalls()).at(-1)?.cursor ?? '').toMatch(/^v1\.tables\./)
  // While Tables streams above them, keys keep the selected row in view, though each page that lands moves the rows
  // below it. The key goes to the tree and the check runs before the next frame, when a page waits to be drawn.
  await expect(tree()).toBeFocused()
  await press('End')
  const outOfView = []
  for (let step = 0; step < 20; step++) {
    await page.waitForTimeout(160)
    const shown = await page.evaluate(async () => {
      const tree = document.querySelector('[data-explorer-tree]')
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', bubbles: true, cancelable: true }))
      // React renders the selection in a microtask after the event.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      const row = document.getElementById(tree.getAttribute('aria-activedescendant')), box = tree.getBoundingClientRect(), rect = row.getBoundingClientRect()
      return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 ? '' : `${row.textContent} at ${Math.round(rect.top - box.top)} px`
    })
    if (shown) outOfView.push(shown)
  }
  expect(outOfView).toEqual([])
  await expect(tree()).toHaveAttribute('aria-busy', 'true')
  await press('Home', 'server-a')
  const cancelledBefore = (await cancels()).length
  const tabsBeforeDisconnect = await tabs().count()
  await (await openExplorerMenu()).getByRole('menuitem', { name: 'Disconnect', exact: true }).click()
  const disconnectA = page.getByRole('dialog', { name: 'Disconnect server-a?', exact: true })
  await expect(disconnectA).toBeVisible()
  await expect(disconnectA.getByRole('list', { name: 'Affected query tabs', exact: true })).toContainText(serverAQuery)
  await disconnectA.getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
  await expect(disconnectA).toHaveCount(0)
  await expect(tabs()).toHaveCount(tabsBeforeDisconnect)
  await expect(serverRows(page)).toHaveCount(2)
  const disconnected = serverRows(page).filter({ hasText: 'server-a' })
  await expect(disconnected).toHaveAttribute('aria-label', 'server-a (Disconnected)')
  await expect(disconnected).not.toHaveAttribute('aria-expanded')
  const disconnectedMenu = await openExplorerMenu()
  await expect(disconnectedMenu.getByRole('menuitem', { name: 'Reconnect…', exact: true })).toBeEnabled()
  await disconnectedMenu.getByRole('menuitem', { name: 'Remove from Explorer', exact: true }).click()
  // Removing the already-disconnected root needs no tab/session preflight; Keep Tabs retained its target offscreen.
  await expect(page.getByRole('dialog', { name: 'Disconnect server-a?', exact: true })).toHaveCount(0)
  await expect(tabs()).toHaveCount(tabsBeforeDisconnect)
  await expect(serverRows(page)).toHaveCount(1)
  await expect(explorerLabel(serverRows(page))).toHaveText('server-b')
  await expect.poll(async () => (await cancels()).length).toBeGreaterThan(cancelledBefore)
  await setStub({ pageDelayMs: 0 })
  console.log('Object Explorer checks: Disconnect during streaming cancels the load, retains a collapsed root, and removes it only explicitly.')

  // 12. Robustness: 200 quick expansions and collapses, then a rendering fault and Reload.
  await select('server-b', 'Databases')
  for (let round = 0; round < 100; round++) { await page.keyboard.press('NumpadAdd'); await page.keyboard.press('NumpadSubtract') }
  await press('NumpadAdd', 'Databases')
  await expect(await explorerRow(page, 'server-b', 'Databases', 'AppData')).toBeVisible()
  await expect(tree()).toBeFocused()
  await page.evaluate(() => window.__variaTestExplorerFault())
  await expect(page.getByText('Object Explorer stopped because of a rendering error.')).toBeVisible()
  // Focus went with the tree to the Reload button, and after Reload to the new tree, which repeats no old announcement.
  await expect(page.getByRole('button', { name: 'Reload Object Explorer', exact: true })).toBeFocused()
  // Copy details puts the fault and where it happened on the clipboard, through main, and says so.
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await explorerFault(page).getByRole('button', { name: 'Copy details', exact: true }).click()
  await expect(copyOutcome(explorerFault(page))).toHaveText('Details copied.')
  await expect.poll(clipboard).toContain('Message: Object Explorer stopped because of a rendering error.')
  expect(await clipboard()).toContain('Object Explorer test fault.')
  expect(await clipboard()).toContain('Component stack:')
  await page.getByRole('button', { name: 'Reload Object Explorer', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(await explorerRow(page, 'server-b')).toHaveAttribute('aria-expanded', 'true')
  await expect(tree()).toBeFocused()
  await page.waitForTimeout(900)
  await expect(liveRegion()).toHaveText('')
  await setStub({ tables: 3 })
  await expandExplorerPath(page, 'server-b', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns')
  await select('server-b', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns', 'Id')
  for (const mode of ['dark', 'light']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await page.screenshot({ path: resolve('artifacts', `explorer-${mode}.png`) })
  }
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  // Forced colors (Windows contrast themes): the focused selection's outline and chevron take the system's selection
  // text colour, so focus shows on any Highlight colour.
  await tree().focus()
  await page.emulateMedia({ forcedColors: 'active' })
  const forced = await page.evaluate(part => {
    const row = document.querySelector(part.explorerTree + ' [role="treeitem"][aria-selected="true"]'), style = getComputedStyle(row)
    return { text: style.color, outline: style.outlineColor, width: style.outlineWidth, twistie: getComputedStyle(row.querySelector(part.explorerTwistie)).color, icon: getComputedStyle(row.querySelector(part.explorerIcon)).color }
  }, part)
  await page.emulateMedia({ forcedColors: null })
  expect(forced).toEqual({ text: forced.text, outline: forced.text, width: '2px', twistie: forced.text, icon: forced.text })
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1024, 768) })
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)
  const layout = await page.evaluate(part => {
    const toolbar = document.querySelector(part.explorerToolbar).getBoundingClientRect()
    const rows = [...document.querySelectorAll(part.explorerTree + ' [role="treeitem"]')].filter(row => !row.matches(part.explorerSyntheticRow)).map(row => {
      const icon = row.querySelector(part.explorerIcon).getBoundingClientRect(), label = row.querySelector(part.explorerLabel).getBoundingClientRect()
      return Math.abs((icon.top + icon.bottom) / 2 - (label.top + label.bottom) / 2)
    })
    // A single-line row's sublabel only takes the space its label leaves, so a label is never cut short while its sublabel still shows.
    const clipped = [...document.querySelectorAll(part.explorerTree + ' [role="treeitem"]')].filter(row => {
      const label = row.querySelector(part.explorerLabel), sublabel = row.querySelector(part.explorerSublabel)
      return label && sublabel && label.parentElement === sublabel.parentElement && sublabel.getBoundingClientRect().width > 0 && label.scrollWidth > label.clientWidth
    }).map(row => row.getAttribute('aria-label'))
    // Horizontal seam alignment across the dock splitter: Row 1 (.explorer-header) matches Document Tabs; Row 2 (.object-search-bar) matches QueryBar.
    const seams = {
      header: Math.round(document.querySelector(part.explorerHeader).getBoundingClientRect().height),
      tabs: Math.round(document.querySelector(part.documentTabs).getBoundingClientRect().height),
      searchBar: Math.round(document.querySelector(part.explorerSearchBar).getBoundingClientRect().height),
      queryBar: Math.round(document.querySelector(part.queryBar).getBoundingClientRect().height)
    }
    return { toolbar: { left: toolbar.left, right: toolbar.right, top: toolbar.top, bottom: toolbar.bottom }, width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, offsets: rows, clipped, seams }
  }, part)
  expect(layout.toolbar.left).toBeGreaterThanOrEqual(0)
  expect(layout.toolbar.right).toBeLessThanOrEqual(layout.width)
  expect(layout.toolbar.bottom).toBeLessThanOrEqual(layout.height)
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width)
  expect(layout.scrollHeight).toBeLessThanOrEqual(layout.height)
  expect(layout.offsets.length).toBeGreaterThan(5)
  expect(Math.max(...layout.offsets)).toBeLessThanOrEqual(1)
  expect(layout.clipped).toEqual([])
  expect(layout.seams.header).toBe(layout.seams.tabs)
  expect(layout.seams.searchBar).toBe(layout.seams.queryBar)
  for (const name of ['Connect Object Explorer', 'Refresh', 'Collapse All']) await expect(toolbarButton(name)).toBeInViewport()
  for (const name of ['Filter Settings', 'Group by Schema']) await expect(filterButton(name)).toBeInViewport()
  await expect((await explorerRow(page, 'server-b', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns', 'Id')).locator(part.explorerPkBadge)).toHaveText('PK')
  await page.screenshot({ path: resolve('artifacts', 'explorer-1024.png') })
  // Drag the dock to its minimum (200 px), where the header stays on one flush row with its title, three primary tools and ⋯ menu reachable.
  const explorerPane = page.locator(part.explorerPane), paneMenu = paneMenuButton(page, 'explorer')
  const explorerTitle = explorerPane.getByText('Object Explorer', { exact: true })
  const explorerWidth = async () => Math.round((await explorerPane.boundingBox()).width)
  const sash = page.locator(part.workbench).locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash:not(.dv-disabled)').first()
  const resizeExplorer = async width => {
    const box = await sash.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2
    const delta = width - await explorerWidth()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + Math.sign(delta), y)
    await page.mouse.move(x + delta + Math.sign(delta), y, { steps: 5 })
    await page.mouse.up()
  }
  // A folder's item count shows whole or not at all, however deep the folder is, and no row makes the tree scroll sideways.
  // The name is whole, or takes the row to its end.
  const columnsPath = ['server-b', 'Databases', 'AppData', 'Tables', 'dbo.Orders', 'Columns']
  const countFit = async digits => (await explorerRow(page, ...columnsPath)).evaluate((row, { part, digits }) => {
    const count = row.querySelector(part.explorerCount), tree = row.closest(part.explorerTree), listed = count.textContent
    count.textContent = digits
    const fits = [...tree.querySelectorAll(part.explorerCount)].map(item => {
      const box = item.getBoundingClientRect(), own = item.closest('[role="treeitem"]').getBoundingClientRect()
      return box.top >= own.bottom ? 'hidden' : box.bottom <= own.bottom && box.right <= tree.getBoundingClientRect().left + tree.clientLeft + tree.clientWidth ? 'whole' : 'cut'
    })
    const box = count.getBoundingClientRect(), label = row.querySelector(part.explorerLabel)
    const result = { count: box.top >= row.getBoundingClientRect().bottom ? 'hidden' : 'whole', cut: fits.filter(fit => fit === 'cut').length, name: label.scrollWidth <= label.clientWidth || row.getBoundingClientRect().right - label.getBoundingClientRect().right < 12, sideways: tree.scrollWidth > tree.clientWidth }
    count.textContent = listed
    return result
  }, { part, digits })
  for (const digits of ['2', '13']) expect(await countFit(digits)).toEqual({ count: 'whole', cut: 0, name: true, sideways: false })
  const originalWidth = await explorerWidth()
  await resizeExplorer(180)
  await expect.poll(explorerWidth).toBe(200)
  for (const digits of ['2', '13']) expect(await countFit(digits)).toEqual({ count: 'hidden', cut: 0, name: true, sideways: false })
  const paneBox = await explorerPane.boundingBox(), titleBox = await explorerTitle.boundingBox(), moveMenu = await paneMenu.boundingBox()
  const headerHeight = Math.round((await page.locator(part.explorerHeader).boundingBox()).height)
  const toolBoxes = await explorerToolbar(page).getByRole('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()))
  expect(toolBoxes).toHaveLength(3)
  expect(headerHeight).toBe(layout.seams.tabs)
  expect(await explorerTitle.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true)
  expect(titleBox.y).toBeLessThan(moveMenu.y + moveMenu.height)
  expect(toolBoxes.every(tool => tool.x >= paneBox.x && tool.right <= moveMenu.x + 1 && tool.y < moveMenu.y + moveMenu.height)).toBe(true)
  expect(moveMenu.x + moveMenu.width).toBeLessThanOrEqual(paneBox.x + paneBox.width)
  await paneMenu.click()
  await expect(paneMenu).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(paneMenu).toHaveAttribute('aria-expanded', 'false')
  await toolbarButton('Collapse All').click()
  await resizeExplorer(360)
  await expect.poll(explorerWidth).toBeGreaterThanOrEqual(350)
  const wideToolbar = await explorerToolbar(page).boundingBox(), wideMenu = await paneMenu.boundingBox()
  expect(wideToolbar.y).toBeLessThan(wideMenu.y + wideMenu.height)
  expect(wideToolbar.x + wideToolbar.width).toBeLessThanOrEqual(wideMenu.x)
  if (originalWidth !== await explorerWidth()) await resizeExplorer(originalWidth)
  // Disconnect-and-remove of the last server leaves focus in the pane, on the empty state's Connect button.
  await select('server-b')
  await page.keyboard.press('Shift+F10')
  const serverMenu = menu('Object Explorer')
  await expect(serverMenu.getByRole('menuitem', { name: 'Connect…', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(serverMenu.getByRole('menuitem', { name: 'Disconnect', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(serverMenu.getByRole('menuitem', { name: 'Disconnect and Remove from Explorer', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  const disconnectB = page.getByRole('dialog', { name: 'Disconnect server-b?', exact: true })
  await expect(disconnectB).toBeVisible()
  await expect(disconnectB.getByRole('list', { name: 'Affected query tabs', exact: true })).toContainText(serverBQuery)
  await disconnectB.getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
  await expect(disconnectB).toHaveCount(0)
  await expect(tabs()).toHaveCount(tabsBeforeDisconnect)
  await expect(serverRows(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Connect to server', exact: true })).toBeFocused()
  expect(failures).toEqual([])
  console.log('Object Explorer checks: 200 quick toggles, a rendering fault reloaded with focus kept, Dark and Light screenshots, the toolbar and rows at 1024×768, and focus after the last server goes.')

  // 13. Pinned server headers, overflow jumps and following query tabs.
  await setStub({ tables: 100 })
  const pinQueries = []
  for (const server of ['pin-a', 'pin-b', 'pin-c', 'pin-d', 'pin-e', 'pin-f']) {
    await connect(server)
    pinQueries.push(await activeDocumentName(page))
  }
  const setFollow = async value => {
    const result = await page.evaluate(value => window.varia.updateSettings({ 'objectExplorer.followActiveQuery': value }), value)
    expect(result.ok).toBe(true)
  }
  await expect(page.getByRole('checkbox', { name: 'Follow active query', exact: true })).toHaveCount(0)
  await selectOpenDocument(page, pinQueries[2])
  const anchor = await explorerRow(page, 'pin-c')
  const middle = await anchor.evaluate(row => {
    const tree = row.closest('[role="tree"]')
    return Math.round(row.getBoundingClientRect().top - tree.getBoundingClientRect().top + tree.scrollTop) + 260
  })
  await expandExplorerPath(page, 'pin-c', 'Databases', 'AppData', 'Tables')
  await idle()
  // Pinning must never move the native viewport, change the thumb's range, or reverse a content row's motion. Sample
  // individual pixels in both directions, including the old 30 px threshold and the first overflow transition.
  const scrollGeometry = () => tree().evaluate(async element => {
    await new Promise(resolve => requestAnimationFrame(resolve))
    const box = element.getBoundingClientRect(), row = element.ownerDocument.getElementById(element.getAttribute('aria-activedescendant'))
    return { top: element.scrollTop, x: box.x, y: box.y, width: element.clientWidth, height: element.clientHeight, scrollHeight: element.scrollHeight,
      gutter: element.offsetWidth - element.clientWidth, row: row.id, rowY: row.getBoundingClientRect().y }
  })
  const sampleScroll = async top => {
    await tree().evaluate((element, top) => { element.scrollTop = top; element.dispatchEvent(new Event('scroll')) }, top)
    return scrollGeometry()
  }
  const fixed = await sampleScroll(0)
  const checkGeometry = sample => {
    for (const key of ['x', 'y', 'width', 'height', 'scrollHeight', 'gutter', 'row']) expect(sample[key], `fixed scroll geometry: ${key}`).toBe(fixed[key])
    expect(sample.rowY + sample.top).toBeCloseTo(fixed.rowY + fixed.top, 4)
  }
  const thirdTop = middle - 260, end = fixed.scrollHeight - fixed.height
  const thresholds = [0, 1, 43, 44, 45, thirdTop - 88, thirdTop - 110, end - 44, end]
  const positions = [...new Set(thresholds.flatMap(top => [top - 1, top - 0.5, top, top + 0.5, top + 1]).filter(top => top >= 0 && top <= end))].sort((a, b) => a - b)
  for (const top of [...positions, ...positions.toReversed()]) checkGeometry(await sampleScroll(top))
  await sampleScroll(43)
  const scrollBox = await tree().boundingBox()
  await page.mouse.move(scrollBox.x + 40, scrollBox.y + scrollBox.height / 2)
  await page.mouse.wheel(0, 4)
  await expect.poll(async () => (await scrollGeometry()).top).toBeGreaterThan(43)
  checkGeometry(await scrollGeometry())
  await page.mouse.wheel(0, -4)
  await expect.poll(async () => (await scrollGeometry()).top).toBeLessThan(47)
  checkGeometry(await scrollGeometry())
  // The pinned overlay ends before the native gutter, so the same thumb remains under the pointer throughout a drag.
  await sampleScroll(0)
  expect(fixed.gutter).toBeGreaterThan(0)
  const dragX = fixed.x + fixed.width + fixed.gutter / 2, dragY = fixed.y + fixed.gutter + 10
  let draggedTo = 0
  await page.mouse.move(dragX, dragY)
  await page.mouse.down()
  try {
    for (const delta of [4, 8, 12, 16, 12, 8, 4, 0]) {
      await page.mouse.move(dragX, dragY + delta)
      const sample = await scrollGeometry()
      draggedTo = Math.max(draggedTo, sample.top)
      checkGeometry(sample)
    }
  } finally { await page.mouse.up() }
  // Assert a real drag moved the thumb, rather than merely checking a tree that never scrolled.
  expect(draggedTo).toBeGreaterThan(44)
  const scrollToMiddle = () => tree().evaluate((element, top) => { element.scrollTop = top }, middle)
  await scrollToMiddle()
  const upper = page.getByRole('group', { name: 'Servers above', exact: true })
  const lower = page.getByRole('group', { name: 'Servers below', exact: true })
  await expect(upper.getByRole('button', { name: /^Jump to/ })).toHaveCount(2)
  await expect(lower.getByRole('button', { name: /^Jump to/ })).toHaveCount(2)
  for (const band of [upper, lower]) {
    const box = await band.boundingBox()
    expect(box.x + box.width).toBeLessThanOrEqual(fixed.x + fixed.width)
    expect(box.y + box.height).toBeLessThanOrEqual(fixed.y + fixed.height)
  }
  const beforePinnedWheel = await scrollGeometry()
  await upper.getByRole('button', { name: /^Jump to pin-c/ }).hover()
  await page.mouse.wheel(0, 4)
  await expect.poll(async () => (await scrollGeometry()).top).toBeGreaterThan(beforePinnedWheel.top)
  checkGeometry(await scrollGeometry())
  await scrollToMiddle()
  await page.screenshot({ path: resolve('artifacts', 'explorer-pins-stacked.png') })
  const setPins = async (top, bottom) => {
    const result = await page.evaluate(({ top, bottom }) => window.varia.updateSettings({ 'objectExplorer.pinnedServerHeadersTop': top, 'objectExplorer.pinnedServerHeadersBottom': bottom }), { top, bottom })
    expect(result.ok).toBe(true)
  }
  await setPins(0, 0)
  await expect(upper).toHaveCount(0)
  await expect(lower).toHaveCount(0)
  checkGeometry(await scrollGeometry())
  await setPins(2, 2)
  await expect(upper.getByRole('button', { name: /^Jump to/ })).toHaveCount(2)
  await expect(lower.getByRole('button', { name: /^Jump to/ })).toHaveCount(2)
  checkGeometry(await scrollGeometry())
  // Sticky shortcuts keep the full canonical server menu, including when their real rows are offscreen. Commands
  // must use the shortcut's server instead of the selected tree row, and opening/closing a menu must not jump there.
  const canonicalServer = await revealExplorerRow(page, 'pin-c')
  await canonicalServer.click({ button: 'right' })
  const fullServerMenu = await menuItemNames(menu('Object Explorer'))
  const disabledServerItems = await menuItemNames(menu('Object Explorer'), { disabled: true })
  await page.keyboard.press('Escape')
  await scrollToMiddle()
  await expect(upper.getByRole('button', { name: /1 more above/ })).toBeVisible()
  await expect(lower.getByRole('button', { name: /1 more below/ })).toBeVisible()
  const checkPinnedMenu = async (button, server, keyboard, restore, overflow) => {
    const before = await tree().evaluate(element => element.scrollTop)
    if (keyboard) { await button.focus(); await page.keyboard.press('Shift+F10') }
    else await button.click({ button: 'right' })
    await expect(menu('Object Explorer')).toBeVisible()
    expect(await menuItemNames(menu('Object Explorer'))).toEqual(fullServerMenu)
    // Move Up and Move Down follow the shortcut's own server (pin-a is first, pin-f last), not the selected row.
    const moves = ['Move Up', 'Move Down']
    const disabled = await menuItemNames(menu('Object Explorer'), { disabled: true })
    expect(disabled.filter(name => !moves.includes(name))).toEqual(disabledServerItems.filter(name => !moves.includes(name)))
    expect(disabled.filter(name => moves.includes(name))).toEqual(server === 'pin-a' ? ['Move Up'] : server === 'pin-f' ? ['Move Down'] : [])
    if (overflow) await expect(overflow).toBeHidden()
    if (keyboard && overflow) {
      const invoker = await restore.boundingBox(), opened = await menu('Object Explorer').boundingBox()
      // The menu can flip or scroll to fit, but remains adjacent to its visible invoker rather than the hidden entry.
      const distance = Math.min(Math.abs(opened.y - invoker.y - invoker.height), Math.abs(opened.y + opened.height - invoker.y))
      expect(distance).toBeLessThanOrEqual(2)
    }
    await menu('Object Explorer').getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
    await expect.poll(clipboard).toBe(server)
    await expect(restore).toBeFocused()
    expect(await tree().evaluate(element => element.scrollTop)).toBe(before)
  }
  for (const band of [upper, lower]) {
    const button = band.getByRole('button', { name: /^Jump to/ }).first()
    const server = (await button.getAttribute('aria-label')).match(/^Jump to (pin-[a-f])\b/)[1]
    for (const keyboard of [false, true]) await checkPinnedMenu(button, server, keyboard, button)
  }
  // Four pending servers used to leave a partial third shortcut above "2 more below" if a wheel step or scrollbar
  // drag stopped mid-rollover. Check the actual button rectangles, not only which shortcuts are in the DOM.
  await tree().evaluate(element => { element.parentElement.style.flex = 'none'; element.parentElement.style.height = '360px' })
  await expect.poll(() => tree().evaluate(element => element.clientHeight)).toBe(360)
  const bottomRollover = thirdTop + 44 - 360 + 88
  for (const top of [bottomRollover - 11, bottomRollover, bottomRollover + 11, bottomRollover, bottomRollover - 11]) {
    await sampleScroll(top)
    await expect(lower.getByRole('button', { name: /^Jump to/ })).toHaveCount(2)
    await expect(lower.getByRole('button', { name: /2 more below/ })).toBeVisible()
    const shape = await lower.evaluate(band => {
      const box = band.getBoundingClientRect()
      return { height: box.height, buttons: [...band.querySelectorAll('button')].map(button => {
        const row = button.getBoundingClientRect()
        return { top: row.top - box.top, height: row.height, bottom: row.bottom - box.top }
      }) }
    })
    expect(shape).toEqual({ height: 110, buttons: [{ top: 0, height: 44, bottom: 44 }, { top: 44, height: 44, bottom: 88 }, { top: 88, height: 22, bottom: 110 }] })
    expect(await tree().evaluate(element => element.clientHeight)).toBe(360)
  }
  await lower.screenshot({ path: resolve('artifacts', 'explorer-pins-bottom-whole-rows.png') })
  await tree().evaluate(element => { element.parentElement.style.removeProperty('flex'); element.parentElement.style.removeProperty('height') })
  await expect.poll(() => tree().evaluate(element => element.clientHeight)).toBe(fixed.height)
  await scrollToMiddle()
  const moreAbove = upper.getByRole('button', { name: /1 more above/ })
  const aboveMenu = menu('More servers above')
  const openAbove = async () => {
    await moreAbove.focus()
    await page.keyboard.press('Enter')
    await expect(aboveMenu.getByRole('menuitem', { name: /^Jump to pin-a/ })).toBeFocused()
    // The list hangs from the row that opened it, over the pinned servers.
    const [row, list] = [await moreAbove.boundingBox(), await aboveMenu.boundingBox()]
    expect(Math.abs(list.y - (row.y + row.height))).toBeLessThanOrEqual(1)
  }
  for (const keyboard of [false, true]) {
    await openAbove()
    await checkPinnedMenu(aboveMenu.getByRole('menuitem', { name: /^Jump to pin-a/ }), 'pin-a', keyboard, moreAbove, aboveMenu)
    const moreBelow = lower.getByRole('button', { name: /1 more below/ })
    await moreBelow.click()
    const belowMenu = menu('More servers below')
    await checkPinnedMenu(belowMenu.getByRole('menuitem', { name: /^Jump to pin-f/ }), 'pin-f', keyboard, moreBelow, belowMenu)
  }
  await openAbove()
  await page.keyboard.press('Shift+Tab')
  await expect(aboveMenu).toBeHidden()
  await openAbove()
  await page.keyboard.press('Escape')
  await expect(moreAbove).toBeFocused()
  await openAbove()
  const wheelTreeToStart = async () => {
    const box = await tree().boundingBox()
    await page.mouse.move(box.x + 20, box.y + box.height - 20)
    await page.mouse.wheel(0, -20_000)
    await expect(upper).toHaveCount(0)
  }
  await wheelTreeToStart()
  await expect(tree()).toBeFocused()
  await scrollToMiddle()
  await expect(moreAbove).toBeVisible()
  await lower.getByRole('button', { name: /1 more below/ }).click()
  await menu('More servers below').getByRole('menuitem', { name: /^Jump to pin-f/ }).click()
  await expect(await explorerRow(page, 'pin-f')).toBeInViewport({ ratio: 1 })
  await expect(tree()).toBeFocused()
  const selectionBeforeFollow = await tree().getAttribute('aria-activedescendant')
  await selectOpenDocument(page, pinQueries[0])
  await expect(await explorerRow(page, 'pin-a')).toBeInViewport({ ratio: 1 })
  await expect(tree()).toHaveAttribute('aria-activedescendant', selectionBeforeFollow)
  await expect(tree()).not.toBeFocused()
  await setFollow(false)
  await scrollToMiddle()
  await expect(moreAbove).toBeVisible()
  await selectOpenDocument(page, pinQueries[5])
  expect(await tree().evaluate(element => element.scrollTop)).toBe(middle)
  await setFollow(true)

  // A streamed page can insert rows above the server after a tab switch. Hold each page so the jump and the scroll
  // away both happen while a load can still move the server.
  await selectOpenDocument(page, pinQueries[2])
  await setStub({ tables: 300, pageSize: 80, holdTablePages: true })
  await reload('pin-c', 'Databases', 'AppData', 'Tables')
  const heldPage = () => application.evaluate(() => {
    const stub = globalThis.variaStub
    return stub.calls.findLast(call => call.method === 'explorer.children' && stub.held.has(call.params.requestId))?.params.cursor ?? ''
  })
  await expect.poll(heldPage).toMatch(/^v1\.tables\./)
  const firstHeldPage = await heldPage()
  await selectOpenDocument(page, pinQueries[5])
  const followedServer = await explorerRow(page, 'pin-f')
  await expect(followedServer).toBeInViewport({ ratio: 1 })
  await application.evaluate(() => globalThis.variaStub.release())
  await expect.poll(heldPage).toMatch(/^v1\.tables\.p160$/)
  expect(await heldPage()).not.toBe(firstHeldPage)
  await expect(followedServer).toBeInViewport({ ratio: 1 })
  await wheelTreeToStart()
  await application.evaluate(() => { globalThis.variaStub.holdTablePages = false; globalThis.variaStub.release() })
  await idle()
  expect(await tree().evaluate(element => element.scrollTop)).toBe(0)
  // Resize the pane with both settings at their maximum: the compact overflow bands still leave a full row usable,
  // and Page Down, End and Home reveal the selected real row rather than leaving it underneath an overlay.
  await setPins(10, 10)
  await tree().evaluate(element => { element.parentElement.style.flex = 'none'; element.parentElement.style.height = '100px' })
  await expect.poll(() => tree().evaluate(element => element.clientHeight)).toBe(100)
  await sampleScroll(middle)
  const compact = await tree().evaluate(element => {
    const style = getComputedStyle(element)
    return { height: element.clientHeight, visible: element.clientHeight - parseFloat(style.scrollPaddingTop) - parseFloat(style.scrollPaddingBottom) }
  })
  expect(compact.visible).toBeGreaterThanOrEqual(30)
  await expect(upper.getByRole('button', { name: /more above/ })).toBeVisible()
  await expect(lower.getByRole('button', { name: /more below/ })).toBeVisible()
  await tree().focus()
  for (const key of ['End', 'Home', 'PageDown', 'PageUp']) {
    await press(key)
    await expect.poll(activeInView).toBe(true)
  }
  await tree().evaluate(element => { element.parentElement.style.removeProperty('flex'); element.parentElement.style.removeProperty('height') })
  await expect.poll(() => tree().evaluate(element => element.clientHeight)).toBe(fixed.height)
  await setPins(2, 2)
  await sampleScroll(0)
  console.log('Object Explorer checks: continuous pinning in both directions, fixed geometry with wheel and native scrollbar dragging, overflow focus recovery, and following a query through streamed pages until the user scrolls.')

  // 13b. Dragging a server past the last row drops it last, as its line shows; leaving the tree drops nothing.
  // Collapse All leaves servers open on their folders; Left collapses each server, Down moves to the next.
  await toolbarButton('Collapse All').click()
  await tree().focus()
  await press('Home', 'pin-a')
  for (let server = 0; server < 6; server++) { await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowDown') }
  await expect(serverRows(page).and(page.locator('[aria-expanded="true"]'))).toHaveCount(0)
  const serverOrder = async () => (await serverRows(page).evaluateAll(rows => rows.map(row => [Number(row.getAttribute('aria-posinset')), row.getAttribute('aria-label')])))
    .sort((a, b) => a[0] - b[0]).map(([, label]) => label.split(' ')[0])
  // Playwright's mouse drags in the sandboxed Windows window reach the page with dragenter but no dragover, so the drag is
  // the platform's events dispatched where the pointer would be: hit-tested at each point, with dragenter and dragleave
  // between elements, and a drop where the last dragover was accepted (in the dock panel, always). Held (release false),
  // the line can be read; dragStep moves it on (onTree: over the tree element itself, as on its scrollbar).
  const dragStep = (clientY, onTree = false) => tree().evaluate((tree, [clientY, onTree]) => {
    const drag = window.__variaServerDrag, at = more => ({ clientX: drag.x, clientY, bubbles: true, cancelable: true, dataTransfer: drag.dataTransfer, ...more })
    const target = onTree ? tree : tree.ownerDocument.elementFromPoint(drag.x, clientY) ?? tree.ownerDocument.body
    if (target !== drag.over) {
      target.dispatchEvent(new DragEvent('dragenter', at({ relatedTarget: drag.over })))
      drag.over.dispatchEvent(new DragEvent('dragleave', at({ relatedTarget: target })))
      drag.over = target
    }
    drag.accepted = !target.dispatchEvent(new DragEvent('dragover', at()))
    drag.y = clientY
  }, [clientY, onTree])
  const dragServer = async (name, toY, release = true) => {
    const row = await explorerRow(page, name), box = await row.boundingBox(), x = box.x + 40, y = box.y + box.height / 2
    await row.evaluate((row, [x, y]) => {
      const dataTransfer = new DataTransfer()
      row.dispatchEvent(new DragEvent('dragstart', { clientX: x, clientY: y, bubbles: true, cancelable: true, dataTransfer }))
      window.__variaServerDrag = { row, over: row, accepted: false, dataTransfer, x, y }
    }, [x, y])
    for (let step = 1; step <= 12; step++) await dragStep(y + (toY - y) * step / 12)
    if (release) await releaseServer()
  }
  // A move the release should not have made shows after the explorer's next frame.
  const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const releaseServer = () => page.evaluate(() => {
    const { row, over, accepted, dataTransfer, x, y } = window.__variaServerDrag, at = { clientX: x, clientY: y, bubbles: true, cancelable: true, dataTransfer }
    if (accepted) over.dispatchEvent(new DragEvent('drop', at))
    row.dispatchEvent(new DragEvent('dragend', at))
    delete window.__variaServerDrag
  })
  const servers = ['pin-a', 'pin-b', 'pin-c', 'pin-d', 'pin-e', 'pin-f']
  await expect.poll(serverOrder).toEqual(servers)
  const lastBox = await (await explorerRow(page, 'pin-f')).boundingBox(), treeBox = await tree().boundingBox()
  expect(lastBox.y + lastBox.height + 60).toBeLessThan(treeBox.y + treeBox.height)
  await dragServer('pin-a', lastBox.y + lastBox.height + 40, false)
  await expect(explorerDropLine(page)).toHaveCount(1)
  await expect(explorerDropLine(page)).toHaveAttribute('aria-label', /^pin-f /)
  await expect(explorerDropLine(page)).toHaveAttribute('data-drop', 'after')
  await releaseServer()
  await expect.poll(serverOrder).toEqual([...servers.slice(1), 'pin-a'])
  await expect(explorerDropLine(page)).toHaveCount(0)
  await dragServer('pin-a', (await (await explorerRow(page, 'pin-b')).boundingBox()).y + 3)
  await expect.poll(serverOrder).toEqual(servers)
  // An expanded last server: the background's line is below its last child, where the server lands, not under its header.
  await (await explorerRow(page, 'pin-f')).click()
  await page.keyboard.press('ArrowRight')
  await expect(await explorerRow(page, 'pin-f')).toHaveAttribute('aria-expanded', 'true')
  // Rows are placed by transform, so the last row is the lowest on screen, not the last in the DOM.
  const lowestRow = () => tree().getByRole('treeitem').evaluateAll(rows => {
    const lowest = rows.reduce((low, row) => row.getBoundingClientRect().bottom > low.getBoundingClientRect().bottom ? row : low), box = lowest.getBoundingClientRect()
    return { level: lowest.getAttribute('aria-level'), label: lowest.getAttribute('aria-label'), y: box.y, height: box.height }
  })
  await expect.poll(async () => (await lowestRow()).level).toBe('2')
  const lastChild = await lowestRow()
  expect(lastChild.y + lastChild.height + 30).toBeLessThan(treeBox.y + treeBox.height)
  await dragServer('pin-a', lastChild.y + lastChild.height + 20, false)
  await expect(explorerDropLine(page)).toHaveCount(1)
  await expect(explorerDropLine(page)).toHaveAttribute('aria-label', lastChild.label)
  await expect(explorerDropLine(page)).toHaveAttribute('data-drop', 'after')
  await releaseServer()
  await expect.poll(serverOrder).toEqual([...servers.slice(1), 'pin-a'])
  await expect(explorerDropLine(page)).toHaveCount(0)
  await dragServer('pin-a', (await (await explorerRow(page, 'pin-b')).boundingBox()).y + 3)
  await expect.poll(serverOrder).toEqual(servers)
  // A tree that fills its pane, scrolled to its end, has no background left: the lower half of its last row drops last.
  await expandExplorerPath(page, 'pin-f', 'Databases', 'AppData', 'Tables')
  await expect.poll(() => tree().evaluate(tree => tree.scrollHeight > tree.clientHeight + 200)).toBe(true)
  await tree().evaluate(tree => { tree.scrollTop = 0 })
  await expect(await explorerRow(page, 'pin-a')).toBeInViewport()
  await dragServer('pin-a', (await (await explorerRow(page, 'pin-b')).boundingBox()).y + 3, false)
  await tree().evaluate(tree => { tree.scrollTop = tree.scrollHeight })
  await expect.poll(() => tree().evaluate(tree => Math.ceil(tree.scrollTop + tree.clientHeight) >= tree.scrollHeight)).toBe(true)
  await expect.poll(async () => { const row = await lowestRow(); return row.y + row.height >= treeBox.y + treeBox.height - 24 }).toBe(true)
  const lowest = await lowestRow()
  await dragStep(lowest.y + lowest.height * 0.75)
  await expect(explorerDropLine(page)).toHaveCount(1)
  await expect(explorerDropLine(page)).toHaveAttribute('aria-label', lowest.label)
  await expect(explorerDropLine(page)).toHaveAttribute('data-drop', 'after')
  await releaseServer()
  await expect(explorerDropLine(page)).toHaveCount(0)
  // The order reads the rendered server rows: back at the top with pin-f closed, all six are on screen.
  await tree().evaluate(tree => { tree.scrollTop = 0 })
  await (await explorerRow(page, 'pin-f')).click()
  await page.keyboard.press('ArrowLeft')
  await expect(await explorerRow(page, 'pin-f')).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(serverOrder).toEqual([...servers.slice(1), 'pin-a'])
  await dragServer('pin-a', (await (await explorerRow(page, 'pin-b')).boundingBox()).y + 3)
  await expect.poll(serverOrder).toEqual(servers)
  // Over the scrollbar beside the rows the tree itself is under the pointer: no line shows there, so releasing moves nothing.
  const pinE = await (await explorerRow(page, 'pin-e')).boundingBox()
  await dragServer('pin-c', pinE.y + pinE.height * 0.75, false)
  await expect(explorerDropLine(page)).toHaveAttribute('aria-label', /^pin-e /)
  await dragStep(pinE.y + pinE.height / 2, true)
  await expect(explorerDropLine(page)).toHaveCount(0)
  await releaseServer()
  await settled()
  expect(await serverOrder()).toEqual(servers)
  // Carried out of the tree, the drag leaves no line behind, and releasing there moves nothing.
  await dragServer('pin-c', treeBox.y - 8, false)
  await expect(explorerDropLine(page)).toHaveCount(0)
  await releaseServer()
  await settled()
  expect(await serverOrder()).toEqual(servers)
  console.log('Object Explorer checks: dragging a server below the last row drops it last, with its line below the last child of an expanded server, and over the lower half of the last row when the tree fills its pane; onto the top half of the first row it drops first; over the scrollbar or out of the tree it shows no line and stays.')

  // 13c. Expanding a row low in the view scrolls its children in as they arrive, as far as keeps the row itself in view.
  await toolbarButton('Collapse All').click()
  await tree().focus()
  await press('Home', 'pin-a')
  for (let server = 0; server < 6; server++) { await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowDown') }
  await expandExplorerPath(page, 'pin-f', 'Databases', 'AppData')
  await select('pin-f', 'Databases', 'AppData', 'Tables')
  const treeTop = (await tree().boundingBox()).y, scrolledFrom = await tree().evaluate(element => element.scrollTop)
  const tablesTop = async () => (await (await explorerRow(page, 'pin-f', 'Databases', 'AppData', 'Tables')).boundingBox()).y - treeTop
  expect(await tablesTop()).toBeGreaterThan(200)
  await press('ArrowRight', 'Tables')
  await expect.poll(() => tree().evaluate(element => element.scrollTop)).toBeGreaterThan(scrolledFrom)
  // Tables ends just under the pinned server headers above it, with its tables below it.
  const above = page.getByRole('group', { name: 'Servers above', exact: true })
  await expect(above).toBeVisible()
  const aboveBottom = async () => { const box = await above.boundingBox(); return box.y + box.height - treeTop }
  await expect.poll(async () => Math.round(await aboveBottom() - await tablesTop())).toBeGreaterThanOrEqual(-22)
  expect(await tablesTop()).toBeGreaterThanOrEqual(Math.floor(await aboveBottom()))
  await expect(explorerRow(page, 'pin-f', 'Databases', 'AppData', 'Tables', 'dbo.table10')).resolves.toBeTruthy()
  console.log('Object Explorer checks: expanding a row low in the view scrolls its children into view and keeps the row in view.')

  // 13d. Auto-expand single children. Stored Procedures lists only System Stored Procedures, which it leaves closed.
  const procedures = ['pin-f', 'Databases', 'AppData', 'Programmability', 'Stored Procedures']
  // pin-f's own query tab is active, whichever an earlier step left, so switching to pin-a's below is a switch.
  await selectOpenDocument(page, pinQueries[5])
  await expandExplorerPath(page, ...procedures.slice(0, -1))
  await selectRevealed(...procedures)
  await press('ArrowRight', 'Stored Procedures')
  await expect(await revealExplorerRow(page, ...procedures, 'System Stored Procedures')).toHaveAttribute('aria-expanded', 'false')
  // A procedure's only folder, Parameters, is walked into and selected, the active descendant following, though it
  // collapses again with nothing in it.
  await setStub({ procedures: 1 })
  await selectRevealed(...procedures)
  await page.keyboard.press('F5')
  await selectRevealed(...procedures, 'dbo.usp_ShipOrders')
  await press('ArrowRight', 'Parameters')
  await expect(await revealExplorerRow(page, ...procedures, 'dbo.usp_ShipOrders')).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(async () => (await active())?.expanded).not.toBe('true')
  await expect(tree()).toBeFocused()
  // Enter expands as Right does.
  await setStub({ procedures: 3 })
  await selectRevealed(...procedures)
  await page.keyboard.press('F5')
  await selectRevealed(...procedures, 'dbo.usp_2')
  await press('Enter', 'Parameters')
  // Switching query tabs while Parameters loads follows the other server, and the walk's end, selected when it arrives,
  // does not scroll the tree back.
  await setStub({ procedures: 2, holdParameters: true })
  await selectRevealed(...procedures)
  await page.keyboard.press('F5')
  await selectRevealed(...procedures, 'dbo.usp_1')
  await page.keyboard.press('ArrowRight')
  const heldParameters = () => application.evaluate(() => { const stub = globalThis.variaStub; return stub.calls.filter(call => call.method === 'explorer.children' && call.params.node.folder === 'parameters').map(call => call.params.requestId).findLast(id => stub.held.has(id)) ?? null })
  await expect.poll(heldParameters).not.toBeNull()
  const expandedAt = await tree().evaluate(element => element.scrollTop)
  await selectOpenDocument(page, pinQueries[0])
  await expect.poll(() => tree().evaluate(element => element.scrollTop)).toBeLessThan(expandedAt)
  const followedTo = await tree().evaluate(async element => { await new Promise(resolve => requestAnimationFrame(resolve)); return element.scrollTop })
  await application.evaluate((_electron, held) => { const stub = globalThis.variaStub; stub.held.get(held)(); stub.held.delete(held) }, await heldParameters())
  await expect.poll(async () => (await active())?.label).toBe('Parameters')
  await expect.poll(() => tree().evaluate(async element => { await new Promise(resolve => requestAnimationFrame(resolve)); return element.scrollTop })).toBe(followedTo)
  // Wheeling the tree while Parameters loads keeps it where the wheel left it too.
  const heldThen = async (ready, act) => {
    await setStub({ procedures: 5, holdParameters: true })
    await selectRevealed(...procedures)
    await page.keyboard.press('F5')
    await selectRevealed(...procedures, ready)
    await page.keyboard.press('ArrowRight')
    await expect.poll(heldParameters).not.toBeNull()
    await act()
    await application.evaluate((_electron, held) => { const stub = globalThis.variaStub; stub.held.get(held)(); stub.held.delete(held) }, await heldParameters())
  }
  let wheeledTo
  await heldThen('dbo.usp_3', async () => {
    const box = await tree().boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const before = await tree().evaluate(element => element.scrollTop)
    // Far enough that Parameters, below, is out of view: a reveal of the walk's end would have to scroll back.
    await page.mouse.wheel(0, -2000)
    await expect.poll(() => tree().evaluate(element => element.scrollTop)).toBeLessThan(before)
    wheeledTo = await tree().evaluate(async element => { await new Promise(resolve => requestAnimationFrame(resolve)); return element.scrollTop })
  })
  await expect.poll(async () => (await active())?.label).toBe('Parameters')
  await expect.poll(() => tree().evaluate(async element => { await new Promise(resolve => requestAnimationFrame(resolve)); return element.scrollTop })).toBe(wheeledTo)
  // Turning the setting off while Parameters loads stops the walk where it is: the procedure stays selected.
  const setAutoExpand = async value => expect((await page.evaluate(value => window.varia.updateSettings({ 'objectExplorer.autoExpandSingleChild': value }), value)).ok).toBe(true)
  // Main sends the change before it answers, and the tree stops the walk as the change commits: the page released next comes after.
  await heldThen('dbo.usp_4', () => setAutoExpand(false))
  await expect.poll(async () => (await active())?.label).toBe('dbo.usp_4')
  await expect.poll(async () => (await revealExplorerRow(page, ...procedures, 'dbo.usp_4', 'Parameters')).getAttribute('aria-expanded')).not.toBe('true')
  expect((await active())?.label).toBe('dbo.usp_4')
  await setAutoExpand(true)
  // A chevron click, a double-click and Numpad + walk on as Right does.
  await setStub({ procedures: 10, holdParameters: false })
  await selectRevealed(...procedures)
  await page.keyboard.press('F5')
  const procedure = name => revealExplorerRow(page, ...procedures, name)
  await (await procedure('dbo.usp_5')).locator(part.explorerTwistie).click()
  await expect.poll(async () => (await active())?.label).toBe('Parameters')
  await (await procedure('dbo.usp_6')).locator(part.explorerRowText).first().dblclick()
  await expect.poll(async () => (await active())?.label).toBe('Parameters')
  await selectRevealed(...procedures, 'dbo.usp_7')
  await press('NumpadAdd', 'Parameters')
  // Clicking the selected row while a chevron's walk waits stops it: the row stays selected.
  // Both rows are found first: the tree changes under a scan while the walk waits.
  await selectRevealed(...procedures, 'dbo.usp_8')
  const [clicked, chevron] = [await procedure('dbo.usp_8'), await procedure('dbo.usp_9')]
  await setStub({ holdParameters: true })
  await chevron.locator(part.explorerTwistie).click()
  await expect.poll(heldParameters).not.toBeNull()
  await clicked.locator(part.explorerRowText).first().click()
  await application.evaluate((_electron, held) => { const stub = globalThis.variaStub; stub.held.get(held)(); stub.held.delete(held) }, await heldParameters())
  await expect.poll(async () => (await revealExplorerRow(page, ...procedures, 'dbo.usp_9', 'Parameters')).getAttribute('aria-expanded')).not.toBe('true')
  expect((await active())?.label).toBe('dbo.usp_8')
  await setStub({ holdParameters: false, procedures: 0 })
  console.log('Object Explorer checks: expanding a folder with one child auto-expands it and selects the end, never a System folder, by Right, Enter, Numpad +, chevron and double-click; switching query tabs or wheeling meanwhile keeps the tree where it was put, and clicking a row or turning the setting off stops it.')

  // 13d. Dragging a server onto a query moves it there, through Change Connection: onto its tab (a card says what the drop
  // will do), onto its editor (the overlay's plate), and with Ctrl over the editor the name goes in at the caret instead.
  // Dropped on a tab strip's empty space, a server opens a new query on it.
  // A fresh window and profile, so the step starts from six connected servers and their queries alone.
  {
    await application.close()
    application = undefined
    env.VARIA_TEST_USER_DATA = await mkdtemp(resolve('artifacts', 'explorer-profile-'))
    await launch()
    await application.evaluate(installExplorerStub, explorerStubData())
    for (const server of ['pin-a', 'pin-b', 'pin-c', 'pin-d', 'pin-e', 'pin-f']) await connect(server)
    const serverOf = () => queryServer(page).evaluate(select => select.selectedOptions[0]?.textContent ?? '')
    // Synthetic drag events with a real DataTransfer, as step 7's fallback: with the Chromium sandbox on Windows, the
    // platform's drag loop does not deliver Playwright's pointer moves as dragover.
    const dragOnto = async (name, to, { ctrl = false, shift = false, card } = {}) => {
      const id = await (await revealExplorerRow(page, name)).getAttribute('id')
      await page.evaluate(({ id, to, ctrl, shift }) => {
        const row = document.getElementById(id), dataTransfer = new DataTransfer()
        const at = { clientX: to.x, clientY: to.y, bubbles: true, cancelable: true, ctrlKey: ctrl, shiftKey: shift, dataTransfer }
        row.dispatchEvent(new DragEvent('dragstart', at))
        const target = document.elementFromPoint(to.x, to.y)
        for (const type of ['dragenter', 'dragover']) target.dispatchEvent(new DragEvent(type, at))
        window.__variaServerDrag = { row, target, at }
      }, { id, to, ctrl, shift })
      if (card) await expect(serverDropCard(page)).toContainText(card)
      await page.evaluate(() => {
        const { row, target, at } = window.__variaServerDrag
        target.dispatchEvent(new DragEvent('drop', at))
        row.dispatchEvent(new DragEvent('dragend', at))
        delete window.__variaServerDrag
      })
      await expect(serverDropCard(page)).toHaveCount(0)
    }
    const centre = async locator => { const box = await locator.boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
    // Only the last server's query stays open, so its tab and the strip's empty space are in view.
    const query = await activeDocumentName(page)
    await activeDocument(page).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close All But This', exact: true }).click()
    await expect(documentTabs(page).getByRole('tab')).toHaveCount(1)
    await expect.poll(serverOf).toContain('pin-f')
    await dragOnto('pin-b', await centre(activeDocument(page)), { card: `Move ${query} to pin-b` })
    await expect.poll(serverOf).toContain('pin-b')
    // The same server is refused: nothing changes, and the card says why.
    await dragOnto('pin-b', await centre(activeDocument(page)), { card: 'already on pin-b' })
    await expect.poll(serverOf).toContain('pin-b')
    const editorPoint = await centre(page.locator(part.activeEditorGroup).locator(part.editorPane).first())
    await dragOnto('pin-c', editorPoint, { card: `Move ${query} to pin-c` })
    await expect.poll(serverOf).toContain('pin-c')
    const before = await queryEditorText(page)
    await dragOnto('pin-d', editorPoint, { ctrl: true, card: 'Insert the name' })
    await expect.poll(() => queryEditorText(page)).toContain('pin-d')
    expect(await serverOf()).toContain('pin-c')
    expect(before).not.toContain('pin-d')
    await page.keyboard.press('Control+Z')
    const strip = await emptyQueryStripPoint(page.locator(part.activeEditorGroup))
    expect(strip).not.toBeNull()
    await dragOnto('pin-e', strip, { card: 'Open a new query on pin-e' })
    await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
    await expect.poll(serverOf).toContain('pin-e')
    console.log('Object Explorer checks: a server dropped on a query tab or its editor moves the query there, the same server is refused, Ctrl inserts the name, and the strip opens a new query.')

    // Several selected servers travel together. On a single-server query they replace its server, making it a multi-server
    // query; Shift with one server keeps the query's own beside it; on a multi-server query the lists merge, and servers
    // it already targets are refused; on the strip a new multi-server query opens.
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await (await revealExplorerRow(page, 'pin-a')).click()
    await (await revealExplorerRow(page, 'pin-b')).click({ modifiers: [mod] })
    await expect(explorerMultiBar(page)).toContainText('2 SQL Servers selected')
    const replaced = await activeDocumentName(page)
    await dragOnto('pin-a', await centre(activeDocument(page)), { card: `Run ${replaced} on 2 servers instead of pin-e` })
    await expect(multiTargetTrigger(page)).toContainText('2 SQL Servers')
    const single = documentTabs(page).getByRole('tab').first()
    await dragOnto('pin-d', await centre(single), { shift: true, card: 'Add pin-d to' })
    await expect.poll(() => activeDocumentName(page)).not.toBe(replaced)
    await expect(multiTargetTrigger(page)).toContainText('2 SQL Servers')
    await dragOnto('pin-a', await centre(activeDocument(page)), { card: 'Add 2 servers to' })
    await expect(multiTargetTrigger(page)).toContainText('4 SQL Servers')
    await dragOnto('pin-a', await centre(activeDocument(page)), { card: 'already targeted' })
    await expect(multiTargetTrigger(page)).toContainText('4 SQL Servers')
    await dragOnto('pin-a', await emptyQueryStripPoint(page.locator(part.activeEditorGroup)), { card: 'Open a new multi-server query on 2 SQL Servers' })
    await expect(documentTabs(page).getByRole('tab')).toHaveCount(3)
    await expect(multiTargetTrigger(page)).toContainText('2 SQL Servers')
    console.log('Object Explorer checks: a drag of selected servers replaces the server of a single-server query with them, Shift adds one beside the server a query has, a multi-server query merges them and refuses ones it has, and the strip opens a new multi-server query.')
  }

  // 14. A real server: a scratch database's table and columns, and F5 after DDL in a query.
  if (process.env.VARIA_TEST_SQL_SERVER && process.env.VARIA_TEST_SQL_SCRATCH === '1') {
    await application.close()
    application = undefined
    await launch()
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14), name = `VariaScratch_${stamp}_${randomBytes(4).toString('hex')}`
    const wait = { timeout: 30000 }
    const run = (sql, marker) => runScratchBatch(page, expect, sql, marker, text => page.keyboard.insertText(text))
    await connect(process.env.VARIA_TEST_SQL_SERVER)
    const live = serverRows(page).first()
    await expect(live).toBeVisible(wait)
    const server = await explorerName(live)
    // Set before the batch runs, and the database is marked in the batch that creates it: a failure after CREATE still
    // drops it here, or leaves it marked for ScratchDatabase's sweep, which drops only marked online databases.
    let created = false
    // Databases is listed before the database exists, so F5 adds its row while the rows already there keep theirs.
    await expandExplorerPath(page, server, 'Databases', wait)
    const systemRow = await (await explorerRow(page, server, 'Databases', 'System Databases', wait)).getAttribute('id')
    const palette = async title => {
      await page.keyboard.press('F1')
      await page.keyboard.type(title)
      await quickInput(page).getByRole('option', { name: new RegExp('^Object Explorer: ' + title) }).click()
    }
    try {
      created = true
      await run(`CREATE DATABASE [${name}];\nEXEC [${name}].sys.sp_addextendedproperty @name = N'varia.scratch', @value = 1;`, 'created')
      await run(`USE [${name}];\nCREATE TABLE dbo.Orders (Id int PRIMARY KEY);\nUSE master;`, 'tabled')
      await select(server, 'Databases')
      await press('F5')
      await explorerRow(page, server, 'Databases', name, wait)
      expect(await (await explorerRow(page, server, 'Databases', 'System Databases', wait)).getAttribute('id')).toBe(systemRow)
      await expandExplorerPath(page, server, 'Databases', name, 'Tables', 'dbo.Orders', 'Columns', wait)
      const idRow = await explorerRow(page, server, 'Databases', name, 'Tables', 'dbo.Orders', 'Columns', 'Id', wait)
      await expect(idRow).toHaveAttribute('aria-label', 'Id (PK, int, not null)')
      const idRowId = await idRow.getAttribute('id')
      await run(`ALTER TABLE [${name}].dbo.Orders ADD Note nvarchar(20) NULL;`, 'altered')
      // F5 on the server reloads everything expanded below it, which stays expanded.
      await select(server)
      await press('F5')
      await expect(await explorerRow(page, server, 'Databases', name, 'Tables', 'dbo.Orders', 'Columns', 'Note', wait)).toHaveAttribute('aria-label', 'Note (nvarchar(20), null)')
      expect(await (await explorerRow(page, server, 'Databases', name, 'Tables', 'dbo.Orders', 'Columns', 'Id', wait)).getAttribute('id')).toBe(idRowId)
      // Live status: a state another session sets shows as a chip on the database's row within a few samples, and goes
      // when it is undone, with no refresh (the row keeps its id).
      const databaseRow = await revealExplorerRow(page, server, 'Databases', name)
      const databaseRowId = await databaseRow.getAttribute('id')
      await run(`ALTER DATABASE [${name}] SET READ_ONLY WITH ROLLBACK IMMEDIATE;`, 'read-only')
      await expect(statusChips(databaseRow)).toHaveText(['READ-ONLY'], wait)
      await expect(databaseRow).toHaveAttribute('aria-label', `${name} (Read-only)`)
      await run(`ALTER DATABASE [${name}] SET READ_WRITE WITH ROLLBACK IMMEDIATE;`, 'read-write')
      await expect(statusChips(databaseRow)).toHaveCount(0, wait)
      await expect(databaseRow).toHaveAttribute('aria-label', name)
      expect(await (await explorerRow(page, server, 'Databases', name, wait)).getAttribute('id')).toBe(databaseRowId)
      console.log('Object Explorer checks: on a real server, F5 on Databases adds a new scratch database\'s row and keeps the others, F5 on the server shows a column added by a query below what stays expanded, and a database a query sets read-only shows its live chip, without a refresh, until it is set back.')

      // The saved index (docs/object-search.md, Saved index): a real build writes its units to one database in the profile's
      // own folder, encrypted, whose file names and bytes hold no object's name; Clear Saved Search Indexes deletes it and
      // starts the next number (which a connected indexed server repopulates per D6).
      const probe = randomBytes(6).toString('hex'), probeTable = `VariaStoreTable_${probe}`, probeProcedure = `VariaStoreProc_${probe}`, probeText = `VariaStoreText_${probe}`
      await run(`USE [${name}];\nCREATE TABLE dbo.[${probeTable}] (ProbeColumn_${probe} int);\nEXEC(N'CREATE PROCEDURE dbo.[${probeProcedure}] AS SELECT N''${probeText}'' AS marker');\nUSE master;`, 'probed')
      // The profile this launch runs on (step 13d moved to a fresh one).
      const home = env.VARIA_TEST_USER_DATA, storeFolder = join(home, 'SearchIndex')
      const queryTab = await activeDocumentName(page)
      await select(server)
      await palette('Rebuild Search Index')
      // The build has read the scratch database once Search Objects finds its new table, by name and by its procedure's text.
      await palette('Search Objects…')
      await expect(objectSearchBox(page)).toBeFocused()
      await page.keyboard.type(probeTable)
      await expect(objectSearchHits(page).filter({ hasText: probeTable })).not.toHaveCount(0, { timeout: 120000 })
      await objectSearchBox(page).fill(probeText)
      await expect(objectSearchHits(page).filter({ hasText: probeProcedure })).not.toHaveCount(0, { timeout: 120000 })
      // Saves trail the reads by a moment: wait until the store's database and its -wal hold still for two looks a second apart.
      let seen
      await expect.poll(async () => { const now = await databaseLook(storeFolder), settled = now !== '' && now === seen; seen = now; return settled }, { timeout: 120000, intervals: [1000] }).toBe(true)
      const savedFiles = await storeFiles(storeFolder)
      // Only the store's own files: one database, with its -wal and -shm, and the lock.
      const number = databaseNumber(savedFiles)
      expect(savedFiles.every(file => storeFile.test(file)) && savedFiles.includes('store.lock') && savedFiles.filter(file => file.endsWith('.db')).length === 1, savedFiles.join(' ')).toBe(true)
      const distinctive = [name, probeTable, probeProcedure, probeText, `ProbeColumn_${probe}`, 'Orders', 'sp_who', 'spt_values']
      const { content, bytes: savedBytes } = await databaseBytes(storeFolder, number)
      for (const text of distinctive) {
        expect(savedFiles.some(file => file.toLowerCase().includes(text.toLowerCase())), `${text} in a file name`).toBe(false)
        expect(content.includes(Buffer.from(text, 'utf8')), `${text} as UTF-8 in the saved index`).toBe(false)
        expect(content.includes(Buffer.from(text, 'utf16le')), `${text} as UTF-16 in the saved index`).toBe(false)
      }
      // More than the server's own handful of bytes: databases with thousands of system objects were saved.
      expect(savedBytes).toBeGreaterThan(64 * 1024)
      // The Memory panel's Saved on disk line counts the units saved, and says they are encrypted.
      await memoryIndicator(page).click()
      await expect(memorySaved(page)).toHaveText(/^Saved on disk[1-9][\d,]* units? · .+ \/ [\d,]+ MBEncryptedStored .+ · Pages in use .+ · File .+$/, wait)
      const units = /^Saved on disk([\d,]+) unit/.exec(await memorySaved(page).textContent() ?? '')?.[1]
      await page.keyboard.press('Escape')
      // The key is on disk only as the key store's ciphertext, in main's own file, and nowhere in the store's folder.
      const keyFile = JSON.parse(await readFile(join(home, 'search-index-key.json'), 'utf8'))
      expect(Object.keys(keyFile).sort()).toEqual(['key', 'version'])
      // Clear asks first, in main's own message box, saying what the rebuild costs: answer Clear.
      await application.evaluate(({ dialog }) => {
        globalThis.clearPrompts = []
        dialog.showMessageBox = async (_window, options) => { globalThis.clearPrompts.push(options.detail); return { response: options.title === 'Clear Saved Search Indexes' ? 0 : 1, checkboxChecked: false } }
      })
      await palette('Clear Saved Search Indexes')
      // The toast itself: the polite live region repeats its sentence for screen readers.
      await expect(toasts(page).filter({ hasText: /Saved search indexes cleared: [\d,]+ units?, / })).toBeVisible(wait)
      expect(await application.evaluate(() => globalThis.clearPrompts)).toEqual(['Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first connect; a large BigQuery project makes many calls.'])
      await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
      // The cleared database and its sidecars are gone, and the next number holds the store; the lock stays.
      // Per D6, Clear re-announces fully hot units and triggers invalidated rebuilds for connected indexed sources, so
      // the live server's index repopulates the new encrypted store file rather than staying at 0 units.
      let nextNumber = 0
      await expect.poll(async () => {
        const files = await storeFiles(storeFolder)
        nextNumber = databaseNumber(files)
        return databaseFamily(files, number).length === 0 && nextNumber > number && files.includes('store.lock') && files.every(file => storeFile.test(file)) || files.join(' ')
      }, wait).toBe(true)
      // Wait for the D6 re-announce and invalidated rebuild to finish writing into index-<nextNumber>.db before dropping
      // the scratch database in finally (prevents SQL Server error 3702 if SearchPool is still reading it) and verify real bytes.
      let afterClearSeen
      await expect.poll(async () => {
        const { bytes: nextBytes } = await databaseBytes(storeFolder, nextNumber)
        const now = await databaseLook(storeFolder)
        const settled = nextBytes > 64 * 1024 && now !== '' && now === afterClearSeen
        afterClearSeen = now
        return settled
      }, { timeout: 120000, intervals: [1000] }).toBe(true)
      // Also wait for D6's invalidated rebuild (explorer.index) to finish querying [${name}] on SearchPool before DROP DATABASE.
      const indexStatus = page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Stop', exact: true }) })
      await expect(indexStatus).toHaveCount(0, { timeout: 120000 })
      await memoryIndicator(page).click()
      await expect(memorySaved(page)).toHaveText(/^Saved on disk[1-9][\d,]* units? · .+ \/ [\d,]+ MBEncryptedStored .+ · Pages in use .+ · File .+$/, wait)
      await page.keyboard.press('Escape')
      // Back to the query, which the cleanup below runs in.
      await documentTabs(page).getByRole('tab', { name: queryTab }).click()
      console.log(`Object Explorer checks: a real index build saved ${units} encrypted units (${savedBytes} bytes in index-${number}.db) with no object name in the store's file names or bytes, and Clear Saved Search Indexes deleted it for index-${nextNumber}.db (repopulated by the connected server).`)
    } catch (error) {
      // The cleanup below needs the query's editor, which a failed step may have left behind another tab: say why first.
      console.log('The live slice failed: ' + (error instanceof Error ? error.message : String(error)))
      await documentTabs(page).getByRole('tab').first().click().catch(() => {})
      throw error
    } finally {
      // Wait for any in-flight SearchPool index build (e.g. D6 invalidated rebuild after Clear) to finish before DROP DATABASE.
      if (created) await expect(page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Stop', exact: true }) })).toHaveCount(0, { timeout: 120000 }).catch(() => {})
      // Object Explorer's pool holds no database open, so nothing it did blocks the drop.
      if (created) await run(`USE master;\nIF DB_ID(N'${name}') IS NOT NULL\nBEGIN\n  ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n  DROP DATABASE [${name}];\nEND`, 'dropped')
    }

    // The capture hook (docs/testing.md, Smoke hooks): a backend started with VARIA_TEST_FINGERPRINT_FAILS=1, which it honours only
    // with its test hooks, fails every database's fingerprint, so with the saved index on a real build holds each database it reads as not verified. The
    // Search Objects tab's index line says how many, and Object Explorer's band, which hides a healthy index's line, shows it.
    await application.close()
    application = undefined
    env.VARIA_TEST_FINGERPRINT_FAILS = '1'
    try {
      await launch()
      await connect(process.env.VARIA_TEST_SQL_SERVER)
      await expect(serverRows(page).first()).toBeVisible(wait)
      await select(await explorerName(serverRows(page).first()))
      await palette('Rebuild Search Index')
      await palette('Search Objects…')
      await expect(objectSearchBox(page)).toBeFocused()
      const notVerified = / · [\d,]+ databases? not verified/
      await expect(objectSearchIndexLines(page).first()).toHaveText(notVerified, { timeout: 120000 })
      const unverified = /[\d,]+ databases? not verified/.exec(await objectSearchIndexLines(page).first().textContent())?.[0]
      for (const mode of ['light', 'dark']) {
        await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
        await page.screenshot({ path: resolve('artifacts', `explorer-search-unverified-tab-${mode}.png`) })
      }
      await searchBox().fill('spt_values')
      await expect(explorerSearchIndexLine(page)).toHaveText(notVerified, wait)
      for (const mode of ['light', 'dark']) {
        await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
        await page.screenshot({ path: resolve('artifacts', `explorer-search-unverified-band-${mode}.png`) })
      }
      console.log(`Object Explorer checks: with the capture hook failing every fingerprint, a real build's index line says ${unverified}, in the Search Objects tab and in Object Explorer's band, with Dark and Light screenshots.`)
    } finally {
      delete env.VARIA_TEST_FINGERPRINT_FAILS
    }
  } else console.log('Object Explorer checks: the live slice was skipped (it needs VARIA_TEST_SQL_SERVER and VARIA_TEST_SQL_SCRATCH=1).')

  expect(failures).toEqual([])
  console.log('Object Explorer checks passed: the ARIA tree and its keys, lazy loading and cancellation, Stop, refresh, speed while streaming 120,000 tables, filters, drag and drop, copy, offline databases, commands, disconnect, robustness, layout at 1024×768, and a real server when configured.')
} catch (error) {
  await page?.screenshot({ path: resolve('artifacts', 'explorer-failure.png') }).catch(() => {})
  console.log(await page?.evaluate(() => ({ focused: document.activeElement?.outerHTML.slice(0, 300), alerts: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent) })).catch(() => 'no page'))
  if (page) console.log((await explorerLines(page).catch(() => [])).slice(0, 60).join('\n'))
  throw error
} finally {
  clearTimeout(watchdog)
  await application?.close().catch(() => application?.process()?.kill())
  await rm(profile, { recursive: true, force: true })
  if (env.VARIA_TEST_USER_DATA !== profile) await rm(env.VARIA_TEST_USER_DATA, { recursive: true, force: true })
}
