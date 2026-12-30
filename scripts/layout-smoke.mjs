import { electron, expect } from './fixtures/smoke.mjs'
import { resizeOutputBy } from './fixtures/results-pane.mjs'
import { focusRingSides } from './fixtures/focus-ring.mjs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  aimGuide, backendReady, closePaneButton, dockEmpty, dockPopoutBack, editorText, emptyState, emptyStateDetail, emptyStateIcon, emptyStateTitle, layoutError, movePane, outputPane, outputSash, outputViews, outputPosition, editorSurface, closeDocumentButton, helpPage, toasts, pane as paneOf, paneMenuButton, paneTab,
  part, primaryAction, expectDialogSpacing, expectEditorShown, editorTextbox, editorScrollableAncestors } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'layout-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const preferencesPath = resolve(profile, 'workspace-layouts-v4.json')
const legacyPath = resolve(profile, 'workspace-layouts.json')
const preferences = async () => JSON.parse(await readFile(preferencesPath, 'utf8'))
// Upgrade a version 3 layout with Explorer on the right. Retain a valid saved layout alongside a damaged body.
const legacyPanel = (id, title, minimumWidth = 200, minimumHeight = 100) => ({ id, title, contentComponent: 'workbench', tabComponent: 'props.defaultTabComponent', renderer: 'always', minimumWidth, minimumHeight })
const legacyLayout = {
  grid: { width: 1200, height: 700, orientation: 'HORIZONTAL', root: { type: 'branch', size: 700, data: [
    { type: 'branch', size: 900, data: [{ type: 'leaf', size: 450, data: { id: '1', views: ['editor'], activeView: 'editor' } }, { type: 'leaf', size: 250, data: { id: '2', views: ['results', 'messages', 'plan'], activeView: 'results' } }] },
    { type: 'leaf', size: 300, data: { id: '3', views: ['explorer'], activeView: 'explorer' } }
  ] } },
  panels: { editor: legacyPanel('editor', 'Query editor', 320, 180), results: legacyPanel('results', 'Results'), messages: legacyPanel('messages', 'Messages'), plan: legacyPanel('plan', 'Execution plan'), explorer: legacyPanel('explorer', 'Object Explorer') }, activeGroup: '1'
}
const legacyBytes = JSON.stringify({ version: 3, current: legacyLayout, saved: [
  { id: randomUUID(), name: 'Legacy', layout: legacyLayout },
  { id: randomUUID(), name: 'Unreadable layout', layout: null }
] })
await writeFile(legacyPath, legacyBytes)
let application = await electron.launch(launchOptions)
let page
const watchdog = setTimeout(() => { console.error('Layout test exceeded its time limit.'); application.process().kill(); process.exitCode = 1 }, 360000)
async function dialogs(settings = {}) {
  await application.evaluate(({ dialog }, values) => {
    globalThis.layoutDialogs = { ...globalThis.layoutDialogs, ...values }
    dialog.showSaveDialog = async () => ({ canceled: !globalThis.layoutDialogs.savePath, filePath: globalThis.layoutDialogs.savePath })
    dialog.showOpenDialog = async () => ({ canceled: !globalThis.layoutDialogs.openPath, filePaths: globalThis.layoutDialogs.openPath ? [globalThis.layoutDialogs.openPath] : [] })
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  }, settings)
}
async function ready(editorVisible = true) {
  page = await application.firstWindow()
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  if (editorVisible) await expectEditorShown(page)
  else await expect(page.locator('.monaco-editor[role=code]')).toBeHidden()
  await expect(layoutError(page)).toHaveCount(0)
  await dialogs()
}
const pane = id => paneOf(page, id)
// The main window's place (window-state.ts), on launches that ask for it: the other launches above open at the default place.
const windowStatePath = resolve(profile, 'window-state.json')
const windowStateLaunch = { ...launchOptions, env: { ...env, VARIA_TEST_WINDOW_STATE: '1' } }
const mainBounds = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNormalBounds())
const placement = () => application.evaluate(() => globalThis.__variaWindowPlacement)
async function windowStateChecks() {
  // Saved on a monitor that is no longer connected: the window opens on a display, title bar reachable.
  await writeFile(windowStatePath, JSON.stringify({ version: 1, main: { x: -60000, y: -60000, width: 1100, height: 760, maximized: false } }))
  application = await electron.launch(windowStateLaunch)
  await ready()
  const moved = await placement()
  expect(['moved', 'sizeOnly']).toContain(moved.outcome)
  if (moved.outcome === 'moved') {
    const reachable = await application.evaluate(({ BrowserWindow, screen }) => {
      const bounds = BrowserWindow.getAllWindows()[0].getBounds()
      return screen.getAllDisplays().some(({ workArea: area }) => bounds.y >= area.y && bounds.y < area.y + area.height - 40 && Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x) >= 160)
    })
    expect(reachable).toBe(true)
  }
  // Moved and resized, then closed: the next launch opens there.
  await application.evaluate(({ BrowserWindow, screen }) => {
    const area = screen.getPrimaryDisplay().workArea
    BrowserWindow.getAllWindows()[0].setBounds({ x: area.x + 20, y: area.y + 20, width: Math.max(1024, Math.min(1100, area.width - 40)), height: Math.max(700, Math.min(760, area.height - 40)) })
  })
  const placed = await mainBounds()
  await application.close()
  expect(JSON.parse(await readFile(windowStatePath, 'utf8'))).toEqual({ version: 1, main: { ...placed, maximized: false } })
  application = await electron.launch(windowStateLaunch)
  await ready()
  const restored = await placement(), bounds = await mainBounds()
  if (restored.outcome === 'sizeOnly') expect([bounds.width, bounds.height]).toEqual([placed.width, placed.height])
  else { expect(restored.outcome).toBe('restored'); expect(bounds).toEqual(placed) }
  // Returning a popped-out SQL pane while SSIS Studio is active switches Main Window back to SQL Workbench (UI-532).
  // Switching back to SSIS Studio before quitting still verifies that a hidden SQL workspace flushes its redocked layout on exit.
  await movePane(page, 'explorer', 'right')
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  const [explorerWindow] = await Promise.all([
    application.waitForEvent('window', { timeout: 30000 }), movePane(page, 'explorer', 'window')
  ])
  await expect(paneOf(explorerWindow, 'explorer')).toBeVisible()
  await expect(pane('explorer')).toHaveCount(0)
  await expect.poll(async () => (await preferences()).current.windows?.flatMap(item => item.panes) ?? []).toContain('explorer')
  const studio = page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: 'SSIS Studio' })
  await studio.click()
  await expect(pane('editor')).toBeHidden()
  await dockPopoutBack(explorerWindow)
  await expect(studio).toHaveAttribute('aria-selected', 'false')
  await expect(pane('explorer')).toBeVisible()
  await expect(pane('editor')).toBeVisible()
  await studio.click()
  await expect(studio).toHaveAttribute('aria-selected', 'true')
  await expect(pane('editor')).toBeHidden()
  await application.close()
  const redocked = await preferences()
  expect(redocked.current.panels.explorer.id).toBe('explorer')
  expect(redocked.current.windows ?? []).toEqual([])

  // A corrupt window placement file is kept aside. The workspace layout still restores at the default place.
  await writeFile(windowStatePath, '{"version":1,"main":{"x":"left"}}')
  application = await electron.launch(windowStateLaunch)
  await ready()
  expect((await placement()).outcome).toBe('default')
  expect((await readdir(profile)).some(name => name.startsWith('window-state.json.invalid-'))).toBe(true)
  await expect(pane('explorer')).toBeVisible()
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  expect(application.windows()).toHaveLength(1)
  console.log('Layout checks: Object Explorer returns docked after moving it back and quitting from SSIS Studio.')
  console.log('Layout checks: the main window reopens where it was closed, a place on a missing monitor lands on a display, and a corrupt place opens at the default.')
}
async function text() { return editorText(page) }
async function typeSql(sql) {
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A'); await page.keyboard.insertText(sql)
  await expect.poll(text).toContain(sql.replaceAll(' ', '\u00a0'))
}
/** Keys reach the shown query with no click first; its text is as before afterwards. */
async function typesInQuery() {
  await expect(editorTextbox(page)).toBeFocused()
  const before = await text()
  await page.keyboard.type('99')
  await expect.poll(text).not.toBe(before)
  await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace')
  await expect.poll(text).toBe(before)
}
async function drag(locator, dx, dy) {
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y); await page.mouse.down()
  // Dockview starts the drag on the first move and measures from there: a 1 px nudge keeps the whole distance.
  await page.mouse.move(x + 1, y)
  await page.mouse.move(x + dx, y + dy, { steps: 5 }); await page.mouse.up()
}
async function manage() { await menu('layout.load'); await expect(page.getByRole('dialog', { name: 'Window layouts' })).toBeVisible() }
async function done() { await page.getByRole('button', { name: 'Done', exact: true }).click() }
async function menu(id) { await application.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(), id) }
async function windowPane(id) { await menu('window.' + id) }
const x = async id => (await pane(id).boundingBox()).x
try {
  await ready()
  expect(await x('explorer')).toBeGreaterThan(await x('editor'))
  await expect(outputPane(page)).toHaveCount(0)
  const report = () => toasts(page).filter({ hasText: 'workspace-layouts.json' })
  await expect(report()).toBeVisible()
  await expect(report().getByRole('button', { name: 'Results guide', exact: true })).toBeVisible()
  await report().getByRole('button', { name: 'Details', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Window layout upgrade', exact: true })
  await expect(details.getByRole('listitem')).toHaveText(['Unreadable layout'])
  await details.getByRole('button', { name: 'Results Guide', exact: true }).click()
  await expect(helpPage(page, 'Work with query results')).toBeVisible()
  await closeDocumentButton(page, 'Getting Started').click()
  await expectEditorShown(page)
  await expect.poll(async () => (await preferences()).pending).toBeUndefined()
  expect(await readFile(legacyPath, 'utf8')).toBe(legacyBytes)
  expect((await preferences()).version).toBe(4)
  expect((await preferences()).saved.map(layout => [layout.name, Object.keys(layout.layout.panels).sort()])).toEqual([['Legacy', ['editor', 'explorer']]])

  // An explicit request reveals an empty output. The split seed excludes the query bar and sash.
  await windowPane('messages')
  const output = outputPane(page), sash = outputSash(page)
  await expect(output).toBeVisible()
  await expect(outputViews(page)).toHaveCount(0)
  await expect(sash).toHaveAttribute('aria-orientation', 'horizontal')
  const fraction = async () => {
    const height = (await output.boundingBox()).height
    return height / (height + (await editorSurface(page).boundingBox()).height)
  }
  await expect.poll(fraction).toBeCloseTo(250 / 700, 2)
  await expect.poll(() => editorScrollableAncestors(page)).toEqual([])
  const originalHeight = (await output.boundingBox()).height
  await resizeOutputBy(output, 50)
  await expect.poll(async () => (await output.boundingBox()).height).toBeGreaterThan(originalHeight + 30)
  await sash.focus()
  await page.keyboard.press('Enter')
  await expect.poll(fraction).toBeCloseTo(0.34, 2)
  await page.keyboard.press('ArrowUp')
  await expect.poll(fraction).toBeGreaterThan(0.34)
  const resized = await fraction()
  await menu('layout.reset')
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  await expect.poll(fraction).toBeCloseTo(resized, 2)
  await expect.poll(() => editorScrollableAncestors(page)).toEqual([])
  await outputPosition(page).click()
  await expect(sash).toHaveAttribute('aria-orientation', 'vertical')
  await sash.focus()
  await page.keyboard.press('Home')
  await expect.poll(async () => Math.min((await output.boundingBox()).width, (await editorSurface(page).boundingBox()).width)).toBeCloseTo(240, -1)
  await page.keyboard.press('End')
  await expect.poll(async () => Math.min((await output.boundingBox()).width, (await editorSurface(page).boundingBox()).width)).toBeCloseTo(240, -1)
  await page.keyboard.press('Enter')
  await expect.poll(async () => Math.abs((await output.boundingBox()).width - (await editorSurface(page).boundingBox()).width)).toBeLessThanOrEqual(2)
  await outputPosition(page).click()
  await expect(sash).toHaveAttribute('aria-orientation', 'horizontal')
  await expect.poll(fraction).toBeCloseTo(resized, 2)
  console.log('Layout upgrade preserved the split and good layouts, reported the damaged layout, and opened the Results guide.')
  await expect(page.getByRole('menuitem', { name: 'Window', exact: true })).toBeVisible()
  for (const id of ['explorer', 'editor']) {
    await expect(paneTab(page, id)).toBeHidden()
    await expect(paneMenuButton(page, id)).toBeVisible()
  }
  await movePane(page, 'explorer', 'right')
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  await movePane(page, 'explorer', 'tab:editor')
  await expect(paneTab(page, 'editor')).toBeVisible()
  await expect(paneTab(page, 'explorer')).toBeVisible()
  await expect(pane('editor')).toBeHidden()
  await windowPane('results')
  await expect(output).toBeVisible()
  await expect(pane('explorer')).toBeHidden()
  await windowPane('explorer')
  await movePane(page, 'explorer', 'left')
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  await expect(paneTab(page, 'explorer')).toBeHidden()
  console.log('Layout checks: panels alone in a group hide their tabs and move through their ⋯ menus.')
  await typeSql('SELECT 42 AS preserved;')
  const typed = await text()
  await page.evaluate(() => { globalThis.layoutEditor = document.querySelector('.monaco-editor[role=code]') })
  const originalWidth = (await pane('explorer').boundingBox()).width
  const vertical = page.locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash.dv-enabled').first()
  await drag(vertical, 90, 0)
  await expect.poll(async () => (await pane('explorer').boundingBox()).width).toBeGreaterThan(originalWidth + 60)
  const resizedWidth = (await pane('explorer').boundingBox()).width

  await manage()
  const layoutDialog = page.getByRole('dialog', { name: 'Window layouts' })
  await expectDialogSpacing(layoutDialog)
  const layoutBox = await layoutDialog.boundingBox()
  await page.getByLabel('Layout Name', { exact: true }).fill('Analysis')
  const sashBox = await vertical.boundingBox()
  expect(await page.evaluate(({ x, y, backdrop }) => !!document.elementFromPoint(x, y)?.closest(backdrop), { x: sashBox.x + sashBox.width / 2, y: sashBox.y + sashBox.height / 2, backdrop: part.modalBackdrop })).toBe(true)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Layout saved.')
  // From the button too: it keeps the keyboard while the layout is saved, and the dialog never takes it.
  await page.evaluate(() => { globalThis.layoutFocus = []; document.addEventListener('focusin', event => globalThis.layoutFocus.push(event.target.getAttribute('role') ?? event.target.textContent), true) })
  const saveLayout = layoutDialog.getByRole('button', { name: 'Save Layout', exact: true })
  await saveLayout.focus()
  await page.keyboard.press('Enter')
  await expect(layoutDialog.getByRole('status')).toContainText('Layout saved.')
  await expect(saveLayout).toBeFocused()
  expect(await page.evaluate(() => globalThis.layoutFocus)).toEqual(['Save Layout'])
  // The name is now a saved one and the outcome shows; neither note moves a control.
  await expect(layoutDialog).toContainText('Saving replaces the layout with this name.')
  expect(await layoutDialog.boundingBox()).toEqual(layoutBox)
  const exportedPath = resolve('artifacts', 'analysis.varia-layout.json')
  await dialogs({ savePath: exportedPath })
  await page.getByRole('button', { name: 'Export Current Layout…', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('exported')
  const exported = JSON.parse(await readFile(exportedPath, 'utf8'))
  expect(exported.kind).toBe('varia-workspace-layout')
  expect(JSON.stringify(exported)).not.toContain('SELECT 42')
  expect(exported.version).toBe(4)
  expect(Object.keys(exported.layout.panels).sort()).toEqual(['editor', 'explorer'])
  // Which tabs hide follows Window › Panel Tabs, not the layout.
  expect(JSON.stringify(exported)).not.toContain('hideHeader')
  await done()
  console.log('Layout checks: splitter resizing, named save, and export passed.')

  // Dragging a panel by its tab needs the tab: Window › Panel Tabs shows it, and stays on for the rest of the suite.
  await menu('window.togglePanelTabs')
  await expect(paneTab(page, 'explorer')).toBeVisible()
  await expect.poll(() => application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('window.togglePanelTabs').checked)).toBe(true)
  // Either tab's focus ring closes on every side: one of them is at the divider between the two panels.
  for (const name of ['Object Explorer', 'Query Editor']) {
    const tab = page.getByRole('tab', { name, exact: true })
    await page.keyboard.press('Shift')
    await tab.focus()
    await expect.poll(() => focusRingSides(page, tab), { message: `the ring of the ${name} tab` }).toEqual({ left: 1, right: 1, top: 1, bottom: 1 })
  }
  await editorTextbox(page).focus()
  const explorerWidth = async () => (await pane('explorer').boundingBox())?.width
  // A tab let go on its own header, or the editor's outside the window, which it cannot leave, moves nothing and resizes nothing.
  const paneWidths = async () => [await explorerWidth(), (await pane('editor').boundingBox()).width]
  const widths = await paneWidths()
  for (const [id, to] of [['explorer', tab => [tab.x + 40, tab.y + tab.height / 2]], ['editor', tab => [tab.x + 40, tab.y + tab.height / 2]], ['editor', tab => [tab.x + 40, -40]]]) {
    const tab = await paneTab(page, id).boundingBox()
    await page.mouse.move(tab.x + 20, tab.y + tab.height / 2); await page.mouse.down()
    await page.mouse.move(...to(tab), { steps: 6 })
    await expect(page.locator(part.tabGhost)).toHaveCount(1)
    await page.mouse.up()
    await expect(page.locator(part.tabGhost)).toHaveCount(0)
    // Dockview and the guides finish a drop over the next frames.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(await paneWidths(), `the ${id} tab let go at ${to(tab)}`).toEqual(widths)
  }
  // A panel closed and opened again, or docked elsewhere and back, keeps its width and leaves the rest to the editor.
  await closePaneButton(page, 'explorer').click()
  await expect(pane('explorer')).toBeHidden()
  await windowPane('explorer')
  await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
  for (const side of ['right', 'bottom', 'left']) {
    await movePane(page, 'explorer', side)
    if (side === 'bottom') await expect.poll(explorerWidth).toBeGreaterThan(resizedWidth * 2)
    else await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
    // Its menu had the keyboard: the panel keeps it where it goes.
    await expect(pane('explorer').locator(':focus')).toHaveCount(1)
  }
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  // So does one that was tabbed with the editor, or that had the whole window to itself once the editor closed.
  await movePane(page, 'explorer', 'tab:editor')
  await expect(pane('editor')).toBeHidden()
  await expect(pane('explorer').locator(':focus')).toHaveCount(1)
  await movePane(page, 'explorer', 'left')
  await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
  await closePaneButton(page, 'editor').click()
  await expect.poll(explorerWidth).toBeGreaterThan(resizedWidth * 2)
  await closePaneButton(page, 'explorer').click()
  await expect(pane('explorer')).toBeHidden()
  await windowPane('results')
  await expect(pane('editor')).toBeVisible()
  await windowPane('explorer')
  await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  console.log('Layout checks: a panel keeps its width when it closes and opens, docks elsewhere and back, or was tabbed or alone.')
  // The keyboard stays with a panel that shows, as panels close and open: no key is lost and none needs a click first.
  const connectButton = pane('explorer').getByRole('button', { name: 'Connect to server', exact: true })
  await windowPane('explorer')
  await expect(connectButton).toBeFocused()
  await closePaneButton(page, 'explorer').click()
  await typesInQuery()
  await windowPane('explorer')
  await closePaneButton(page, 'editor').click()
  await expect(connectButton).toBeFocused()
  await windowPane('editor')
  await typesInQuery()
  await closePaneButton(page, 'explorer').click()
  await closePaneButton(page, 'editor').click()
  await expect(emptyState(dockEmpty(page)).getByRole('button', { name: 'Open Query Editor', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await typesInQuery()
  await windowPane('explorer')
  await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  console.log('Layout checks: closing and opening panels leaves the keyboard in one that shows, or on the empty workspace\'s button.')
  // Real pointer docking, followed by a keyboard-accessible move action.
  await aimGuide(paneTab(page, 'explorer'), pane('editor'), 'right')
  await page.screenshot({ path: resolve('artifacts', 'docking-guides.png') })
  // The compass shows and gives the panel the width it keeps, not half of the editor.
  await expect.poll(async () => (await page.locator(part.dockingPreview).filter({ visible: true }).boundingBox()).width).toBeCloseTo(resizedWidth, 0)
  // Dockview's own highlight, there but half of the editor wide, does not show with it.
  await expect(page.locator(part.dropHighlight)).toHaveCount(1)
  await expect(page.locator(part.dropHighlight)).toBeHidden()
  await page.mouse.up()
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  await expect.poll(explorerWidth).toBeCloseTo(resizedWidth, 0)
  await expect(page.locator(part.dockingGuides)).toBeHidden()
  console.log('Layout checks: pointer docking passed.')

  await manage()
  const malformedPath = resolve('artifacts', 'invalid.varia-layout.json')
  await writeFile(malformedPath, JSON.stringify({ ...exported, layout: { ...exported.layout, popoutGroups: [{ url: 'https://example.com' }] } }))
  await dialogs({ openPath: malformedPath })
  await page.getByRole('button', { name: 'Import Layout…', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Invalid or unsupported')
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  await dialogs({ openPath: exportedPath })
  await page.getByRole('button', { name: 'Import Layout…', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('imported')
  await expect(output).toBeVisible()
  await expect.poll(async () => await x('explorer') < await x('editor')).toBe(true)
  await expect.poll(async () => (await pane('explorer').boundingBox()).width).toBeCloseTo(resizedWidth, 0)
  await done()
  console.log('Layout checks: import and invalid-file recovery passed.')

  await aimGuide(paneTab(page, 'explorer'), pane('editor'), 'center')
  await page.mouse.up()
  await expect.poll(() => page.locator('.dv-groupview').filter({ has: paneTab(page, 'explorer') }).locator(paneTab(page, 'editor')).count()).toBe(1)
  await manage()
  await expect(page.getByLabel('Saved Layouts', { exact: true })).toBeFocused()
  await expect(page.getByLabel('Layout Name', { exact: true })).toHaveValue('')
  await page.getByLabel('Saved Layouts', { exact: true }).selectOption({ label: 'Analysis' })
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Layout loaded.')
  await done()
  await expect(pane('explorer')).toBeVisible()
  expect(await page.evaluate(() => globalThis.layoutEditor === document.querySelector('.monaco-editor[role=code]'))).toBe(true)
  expect(await text()).toBe(typed)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('edit.undo').click())
  await expect.poll(text).not.toBe(typed)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('edit.redo').click())
  await expect.poll(text).toBe(typed)
  const selectionRules = await page.evaluate(part => ({
    tabs: getComputedStyle(document.querySelector(part.documentTabs + ' ' + part.tabName)).userSelect,
    heading: getComputedStyle(document.querySelector(part.explorerToolbar)).userSelect,
    status: getComputedStyle(document.querySelector(part.statusBar)).userSelect,
    editor: getComputedStyle(document.querySelector('.monaco-editor[role=code]')).userSelect
  }), part)
  expect(selectionRules).toEqual({ tabs: 'none', heading: 'none', status: 'none', editor: 'text' })
  // Explicit output navigation should reopen a closed editor with its query and undo history intact.
  await closePaneButton(page, 'editor').click()
  await expect(pane('editor')).toBeHidden()
  await expect(output).toHaveCount(0)
  await windowPane('results')
  await expect(pane('editor')).toBeVisible()
  await expect(output).toBeVisible()
  await editorTextbox(page).focus()
  expect(await page.evaluate(() => globalThis.layoutEditor === document.querySelector('.monaco-editor[role=code]'))).toBe(true)
  expect(await text()).toBe(typed)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('edit.undo').click())
  await expect.poll(text).not.toBe(typed)
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('edit.redo').click())
  await expect.poll(text).toBe(typed)
  await expect(paneTab(page, 'explorer').locator('[title^="Drag to dock"]')).toHaveAttribute('title', 'Drag to dock')
  // Outer cells split the entire workspace, not just the hovered destination.
  await aimGuide(paneTab(page, 'explorer'), pane('editor'), 'left', 'workspace')
  await page.mouse.up()
  // Relative to the workspace rather than a pixel height: Windows shrinks the window to fit small displays (1024x768 on CI).
  await expect.poll(async () => (await page.locator(part.workbench).boundingBox()).height - (await pane('explorer').boundingBox()).height).toBeLessThan(40)
  await expect(layoutError(page)).toHaveCount(0)
  await expect.poll(() => editorScrollableAncestors(page)).toEqual([])
  console.log('Layout checks: tab grouping, named load, and Monaco undo preservation passed.')
  await movePane(page, 'explorer', 'right')
  await manage(); await page.getByLabel('Layout Name', { exact: true }).fill('Split analysis')
  await page.getByRole('button', { name: 'Save Layout', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Layout saved.')
  await done()
  await page.screenshot({ path: resolve('artifacts', 'docked-workspace.png') })
  await application.close()
  const remembered = await preferences()
  expect(remembered.current.floatingGroups).toBeUndefined()
  expect(remembered.version).toBe(4)
  expect(await readFile(legacyPath, 'utf8')).toBe(legacyBytes)
  expect(remembered.saved.map(layout => layout.name)).toEqual(['Legacy', 'Analysis', 'Split analysis'])
  expect(JSON.stringify(remembered)).not.toContain('SELECT 42')
  console.log('Layout checks: normal exit flushed current and named layouts.')

  application = await electron.launch(launchOptions)
  await ready()
  await expect(page.locator('.dv-floating-titlebar')).toHaveCount(0)
  expect(await x('explorer')).toBeGreaterThan(await x('editor'))
  await expect(report()).toHaveCount(0)
  await expect(outputPane(page)).toHaveCount(0)
  await manage()
  expect(await page.getByLabel('Saved Layouts', { exact: true }).locator('option').allTextContents()).toEqual(['Choose a layout', 'Legacy', 'Analysis', 'Split analysis'])
  await page.getByRole('button', { name: 'Reset Window Layout', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Default layout restored.')
  await done()
  await expect(page.locator('.dv-floating-titlebar')).toHaveCount(0)
  expect(await x('explorer')).toBeLessThan(await x('editor'))
  await expect(outputPane(page)).toHaveCount(0)
  await expect(layoutError(page)).toHaveCount(0)
  // Legacy floatingGroups in an imported layout fold into the docked grid with zero quarantine or alert.
  const legacyFloatingLayout = { ...exported, version: 3, layout: structuredClone(legacyLayout) }
  const removeResultsFromOutput = node => {
    if (node.type === 'leaf' && node.data?.views?.includes('results')) {
      node.data.views = node.data.views.filter(view => view !== 'results')
      if (node.data.activeView === 'results') node.data.activeView = node.data.views[0]
    } else if (Array.isArray(node.data)) node.data.forEach(removeResultsFromOutput)
  }
  removeResultsFromOutput(legacyFloatingLayout.layout.grid.root)
  legacyFloatingLayout.layout.floatingGroups = [{ data: { id: 'legacy-fg', views: ['results'], activeView: 'results' }, position: { left: 120, top: 80, width: 420, height: 280 } }]
  const legacyFloatingPath = resolve('artifacts', 'legacy-floating.varia-layout.json')
  await writeFile(legacyFloatingPath, JSON.stringify(legacyFloatingLayout))
  await manage()
  await dialogs({ openPath: legacyFloatingPath })
  await page.getByRole('button', { name: 'Import Layout…', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('imported')
  await done()
  await expect(page.locator('.dv-floating-titlebar')).toHaveCount(0)
  await expect(pane('editor')).toBeVisible()
  await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
  await expect(outputPane(page)).toHaveCount(0)
  await expect(layoutError(page)).toHaveCount(0)
  // The keyboard goes to the query that shows again, from the dialog and from the menu.
  const closeBoth = async () => {
    for (const id of ['explorer', 'editor']) await closePaneButton(page, id).click()
    await expect(emptyState(dockEmpty(page)).getByRole('button', { name: 'Open Query Editor', exact: true })).toBeFocused()
  }
  await closeBoth()
  await manage()
  await page.getByRole('button', { name: 'Reset Window Layout', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Default layout restored.')
  await done()
  await expect(editorTextbox(page)).toBeFocused()
  await closeBoth()
  await menu('layout.reset')
  await expect(editorTextbox(page)).toBeFocused()
  console.log('Layout checks: docked split layouts persist across restarts, and legacy floatingGroups fold into the grid on import.')
  // A window-level release or interrupted workspace drag must restore the nested editor's pointer input.
  for (const signal of ['pointerup', 'pointercancel', 'blur', 'Escape', 'missed-release']) {
    const before = [await x('explorer'), await x('editor')]
    await aimGuide(paneTab(page, 'explorer'), pane('editor'), 'right')
    await expect(page.locator(part.editorArea)).toHaveCSS('pointer-events', 'none')
    const box = await page.locator(part.activeDockingGuideCell).boundingBox()
    if (signal === 'Escape') await page.keyboard.press('Escape')
    else await page.evaluate(({ signal, x, y }) => {
      if (signal === 'blur') window.dispatchEvent(new Event('blur'))
      else window.dispatchEvent(new PointerEvent(signal === 'missed-release' ? 'pointermove' : signal, { pointerId: 1, clientX: x, clientY: y, buttons: 0 }))
    }, { signal, x: box.x + box.width / 2, y: box.y + box.height / 2 })
    await expect(page.locator(part.editorArea)).toHaveCSS('pointer-events', 'auto')
    await expect(page.locator(part.dockingGuides).filter({ visible: true })).toHaveCount(0)
    await page.mouse.up()
    await expect(page.locator('.dv-drop-target-dropzone').filter({ visible: true })).toHaveCount(0)
    if (signal === 'pointerup') await expect.poll(async () => await x('explorer') > await x('editor')).toBe(true)
    else expect([await x('explorer'), await x('editor')]).toEqual(before)
  }
  console.log('Layout checks: window releases, pointer cancellation, blur, Escape, and missed releases restore editor input without a later click.')
  // Closing every panel is a valid, persisted layout; Window can recover each one.
  for (const id of ['explorer', 'editor']) {
    await closePaneButton(page, id).click()
    await expect(pane(id)).toBeHidden()
  }
  await manage(); await page.getByLabel('Layout Name', { exact: true }).fill('Closed panels')
  await page.getByRole('button', { name: 'Save Layout', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Layout saved.')
  await done(); await application.close()
  expect((await preferences()).current.panels).toEqual({})
  application = await electron.launch(launchOptions)
  await ready(false)
  await expect(page.getByText('All panels are closed', { exact: true })).toBeVisible()
  // The closed-panels view offers both panels with outlined actions.
  const closedPanels = emptyState(dockEmpty(page))
  await expect(emptyStateIcon(closedPanels)).toHaveAttribute('data-icon', 'layout')
  await expect(emptyStateTitle(closedPanels)).toHaveText('All panels are closed')
  await expect(emptyStateDetail(closedPanels)).toHaveText('Open a panel from the Window menu.')
  await expect(closedPanels.getByRole('button', { name: 'Open Query Editor', exact: true })).toBeVisible()
  await expect(closedPanels.getByRole('button', { name: 'Open Object Explorer', exact: true })).toBeVisible()
  await expect(primaryAction(closedPanels)).toHaveCount(0)
  await expect(closedPanels).toHaveCSS('justify-content', 'center')
  // The SQL layout store caches its first read. Hold its IPC reply across this reload instead of delaying disk I/O.
  // Until the reply reaches the renderer the closed-panels state must stay hidden and Window choices must queue.
  const layoutReply = await page.evaluate(() => window.varia.loadLayouts())
  expect(layoutReply.ok).toBe(true)
  await application.evaluate(({ ipcMain }, reply) => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const state = globalThis.variaLayoutRead = { held: false, commandsReady: false, release }
    ipcMain.on('varia:commands-ready', (_event, value) => { state.commandsReady = value === true })
    ipcMain.removeHandler('varia:layouts-load')
    ipcMain.handle('varia:layouts-load', async () => {
      state.held = true
      await gate
      return reply
    })
  }, layoutReply)
  await page.reload()
  await expect.poll(() => application.evaluate(() => [globalThis.variaLayoutRead.held, globalThis.variaLayoutRead.commandsReady])).toEqual([true, true])
  await expect(page.getByText('All panels are closed', { exact: true })).toHaveCount(0)
  await windowPane('explorer')
  await expect(pane('explorer')).toBeHidden()
  await application.evaluate(() => globalThis.variaLayoutRead.release())
  await expect(pane('explorer')).toBeVisible()
  await expect(layoutError(page)).toHaveCount(0)
  await expect(pane('editor')).toBeHidden()
  await windowPane('editor')
  await expect(pane('editor')).toBeVisible()
  await expect(outputPane(page)).toHaveCount(0)
  await expect(layoutError(page)).toHaveCount(0)
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 700))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)
  await expect.poll(async () => Math.round((await pane('explorer').boundingBox()).width + (await pane('editor').boundingBox()).width)).toBe(1024)
  const compactWidth = (await pane('explorer').boundingBox()).width
  await drag(page.locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash.dv-enabled').first(), 50, 0)
  await expect.poll(async () => (await pane('explorer').boundingBox()).width).toBeGreaterThan(compactWidth + 30)
  await expect.poll(() => page.locator(part.explorerPane).evaluate(element => element.clientWidth === element.parentElement.clientWidth)).toBe(true)
  await page.screenshot({ path: resolve('artifacts', 'default-dock-layout.png') })
  await application.close()
  await windowStateChecks()
  console.log('Layout checks passed: splitters, nine-cell docking guides and previews, local/whole-workspace splits, tab drops, close/reopen without losing Monaco undo, named layouts, docked split persistence, file round trips, legacy floating-layout import and invalid import recovery, closed-panel and empty-workspace restart persistence, Window recovery, selection rules, and reset.')
} catch (error) {
  if (page) {
    await page.screenshot({ path: resolve('artifacts', 'layout-failure.png') }).catch(() => {})
    console.log(await page.locator('[role="alert"]').allTextContents().catch(() => []))
  }
  throw error
} finally { clearTimeout(watchdog); await dialogs().catch(() => {}); await application.close().catch(() => {}); await rm(profile, { recursive: true, force: true }) }
