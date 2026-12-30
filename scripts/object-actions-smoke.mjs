import { electron, expect } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chooseExplorerMenuItem, expandExplorerPath, explorerMenuItems, explorerRow, expectSelectedExplorerRow, explorerSubmenuItems, explorerTree, openExplorerMenu, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { resizeWindow } from './fixtures/window-resize.mjs'
import { actionsStubData, caution, dependentsMessage, detachFiles, detachScript, installActionsStub, longDatabase, longRole, offlineScript, offlineWarning, propertiesScript, restoreFilesScript, restoreScript, scriptText, stubServerFiles, stubSessions, tablePropertiesScript } from './fixtures/actions-stub.mjs'
import {
  activeDocument, activeDocumentName, addObjectDialogSteps, attachFileNameShown, backendReady, closeDocumentButton, connectDialogWindow, documentBanner, documentCrumbs, documentFrame, documentState, documentSubtitle, documentTab, documentVerb, editorText, editorTextbox, openDocument, openDocuments, selectOpenDocument,
  errorBanner, explorerFooter, explorerLabel, fieldHint, frameSection, gridCell, gridPart, inputShowsEnd, inspectorPanel, inspectorTab, inspectorTabLabels, localGrid, localGridFrame, objectDialogBody, objectDialogConnection, objectDialogMappedUsers, objectDialogPage, objectDialogPlaces, objectDialogProgress, objectDialogSessions, objectDialogSessionsToggle, objectDialogStepItems, objectDialogTabs, objectDialogWarningIcons, objectDialogWarnings, openMenus as openMenusOf, part,
  openRenameSchemaMenu, passwordField, propertyFact, propertyRow, queryDatabase, quickInput, quickInputActive, quickInputMessage, renameBox, scriptActions, scriptDrawer, scriptNotice, scriptText as drawerText, scriptToggle, sectionList as sectionListOf, statusSegment, submitConnect, clearAllToasts, toastMessage, toastStackCount, toasts, toastsWaiting, toolbarButton, unsavedMark,
  warningBanner as warningBannerOf, outputPane, expectChoiceAlignment
} from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'object-actions-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const mac = process.platform === 'darwin'
const eol = process.platform === 'win32' ? '\r\n' : '\n'
let application
let page
const failures = []
// A hang guard, not a speed check: wave 5's sections take the whole suite past five minutes on a desktop (305 s with D4c), and
// the Securables pages of New Login and Login Properties (D2d) add minutes on Windows runners.
const watchdog = setTimeout(() => { console.error('Object actions suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 600000)

const menuNamed = name => page.getByRole('menu', { name, exact: true })
const explorerMenu = () => menuNamed('Object Explorer')
const openMenus = () => openMenusOf(page)
const dialog = () => page.getByRole('dialog', { name: 'Delete Object', exact: true })
const commandBanner = () => errorBanner(page)
const warningBanner = () => warningBannerOf(page)
const tabs = () => openDocuments(page)
const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText())
const stubCalls = method => application.evaluate((_electron, name) => globalThis.variaStub.calls.filter(call => call.method === name).map(call => call.params), method)
const appData = ['server-a', 'Databases', 'AppData']
const tablesPath = [...appData, 'Tables']
const ordersPath = [...tablesPath, 'dbo.Orders']

async function connect(server) {
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill(server)
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, connectDialog, { timeout: 30000 })
}
/** Opens a row's menu (explorerMenuItems) and returns its item labels; the menu stays open. */
async function menuOf(...path) {
  return (await explorerMenuItems(page, ...path)).names
}
/** The places of what a one-page dialog shows before OK (its page's parts, and the Connection and Progress line with its texts), and a check that the run moved none. */
async function runMovesNothing(dialog) {
  const places = () => objectDialogPlaces(dialog)
  const before = await places()
  expect(before.length, 'the dialog has parts to compare').toBeGreaterThan(5)
  return async () => {
    expect(await objectDialogProgress(dialog).textContent()).toBe('Executing')
    expect(await places(), 'a run moves nothing in the dialog').toEqual(before)
  }
}
async function closeMenu() {
  await page.keyboard.press('Escape')
  await expect(openMenus()).toHaveCount(0)
}
/** Selects a row with a click on its label, which also focuses the tree. */
async function select(...path) {
  await explorerLabel(await revealExplorerRow(page, ...path)).click()
  await expect(explorerTree(page)).toBeFocused()
}

try {
  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await application.evaluate(installActionsStub, actionsStubData())
  await connect('server-a')
  // A row moves when a folder above it finishes loading, as Views does when Tables' rows arrive. Here Views' row moves
  // between the press on its chevron and the release, once, so that click is lost: expanding the path must click again
  // rather than wait for an expansion that never comes (a Windows run failed so).
  await page.evaluate(({ twistie, label }) => {
    const move = event => {
      const row = event.target.closest?.('[role="treeitem"]')
      if (!event.target.closest?.(twistie) || row?.querySelector(label)?.textContent !== 'Views') return
      window.removeEventListener('pointerdown', move, true)
      row.style.translate = `0 ${row.offsetHeight}px`
      setTimeout(() => { row.style.translate = '' }, 50)
      window.__variaMovedPress = true
    }
    window.addEventListener('pointerdown', move, true)
  }, { twistie: part.explorerTwistie, label: part.explorerLabel })
  // Top down, so no row moves once its own folder has loaded: a right-click must land on the row it selects.
  for (const path of [['server-a', 'Databases', 'System Databases'], tablesPath, [...appData, 'Views'], [...appData, 'Programmability', 'Stored Procedures']]) await expandExplorerPath(page, ...path)
  expect(await page.evaluate(() => window.__variaMovedPress)).toBe(true)
  await expect(explorerTree(page)).toHaveAttribute('aria-busy', 'false')

  // 1. SSMS's order: the query items, Script … as, Copy Name, then Rename and Delete, then Refresh, and Properties on tables; SQL Server's own
  // database shows Rename and Delete greyed, and F2 does nothing there.
  expect(await menuOf(...ordersPath)).toEqual(['Select Top 1000 Rows', 'Peek', 'Script Table as', 'View Dependencies', 'Compare With…', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await closeMenu()
  expect(await menuOf(...appData, 'Views', 'dbo.OrderSummary')).toEqual(['Select Top 1000 Rows', 'Peek', 'Script View as', 'View Dependencies', 'Compare With…', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh'])
  await closeMenu()
  expect(await menuOf(...appData, 'Programmability', 'Stored Procedures', 'dbo.ShipOrder')).toEqual(['Modify', 'Peek', 'Script Stored Procedure as', 'View Dependencies', 'Compare With…', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh'])
  await closeMenu()
  expect(await menuOf(...appData)).toEqual(['New Database…', 'New Query', 'Search Objects…', 'Peek', 'Script Database as', 'Compare With…', 'Tasks', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await closeMenu()
  // SSMS offers Properties on its own databases too: only Rename, Delete and Tasks' items are greyed. Tasks holds Detach…, Take
  // Offline, Bring Online and Restore › Database… so far, all greyed there (system databases restore with T-SQL), so the submenu is greyed too.
  expect(await explorerMenuItems(page, 'server-a', 'Databases', 'System Databases', 'master')).toEqual({
    names: ['New Database…', 'New Query', 'Search Objects…', 'Peek', 'Script Database as', 'Compare With…', 'Tasks', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'], disabled: ['Tasks', 'Rename', 'Delete']
  })
  await closeMenu()
  await select('server-a', 'Databases', 'System Databases', 'master')
  await page.keyboard.press('F2')
  await expect(renameBox(page)).toHaveCount(0)
  await page.keyboard.press('Delete')
  await expect(dialog()).toHaveCount(0)
  console.log('Object action checks: table, view, procedure and database menus in SSMS\'s order, Properties last, with master\'s Rename and Delete greyed and its keys inert.')

  // 2. Select Top 1000 Rows on a view lists its columns and runs on its database.
  const before = await tabs().count()
  await chooseExplorerMenuItem(page, [...appData, 'Views', 'dbo.OrderSummary'], 'Select Top 1000 Rows')
  const selectTop = ['/****** Script for SelectTopNRows command from Varia SQL Manager ******/', 'SELECT TOP (1000) [OrderId]', '      ,[Total]', '  FROM [AppData].[dbo].[OrderSummary]'].join(process.platform === 'win32' ? '\r\n' : '\n')
  // New queries take the platform's line ending, as SSMS's do.
  await expect.poll(async () => (await stubCalls('query.execute')).at(-1)?.sql).toBe(selectTop)
  expect((await stubCalls('query.execute')).at(-1).database).toBe('AppData')
  expect((await stubCalls('tables.columns')).at(-1)).toEqual({ connectionId: expect.any(String), database: 'AppData', schema: 'dbo', name: 'OrderSummary' })
  await expect(tabs()).toHaveCount(before + 1)
  console.log('Object action checks: Select Top 1000 Rows on a view opens its column list and runs it on AppData.')

  // 3. F2: the box holds the name without its schema, all selected; Escape sends nothing; Enter renames and reselects.
  await select(...ordersPath)
  const textStart = element => { const range = document.createRange(), style = getComputedStyle(element); range.selectNodeContents(element); return [range.getBoundingClientRect().left, style.fontSize] }
  const labelStart = await (await explorerRow(page, ...ordersPath)).locator(part.explorerLabel).evaluate(textStart)
  await page.keyboard.press('F2')
  const box = page.getByRole('textbox', { name: 'Rename Table', exact: true })
  await expect(box).toBeFocused()
  await expect(box).toHaveValue('Orders')
  // The text stays where the label was: the schema, then the name.
  const schema = box.locator('xpath=preceding-sibling::*[1]')
  await expect(schema).toHaveText('dbo.')
  expect(await schema.evaluate(textStart)).toEqual(labelStart)
  expect(await box.evaluate(input => Math.abs(input.getBoundingClientRect().left - input.previousElementSibling.getBoundingClientRect().right))).toBeLessThan(0.1)
  expect(await box.evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([0, 6])
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  await expect(explorerTree(page)).toBeFocused()
  expect(await stubCalls('actions.execute')).toEqual([])
  await page.keyboard.press('F2')
  await expect(box).toBeFocused()
  await page.keyboard.type('Orders2')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'rename', target: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, newName: 'Orders2' })
  const renamed = await explorerRow(page, ...tablesPath, 'dbo.Orders2')
  await expect(renamed).toHaveAttribute('aria-selected', 'true')
  await expect(explorerTree(page)).toBeFocused()
  await expect(warningBanner()).toHaveText(caution)
  await warningBanner().getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  // A name already in use: the banner says so, and the label shows the old name again.
  await select(...tablesPath, 'dbo.Orders2')
  await page.keyboard.press('F2')
  await expect(box).toHaveValue('Orders2')
  await page.keyboard.type('Taken')
  await page.keyboard.press('Enter')
  await expect(commandBanner()).toHaveText('Rename failed for dbo.Orders2: The name Taken is already in use in this schema.')
  await expect(box).toHaveCount(0)
  await expect(explorerLabel(renamed)).toHaveText('dbo.Orders2')
  await commandBanner().getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  console.log('Object action checks: F2 renames inline with the name selected, Escape sends nothing, Enter renames and reselects, and NAME_IN_USE reverts the label.')

  // A rename waiting on a lock shows in the status bar; its Stop cancels it, and the object keeps its name.
  await select(...tablesPath, 'dbo.Orders2')
  await page.keyboard.press('F2')
  await expect(box).toHaveValue('Orders2')
  await page.keyboard.type('Blocked')
  await page.keyboard.press('Enter')
  const status = statusSegment(page)
  await expect(status).toContainText('Renaming dbo.Orders2 to Blocked…')
  const blockedId = (await stubCalls('actions.execute')).at(-1).requestId
  await status.getByRole('button', { name: 'Stop rename', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.variaStub.cancels)).toContain(blockedId)
  await expect(status).not.toContainText('Renaming')
  await expect(explorerLabel(renamed)).toHaveText('dbo.Orders2')
  await expect(commandBanner()).toHaveCount(0)
  console.log('Object action checks: a rename waiting on a lock shows in the status bar, and its Stop cancels it in the backend and keeps the name.')

  // 4. Delete opens exactly one Delete Object dialog, consuming the key (the hidden menu's Delete role does not also run).
  await select(...tablesPath, 'dbo.Lines')
  await page.evaluate(() => { addEventListener('keydown', event => { if (event.key === 'Delete') window.variaDeleteKey = event.defaultPrevented }, true) })
  await page.keyboard.press(mac ? 'Meta+Backspace' : 'Delete')
  await expect(dialog()).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  if (!mac) expect(await page.evaluate(() => window.variaDeleteKey)).toBe(true)
  await expect(objectDialogConnection(dialog()).locator('dd')).toHaveText(['server-a', 'sa'])
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(dialog().getByRole('grid').locator('tbody td')).toHaveText(['dbo.Lines', 'Table', 'dbo', '', ''])
  // One page: no "Select a page". The page takes the dialog's width, with Connection and Progress on a line above OK, also where the
  // dialog is narrower than 720 px (zoomed in on a 1024 × 768 window). A long run's steps scroll within the column, above OK.
  const onePageFrame = async () => {
    const boxes = await Promise.all([dialog(), objectDialogPage(dialog()), objectDialogConnection(dialog()), dialog().getByRole('region', { name: 'Progress', exact: true }), dialog().getByRole('button', { name: 'OK', exact: true })].map(locator => locator.boundingBox()))
    if (boxes.some(box => !box)) return 'not laid out'
    const [form, shown, connection, progress, ok] = boxes
    return { page: shown.width >= form.width - 4, line: Math.abs(connection.y - progress.y) <= 2, below: connection.y >= shown.y + shown.height - 1, above: progress.y + progress.height <= ok.y, lists: await dialog().getByRole('navigation').count() }
  }
  const onePage = { page: true, line: true, below: true, above: true, lists: 0 }
  await expect.poll(onePageFrame, 'a dialog with one page gives it the whole width').toEqual(onePage)
  const sizeBefore = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
  const zoomBefore = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  const zoom = factor => application.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(value), factor)
  await resizeWindow(application, page, 1024, 768)
  await zoom(1.5)
  await expect.poll(() => page.evaluate(() => innerWidth < 768)).toBe(true)
  await expect.poll(onePageFrame, 'the narrow dialog with one page').toEqual(onePage)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-delete-narrow-dark.png') })
  await zoom(zoomBefore)
  const removeSteps = await addObjectDialogSteps(dialog(), 40)
  const [stepsBox, okBox, pageBox] = await Promise.all([dialog().getByRole('region', { name: 'Steps', exact: true }), dialog().getByRole('button', { name: 'OK', exact: true }), objectDialogPage(dialog())].map(locator => locator.boundingBox()))
  await removeSteps()
  expect(stepsBox.y + stepsBox.height, 'forty steps end above OK').toBeLessThanOrEqual(okBox.y)
  expect(pageBox.height, 'the page keeps its room under forty steps').toBeGreaterThan(60)
  await resizeWindow(application, page, ...sizeBefore)
  await expect(objectDialogWarnings(dialog())).toHaveText(['Referenced by foreign key FK_Items_Lines on dbo.Items; the DROP fails until it is dropped.'])
  // Script › Script Action to Clipboard puts the action's script there; the dialog stays open, as in SSMS.
  await dialog().getByRole('button', { name: 'Script Options', exact: true }).click()
  await dialog().getByRole('option', { name: 'Script Action to Clipboard', exact: true }).click()
  await expect.poll(clipboard).toBe(scriptText('Lines'))
  await expect(dialog()).toBeVisible()
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'delete', target: { name: 'Lines' }, closeConnections: false, deleteHistory: false })
  // OK: the foreign key blocks the DROP, so the dialog stays with the error.
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(dialog().getByRole('alert')).toHaveText(dependentsMessage)
  await expect(dialog().getByRole('grid').locator('tbody td').nth(3)).toHaveText('Error')
  await expect(objectDialogProgress(dialog())).toHaveText('Error')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-delete-dark.png') })
  await page.keyboard.press('Escape')
  await expect(dialog()).toHaveCount(0)
  await expect(explorerTree(page)).toBeFocused()
  // OK deletes dbo.Orders2: the dialog closes, Tables reloads without it, and the tree has focus.
  await chooseExplorerMenuItem(page, [...tablesPath, 'dbo.Orders2'], 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  await expect.poll(async () => (await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'delete', target: { name: 'Orders2' } })
  await expect(explorerTree(page).locator(part.explorerLabel, { hasText: 'dbo.Orders2' })).toHaveCount(0)
  await expect(explorerTree(page)).toBeFocused()
  console.log('Object action checks: Delete opens one Delete Object dialog, Script Action to Clipboard leaves it open, DEPENDENTS keeps it with the error, and OK deletes and reloads Tables.')

  // Table Properties: a table's Properties opens a document with SSMS's pages (Security Predicates only when a policy names the
  // table), facts as text, Lock escalation as segments, a Script preview of only the change, Change tracking's Turn Off asked
  // natively first, and Apply reading the table again.
  {
    await application.evaluate(({ dialog }) => {
      globalThis.variaStub.prompts = []
      globalThis.variaStub.answers = []
      dialog.showMessageBox = async (_window, options) => {
        globalThis.variaStub.prompts.push({ title: options.title, message: options.message, buttons: options.buttons, defaultId: options.defaultId, cancelId: options.cancelId })
        return { response: globalThis.variaStub.answers.shift() ?? options.cancelId, checkboxChecked: false }
      }
    })
    await chooseExplorerMenuItem(page, [...tablesPath, 'dbo.Lines'], 'Properties')
    const table = () => documentFrame(page, 'dbo.Lines')
    const tableVerb = name => documentVerb(table(), 'dbo.Lines', name)
    await expect(table()).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(documentTab(page, 'Table Properties - dbo.Lines')).toHaveAttribute('aria-selected', 'true')
    await expect(outputPane(page)).toHaveCount(0)
    await expect(documentSubtitle(table())).toHaveText('Table Properties')
    await expect(documentCrumbs(table())).toHaveText(['server-a', 'AppData', 'Tables'])
    await expect(inspectorTabLabels(table())).toHaveText(['Overview', 'Definition', 'Storage & Layout', 'Columns', 'Indexes & Keys', 'Dependencies', 'Permissions & RLS', 'Extended Properties', 'Preview Rows'])
    await expect(propertyFact(inspectorPanel(table()), 'Name')).toHaveText('Lines')
    await expect(propertyFact(inspectorPanel(table()), 'Schema')).toHaveText('dbo')
    // Storage & Layout keeps the rail in place. Only the duplicate meter and facts leave it.
    const vitals = table().getByRole('complementary', { name: 'Vitals', exact: true })
    await expect(propertyFact(vitals, 'Compression')).toHaveText('Page')
    const railWidth = (await vitals.boundingBox()).width
    await inspectorTab(table(), 'Storage & Layout').click()
    await expect(propertyFact(inspectorPanel(table()), 'Data compression')).toHaveText('Page')
    await expect(propertyFact(inspectorPanel(table()), 'Row count')).toHaveText((1200).toLocaleString())
    await expect(localGrid(table(), 'Partitions')).toHaveCount(0)
    await expect(propertyFact(vitals, 'Schema')).toHaveText('dbo')
    await expect(propertyFact(vitals, 'Compression')).toHaveCount(0)
    await expect(propertyFact(vitals, 'Filegroup')).toHaveCount(0)
    await expect(vitals).not.toContainText('Space allocation')
    expect((await vitals.boundingBox()).width).toBe(railWidth)
    await inspectorTab(table(), 'Overview').click()
    await expect(propertyFact(vitals, 'Compression')).toHaveText('Page')
    await vitals.getByRole('button', { name: 'Hide Vitals Panel', exact: true }).click()
    await inspectorTab(table(), 'Storage & Layout').click()
    await expect(vitals).toBeHidden()
    await inspectorTab(table(), 'Overview').click()
    await expect(vitals).toBeHidden()
    await table().getByRole('button', { name: 'Show Vitals Panel', exact: true }).click()
    await expect(propertyFact(vitals, 'Compression')).toHaveText('Page')
    expect((await vitals.boundingBox()).width).toBe(railWidth)
    // Permissions & RLS is a natural-height page grid: Ctrl+A then Ctrl+Shift+C copy it with headers as a results grid does.
    await inspectorTab(table(), 'Permissions & RLS').click()
    const permissionsGrid = localGrid(table(), 'Permissions')
    await expect(permissionsGrid).toHaveAttribute('aria-label', 'Permissions, 1 row, 6 columns')
    await expect(permissionsGrid.locator(gridPart.columnHeader).filter({ visible: true })).toHaveText(['Principal', 'Type', 'Permission', 'Column', 'State', 'Grantor'])
    await gridCell(permissionsGrid, 0, 0).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('ControlOrMeta+Shift+C')
    await expect.poll(clipboard).toBe([['Principal', 'Type', 'Permission', 'Column', 'State', 'Grantor'], ['app', 'Sql user', 'SELECT', '', 'Grant', 'dbo']].map(row => row.join('\t')).join(eol))
    // Extended Properties keeps its editable table with row copy.
    await inspectorTab(table(), 'Extended Properties').click()
    await expect(table().getByRole('table')).toHaveCount(1)
    // Overview holds Editable Options (Lock escalation and Change Tracking).
    await inspectorTab(table(), 'Overview').click()
    await expect(tableVerb('Apply')).toBeDisabled()
    const escalation = table().getByRole('radiogroup', { name: 'Lock Escalation', exact: true })
    await expect(escalation.getByRole('radio', { name: 'Table', exact: true })).toHaveAttribute('aria-checked', 'true')
    await escalation.getByRole('radio', { name: 'Disable', exact: true }).click()
    await expect(tableVerb('Apply · 1')).toBeEnabled()
    await expect(unsavedMark(documentTab(page, 'Table Properties - dbo.Lines'))).toBeVisible()
    // The Script drawer previews only the change.
    await scriptToggle(table()).click()
    await expect(drawerText(table())).toHaveValue(tablePropertiesScript('Lines', 'DISABLE').replaceAll('\r\n', '\n'))
    expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'tableProperties', target: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Lines' }, tableChanges: { lockEscalation: 'DISABLE' }, identity: { id: 901 } })
    await scriptToggle(table()).click()
    // Change tracking off asks first; Cancel (the default) sends nothing.
    const tracking = table().getByRole('switch', { name: 'Change Tracking', exact: true })
    await expect(tracking).toBeChecked()
    await tracking.click()
    await expect(table().getByRole('switch', { name: 'Track Columns Updated', exact: true })).toBeDisabled()
    await tableVerb('Apply · 2').click()
    await expect.poll(async () => (await application.evaluate(() => globalThis.variaStub.prompts)).length).toBe(1)
    expect((await application.evaluate(() => globalThis.variaStub.prompts))[0]).toMatchObject({ title: 'Change Tracking', message: 'Turn off change tracking on dbo.Lines?', buttons: ['Turn Off', 'Cancel'], defaultId: 1, cancelId: 1 })
    await expect(tableVerb('Apply · 2')).toBeEnabled()
    expect((await stubCalls('actions.execute')).filter(call => call.action === 'tableProperties')).toHaveLength(0)
    // Turn Off: Apply sends both changes, reads the table again and is clean.
    await application.evaluate(() => { globalThis.variaStub.answers = [0] })
    await tableVerb('Apply · 2').click()
    await expect(documentBanner(table())).toContainText('The changes were applied.')
    expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'tableProperties', tableChanges: { lockEscalation: 'DISABLE', changeTracking: { enabled: false } }, identity: { id: 901, created: '2026-01-01T00:00:00.000' } })
    await expect(tracking).not.toBeChecked()
    await expect(tableVerb('Apply')).toBeDisabled()
    await expect(unsavedMark(documentTab(page, 'Table Properties - dbo.Lines'))).toHaveCount(0)
    await page.screenshot({ path: resolve('artifacts', 'table-properties-dark.png') })
    await closeDocumentButton(page, 'Table Properties - dbo.Lines').click()
    await expect(documentTab(page, 'Table Properties - dbo.Lines')).toHaveCount(0)
    console.log('Object action checks: Table Properties opens on ObjectInspectorFrame with canonical tabs, previews only its change, asks before turning change tracking off and applies it with lock escalation in one request.')
  }

  // 5. Database Properties as a document: a tab rather than a modal, SSMS's pages as sections with their list, facts as
  // text, switches and segments, a description on focus, a Script drawer whose preview and Copy carry only the changes,
  // a frame and draft kept across tab switches, Select Database Owner over the document, Enter that never applies, the
  // Open Connections prompt before Apply, and the close prompt.
  await application.evaluate(({ dialog }) => {
    globalThis.variaStub.prompts = []
    globalThis.variaStub.answers = []
    dialog.showMessageBox = async (_window, options) => {
      globalThis.variaStub.prompts.push({ title: options.title, message: options.message, buttons: options.buttons, defaultId: options.defaultId, cancelId: options.cancelId })
      return { response: globalThis.variaStub.answers.shift() ?? options.cancelId, checkboxChecked: false }
    }
  })
  const tabCount = await tabs().count()
  // A 1280 × 800 window, where the sections column is about 770 px wide: descriptions and file paths must still read whole.
  // The page's resize event closes menus and can land after the next one opens, so each change waits for it.
  const windowSize = ([width, height]) => resizeWindow(application, page, width, height)
  const restoreSize = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
  await windowSize([1280, 800])
  /** Whether any of the elements cuts its text: wider or taller content than its box. */
  const cut = locator => locator.evaluateAll(elements => elements.filter(element => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1).map(element => element.textContent))
  /** An element's bottom edge in the window. */
  const bottomOf = locator => locator.evaluate(element => element.getBoundingClientRect().bottom)
  const properties = () => documentFrame(page, 'AppData')
  const propertiesTab = () => documentTab(page, 'Database Properties - AppData')
  const verb = name => documentVerb(properties(), 'AppData', name)
  const sectionList = () => sectionListOf(properties())
  const fact = label => propertyFact(properties(), label)
  // Tables has just reloaded after the Delete, which can move the rows under the press: chooseExplorerMenuItem presses
  // until AppData's own menu opens.
  await chooseExplorerMenuItem(page, appData, 'Properties')
  await expect(properties()).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(tabs()).toHaveCount(tabCount + 1)
  await expect(propertiesTab()).toHaveAttribute('aria-selected', 'true')
  await expect(documentCrumbs(properties())).toHaveText(['server-a', 'Databases'])
  await expect(documentSubtitle(properties())).toHaveText('Database Properties')
  await expect(documentState(properties())).toHaveText('Normal')
  await expect(verb('Refresh')).toBeEnabled()
  await expect(verb('Discard Changes')).toBeDisabled()
  const discardLeft = async () => (await verb('Discard Changes').boundingBox()).x
  const discardAt = await discardLeft()
  await expect(verb('Apply')).toBeDisabled()
  await expect(sectionList().getByRole('button')).toHaveText(['General', 'Files', 'Filegroups', 'Options'])
  await expect(sectionList().getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'location')
  // Facts are text, not greyed inputs.
  await expect(fact('Name')).toHaveText('AppData')
  await expect(fact('Status')).toHaveText('Normal')
  await expect(fact('Last Database Backup')).toHaveText('None')
  await expect(fact('Number of Users')).toHaveText('4')
  await expect(frameSection(properties(), 'General').locator('input, select, textarea')).toHaveCount(0)
  // Nothing is hovered or focused that has a description, so the hint strip's place is empty.
  await expect(fieldHint(properties())).toBeHidden()
  await page.screenshot({ path: resolve('artifacts', 'database-properties-general-dark.png') })
  // The section list answers SSMS's page keys from the focused section.
  await expect(sectionList().getByRole('button', { name: 'General' })).toBeFocused()
  for (const name of ['Files', 'Filegroups', 'Options']) {
    await page.keyboard.press('ArrowDown')
    await expect(sectionList().getByRole('button', { name })).toHaveAttribute('aria-current', 'location')
  }
  // Tab goes into the section chosen, not to the first control in the column (Files' Owner).
  await page.keyboard.press('Tab')
  await expect(properties().getByLabel('Collation', { exact: true })).toBeFocused()
  await expect(sectionList().getByRole('button', { name: 'Options' })).toHaveAttribute('aria-current', 'location')
  // A short enum is a segmented control: one tab stop, and the arrows choose as they move.
  const recovery = properties().getByRole('radiogroup', { name: 'Recovery Model', exact: true })
  await expect(recovery.getByRole('radio', { name: 'Full', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(recovery.locator('[tabindex="0"]')).toHaveCount(1)
  await recovery.getByRole('radio', { name: 'Simple', exact: true }).click()
  await expect(recovery.getByRole('radio', { name: 'Simple', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(recovery.getByRole('radio', { name: 'Bulk-logged', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(recovery.getByRole('radio', { name: 'Bulk-logged', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(recovery.getByRole('radio', { name: 'Simple', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(recovery).toHaveAttribute('data-changed', 'true')
  // A boolean is a switch, and its whole description shows in the hint strip while it has focus or the pointer.
  const autoClose = properties().getByRole('switch', { name: 'Auto Close', exact: true })
  const autoCloseDescription = 'Specify whether the database shuts down cleanly and frees resources after the last user exits.'
  const hint = fieldHint(properties())
  await expect(autoClose).not.toBeChecked()
  await expect(autoClose).toHaveAccessibleDescription(autoCloseDescription)
  await expect(hint).not.toHaveText(autoCloseDescription)
  await autoClose.focus()
  await expect(hint).toHaveText(`Auto Close ${autoCloseDescription}`)
  expect(await cut(hint)).toEqual([])
  // The pointer's row wins while it is there, and the longest description wraps whole within the strip's two lines. The
  // strip has a place of its own, so showing it or changing its text neither moves the row under the pointer nor covers it.
  const pointed = propertyRow(properties(), 'Date Correlation Optimization Enabled')
  await pointed.scrollIntoViewIfNeeded()
  const pointedTop = (await pointed.boundingBox()).y
  await pointed.hover()
  await expect(hint).toHaveAttribute('data-field', /dateCorrelationOptimization$/)
  expect(await cut(hint)).toEqual([])
  const pointedBox = await pointed.boundingBox()
  expect(pointedBox.y).toBe(pointedTop)
  expect((await hint.boundingBox()).y).toBeGreaterThanOrEqual(pointedBox.y + pointedBox.height)
  await page.mouse.move(0, 0)
  await expect(hint).toHaveAttribute('data-field', /autoClose$/)
  await page.keyboard.press('Space')
  await expect(autoClose).toBeChecked()
  await expect(autoClose).toHaveAttribute('data-changed', 'true')
  // The Changed mark is part of the switch's description, so a screen reader hears it too.
  await expect(autoClose).toHaveAccessibleDescription(`Changed ${autoCloseDescription}`)
  await expect(properties().getByRole('switch', { name: 'Auto Shrink', exact: true })).not.toHaveAttribute('data-changed', 'true')
  await expect(unsavedMark(propertiesTab())).toHaveCount(1)
  await expect(verb('Apply · 2')).toBeEnabled()
  expect(await discardLeft(), 'the count on Apply moves no button beside it').toBe(discardAt)
  await expect(verb('Refresh')).toBeDisabled()
  // Tab stops at a read-only row too, as SSMS's read-only rows can be selected: a screen reader hears its label, value and
  // description, and the hint strip shows the description.
  const trustworthy = properties().getByRole('textbox', { name: 'Trustworthy', exact: true })
  for (let presses = 0; presses < 80 && !await trustworthy.evaluate(element => element === document.activeElement); presses++) await page.keyboard.press('Tab')
  await expect(trustworthy).toBeFocused()
  await expect(trustworthy).toHaveAttribute('aria-readonly', 'true')
  await expect(trustworthy).toHaveText('False')
  const trustworthyDescription = await properties().locator(`[id="${await trustworthy.getAttribute('id')}-description"]`).textContent()
  expect(trustworthyDescription.length).toBeGreaterThan(10)
  await expect(trustworthy).toHaveAccessibleDescription(trustworthyDescription)
  await expect(hint).toHaveText(`Trustworthy ${trustworthyDescription}`)
  await page.screenshot({ path: resolve('artifacts', 'database-properties-options-dark.png') })
  // The Script drawer previews only the changes, and Copy takes what it shows; the document stays as it was.
    // A text box keeps its value with LF line ends; Copy takes the script as the backend wrote it.
  const shownScript = propertiesScript.replaceAll('\r\n', '\n')
  await scriptToggle(properties()).click()
  await expect(drawerText(properties())).toHaveValue(shownScript)
  expect((await stubCalls('actions.script')).at(-1)).toEqual({ action: 'properties', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'database', name: 'AppData' },
    closeConnections: false, changes: { options: { recoveryModel: 'SIMPLE', autoClose: 'true' } }, identity: { id: 7, created: '2026-01-02T03:04:05.000' } })
  const scriptRequests = (await stubCalls('actions.script')).length
  await scriptActions(properties(), 'Copy').click()
  await expect(scriptNotice(properties()).filter({ hasText: 'Script copied to the clipboard.' })).toHaveCount(1)
  await expect.poll(clipboard).toBe(propertiesScript)
  expect((await stubCalls('actions.script')).length).toBe(scriptRequests)
  await page.screenshot({ path: resolve('artifacts', 'database-properties-script-dark.png') })
  // Save Script As… writes the script to the file main's save dialog picks.
  const savedScript = resolve(profile, 'database-properties.sql')
  await application.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, savedScript)
  await scriptActions(properties(), 'Save Script As…').click()
  await expect(scriptNotice(properties()).filter({ hasText: 'Saved database-properties.sql.' })).toHaveCount(1)
  expect(await readFile(savedScript, 'utf8')).toContain('ALTER DATABASE [AppData] SET RECOVERY SIMPLE WITH NO_WAIT')
  // Open in Query Window opens the script in a new query, which takes the tab away; coming back, the section, the drawer
  // and the draft are as they were.
  await scriptActions(properties(), 'Open in Query Window').click()
  await expect(tabs()).toHaveCount(tabCount + 2)
  await expect(properties()).toHaveCount(0)
  // Monaco draws spaces as no-break spaces.
  await expect.poll(async () => (await editorText(page)).replaceAll('\u00a0', ' ')).toContain('ALTER DATABASE [AppData] SET AUTO_CLOSE ON WITH NO_WAIT')
  expect((await stubCalls('actions.script')).length).toBe(scriptRequests)
  await selectOpenDocument(page, 'Database Properties - AppData')
  await expect(sectionList().getByRole('button', { name: 'Options' })).toHaveAttribute('aria-current', 'location')
  await expect(drawerText(properties())).toHaveValue(shownScript)
  await expect(recovery.getByRole('radio', { name: 'Simple', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(autoClose).toBeChecked()
  // Files: the owner's browse button opens Select Database Owner over the document; Escape closes only it, Enter chooses.
  await sectionList().getByRole('button', { name: 'Files' }).click()
  // The files are a page grid (LG-3), as tall as its rows and no wider than the section at 1280 × 800: selection, Copy
  // with Headers, header sort by value and Save Results As work as in a results grid.
  const filesGrid = localGrid(properties(), 'Database files'), filesGridFrame = localGridFrame(properties(), 'Database files')
  const fileRows = [
    ['AppData', 'ROWS Data', 'PRIMARY', '8', 'By 64 MB, Unlimited', 'C:\\Data', 'AppData.mdf'],
    ['AppData_Archive2026_log', 'LOG', 'Not Applicable', '8', 'By 10 percent, Limited to 2097152 MB', 'C:\\Program Files\\Microsoft SQL Server\\MSSQL17.MSSQLSERVER\\MSSQL\\DATA', 'AppData_Archive2026_log.ldf']
  ]
  const fileColumns = ['Logical Name', 'File Type', 'Filegroup', 'Size (MB)', 'Autogrowth / Maxsize', 'Path', 'File Name']
  await expect(filesGrid).toHaveAttribute('aria-label', 'Database files, 2 rows, 7 columns')
  await expect(filesGridFrame).toHaveAttribute('data-local-grid', 'page')
  await expect(gridCell(filesGrid, 0, 0)).toHaveText('AppData')
  await expect(gridCell(filesGrid, 1, 2)).toHaveText('Not Applicable')
  // The last row ends inside the scroller's viewport, so no horizontal scroll bar (the log's long path) covers it.
  const viewportBottom = () => filesGridFrame.locator(gridPart.scroller).evaluate(element => element.getBoundingClientRect().top + element.clientTop + element.clientHeight)
  expect(await bottomOf(gridCell(filesGrid, 1, 0))).toBeLessThanOrEqual(await viewportBottom() + 0.5)
  expect(await filesGridFrame.evaluate(frame => frame.getBoundingClientRect().height)).toBeLessThan(140)
  const rightOf = locator => locator.evaluate(element => element.getBoundingClientRect().right)
  expect(await rightOf(filesGridFrame)).toBeLessThanOrEqual(await rightOf(frameSection(properties(), 'Files')) + 0.5)
  await gridCell(filesGrid, 0, 0).click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('ControlOrMeta+Shift+C')
  await expect.poll(clipboard).toBe([fileColumns, ...fileRows].map(row => row.join('\t')).join(eol))
  // Logical Name descending from the grid's menu (Shift+F10), then Save Results As (Ctrl+S) writes the rows in the order shown.
  await gridCell(filesGrid, 0, 0).click()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Sort Descending', exact: true }).click()
  await expect(gridCell(filesGrid, 0, 0)).toHaveText('AppData_Archive2026_log')
  const savedFiles = resolve(profile, 'appdata-files.csv')
  await application.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, savedFiles)
  await gridCell(filesGrid, 0, 0).click()
  await page.keyboard.press('ControlOrMeta+S')
  await expect(filesGridFrame.locator(gridPart.strip)).toHaveText('Saved 2 rows to appdata-files.csv.')
  // The grid grows to make room for its strip: the last row still ends above it.
  const topOf = locator => locator.evaluate(element => element.getBoundingClientRect().top)
  expect(await bottomOf(gridCell(filesGrid, 1, 0))).toBeLessThanOrEqual(await topOf(filesGridFrame.locator(gridPart.strip)) + 0.5)
  const savedLines = (await readFile(savedFiles, 'utf8')).replace(/^\ufeff/, '').split('\r\n').filter(line => line && !line.startsWith('Logical Name,'))
  expect(savedLines).toEqual(['AppData_Archive2026_log,LOG,Not Applicable,8,"By 10 percent, Limited to 2097152 MB",C:\\Program Files\\Microsoft SQL Server\\MSSQL17.MSSQLSERVER\\MSSQL\\DATA,AppData_Archive2026_log.ldf',
    'AppData,ROWS Data,PRIMARY,8,"By 64 MB, Unlimited",C:\\Data,AppData.mdf'])
  // Editing the draft keeps the grid as it is (each table is memoized on the model): its sort and its strip stay.
  const ownerField = properties().getByLabel('Owner', { exact: true }), ownerBefore = await ownerField.inputValue()
  await ownerField.fill('EditedOwner')
  await expect(ownerField).toHaveAttribute('data-changed', 'true')
  await expect(gridCell(filesGrid, 0, 0)).toHaveText('AppData_Archive2026_log')
  await expect(filesGridFrame.locator(gridPart.strip)).toHaveText('Saved 2 rows to appdata-files.csv.')
  await ownerField.fill(ownerBefore)
  await expect(ownerField).not.toHaveAttribute('data-changed', 'true')
  await page.screenshot({ path: resolve('artifacts', 'database-properties-files-dark.png') })
  // Filegroups: SSMS's three lists as page grids; an empty one says so inside its frame.
  await sectionList().getByRole('button', { name: 'Filegroups' }).click()
  const rowsFilegroups = localGrid(properties(), 'Rows filegroups')
  await expect(rowsFilegroups).toHaveAttribute('aria-label', 'Rows filegroups, 1 row, 5 columns')
  await expect(rowsFilegroups.locator(gridPart.columnHeader).filter({ visible: true })).toHaveText(['Name', 'Files', 'Read-Only', 'Default', 'Autogrow All Files'])
  await gridCell(rowsFilegroups, 0, 0).click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('ControlOrMeta+C')
  await expect.poll(clipboard).toBe(['PRIMARY', '1', 'No', 'Yes', 'No'].join('\t'))
  for (const name of ['FILESTREAM filegroups', 'Memory Optimized Data filegroups']) await expect(localGridFrame(properties(), name).locator(gridPart.overlay)).toHaveText('None.')
  await expect(properties().getByRole('table')).toHaveCount(0)
  await sectionList().getByRole('button', { name: 'Files' }).click()
  const owner = page.getByRole('dialog', { name: 'Select Database Owner', exact: true })
  await properties().getByRole('button', { name: 'Browse for the Owner', exact: true }).click()
  await expect(owner.getByLabel('Logins:', { exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(owner).toHaveCount(0)
  await expect(properties()).toBeVisible()
  await properties().getByRole('button', { name: 'Browse for the Owner', exact: true }).click()
  // The chosen login has the theme's selection, not the browser's own list blue, while the list has the focus.
  const chosenLogin = owner.getByRole('option', { selected: true })
  await expect(chosenLogin).toHaveText('sa')
  expect(await chosenLogin.evaluate(option => { const probe = option.ownerDocument.body.appendChild(option.ownerDocument.createElement('i')); probe.style.background = 'var(--varia-list-activeSelectionBackground)'; const theme = getComputedStyle(probe).backgroundColor; probe.remove(); return getComputedStyle(option).backgroundColor === theme })).toBe(true)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(owner).toHaveCount(0)
  await expect(properties().getByLabel('Owner', { exact: true })).toHaveValue('AppUser')
  await expect(properties().getByLabel('Owner', { exact: true })).toHaveAttribute('data-changed', 'true')
  // Enter in a field never applies, as Enter in SSMS's grid never presses OK.
  const executes = (await stubCalls('actions.execute')).length
  const recoveryTime = properties().getByLabel('Target Recovery Time (Seconds)', { exact: true })
  await recoveryTime.fill('120')
  await recoveryTime.press('Enter')
  await expect(recoveryTime).toHaveAttribute('data-changed', 'true')
  expect((await stubCalls('actions.execute')).length).toBe(executes)
  await recoveryTime.fill('60')
  await expect(recoveryTime).not.toHaveAttribute('data-changed', 'true')
  // Restrict Access closes other connections: No runs nothing; Yes writes WITH ROLLBACK IMMEDIATE, then the document
  // stays open, reads the database again and is clean, and Databases reloads.
  await properties().getByRole('radiogroup', { name: 'Restrict Access', exact: true }).getByRole('radio', { name: 'SINGLE_USER', exact: true }).click()
  await application.evaluate(() => { globalThis.variaStub.answers.push(1) })
  await verb('Apply · 4').click()
  await expect.poll(() => application.evaluate(() => globalThis.variaStub.prompts.length)).toBe(1)
  await expect(verb('Apply · 4')).toBeEnabled()
  expect((await stubCalls('actions.execute')).length).toBe(executes)
  expect((await application.evaluate(() => globalThis.variaStub.prompts))[0]).toEqual({ title: 'Open Connections', buttons: ['Yes', 'No'], defaultId: 1, cancelId: 1,
    message: 'To change the database properties, SQL Server must close all other connections to the database. Are you sure you want to change the properties and close all other connections?' })
  const listings = (await stubCalls('explorer.children')).filter(call => call.node.folder === 'databases').length
  const describes = (await stubCalls('actions.describe')).length
  await application.evaluate(() => { globalThis.variaStub.answers.push(0) })
  await verb('Apply · 4').click()
  await expect(documentBanner(properties()).getByRole('status')).toHaveText('The changes were applied.')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'properties', closeConnections: true,
    changes: { owner: 'AppUser', options: { recoveryModel: 'SIMPLE', autoClose: 'true', restrictAccess: 'SINGLE_USER' } } })
  await expect.poll(async () => (await stubCalls('explorer.children')).filter(call => call.node.folder === 'databases').length).toBeGreaterThan(listings)
  expect((await stubCalls('actions.describe')).length).toBe(describes + 1)
  await expect(unsavedMark(propertiesTab())).toHaveCount(0)
  await expect(verb('Apply')).toBeDisabled()
  await expect(explorerTree(page)).toHaveAttribute('aria-busy', 'false')
  // Closing with a change asks to save it; Don't Save closes without applying.
  await sectionList().getByRole('button', { name: 'Options' }).click()
  await properties().getByRole('switch', { name: 'Auto Shrink', exact: true }).click()
  await expect(unsavedMark(propertiesTab())).toHaveCount(1)
  const applied = (await stubCalls('actions.execute')).length
  await application.evaluate(() => { globalThis.variaStub.answers.push(1) })
  await closeDocumentButton(page, 'Database Properties - AppData').click()
  await expect(properties()).toHaveCount(0)
  await expect(tabs()).toHaveCount(tabCount + 1)
  expect((await application.evaluate(() => globalThis.variaStub.prompts)).at(-1)).toMatchObject({ message: 'Save changes to Database Properties - AppData?' })
  expect((await stubCalls('actions.execute')).length).toBe(applied)
  // ⌘I opens it on macOS (no key on Windows and Linux, where Alt+Enter stays reserved).
  if (mac) {
    await select(...appData)
    await page.keyboard.press('Meta+i')
    await expect(properties()).toBeVisible()
    await page.keyboard.press('Meta+w')
    await expect(properties()).toHaveCount(0)
  }
  await windowSize(restoreSize)
  console.log('Object action checks: Database Properties opens as a document with facts as text, switches and segments, Tab into the section chosen, a whole description on focus and hover, a Script preview that carries only the changes to the clipboard, a file and a query window, its frame and draft kept across tabs, Select Database Owner over it, Enter that never applies, Open Connections before Apply, and the close prompt.')

  // 7. Create Catalog (S9a), from Integration Services Catalogs: SSMS's form (until CLR integration is checked nothing else
  // can change; the passwords must match), the password reaching only the request, then SSISDB in the folder; once it
  // exists the dialog says so; a failure lists its steps with the removal; Stop waits for the answer and says Stopped.
  const catalogs = ['server-a', 'Integration Services Catalogs']
  const createDialog = () => page.getByRole('dialog', { name: 'Create Catalog', exact: true })
  // Databases may still be reloading after Database Properties' OK, moving the rows below it: openExplorerMenu presses
  // until the folder's own menu opens.
  const openCreate = async () => {
    expect(await menuOf(...catalogs)).toEqual(['Create Catalog…', 'Refresh'])
    await chooseExplorerMenuItem(page, catalogs, 'Create Catalog…')
    await expect(createDialog()).toBeVisible()
  }
  await openCreate()
  const clr = createDialog().getByLabel('Enable CLR integration', { exact: true })
  const password = createDialog().getByLabel('Password', { exact: true }), retype = createDialog().getByLabel('Retype Password', { exact: true })
  await expect(clr).not.toBeChecked()
  await expect(clr).toBeEnabled()
  await expect(password).toBeDisabled()
  const startup = createDialog().getByLabel('Enable automatic execution of Integration Services stored procedure at SQL Server startup', { exact: true })
  await expect(startup).toBeDisabled()
  await expect(createDialog().getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await expect(createDialog().getByText(String.raw`C:\Program Files\Microsoft SQL Server\170\DTS\Binn\SSISDBBackup.bak`, { exact: true })).toBeVisible()
  await expect(createDialog().getByRole('list', { name: 'This changes the server', exact: true }).getByRole('listitem')).toHaveText(['Enable CLR integration', 'Restore the catalog database', 'Create the master key',
    'Register the Integration Services assembly and startup procedure', 'Create the maintenance job'])
  await clr.check()
  await expect(password).toBeEnabled()
  // The startup box as the user leaves it reaches the request.
  await expect(startup).not.toBeChecked()
  await startup.check()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-create-catalog-dark.png') })
  const secret = "Pa'ss]--w0rd ünï"
  await password.fill(secret)
  await retype.fill(secret + 'x')
  const createOk = createDialog().getByRole('button', { name: 'OK', exact: true })
  const createBoxes = async () => [await createDialog().boundingBox(), await createOk.boundingBox()]
  const createResting = await createBoxes()
  await createOk.click()
  await expect(createDialog().getByRole('alert')).toHaveText('Passwords you have typed do not match. Retype the password.')
  await expect(retype).toBeFocused()
  await expect(retype).toHaveAttribute('aria-invalid', 'true')
  expect(await createBoxes()).toEqual(createResting)
  expect(await stubCalls('ssis.execute')).toEqual([])
  await retype.fill(secret)
  await createDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(createDialog()).toHaveCount(0)
  expect(await stubCalls('ssis.execute')).toEqual([expect.objectContaining({ action: { verb: 'createCatalog', password: secret, enableClr: true, startupProcedure: true } })])
  await expect(explorerTree(page)).toBeFocused()
  await expandExplorerPath(page, ...catalogs)
  // On a 1024x768 display the new catalog is below the tree's viewport, where only revealExplorerRow finds it.
  await expect(await revealExplorerRow(page, ...catalogs, 'SSISDB')).toBeVisible()
  // The dialog's form leaves nothing behind in the page once it closes.
  expect(await page.evaluate(marker => document.documentElement.outerHTML.includes(marker), 'w0rd')).toBe(false)
  await openCreate()
  await expect(createDialog().getByRole('alert')).toHaveText('There already exists a catalog (SSISDB), and only one catalog is supported on a server.')
  await expect(createDialog().getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(createDialog()).toHaveCount(0)
  await application.evaluate(() => { globalThis.variaStub.catalog = false })
  await openCreate()
  await clr.check()
  await password.fill('Weak')
  await retype.fill('Weak')
  await createDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(createDialog().getByRole('alert')).toContainText('Msg 15118: Password validation failed.')
  await expect(createDialog().getByRole('alert')).toContainText('Varia removed what Create Catalog had created')
  await expect(createDialog().getByRole('alert')).toBeInViewport()
  expect(await createBoxes()).toEqual(createResting)
  expect(await createDialog().getByRole('list', { name: 'This changes the server', exact: true }).getByRole('listitem').evaluateAll(items => items.map(item => item.getAttribute('data-status')))).toEqual(['done', 'done', 'failed', 'skipped', 'skipped', 'done'])
  await page.screenshot({ path: resolve('artifacts', 'object-actions-create-catalog-failed-dark.png') })
  await password.fill('Held')
  await retype.fill('Held')
  await createDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(createDialog().getByRole('status')).toContainText('Creating the catalog')
  await createDialog().getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(createDialog().getByRole('status').filter({ hasText: 'Create Catalog was stopped' })).toBeVisible()
  expect((await application.evaluate(() => globalThis.variaStub.cancels)).length).toBeGreaterThan(0)
  await createDialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(createDialog()).toHaveCount(0)
  console.log('Object action checks: Create Catalog asks for CLR first, checks the passwords, sends the password only in its request, lists SSISDB after, refuses a second catalog, shows a failure\'s steps and Stops.')

  // 5b. The server file picker, through its test hook until New Database, Attach and Restore open it from "…" (A17): the
  // default backup folder opens, the keyboard expands a folder and chooses a file, a typed share and folder are listed,
  // a slow folder is busy, and Escape returns focus to where it was.
  const picker = () => page.getByRole('dialog', { name: 'Locate Backup File - server-a', exact: true })
  const pickerTree = () => picker().getByRole('tree', { name: 'Select the file', exact: true })
  const item = name => pickerTree().getByRole('treeitem', { name, exact: true })
  const fileName = () => picker().getByLabel('File Name', { exact: true })
  const answers = () => page.evaluate(() => window.__variaServerFiles.answers())
  await explorerTree(page).focus()
  expect(await page.evaluate(() => window.__variaServerFiles.pick('backup'))).toBe(true)
  await expect(pickerTree()).toBeFocused()
  await expect(item('Nightly')).toBeVisible()
  await expect(picker().getByText("Paths are on the server server-a; SQL Server's service account must be able to read them.", { exact: true })).toBeVisible()
  await expect(picker().getByRole('status')).toHaveText(/^5 items · listed in \d+ ms · type a path or a UNC name to go there$/)
  await expect(item(stubServerFiles.backupFolder)).toHaveAttribute('aria-selected', 'true')
  await expect(item(stubServerFiles.backupFolder)).toHaveAttribute('aria-description', 'default backup folder')
  await expect(item('C:\\')).toHaveAttribute('aria-description', '212 GB free')
  await expect(item('AppData.bak')).toHaveAttribute('aria-description', '15 MB, modified 2026-10-12 14:03')
  await expect(item('readme.txt')).toHaveCount(0)
  await expect(picker().getByLabel('Files of Type', { exact: true })).toHaveText(/Backup Files\(\*\.bak;\*\.trn\)/)
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'serverFiles').map(call => call.files)).toEqual([{ purpose: 'backup' }, { purpose: 'backup', path: stubServerFiles.backupFolder }])
  // A default folder shows its own name beside its tag; its full path stays its accessible name.
  await expect(item(stubServerFiles.backupFolder).getByText('Backup', { exact: true })).toBeVisible()
  // Tab from the last control and Shift+Tab from the first field come back to the tree, which the trap counts as a stop.
  await picker().getByRole('button', { name: 'Cancel', exact: true }).focus()
  await page.keyboard.press('Tab')
  await expect(pickerTree()).toBeFocused()
  await picker().getByLabel('Selected Path', { exact: true }).focus()
  await page.keyboard.press('Shift+Tab')
  await expect(pickerTree()).toBeFocused()
  // Folders come first, by name: Empty, Nightly, Slow, then the files.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(item('Nightly')).toHaveAttribute('aria-selected', 'true')
  // The frame belongs to the box around the sticky header and tree, clear of the scroller's contents.
  expect(await pickerTree().evaluate(tree => {
    const frame = getComputedStyle(tree.parentElement)
    return [frame.outlineStyle, frame.outlineWidth, frame.outlineOffset, getComputedStyle(tree).outlineStyle]
  })).toEqual(['solid', '2px', '-1px', 'none'])
  await page.keyboard.press('Enter')
  await expect(item('Nightly')).toHaveAttribute('aria-expanded', 'true')
  await expect(picker()).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(item('Sales.bak')).toHaveAttribute('aria-selected', 'true')
  await expect(fileName()).toHaveValue('Sales.bak')
  await expect(picker().getByLabel('Selected Path', { exact: true })).toHaveValue(stubServerFiles.backupFolder + 'Nightly\\')
  // Under forced colours the selected row is Highlight, as Object Explorer's is; the others are not.
  await page.emulateMedia({ forcedColors: 'active' })
  const highlight = await page.evaluate(() => {
    const probe = document.createElement('div')
    probe.style.cssText = 'background: Highlight; forced-color-adjust: none'
    document.body.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  })
  const forcedBackgrounds = await Promise.all(['Sales.bak', 'Nightly'].map(name => item(name).evaluate(row => getComputedStyle(row).backgroundColor)))
  await page.emulateMedia({ forcedColors: null })
  expect(forcedBackgrounds[0]).toBe(highlight)
  expect(forcedBackgrounds[1]).not.toBe(highlight)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-server-files-dark.png') })
  await page.keyboard.press('Enter')
  await expect(picker()).toHaveCount(0)
  await expect.poll(answers).toEqual([stubServerFiles.backupFolder + 'Nightly\\Sales.bak'])
  await expect(explorerTree(page)).toBeFocused()

  expect(await page.evaluate(() => window.__variaServerFiles.pick('backup'))).toBe(true)
  await expect(item('Nightly')).toBeVisible()
  await fileName().fill('//files/share/')
  await fileName().press('Enter')
  await expect(item('\\\\files\\share\\')).toHaveAttribute('aria-expanded', 'true')
  await expect(item('Shared.bak')).toBeVisible()
  await expect(fileName()).toHaveValue('')
  await fileName().fill('C:\\Missing\\x.bak')
  await fileName().press('Enter')
  await expect(picker().getByRole('alert')).toHaveText('The folder C:\\Missing\\ does not exist, or SQL Server\'s service account cannot see it.')
  await fileName().fill(stubServerFiles.backupFolder + 'Empty\\')
  await fileName().press('Enter')
  await expect(pickerTree().getByText('No *.bak or *.trn files here. Choose All Files to see everything.', { exact: true })).toBeVisible()
  await fileName().fill('C:\\Legacy\\')
  await fileName().press('Enter')
  await expect(pickerTree().getByText('SQL Server 2016 lists folders only to members of sysadmin. Type the path instead.', { exact: true })).toBeVisible()
  // Slow answers after 1.5 s: after 300 ms its row and the tree are busy, with a spinner, until it lists.
  await fileName().fill(stubServerFiles.backupFolder + 'Slow\\')
  await fileName().press('Enter')
  await expect(pickerTree()).toHaveAttribute('aria-busy', 'true')
  await expect(item('Slow')).toHaveAttribute('aria-busy', 'true')
  await expect(picker().getByRole('status')).toHaveText(/^Listing… · /)
  // What the folder holds is in view, not only its own row.
  await expect(item('Old.bak')).toBeInViewport({ ratio: 1 })
  await expect(pickerTree()).not.toHaveAttribute('aria-busy', 'true')
  await picker().getByLabel('Files of Type', { exact: true }).selectOption({ label: 'All Files(*.*)' })
  await expect(item('readme.txt')).toBeVisible()
  await expect(item('Old.bak')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker()).toHaveCount(0)
  await expect.poll(answers).toEqual([stubServerFiles.backupFolder + 'Nightly\\Sales.bak', null])
  await expect(explorerTree(page)).toBeFocused()

  // A typed name the listing does not show is asked about, and refused only when the server says it does not exist; under
  // C:\Legacy\ SQL Server 2016 cannot say, so the name is taken as typed.
  expect(await page.evaluate(() => window.__variaServerFiles.pick('backup'))).toBe(true)
  await expect(item('Nightly')).toBeVisible()
  await fileName().fill('nothing.bak')
  await fileName().press('Enter')
  await expect(picker().getByRole('alert')).toHaveText(stubServerFiles.backupFolder + 'nothing.bak does not exist, or SQL Server\'s service account cannot see it.')
  await fileName().fill('readme.txt')
  await fileName().press('Enter')
  await expect(picker()).toHaveCount(0)
  expect((await stubCalls('actions.describe')).filter(call => call.files?.exists).map(call => call.files.path)).toEqual([stubServerFiles.backupFolder + 'nothing.bak', stubServerFiles.backupFolder + 'readme.txt'])
  expect(await page.evaluate(() => window.__variaServerFiles.pick('backup', 'C:\\Legacy\\Old.bak'))).toBe(true)
  await expect(fileName()).toHaveValue('Old.bak')
  await fileName().press('Enter')
  await expect(picker()).toHaveCount(0)
  await expect.poll(answers).toEqual([stubServerFiles.backupFolder + 'Nightly\\Sales.bak', null, stubServerFiles.backupFolder + 'readme.txt', 'C:\\Legacy\\Old.bak'])

  // Locate Folder: "Select the folder", no Modified column, and a folder of files has no subfolders.
  const folderPicker = () => page.getByRole('dialog', { name: 'Locate Folder - server-a', exact: true })
  expect(await page.evaluate(() => window.__variaServerFiles.pick('folder'))).toBe(true)
  const folderTree = folderPicker().getByRole('tree', { name: 'Select the folder', exact: true })
  await expect(folderTree).toBeFocused()
  await expect(folderTree.getByText('This folder has no subfolders, or the server\'s account cannot list it.', { exact: true })).toBeVisible()
  await expect(folderPicker().getByText('Modified', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-server-files-folder.png') })
  await page.keyboard.press('Escape')
  await expect(folderPicker()).toHaveCount(0)
  await expect(explorerTree(page)).toBeFocused()
  console.log('Object action checks: the server file picker opens the default backup folder, keeps Tab in reach of its tree, expands a folder and chooses a file by keyboard, shows the selection under forced colours, goes to typed shares and folders, shows empty, 2016 and slow folders, lists All Files, asks the server about typed names it does not list, and Escape returns focus; Locate Folder names its tree for folders.')

  // 5b. New Database… (D1b): first on the Databases folder's menu and offered on a database's; a document whose logical and file
  // names follow the database's name, a files grid with Add and Remove, Change Autogrowth over it, Locate Folder for a path,
  // the Script drawer, OK that closes the tab and selects the new database, and Stop while CREATE DATABASE runs.
  const newDatabase = () => documentFrame(page, 'New Database')
  const newVerb = name => documentVerb(newDatabase(), 'New Database', name)
  const newFiles = () => newDatabase().getByRole('table', { name: 'Database files', exact: true })
  const databases = ['server-a', 'Databases']
  // Databases may still be reloading, moving the rows under the press: the helpers press until the folder's own menu opens.
  const databasesMenu = async () => (await explorerMenuItems(page, ...databases)).names
  const chooseNewDatabase = () => chooseExplorerMenuItem(page, databases, 'New Database…')
  expect((await databasesMenu())[0]).toBe('New Database…')
  await closeMenu()
  expect((await menuOf(...appData))[0]).toBe('New Database…')
  await chooseExplorerMenuItem(page, appData, 'New Database…')
  await expect(newDatabase()).toBeVisible()
  await expect(documentTab(page, 'New Database')).toHaveAttribute('aria-selected', 'true')
  await expect(documentCrumbs(newDatabase())).toHaveText(['server-a', 'Databases'])
  const databaseName = newDatabase().getByLabel('Database Name', { exact: true })
  await expect(databaseName).toBeFocused()
  await expect(newVerb('OK')).toBeDisabled()
  await databaseName.fill('Sales')
  await expect(newFiles().getByLabel('Logical Name of Sales', { exact: true })).toHaveValue('Sales')
  await expect(newFiles().getByLabel('Logical Name of Sales_log', { exact: true })).toHaveValue('Sales_log')
  await expect(newFiles().getByLabel('File Name of Sales', { exact: true })).toHaveAttribute('placeholder', /^\u2066Sales\.mdf\u2069$/)
  await expect(newFiles().getByLabel('Path of Sales', { exact: true })).toHaveValue(String.raw`C:\Program Files\Microsoft SQL Server\MSSQL17.MSSQLSERVER\MSSQL\DATA`)
  await expect(newVerb('OK')).toBeEnabled()
  // Add puts a ROWS file in PRIMARY with the caret in its name, and nothing is an error yet; Remove, named after the row it
  // takes, leaves the caret on the row before. The primary data file and the only log file cannot be removed.
  await newDatabase().getByRole('button', { name: 'Add', exact: true }).click()
  await expect(newFiles().getByRole('row')).toHaveCount(4)
  await expect(newDatabase().getByText('3 of 256 files · paths are on the server server-a', { exact: true })).toBeVisible()
  await expect(newVerb('OK')).toBeEnabled()
  await expect(newFiles().getByLabel('Logical Name of File 3', { exact: true })).toBeFocused()
  // A press on OK leaves the empty name first, which must not take OK away from under the pointer: it goes back to the field.
  await newVerb('OK').click()
  await expect(newDatabase().getByText('File 3: enter a logical name.', { exact: true })).toHaveCount(1)
  await expect(newFiles().getByLabel('Logical Name of File 3', { exact: true })).toBeFocused()
  await newFiles().getByLabel('Logical Name of File 3', { exact: true }).fill('Sales2')
  await expect(newFiles().getByLabel('File Name of Sales2', { exact: true })).toHaveAttribute('placeholder', /^\u2066Sales2\.ndf\u2069$/)
  // Forced colours drop the selection's fill, so the row Remove takes is outlined.
  await page.emulateMedia({ forcedColors: 'active' })
  const selectedOutline = await newFiles().getByRole('row').nth(3).evaluate(row => getComputedStyle(row).outlineStyle)
  await page.emulateMedia({ forcedColors: null })
  expect(selectedOutline, 'forced colours: the selected file row is outlined').toBe('solid')
  await newDatabase().getByRole('button', { name: 'Remove Sales2', exact: true }).click()
  await expect(newFiles().getByRole('row')).toHaveCount(3)
  await expect(newFiles().getByLabel('Logical Name of Sales_log', { exact: true })).toBeFocused()
  await expect(newDatabase().getByRole('button', { name: 'Remove', exact: true })).toBeDisabled()
  await newFiles().getByLabel('Logical Name of Sales', { exact: true }).focus()
  await expect(newDatabase().getByRole('button', { name: 'Remove', exact: true })).toBeDisabled()
  // Ctrl+C with only a caret in a cell copies the row as shown (a placeholder's default name included), tab-separated;
  // with text selected in the field it copies that text, as any field does.
  // The caret and selection are set directly: on macOS, End and Shift+Home scroll rather than move the caret.
  const salesName = newFiles().getByLabel('Logical Name of Sales', { exact: true })
  await salesName.evaluate(field => field.setSelectionRange(field.value.length, field.value.length))
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+c`)
  await expect.poll(clipboard).toMatch(new RegExp(String.raw`^Sales\tROWS Data\tPRIMARY\t[^\t]+\t[^\t]+\tC:\\Program Files\\Microsoft SQL Server\\MSSQL17\.MSSQLSERVER\\MSSQL\\DATA\tSales\.mdf$`))
  await salesName.selectText()
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+c`)
  await expect.poll(clipboard).toBe('Sales')
  // Each filegroup list's buttons say which list they act on.
  await expect(newDatabase().getByRole('group', { name: 'Rows', exact: true }).getByRole('button', { name: 'Add Filegroup to Rows', exact: true })).toBeEnabled()
  await expect(newDatabase().getByRole('button', { name: 'Remove from Memory Optimized Data', exact: true })).toBeDisabled()
  // At 1024 x 768 a name and a path stay readable: the grid scrolls rather than squeezing them.
  const sizeBeforeNarrow = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
  await resizeWindow(application, page, 1024, 768)
  const readable = await Promise.all(['Logical Name of Sales', 'Path of Sales', 'File Name of Sales'].map(label => newFiles().getByLabel(label, { exact: true })
    .evaluate(input => Math.round(input.getBoundingClientRect().width / parseFloat(getComputedStyle(input).fontSize)))))
  await resizeWindow(application, page, ...sizeBeforeNarrow)
  // In font sizes (about two characters each): 22, 18 and 24 characters at least, the names more than the path they share.
  expect(readable[0], 'Logical Name at 1024 x 768').toBeGreaterThanOrEqual(11)
  expect(readable[1], 'Path at 1024 x 768').toBeGreaterThanOrEqual(9)
  expect(readable[2], 'File Name at 1024 x 768').toBeGreaterThanOrEqual(12)
  // Change Autogrowth over the document: percent growth, and the cell says so.
  await newFiles().getByRole('button', { name: 'Change Autogrowth of Sales', exact: true }).click()
  const autogrowth = page.getByRole('dialog', { name: 'Change Autogrowth for Sales', exact: true })
  await expect(autogrowth).toBeVisible()
  await autogrowth.getByLabel('In Percent', { exact: true }).check()
  await autogrowth.getByLabel('File Growth in Percent', { exact: true }).fill('10')
  await autogrowth.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(autogrowth).toHaveCount(0)
  await expect(newFiles().getByRole('row').nth(1)).toContainText('By 10 percent, Unlimited')
  // The path's "…" opens Locate Folder on the server; Escape leaves the path as it was.
  const locateFolder = () => page.getByRole('dialog', { name: 'Locate Folder - server-a', exact: true })
  await newFiles().getByRole('button', { name: 'Browse for the Path of Sales', exact: true }).click()
  await expect(locateFolder()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(locateFolder()).toHaveCount(0)
  // The Script drawer previews what OK runs.
  await scriptToggle(newDatabase()).click()
  await expect(drawerText(newDatabase())).toContainText('CREATE DATABASE [Sales]')
  await expect.poll(async () => (await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'createDatabase', target: { kind: 'database', name: 'Sales' } })
  await page.screenshot({ path: resolve('artifacts', 'new-database-dark.png') })
  await newVerb('OK').click()
  await expect(newDatabase()).toHaveCount(0)
  const created = (await stubCalls('actions.execute')).at(-1)
  expect(created).toMatchObject({ action: 'createDatabase', target: { kind: 'database', name: 'Sales' }, design: { containment: 'NONE', options: {}, scoped: {} } })
  expect(created.design.files.map(file => [file.name, file.fileName, file.growth])).toEqual([
    ['Sales', 'Sales.mdf', { enabled: true, unit: 'percent', by: 10 }], ['Sales_log', 'Sales_log.ldf', { enabled: true, unit: 'percent', by: 10, maxMb: 2097152 }]
  ])
  await expectSelectedExplorerRow(page, 'server-a', 'Databases', 'Sales')
  // Stop while CREATE DATABASE runs: the tab stays and says what happened; Cancel then closes it.
  await chooseNewDatabase()
  await expect(databaseName).toBeFocused()
  await databaseName.fill('Held')
  const formTop = () => databaseName.evaluate(field => Math.round(field.getBoundingClientRect().top)), formAt = await formTop()
  // Enter outside the grids is OK, as in SSMS's dialog.
  await databaseName.press('Enter')
  await expect(newVerb('Stop')).toBeVisible()
  await expect(documentState(newDatabase())).toHaveText('Creating the database…')
  await newVerb('Stop').click()
  await expect(newDatabase().getByRole('status').filter({ hasText: 'SQL Server canceled that statement' })).toBeVisible()
  // What it is doing and how it went are said beside the form, which stays where it was; Dismiss leaves nothing of it.
  expect(await formTop(), 'the form stays in place while New Database runs and once it is stopped').toBe(formAt)
  await expect(newDatabase().getByText('Create the database', { exact: true })).toHaveCount(0)
  await newDatabase().getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(newDatabase().getByText('SQL Server canceled that statement')).toHaveCount(0)
  await expect(newVerb('OK')).toBeEnabled()
  // Nor does the form move in half a window, where the verbs stand under the title.
  await newDatabase().evaluate(frame => { frame.style.maxWidth = '420px' })
  await expect.poll(formTop, 'the verbs have a row of their own').toBeGreaterThan(formAt)
  const narrowAt = await formTop()
  await newVerb('OK').click()
  await expect(newVerb('Stop')).toBeVisible()
  expect(await formTop(), 'the form stays in place in a narrow pane').toBe(narrowAt)
  await newVerb('Stop').click()
  await expect(newVerb('OK')).toBeEnabled()
  expect(await formTop(), 'the form stays in place in a narrow pane once stopped').toBe(narrowAt)
  await newVerb('Cancel').click()
  await expect(newDatabase()).toHaveCount(0)
  // A second New Database is numbered; Ctrl+S is its OK, and Escape cancels the first.
  await chooseNewDatabase()
  await expect(databaseName).toBeFocused()
  await chooseNewDatabase()
  const secondDatabase = documentFrame(page, 'New Database (2)')
  await expect(documentTab(page, 'New Database (2)')).toHaveAttribute('aria-selected', 'true')
  const secondName = secondDatabase.getByLabel('Database Name', { exact: true })
  await expect(secondName).toBeFocused()
  await secondName.fill('Sales3')
  await page.keyboard.press('Control+S')
  await expect(secondDatabase).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'createDatabase', target: { kind: 'database', name: 'Sales3' } })
  await selectOpenDocument(page, 'New Database')
  await expect(newDatabase()).toBeVisible()
  await databaseName.focus()
  await page.keyboard.press('Escape')
  await expect(newDatabase()).toHaveCount(0)
  console.log('Object action checks: New Database… comes first on Databases, names files after the database, adds and removes files with the caret kept and buttons named, keeps names and paths readable at 1024 x 768, changes autogrowth, browses the server for a path, scripts, creates and selects the database, stops a create, numbers a second tab, and takes Enter, Ctrl+S and Escape.')

  // 5c. Attach Databases (D1d) on the Databases folder: Add… reads an .mdf chosen in Locate Database Files, a data file that
  // is not found blocks OK until its path is corrected, Script sends the rows, a log file can be removed (the log is then
  // rebuilt), a database that fails rolls the first back, and OK attaches it and selects it in the folder.
  const attachDialog = () => page.getByRole('dialog', { name: 'Attach Databases', exact: true })
  const attachOk = () => attachDialog().getByRole('button', { name: 'OK', exact: true })
  const databasesGrid = () => attachDialog().getByRole('table', { name: 'Databases to attach:', exact: true })
  const databaseRow = index => databasesGrid().getByRole('row').nth(index + 1)
  const detailsGrid = name => attachDialog().getByRole('table', { name: `"${name}" database details:`, exact: true })
  const dataPicker = () => page.getByRole('dialog', { name: 'Locate Database Files - server-a', exact: true })
  const salesMdf = stubServerFiles.dataFolder + 'Sales.mdf'
  const addButton = () => attachDialog().getByRole('button', { name: 'Add…', exact: true })
  /** Add… through Locate Database Files: typing the file name and Enter, double-clicking it, or Escape (nothing added). */
  async function addDatabase(file, how = 'enter') {
    await addButton().click()
    await expect(dataPicker().getByLabel('Selected Path', { exact: true })).toHaveValue(stubServerFiles.dataFolder)
    await expect(dataPicker().getByRole('treeitem', { name: file, exact: true })).toBeVisible()
    if (how === 'double') await dataPicker().getByRole('treeitem', { name: file, exact: true }).dblclick()
    else if (how === 'escape') await dataPicker().getByLabel('File Name', { exact: true }).press('Escape')
    else {
      await dataPicker().getByLabel('File Name', { exact: true }).fill(file)
      await dataPicker().getByLabel('File Name', { exact: true }).press('Enter')
    }
    await expect(dataPicker()).toHaveCount(0)
    // Focus comes back to Add…, which stays enabled while the file is read, so it never falls out of the modal.
    await expect(addButton()).toBeFocused()
  }
  const openAttach = async () => {
    expect(await databasesMenu()).toEqual(['New Database…', 'Attach…', 'Restore Database…', 'Restore Files and Filegroups…', 'Filter Settings…', 'Refresh'])
    await chooseExplorerMenuItem(page, databases, 'Attach…')
    await expect(objectDialogProgress(attachDialog())).toHaveText('Ready')
  }
  await openAttach()
  await expect(attachDialog().getByText('Add a primary data file (.mdf) to attach its database.', { exact: true })).toBeVisible()
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'attachDatabase').map(call => [call.target, call.attach])).toEqual([[{ kind: 'server' }, undefined]])
  // Escape in the picker returns to Add…, and Escape there closes the dialog.
  await addDatabase('Sales.mdf', 'escape')
  await page.keyboard.press('Escape')
  await expect(attachDialog()).toHaveCount(0)
  await openAttach()
  await addDatabase('Sales.mdf', 'double')
  // Only .mdf files are listed; the database's name comes from the file, and Attach As starts as it.
  await expect(databaseRow(0).getByRole('cell')).toHaveText([salesMdf, 'Sales', '', /<default>/, '', ''])
  await expect(attachDialog().getByLabel('Attach As for ' + salesMdf, { exact: true })).toHaveValue('Sales')
  await expect(attachDialog().getByLabel('Owner for ' + salesMdf, { exact: true })).toHaveValue('')
  await expect(detailsGrid('Sales').getByRole('row')).toHaveCount(4)
  await expect(detailsGrid('Sales').getByRole('row').nth(2).getByRole('cell')).toHaveText(['D:\\Old\\Sales_2.ndf', 'Data', /…/, 'Not found'])
  await expect(attachOk()).toBeDisabled()
  await expect(attachDialog().getByText('A data file of Sales is not found. Correct its Current File Path, or remove the database.', { exact: true })).toBeVisible()
  // Paths keep their file names in view: Sales.mdf and Sales_log.ldf share a long folder, which gives way instead.
  await expect.poll(() => attachFileNameShown(databaseRow(0).getByRole('cell').first())).toBe(true)
  await expect.poll(() => attachFileNameShown(detailsGrid('Sales').getByRole('row').nth(1).getByRole('cell').first())).toBe(true)
  await expect.poll(() => attachFileNameShown(detailsGrid('Sales').getByRole('row').nth(3).getByRole('cell').first())).toBe(true)
  await expect.poll(() => inputShowsEnd(attachDialog().getByLabel('Current File Path for ' + stubServerFiles.dataFolder + 'Sales_log.ldf', { exact: true }))).toBe(true)
  // Chromium paints nothing of an input scrolled to its end under an ellipsis.
  expect(await attachDialog().getByLabel('Current File Path for ' + stubServerFiles.dataFolder + 'Sales_log.ldf', { exact: true }).evaluate(input => getComputedStyle(input).textOverflow)).toBe('clip')
  // Owner lines up with Attach As: both take the row height.
  const cellHeights = await Promise.all(['Attach As for ', 'Owner for '].map(async label => (await attachDialog().getByLabel(label + salesMdf, { exact: true }).boundingBox())?.height))
  expect(cellHeights[0]).toBeGreaterThan(0)
  expect(cellHeights[1]).toBe(cellHeights[0])
  await page.screenshot({ path: resolve('artifacts', 'object-actions-attach-dark.png') })
  // A corrected Current File Path waits for its check (OK stays disabled and says why); Enter asks the server whether the file is there.
  const secondFile = attachDialog().getByLabel('Current File Path for D:\\Old\\Sales_2.ndf', { exact: true })
  await secondFile.fill(stubServerFiles.dataFolder + 'Sales_2.ndf')
  await expect(attachOk()).toBeDisabled()
  await expect(attachDialog().getByText('Press Enter in a Current File Path of Sales, or leave it, to check the file.', { exact: true })).toBeVisible()
  await secondFile.press('Enter')
  await expect(detailsGrid('Sales').getByRole('row').nth(2).getByRole('cell').nth(3)).toHaveText('')
  await expect(attachOk()).toBeEnabled()
  await expect(secondFile).toBeFocused()
  expect((await stubCalls('actions.describe')).filter(call => call.files?.exists).at(-1)?.files).toEqual({ purpose: 'database', path: stubServerFiles.dataFolder + 'Sales_2.ndf', exists: true })
  await attachDialog().getByLabel('Owner for ' + salesMdf, { exact: true }).selectOption('app_owner')
  await attachDialog().getByRole('button', { name: 'Script', exact: true }).click()
  const salesFiles = ['Sales.mdf', 'Sales_2.ndf', 'Sales_log.ldf'].map(name => stubServerFiles.dataFolder + name)
  await expect.poll(async () => (await stubCalls('actions.script')).filter(call => call.action === 'attach').map(call => call.databases))
    .toEqual([[{ name: 'Sales', owner: 'app_owner', files: salesFiles, rebuildLog: false }]])
  await expect(attachDialog()).toBeVisible()
  // A second database whose log is not found: removing the log rebuilds it, and OK fails at Hr, so Sales is rolled back.
  await addDatabase('Hr.mdf')
  await expect(databasesGrid().getByRole('row')).toHaveCount(3)
  await expect(detailsGrid('Hr').getByRole('row')).toHaveCount(3)
  // Under forced colours the selected row (Hr, which Remove acts on) is Highlight, and a file that is not found keeps a mark.
  await page.emulateMedia({ forcedColors: 'active' })
  const cellBackground = row => row.getByRole('cell').first().evaluate(cell => getComputedStyle(cell).backgroundColor)
  await expect.poll(async () => await cellBackground(databaseRow(1)) !== await cellBackground(databaseRow(0))).toBe(true)
  expect(await attachDialog().getByLabel('Current File Path for D:\\Old\\Hr_log.ldf', { exact: true }).evaluate(input => getComputedStyle(input).outlineStyle)).toBe('dashed')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-attach-forced.png') })
  await page.emulateMedia({ forcedColors: 'none' })
  await attachDialog().getByLabel('Current File Path for D:\\Old\\Hr_log.ldf', { exact: true }).focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(attachDialog().getByRole('button', { name: 'Remove the Selected Log File', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(detailsGrid('Hr').getByRole('row')).toHaveCount(2)
  // The removed row's place is taken, and so is focus: it never drops out of the modal.
  await expect(attachDialog().getByLabel('Current File Path for ' + stubServerFiles.dataFolder + 'Hr.mdf', { exact: true })).toBeFocused()
  await expect(attachDialog().getByText(/^No log file is listed, so SQL Server will rebuild the log \(FOR ATTACH_REBUILD_LOG\)\./)).toBeVisible()
  await attachOk().click()
  await expect(objectDialogProgress(attachDialog())).toHaveText('Error')
  await expect(databaseRow(0).getByRole('cell').nth(4)).toHaveText('Rolled Back')
  await expect(databaseRow(1).getByRole('cell').nth(4)).toHaveText('Error')
  await expect(databaseRow(1).getByRole('cell').nth(5)).toHaveText(/^Msg 5120: Unable to open the physical file/)
  // Message is the widest column, so an error stays a few lines, and Status fits its longest words.
  const columnWidths = await databaseRow(1).getByRole('cell').evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().width))
  expect(Math.max(...columnWidths), `Message is the widest of ${columnWidths}`).toBe(columnWidths[5])
  expect(await databaseRow(0).getByRole('cell').nth(4).evaluate(cell => cell.scrollWidth <= cell.clientWidth)).toBe(true)
  // The whole Rolled Back explanation is shown (it wraps), not only a tooltip.
  await expect(databaseRow(0).getByRole('cell').nth(5)).toHaveText('The attach succeeded but was rolled back because another database failed to attach.')
  expect(await databaseRow(0).getByRole('cell').nth(5).evaluate(cell => cell.scrollWidth <= cell.clientWidth && cell.scrollHeight <= cell.clientHeight)).toBe(true)
  expect((await stubCalls('actions.execute')).filter(call => call.action === 'attach').at(-1)?.databases).toEqual([
    { name: 'Sales', owner: 'app_owner', files: salesFiles, rebuildLog: false }, { name: 'Hr', files: [stubServerFiles.dataFolder + 'Hr.mdf'], rebuildLog: true }])
  await page.screenshot({ path: resolve('artifacts', 'object-actions-attach-failed-dark.png') })
  await attachDialog().getByLabel('Attach As for ' + stubServerFiles.dataFolder + 'Hr.mdf', { exact: true }).focus()
  await attachDialog().getByRole('button', { name: 'Remove the Selected Database', exact: true }).click()
  await expect(databasesGrid().getByRole('row')).toHaveCount(2)
  await expect(attachDialog().getByLabel('Attach As for ' + salesMdf, { exact: true })).toBeFocused()
  // New Database (5b) made a Sales already, so this one is attached as SalesCopy.
  await attachDialog().getByLabel('Attach As for ' + salesMdf, { exact: true }).fill('SalesCopy')
  await attachOk().click()
  await expect(attachDialog()).toHaveCount(0)
  expect((await stubCalls('actions.execute')).filter(call => call.action === 'attach').at(-1)?.databases).toEqual([{ name: 'SalesCopy', owner: 'app_owner', files: salesFiles, rebuildLog: false }])
  await expectSelectedExplorerRow(page, 'server-a', 'Databases', 'SalesCopy')
  console.log('Object action checks: Attach Databases reads an .mdf chosen in Locate Database Files (Enter, double-click or Escape, focus back on Add…), keeps file names in view, blocks OK while a data file is not found or a typed one unchecked, checks a corrected path on Enter, marks the selection under forced colours, keeps focus in the dialog after Remove, scripts its rows, rebuilds a removed log, shows a rolled-back attach per row, and selects the attached database.')
  // 5d. Restore Database (D1e, run by D1f): AppData's history plans
  // the full, differential and log backups; the grid's checkboxes wait for Manual Selection; master is a source but never a
  // destination; the Backup Timeline draws its marks whole and moves its slider by keys; Script previews the plan; Prompt
  // before restoring each backup is greyed (critic A22).
  const restoreFrame = name => documentFrame(page, 'Restore Database - ' + name)
  const restoreSection = (title, name = 'AppData') => frameSection(restoreFrame(name), title)
  expect(await page.evaluate(() => window.__variaRestore.open('AppData'))).toEqual(expect.any(String))
  await expect(documentTab(page, 'Restore Database - AppData')).toBeVisible()
  const restoreTo = restoreSection('General').getByRole('textbox', { name: 'Restore To:', exact: true })
  await expect(restoreTo).toHaveText('The last backup taken (2026-10-29 13:00:00)')
  await expect(restoreSection('General').getByRole('checkbox', { checked: true })).toHaveCount(3)
  const restoreSource = restoreSection('General').getByRole('combobox', { name: 'Database:', exact: true }).first()
  await expect(restoreSource).toHaveValue('AppData')
  await expect(restoreSource.getByRole('option', { name: 'master', exact: true })).toBeEnabled()
  // Restore to reads as one line in a field's size, not the page's 16 px.
  await expect(restoreTo).toHaveCSS('font-size', '12px')
  expect((await restoreTo.boundingBox()).height).toBeLessThanOrEqual(32)
  // The grid's checkboxes take clicks only while Manual Selection is checked; its scroller is a named tab stop.
  const manual = restoreSection('General').getByRole('checkbox', { name: 'Manual selection', exact: true })
  const setBoxes = restoreSection('General').getByRole('region', { name: 'Backup sets to restore:', exact: true }).getByRole('checkbox')
  await expect(setBoxes).toHaveCount(3)
  for (const box of await setBoxes.all()) await expect(box).toBeDisabled()
  await manual.check()
  for (const box of await setBoxes.all()) await expect(box).toBeEnabled()
  await manual.uncheck()
  await expect(setBoxes.first()).toBeDisabled()
  const setsRegion = restoreSection('General').getByRole('region', { name: 'Backup sets to restore:', exact: true })
  await setsRegion.focus()
  await expect(setsRegion).toBeFocused()
  await expect(restoreSection('Files').getByRole('table', { name: 'Restore the database files as', exact: true })).toBeVisible()
  await expect(restoreSection('General').getByRole('button', { name: 'Verify Backup Media', exact: true })).toBeDisabled()
  await expect(restoreSection('Options').getByRole('checkbox', { name: 'Prompt before restoring each backup', exact: true })).toBeDisabled()
  await expect(restoreSection('Options').getByRole('checkbox', { name: 'Take tail-log backup before restore', exact: true })).toBeChecked()
  await restoreSection('General').getByRole('button', { name: 'Timeline…', exact: true }).click()
  const timeline = page.getByRole('dialog', { name: 'Backup Timeline', exact: true })
  // The dialog takes its own width (min(560px, 100vw - 48px)), not the sub-dialog's 420 px.
  const timelineWidth = await timeline.evaluate(element => ({ width: element.getBoundingClientRect().width, expected: Math.min(560, innerWidth - 48) }))
  expect(Math.abs(timelineWidth.width - timelineWidth.expected)).toBeLessThanOrEqual(1)
  // In the Day window the marks keep their pixel size: the full backup a 14 px triangle, the log a 3 px tick, and the
  // differential's triangle smaller than the full's.
  const markBox = async selector => (await timeline.locator(selector).first().boundingBox())
  const [fullMark, differentialMark, logMark] = [await markBox(part.restoreTimelineFull), await markBox(part.restoreTimelineDifferential), await markBox(part.restoreTimelineLog)]
  expect(fullMark.width).toBeGreaterThanOrEqual(13)
  expect(differentialMark.width).toBeLessThan(fullMark.width)
  expect(logMark.width).toBeGreaterThanOrEqual(2.5)
  // Marks at the window's ends show whole: inside the track.
  const trackBox = await timeline.getByRole('slider', { name: 'Point in Time', exact: true }).boundingBox()
  for (const mark of [fullMark, differentialMark, logMark]) expect(mark.x + mark.width).toBeLessThanOrEqual(trackBox.x + trackBox.width + 0.5)
  await expect(timeline.locator(part.restoreTimelineSwatch)).toHaveCount(4)
  // Under forced colours the marks, the band and the legend's samples take system colours that differ from Canvas.
  await page.emulateMedia({ forcedColors: 'active' })
  const forcedFills = await timeline.evaluate((element, selectors) => {
    const fill = selector => getComputedStyle(element.querySelector(selector)).fill
    const probe = element.appendChild(document.createElement('div'))
    probe.style.backgroundColor = 'Canvas'
    const canvas = getComputedStyle(probe).backgroundColor
    probe.remove()
    return { background: canvas, marks: selectors.map(fill), swatch: getComputedStyle(element.querySelector(selectors.at(-1) + ' polygon')).fill }
  }, [part.restoreTimelineFull, part.restoreTimelineLog, part.restoreTimelineCovered, part.restoreTimelineSwatch])
  for (const fill of [...forcedFills.marks.slice(0, 3), forcedFills.swatch]) expect(fill, JSON.stringify(forcedFills)).not.toBe(forcedFills.background)
  await page.emulateMedia({ forcedColors: 'none' })
  await timeline.getByLabel('Timeline Interval:', { exact: true }).selectOption({ label: 'Hour' })
  const slider = timeline.getByRole('slider', { name: 'Point in Time', exact: true })
  await slider.focus()
  await slider.press('Home')
  await expect(slider).toHaveAttribute('aria-valuetext', '2026-10-29 12:00:00')
  // The slider's focus ring is the app's 2 px.
  await expect(slider).toHaveCSS('outline-width', '2px')
  await expect(timeline.getByRole('radio', { name: 'Specific date and time', exact: true })).toBeChecked()
  await slider.press('ArrowRight')
  await expect(slider).toHaveAttribute('aria-valuetext', '2026-10-29 12:01:00')
  // The Time field follows the point and moves it: typed minutes build up (0 then 5 is 05), and its picker opens over the
  // dialog, where Escape closes only the picker.
  const pointTime = timeline.getByRole('group', { name: 'Time', exact: true })
  await expect(pointTime.getByRole('spinbutton', { name: 'Minutes', exact: true })).toHaveValue('01')
  await pointTime.getByRole('spinbutton', { name: 'Minutes', exact: true }).focus()
  await page.keyboard.type('05')
  await expect(slider).toHaveAttribute('aria-valuetext', '2026-10-29 12:05:00')
  await pointTime.getByRole('button', { name: 'Choose a Time', exact: true }).click()
  const pointPicker = page.getByRole('dialog', { name: 'Choose a Time', exact: true })
  // Typing 05 completed the minutes and moved on, so the picker opens on the seconds.
  await expect(pointPicker.getByRole('listbox', { name: 'Seconds', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowDown')
  await expect(slider).toHaveAttribute('aria-valuetext', '2026-10-29 12:06:00')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-timeline-time-picker.png') })
  await page.keyboard.press('Escape')
  await expect(pointPicker).toHaveCount(0)
  await expect(timeline).toBeVisible()
  await expect(slider).toHaveAttribute('aria-valuetext', '2026-10-29 12:05:00')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-timeline.png') })
  await timeline.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(timeline).toHaveCount(0)
  await expect(restoreTo).toHaveText('2026-10-29 12:05:00')
  await scriptToggle(restoreFrame('AppData')).click()
  await expect(drawerText(restoreFrame('AppData'))).toHaveValue(restoreScript.replaceAll('\r\n', '\n'))
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'restore', target: { kind: 'database', name: 'AppData' }, identity: { id: 5 },
    restore: { stopAt: '2026-10-29T12:05:00', recovery: 'recovery', tailLog: { noRecovery: true }, sets: [{ type: 'full', file: 1 }, { type: 'differential', file: 2 }, { type: 'log', file: 1 }] } })
  // Restoring over master is refused with the reason, and nothing more is scripted for it.
  const scripted = (await stubCalls('actions.script')).length
  await restoreSection('General').getByRole('combobox', { name: 'Database:', exact: true }).last().fill('master')
  await expect(restoreSection('General', 'master').getByText('Restore system databases with T-SQL; it needs single-user mode or a stopped Agent.').first()).toBeVisible()
  await expect(scriptDrawer(restoreFrame('master')).getByText('Restore system databases with T-SQL; it needs single-user mode or a stopped Agent.', { exact: true })).toBeVisible()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-dark.png') })
  expect((await stubCalls('actions.script')).length).toBe(scripted)
  // Select backup devices lists its files in a list eight rows tall, not a one-row spin box.
  await restoreSection('General', 'master').getByRole('radio', { name: 'Device', exact: true }).click()
  await restoreSection('General', 'master').getByRole('button', { name: 'Select backup devices', exact: true }).click()
  const devicesDialog = page.getByRole('dialog', { name: 'Select backup devices', exact: true })
  expect((await devicesDialog.getByRole('listbox', { name: 'Backup Media:', exact: true }).boundingBox()).height).toBeGreaterThanOrEqual(150)
  const mediaLabel = name => devicesDialog.getByText(name, { exact: true }).evaluate(label => {
    const { fontSize, color } = getComputedStyle(label)
    return [fontSize, color]
  })
  expect(await mediaLabel('Backup Media:')).toEqual(await mediaLabel('Backup Media Type:'))
  await devicesDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(devicesDialog).toHaveCount(0)
  // The tab names the destination, as the frame's title does.
  await expect(documentTab(page, 'Restore Database - master')).toBeVisible()
  await closeDocumentButton(page, 'Restore Database - master').click()
  await expect(documentTab(page, 'Restore Database - master')).toHaveCount(0)
  console.log('Object action checks: Restore Database (test hook) plans the history\'s backups, takes grid clicks only under Manual Selection, refuses master only as the destination, greys Prompt with its reason, draws the Backup Timeline\'s marks whole (and under forced colours) and moves its point by keys and its Time field, scripts the plan, and lists backup media eight rows tall.')

  // 5c. Restore Database runs (D1f). The Databases folder's Restore Database… opens it on the history's first database, and a
  // database's Tasks › Restore › Database… on that database. Close existing connections makes Restore ask first, Cancel in
  // focus, drawn as the default and last, Escape answering it and focus going back to Restore, which is disabled while the bar
  // asks (owner decision 4); the Run panel lists the backend's steps with the full backup's RESTORE at 40 % (about 13 % of
  // three sets) while the sections say their choices in a line; Stop over a database that existed asks first (Keep restoring
  // in focus and last, focus back on Stop), and the outcome, a status rather than an error, names the state SQL Server left
  // (critic A12). Without the confirm's fact it runs at once, and ends restored.
  await chooseExplorerMenuItem(page, databases, 'Restore Database…')
  await expect(documentTab(page, 'Restore Database - AppData')).toBeVisible()
  await expect(restoreSection('General').getByRole('checkbox', { checked: true })).toHaveCount(3)
  await closeDocumentButton(page, 'Restore Database - AppData').click()
  await expect(documentTab(page, 'Restore Database - AppData')).toHaveCount(0)
  await chooseExplorerMenuItem(page, appData, ['Tasks', 'Restore', 'Database…'])
  await expect(documentTab(page, 'Restore Database - AppData')).toBeVisible()
  await expect(restoreSection('General').getByRole('checkbox', { checked: true })).toHaveCount(3)
  const runFrame = restoreFrame('AppData')
  const restoreVerb = name => documentVerb(runFrame, 'Restore Database - AppData', name)
  const restoreRuns = async () => (await stubCalls('actions.execute')).filter(call => call.action === 'restore')
  const stubCancels = () => application.evaluate(() => globalThis.variaStub.cancels.length)
  await restoreSection('Options').getByRole('checkbox', { name: 'Close existing connections to destination database', exact: true }).check()
  const restoreScroll = () => restoreSection('Options').evaluate(section => { let column = section; while (column && column.scrollTop === 0) column = column.parentElement; return column?.scrollTop ?? 0 })
  const scrolled = await restoreScroll()
  expect(scrolled, 'Options is below the fold').toBeGreaterThan(0)
  const sectionTop = () => restoreSection('Options').evaluate(section => Math.round(section.getBoundingClientRect().top)), sectionAt = await sectionTop()
  // Each file's name shows, whatever its folder's length.
  for (const file of ['AppData', 'AppData_log', 'AppData_2']) await expect.poll(() => inputShowsEnd(runFrame.getByLabel(`Restore ${file} as`, { exact: true }))).toBe(true)
  await restoreVerb('Restore').click()
  const runConfirm = page.getByRole('alertdialog', { name: 'Restore Database', exact: true })
  await expect(runConfirm).toContainText('Closing existing connections ends 1 session in AppData, and rolls back any open transaction.')
  await expect(runConfirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  // Restore and Stop ask in popovers. Even a wrapped question has its own row above both answers.
  const answersBelowQuestion = async question => {
    const text = await question.evaluate(dialog => dialog.ownerDocument.getElementById(dialog.getAttribute('aria-describedby')).getBoundingClientRect().bottom)
    for (const button of await question.getByRole('button').all()) expect((await button.boundingBox()).y).toBeGreaterThanOrEqual(text)
  }
  await answersBelowQuestion(runConfirm)
  expect(await sectionTop(), 'the question lies over the form and moves nothing').toBe(sectionAt)
  expect(await restoreScroll(), 'the page stays where it was while Restore checks and asks').toBe(scrolled)
  // Danger first, the safe default last and drawn as the default whether or not focus shows (its ring is a box shadow).
  expect(await runConfirm.getByRole('button').allTextContents()).toEqual(['Restore', 'Cancel'])
  expect(await runConfirm.getByRole('button', { name: 'Cancel', exact: true }).evaluate(button => getComputedStyle(button).boxShadow)).not.toBe('none')
  await expect(restoreVerb('Restore')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(runConfirm).toHaveCount(0)
  await expect(restoreVerb('Restore')).toBeFocused()
  expect(await restoreRuns()).toHaveLength(0)
  // In half a window, where the verbs start at the left, the question stays over its own document.
  for (const width of [500, 360]) {
    await runFrame.evaluate((frame, max) => { frame.style.maxWidth = `${max}px` }, width)
    await restoreVerb('Restore').click()
    await expect(runConfirm).toBeVisible()
    const [form, asked] = await Promise.all([runFrame.boundingBox(), runConfirm.boundingBox()])
    expect([asked.x >= form.x, asked.x + asked.width <= form.x + form.width], `the question stays over a document ${width} px wide`).toEqual([true, true])
    await page.keyboard.press('Escape')
    await expect(restoreVerb('Restore')).toBeFocused()
  }
  await runFrame.evaluate(frame => { frame.style.maxWidth = '' })
  await restoreVerb('Restore').click()
  await runConfirm.getByRole('button', { name: 'Restore', exact: true }).click()
  const runPanel = runFrame.getByRole('region', { name: 'Restoring AppData', exact: true })
  await expect(runPanel.getByRole('progressbar', { name: 'Restoring AppData', exact: true })).toHaveAttribute('aria-valuenow', '13')
  const runStatuses = panel => panel.getByRole('listitem').evaluateAll(items => items.map(item => item.dataset.status))
  await expect.poll(() => runStatuses(runPanel)).toEqual(['done', 'done', 'running', 'pending', 'pending', 'pending'])
  await expect(runPanel.getByRole('listitem').nth(2)).toContainText('Restore the full backup (AppData.bak, position 1)')
  await expect(documentState(runFrame)).toContainText('Restoring · about 13 %')
  await expect(restoreSection('General').getByRole('checkbox')).toHaveCount(0)
  expect((await restoreRuns()).at(-1)).toMatchObject({ target: { kind: 'database', name: 'AppData' }, identity: { id: 5 },
    restore: { closeConnections: true, replace: false, recovery: 'recovery', tailLog: { noRecovery: true }, sets: [{ type: 'full', file: 1 }, { type: 'differential', file: 2 }, { type: 'log', file: 1 }] } })
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-run.png') })
  const cancelsBefore = await stubCancels()
  await restoreVerb('Stop').click()
  const stopConfirm = page.getByRole('alertdialog', { name: 'Stop the restore', exact: true })
  await expect(stopConfirm).toContainText('Stop the restore? Stopping leaves AppData restoring and unusable until a restore finishes.')
  await expect(stopConfirm.getByRole('button', { name: 'Keep restoring', exact: true })).toBeFocused()
  expect(await stopConfirm.getByRole('button').allTextContents()).toEqual(['Stop', 'Keep restoring'])
  await answersBelowQuestion(stopConfirm)
  await page.keyboard.press('Escape')
  await expect(stopConfirm).toHaveCount(0)
  await expect(runPanel).toBeVisible()
  await expect(restoreVerb('Stop')).toBeFocused()
  expect(await stubCancels()).toBe(cancelsBefore)
  await restoreVerb('Stop').click()
  await stopConfirm.getByRole('button', { name: 'Stop', exact: true }).click()
  const stoppedPanel = runFrame.getByRole('region', { name: 'Stopped restoring AppData', exact: true })
  await expect(stoppedPanel.getByRole('heading', { name: 'Stopped restoring AppData', exact: true })).toBeFocused()
  await expect(stoppedPanel.getByRole('status')).toContainText('AppData is restoring, in single-user mode, and cannot be used until a restore finishes.')
  await expect(stoppedPanel.getByRole('alert')).toHaveCount(0)
  const warningIcon = await stoppedPanel.locator(part.restoreWarningIcon).boundingBox()
  const warningText = await stoppedPanel.getByRole('status').boundingBox()
  expect(Math.abs(warningIcon.y - warningText.y), 'the stop icon sits on the first line').toBeLessThanOrEqual(2)
  await expect.poll(() => runStatuses(stoppedPanel)).toEqual(['done', 'done', 'cancelled', 'skipped', 'skipped', 'skipped'])
  await expect(stoppedPanel.getByRole('listitem').nth(2)).toContainText('40 %')
  await expect(stoppedPanel.getByRole('button', { name: 'Restore again', exact: true })).toBeEnabled()
  await expect(documentState(runFrame)).toContainText('Stopped')
  expect(await stubCancels()).toBe(cancelsBefore + 1)
  // The whole sections are back at the one the list marks.
  await expect(runFrame.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Options', exact: true })).toHaveAttribute('aria-current', 'location')
  await expect.poll(restoreScroll).toBeGreaterThan(0)
  await expect(restoreSection('Options').getByRole('heading', { name: 'Options', exact: true })).toBeInViewport()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-stop.png') })
  await restoreSection('Options').getByRole('checkbox', { name: 'Close existing connections to destination database', exact: true }).uncheck()
  await restoreVerb('Restore').click()
  const restoredPanel = runFrame.getByRole('region', { name: 'Restored AppData', exact: true })
  await expect(restoredPanel).toContainText('AppData is online.')
  await expect.poll(() => runStatuses(restoredPanel)).toEqual(['done', 'done', 'done', 'done'])
  await expect(runConfirm).toHaveCount(0)
  await expect(documentState(runFrame)).toContainText('Restored')
  expect(await restoreRuns()).toHaveLength(2)
  await closeDocumentButton(page, 'Restore Database - AppData').click()
  await expect(documentTab(page, 'Restore Database - AppData')).toHaveCount(0)
  console.log('Object action checks: Restore Database opens from the Databases folder and from Tasks › Restore › Database…, asks before closing connections (Restore disabled meanwhile, Cancel last, the default and in focus, Escape answering and focus back on Restore), shows the steps and the RESTORE\'s percent while the sections summarise, asks before Stop over a database that existed (Keep restoring last and in focus, focus back on Stop), names what Stop left as a status with focus on the panel title, and runs at once to Restored without the confirm\'s fact.')

  // 5d. Restore Files and Filegroups (D1g): the Databases folder's item and a database's Tasks › Restore › Files and Filegroups…
  // open it on AppData. The grid lists the full backup's data files, the PRIMARY one greyed online with its reason shown and
  // read as its description, and Restore as filegroup shows each row's filegroup first; once a file is checked, so is the log
  // after it, which cannot be unchecked. Varia's log backup is on for an online FULL database and STANDBY greyed (SQL Server
  // refuses it online), its reason shown and read; the options' labels take the fields' body size. Script shows actions.script's
  // text for the restoreFiles request, and Restore runs at once to Restored with its four steps, focus on the Run panel's title.
  const filesTitle = 'Restore Files and Filegroups - AppData'
  await chooseExplorerMenuItem(page, databases, 'Restore Files and Filegroups…')
  await expect(documentTab(page, filesTitle)).toBeVisible()
  await closeDocumentButton(page, filesTitle).click()
  await expect(documentTab(page, filesTitle)).toHaveCount(0)
  await chooseExplorerMenuItem(page, appData, ['Tasks', 'Restore', 'Files and Filegroups…'])
  await expect(documentTab(page, filesTitle)).toBeVisible()
  const filesFrame = documentFrame(page, filesTitle)
  const filesSection = title => frameSection(filesFrame, title)
  await expect(filesSection('Files')).toHaveCount(0)
  await expect(filesSection('General').getByRole('combobox', { name: 'To Database:', exact: true })).toHaveValue('AppData')
  const backupSetsGrid = filesSection('General').getByRole('region', { name: 'Select the backup sets to restore:', exact: true })
  await expect(backupSetsGrid.getByRole('row')).toHaveCount(4)
  const logBox = backupSetsGrid.getByRole('checkbox', { name: 'Restore AppData-Log (2026-10-29 13:00:00)', exact: true })
  await expect(logBox).toBeDisabled()
  await expect(logBox).not.toBeChecked()
  const primaryBox = backupSetsGrid.getByRole('checkbox', { name: 'Restore AppData from AppData-Full (2026-10-29 08:00:00)', exact: true })
  await expect(primaryBox).toBeDisabled()
  await expect(primaryBox).toHaveAccessibleDescription(/^A file of the PRIMARY filegroup restores only offline/)
  await expect(filesSection('General').getByText(/^A file of the PRIMARY filegroup restores only offline/)).toBeVisible()
  await expect(documentVerb(filesFrame, filesTitle, 'Restore')).toBeDisabled()
  // Restore as filegroup: each row shows the filegroup its checkbox names, in its own first column.
  const asFilegroup = filesSection('Options').getByRole('checkbox', { name: 'Restore as filegroup', exact: true })
  await asFilegroup.check()
  await expect(backupSetsGrid.getByRole('columnheader', { name: 'Filegroup', exact: true })).toBeVisible()
  await expect(backupSetsGrid.getByRole('row').filter({ has: page.getByRole('checkbox', { name: 'Restore Archive from AppData-Full (2026-10-29 08:00:00)', exact: true }) }).getByRole('cell').nth(1)).toHaveText('Archive')
  await asFilegroup.uncheck()
  await expect(backupSetsGrid.getByRole('columnheader', { name: 'Filegroup', exact: true })).toHaveCount(0)
  await backupSetsGrid.getByRole('checkbox', { name: 'Restore AppData_2 from AppData-Full (2026-10-29 08:00:00)', exact: true }).check()
  await expect(logBox).toBeChecked()
  await expect(filesSection('Options').getByRole('checkbox', { name: 'Back up the log and restore it to bring the files online (WITH COPY_ONLY)', exact: true })).toBeChecked()
  const standbyRadio = filesSection('Options').getByRole('radio', { name: /\(RESTORE WITH STANDBY\)$/ })
  await expect(standbyRadio).toBeDisabled()
  await expect(standbyRadio).toHaveAccessibleDescription(/^RESTORE WITH STANDBY conflicts with an online restore/)
  await expect(filesSection('Options').getByRole('checkbox', { name: 'Prompt before restoring each backup', exact: true })).toHaveAccessibleDescription('Not yet available')
  await expect(filesSection('Options').getByRole('radio', { name: /\(RESTORE WITH RECOVERY\)$/ })).toBeChecked()
  // The options' labels and the grid's title take the fields' body size (the metric token), not the page's 16 px.
  const bodySize = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--varia-size-md').trim())
  expect(await standbyRadio.evaluate(radio => getComputedStyle(radio.closest('label')).fontSize)).toBe(bodySize)
  expect(await backupSetsGrid.evaluate(grid => getComputedStyle(document.getElementById(grid.getAttribute('aria-labelledby'))).fontSize)).toBe(bodySize)
  await expect(filesSection('Options').getByRole('table', { name: 'Restore the database files as', exact: true }).getByRole('textbox', { name: 'Restore AppData_2 as', exact: true })).toBeVisible()
  await scriptToggle(filesFrame).click()
  await expect(drawerText(filesFrame)).toHaveValue(restoreFilesScript.replaceAll('\r\n', '\n'))
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'restoreFiles', target: { kind: 'database', name: 'AppData' }, identity: { id: 5 },
    restoreFiles: { files: ['AppData_2'], filegroups: [], recovery: 'recovery', sets: [{ type: 'full', file: 1 }, { type: 'log', file: 1 }], logBackup: { file: expect.stringMatching(/AppData_LogBackup_.*\.bak$/) } } })
  await page.screenshot({ path: resolve('artifacts', 'object-actions-restore-files.png') })
  await scriptToggle(filesFrame).click()
  await documentVerb(filesFrame, filesTitle, 'Restore').click()
  const filesDone = filesFrame.getByRole('region', { name: 'Restored AppData', exact: true })
  await expect(filesDone).toContainText('AppData is online.')
  await expect(filesDone.getByRole('listitem')).toHaveText([/^Done: Restore the files/, /^Done: Restore log backup/, /^Done: Back up the log/, /^Done: Restore the log backup/])
  // Restore ran at once (no confirm bar) and took the verb that had focus away: the Run panel's title has it.
  await expect(filesDone.getByRole('heading', { name: 'Restored AppData', exact: true })).toBeFocused()
  expect((await stubCalls('actions.execute')).filter(call => call.action === 'restoreFiles')).toHaveLength(1)
  await closeDocumentButton(page, filesTitle).click()
  await expect(documentTab(page, filesTitle)).toHaveCount(0)
  console.log('Object action checks: Restore Files and Filegroups opens from the Databases folder and from Tasks › Restore › Files and Filegroups…, lists the full backup\'s files in Select the backup sets to restore (PRIMARY\'s greyed online with its reason, each filegroup named under Restore as filegroup) with the log after it checked once a file is, offers the log backup with STANDBY greyed online and its reason read, draws the options at the body size, scripts the restoreFiles request, and runs to Restored with its four steps and focus on the Run panel.')

  // 8. New Login (D2a): Security › New › Login… opens "Login - New" with SSMS's pages and defaults; the password fields are masked
  // and keep what was typed across pages; Script (clipboard and a query window, so AutoRecover too) never carries the password,
  // which goes only with OK; PASSWORD_POLICY keeps the dialog and its password; Stop answers Stopped with the steps; OK adds the
  // login, and Logins shows and selects it. New Login… on the Logins folder opens the same dialog. User Mapping (D2b) maps
  // AppData with the login's name, a schema chosen in Select Schema and a role, by pointer and by keys, never the offline Archive
  // or the read-only Ledger.
  const loginDialog = () => page.getByRole('dialog', { name: 'Login - New', exact: true })
  const typed = 'Typed-Z9q-' + Date.now().toString(36)
  // Logins listed first: OK reloads that folder and selects the new login (a folder Object Explorer has not listed stays so).
  await expandExplorerPath(page, 'server-a', 'Security', 'Logins')
  expect(await menuOf('server-a', 'Security')).toContain('New')
  await chooseExplorerMenuItem(page, ['server-a', 'Security'], ['New', 'Login…'])
  await expect(loginDialog()).toBeVisible()
  await expect(objectDialogProgress(loginDialog())).toHaveText('Ready')
  expect(await loginDialog().getByRole('navigation', { name: 'Select a page', exact: true }).getByRole('button').allTextContents()).toEqual(['General', 'Server Roles', 'User Mapping', 'Securables', 'Status'])
  // A Windows server: Windows authentication, so the password fields are greyed until SQL Server authentication is chosen.
  await expect(loginDialog().getByRole('radio', { name: 'Windows authentication', exact: true })).toBeChecked()
  await expect(passwordField(loginDialog(), 'Password')).toBeDisabled()
  // Their labels grey with them, as the option checkboxes' do.
  const labelColor = locator => locator.evaluate(input => getComputedStyle(input.labels[0]).color)
  expect(await labelColor(passwordField(loginDialog(), 'Password')), 'a disabled password row\'s label is dimmed').not.toBe(await labelColor(loginDialog().getByRole('textbox', { name: 'Login Name', exact: true })))
  // The dialog opens ready for the name. Below it, every field stays where it is whichever kind is chosen.
  const loginName = () => loginDialog().getByRole('textbox', { name: 'Login Name', exact: true })
  await expect(loginName()).toBeFocused()
  const fieldsBelow = () => Promise.all([loginDialog().getByRole('checkbox', { name: 'Enforce password policy', exact: true }), ...['Certificate Name', 'Default Database'].map(name => loginDialog().getByRole('combobox', { name, exact: true }))]
    .map(async field => (await field.boundingBox()).y))
  const belowBefore = await fieldsBelow()
  for (const name of ['Microsoft Entra authentication', 'Mapped to asymmetric key', 'Windows authentication']) {
    await loginDialog().getByRole('radio', { name, exact: true }).check()
    expect(await fieldsBelow(), `${name} moves no field`).toEqual(belowBefore)
  }
  // OK without a name, from another page: General opens at Login name, and the message moves nothing in the form.
  const nameBox = await loginName().boundingBox()
  await loginDialog().getByRole('button', { name: 'Status', exact: true }).click()
  await loginDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(loginDialog().getByRole('alert')).toBeVisible()
  await expect(loginName()).toBeFocused()
  await expect(loginName()).toHaveAttribute('aria-invalid', 'true')
  expect(await loginName().boundingBox()).toEqual(nameBox)
  await loginDialog().getByRole('radio', { name: 'SQL Server authentication', exact: true }).check()
  await expect(loginDialog().getByLabel('Password', { exact: true }), 'only the Password field is named Password').toHaveCount(1)
  await loginDialog().getByRole('textbox', { name: 'Login Name', exact: true }).fill('app_reader')
  await passwordField(loginDialog(), 'Password').fill(typed)
  await passwordField(loginDialog(), 'Confirm Password').fill(typed)
  await expect(loginDialog().getByText('Passwords match.', { exact: true })).toBeVisible()
  expect(await fieldsBelow(), 'choosing a kind and matching passwords move no field').toEqual(belowBefore)
  // However long the password is, it stops before those words.
  const passwordEnd = await passwordField(loginDialog(), 'Confirm Password').evaluate(input => input.getBoundingClientRect().right - parseFloat(getComputedStyle(input).paddingRight))
  expect(passwordEnd, 'the password ends before Passwords match').toBeLessThanOrEqual((await loginDialog().getByText('Passwords match.', { exact: true }).boundingBox()).x)
  // The narrow frame (1024 × 768 at 150 %): General, taller than the dialog, scrolls inside it above OK, and the password
  // fields line up with Login name.
  await resizeWindow(application, page, 1024, 768)
  await zoom(1.5)
  await expect(objectDialogTabs(loginDialog())).toHaveCount(5)
  await expect(objectDialogTabs(loginDialog()).first()).toHaveAttribute('aria-selected', 'true')
  // "Select a page" is a row of tabs, the Connection and Progress boxes wrap onto a row of their own inside the dialog, and the
  // page keeps its room; forced colours mark the selected tab alone.
  const narrowFrame = async () => {
    const boxes = await Promise.all([loginDialog(), objectDialogTabs(loginDialog()).first(), objectDialogConnection(loginDialog()), loginDialog().getByRole('region', { name: 'Progress', exact: true }), loginDialog().getByRole('tabpanel')].map(locator => locator.boundingBox()))
    if (boxes.some(box => !box)) return 'not laid out'
    const [form, tab, connection, progress, shown] = boxes
    const inside = box => box.width >= 100 && box.x >= form.x - 1 && box.x + box.width <= form.x + form.width + 1 && box.y >= tab.y + tab.height - 1 && box.y + box.height <= form.y + form.height
    return { viewport: await page.evaluate(() => innerWidth < 768), tab: tab.height <= 40, boxes: inside(connection) && inside(progress), page: shown.height >= form.height * 0.3 }
  }
  await expect.poll(narrowFrame, 'the narrow frame: a short tab row, both boxes inside the dialog below it, and room for the page').toEqual({ viewport: true, tab: true, boxes: true, page: true })
  await page.emulateMedia({ forcedColors: 'active' })
  const bars = await objectDialogTabs(loginDialog()).evaluateAll(tabs => tabs.slice(0, 2).map(tab => getComputedStyle(tab).borderBottomColor))
  await page.emulateMedia({ forcedColors: null })
  expect(bars[0], 'forced colours: the selected tab\'s bar differs from an unselected tab\'s').not.toBe(bars[1])
  const loginPage = objectDialogPage(loginDialog())
  const loginOk = loginDialog().getByRole('button', { name: 'OK', exact: true })
  const narrowLogin = async () => {
    const boxes = await Promise.all([loginPage, loginOk, loginDialog().getByRole('textbox', { name: 'Login Name', exact: true }), passwordField(loginDialog(), 'Password')].map(locator => locator.boundingBox()))
    if (boxes.some(box => !box)) return 'not laid out'
    const [shown, ok, name, secret] = boxes
    return { above: shown.y + shown.height <= ok.y + 1, scrolls: await loginPage.evaluate(element => element.scrollHeight > element.clientHeight), aligned: Math.abs(name.x - secret.x) <= 1 }
  }
  await expect.poll(narrowLogin, 'the narrow frame: General ends above OK and scrolls, and Password lines up with Login name').toEqual({ above: true, scrolls: true, aligned: true })
  const language = loginDialog().getByRole('combobox', { name: 'Default Language', exact: true })
  await language.scrollIntoViewIfNeeded()
  await expect(language).toBeInViewport()
  const [languageBox, loginOkBox] = await Promise.all([language.boundingBox(), loginOk.boundingBox()])
  expect(languageBox.y + languageBox.height, 'Default language scrolls into view above OK').toBeLessThanOrEqual(loginOkBox.y)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-new-login-narrow-dark.png') })
  await zoom(zoomBefore)
  await resizeWindow(application, page, ...sizeBefore)
  await expect(objectDialogTabs(loginDialog())).toHaveCount(0)
  for (const name of ['Enforce password policy', 'Enforce password expiration', 'User must change password at next login']) await expect(loginDialog().getByRole('checkbox', { name, exact: true })).toBeChecked()
  await loginDialog().getByRole('checkbox', { name: 'Enforce password policy', exact: true }).uncheck()
  await expect(loginDialog().getByRole('checkbox', { name: 'Enforce password expiration', exact: true })).toBeDisabled()
  await expect(loginDialog().getByRole('checkbox', { name: 'User must change password at next login', exact: true })).toBeDisabled()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-new-login-dark.png') })
  await loginDialog().getByRole('button', { name: 'Status', exact: true }).click()
  await expect(loginDialog().getByRole('radiogroup', { name: 'Permission to connect to database engine', exact: true }).getByRole('radio', { name: 'Grant', exact: true })).toBeChecked()
  await expect(loginDialog().getByRole('radiogroup', { name: 'Login', exact: true }).getByRole('radio', { name: 'Enabled', exact: true })).toBeChecked()
  await loginDialog().getByRole('button', { name: 'Server Roles', exact: true }).click()
  const serverRoles = loginDialog().getByRole('group', { name: 'Server roles', exact: true })
  await expect(serverRoles.getByRole('checkbox', { name: 'public', exact: true })).toBeChecked()
  await expect(serverRoles.getByRole('checkbox', { name: 'public', exact: true })).toBeDisabled()
  await serverRoles.getByRole('checkbox', { name: 'dbcreator', exact: true }).check()
  // User Mapping: Map fills User with the login's name; the selected database's roles are read once, public checked and greyed.
  await loginDialog().getByRole('button', { name: 'User Mapping', exact: true }).click()
  const mappingGrid = loginDialog().getByRole('grid', { name: 'Users mapped to this login:', exact: true })
  const mappingRow = database => mappingGrid.getByRole('row').filter({ has: page.getByRole('checkbox', { name: `Map ${database}`, exact: true }) })
  const mappingCells = async database => (await mappingRow(database).getByRole('gridcell').allTextContents()).map(text => text.replace('…', ''))
  await expect(mappingGrid.getByRole('columnheader')).toHaveText(['Map', 'Database', 'User', 'Default Schema'])
  await expect(mappingGrid.getByRole('checkbox', { name: 'Map Archive', exact: true }), 'an offline database cannot be mapped').toBeDisabled()
  await expect(mappingRow('Archive')).toContainText('OFFLINE')
  await expect(mappingGrid.getByRole('checkbox', { name: 'Map Ledger', exact: true }), 'a read-only database cannot be mapped').toBeDisabled()
  await expect(mappingRow('Ledger')).toContainText('READ-ONLY')
  // Thirteen databases, so the rows scroll: the header's columns still sit over the cells (both keep the scroll bar's gutter).
  const columnLefts = locator => locator.evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().left))
  const [heads, cells] = [await columnLefts(mappingGrid.getByRole('columnheader')), await columnLefts(mappingRow('AppData').getByRole('gridcell'))]
  expect(heads.map((left, index) => Math.abs(left - cells[index]) <= 1), `header lefts ${heads} over cell lefts ${cells}`).toEqual([true, true, true, true])
  // A long database name ends in an ellipsis inside its cell and shows whole in its tooltip.
  const clipped = locator => locator.evaluate(text => { const style = getComputedStyle(text); return [style.overflowX, style.textOverflow, text.getBoundingClientRect().right <= text.parentElement.getBoundingClientRect().right + 0.5] })
  expect(await clipped(mappingRow(longDatabase).getByTitle(longDatabase, { exact: true }))).toEqual(['hidden', 'ellipsis', true])
  await mappingGrid.getByRole('checkbox', { name: 'Map AppData', exact: true }).check()
  expect(await mappingCells('AppData')).toEqual(['', 'AppData', 'app_reader', ''])
  const databaseRoles = loginDialog().getByRole('group', { name: 'Database role membership for: AppData', exact: true })
  await expect(databaseRoles.getByRole('checkbox', { name: 'public', exact: true })).toBeChecked()
  await expect(databaseRoles.getByRole('checkbox', { name: 'public', exact: true })).toBeDisabled()
  await expect(loginDialog().getByRole('checkbox', { name: 'Guest account enabled for: AppData', exact: true })).not.toBeChecked()
  // The database's name runs on inline from the label's words (not as a flex item of its own), so no gap widens the space before it.
  expect(await loginDialog().getByRole('checkbox', { name: 'Guest account enabled for: AppData', exact: true }).evaluate(input => getComputedStyle(input.closest('label').querySelector('bdi')).display)).toBe('inline')
  await databaseRoles.getByRole('checkbox', { name: 'db_datareader', exact: true }).check()
  // So does a long role name, within its column.
  expect(await clipped(databaseRoles.getByTitle(longRole, { exact: true }))).toEqual(['hidden', 'ellipsis', true])
  // Select Schema (the cell's … button) lists the database's schemas; OK puts the one chosen in Default Schema.
  await mappingGrid.getByRole('button', { name: 'Select Schema for AppData', exact: true }).click()
  const selectSchema = page.getByRole('dialog', { name: 'Select Schema', exact: true })
  await expect(selectSchema.getByRole('listbox', { name: 'Schemas in AppData:', exact: true }).getByRole('option')).toHaveText(['dbo', 'sales'])
  await selectSchema.getByRole('listbox', { name: 'Schemas in AppData:', exact: true }).getByRole('option', { name: 'sales', exact: true }).click()
  await selectSchema.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(selectSchema).toHaveCount(0)
  expect(await mappingCells('AppData')).toEqual(['', 'AppData', 'app_reader', 'sales'])
  // Select Schema hands focus back to the grid, not to the … button the pointer pressed, so the keys move a cell that shows.
  await expect(mappingGrid).toBeFocused()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-new-login-user-mapping-dark.png') })
  // Tab leaves the grid for the next control (the first role it may check), never for the grid's unnamed scrolling box.
  await page.keyboard.press('Tab')
  await expect(databaseRoles.getByRole('checkbox', { name: 'db_datareader', exact: true })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(mappingGrid).toBeFocused()
  // In forced colours the selected row is Highlight, and everything in it HighlightText: the active cell's outline, the … button,
  // and a greyed database's name.
  await page.emulateMedia({ forcedColors: 'active' })
  expect(await mappingGrid.getByRole('gridcell', { selected: true }).evaluate(cell => { const style = getComputedStyle(cell); return [style.outlineStyle, style.outlineColor === style.color] })).toEqual(['solid', true])
  expect(await mappingGrid.getByRole('button', { name: 'Select Schema for AppData', exact: true }).evaluate(button => {
    const style = getComputedStyle(button), cell = getComputedStyle(button.parentElement)
    return [style.color === cell.color, style.borderTopColor === cell.color, style.backgroundColor === cell.backgroundColor]
  })).toEqual([true, true, true])
  // By keys: Down moves to Archive, Ledger and master, Space maps and unmaps master (whose guest may connect), Home and Right reach User,
  // F2 edits it, and Escape ends the edit, never the dialog.
  await page.keyboard.press('ArrowDown')
  expect(await mappingRow('Archive').getByTitle('Archive', { exact: true }).evaluate(text => getComputedStyle(text).color === getComputedStyle(text.parentElement).color)).toBe(true)
  await page.emulateMedia({ forcedColors: null })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(loginDialog().getByRole('checkbox', { name: 'Guest account enabled for: master', exact: true })).toBeChecked()
  await page.keyboard.press(' ')
  await expect(mappingGrid.getByRole('checkbox', { name: 'Map master', exact: true })).toBeChecked()
  // Home is the Map column (Select Schema left the cursor in Default Schema); two Rights reach User.
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('F2')
  await expect(loginDialog().getByRole('textbox', { name: 'User in master', exact: true })).toBeFocused()
  await expect(loginDialog().getByRole('textbox', { name: 'User in master', exact: true })).toHaveValue('app_reader')
  await page.keyboard.press('Escape')
  await expect(loginDialog().getByRole('textbox', { name: 'User in master', exact: true })).toHaveCount(0)
  await expect(loginDialog()).toBeVisible()
  await page.keyboard.press(' ')
  await expect(mappingGrid.getByRole('checkbox', { name: 'Map master', exact: true })).not.toBeChecked()
  // Securables (D2d): Search… opens Add Objects; The server adds the server's row, whose CONNECT SQL shows the Status page's choice,
  // greyed; Specific objects… goes through Select Object Types and Select Objects. The Explicit grid's boxes and keys set what OK
  // grants or denies, and Effective waits for the login to exist.
  await loginDialog().getByRole('button', { name: 'Securables', exact: true }).click()
  const securablesGrid = loginDialog().getByRole('grid', { name: 'Securables:', exact: true })
  await expect(securablesGrid.getByRole('gridcell')).toHaveCount(0)
  await expect(loginDialog().getByRole('tab', { name: 'Effective', exact: true })).toBeDisabled()
  // With nothing selected the label names no securable; Search… and Remove are framed like the dialogs' other action rows.
  await expect(loginDialog().getByText('Permissions:', { exact: true })).toBeVisible()
  expect(await loginDialog().getByRole('button', { name: 'Search…', exact: true }).evaluate(button => getComputedStyle(button).borderTopColor)).not.toBe('rgba(0, 0, 0, 0)')
  await loginDialog().getByRole('button', { name: 'Search…', exact: true }).click()
  const addObjects = page.getByRole('dialog', { name: 'Add Objects', exact: true })
  await expect(addObjects.getByRole('radiogroup', { name: 'What objects do you want to add?', exact: true }).getByRole('radio')).toHaveCount(3)
  await addObjects.getByRole('radio', { name: "The server 'STUB-SQL'", exact: true }).check()
  await addObjects.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(addObjects).toHaveCount(0)
  await expect(securablesGrid.getByRole('gridcell')).toHaveText(['STUB-SQL', 'Server'])
  // Too few rows to scroll: they end where the header does, at the grid's right border.
  const [gridBox, rowBox] = await Promise.all([securablesGrid, securablesGrid.getByRole('row').nth(1)].map(locator => locator.boundingBox()))
  expect(gridBox.x + gridBox.width - rowBox.x - rowBox.width, 'a row reaches the right border of a grid that does not scroll').toBeLessThanOrEqual(1.5)
  const explicitGrid = loginDialog().getByRole('grid', { name: 'Explicit permissions', exact: true })
  await expect(explicitGrid.getByRole('columnheader')).toHaveText(['Permission', 'Grantor', 'Grant', 'With Grant', 'Deny'])
  await expect(explicitGrid.getByRole('checkbox', { name: 'Grant CONNECT SQL', exact: true })).toBeChecked()
  await expect(explicitGrid.getByRole('checkbox', { name: 'Grant CONNECT SQL', exact: true })).toBeDisabled()
  await explicitGrid.getByRole('checkbox', { name: 'Grant VIEW SERVER STATE', exact: true }).check()
  // A click on a permission's name focuses the grid and makes that row the active one, so Space sets its box, not the last one's.
  await explicitGrid.getByRole('gridcell', { name: 'VIEW ANY DATABASE', exact: true }).click()
  await expect(explicitGrid).toBeFocused()
  await page.keyboard.press(' ')
  await expect(explicitGrid.getByRole('checkbox', { name: 'Grant VIEW ANY DATABASE', exact: true })).toBeChecked()
  await expect(explicitGrid.getByRole('checkbox', { name: 'Grant VIEW SERVER STATE', exact: true })).toBeChecked()
  await page.keyboard.press(' ')
  await expect(explicitGrid.getByRole('checkbox', { name: 'Grant VIEW ANY DATABASE', exact: true })).not.toBeChecked()
  await loginDialog().getByRole('button', { name: 'Search…', exact: true }).click()
  await expect(addObjects.getByRole('radio', { name: 'Specific objects…', exact: true })).toBeChecked()
  await addObjects.getByRole('button', { name: 'OK', exact: true }).click()
  const selectTypes = page.getByRole('dialog', { name: 'Select Object Types', exact: true })
  expect(await selectTypes.getByRole('group', { name: 'Select the types of objects:', exact: true }).getByRole('checkbox').evaluateAll(boxes => boxes.map(box => box.labels[0].textContent))).toEqual(['Endpoints', 'Logins', 'Servers', 'Availability Groups', 'Server roles'])
  await expect(selectTypes.getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await selectTypes.getByRole('checkbox', { name: 'Logins', exact: true }).check()
  await selectTypes.getByRole('button', { name: 'OK', exact: true }).click()
  const selectObjects = page.getByRole('dialog', { name: 'Select Objects', exact: true })
  // Each name carries a title, so one wider than the list can still be read whole.
  await expect(selectObjects.getByRole('option', { name: 'Held', exact: true })).toHaveAttribute('title', 'Held')
  await selectObjects.getByRole('listbox', { name: 'Matching objects:', exact: true }).getByRole('option', { name: 'Held', exact: true }).click()
  await selectObjects.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(selectObjects).toHaveCount(0)
  await expect(securablesGrid.getByRole('gridcell')).toHaveText(['STUB-SQL', 'Server', 'Held', 'Login'])
  // The server stays selected; a click on its row focuses the grid itself (not its scrolling body), and Down selects Held, whose
  // Explicit grid takes End (the Deny column) and Space.
  await securablesGrid.getByRole('gridcell', { name: 'STUB-SQL', exact: true }).click()
  await expect(securablesGrid).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(loginDialog().getByText('Permissions for Held:', { exact: true })).toBeVisible()
  await explicitGrid.focus()
  await page.keyboard.press('End')
  await page.keyboard.press(' ')
  await expect(explicitGrid.getByRole('checkbox', { name: 'Deny ALTER', exact: true })).toBeChecked()
  await loginDialog().getByRole('button', { name: 'General', exact: true }).click()
  expect(await passwordField(loginDialog(), 'Password').evaluate(input => [input.type, input.value.length])).toEqual(['password', typed.length])
  await loginDialog().getByRole('button', { name: 'Script Options', exact: true }).click()
  await page.getByRole('option', { name: 'Script Action to Clipboard', exact: true }).click()
  await expect.poll(clipboard).toContain('PASSWORD=<password>')
  expect(await clipboard()).not.toContain(typed)
  const queries = await tabs().count()
  await loginDialog().getByRole('button', { name: 'Script', exact: true }).click()
  await expect(tabs()).toHaveCount(queries + 1)
  const scriptedQuery = await activeDocumentName(page)
  await expect(loginDialog()).toBeVisible()
  const loginScripts = (await stubCalls('actions.script')).filter(call => call.action === 'createLogin')
  expect(loginScripts).toHaveLength(2)
  expect(loginScripts.every(call => !Object.hasOwn(call, 'secrets')) && !JSON.stringify(loginScripts).includes(typed)).toBe(true)
  expect(loginScripts[0]).toMatchObject({ login: { auth: 'sql', name: 'app_reader', checkPolicy: false, checkExpiration: false, mustChange: false }, serverRoles: ['dbcreator'],
    mappings: [{ database: 'AppData', user: 'app_reader', defaultSchema: 'sales', rolesAdd: ['db_datareader'] }] })
  const newPermissions = [{ securable: { type: 'server' }, permission: 'VIEW SERVER STATE', state: 'grant' }, { securable: { type: 'login', name: 'Held' }, permission: 'ALTER', state: 'deny' }]
  expect(loginScripts[0].permissions).toEqual(newPermissions)
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'loginDatabaseRoles').map(call => call.target.name), 'each database\'s roles are read once').toEqual(['AppData', 'master'])
  expect(await stubCalls('actions.execute').then(calls => calls.filter(call => call.action === 'createLogin'))).toEqual([])
  // The server's password policy refuses "Weak": even from another page, the dialog opens General, focuses Password, says why, and keeps the password typed.
  for (const label of ['Password', 'Confirm Password']) await passwordField(loginDialog(), label).fill('Weak')
  await loginDialog().getByRole('button', { name: 'Securables', exact: true }).click()
  await loginDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(loginDialog().getByRole('alert')).toContainText('Password validation failed.')
  await expect(passwordField(loginDialog(), 'Password')).toBeFocused()
  expect(await passwordField(loginDialog(), 'Password').inputValue()).toBe('Weak')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'createLogin', secrets: { password: 'Weak' } })
  // "Held" waits as on a lock: Stop takes Cancel's place, and its answer says Stopped and lists the steps.
  for (const label of ['Password', 'Confirm Password']) await passwordField(loginDialog(), label).fill('Held')
  await loginDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(objectDialogProgress(loginDialog())).toHaveText('Executing')
  await expect(loginDialog().getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0)
  await loginDialog().getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(objectDialogProgress(loginDialog())).toHaveText('Stopped')
  await expect(loginDialog().getByRole('status').filter({ hasText: 'The action was stopped at "Create the login"' })).toBeVisible()
  await expect(loginDialog().getByRole('list', { name: 'Steps', exact: true }).getByRole('listitem')).toHaveCount(7)
  await expect(loginDialog().getByRole('list', { name: 'Steps', exact: true }).getByRole('listitem').last()).toContainText('Deny a permission')
  // A password the policy takes: the dialog closes, and Logins lists the login and selects it.
  for (const label of ['Password', 'Confirm Password']) await passwordField(loginDialog(), label).fill(typed)
  await loginDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(loginDialog()).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'createLogin', target: { kind: 'server' }, secrets: { password: typed }, serverRoles: ['dbcreator'], status: { connect: 'grant', enabled: true },
    mappings: [{ database: 'AppData', user: 'app_reader', defaultSchema: 'sales', rolesAdd: ['db_datareader'] }], permissions: newPermissions })
  await expect(explorerTree(page).getByRole('treeitem', { name: 'app_reader', selected: true })).toBeVisible()
  expect(await menuOf('server-a', 'Security', 'Logins')).toContain('New Login…')
  await chooseExplorerMenuItem(page, ['server-a', 'Security', 'Logins'], 'New Login…')
  await expect(loginDialog()).toBeVisible()
  await expect(loginDialog().getByRole('textbox', { name: 'Login Name', exact: true })).toHaveValue('')
  // Enter in Confirm password is OK; when the policy refuses the password, focus returns to Password (running disabled the
  // field it was in), so Escape still cancels.
  await loginDialog().getByRole('radio', { name: 'SQL Server authentication', exact: true }).check()
  await loginDialog().getByRole('textbox', { name: 'Login Name', exact: true }).fill('app_writer')
  for (const label of ['Password', 'Confirm Password']) await passwordField(loginDialog(), label).fill('Weak')
  await passwordField(loginDialog(), 'Confirm Password').press('Enter')
  await expect(loginDialog().getByRole('alert')).toContainText('Password validation failed.')
  await expect(passwordField(loginDialog(), 'Password')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(loginDialog()).toHaveCount(0)
  // AutoRecover keeps the scripted window once it has unsaved changes (a script alone is not unsaved), and no copy holds the password.
  await selectOpenDocument(page, scriptedQuery)
  await editorTextbox(page).focus()
  await page.keyboard.insertText('-- kept\n')
  await expect(unsavedMark(activeDocument(page))).toHaveCount(1)
  await page.evaluate(() => window.__variaRecovery.flush())
  const recovered = async folder => (await readdir(folder, { withFileTypes: true }).catch(() => [])).reduce(async (texts, entry) => [...await texts,
    ...entry.isDirectory() ? await recovered(resolve(folder, entry.name)) : [await readFile(resolve(folder, entry.name), 'utf8')]], Promise.resolve([]))
  const copies = await recovered(workbenchProfile(profile, 'WorkbenchAutoRecover'))
  expect(copies.some(text => text.includes('PASSWORD=<password>'))).toBe(true)
  expect(copies.some(text => text.includes(typed) || text.includes('Weak') || text.includes('Held'))).toBe(false)
  console.log('Object action checks: New Login opens from Security › New and Logins with SSMS\'s pages and defaults, greys the password rows\' labels under Windows authentication, scrolls General in the narrow frame with its fields aligned, keeps its masked password across pages, maps a database (Select Schema, a role, keys) but never an offline one, scripts PASSWORD=<password> to the clipboard and a query window without sending the password, keeps the dialog on PASSWORD_POLICY with focus back on Password, Stops, and selects the new login.')

  // 8a. New Login's other kinds (D2e): the General page offers the five kinds SQL Server 2022 takes; Search… opens Select User or
  // Group, whose Check Names asks the server (NOT_FOUND as a value, then the account as typed, as xp_logininfo echoes it, which OK
  // puts in Login name); Map to Credential adds credentials to Mapped Credentials (Credential, Provider) and Remove takes one out; Mapped to
  // certificate enables its list, greys the defaults and Search…, and User Mapping keeps Default Schema closed; Script and OK send
  // the certificate and credentials, no defaults, no default schema and no secrets.
  expect(await menuOf('server-a', 'Security', 'Logins')).toContain('New Login…')
  await chooseExplorerMenuItem(page, ['server-a', 'Security', 'Logins'], 'New Login…')
  await expect(objectDialogProgress(loginDialog())).toHaveText('Ready')
  const authRadios = loginDialog().getByRole('radiogroup', { name: 'Authentication', exact: true }).getByRole('radio')
  const authNames = ['Windows authentication', 'SQL Server authentication', 'Microsoft Entra authentication', 'Mapped to certificate', 'Mapped to asymmetric key']
  await expect(authRadios).toHaveCount(authNames.length)
  for (const [index, name] of authNames.entries()) await expect(authRadios.nth(index)).toHaveAccessibleName(name)
  await loginDialog().getByRole('button', { name: 'Search…', exact: true }).click()
  const checkNames = page.getByRole('dialog', { name: 'Select User or Group', exact: true })
  const objectName = checkNames.getByRole('textbox', { name: 'Enter the object name to select', exact: true })
  await expect(objectName).toBeFocused()
  await objectName.fill('CONTOSO\\nobody')
  await checkNames.getByRole('button', { name: 'Check Names', exact: true }).click()
  await expect(checkNames.getByRole('alert')).toHaveText('The server could not find this Windows account. Check the name, typed as DOMAIN\\name.')
  await objectName.fill('contoso\\ann')
  await expect(checkNames.getByRole('alert')).toHaveCount(0)
  await checkNames.getByRole('button', { name: 'Check Names', exact: true }).click()
  await expect(checkNames.getByRole('list', { name: 'Check Names', exact: true })).toContainText('The server found this account.')
  await expect(checkNames.getByRole('list', { name: 'Check Names', exact: true })).toContainText('contoso\\ann · Windows user')
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'windowsPrincipal').map(call => call.target)).toEqual([{ kind: 'login', name: 'CONTOSO\\nobody' }, { kind: 'login', name: 'contoso\\ann' }])
  await page.screenshot({ path: resolve('artifacts', 'object-actions-check-names-dark.png') })
  await checkNames.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(checkNames).toHaveCount(0)
  await expect(loginDialog().getByRole('textbox', { name: 'Login Name', exact: true })).toHaveValue('contoso\\ann')
  // Map to Credential: its list and Add wait for the box; a credential mapped already greys Add.
  const credentialList = loginDialog().getByRole('combobox', { name: 'Credential to Map', exact: true })
  const addCredentialButton = loginDialog().getByRole('button', { name: 'Add', exact: true })
  await expect(credentialList).toBeDisabled()
  await loginDialog().getByRole('checkbox', { name: 'Map to credential', exact: true }).check()
  await credentialList.selectOption('Vault')
  await addCredentialButton.click()
  await expect(addCredentialButton).toBeDisabled()
  await credentialList.selectOption('AzureBlob')
  await addCredentialButton.click()
  const mappedCredentials = loginDialog().getByRole('grid', { name: 'Mapped Credentials', exact: true })
  await expect(mappedCredentials.getByRole('columnheader')).toHaveText(['Credential', 'Provider'])
  await expect(mappedCredentials.getByRole('row')).toHaveText(['CredentialProvider', 'VaultEkmProv', 'AzureBlob'])
  await mappedCredentials.getByRole('row', { name: 'Vault EkmProv' }).click()
  await loginDialog().getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(mappedCredentials.getByRole('row')).toHaveText(['CredentialProvider', 'AzureBlob'])
  // Mapped to certificate: its list (master's), nothing chosen until the user picks one, no defaults, no Search…, and the note
  // that such a login cannot connect.
  await loginDialog().getByRole('radio', { name: 'Mapped to certificate', exact: true }).check()
  const certificateList = loginDialog().getByRole('combobox', { name: 'Certificate Name', exact: true })
  await expect(certificateList).toHaveValue('')
  await expect(certificateList).toBeEnabled()
  await certificateList.selectOption('AppSigning')
  await expect(loginDialog().getByRole('combobox', { name: 'Asymmetric Key Name', exact: true })).toBeDisabled()
  await expect(loginDialog().getByRole('combobox', { name: 'Default Database', exact: true })).toBeDisabled()
  await expect(loginDialog().getByRole('button', { name: 'Search…', exact: true })).toBeDisabled()
  await expect(loginDialog().getByRole('list', { name: 'Authentication notes', exact: true })).toContainText('cannot connect to SQL Server')
  await loginDialog().getByRole('radio', { name: 'Mapped to asymmetric key', exact: true }).check()
  await expect(loginDialog().getByRole('list', { name: 'Authentication notes', exact: true })).toContainText('master has no asymmetric key.')
  await loginDialog().getByRole('radio', { name: 'Mapped to certificate', exact: true }).check()
  await loginDialog().getByRole('textbox', { name: 'Login Name', exact: true }).fill('app_signer')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-new-login-kinds-dark.png') })
  await loginDialog().getByRole('button', { name: 'User Mapping', exact: true }).click()
  await mappingGrid.getByRole('checkbox', { name: 'Map AppData', exact: true }).check()
  await expect(mappingGrid.getByRole('button', { name: 'Select Schema for AppData', exact: true })).toHaveCount(0)
  await expect(loginDialog().getByRole('list', { name: 'Notes', exact: true })).toContainText('A user mapped to a certificate or an asymmetric key has no default schema.')
  const kindTabs = await tabs().count()
  await loginDialog().getByRole('button', { name: 'Script', exact: true }).click()
  await expect(tabs()).toHaveCount(kindTabs + 1)
  const signer = { login: { auth: 'certificate', name: 'app_signer', certificate: 'AppSigning', credentials: ['AzureBlob'] }, mappings: [{ database: 'AppData', user: 'app_signer', rolesAdd: [] }] }
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject(signer)
  expect((await stubCalls('actions.script')).at(-1).login).toEqual(signer.login)
  await loginDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(loginDialog()).toHaveCount(0)
  const signerRun = (await stubCalls('actions.execute')).at(-1)
  expect(signerRun).toMatchObject({ action: 'createLogin', ...signer })
  expect(signerRun.login).toEqual(signer.login)
  expect(signerRun).not.toHaveProperty('secrets')
  await expect(explorerTree(page).getByRole('treeitem', { name: 'app_signer', selected: true })).toBeVisible()
  console.log('Object action checks: New Login offers the five kinds, checks a Windows name on the server from Select User or Group (NOT_FOUND as a value), maps and removes credentials, and creates a certificate login without defaults, default schema or secrets.')

  // 8b. A login's Disable, Enable and Rename (D4b): the menu offers one of Disable and Enable by the login's state, greys
  // what its kind refuses; Disable asks first, then the row and its menu follow; the login this connection uses is refused
  // before any prompt; Enable never asks; a Disable waiting on a lock shows in the status bar with Stop; Rename refuses a
  // SQL Server login's backslash and keeps the box, then renames with a notice.
  const logins = ['server-a', 'Security', 'Logins']
  await expandExplorerPath(page, ...logins)
  // Main's native message boxes: each is recorded and answered from a queue (Cancel when it is empty).
  await application.evaluate(({ dialog }) => {
    globalThis.loginPrompts = []
    globalThis.loginAnswers = []
    globalThis.previousShowMessageBox ??= dialog.showMessageBox
    dialog.showMessageBox = async (_window, options) => {
      globalThis.loginPrompts.push({ title: options.title, message: options.message, detail: options.detail, buttons: options.buttons, defaultId: options.defaultId, cancelId: options.cancelId })
      return { response: globalThis.loginAnswers.shift() ?? options.cancelId, checkboxChecked: false }
    }
  })
  const prompts = () => application.evaluate(() => globalThis.loginPrompts)
  const answer = response => application.evaluate((_electron, value) => { globalThis.loginAnswers.push(value) }, response)
  const promptCount = 0
  const notice = () => toastMessage(toasts(page).last())
  /** A login row's menu items and those greyed (explorerMenuItems); the menu stays open. */
  const loginMenu = name => explorerMenuItems(page, ...logins, name)
  const chooseLogin = (name, item) => chooseExplorerMenuItem(page, [...logins, name], item)
  // A SQL Server login offers Unlock… whatever its state (only its dialog reads whether it is locked out); other kinds do not. Every
  // login offers Properties (Login Properties, D2c), SQL Server's own too, as in SSMS.
  expect((await loginMenu('AppUser')).names).toEqual(['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Disable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await closeMenu()
  expect((await loginMenu('Retired')).names).toEqual(['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Enable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await closeMenu()
  // A Windows group cannot be disabled (SQL Server refuses it), and SQL Server's own logins cannot be changed.
  expect(await loginMenu('CONTOSO\\Ops')).toEqual({ names: ['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Disable', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'], disabled: ['Disable'] })
  await closeMenu()
  expect(await loginMenu('##MS_PolicyTsqlExecutionLogin##')).toEqual({ names: ['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Enable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'], disabled: ['Enable', 'Unlock…', 'Rename', 'Delete'] })
  await closeMenu()
  // The palette says why a greyed login verb is greyed for the login selected, in its own words.
  await select(...logins, 'CONTOSO\\Ops')
  await page.keyboard.press('F1')
  await page.keyboard.insertText('Disable Login')
  await expect(quickInputActive(page)).toContainText('Object Explorer: Disable Login')
  await page.keyboard.press('Enter')
  await expect(quickInputMessage(page)).toHaveText('Object Explorer: Disable Login · A Windows group cannot be disabled. Deny it permission to connect on Login Properties › Status instead.')
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toHaveCount(0)
  await answer(0)
  await chooseLogin('AppUser', 'Disable')
  await expect.poll(async () => (await prompts()).length).toBe(promptCount + 1)
  expect((await prompts()).at(-1)).toEqual({ title: 'Disable Login', message: 'Disable the login AppUser?', buttons: ['Disable', 'Cancel'], defaultId: 0, cancelId: 1,
    detail: 'New connections will be refused. 2 sessions connected as this login stay connected until they end; Activity Monitor can end them.' })
  await expect(notice()).toHaveText('Disabled the login AppUser. Its 2 open sessions stay connected.')
  // The request names the principal the facts describe (the stub's SID and creation time), which the backend checks before any DDL.
  expect((await stubCalls('actions.execute')).at(-1)).toEqual({ action: 'disable', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'login', name: 'AppUser' },
    loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' } })
  // The row follows once Logins is listed again; each read opens the row's menu afresh.
  await expect.poll(async () => (await loginMenu('AppUser')).names).toEqual(['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Enable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  // Enable runs at once; the notice says the login still may not connect while its CONNECT SQL is denied.
  await closeMenu()
  await chooseLogin('Retired', 'Enable')
  await expect(notice()).toHaveText('Enabled the login Retired. Permission to connect is still denied.')
  expect((await prompts()).length).toBe(promptCount + 1)
  // The login this connection uses: refused before any prompt, and nothing runs.
  const executed = (await stubCalls('actions.execute')).length
  await chooseLogin('sa', 'Disable')
  await expect(commandBanner()).toHaveText('This is the login this connection uses. Connect with another login to change it.')
  expect([(await prompts()).length, (await stubCalls('actions.execute')).length]).toEqual([promptCount + 1, executed])
  await commandBanner().getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  // A Disable waiting on a lock: the status bar shows it with Stop, which cancels it in the backend.
  await answer(0)
  await chooseLogin('Held', 'Disable')
  await expect(status).toContainText('Disabling Held…')
  const heldId = (await stubCalls('actions.execute')).at(-1).requestId
  await status.getByRole('button', { name: 'Stop disable', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.variaStub.cancels)).toContain(heldId)
  await expect(status).not.toContainText('Disabling')
  await expect(commandBanner()).toHaveCount(0)
  // Unlock… (D4d): a modal over the login's lock-out state. Locked is locked out, and Set a new password… is chosen (owner decision
  // 9): Script has nothing to script for it, and OK, named Continue in Login Properties…, hands over to Login Properties (D2c) with
  // Login is locked out cleared, which asks for a new password and sends it only with OK, with UNLOCK, bound to the login it read.
  // Keep the current password unlocks it keeping its password; a notice says its password history was cleared. AppUser is not
  // locked out: OK is greyed.
  const unlockDialog = name => page.getByRole('dialog', { name: `Unlock Login - ${name}`, exact: true })
  const propertiesDialog = name => page.getByRole('dialog', { name: `Login Properties - ${name}`, exact: true })
  await chooseLogin('Locked', 'Unlock…')
  await expect(objectDialogProgress(unlockDialog('Locked'))).toHaveText('Ready')
  const how = unlockDialog('Locked').getByRole('radiogroup', { name: 'How to unlock', exact: true })
  const setPassword = how.getByRole('radio', { name: 'Set a new password…', exact: true }), keep = how.getByRole('radio', { name: 'Keep the current password', exact: true })
  await expect(setPassword).toBeChecked()
  await expect(keep).not.toBeChecked()
  await expect(unlockDialog('Locked')).toContainText('Locked out since 2026-11-02 21:07:12 (server time) after 10 failed sign-ins.')
  await expect(how).toContainText('Opens Login Properties, where a new password unlocks the login. It also')
  await expect(how).toContainText("This clears the login's password history.")
  const unlockScripts = (await stubCalls('actions.script')).length
  await unlockDialog('Locked').getByRole('button', { name: 'Script', exact: true }).click()
  await expect(unlockDialog('Locked').getByRole('status').filter({ hasText: 'There is no action to be scripted.' })).toBeVisible()
  expect((await stubCalls('actions.script')).length).toBe(unlockScripts)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-unlock-dark.png') })
  const beforeHandOff = (await stubCalls('actions.execute')).length
  await unlockDialog('Locked').getByRole('button', { name: 'Continue in Login Properties…', exact: true }).click()
  await expect(unlockDialog('Locked')).toHaveCount(0)
  await expect(objectDialogProgress(propertiesDialog('Locked'))).toHaveText('Ready')
  // The hand-off is for a new password: focus is in Password, whose note says so.
  await expect(passwordField(propertiesDialog('Locked'), 'Password')).toBeFocused()
  await expect(passwordField(propertiesDialog('Locked'), 'Password')).toHaveAccessibleDescription('Type a new password to unlock the login.')
  await expect(propertiesDialog('Locked').getByRole('textbox', { name: 'Login Name', exact: true })).toHaveValue('Locked')
  await expect(propertiesDialog('Locked').getByRole('textbox', { name: 'Login Name', exact: true })).not.toBeEditable()
  await propertiesDialog('Locked').getByRole('button', { name: 'Status', exact: true }).click()
  const lockedOut = propertiesDialog('Locked').getByRole('checkbox', { name: 'Login is locked out', exact: true })
  await expect(lockedOut).not.toBeChecked()
  await expect(propertiesDialog('Locked')).toContainText('Type a new password to unlock the login.')
  // Cleared, it can be checked again, and cleared once more.
  await lockedOut.check()
  await expect(lockedOut).toBeChecked()
  await lockedOut.uncheck()
  await expect(lockedOut).not.toBeChecked()
  // Without a new password OK says what it needs and sends nothing.
  await propertiesDialog('Locked').getByRole('button', { name: 'OK', exact: true }).click()
  await expect(propertiesDialog('Locked').getByRole('alert')).toContainText('Type a new password to unlock the login.')
  expect((await stubCalls('actions.execute')).length).toBe(beforeHandOff)
  await propertiesDialog('Locked').getByRole('button', { name: 'General', exact: true }).click()
  const unlockTyped = 'Unlock-Q7w-' + Date.now().toString(36)
  for (const label of ['Password', 'Confirm Password']) await passwordField(propertiesDialog('Locked'), label).fill(unlockTyped)
  await propertiesDialog('Locked').getByRole('button', { name: 'OK', exact: true }).click()
  await expect(propertiesDialog('Locked')).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toEqual({ action: 'loginProperties', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'login', name: 'Locked' },
    loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' }, loginChanges: { password: { oldPassword: false, unlock: true, mustChange: false } }, secrets: { password: unlockTyped } })
  expect(JSON.stringify(await stubCalls('actions.script'))).not.toContain(unlockTyped)
  // Locked out again: Keep the current password unlocks it without a password.
  await application.evaluate(() => { globalThis.variaStub.logins.find(login => login.name === 'Locked').locked = true })
  await chooseLogin('Locked', 'Unlock…')
  await expect(objectDialogProgress(unlockDialog('Locked'))).toHaveText('Ready')
  await keep.check()
  await expect(keep).toBeChecked()
  await unlockDialog('Locked').getByRole('button', { name: 'OK', exact: true }).click()
  await expect(unlockDialog('Locked')).toHaveCount(0)
  await expect(notice()).toHaveText('Unlocked the login Locked. Its password history was cleared.')
  expect((await stubCalls('actions.execute')).at(-1)).toEqual({ action: 'unlock', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'login', name: 'Locked' },
    mode: 'keepPassword', loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' } })
  const unlocks = (await stubCalls('actions.execute')).length
  await chooseLogin('AppUser', 'Unlock…')
  await expect(objectDialogProgress(unlockDialog('AppUser'))).toHaveText('Ready')
  await expect(unlockDialog('AppUser')).toContainText('This login is not locked out.')
  await expect(unlockDialog('AppUser').getByRole('button', { name: 'Continue in Login Properties…', exact: true })).toBeDisabled()
  await expect(unlockDialog('AppUser').getByRole('button', { name: 'Script', exact: true })).toBeEnabled()
  await page.keyboard.press('Enter')
  await unlockDialog('AppUser').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(unlockDialog('AppUser')).toHaveCount(0)
  expect((await stubCalls('actions.execute')).length).toBe(unlocks)
  // Login Properties (D2c): Properties on a login opens SSMS's four pages read from it. Retired (enabled above, its connection still
  // denied) maps AppData, whose user and roles show; databases the describe did not read show Not read and cannot be mapped until
  // selected, which reads them with the login. A new default language is all that changed: Script and OK send only it, without
  // secrets.
  await chooseLogin('Retired', 'Properties')
  await expect(objectDialogProgress(propertiesDialog('Retired'))).toHaveText('Ready')
  expect(await propertiesDialog('Retired').getByRole('navigation', { name: 'Select a page', exact: true }).getByRole('button').allTextContents()).toEqual(['General', 'Server Roles', 'User Mapping', 'Securables', 'Status'])
  await expect(propertiesDialog('Retired').getByRole('textbox', { name: 'Login Name', exact: true })).toHaveValue('Retired')
  await expect(passwordField(propertiesDialog('Retired'), 'Password')).toHaveValue('')
  await expect(propertiesDialog('Retired').getByRole('checkbox', { name: 'Specify old password', exact: true })).not.toBeChecked()
  await expect(passwordField(propertiesDialog('Retired'), 'Old Password')).toBeDisabled()
  await expect(propertiesDialog('Retired').getByRole('combobox', { name: 'Default Language', exact: true })).toHaveValue('us_english')
  await propertiesDialog('Retired').getByRole('combobox', { name: 'Default Language', exact: true }).selectOption('Deutsch')
  await propertiesDialog('Retired').getByRole('button', { name: 'Status', exact: true }).click()
  await expect(propertiesDialog('Retired').getByRole('radiogroup', { name: 'Permission to connect to database engine', exact: true }).getByRole('radio', { name: 'Deny', exact: true })).toBeChecked()
  await expect(propertiesDialog('Retired').getByRole('radiogroup', { name: 'Login', exact: true }).getByRole('radio', { name: 'Enabled', exact: true })).toBeChecked()
  await expect(propertiesDialog('Retired').getByRole('checkbox', { name: 'Login is locked out', exact: true })).toBeDisabled()
  // Disabled asks first, as Disable does, since a service runs as Retired; Cancel (the default then) sends nothing.
  const retiredLogin = propertiesDialog('Retired').getByRole('radiogroup', { name: 'Login', exact: true })
  await retiredLogin.getByRole('radio', { name: 'Disabled', exact: true }).check()
  const promptsBefore = (await prompts()).length, propertiesExecutes = (await stubCalls('actions.execute')).length
  await answer(1)
  await propertiesDialog('Retired').getByRole('button', { name: 'OK', exact: true }).click()
  await expect.poll(async () => (await prompts()).length).toBe(promptsBefore + 1)
  expect((await prompts()).at(-1)).toMatchObject({ title: 'Disable Login', message: 'Disable the login Retired?', buttons: ['Disable', 'Cancel'], defaultId: 1, cancelId: 1 })
  await expect(objectDialogProgress(propertiesDialog('Retired'))).toHaveText('Ready')
  expect((await stubCalls('actions.execute')).length).toBe(propertiesExecutes)
  await retiredLogin.getByRole('radio', { name: 'Enabled', exact: true }).check()
  await propertiesDialog('Retired').getByRole('button', { name: 'User Mapping', exact: true }).click()
  const propertiesGrid = propertiesDialog('Retired').getByRole('grid', { name: 'Users mapped to this login:', exact: true })
  const propertiesRow = database => propertiesGrid.getByRole('row').filter({ has: page.getByRole('checkbox', { name: `Map ${database}`, exact: true }) })
  const propertiesCells = async database => (await propertiesRow(database).getByRole('gridcell').allTextContents()).map(text => text.replace('…', ''))
  await expect(propertiesGrid.getByRole('checkbox', { name: 'Map AppData', exact: true })).toBeChecked()
  expect(await propertiesCells('AppData')).toEqual(['', 'AppData', 'Retired', 'dbo'])
  expect(await propertiesCells('Warehouse01')).toEqual(['', 'Warehouse01', 'Not read', ''])
  await expect(propertiesGrid.getByRole('checkbox', { name: 'Map Warehouse01', exact: true })).toBeDisabled()
  // AppData's row: its roles are read with the login, so the user's db_datareader membership shows checked.
  await propertiesRow('AppData').getByRole('gridcell').nth(1).click()
  const propertiesRoles = propertiesDialog('Retired').getByRole('group', { name: 'Database role membership for: AppData', exact: true })
  await expect(propertiesRoles.getByRole('checkbox', { name: 'db_datareader', exact: true })).toBeChecked()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-login-properties-dark.png') })
  await propertiesRow('Warehouse01').getByRole('gridcell').nth(1).click()
  await expect(propertiesGrid.getByRole('checkbox', { name: 'Map Warehouse01', exact: true })).toBeEnabled()
  expect(await propertiesCells('Warehouse01')).toEqual(['', 'Warehouse01', '', ''])
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'loginDatabaseRoles' && call.login === 'Retired').map(call => call.target.name)).toEqual(['AppData', 'Warehouse01'])
  const propertiesTabs = await tabs().count()
  await propertiesDialog('Retired').getByRole('button', { name: 'Script', exact: true }).click()
  await expect(tabs()).toHaveCount(propertiesTabs + 1)
  await expect(propertiesDialog('Retired')).toBeVisible()
  expect((await stubCalls('actions.script')).at(-1)).toEqual({ action: 'loginProperties', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'login', name: 'Retired' },
    loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' }, loginChanges: { defaultLanguage: 'Deutsch' } })
  await propertiesDialog('Retired').getByRole('button', { name: 'OK', exact: true }).click()
  await expect(propertiesDialog('Retired')).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toEqual({ action: 'loginProperties', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'login', name: 'Retired' },
    loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' }, loginChanges: { defaultLanguage: 'Deutsch' } })
  // A Windows group: General names its kind, which the authentication choices do not; Status greys Disabled with the reason.
  await chooseLogin('CONTOSO\\Ops', 'Properties')
  await expect(objectDialogProgress(propertiesDialog('CONTOSO\\Ops'))).toHaveText('Ready')
  await expect(propertiesDialog('CONTOSO\\Ops').getByRole('textbox', { name: 'Login Name', exact: true })).toHaveAccessibleDescription('Windows group')
  // Map to Credential (D2e): a credential added in Mapped Credentials is all Script sends.
  await propertiesDialog('CONTOSO\\Ops').getByRole('checkbox', { name: 'Map to credential', exact: true }).check()
  await propertiesDialog('CONTOSO\\Ops').getByRole('combobox', { name: 'Credential to Map', exact: true }).selectOption('Vault')
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Add', exact: true }).click()
  const opsTabs = await tabs().count()
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Script', exact: true }).click()
  await expect(tabs()).toHaveCount(opsTabs + 1)
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'loginProperties', target: { kind: 'login', name: 'CONTOSO\\Ops' }, loginChanges: { credentialsAdd: ['Vault'] } })
  expect(Object.keys((await stubCalls('actions.script')).at(-1).loginChanges)).toEqual(['credentialsAdd'])
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Status', exact: true }).click()
  const groupDisabled = propertiesDialog('CONTOSO\\Ops').getByRole('radiogroup', { name: 'Login', exact: true }).getByRole('radio', { name: 'Disabled', exact: true })
  await expect(groupDisabled).toBeDisabled()
  await expect(groupDisabled).toHaveAccessibleDescription('A Windows group cannot be disabled. Deny it permission to connect on Login Properties › Status instead.')
  await expect(propertiesDialog('CONTOSO\\Ops').getByRole('radiogroup', { name: 'Permission to connect to database engine', exact: true }).getByRole('radio', { name: 'Deny', exact: true })).toBeEnabled()
  // SQL Server cannot impersonate a group (15406), so its Effective tab says why and reads nothing.
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Securables', exact: true }).click()
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Search…', exact: true }).click()
  await addObjects.getByRole('radio', { name: "The server 'STUB-SQL'", exact: true }).check()
  await addObjects.getByRole('button', { name: 'OK', exact: true }).click()
  await propertiesDialog('CONTOSO\\Ops').getByRole('tab', { name: 'Effective', exact: true }).click()
  await expect(propertiesDialog('CONTOSO\\Ops').getByRole('tabpanel')).toHaveText("SQL Server cannot impersonate a group, or a login mapped to a certificate or an asymmetric key, so it cannot show this login's effective permissions.")
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'loginEffectivePermissions' && call.target.name === 'CONTOSO\\Ops')).toEqual([])
  await propertiesDialog('CONTOSO\\Ops').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(propertiesDialog('CONTOSO\\Ops')).toHaveCount(0)
  // Securables (D2d) on Login Properties: AppUser's explicit permissions with their grantor, by type then name. Effective reads what
  // the login may do on the selected securable, once per securable; clearing With Grant on IMPERSONATE sends REVOKE GRANT OPTION FOR.
  await chooseLogin('AppUser', 'Properties')
  const appUser = propertiesDialog('AppUser')
  await expect(objectDialogProgress(appUser)).toHaveText('Ready')
  await appUser.getByRole('button', { name: 'Securables', exact: true }).click()
  const ownSecurables = appUser.getByRole('grid', { name: 'Securables:', exact: true })
  await expect(ownSecurables.getByRole('gridcell')).toHaveText(['STUB-SQL', 'Server', 'Held', 'Login'])
  const ownExplicit = appUser.getByRole('grid', { name: 'Explicit permissions', exact: true })
  await expect(ownExplicit.getByRole('checkbox', { name: 'Grant VIEW SERVER STATE', exact: true })).toBeChecked()
  expect(await ownExplicit.getByRole('row').filter({ hasText: 'VIEW SERVER STATE' }).getByRole('gridcell').allTextContents()).toEqual(['VIEW SERVER STATE', 'sa', '', '', ''])
  await appUser.getByRole('tab', { name: 'Effective', exact: true }).click()
  const effectiveList = appUser.getByRole('list', { name: 'Effective permissions', exact: true })
  await expect(effectiveList.getByRole('listitem')).toHaveText(['CONNECT SQL', 'VIEW SERVER STATE'])
  await ownSecurables.getByRole('row').filter({ hasText: 'Held' }).click()
  await expect(effectiveList.getByRole('listitem')).toHaveText(['IMPERSONATE'])
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'loginEffectivePermissions').map(call => [call.target.name, call.securable]))
    .toEqual([['AppUser', { type: 'server' }], ['AppUser', { type: 'login', name: 'Held' }]])
  // A partial run (the language changes, then the server's policy refuses "Weak") opens General at Password and reloads the login,
  // which forgets what Effective read: returning to Securables, still on Held, shows the fresh read.
  await appUser.getByRole('button', { name: 'General', exact: true }).click()
  await appUser.getByRole('combobox', { name: 'Default Language', exact: true }).selectOption('Deutsch')
  for (const label of ['Password', 'Confirm Password']) await passwordField(appUser, label).fill('Weak')
  await appUser.getByRole('button', { name: 'Securables', exact: true }).click()
  await appUser.getByRole('tab', { name: 'Effective', exact: true }).click()
  await expect(effectiveList.getByRole('listitem')).toHaveText(['IMPERSONATE'])
  await appUser.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(appUser.getByRole('alert').filter({ hasText: 'Password validation failed.' })).toBeVisible()
  await expect(passwordField(appUser, 'Password')).toBeFocused()
  await appUser.getByRole('button', { name: 'Securables', exact: true }).click()
  await expect.poll(async () => (await stubCalls('actions.describe')).filter(call => call.dialog === 'loginEffectivePermissions').length).toBe(3)
  await expect(effectiveList.getByRole('listitem')).toHaveText(['IMPERSONATE'])
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'loginEffectivePermissions').at(-1)).toMatchObject({ target: { name: 'AppUser' }, securable: { type: 'login', name: 'Held' } })
  await appUser.getByRole('button', { name: 'General', exact: true }).click()
  await appUser.getByRole('combobox', { name: 'Default Language', exact: true }).selectOption('us_english')
  for (const label of ['Password', 'Confirm Password']) await passwordField(appUser, label).fill('')
  await appUser.getByRole('button', { name: 'Securables', exact: true }).click()
  await appUser.getByRole('tab', { name: 'Explicit', exact: true }).click()
  await expect(ownExplicit.getByRole('checkbox', { name: 'With Grant IMPERSONATE', exact: true })).toBeChecked()
  await ownExplicit.getByRole('checkbox', { name: 'With Grant IMPERSONATE', exact: true }).uncheck()
  await expect(ownExplicit.getByRole('checkbox', { name: 'Grant IMPERSONATE', exact: true })).toBeChecked()
  const revokeOption = { permissions: [{ securable: { type: 'login', name: 'Held' }, permission: 'IMPERSONATE', state: 'revokeGrantOption' }] }
  await appUser.getByRole('button', { name: 'Script', exact: true }).click()
  await expect.poll(async () => (await stubCalls('actions.script')).at(-1)?.target?.name).toBe('AppUser')
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'loginProperties', loginChanges: revokeOption })
  await appUser.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(appUser).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'loginProperties', target: { kind: 'login', name: 'AppUser' }, loginChanges: revokeOption })
  // Held refuses EXECUTE AS LOGIN: the Effective tab says so as a value, with Retry.
  await chooseLogin('Held', 'Properties')
  const heldDialog = propertiesDialog('Held')
  await expect(objectDialogProgress(heldDialog)).toHaveText('Ready')
  await heldDialog.getByRole('button', { name: 'Securables', exact: true }).click()
  await heldDialog.getByRole('button', { name: 'Search…', exact: true }).click()
  await addObjects.getByRole('radio', { name: "The server 'STUB-SQL'", exact: true }).check()
  await addObjects.getByRole('button', { name: 'OK', exact: true }).click()
  await heldDialog.getByRole('tab', { name: 'Effective', exact: true }).click()
  await expect(heldDialog.getByRole('alert')).toContainText("You don't have permission to view effective permissions.")
  await expect(heldDialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-login-securables-dark.png') })
  await heldDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(heldDialog).toHaveCount(0)
  // SQL Server's own login: every page says why it cannot change, its controls are greyed, and so is OK.
  await chooseLogin('##MS_PolicyTsqlExecutionLogin##', 'Properties')
  const systemDialog = propertiesDialog('##MS_PolicyTsqlExecutionLogin##')
  await expect(objectDialogProgress(systemDialog)).toHaveText('Ready')
  // SSMS hides Securables for SQL Server's own logins (D2 §4), and so does Varia.
  expect(await systemDialog.getByRole('navigation', { name: 'Select a page', exact: true }).getByRole('button').allTextContents()).toEqual(['General', 'Server Roles', 'User Mapping', 'Status'])
  for (const pageName of ['General', 'Server Roles', 'User Mapping', 'Status']) {
    await systemDialog.getByRole('button', { name: pageName, exact: true }).click()
    await expect(systemDialog.getByRole('list', { name: 'Notes', exact: true })).toContainText('This login belongs to SQL Server and cannot be changed.')
  }
  await expect(systemDialog.getByRole('radiogroup', { name: 'Login', exact: true }).getByRole('radio', { name: 'Enabled', exact: true })).toBeDisabled()
  await systemDialog.getByRole('button', { name: 'General', exact: true }).click()
  await expect(systemDialog.getByRole('combobox', { name: 'Default Language', exact: true })).toBeDisabled()
  await expect(systemDialog.getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await systemDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(systemDialog).toHaveCount(0)
  // Rename: F2 on a login; a name in SQL Server's own form keeps the box with the reason, which Escape takes away with the box.
  await select(...logins, 'AppUser')
  await page.keyboard.press('F2')
  const loginBox = page.getByRole('textbox', { name: 'Rename Login', exact: true })
  await expect(loginBox).toHaveValue('AppUser')
  await page.keyboard.type('##AppUser##')
  await page.keyboard.press('Enter')
  await expect(commandBanner()).toHaveText("Names that start and end with ## are reserved for SQL Server's own logins.")
  await expect(loginBox).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(loginBox).toHaveCount(0)
  await expect(commandBanner()).toHaveCount(0)
  // A backslash keeps the box too, and a new name renames the login with a notice and takes the message away.
  await select(...logins, 'AppUser')
  await page.keyboard.press('F2')
  await expect(loginBox).toHaveValue('AppUser')
  await page.keyboard.type('CONTOSO\\AppUser')
  await page.keyboard.press('Enter')
  await expect(commandBanner()).toHaveText("A SQL Server login's name cannot contain a backslash.")
  await expect(loginBox).toBeVisible()
  await loginBox.fill('AppOwner')
  await page.keyboard.press('Enter')
  await expect(notice()).toHaveText('Renamed the login AppUser to AppOwner. Database users mapped to it keep their names.')
  await expect(await revealExplorerRow(page, ...logins, 'AppOwner')).toBeVisible()
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'rename', target: { kind: 'login', name: 'AppUser' }, newName: 'AppOwner' })
  await expect(commandBanner()).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-logins-dark.png') })
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = globalThis.previousShowMessageBox })
  console.log('Object action checks: a login\'s menu offers Disable or Enable by its state and greys what its kind refuses; Disable asks, Enable does not, the palette says why a group\'s Disable is greyed, the own login is refused first, Stop reaches a waiting Disable, Unlock… hands a locked-out login to Login Properties for a new password by default or unlocks it keeping its password and greys OK for one that is not, Login Properties sends only what changed and reads unread databases with the login, and Rename refuses a ##…## name and a SQL login\'s backslash, the message leaving with the box.')

  // 8b. A login's Delete (D4c): greyed for sa; Delete Object lists the users mapped to a login (a schema owner as kept), the
  // databases it could not check, SSMS's orphan note and the option to delete the users too, which Script and OK send with the
  // identity of the login it read. A login with sessions is refused with the dialog kept; another is deleted and leaves Logins.
  // Logins may still be reloading after the rename; each read opens sa's menu afresh.
  await expect.poll(() => loginMenu('sa')).toEqual({ names: ['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Disable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'], disabled: ['Delete'] })
  await closeMenu()
  await chooseLogin('AppOwner', 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(dialog().getByRole('grid').locator('tbody td')).toHaveText(['AppOwner', 'Login', '', '', ''])
  const sessionsWarning = '2 sessions are connected as this login; the DROP fails until they end. Activity Monitor can end them.'
  await expect(objectDialogWarnings(dialog())).toHaveText([sessionsWarning])
  // What fails the DROP carries the warning icon (a note, below, the info icon).
  expect(await objectDialogWarningIcons(dialog()).evaluateAll(icons => icons.map(icon => icon.getAttribute('aria-label')))).toEqual(['Warning'])
  await expect(objectDialogMappedUsers(dialog())).toHaveText(['AppData: AppUser', 'Sales: app_owner (kept: owns 1 schema)'])
  await expect(dialog().getByText('1 database was not checked (offline or not accessible).', { exact: true })).toBeVisible()
  await expect(dialog().getByText('Unless they are deleted too, the database users mapped to this login are left orphaned: they keep their permissions but no login can use them.', { exact: true })).toBeVisible()
  const dropUsers = () => dialog().getByLabel('Also delete the database users mapped to this login', { exact: true })
  await expect(dropUsers()).not.toBeChecked()
  await expect(dropUsers()).toBeEnabled()
  await expect(dropUsers()).toHaveAccessibleDescription('Users that own schemas or other securables, or have granted permissions, are kept. Transfer or revoke those first, then delete the users in each database.')
  await dropUsers().check()
  const tabsBeforeScript = await tabs().count()
  await dialog().getByRole('button', { name: 'Script Options', exact: true }).click()
  await dialog().getByRole('option', { name: 'Script Action to New Query Window', exact: true }).click()
  await expect(tabs()).toHaveCount(tabsBeforeScript + 1)
  const loginIdentity = { sid: '01', created: '2026-01-02T03:04:05.000' }
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'delete', target: { kind: 'login', name: 'AppOwner' }, dropMappedUsers: true, loginIdentity })
  await expect(dialog()).toBeVisible()
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(dialog().getByRole('alert')).toHaveText(sessionsWarning)
  await expect(objectDialogProgress(dialog())).toHaveText('Error')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'delete', target: { kind: 'login', name: 'AppOwner' }, dropMappedUsers: true, loginIdentity })
  await page.screenshot({ path: resolve('artifacts', 'object-actions-delete-login-dark.png') })
  await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // The script went to the new query window: each droppable user's DROP in its database, then the login's (a schema owner's is not there).
  const loginScript = async () => (await editorText(page)).replaceAll('\u00a0', ' ')
  await expect.poll(loginScript).toContain('DROP USER [AppUser]')
  expect(await loginScript()).toContain('DROP LOGIN [AppOwner]')
  expect(await loginScript()).not.toContain('app_owner')
  // Held has no user mapped and every database was checked: no orphan note, and the option is greyed, saying why.
  await chooseLogin('Held', 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(dialog().getByText('No database user is mapped to this login.', { exact: true })).toBeVisible()
  await expect(dialog().getByText(/^Unless they are deleted too/)).toHaveCount(0)
  await expect(dropUsers()).toBeDisabled()
  await expect(dropUsers()).toHaveAccessibleDescription('There is no mapped user to delete.')
  await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // CONTOSO\Ops: its user is dropped, then the login's DROP fails (a session signed in meanwhile). The step names the user it
  // dropped, and the page reads the login again, so the user leaves the list and the option is greyed, while the failure stays.
  await chooseLogin('CONTOSO\\Ops', 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(objectDialogMappedUsers(dialog())).toHaveText(['AppData: ops'])
  await dropUsers().check()
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(objectDialogProgress(dialog())).toHaveText('Error')
  await expect(objectDialogStepItems(dialog())).toHaveCount(2)
  await expect(objectDialogStepItems(dialog()).first()).toContainText('Drop the database user: ops in AppData')
  await expect(objectDialogMappedUsers(dialog())).toHaveCount(0)
  await expect(dialog().getByText('No database user is mapped to this login in the databases checked.', { exact: true })).toBeVisible()
  await expect(dropUsers()).toBeDisabled()
  await expect(dialog().getByRole('alert')).toContainText("Could not drop login 'CONTOSO\\Ops'")
  await page.screenshot({ path: resolve('artifacts', 'object-actions-delete-login-partial.png') })
  await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // Retired has no sessions: OK drops its user, then the login, and Logins reloads without it. SQL Server Agent runs as it: a
  // note, with the info icon, not a warning.
  await chooseLogin('Retired', 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(objectDialogWarnings(dialog())).toHaveText(['SQL Server Agent (MSSQLSERVER) runs as this account.'])
  expect(await objectDialogWarningIcons(dialog()).evaluateAll(icons => icons.map(icon => icon.getAttribute('aria-label')))).toEqual(['Note'])
  await expect(objectDialogMappedUsers(dialog())).toHaveText(['AppData: Retired'])
  await dropUsers().check()
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'delete', target: { kind: 'login', name: 'Retired' }, dropMappedUsers: true, loginIdentity })
  await expect(explorerTree(page).locator(part.explorerLabel, { hasText: /^Retired$/ })).toHaveCount(0)
  console.log('Object action checks: a login\'s Delete is greyed for sa; Delete Object lists its mapped users, what it could not check and the orphan note, Script and OK send the option with the login\'s identity, sessions keep the dialog with IN_USE, a login with no user greys the option with why, a partial failure reads the login again, a note is not a warning, and a Delete leaves Logins.')

  // 9. Tasks › Take Offline and Bring Online (D3a). The submenu greys by the listing's state; Take Database Offline lists the
  // sessions in the database (one in a transaction, which Drop All Active Connections rolls back) and keeps OK disabled, saying
  // why, until the box is checked or Check Again finds none; Script Action shows SET OFFLINE; Success leaves Close, focused, and
  // Databases lists it "(Offline)". A SET OFFLINE that waits on a session says so and Stops; Bring Online runs as it opens.
  const offlineDialog = () => page.getByRole('dialog', { name: 'Take Database Offline - AppData', exact: true })
  const onlineDialog = () => page.getByRole('dialog', { name: 'Bring Database Online - AppData', exact: true })
  const stateCells = dialog => dialog.getByRole('grid', { name: 'Databases', exact: true }).locator('tbody td')
  const dropBox = () => offlineDialog().getByLabel('Drop all active connections', { exact: true })
  const okButton = dialog => dialog.getByRole('button', { name: 'OK', exact: true })
  /** The row's Status chip shows its whole label: its width is the column's CSS share, never the font's. */
  const statusChipFits = async dialog => {
    const label = stateCells(dialog).nth(2).locator(part.statusPillLabel)
    await expect(label).toHaveCount(1)
    return label.evaluate(element => element.scrollWidth <= element.clientWidth)
  }
  /** Tasks › an item on AppData; Databases may be reloading, so the helpers press until the row's own menu opens. */
  const task = async (name, states) => {
    expect((await explorerSubmenuItems(page, appData, ['Tasks'])).disabled, 'greyed Tasks items').toEqual(states)
    await chooseExplorerMenuItem(page, appData, ['Tasks', name])
  }
  await task('Take Offline', ['Bring Online'])
  await expect(offlineDialog()).toBeVisible()
  await expect(objectDialogProgress(offlineDialog())).toHaveText('Ready')
  await expect(stateCells(offlineDialog())).toHaveText(['AppData', '', 'Not ready', '2 active connections (1 with an open transaction)'])
  await expect(offlineDialog().getByRole('grid', { name: 'Sessions', exact: true }).locator('tbody tr')).toHaveText(stubSessions.map(session => [session.sessionId, session.login, session.program, session.host, session.openTransactions].join('')))
  await expect(offlineDialog().getByRole('note').first()).toHaveText('Drop All Active Connections rolls back the open transaction of 1 session.')
  await expect(okButton(offlineDialog())).toBeDisabled()
  await expect(okButton(offlineDialog())).toHaveAccessibleDescription('2 sessions are connected: check Drop All Active Connections, or Check Again once they leave.')
  // The chip fits its column, with the border forced colours add too; a session's names are in full on hover.
  expect(await statusChipFits(offlineDialog()), 'the Not ready chip fits').toBe(true)
  await page.emulateMedia({ forcedColors: 'active' })
  expect(await statusChipFits(offlineDialog()), 'the Not ready chip fits under forced colours').toBe(true)
  await page.emulateMedia({ forcedColors: 'none' })
  await expect(offlineDialog().getByRole('grid', { name: 'Sessions', exact: true }).getByRole('gridcell', { name: stubSessions[0].program, exact: true })).toHaveAttribute('title', stubSessions[0].program)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-take-offline-dark.png') })
  // Script Action shows the statement OK would run, with ROLLBACK IMMEDIATE only once the box is checked.
  await dropBox().check()
  await expect(okButton(offlineDialog())).toBeEnabled()
  await expect(stateCells(offlineDialog()).nth(2)).toHaveText('Ready')
  await offlineDialog().getByRole('button', { name: 'Script Options', exact: true }).click()
  await offlineDialog().getByRole('option', { name: 'Script Action to Clipboard', exact: true }).click()
  await expect.poll(clipboard).toBe(offlineScript(true))
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'takeOffline', target: { kind: 'database', name: 'AppData' }, dropConnections: true })
  // Check Again: the sessions left meanwhile, so OK runs without dropping anyone; one that joined since holds SET OFFLINE,
  // which the row says once it has waited a moment, and Stop leaves the database online.
  await dropBox().uncheck()
  await application.evaluate(() => { globalThis.variaStub.sessions = []; globalThis.variaStub.holding = true })
  await offlineDialog().getByRole('button', { name: 'Check Again', exact: true }).click()
  await expect(stateCells(offlineDialog())).toHaveText(['AppData', '', 'Ready', 'No active connections.'])
  await expect(dropBox()).toBeDisabled()
  const offlineStill = await runMovesNothing(offlineDialog())
  // Enter on OK: OK disables itself as the run starts, so focus moves to Stop, the only way out of a wait.
  await okButton(offlineDialog()).focus()
  await page.keyboard.press('Enter')
  await expect(offlineDialog().getByRole('button', { name: 'Stop', exact: true })).toBeFocused()
  await expect(stateCells(offlineDialog()).nth(3)).toHaveText('Waiting for connections to close. Stop to give up.')
  expect(await stateCells(offlineDialog()).nth(3).evaluate(cell => cell.firstElementChild?.getAttribute('aria-live')), 'the waiting message is announced').toBe('polite')
  await expect(stateCells(offlineDialog()).nth(2)).toHaveText('In progress')
  await offlineStill()
  expect(await statusChipFits(offlineDialog()), 'the In progress chip fits').toBe(true)
  await page.emulateMedia({ forcedColors: 'active' })
  expect(await statusChipFits(offlineDialog()), 'the In progress chip fits under forced colours').toBe(true)
  await page.emulateMedia({ forcedColors: 'none' })
  await offlineDialog().getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(objectDialogProgress(offlineDialog())).toHaveText('Stopped')
  // The count read before OK no longer holds: a session held the database.
  await expect(stateCells(offlineDialog())).toHaveText(['AppData', '', 'Stopped', 'Stopped. Check Again to see who is connected now.'])
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'takeOffline', dropConnections: false, identity: { id: 7, created: '2026-01-02T03:04:05.000' } })
  // OK again once nothing holds it: Success, the steps, and Close as the one button, focused.
  await application.evaluate(() => { globalThis.variaStub.holding = false })
  await okButton(offlineDialog()).click()
  await expect(objectDialogProgress(offlineDialog())).toHaveText('Success')
  await expect(stateCells(offlineDialog())).toHaveText(['AppData', '', 'Success', 'The database is offline.'])
  await expect(okButton(offlineDialog())).toHaveCount(0)
  await expect(offlineDialog().getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  // Only Close is left to act: Script and its options are greyed.
  await expect(offlineDialog().getByRole('button', { name: 'Script', exact: true })).toBeDisabled()
  await expect(offlineDialog().getByRole('button', { name: 'Script Options', exact: true })).toBeDisabled()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-take-offline-success-dark.png') })
  await page.keyboard.press('Enter')
  await expect(offlineDialog()).toHaveCount(0)
  await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b.*Offline/ })).toHaveCount(1)
  // F2 on the offline database: Rename is greyed, and the key says why, as a notice rather than a failure, instead of doing nothing.
  await select(...appData)
  await page.keyboard.press('F2')
  await expect(warningBanner()).toHaveText('Rename is unavailable: the database must be online to be renamed.')
  await expect(commandBanner()).toHaveCount(0)
  await expect(renameBox(page)).toHaveCount(0)
  await warningBanner().getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  await expect(warningBanner()).toHaveCount(0)
  // Offline: Take Offline greys and Bring Online runs as soon as its dialog has read the database.
  await task('Bring Online', ['Take Offline'])
  await expect(objectDialogProgress(onlineDialog())).toHaveText('Success')
  await expect(stateCells(onlineDialog())).toHaveText(['AppData', 'Success', 'The database is online.'])
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'bringOnline', target: { kind: 'database', name: 'AppData' } })
  await onlineDialog().getByRole('button', { name: 'Close', exact: true }).click()
  await expect(onlineDialog()).toHaveCount(0)
  await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b.*Offline/ })).toHaveCount(0)
  console.log('Object action checks: Tasks › Take Offline lists the sessions and open transactions, holds OK until Drop All Active Connections or Check Again, scripts SET OFFLINE, Stops a wait and stays open on Success; Bring Online runs as it opens.')

  // SQL Server Agent (AG-2). A job's menu offers Start Job at Step… and Stop Job,
  // then Disable, Rename and Delete. Start Job at Step… lists the job's steps, the first chosen; choosing the second sends its
  // name with the job's identity from the tree. Stop Job runs as a status-bar job and says what it did, and Disable flips the
  // row's badge. The Agent node's Start, Stop and Restart are offered with Varia on Windows and greyed with the reason
  // elsewhere; Restart asks, then stays open on its four steps.
  const jobPath = ['server-a', 'SQL Server Agent', 'Jobs', 'Nightly']
  const startJobDialog = () => page.getByRole('dialog', { name: 'Start Job at Step - Nightly', exact: true })
  await expandExplorerPath(page, 'server-a', 'SQL Server Agent', 'Jobs')
  const jobMenu = await explorerMenuItems(page, ...jobPath)
  for (const name of ['Start Job at Step…', 'Stop Job', 'Disable', 'Rename', 'Delete']) expect(jobMenu.names).toContain(name)
  expect(jobMenu.names).not.toContain('Enable')
  await closeMenu()
  await chooseExplorerMenuItem(page, jobPath, 'Start Job at Step…')
  await expect(startJobDialog().getByRole('radio')).toHaveCount(2)
  await expect(startJobDialog().getByRole('radio', { name: '1. Extract', exact: true })).toBeChecked()
  await startJobDialog().getByRole('radio', { name: '2. Load', exact: true }).check()
  await expectChoiceAlignment(startJobDialog().getByRole('radio', { name: '1. Extract', exact: true }))
  await expectChoiceAlignment(startJobDialog().getByRole('radio', { name: '2. Load', exact: true }))
  await page.screenshot({ path: resolve('artifacts', 'object-actions-start-job-dark.png') })
  await startJobDialog().getByRole('button', { name: 'Start', exact: true }).click()
  await expect(startJobDialog()).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'startJob', target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: 'a1b2c3d4-0000-4000-8000-000000000001' }, stepName: 'Load' })
  const startNotice = toasts(page).filter({ hasText: 'Nightly on server-a — Start requested' })
  await expect(toastMessage(startNotice)).toHaveText('Nightly on server-a — Start requested')
  await expect(startNotice.getByRole('button', { name: 'View activity', exact: true })).toBeVisible()
  // Object actions can replace a keyed notice in place, ahead of the separate Start receipt.
  const expectJobNotice = text => expect(toastMessage(toasts(page).filter({ hasText: text }))).toHaveText(text)
  await chooseExplorerMenuItem(page, jobPath, 'Stop Job')
  await expectJobNotice('Asked SQL Server Agent to stop the job Nightly.')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'stopJob', agentIdentity: { jobId: 'a1b2c3d4-0000-4000-8000-000000000001' } })
  await chooseExplorerMenuItem(page, jobPath, 'Disable')
  await expectJobNotice('Disabled the job Nightly.')
  // The Start receipt (it has an action, so it stays) and the job notice stack up: the header counts them and Clear all empties the stack.
  // The count is every toast shown plus every one waiting, no more and no fewer.
  await expect(startNotice).toBeVisible()
  await expect.poll(async () => {
    const waiting = await toastsWaiting(page).count() ? Number.parseInt(await toastsWaiting(page).textContent(), 10) : 0
    return `${await toastStackCount(page).textContent()} = ${await toasts(page).count() + waiting} notifications`
  }, 'the header counts the toasts shown and waiting (at least the two here)').toMatch(/^([2-9]|[1-9]\d+) notifications = \1 notifications$/)
  await clearAllToasts(page).click()
  await expect(toasts(page)).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'disable', agentIdentity: { jobId: 'a1b2c3d4-0000-4000-8000-000000000001' } })
  await expect.poll(async () => (await explorerMenuItems(page, ...jobPath)).names, 'a disabled job offers Enable').toContain('Enable')
  await closeMenu()
  const agentMenu = await explorerMenuItems(page, 'server-a', 'SQL Server Agent')
  expect(agentMenu.names).toEqual(expect.arrayContaining(['Start', 'Stop', 'Restart']))
  if (process.platform === 'win32') {
    // No status sample in the stub, so the state is unknown and the dialog's describe decides: all three are offered.
    expect(agentMenu.disabled).not.toContain('Restart')
    await closeMenu()
    const openService = async verb => {
      await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], verb)
      const service = page.getByRole('dialog', { name: verb + ' SQL Server Agent', exact: true })
      await expect(objectDialogProgress(service)).toHaveText('Ready')
      expect(await service.boundingBox()).toMatchObject({ width: 560, height: 320 })
      await expect(service.getByRole('button', { name: 'Script', exact: true })).toHaveCount(0)
      return service
    }
    for (const verb of ['Start', 'Stop']) {
      const service = await openService(verb)
      await expect(service.getByText(`Are you sure you want to ${verb.toLowerCase()} the SQLSERVERAGENT service on DB01?`, { exact: true })).toBeVisible()
      await service.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(service).toHaveCount(0)
    }
    // A full-length instance and machine name wrap the question onto two lines.
    const names = { service: 'SQLAgent$WAREHOUSEWEST001', machine: 'WAREHOUSE-WEST1' }
    await application.evaluate((_electron, data) => { globalThis.variaStub.refuseRestart = { ...data, ...Promise.withResolvers() } }, names)
    const restart = await openService('Restart')
    await expect(restart.getByText(`Are you sure you want to restart the ${names.service} service on ${names.machine}?`, { exact: true })).toBeVisible()
    const button = name => restart.getByRole('button', { name, exact: true })
    const frame = await restart.boundingBox(), action = await button('Cancel').boundingBox()
    const unchanged = await runMovesNothing(restart)
    const body = objectDialogBody(restart)
    try {
      await button('Restart').click()
      await expect(objectDialogStepItems(restart)).toHaveCount(4)
      await unchanged()
      expect(await button('Stop').boundingBox()).toEqual(action)
      await resizeWindow(application, page, 1024, 768)
      await zoom(2.5)
      await expect.poll(() => page.evaluate(() => innerWidth < 608 && innerHeight < 368)).toBe(true)
      // The viewport has fractional CSS pixels at 250% zoom. Check each inset before rounding the dialog size.
      const insets = await restart.evaluate(form => {
        const box = form.getBoundingClientRect()
        return [box.left, box.top, innerWidth - box.right, innerHeight - box.bottom]
      })
      for (const inset of insets) expect(Math.abs(inset - 24)).toBeLessThanOrEqual(1)
      const narrow = await button('Stop').boundingBox()
      await expect(body).toHaveAttribute('tabindex', '0')
      await button('Stop').press('Tab')
      await expect(body).toBeFocused()
      await body.press('End')
      await expect.poll(() => body.evaluate(box => box.scrollTop)).toBeGreaterThan(0)
      await body.press('Home')
      await expect.poll(() => body.evaluate(box => box.scrollTop)).toBe(0)
      await body.press('Shift+Tab')
      await expect(button('Stop')).toBeFocused()
      await application.evaluate(() => { globalThis.variaStub.refuseRestart.resolve() })
      await expect(restart.getByRole('alert')).toHaveText('Access denied.')
      await expect(restart.getByRole('alert')).toBeInViewport()
      expect(await body.evaluate(box => box.scrollWidth <= box.clientWidth && box.scrollTop > 0)).toBe(true)
      expect(await button('Cancel').boundingBox()).toEqual(narrow)
    } finally {
      // Release the held write even after a failed assertion so closing the test app cannot hang.
      await application.evaluate(() => { globalThis.variaStub.refuseRestart?.resolve() })
      await zoom(zoomBefore)
      await resizeWindow(application, page, ...sizeBefore)
    }
    await expect.poll(() => restart.boundingBox()).toEqual(frame)
    await expect(objectDialogStepItems(restart)).toHaveCount(4)
    expect(await button('Cancel').boundingBox()).toEqual(action)
    expect(await body.evaluate(box => box.scrollHeight - box.clientHeight), 'all four steps and an error fit').toBe(0)
    await expect(body).not.toHaveAttribute('tabindex', '0')
    await button('Restart').click()
    await expect(objectDialogProgress(restart)).toHaveText('Success')
    await expect(objectDialogStepItems(restart)).toHaveCount(4)
    expect(await button('Close').boundingBox()).toEqual(action)
    expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'restartAgent', target: { kind: 'agent' } })
    await page.screenshot({ path: resolve('artifacts', 'object-actions-restart-agent-dark.png') })
    await button('Close').click()
    await expect(restart).toHaveCount(0)
  } else {
    expect(agentMenu.disabled).toEqual(expect.arrayContaining(['Start', 'Stop', 'Restart']))
    await closeMenu()
  }
  console.log('Object action checks: a job\'s Start Job at Step…, Stop Job and Disable, and the Agent service confirmations (on Windows; greyed elsewhere).')

  // SQL Server Agent Properties (AG-8a): the Agent node's Properties opens General with the service account and SSMS's two restart
  // boxes. History lists what the limits keep for each job; Delete old history asks inline with Cancel focused, runs apart from OK and
  // reads the history again, keeping the unsaved restart box, which OK then sends alone.
  const agentPropertiesDialog = () => page.getByRole('dialog', { name: 'SQL Server Agent Properties', exact: true })
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Properties')
  await expect(agentPropertiesDialog().getByText('NT Service\\SQLSERVERAGENT', { exact: true })).toBeVisible()
  const agentRestart = agentPropertiesDialog().getByRole('switch', { name: 'Auto restart SQL Server Agent if it stops unexpectedly', exact: true })
  await expect(agentRestart).toBeChecked()
  await agentRestart.uncheck()
  await agentPropertiesDialog().getByRole('button', { name: 'History', exact: true }).click()
  const retention = agentPropertiesDialog().getByRole('table', { name: /^What this keeps/ })
  await expect(retention.getByRole('row')).toHaveCount(3)
  await expect(retention.getByRole('row', { name: /Nightly/ })).toContainText('4 a day')
  // Enter in Older than asks, as Delete history… does, instead of pressing OK.
  await agentPropertiesDialog().getByRole('textbox', { name: 'Older Than', exact: true }).press('Enter')
  await expect(agentPropertiesDialog()).toHaveCount(1)
  const purgeConfirm = agentPropertiesDialog().getByRole('group', { name: 'Confirm Delete old history now', exact: true })
  // The cut-off is the stub server's clock advanced by the time the dialog has been open, so its seconds vary.
  const purgeQuestion = purgeConfirm.getByText(/^Delete the history of every job on .+ from before 2026-03-03 10:\d\d:\d\d/)
  await expect(purgeQuestion).toBeVisible()
  const confirmedCutoff = /from before (2026-03-03) (10:\d\d:\d\d)/.exec(await purgeQuestion.innerText())
  await expect(purgeConfirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.screenshot({ path: resolve('artifacts', 'object-actions-agent-properties-dark.png') })
  await purgeConfirm.getByRole('button', { name: 'Delete History', exact: true }).click()
  await expect(agentPropertiesDialog().getByRole('status').filter({ hasText: 'Deleted the history.' })).toContainText('500 history entries purged.')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'agentProperties', target: { kind: 'agent' }, agentPurge: { count: 4, unit: 2, before: `${confirmedCutoff?.[1]}T${confirmedCutoff?.[2]}` } })
  await expect(agentPropertiesDialog().getByText('now 400 rows', { exact: true })).toBeVisible()
  await agentPropertiesDialog().getByRole('button', { name: 'General', exact: true }).click()
  await expect(agentRestart).not.toBeChecked()
  await agentPropertiesDialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(agentPropertiesDialog()).toHaveCount(0)
  expect((await stubCalls('actions.execute')).at(-1)).toEqual(expect.objectContaining({ action: 'agentProperties', agentProperties: { monitorAutostart: false } }))
  console.log('Object action checks: SQL Server Agent Properties\' General and History, Delete old history\'s inline confirmation apart from OK, and OK sending only the changed box.')

  // Tasks › Detach… (D3b). Detach Database lists AppData with Drop Connections and Update Statistics (both unchecked, as SSMS
  // opens it) and the files that stay on the server; OK waits for Drop Connections while sessions are connected. Script Action
  // shows SINGLE_USER and sp_detach_db's @skipchecks; Success stays open on its steps, AppData leaves Databases, and a toast says
  // its files stay on the server, with Copy paths.
  const detachDialog = () => page.getByRole('dialog', { name: 'Detach Database - AppData', exact: true })
  const detachRow = () => detachDialog().getByRole('grid', { name: 'Databases to detach', exact: true }).locator('tbody td')
  const detachDrop = () => detachDialog().getByLabel('Drop connections', { exact: true })
  const detachStatistics = () => detachDialog().getByLabel('Update statistics', { exact: true })
  const filePaths = detachFiles.map(file => file.path)
  await application.evaluate((_electron, sessions) => { globalThis.variaStub.sessions = sessions }, stubSessions)
  await task('Detach…', ['Bring Online'])
  await expect(objectDialogProgress(detachDialog())).toHaveText('Ready')
  await expect(detachRow()).toHaveText(['AppData', '', '', 'Not ready', '2 active connections (1 with an open transaction)'])
  await expect(detachDrop()).not.toBeChecked()
  await expect(detachStatistics()).not.toBeChecked()
  await expect(detachDialog().getByRole('note').first()).toHaveText('Drop Connections rolls back the open transaction of 1 session.')
  // A read-only table, not a grid: it has no cells to move between.
  await expect(detachDialog().getByRole('table', { name: 'Files that stay on the server', exact: true }).locator('tbody tr'))
    .toHaveText(detachFiles.map(file => file.name + { rows: 'ROWS Data', log: 'LOG' }[file.type] + file.path))
  await expect(okButton(detachDialog())).toBeDisabled()
  await expect(okButton(detachDialog())).toHaveAccessibleDescription('2 sessions are connected: check Drop Connections, or Check Again once they leave.')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-detach-dark.png') })
  await detachDrop().check()
  await detachStatistics().check()
  await expect(okButton(detachDialog())).toBeEnabled()
  await expect(detachRow().nth(3)).toHaveText('Ready')
  // Enter on the closed Sessions list opens it, as a disclosure does, and never runs the detach.
  const detachSessions = () => detachDialog().locator('summary').filter({ hasText: /^Sessions in AppData \(2\)$/ })
  const executesBefore = (await stubCalls('actions.execute')).length
  await expect(detachDialog().getByRole('grid', { name: 'Sessions', exact: true })).toBeHidden()
  await detachSessions().focus()
  await page.keyboard.press('Enter')
  await expect(detachDialog().getByRole('grid', { name: 'Sessions', exact: true })).toBeVisible()
  await expect(objectDialogProgress(detachDialog())).toHaveText('Ready')
  expect((await stubCalls('actions.execute')).length).toBe(executesBefore)
  await detachDialog().getByRole('button', { name: 'Script Options', exact: true }).click()
  await detachDialog().getByRole('option', { name: 'Script Action to Clipboard', exact: true }).click()
  await expect.poll(clipboard).toBe(detachScript(true, true))
  expect((await stubCalls('actions.script')).at(-1)).toMatchObject({ action: 'detach', target: { kind: 'database', name: 'AppData' }, dropConnections: true, updateStatistics: true })
  const scriptCopied = detachDialog().getByRole('status').filter({ hasText: 'Script copied to the clipboard.' })
  await expect(scriptCopied).toBeVisible()
  // The dialog's Copy paths replaces the script on the clipboard, one path per line.
  await detachDialog().getByRole('button', { name: 'Copy Paths', exact: true }).click()
  await expect.poll(clipboard).toBe(filePaths.join('\n'))
  await expect(detachDialog().getByRole('status').filter({ hasText: `Copied ${filePaths.length} paths.` })).toBeVisible()
  await expect(scriptCopied).toBeHidden()
  await detachStatistics().uncheck()
  // Sessions closed again, the page has no scroll bar; one that the end of the run brings must narrow nothing.
  await detachSessions().click()
  await expect(detachDialog().getByRole('grid', { name: 'Sessions', exact: true })).toBeHidden()
  const detachColumns = () => detachDialog().getByRole('columnheader').evaluateAll(cells => cells.filter(cell => cell.checkVisibility()).map(cell => { const { left, right } = cell.getBoundingClientRect(); return [left, right] }))
  const columnsBefore = await detachColumns()
  // Closing connections is the longest message; it too fits the row's one line.
  await application.evaluate(() => { globalThis.variaStub.holding = true })
  const detachStill = await runMovesNothing(detachDialog())
  await okButton(detachDialog()).click()
  await expect(detachRow().nth(3)).toHaveText('In progress')
  await expect(detachRow().nth(4)).toHaveText('Closing connections and detaching the database…')
  await detachStill()
  await application.evaluate(() => { globalThis.variaStub.holding = false })
  await detachDialog().getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(objectDialogProgress(detachDialog())).toHaveText('Stopped')
  expect(await detachColumns(), 'the message after a run narrows no grid').toEqual(columnsBefore)
  await okButton(detachDialog()).click()
  await expect(objectDialogProgress(detachDialog())).toHaveText('Success')
  await expect(detachRow()).toHaveText(['AppData', '', '', 'Success', 'The database was detached.'])
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'detach', dropConnections: true, updateStatistics: false, identity: { id: 7, created: '2026-01-02T03:04:05.000' } })
  expect((await stubCalls('actions.execute')).at(-1)).not.toHaveProperty('detachOffline')
  await expect(okButton(detachDialog())).toHaveCount(0)
  await expect(detachDialog().getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  // The database is gone: no word on its sessions or what closing them rolls back, and the boxes change nothing now.
  await expect(detachSessions()).toHaveCount(0)
  await expect(detachDialog().getByRole('note')).toHaveCount(0)
  await expect(detachDrop()).toBeDisabled()
  await expect(detachStatistics()).toBeDisabled()
  const detachedToast = toasts(page).filter({ hasText: 'AppData was detached.' })
  await expect(toastMessage(detachedToast)).toContainText('AppData was detached. Its 2 files stay on the server.')
  await page.screenshot({ path: resolve('artifacts', 'object-actions-detach-success-dark.png') })
  await page.keyboard.press('Enter')
  await expect(detachDialog()).toHaveCount(0)
  await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b/ })).toHaveCount(0)
  await application.evaluate(({ clipboard }) => clipboard.writeText(''))
  await detachedToast.getByRole('button', { name: 'Copy paths', exact: true }).click()
  await expect.poll(clipboard).toBe(filePaths.join('\n'))
  // Attached again (as another tool would): Refresh on Databases lists it once more for the checks below.
  await application.evaluate(() => { globalThis.variaStub.databases = ['AppData', ...globalThis.variaStub.databases.filter(name => name !== 'AppData')] })
  await expect(async () => {
    await chooseExplorerMenuItem(page, ['server-a', 'Databases'], 'Refresh')
    await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b/ })).toHaveCount(1, { timeout: 2000 })
  }).toPass()
  console.log('Object action checks: Tasks › Detach… lists the sessions and the files that stay, holds OK until Drop Connections, scripts SINGLE_USER and sp_detach_db, stays open on Success, removes AppData and toasts with Copy paths.')

  // Rename of a database (D3c): F2 reads the database first; another session is using it, so main's prompt asks (the test
  // answers Close Connections and Rename), and the rename closes connections. The tree, a query window on the database and its
  // Database Properties document follow the new name; renaming it back with no session asks nothing.
  // Billing is a name no database in the stub has (New Database made Sales, and the stub refuses a name in use, as the backend does).
  await chooseExplorerMenuItem(page, appData, 'Properties')
  await expect(openDocument(page, 'Database Properties - AppData')).toHaveCount(1)
  await chooseExplorerMenuItem(page, appData, 'New Query')
  await expect(queryDatabase(page)).toHaveValue('AppData')
  const asked = (await application.evaluate(() => globalThis.variaStub.prompts)).length
  await application.evaluate(() => { globalThis.variaStub.renameSessions = 1; globalThis.variaStub.answers.push(0) })
  await select(...appData)
  await page.keyboard.press('F2')
  await expect(renameBox(page)).toBeFocused()
  await expect(renameBox(page)).toHaveValue('AppData')
  await renameBox(page).fill('Billing')
  await page.keyboard.press('Enter')
  await expect(explorerTree(page).getByRole('treeitem', { name: /^Billing\b/ })).toHaveCount(1)
  expect((await application.evaluate(() => globalThis.variaStub.prompts)).slice(asked)).toEqual([{ title: 'Rename Database', message: '1 connection is using AppData. Close it and rename the database?',
    buttons: ['Close Connections and Rename', 'Rename When Free', 'Cancel'], defaultId: 0, cancelId: 2 }])
  // The rename's describe, then Database Properties reading the database again under its new name.
  expect((await stubCalls('actions.describe')).filter(call => call.dialog === 'renameDatabase').at(-1)).toMatchObject({ target: { kind: 'database', name: 'AppData' } })
  await expect.poll(async () => (await stubCalls('actions.describe')).at(-1)).toMatchObject({ dialog: 'databaseProperties', target: { kind: 'database', name: 'Billing' } })
  expect((await stubCalls('actions.execute')).at(-1)).toEqual({ action: 'rename', connectionId: expect.any(String), requestId: expect.any(String), target: { kind: 'database', name: 'AppData' },
    newName: 'Billing', closeConnections: true, identity: { id: 7, created: '2026-01-02T03:04:05.000' } })
  await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b/ })).toHaveCount(0)
  await expect(queryDatabase(page)).toHaveValue('Billing')
  await expect(openDocument(page, 'Database Properties - Billing')).toHaveCount(1)
  await expect(openDocument(page, 'Database Properties - AppData')).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-rename-database-dark.png') })
  // Back to AppData, which no other session uses: no prompt, and MODIFY NAME alone.
  await application.evaluate(() => { globalThis.variaStub.renameSessions = 0 })
  await select('server-a', 'Databases', 'Billing')
  await page.keyboard.press('F2')
  await expect(renameBox(page)).toBeFocused()
  await renameBox(page).fill('AppData')
  await page.keyboard.press('Enter')
  await expect(explorerTree(page).getByRole('treeitem', { name: /^AppData\b/ })).toHaveCount(1)
  await expect(openDocument(page, 'Database Properties - AppData')).toHaveCount(1)
  await expect(queryDatabase(page)).toHaveValue('AppData')
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'rename', target: { kind: 'database', name: 'Billing' }, newName: 'AppData', closeConnections: false })
  // In a narrow pane the box ends inside its row, so focusing it scrolls nothing sideways; a right-click on its schema opens
  // the box's own menu, and sends nothing. The name is wider than the box in every font: the text scrolls back as the menu
  // takes the focus, which leaves the menu open.
  const wideName = 'Lines with a name wider than the box'
  const explorerPane = explorerFooter(page).locator('..'), renamesSent = (await stubCalls('actions.execute')).length
  await explorerPane.evaluate(element => { element.style.width = '200px' })
  await expandExplorerPath(page, ...appData, 'Tables')
  await select(...tablesPath, 'dbo.Lines')
  await page.keyboard.press('F2')
  await expect(renameBox(page)).toBeFocused()
  expect(await renameBox(page).evaluate((input, part) => {
    const box = input.closest(part.explorerRename).getBoundingClientRect(), row = input.closest(part.explorerRow).getBoundingClientRect(), tree = input.closest(part.explorerTree)
    return { scrolled: tree.scrollLeft, inside: box.right <= row.right && box.right <= tree.getBoundingClientRect().left + tree.clientWidth, room: input.clientWidth > 20 }
  }, part)).toEqual({ scrolled: 0, inside: true, room: true })
  await renameBox(page).fill(wideName)
  await openRenameSchemaMenu(page, 'dbo.')
  await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(renameBox(page)).toBeFocused()
  await expect(renameBox(page)).toHaveValue(wideName)
  await page.keyboard.press('Escape')
  await expect(renameBox(page)).toHaveCount(0)
  expect((await stubCalls('actions.execute')).length).toBe(renamesSent)
  await explorerPane.evaluate(element => { element.style.width = '' })
  expect((await application.evaluate(() => globalThis.variaStub.prompts)).length).toBe(asked + 1)
  await selectOpenDocument(page, 'Database Properties - AppData')
  await closeDocumentButton(page, 'Database Properties - AppData').click()
  await expect(openDocument(page, 'Database Properties - AppData')).toHaveCount(0)
  await expect(explorerTree(page)).toHaveAttribute('aria-busy', 'false')
  console.log('Object action checks: F2 on a database another session uses asks before closing connections, then the tree, a query window and Database Properties follow the new name; with no session it renames at once.')

  // A database row's menu item. Databases may have just reloaded (after Database Properties' Apply, or a Delete), so the
  // helper presses until its row's own menu opens.
  const databaseItem = (path, item) => chooseExplorerMenuItem(page, path, item)

  // 6a. D3d: offline Archive's Delete Object says that its files stay on disk and counts the query window on it. Deleting it
  // drops it from Databases, a toast counts that window, and its Properties document turns orphan with only Close.
  const archive = ['server-a', 'Databases', 'Archive']
  const archiveProperties = () => documentFrame(page, 'Archive')
  const archiveTab = () => documentTab(page, 'Database Properties - Archive')
  await databaseItem(archive, 'Properties')
  await expect(archiveTab()).toHaveAttribute('aria-selected', 'true')
  const archiveTabsBefore = await tabs().count()
  await databaseItem(archive, 'New Query')
  await expect(tabs()).toHaveCount(archiveTabsBefore + 1)
  await databaseItem(archive, 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(objectDialogWarnings(dialog())).toHaveText([offlineWarning])
  await expect(dialog().getByText('1 query window uses this database.', { exact: true })).toBeVisible()
  await expect(objectDialogSessions(dialog())).toHaveCount(0)
  // An offline database has no connections to close: the option is greyed with its reason, and its label greys with it.
  const closeOption = () => dialog().getByLabel('Close existing connections', { exact: true })
  const historyOption = () => dialog().getByLabel('Delete backup and restore history information for databases', { exact: true })
  const labelColour = option => option.evaluate(input => getComputedStyle(input.closest('label')).color)
  await expect(closeOption()).toBeDisabled()
  await expect(closeOption()).toHaveAccessibleDescription('An offline database has no connections to close.')
  expect(await labelColour(closeOption())).not.toBe(await labelColour(historyOption()))
  await page.screenshot({ path: resolve('artifacts', 'object-actions-delete-offline-dark.png') })
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // OK names the database the dialog read, through preload and main's validation.
  expect((await stubCalls('actions.execute')).at(-1)).toMatchObject({ action: 'delete', target: { kind: 'database', name: 'Archive' }, closeConnections: false, deleteHistory: true,
    identity: { id: 9, created: '2026-01-02T03:04:05.000' } })
  await expect(explorerTree(page).locator(part.explorerLabel, { hasText: /^Archive$/ })).toHaveCount(0)
  await expect(toastMessage(toasts(page).filter({ hasText: 'Archive' }))).toHaveText('1 query window was using Archive.')
  await selectOpenDocument(page, 'Database Properties - Archive')
  await expect(documentBanner(archiveProperties())).toContainText('This database no longer exists on server-a.')
  await expect(documentBanner(archiveProperties()).getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0)
  await expect(documentState(archiveProperties())).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-properties-orphan-dark.png') })
  await documentBanner(archiveProperties()).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(openDocument(page, 'Database Properties - Archive')).toHaveCount(0)
  console.log('Object action checks: an offline database\'s Delete Object warns that its files stay, and deleting it leaves a toast for its query window and an orphaned Properties document with Close.')

  // 6. A database: SSMS's two options (backup history checked, Close existing connections not), the sessions using it and
  // how many hold a transaction that closing them rolls back, then a lost server leaves only Close, while New Login reconnects and
  // goes on. The right-click can
  // scroll AppData into view first. Chromium sends that scroll's event with a later frame, which must not close the menu:
  // on a Windows run it did, and the forced click on Delete selected the row under the closed menu instead.
  await openExplorerMenu(page, ...appData)
  await explorerTree(page).evaluate(tree => { tree.dispatchEvent(new Event('scroll')) })
  await expect(explorerMenu()).toBeVisible()
  await chooseExplorerMenuItem(page, appData, 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(historyOption()).toBeChecked()
  await expect(closeOption()).not.toBeChecked()
  // Eight sessions with long program and host names sit in a headed disclosure whose grid scrolls by itself, so the options
  // and what closing rolls back stay in view; the rollback note describes the option it is about.
  const rollback = '4 sessions have open transactions, which Close existing connections rolls back.'
  await expect(objectDialogSessionsToggle(dialog())).toHaveText('Sessions using AppData (23)')
  await expect(objectDialogSessionsToggle(dialog())).toHaveAttribute('aria-expanded', 'true')
  await expect(objectDialogSessions(dialog())).toHaveCount(8)
  await expect(objectDialogSessions(dialog()).first().getByRole('cell')).toHaveText(['61', /^Report Builder 1 p+$/, /^BUILD-1-h+$/, 'Yes'])
  await expect(dialog().getByText('More sessions are connected than are listed.', { exact: true })).toBeVisible()
  await expect(closeOption()).toHaveAccessibleDescription(rollback)
  /** Whether the option's box and the note under it show inside the page without scrolling it. */
  const optionsInView = () => objectDialogPage(dialog()).evaluate(area => {
    const shown = area.getBoundingClientRect(), close = [...area.querySelectorAll('label')].find(label => label.textContent === 'Close existing connections')
    const notes = [close, ...[...area.querySelectorAll('[id^="delete-object-"][id$="-note"]')]].map(element => element.getBoundingClientRect())
    return area.scrollTop === 0 && notes.length > 1 && notes.every(rect => rect.top >= shown.top && rect.bottom <= shown.bottom)
  })
  await expect.poll(optionsInView, 'Close existing connections and its notes show without scrolling the page').toBe(true)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-database-dark.png') })
  await objectDialogSessionsToggle(dialog()).click()
  await expect(objectDialogSessions(dialog())).toHaveCount(0)
  await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // On Managed Instance the option is greyed with its reason, and the note only counts the transactions it cannot roll back.
  await application.evaluate(() => { globalThis.variaStub.managed = true })
  await databaseItem(appData, 'Delete')
  await expect(objectDialogProgress(dialog())).toHaveText('Ready')
  await expect(closeOption()).toBeDisabled()
  await expect(closeOption()).toHaveAccessibleDescription('Managed Instance cannot set SINGLE_USER. 4 sessions have open transactions.')
  expect(await labelColour(closeOption())).not.toBe(await labelColour(historyOption()))
  await expect.poll(optionsInView, 'on Managed Instance too').toBe(true)
  await page.screenshot({ path: resolve('artifacts', 'object-actions-database-managed-dark.png') })
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('varia:backend-state', {
    status: 'restarting', generation: 1, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 }, retryInMs: 60000
  }))
  await expect(dialog().getByRole('alert')).toHaveText('The server was disconnected. Close this dialog, reconnect, and open it again.')
  await expect(objectDialogProgress(dialog())).toHaveText('Disconnected')
  await expect(objectDialogSessionsToggle(dialog())).toHaveCount(0)
  await expect(closeOption()).toHaveAccessibleDescription('Managed Instance cannot set SINGLE_USER.')
  await expect(dialog().getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await dialog().getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  // The backend is back: New Login on the reconnected server, then lost and reconnected from the dialog, which keeps the entries but
  // not the password.
  const backendReadyAgain = generation => application.evaluate(({ BrowserWindow }, value) => {
    globalThis.variaStub.generation = value
    BrowserWindow.getAllWindows()[0].webContents.send('varia:backend-state', { status: 'ready', generation: value, pid: 1, runtime: 'stub', platform: process.platform })
  }, generation)
  await backendReadyAgain(2)
  await chooseExplorerMenuItem(page, ['server-a'], 'Reconnect…')
  await expandExplorerPath(page, 'server-a', 'Security')
  await chooseExplorerMenuItem(page, ['server-a', 'Security'], ['New', 'Login…'])
  await expect(objectDialogProgress(loginDialog())).toHaveText('Ready')
  await loginDialog().getByRole('radio', { name: 'SQL Server authentication', exact: true }).check()
  await loginName().fill('kept_reader')
  await passwordField(loginDialog(), 'Password').fill(typed)
  const keptBox = await loginName().boundingBox()
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('varia:backend-state', {
    status: 'restarting', generation: 2, lost: { generation: 2, reason: 'crash', connections: 1, queries: 0 }, retryInMs: 60000
  }))
  const reconnect = loginDialog().getByRole('button', { name: 'Reconnect', exact: true })
  await expect(reconnect).toBeFocused()
  await expect(reconnect).toHaveAttribute('aria-disabled', 'true')
  expect(await loginName().boundingBox(), 'the message moves nothing in the form').toEqual(keptBox)
  await backendReadyAgain(3)
  await expect(reconnect).not.toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Enter')
  await expect(objectDialogProgress(loginDialog())).toHaveText('Ready')
  await expect(loginName()).toHaveValue('kept_reader')
  await expect(loginName()).toBeEnabled()
  await expect(passwordField(loginDialog(), 'Password')).toHaveValue('')
  // It asks for the password again, and typing goes there.
  await expect(passwordField(loginDialog(), 'Password')).toBeFocused()
  await loginDialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(loginDialog()).toHaveCount(0)
  console.log('Object action checks: a database\'s Delete Object offers SSMS\'s options with their defaults, and a lost server leaves only Close, or Reconnect in New Login.')

  expect(failures).toEqual([])
  console.log('Object action checks passed: menus, Select Top for views, inline Rename (a database\'s with its prompt), the Delete Object dialog with Script and errors, Database Properties, a login\'s Disable, Enable, Rename and Delete, database options, and a lost server.')
} catch (error) {
  await page?.screenshot({ path: resolve('artifacts', 'object-actions-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await application?.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  await application?.close().catch(() => application?.process()?.kill())
  await rm(profile, { recursive: true, force: true })
}
