import { electron, expect } from './fixtures/smoke.mjs'
import { enlargeOutput } from './fixtures/results-pane.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expandExplorerPath, explorerRow, explorerTree, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { dialogLifecycle, longRunRefusals, rendererWatchdog } from './fixtures/dialog-lifecycle.mjs'
import { sessionPrompts } from './fixtures/session-prompts.mjs'
import { activeDocumentName, activeMenuItem, closeWithoutSaving, unsavedDocuments, anyResultGrid, resultGrid, backendReady, banner, clickToClose, connectDialogWindow, dialogClosed, documentTabFullyShown, documentTabs, documentTabSlots, pressToClose, slotTab, editorFindWidget, editorText as editorTextOf, editorViewLines, errorMessages, explorerName, gridCell, gridPart, matching, memoryBreakdown, memoryIndicator, menuItemNames, messages as messagesOf, notificationBell, notificationCount, openMenus as openMenusOf, outputPane, outputView, paneMenuButton, paneTab, part, queryDatabase, queryServer, quickInput, quickInputActive, quickInputRows, searchBox, serverRows, statusBar, statusBell, submitConnect, titleBar, titleBarOverlaps, toastStack, toolbarButton, warningBanner, expectEditorShown, editorTextbox } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'

const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
if (process.env.VARIA_TEST_SQL_SERVER && liveUser && process.env.VARIA_TEST_SQL_PASSWORD === undefined) throw new Error('VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.')
await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'menus-profile-'))
// The suite sends the window synthetic focus events with a saved query open; the external-change check each one starts
// 500 ms later holds the document lock, and a menu item chosen then (New Query needs !documentBusy) was refused.
await writeFile(join(profile, 'settings.json'), JSON.stringify({ version: 1, values: { 'environment.documents.detectExternalChanges': false, 'queryResults.grid.layout': 'stacked' } }))
const control = await mkdtemp(resolve('artifacts', 'menus-backend-'))
const liveEnv = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete liveEnv.ELECTRON_RUN_AS_NODE
// The fake backend (tests/fixtures/backend.mjs, workbench mode) stands in for a server with AppData and dbo.Orders: its
// scripts return stored results that the results worker reads as pages, as the real backend's do. The live step uses
// the real backend.
const env = { ...liveEnv, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const appearanceFile = join(profile, 'appearance.json'), savedPath = join(profile, 'menus-saved.sql')
let application
let page
let lastNativeInput
const failures = []
const watchdog = setTimeout(() => { console.error('Menus suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 540000)

const menubar = () => page.getByRole('menubar', { name: 'Application menu' })
const menubarItem = name => menubar().getByRole('menuitem', { name, exact: true })
const menu = name => page.getByRole('menu', { name, exact: true })
const openMenus = () => openMenusOf(page)
const textbox = () => editorTextbox(page)
const editorText = () => editorTextOf(page)
const tabs = () => documentTabs(page).getByRole('tab')
const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText())
// Linux: Chromium pastes the X11/Wayland PRIMARY selection on a middle-click, a clipboard read outside the gated Paste role.
const primarySelection = process.platform === 'linux'
// Read back, so a session where PRIMARY cannot be written fails instead of passing with nothing to paste.
const setPrimary = async text => {
  await application.evaluate(({ clipboard }, value) => clipboard.writeText(value, 'selection'), text)
  expect(await application.evaluate(({ clipboard }) => clipboard.readText('selection'))).toBe(text)
}
/**
 * Middle-clicks `locator` (or runs `press` on its box) and reports the paste events the page saw (with the text they could
 * read), each middle-button pointerup, mouseup and pointermove as it bubbled out (" open" if nothing cancelled it, so
 * Blink would paste), and the auxclicks.
 */
const middleClick = async (locator, press) => {
  const view = locator.page()
  await view.evaluate(() => {
    const seen = window.__variaMiddleClick ??= { pastes: [], releases: [], auxclicks: 0 }
    if (!seen.listening) {
      seen.listening = true
      window.addEventListener('paste', event => seen.pastes.push(event.clipboardData?.getData('text/plain') ?? ''), true)
      for (const type of ['pointerup', 'mouseup', 'pointermove']) window.addEventListener(type, event => { if (event.button === 1) seen.releases.push(type + (event.defaultPrevented ? '' : ' open')) })
      window.addEventListener('auxclick', event => { if (event.button === 1) seen.auxclicks++ }, true)
    }
    Object.assign(seen, { pastes: [], releases: [], auxclicks: 0 })
  })
  // Blink pastes PRIMARY while it handles the release, which the click awaits.
  if (press) await press(await locator.boundingBox())
  else await locator.click({ button: 'middle' })
  return view.evaluate(() => { const { pastes, releases, auxclicks } = window.__variaMiddleClick; return { pastes, releases, auxclicks } })
}
const zoomLevel = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel())
const variable = key => page.evaluate(name => getComputedStyle(document.documentElement).getPropertyValue(name).trim(), '--varia-' + key.replaceAll('.', '-'))
// expect.poll does not retry a callback that throws, and appearance.json appears only after the first choice.
const appearance = () => readFile(appearanceFile, 'utf8').catch(() => null)
const nativeItem = id => application.evaluate(({ Menu }, itemId) => {
  const item = Menu.getApplicationMenu().getMenuItemById(itemId)
  return item ? { checked: item.checked, enabled: item.enabled } : null
}, id)
async function nativeKey(keyCode, modifiers = []) {
  const target = await application.browserWindow(page)
  try {
    lastNativeInput = { windowId: await target.evaluate(window => window.id), keyCode, modifiers }
    // Electron requires the containing BrowserWindow to be focused; DOM focus alone does not admit native input.
    await target.evaluate(window => { if (!window.isVisible()) window.show(); window.focus(); window.webContents.focus() })
    await expect.poll(() => target.evaluate(window => window.isFocused() && window.webContents.isFocused()), 'the native input window has keyboard focus').toBe(true)
    const admitted = await target.evaluate((window, key) => {
      const focused = window.isFocused(), contentsFocused = window.webContents.isFocused()
      if (!focused || !contentsFocused) throw new Error('The native input window lost keyboard focus before injection.')
      window.webContents.sendInputEvent({ type: 'keyDown', ...key })
      window.webContents.sendInputEvent({ type: 'keyUp', ...key })
      return { focused, contentsFocused }
    }, { keyCode, modifiers })
    Object.assign(lastNativeInput, admitted)
  } finally { await target.dispose() }
}
async function typeSql(sql) {
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  await expect.poll(editorText).toContain(sql.replaceAll(' ', ' '))
}
/** Shelf scrolling follows tab focus; entering from the editor reveals an inactive tab without choosing it. */
async function revealQueryTab(tab) {
  await textbox().focus()
  await tab.evaluate(element => element.focus({ preventScroll: true }))
  await expect(tab).toBeFocused()
  await expect.poll(() => documentTabFullyShown(tab)).toBe(true)
}
/** Opens a title-bar menu with the mouse and clicks an item, as a user would. */
async function choose(name, label, role = 'menuitem') {
  await menubarItem(name).click()
  await menu(name).getByRole(role, { name: label, exact: true }).click()
  await expect(openMenus()).toHaveCount(0)
}
/** Waits two animation frames, by which Dockview and Monaco have laid out a change of size. */
const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
/**
 * Makes a choice that zooms the page and waits until the page has seen the new zoom: its resize event comes up to a few
 * hundred milliseconds after main reports the new level, closes any menu open by then, and moves every item.
 */
async function rezoom(name, label) {
  await page.evaluate(() => { window.variaResized = new Promise(resolve => addEventListener('resize', () => resolve(), { once: true })) })
  await choose(name, label)
  await page.evaluate(() => window.variaResized)
  await settle()
}
const exit = process.platform === 'win32' ? { label: 'Exit', key: 'Alt+F4' } : { label: 'Quit', key: 'Ctrl+Q' }
/** The fake backend's requests of one method since the last `forgetCalls`, oldest first (their params). */
const calls = async method => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method).map(call => call.params)
const forgetCalls = () => writeFile(join(control, 'calls.jsonl'), '')
/** Makes Object Explorer's tree three rows tall and scrolls it to the top, as a mouse wheel would, so its selected row is out of view. */
async function scrollSelectionAway() {
  await page.evaluate(() => { const tree = document.querySelector('[data-explorer-tree]'); tree.style.flex = '0 0 66px'; tree.scrollTop = 0 })
  await expect.poll(() => page.evaluate(() => {
    const tree = document.querySelector('[data-explorer-tree]'), row = document.getElementById(tree.getAttribute('aria-activedescendant'))
    return tree.scrollTop === 0 && row.getBoundingClientRect().top >= tree.getBoundingClientRect().bottom
  })).toBe(true)
}
const restoreTree = () => page.evaluate(() => { document.querySelector('[data-explorer-tree]').style.flex = '' })

try {
  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  await application.evaluate(({ dialog }) => {
    globalThis.variaReloadPrompts = 0
    // A reload would ask first (unsaved queries); count the question and cancel it, so a reload attempt shows up.
    // Unsaved queries make a normal exit ask first; answer Don't Save.
    dialog.showMessageBox = async (_window, options) => {
      if (options.title === 'Reload workbench') globalThis.variaReloadPrompts++
      return { response: 1, checkboxChecked: false }
    }
  })

  // 1. The menubar by mouse: a click opens a themed menu below its button, hovering another button switches menus, and
  // choosing an item runs it with focus back where it was.
  await textbox().focus()
  await menubarItem('File').click()
  const newQuery = menu('File').getByRole('menuitem', { name: 'New Query', exact: true })
  await expect(newQuery).toBeVisible()
  await expect(newQuery).toContainText('Ctrl+N')
  await expect(newQuery).toHaveAttribute('aria-keyshortcuts', 'Control+N')
  await expect(menubarItem('File')).toHaveAttribute('aria-expanded', 'true')
  await expect(menu('File').getByRole('menuitem').last()).toHaveText(exit.label + exit.key)
  await expect(menubar()).toHaveAttribute('data-mnemonics', 'hidden')
  const fileButton = await menubarItem('File').boundingBox(), fileMenu = await menu('File').boundingBox()
  expect(fileMenu.y).toBeGreaterThanOrEqual(fileButton.y + fileButton.height - 1)
  expect(Math.abs(fileMenu.x - fileButton.x)).toBeLessThanOrEqual(1)
  expect(await menu('File').evaluate(element => getComputedStyle(element).backgroundColor)).toBe(await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('div'))
    probe.style.background = 'var(--varia-menu-background)'
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  }))
  await page.screenshot({ path: resolve('artifacts', 'menus-file-dark.png') })
  await menubarItem('Edit').hover()
  await expect(menu('Edit')).toBeVisible()
  await expect(menu('File')).toHaveCount(0)
  await menubarItem('File').hover()
  await menu('File').getByRole('menuitem', { name: 'New Query', exact: true }).click()
  await expect(tabs()).toHaveCount(2)
  await expect(openMenus()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  // A disabled item does nothing and the menu stays open; clicking its button again closes it, and focus never moved.
  await menubarItem('Query').click()
  await menu('Query').getByRole('menuitem', { name: 'Cancel Executing Query', exact: true }).click({ force: true })
  await expect(menu('Query')).toBeVisible()
  await menubarItem('Query').click()
  await expect(openMenus()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  // The backend segment is inert; the status bar's centre can land on Go to Line on a narrow display.
  await menubarItem('View').click()
  await backendReady(page, 'fake').click()
  await expect(openMenus()).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  console.log('Menus checks: mouse open, hover switching, item activation, disabled items, and outside clicks.')

  // 2. The menubar by keyboard: F10 (from the page and from the operating system) focuses File, arrows move between
  // menus, a letter runs its item, and Escape walks back to the editor.
  await typeSql('abc')
  await page.keyboard.press('F10')
  await expect(menubarItem('File')).toBeFocused()
  await expect(menubar()).toHaveAttribute('data-mnemonics', 'visible')
  // Underlined as Windows does it, through descenders (Li_g_ht Theme).
  expect(await menubarItem('File').locator(part.menuMnemonic).evaluate(element => getComputedStyle(element).textDecorationSkipInk)).toBe('none')
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await nativeKey('F10')
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu('File')).toBeVisible()
  await expect(menu('File').getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(menu('Edit')).toBeVisible()
  await expect(menu('Edit').getByRole('menuitem', { name: 'Undo', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(menu('File')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(openMenus()).toHaveCount(0)
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('F10')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await expect(menu('Edit')).toBeVisible()
  await expect(page.locator(part.menuLayer)).toHaveAttribute('data-mnemonics', 'visible')
  // A runs Select All on the editor the menu was opened from.
  await page.keyboard.press('a')
  await expect(openMenus()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  await page.keyboard.insertText('xyz')
  await expect.poll(editorText).toBe('xyz')
  // Tab reaches the menubar too (Shift+Tab from the header control that follows it — the workspace switcher when enabled,
  // or the search box otherwise), which then takes the same keys as after F10; Escape walks back to that control.
  const switcherTab = page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { selected: true })
  const connectButton = await switcherTab.count() > 0 ? switcherTab : searchBox(page)
  await connectButton.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(menubarItem('Edit')).toBeFocused()
  await page.keyboard.press('End')
  await expect(menubarItem('Help')).toBeFocused()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await expect(menu('Edit').getByRole('menuitem', { name: 'Undo', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menubarItem('Edit')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(connectButton).toBeFocused()
  // Tab and Shift+Tab also move on from the menubar in the page's order, as from any control: Shift+Tab from Edit wraps
  // to the window's last control, and from there Tab reaches File and then the next header control.
  await page.keyboard.press('Shift+Tab')
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(menubarItem('Edit')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect.poll(() => page.evaluate(({ titleBar, toolbar }) => {
    const element = document.activeElement
    return !!element && element !== document.body && !element.closest(`${titleBar}, ${toolbar}`)
  }, part)).toBe(true)
  await page.keyboard.press('Tab')
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(connectButton).toBeFocused()
  // Focus moved off the menubar without a key or a press (a screen reader, a script) takes the keys with it.
  await textbox().focus()
  await page.keyboard.press('F10')
  await expect(menubarItem('File')).toBeFocused()
  await textbox().focus()
  await page.keyboard.type('q')
  await expect(openMenus()).toHaveCount(0)
  await expect.poll(editorText).toBe('xyzq')
  // Closing several unsaved queries asks once, and Cancel keeps them all.
  await choose('File', 'New Query')
  await textbox().focus()
  await page.keyboard.type('z')
  const openTabs = await tabs().count()
  await choose('Window', 'Close All Documents')
  await expect(unsavedDocuments(page).getByRole('checkbox', { name: /^Save / })).toHaveCount(2)
  await expect(unsavedDocuments(page).getByRole('button', { name: 'Save Selected', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(unsavedDocuments(page)).toHaveCount(0)
  await expect(tabs()).toHaveCount(openTabs)
  await expect(textbox()).toBeFocused()
  await choose('Window', 'Close All Documents')
  await closeWithoutSaving(page)
  await expect(tabs()).toHaveCount(0)
  // With no query open the empty editor's first action has the keyboard, and gets it back from the menubar.
  const emptyNewQuery = page.getByRole('button', { name: 'New query', exact: true }).filter({ hasText: 'New query' })
  await expect(emptyNewQuery).toBeFocused()
  const menuTop = () => paneMenuButton(page, 'editor').evaluate(button => button.getBoundingClientRect().top)
  const emptyMenuTop = await menuTop()
  await page.keyboard.press('F10')
  await expect(menubarItem('File')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(emptyNewQuery).toBeFocused()
  await choose('File', 'New Query')
  await expect(tabs()).toHaveCount(1)
  await expect.poll(menuTop).toBe(emptyMenuTop)
  await choose('File', 'New Query')
  await expect(tabs()).toHaveCount(2)
  await textbox().focus()
  console.log('Menus checks: F10, Tab, arrow keys, access keys, and Escape.')

  // 3. Alt: a bare tap focuses the menubar (Electron's own menu bar stays hidden), Alt plus a letter opens that menu,
  // and in the editor's find widget Alt+W toggles Whole Word instead.
  await page.keyboard.press('Alt')
  await expect(menubarItem('File')).toBeFocused()
  await expect(menubar()).toHaveAttribute('data-mnemonics', 'visible')
  expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(false)
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  // Alt with the wheel scrolls the editor faster; releasing Alt then leaves focus in the editor.
  const editorBox = await page.locator('.monaco-editor .overflow-guard').boundingBox()
  await page.mouse.move(editorBox.x + editorBox.width / 2, editorBox.y + 20)
  await page.keyboard.down('Alt')
  await page.mouse.wheel(0, 120)
  await page.keyboard.up('Alt')
  // A tap would move focus on the release's task; one task later it has stayed.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)))
  await expect(textbox()).toBeFocused()
  await expect(menubar()).toHaveAttribute('data-mnemonics', 'hidden')
  await page.keyboard.press('Alt+v')
  await expect(menu('View')).toBeVisible()
  await page.keyboard.press('Alt+w')
  await expect(menu('Window')).toBeVisible()
  await expect(menu('View')).toHaveCount(0)
  // Help, last, as in SSMS: Alt+H opens it.
  await page.keyboard.press('Alt+h')
  await expect(menu('Help').getByRole('menuitem', { name: 'Clear Entra ID Token Cache', exact: true })).toBeVisible()
  await expect(menu('Window')).toHaveCount(0)
  await page.keyboard.press('Alt')
  await expect(openMenus()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  // A pointer resting on Query highlights it, but not while the keyboard has File open: one button looks selected.
  const buttonBackground = name => menubarItem(name).evaluate(element => getComputedStyle(element).backgroundColor)
  const plainButton = await buttonBackground('Window')
  await menubarItem('Query').hover()
  await expect.poll(() => buttonBackground('Query')).not.toBe(plainButton)
  await page.keyboard.press('Alt+f')
  await expect(menu('File')).toBeVisible()
  expect(await buttonBackground('Query')).toBe(plainButton)
  expect(await buttonBackground('File')).not.toBe(plainButton)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await statusBar(page).hover()
  await page.keyboard.press('Control+F')
  const findInput = page.locator('.find-widget .monaco-findInput .input').first()
  await expect(findInput).toBeFocused()
  const wholeWord = page.locator('.find-widget [role="checkbox"][aria-label^="Match Whole Word"]')
  await expect(wholeWord).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Alt+w')
  await expect(wholeWord).toHaveAttribute('aria-checked', 'true')
  await expect(openMenus()).toHaveCount(0)
  await page.keyboard.press('Alt+w')
  await expect(wholeWord).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  console.log('Menus checks: bare Alt, Alt access keys, a resting pointer beside a keyboard-opened menu, and Whole Word in the find widget.')

  // 4. Submenus: → opens Query › Connection with its first item, ← closes only it; hovering View › Theme opens it, and
  // its items choose themes.
  await page.keyboard.press('Alt+q')
  await expect(menu('Query').getByRole('menuitem', { name: 'Connection', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(menu('Connection')).toBeVisible()
  await expect(menu('Connection').getByRole('menuitem', { name: 'Connect…', exact: true })).toBeFocused()
  await expect(menu('Connection').getByRole('menuitem', { name: 'Disconnect', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(menu('Query').getByRole('menuitem', { name: 'Connection', exact: true })).toHaveAttribute('aria-expanded', 'true')
  const queryBox = await menu('Query').boundingBox(), connectionBox = await menu('Connection').boundingBox()
  expect(connectionBox.x).toBeGreaterThanOrEqual(queryBox.x + queryBox.width - 4)
  await page.keyboard.press('ArrowLeft')
  await expect(menu('Connection')).toHaveCount(0)
  await expect(menu('Query').getByRole('menuitem', { name: 'Connection', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await menubarItem('View').click()
  await menu('View').getByRole('menuitem', { name: 'Theme', exact: true }).hover()
  await expect(menu('Theme')).toBeVisible()
  await expect(menu('Theme').getByRole('menuitemradio', { name: 'Dark', exact: true })).toHaveAttribute('aria-checked', 'true')
  await menu('Theme').getByRole('menuitemradio', { name: 'Light', exact: true }).click()
  await expect.poll(() => variable('editor.background')).toBe('#ffffff')
  await expect.poll(appearance).toContain('"mode": "light"')
  await expect(textbox()).toBeFocused()
  await menubarItem('File').click()
  await page.screenshot({ path: resolve('artifacts', 'menus-file-light.png') })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await menubarItem('View').click()
  await menu('View').getByRole('menuitem', { name: 'Theme', exact: true }).hover()
  await expect(menu('Theme').getByRole('menuitemradio', { name: 'Light', exact: true })).toHaveAttribute('aria-checked', 'true')
  await menu('Theme').getByRole('menuitemradio', { name: 'Dark', exact: true }).click()
  await expect.poll(appearance).toContain('"mode": "dark"')
  await expect.poll(() => variable('editor.background')).not.toBe('#ffffff')
  console.log('Menus checks: keyboard and hover submenus, and theme choices from View › Theme.')

  // 5. Roles: Edit › Cut and Paste reach the editor through Electron's roles; zoom runs as the native role would.
  await typeSql('abc')
  await page.keyboard.press('Control+A')
  await choose('Edit', 'Cut')
  await expect.poll(editorText).not.toContain('abc')
  await expect.poll(clipboard).toBe('abc')
  await expect(textbox()).toBeFocused()
  await choose('Edit', 'Paste')
  await expect.poll(editorText).toBe('abc')
  const [wide, high] = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize())
  await resizeContent(application, page, 1024, 700)
  await rezoom('View', 'Zoom In')
  await expect.poll(zoomLevel).toBe(0.5)
  // Past the title bar's content lie the window's own buttons, which page screenshots leave out.
  const covered = () => page.evaluate(part => {
    const content = document.querySelector(part.titleBarContent), end = content.getBoundingClientRect().right
    return [...content.querySelectorAll('button')].filter(button => button.checkVisibility({ visibilityProperty: true }) && button.getBoundingClientRect().right > end).map(button => button.getAttribute('aria-label') ?? button.textContent)
  }, part)
  // At the least window size the bars fold to fit instead of widening the page.
  for (const level of [1, 1.5, 2]) {
    await rezoom('View', 'Zoom In')
    await expect.poll(zoomLevel).toBe(level)
    await expect.poll(covered).toEqual([])
    await expect.poll(() => titleBarOverlaps(page)).toEqual([])
  }
  const fit = () => page.evaluate(() => { const { scrollWidth, scrollHeight } = document.documentElement; return [innerWidth, innerWidth - scrollWidth, innerHeight - scrollHeight] })
  await expect.poll(async () => (await fit())[0]).toBeLessThan(720)
  await expect.poll(async () => (await fit()).slice(1)).toEqual([0, 0])
  await expect.poll(async () => Math.round((await statusBar(page).boundingBox()).width) - (await fit())[0]).toBe(0)
  // The status bar folds too: its last items stay inside it, whatever is before them.
  const pushedOut = async () => {
    const bar = await statusBar(page).boundingBox()
    const items = await Promise.all([memoryIndicator(page), statusBell(page)].map(item => item.boundingBox()))
    return items.map(item => Math.max(0, Math.round(item.x + item.width - bar.x - bar.width)))
  }
  for (const level of [2.5, 3, 3.5, 4, 4.5, 5]) {
    await rezoom('View', 'Zoom In')
    await expect.poll(zoomLevel).toBe(level)
    await expect.poll(covered).toEqual([])
    await expect.poll(() => titleBarOverlaps(page)).toEqual([])
    await expect.poll(pushedOut).toEqual([0, 0])
    // From here down to the width of the largest zoom.
    if (level === 2.5) expect(await titleBarOverlaps(page, 410)).toEqual([])
    // The first buttons stay; the others are in the menus.
    if (level === 3) {
      await expect(toolbarButton(page, 'New Query')).toBeVisible()
      await expect(toolbarButton(page, 'Save All')).toBeHidden()
    }
  }
  // Without the workspace switcher the same toolbar has more room, but not for all of it.
  for (const level of [4.5, 4]) {
    await rezoom('View', 'Zoom Out')
    await expect.poll(zoomLevel).toBe(level)
  }
  const switcher = on => page.evaluate(on => window.varia.updateSettings({ 'ssisStudio.enabled': on }), on)
  await switcher(false)
  await expect(page.getByRole('tablist', { name: 'Workspace Switcher' })).toHaveCount(0)
  await expect.poll(covered).toEqual([])
  expect(await titleBarOverlaps(page, 410)).toEqual([])
  await expect(toolbarButton(page, 'New Query')).toBeVisible()
  await expect(toolbarButton(page, 'Save All')).toBeHidden()
  await switcher(true)
  await expect(page.getByRole('tablist', { name: 'Workspace Switcher' })).toBeVisible()
  await rezoom('View', 'Reset Zoom')
  await expect.poll(zoomLevel).toBe(0)
  await resizeContent(application, page, wide, high)
  // Paste reads the system clipboard, so main runs it only just after a click or key press: the page cannot run it alone.
  await application.evaluate(({ clipboard }) => clipboard.writeText('from another app'))
  await page.waitForTimeout(1500)
  expect(await page.evaluate(async () => {
    const field = document.body.appendChild(document.createElement('textarea'))
    field.focus()
    const result = await window.varia.runRole('paste')
    const value = field.value
    field.remove()
    return { ok: result.ok, value }
  })).toEqual({ ok: false, value: '' })
  if (primarySelection) {
    // Nor can a middle-click paste the PRIMARY selection into the editor: the page cancels the release's default action, and
    // the paste is hidden as a second layer. The click still reaches the page, auxclick included (middle-click closes tabs).
    await setPrimary('primary-into-editor')
    const before = await editorText()
    expect(await middleClick(editorViewLines(page))).toEqual({ pastes: [], releases: ['pointerup', 'mouseup'], auxclicks: 1 })
    expect(await editorText()).toBe(before)
    // The title bar's menus cancel every pointerdown so focus stays put, which leaves the click no mouseup: with the editor
    // focused, a middle-click on File still pastes nothing (the pointerup is cancelled too), and opens no menu.
    await textbox().focus()
    await setPrimary('primary-through-menubar')
    expect(await middleClick(menubarItem('File'))).toEqual({ pastes: [], releases: ['pointerup'], auxclicks: 1 })
    expect(await editorText()).toBe(before)
    await expect(openMenus()).toHaveCount(0)
    await expect(textbox()).toBeFocused()
    // A chorded release (left held on File, middle pressed and released) comes as a pointermove, with no pointerup or mouseup.
    await setPrimary('primary-through-chord')
    const chord = await middleClick(menubarItem('File'), async box => {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.down({ button: 'middle' })
      await page.mouse.up({ button: 'middle' })
      await page.mouse.up()
    })
    // Both the chorded press and the release come as middle-button pointermoves, and both are cancelled.
    expect(chord).toEqual({ pastes: [], releases: ['pointermove', 'pointermove'], auxclicks: 1 })
    await page.keyboard.press('Escape')
    await expect(openMenus()).toHaveCount(0)
    await textbox().focus()
    expect(await editorText()).toBe(before)
  }
  // A tap is the user acting, as a click is: Edit › Paste chosen by touch pastes (Windows touch screens).
  await application.evaluate(({ clipboard }) => clipboard.writeText('pasted-by-touch'))
  await typeSql('abc')
  await page.keyboard.press('Control+A')
  const touch = await page.context().newCDPSession(page)
  const tapOn = async locator => {
    const box = await locator.boundingBox(), point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  await tapOn(menubarItem('Edit'))
  await expect(menu('Edit')).toBeVisible()
  await tapOn(menu('Edit').getByRole('menuitem', { name: 'Paste', exact: true }))
  await expect.poll(editorText).toBe('pasted-by-touch')
  await expect(banner(page)).toHaveCount(0)
  await touch.detach()
  await textbox().focus()

  // In forced colors (Windows High Contrast), only the active item and the open menubar button are marked, and the
  // separators still show.
  await page.emulateMedia({ forcedColors: 'active' })
  await page.keyboard.press('Alt+e')
  await expect(menu('Edit')).toBeVisible()
  const forced = await page.evaluate(() => {
    const style = element => getComputedStyle(element)
    const buttons = [...document.querySelectorAll('[role="menubar"] [role="menuitem"]')], open = buttons.find(button => button.getAttribute('aria-expanded') === 'true')
    const closed = buttons.find(button => button !== open && !button.matches(':hover'))
    return {
      outlines: [...document.querySelectorAll('[role="menu"] [role^="menuitem"]:not([data-active])'), closed].map(element => style(element).outlineStyle),
      separator: style(document.querySelector('[role="menu"] [role="separator"]')).backgroundColor, menu: style(document.querySelector('[role="menu"]')).backgroundColor,
      open: style(open).backgroundColor, closed: style(closed).backgroundColor
    }
  })
  expect([...new Set(forced.outlines)]).toEqual(['none'])
  expect(forced.separator).not.toBe(forced.menu)
  expect(forced.open).not.toBe(forced.closed)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  // A focused disabled item (Change Database… without a connection) keeps GrayText on the menu's Canvas, outlined.
  await page.keyboard.press('Alt+q')
  await page.keyboard.press('ArrowDown')
  const changeDatabase = menu('Query').getByRole('menuitem', { name: 'Change Database…', exact: true })
  await expect(changeDatabase).toBeFocused()
  await expect(changeDatabase).toHaveAttribute('aria-disabled', 'true')
  const disabled = await changeDatabase.evaluate(element => {
    const style = getComputedStyle(element)
    return { background: style.backgroundColor, menu: getComputedStyle(element.closest('[role="menu"]')).backgroundColor, color: style.color, outline: style.outlineStyle }
  })
  expect(disabled.background).toBe(disabled.menu)
  expect(disabled.color).not.toBe(disabled.background)
  expect(disabled.outline).not.toBe('none')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.emulateMedia({ forcedColors: null })
  await expect(textbox()).toBeFocused()

  // The title bar follows window focus; the native window controls are recolored with it.
  const titleBarColor = () => titleBar(page).evaluate(element => getComputedStyle(element).backgroundColor)
  const active = await titleBarColor()
  await page.evaluate(() => document.documentElement.style.setProperty('--varia-titleBar-inactiveBackground', '#123456'))
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(page.locator('html')).toHaveAttribute('data-window-focus', 'inactive')
  expect(await titleBarColor()).toBe('rgb(18, 52, 86)')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.locator('html')).toHaveAttribute('data-window-focus', 'active')
  expect(await titleBarColor()).toBe(active)
  await page.evaluate(() => document.documentElement.style.removeProperty('--varia-titleBar-inactiveBackground'))
  const overlays = await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0], calls = []
    window.setTitleBarOverlay = options => { calls.push(options) }
    window.emit('blur')
    window.emit('focus')
    delete window.setTitleBarOverlay
    return calls
  })
  expect(overlays).toEqual([expect.objectContaining({ color: expect.stringMatching(/^#[0-9a-f]{6}$/), symbolColor: expect.stringMatching(/^#[0-9a-f]{6}$/) }), expect.objectContaining({ color: expect.stringMatching(/^#[0-9a-f]{6}$/) })])
  console.log('Menus checks: Cut and Paste in the editor through roles, no Paste the page runs alone' + (primarySelection ? ' or a middle-click pastes from PRIMARY' : '') + ', zoom roles, forced colors, and the inactive title bar.')

  // 6. Ctrl+R toggles the results pane, as in SSMS; nothing reloads. The operating system's keys are pressed after step 14,
  // in a shown window, where the hidden menu's accelerators work.
  await page.evaluate(() => { window.variaSentinel = 42 })
  await typeSql('SELECT 2;')
  const queryOutput = outputPane(page)
  await expect(queryOutput).toHaveCount(0)
  await expect.poll(() => nativeItem('view.toggleResultsPane')).toMatchObject({ checked: false })
  await page.keyboard.press('Control+R')
  await expect(queryOutput).toBeVisible()
  await expect.poll(() => nativeItem('view.toggleResultsPane')).toMatchObject({ checked: true })
  await page.keyboard.press('Control+R')
  await expect(queryOutput).toBeHidden()
  await expect(textbox()).toBeFocused()
  await expect.poll(() => nativeItem('view.toggleResultsPane')).toMatchObject({ checked: false })
  await page.keyboard.press('Control+R')
  await expect(queryOutput).toBeVisible()
  await page.keyboard.press('Control+Shift+R')
  await expect(warningBanner(page)).toHaveText('Connect this query before refreshing its IntelliSense cache.')
  // It makes room for the Memory panel, and hidden, the bell's count turns into a badge where it is.
  await memoryIndicator(page).click()
  const boxes = async (...items) => Promise.all(items.map(item => item.boundingBox()))
  await expect.poll(async () => { const [toast, panel] = await boxes(toastStack(page), memoryBreakdown(page)); return toast.y + toast.height <= panel.y || toast.x + toast.width <= panel.x }).toBe(true)
  await memoryIndicator(page).click()
  await expect(memoryBreakdown(page)).toBeHidden()
  const [shownBell, shownCount] = await boxes(notificationBell(page), notificationCount(page))
  await expect(notificationCount(page)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await notificationBell(page).click()
  await expect(notificationCount(page)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  expect(await boxes(notificationBell(page), notificationCount(page))).toEqual([shownBell, shownCount])
  await notificationBell(page).click()
  await textbox().focus()
  // The press that closes the panel is also the notification's click: its button does not leave the pointer in between.
  await memoryIndicator(page).click()
  await expect(memoryBreakdown(page)).toBeVisible()
  const dismissToast = warningBanner(page).getByRole('button', { name: 'Dismiss notification', exact: true })
  await dismissToast.hover()
  await page.mouse.down()
  await expect(memoryBreakdown(page)).toBeHidden()
  await page.mouse.up()
  await expect(warningBanner(page)).toHaveCount(0)
  await settle()
  // Window › Show Results Pane is the same toggle, checked while the pane shows.
  await menubarItem('Window').click()
  const showResults = menu('Window').getByRole('menuitemcheckbox', { name: 'Show Results Pane', exact: true })
  await expect(showResults).toHaveAttribute('aria-checked', 'true')
  await expect(showResults).toContainText('Ctrl+R')
  await showResults.click()
  await expect(queryOutput).toBeHidden()
  await page.keyboard.press('Control+R')
  await expect(queryOutput).toBeVisible()
  expect((await page.evaluate(() => window.varia.health())).ok).toBe(true)
  expect(await page.evaluate(() => window.variaSentinel)).toBe(42)
  expect(await application.evaluate(() => globalThis.variaReloadPrompts)).toBe(0)
  await expect.poll(editorText).toContain('SELECT 2;')
  await settle()
  // View › Reload Window shows no key.
  await menubarItem('View').click()
  await expect(menu('View').getByRole('menuitem', { name: 'Reload Window', exact: true }).locator(part.menuKeybinding)).toHaveText('')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  console.log('Menus checks: Ctrl+R toggles the results pane and never reloads.')

  // 7. The editor's context menu replaces Monaco's: a right-click shows the workbench's items for the query, Copy copies
  // the selection, and Shift+F10 or the context-menu key opens it at the caret with its first item (SSMS's Insert Snippet…) focused.
  await typeSql('SELECT 7 AS seven')
  const selectToken = page.locator('.monaco-editor .view-lines').getByText('SELECT', { exact: true }).first()
  await selectToken.click({ button: 'right', force: true })
  const editorMenu = menu('Query Editor')
  await expect(editorMenu).toBeVisible()
  expect(await menuItemNames(editorMenu)).toEqual(['Insert Snippet…', 'Surround With…', 'Quick Fix…', 'Connection', 'Go To Definition', 'Peek Definition', 'Open Definition in Peek Tab', 'Execute', 'Execute Current Statement', 'Cancel Executing Query', 'Parse', 'Display Estimated Execution Plan', 'Display Estimated Plan in Query Session', 'Query Hints', 'Cut', 'Copy', 'Paste', 'Toggle Brackets', 'Move Commas to Front', 'Move Commas to End', 'Format Document', 'Format With Profile…', 'Command Palette…'])
  // The query is not connected: Execute connects it first; nothing is running to cancel.
  await expect(editorMenu.getByRole('menuitem', { name: 'Execute', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
  await expect(editorMenu.getByRole('menuitem', { name: 'Cancel Executing Query', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(editorMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toContainText('Ctrl+C')
  // The right-click focused the editor, so Go To Definition is offered for the name under it, with SSMS's F12.
  await expect(editorMenu.getByRole('menuitem', { name: 'Go To Definition', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
  await expect(editorMenu.getByRole('menuitem', { name: 'Go To Definition', exact: true })).toContainText('F12')
  await expect(page.locator('.monaco-menu')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(openMenus()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Control+A')
  // A right-click inside the selection keeps it.
  await selectToken.click({ button: 'right', force: true })
  await editorMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toBe('SELECT 7 AS seven')
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('End')
  // Keyboard-opened menus must dismiss even a pinned Memory breakdown and take priority over hover.
  await memoryIndicator(page).click()
  await expect(memoryBreakdown(page)).toBeVisible()
  await textbox().focus()
  await page.keyboard.press('Shift+F10')
  await expect(editorMenu.getByRole('menuitem', { name: 'Insert Snippet…', exact: true })).toBeFocused()
  await expect(memoryBreakdown(page)).toBeHidden()
  await expect(page.locator(part.menuLayer)).toHaveAttribute('data-mnemonics', 'visible')
  // On shorter screens the menu shifts up just enough to keep the last command visible.
  const caret = await page.locator('.monaco-editor .cursor').first().boundingBox(), menuBox = await editorMenu.boundingBox()
  const { height, overflow } = await editorMenu.evaluate(menu => ({
    height: menu.ownerDocument.documentElement.clientHeight, overflow: menu.scrollHeight - menu.clientHeight
  }))
  const caretBottom = caret.y + caret.height, lastTop = height - 4 - menuBox.height
  expect(menuBox.y).toBeGreaterThanOrEqual(Math.max(4, Math.min(caretBottom, lastTop)) - 1)
  expect(menuBox.y).toBeLessThanOrEqual(Math.min(caretBottom + 30, lastTop + 1))
  expect(overflow).toBeLessThanOrEqual(1)
  expect(Math.abs(menuBox.x - caret.x)).toBeLessThanOrEqual(30)
  await page.mouse.move(5, 80)
  // By position: on a 768 px high display the menu itself covers the indicator, which hover() would wait out.
  const indicator = await memoryIndicator(page).boundingBox()
  await page.mouse.move(indicator.x + indicator.width / 2, indicator.y + indicator.height / 2)
  await expect(memoryBreakdown(page)).toBeHidden()
  await expect(editorMenu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('ContextMenu')
  await expect(editorMenu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  // The page has no clipboard read of its own: Paste is Electron's role, gated in main, and copies go through main.
  expect(await page.evaluate(() => navigator.clipboard.readText().then(() => 'read', error => error.name))).toBe('NotAllowedError')
  console.log('Menus checks: the editor context menu by mouse, Shift+F10, and the context-menu key, and no navigator.clipboard reads.')

  // 8. Query tab menus act on the tab they were opened for: Close All But This, and the file items of a saved query.
  await application.evaluate(({ dialog, shell }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    globalThis.variaRevealed = []
    shell.showItemInFolder = target => { globalThis.variaRevealed.push(target) }
  }, savedPath)
  await choose('File', 'New Query')
  expect(await tabs().count()).toBeGreaterThanOrEqual(3)
  const queryTab = () => documentTabSlots(page).first(), tabMenu = menu('Query tab')
  const activeBeforeTabMenu = await activeDocumentName(page)
  await revealQueryTab(slotTab(queryTab()))
  await textbox().focus()
  await slotTab(queryTab()).click({ button: 'right' })
  await expect(tabMenu).toBeVisible()
  expect(await activeDocumentName(page)).toBe(activeBeforeTabMenu)
  await expect(tabMenu.getByRole('menuitem', { name: 'Reopen Closed Query', exact: true })).toBeVisible()
  await expect(slotTab(queryTab())).toHaveAttribute('data-menu-target', '')
  // The tab took focus first, as in Windows Explorer; closing the menu without a choice returns it to where it was.
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await expect(slotTab(queryTab())).not.toHaveAttribute('data-menu-target')
  await slotTab(queryTab()).click({ button: 'right' })
  // Unsaved changes in the other queries are discarded (the stubbed prompt answers Don't Save).
  await tabMenu.getByRole('menuitem', { name: 'Close All But This', exact: true }).click()
  await expect(tabs()).toHaveCount(1)
  await expect(page.locator('[data-menu-target]')).toHaveCount(0)
  await queryTab().click({ button: 'right' })
  await expect(tabMenu.getByRole('menuitem', { name: 'Copy Full Path', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(tabMenu.getByRole('menuitem', { name: 'Open Containing Folder', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await tabMenu.getByRole('menuitem', { name: 'Save As…', exact: true }).click()
  await expect(slotTab(queryTab())).toHaveAttribute('aria-label', 'menus-saved.sql')
  await queryTab().click({ button: 'right' })
  await tabMenu.getByRole('menuitem', { name: 'Copy Full Path', exact: true }).click()
  await expect.poll(clipboard).toBe(savedPath)
  await queryTab().click({ button: 'right' })
  await tabMenu.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.variaRevealed)).toEqual([savedPath])
  // Main takes only a known file id and bounded clipboard text.
  for (const call of [() => window.varia.revealSqlFile('x'), () => window.varia.revealSqlFile(crypto.randomUUID()), () => window.varia.writeClipboardText(42), () => window.varia.writeClipboardText('x'.repeat(8_388_609))]) {
    expect((await page.evaluate(call)).ok).toBe(false)
  }
  expect(await application.evaluate(() => globalThis.variaRevealed)).toEqual([savedPath])
  await expect.poll(clipboard).toBe(savedPath)
  console.log('Menus checks: query tab menus close other queries, save, copy the path, and open the folder.')

  // 9. A panel's ⋯ button opens its menu: the moves that replaced the "Move…" list, Move into New Window, Close, and Panel Tabs. A click
  // opens it as a pointer menu (no item active, access keys not underlined); Enter opens it with its first item focused
  // and access keys shown, and Escape returns to the button. The button says whether its menu is open.
  const panelMenu = menu('Panel tab'), editorButton = paneMenuButton(page, 'editor'), explorerTab = paneTab(page, 'explorer')
  await expect(editorButton).toHaveAttribute('aria-expanded', 'false')
  await editorButton.click()
  await expect.poll(() => menuItemNames(panelMenu)).toEqual(['Dock Left', 'Dock Right', 'Dock Top', 'Dock Bottom', 'Tab with Object Explorer', 'Close Query Editor Panel', 'Show Panel Tabs'])
  await expect(editorButton).toHaveAttribute('aria-expanded', 'true')
  await expect(activeMenuItem(page)).toHaveCount(0)
  await expect(page.locator(part.menuLayer)).toHaveAttribute('data-mnemonics', 'hidden')
  await page.keyboard.press('Escape')
  await expect(panelMenu).toHaveCount(0)
  await expect(editorButton).toHaveAttribute('aria-expanded', 'false')
  await editorButton.focus()
  await page.keyboard.press('Enter')
  await expect(panelMenu.getByRole('menuitem', { name: 'Dock Left', exact: true })).toBeFocused()
  await expect(page.locator(part.menuLayer)).toHaveAttribute('data-mnemonics', 'visible')
  await expect(editorButton).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(editorButton).toBeFocused()
  // Show Panel Tabs brings the dock tabs back, and stays on for the rest of the suite. Panel tab menus replace
  // Dockview's: dock moves, tabbing, popout, then Close, by mouse and keyboard. Dockview moves the tab as it lays out each change, so
  // right-clicks on it keep Playwright's checks: one without them can land on the editor.
  await editorButton.click()
  await panelMenu.getByRole('menuitemcheckbox', { name: 'Show Panel Tabs', exact: true }).click()
  await expect(explorerTab).toBeVisible()
  await expect.poll(() => nativeItem('window.togglePanelTabs')).toMatchObject({ checked: true })
  const rightClickExplorerTab = () => explorerTab.click({ button: 'right' })
  await rightClickExplorerTab()
  await expect.poll(() => menuItemNames(panelMenu)).toEqual(['Dock Left', 'Dock Right', 'Dock Top', 'Dock Bottom', 'Tab with Query Editor', 'Move into New Window', 'Close', 'Show Panel Tabs'])
  // Check the tab outline all the way around, including edges near sashes.
  const outlineShows = async () => page.locator('.dv-tab[data-menu-target]').evaluate((tab, menuBox) => {
    const box = tab.getBoundingClientRect(), style = getComputedStyle(tab), inset = -parseFloat(style.outlineOffset) - parseFloat(style.outlineWidth) + 0.5
    // A quarter of the way along each edge. The menu opens at the tab's center, below the pointer or, with no room below,
    // above it, so it covers the quarter of the tab right of center on that side: the right edge is sampled in the other.
    const opensAbove = menuBox.y + menuBox.height <= box.top + box.height / 2 + 1, right = opensAbove ? box.bottom - box.height / 4 : box.top + box.height / 4
    const edges = [[box.left + inset, box.top + box.height / 4], [box.right - inset, right], [box.left + box.width / 4, box.top + inset], [box.left + box.width / 4, box.bottom - inset]]
    return style.outlineStyle !== 'none' && edges.every(([x, y]) => tab.contains(document.elementFromPoint(x, y)))
  }, await panelMenu.boundingBox())
  expect(await outlineShows()).toBe(true)
  // Dock Explorer at the bottom to exercise the menu opening above the tab on small screens.
  const contentSize = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize())
  const resizeTo = async ([width, height]) => {
    const apply = () => application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1]), [width, height])
    await apply()
    await expect.poll(async () => {
      const dims = await page.evaluate(() => [innerWidth, innerHeight])
      if (dims[0] !== width || dims[1] !== height) await apply()
      return dims
    }, { timeout: 15000 }).toEqual([width, height])
    await settle()
  }
  await page.keyboard.press('Escape')
  await expect(panelMenu).toHaveCount(0)
  await rightClickExplorerTab()
  await panelMenu.getByRole('menuitem', { name: 'Dock Bottom', exact: true }).click()
  await resizeTo([1024, 700])
  // With just Explorer and Query Editor, an even split leaves room for the menu below the tab.
  // Drag the sash low enough to force the menu above, regardless of the original window size.
  const sash = await page.locator('.dv-split-view-container.dv-vertical > .dv-sash-container > .dv-sash.dv-enabled').first().boundingBox()
  const sx = sash.x + sash.width / 2, sy = sash.y + sash.height / 2
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  await page.mouse.move(sx, sy + 1)
  await page.mouse.move(sx, 520, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await explorerTab.boundingBox())?.y).toBeGreaterThan(490)
  await rightClickExplorerTab()
  await expect(panelMenu).toBeVisible()
  const smallTab = await page.locator('.dv-tab[data-menu-target]').boundingBox(), aboveTab = await panelMenu.boundingBox()
  expect(aboveTab.y + aboveTab.height).toBeLessThanOrEqual(smallTab.y + smallTab.height / 2 + 1)
  expect(await outlineShows()).toBe(true)
  await page.keyboard.press('Escape')
  await expect(panelMenu).toHaveCount(0)
  await resizeTo(contentSize)
  await rightClickExplorerTab()
  await panelMenu.getByRole('menuitem', { name: 'Dock Right', exact: true }).click()
  await expect(page.locator('.dv-groupview').filter({ has: explorerTab }).locator('[data-pane-tab]')).toHaveCount(1)
  await rightClickExplorerTab()
  await panelMenu.getByRole('menuitem', { name: 'Tab with Query Editor', exact: true }).click()
  await expect(page.locator('.dv-groupview').filter({ has: explorerTab }).locator('[data-pane-tab]')).toHaveCount(2)
  await settle()
  const explorerDockTab = page.locator('.dv-tab').filter({ has: explorerTab })
  await explorerDockTab.focus()
  await page.keyboard.press('Shift+F10')
  await expect(panelMenu.getByRole('menuitem', { name: 'Dock Left', exact: true })).toBeFocused()
  await expect(explorerDockTab).toHaveAttribute('data-menu-target', '')
  await page.keyboard.press('Escape')
  await expect(explorerDockTab).toBeFocused()
  await rightClickExplorerTab()
  await panelMenu.getByRole('menuitem', { name: 'Close', exact: true }).click()
  await expect(explorerTab).toHaveCount(0)
  await choose('Window', 'Object Explorer')
  await expect(explorerTab).toBeVisible()
  await rightClickExplorerTab()
  await panelMenu.getByRole('menuitem', { name: 'Dock Left', exact: true }).click()
  await settle()
  expect(await page.locator('.dv-context-menu').count()).toBe(0)
  console.log('Menus checks: panel ⋯ buttons and panel tab menus move, tab, and close panels, and show the tabs; a panel tab is outlined on every side under its menu, also when the menu opens above it in a 1024x700 window.')

  // 10. Text fields in a dialog have their own menu above the dialog; the title-bar menus stay closed there.
  await choose('File', 'Connect to Server…')
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  const server = connectWin.locator('#connect-server'), password = connectWin.locator('#connect-password'), fieldMenu = connectWin.getByRole('menu', { name: 'Text field', exact: true })
  await expect(server).toBeVisible()
  await server.fill('menus-server')
  await server.selectText()
  await server.click({ button: 'right', force: true })
  await expect(fieldMenu).toBeVisible()
  // Outlined while the menu is open, since the field's selection does not show without focus.
  await expect(server).toHaveAttribute('data-menu-target', '')
  const fieldBox = await fieldMenu.boundingBox()
  expect(await connectWin.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[role="menu"]'), { x: fieldBox.x + fieldBox.width / 2, y: fieldBox.y + fieldBox.height / 2 })).toBe(true)
  await fieldMenu.getByRole('menuitem', { name: 'Cut', exact: true }).click()
  await expect(server).toHaveValue('')
  await expect(server).toBeFocused()
  await expect.poll(clipboard).toBe('menus-server')
  await server.click({ button: 'right', force: true })
  await fieldMenu.getByRole('menuitem', { name: 'Paste', exact: true }).click()
  await expect(server).toHaveValue('menus-server')
  if (primarySelection) {
    // A text field takes no PRIMARY paste either; only the field menu's Paste, above, reads the clipboard.
    await setPrimary('primary-into-field')
    expect(await middleClick(server)).toEqual({ pastes: [], releases: ['pointerup', 'mouseup'], auxclicks: 1 })
    await expect(server).toHaveValue('menus-server')
  }
  await connectWin.locator('#connect-auth').selectOption('sql')
  await password.fill('hunter2')
  await password.selectText()
  await password.click({ button: 'right', force: true })
  await expect(fieldMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(fieldMenu.getByRole('menuitem', { name: 'Cut', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await connectWin.keyboard.press('Escape')
  await expect(password).toBeFocused()
  await server.focus()
  await connectWin.keyboard.press('Shift+F10')
  await expect(fieldMenu.getByRole('menuitem', { name: 'Undo', exact: true })).toBeFocused()
  // The menu takes Escape, so the dialog stays open.
  await connectWin.keyboard.press('Escape')
  await expect(server).toBeFocused()
  await expect(connectDialog).toBeVisible()
  for (const key of ['F10', 'Alt+f']) {
    await connectWin.keyboard.press(key)
    await expect(openMenus(), key).toHaveCount(0)
    await expect(openMenusOf(connectWin), key).toHaveCount(0)
    await expect(server, key).toBeFocused()
  }
  await pressToClose(connectWin, 'Escape')
  await dialogClosed(connectWin, 'Connect')
  console.log('Menus checks: text field menus in a dialog, by mouse and Shift+F10, with password fields kept from the clipboard.')

  // Dock Left can inherit a large fraction of the workspace. Restore both query tabs' click targets.
  await choose('Window', 'Reset Window Layout')
  // 11. At the smallest window size, a menu opened near the bottom right corner flips to stay inside the window, as do
  // its submenus; scrolling outside it, resizing, losing focus, and clicking elsewhere close it.
  const setContentSize = (width, height) => application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height), { width, height })
  await setContentSize(1024, 700)
  await expect.poll(async () => {
    const dims = await page.evaluate(() => [innerWidth, innerHeight])
    if (dims[0] !== 1024 || dims[1] !== 700) await setContentSize(1024, 700)
    return dims
  }, { timeout: 15000 }).toEqual([1024, 700])
  await textbox().focus()
  // Expand the current query editor to the bottom of the window.
  if (await queryOutput.isVisible()) await page.keyboard.press('Control+R')
  await expect(queryOutput).toHaveCount(0)
  const editorArea = () => page.locator('.monaco-editor .overflow-guard').boundingBox()
  // Dockview and Monaco follow the new size on later frames, which come once a second in the hidden window; on a
  // 1024-pixel screen the window was already that wide, so the editor's height shows when the layout has caught up.
  // Equal measurements a moment apart can both predate a pending layout, so each try first waits for two frames, then
  // measures the editor and checks that the corner it gives is on the editor; the press uses that corner.
  let text = null, corner = null
  await expect.poll(async () => {
    await settle()
    text = await editorArea()
    if (!text || text.x + text.width > 1024 || text.y + text.height > 700 || text.y + text.height <= 580) return false
    corner = { x: Math.round(text.x + text.width - 30), y: Math.round(text.y + text.height - 20) }
    return page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.monaco-editor .overflow-guard'), corner)
  }, { timeout: 20000 }).toBe(true)
  await page.mouse.click(corner.x, corner.y, { button: 'right' })
  await expect(editorMenu).toBeVisible()
  const flipped = await editorMenu.boundingBox()
  expect(flipped.y + flipped.height).toBeLessThanOrEqual(corner.y + 1)
  expect(flipped.x + flipped.width).toBeLessThanOrEqual(corner.x + 1)
  expect(flipped.x).toBeGreaterThanOrEqual(0)
  await editorMenu.getByRole('menuitem', { name: 'Connection', exact: true }).hover()
  await expect(menu('Connection')).toBeVisible()
  const submenu = await menu('Connection').boundingBox()
  expect(submenu.x + submenu.width).toBeLessThanOrEqual(1024)
  expect(submenu.y + submenu.height).toBeLessThanOrEqual(700)
  const reopen = async () => { await page.mouse.click(text.x + 120, text.y + 40, { button: 'right' }); await expect(editorMenu).toBeVisible() }
  // A narrow editor can lie completely behind its menu. Scroll in exposed space above both menus.
  const outside = { x: 30, y: 65 }
  expect(await page.evaluate(({ x, y }) => !document.elementFromPoint(x, y)?.closest('[role="menu"]'), outside)).toBe(true)
  await page.mouse.move(outside.x, outside.y)
  await page.mouse.wheel(0, 120)
  await expect(openMenus()).toHaveCount(0)
  await reopen()
  await setContentSize(1100, 740)
  await expect(openMenus()).toHaveCount(0)
  await settle()
  await reopen()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(openMenus()).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await choose('File', 'New Query')
  await expect.poll(() => documentTabFullyShown(tabs().first())).toBe(true)
  await reopen()
  await tabs().first().click()
  await expect(openMenus()).toHaveCount(0)
  await expect(tabs().first()).toHaveAttribute('aria-selected', 'true')
  console.log('Menus checks: context menus stay inside a 1024x700 window and close on scrolling, resizing, blur, and clicks elsewhere.')

  // 12. Object Explorer menus, over the fake backend's server: right-click selects a node and shows its own items, which
  // act on it; Refresh reloads only that node; Shift+F10 or the context-menu key opens the selected node's menu below it.
  const createScript = 'CREATE TABLE dbo.Orders (Id int);'
  await forgetCalls()
  const explorerMenu = menu('Object Explorer'), labels = () => menuItemNames(explorerMenu)
  const tree = explorerTree(page), row = (...path) => explorerRow(page, ...path)
  // A reveal can move both pinned bands on the next frame. Verify the actual row before running its menu command.
  const openExplorerRowMenu = async (...path) => {
    const target = await revealExplorerRow(page, ...path)
    await settle()
    await target.click({ button: 'right' })
    await expect(target).toHaveAttribute('data-menu-target', '')
    return target
  }
  const ordersPath = ['server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders']
  const loads = async folder => (await calls('explorer.children')).filter(params => params.node.type === 'folder' && params.node.folder === folder).length
  // The empty area offers Connect… and Refresh, which needs a server.
  await page.getByText('Connect to SQL Server or BigQuery to browse databases and objects.', { exact: true }).click({ button: 'right', force: true })
  await expect(explorerMenu).toBeVisible()
  expect(await labels()).toEqual(['Connect…', 'Refresh'])
  await expect(explorerMenu.getByRole('menuitem', { name: 'Refresh', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await explorerMenu.getByRole('menuitem', { name: 'Connect…', exact: true }).click()
  const explorerConnect = await connectDialogWindow(application)
  await explorerConnect.dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await explorerConnect.dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(explorerConnect.window, explorerConnect.dialog)
  // A server: its own items, and New Query on its connection with focus in the new query.
  const serverA = await openExplorerRowMenu('server-a')
  expect(await labels()).toEqual(['Connect…', 'Disconnect', 'Disconnect and Remove from Explorer', 'Environment…', 'New Query', 'Activity Monitor', 'Search Objects…', 'New Cross-Engine SELECT…', 'View Recent Deadlocks…', 'Copy Name', 'Move Up', 'Move Down', 'Refresh'])
  await expect(serverA).toHaveAttribute('aria-selected', 'true')
  const before = await tabs().count()
  await explorerMenu.getByRole('menuitem', { name: 'New Query', exact: true }).click()
  await expect(tabs()).toHaveCount(before + 1)
  await expect(queryServer(page).locator('option:checked')).toHaveText('server-a')
  await expect(queryDatabase(page)).toHaveValue('master')
  await expect(textbox()).toBeFocused()
  // A database's name, quoted. Right-click selected it, and focus went back to the tree.
  await expandExplorerPath(page, 'server-a', 'Databases')
  const appData = await openExplorerRowMenu('server-a', 'Databases', 'AppData')
  expect(await labels()).toEqual(['New Database…', 'New Query', 'Search Objects…', 'Peek', 'Script Database as', 'Compare With…', 'Tasks', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await explorerMenu.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
  await expect.poll(clipboard).toBe('[AppData]')
  await expect(tree).toBeFocused()
  await expect(appData).toHaveAttribute('aria-selected', 'true')
  // Searches by either old command name still act on the selected object. The common phrase finds both.
  const findPin = async text => {
    await page.keyboard.press('F1')
    await expect(quickInput(page)).toBeVisible()
    await page.keyboard.insertText(text)
  }
  await findPin('Server Favorites')
  for (const name of ['Pin Object', 'Unpin Object']) await expect(quickInputRows(page).filter({ hasText: 'Object Explorer: ' + name })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await findPin('Pin to Server Favorites')
  await expect(quickInputActive(page)).toContainText('Object Explorer: Pin Object')
  await page.keyboard.press('Enter')
  const pinned = await row('server-a', 'Pinned')
  await expect(pinned.locator(part.explorerLabel)).toHaveText('Pinned')
  await expect(pinned.locator(part.explorerCount)).toHaveText('1')
  await openExplorerRowMenu('server-a', 'Databases', 'AppData')
  await expect(explorerMenu.getByRole('menuitem', { name: 'Unpin Object', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await findPin('Unpin from Server Favorites')
  await expect(quickInputActive(page)).toContainText('Object Explorer: Unpin Object')
  await page.keyboard.press('Enter')
  await expect(pinned).toHaveCount(0)
  // A table: Select Top 1000 Rows opens SSMS's script on its database and runs it there.
  await expandExplorerPath(page, ...ordersPath.slice(0, -1))
  await openExplorerRowMenu(...ordersPath)
  expect(await labels()).toEqual(['Select Top 1000 Rows', 'Peek', 'Script Table as', 'View Dependencies', 'Compare With…', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await explorerMenu.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true }).click()
  const selectTop = ['/****** Script for SelectTopNRows command from Varia SQL Manager ******/', 'SELECT TOP (1000) [Id]', '      ,[CustomerName]', '  FROM [AppData].[dbo].[Orders]'].join('\n')
  // New queries take the platform's line ending, as SSMS's do, so the SQL sent is CRLF on Windows; the editor's lines are not.
  const sqlEol = process.platform === 'win32' ? '\r\n' : '\n'
  await expect.poll(async () => (await calls('query.execute')).at(-1)?.sql).toBe(selectTop.replaceAll('\n', sqlEol))
  expect((await calls('query.execute')).at(-1).database).toBe('AppData')
  expect(await calls('tables.columns')).toEqual([expect.objectContaining({ database: 'AppData', schema: 'dbo', name: 'Orders' })])
  await expect.poll(async () => (await editorText()).replaceAll(' ', ' ')).toBe(selectTop)
  await expect(anyResultGrid(page)).toContainText('Contoso')
  // Script Table as › CREATE To › Clipboard, then File… through the save dialog.
  const scriptTo = async destination => {
    await openExplorerRowMenu(...ordersPath)
    await explorerMenu.getByRole('menuitem', { name: 'Script Table as', exact: true }).click()
    await menu('Script Table as').getByRole('menuitem', { name: 'CREATE To', exact: true }).click()
    await menu('CREATE To').getByRole('menuitem', { name: destination, exact: true }).click()
    await expect(openMenus()).toHaveCount(0)
  }
  await scriptTo('Clipboard')
  await expect.poll(clipboard).toBe(createScript)
  const scriptFile = join(profile, 'dbo.Orders.sql')
  await application.evaluate(({ dialog }, path) => {
    globalThis.variaSaveDialogs = []
    dialog.showSaveDialog = async (_window, options) => { globalThis.variaSaveDialogs.push(options.defaultPath); return { canceled: false, filePath: path } }
  }, scriptFile)
  const tabCount = await tabs().count()
  await scriptTo('File…')
  await expect.poll(() => readFile(scriptFile, 'utf8').catch(() => null)).toBe(createScript)
  expect(await application.evaluate(() => globalThis.variaSaveDialogs.map(path => path.split(/[\\/]/).at(-1)))).toEqual(['dbo.Orders.sql'])
  await expect(tabs()).toHaveCount(tabCount)
  // One native dialog at a time: a script for File… that arrives while Save Grid Results is still open waits for it,
  // rather than opening a second modal dialog over it, and the page stays busy with it until then.
  await rm(scriptFile)
  await application.evaluate(({ dialog }, path) => {
    globalThis.variaSaveDialogs = []
    dialog.showSaveDialog = async (_window, options) => {
      globalThis.variaSaveDialogs.push(options.title)
      if (options.title !== 'Save Grid Results') return { canceled: false, filePath: path }
      await new Promise(resolve => { globalThis.variaReleaseGridSave = resolve })
      return { canceled: true }
    }
  }, scriptFile)
  await gridCell(anyResultGrid(page), 0, 0).first().click()
  await page.keyboard.press('Control+S')
  await expect.poll(() => application.evaluate(() => globalThis.variaSaveDialogs)).toEqual(['Save Grid Results'])
  await scriptTo('File…')
  await expect(toolbarButton(page, 'Open')).toBeDisabled()
  await page.waitForTimeout(500)
  expect(await application.evaluate(() => globalThis.variaSaveDialogs)).toEqual(['Save Grid Results'])
  await application.evaluate(() => globalThis.variaReleaseGridSave())
  await expect.poll(() => readFile(scriptFile, 'utf8').catch(() => null)).toBe(createScript)
  expect(await application.evaluate(() => globalThis.variaSaveDialogs)).toEqual(['Save Grid Results', 'Save SQL query'])
  await expect(toolbarButton(page, 'Open')).toBeEnabled()
  // Refresh on Tables reconciles that folder only. Tables can be filtered (explorer-smoke.mjs covers Filter Settings) and
  // offers New › Table… (table-designer-smoke.mjs).
  const kept = await (await row(...ordersPath)).getAttribute('id')
  await mkdir(join(control, 'extra'), { recursive: true })
  await writeFile(join(control, 'extra', 'tables'), '')
  const listed = { tables: await loads('tables'), databases: await loads('databases') }
  const tables = await openExplorerRowMenu(...ordersPath.slice(0, -1))
  expect(await labels()).toEqual(['New', 'Filter Settings…', 'Refresh'])
  await explorerMenu.getByRole('menuitem', { name: 'Refresh', exact: true }).click()
  await expect.poll(() => loads('tables')).toBe(listed.tables + 1)
  expect(await loads('databases')).toBe(listed.databases)
  // A table created meanwhile appears, and dbo.Orders keeps its row.
  await row(...ordersPath.slice(0, -1), 'dbo.Shipments')
  expect(await (await row(...ordersPath)).getAttribute('id')).toBe(kept)
  await rm(join(control, 'extra', 'tables'))
  // The keyboard: Shift+F10 opens the selected table's menu anchored flush to its row (below when it fits, or flipped
  // above to stay inside the viewport) with its first item active; so does the context-menu key. Focus stays on the
  // tree, which names the row as its active descendant.
  const table = await row(...ordersPath)
  await table.click()
  await expect(tree).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(explorerMenu.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true })).toBeFocused()
  await expect(table).toHaveAttribute('data-menu-target', '')
  const node = await table.boundingBox(), anchored = await explorerMenu.boundingBox(), windowBox = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const anchoredBelow = anchored.y >= node.y + node.height - 1 && anchored.y <= node.y + node.height + 30
  const anchoredAbove = anchored.y + anchored.height <= node.y + 1 && anchored.y + anchored.height >= node.y - 30
  expect(anchoredBelow || anchoredAbove, `menu y=${anchored.y}..${anchored.y + anchored.height}, row y=${node.y}..${node.y + node.height}`).toBe(true)
  expect(anchored.y).toBeGreaterThanOrEqual(0)
  expect(anchored.y + anchored.height).toBeLessThanOrEqual(windowBox.height)
  await page.keyboard.press('Escape')
  await expect(tree).toBeFocused()
  await expect(table).not.toHaveAttribute('data-menu-target')
  await page.keyboard.press('ContextMenu')
  await expect(explorerMenu.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  // The selected row scrolled out of the tree's view (as a mouse wheel leaves it): Shift+F10 scrolls it back into view
  // and opens its menu below it, inside the window; the tree's own scroll does not close the menu.
  await scrollSelectionAway()
  await page.keyboard.press('Shift+F10')
  await expect(explorerMenu.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true })).toBeFocused()
  const view = await tree.boundingBox(), revealed = await table.boundingBox(), placed = await explorerMenu.boundingBox(), viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  expect(revealed.y).toBeGreaterThanOrEqual(view.y - 1)
  expect(revealed.y + revealed.height).toBeLessThanOrEqual(view.y + view.height + 1)
  expect(placed.y).toBeGreaterThanOrEqual(revealed.y + revealed.height - 1)
  expect(placed.y + placed.height).toBeLessThanOrEqual(viewport.height)
  await page.waitForTimeout(300)
  await expect(explorerMenu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(tree).toBeFocused()
  await restoreTree()
  // Left moves to Tables, and F5 reloads it; the tree keeps focus.
  await page.keyboard.press('ArrowLeft')
  await expect(tables).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('F5')
  await expect.poll(() => loads('tables')).toBe(listed.tables + 2)
  expect(await loads('databases')).toBe(listed.databases)
  await expect(tree).toBeFocused()
  // A login's name (New Login… first, as in SSMS); the server's Disconnect needs no picker and keeps its offline root.
  await expandExplorerPath(page, 'server-a', 'Security', 'Logins')
  await openExplorerRowMenu('server-a', 'Security', 'Logins', 'sa')
  // The fixture's sa is disabled, so it offers Enable in place of Disable (D4b), as a SQL Server login Unlock… (D4d), and Delete
  // follows Rename as in SSMS (D4c); Properties, last, opens Login Properties (D2c).
  expect(await labels()).toEqual(['New Login…', 'Peek', 'Script Login as', 'Compare With…', 'Copy Name', 'Enable', 'Unlock…', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await explorerMenu.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
  await expect.poll(clipboard).toBe('[sa]')
  await openExplorerRowMenu('server-a')
  const tabsBeforeDisconnect = await tabs().count()
  await explorerMenu.getByRole('menuitem', { name: 'Disconnect', exact: true }).click()
  const disconnectPrompt = page.getByRole('dialog', { name: 'Disconnect server-a?', exact: true })
  await expect(disconnectPrompt).toBeVisible()
  await disconnectPrompt.getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
  await expect(disconnectPrompt).toHaveCount(0)
  const offlineServer = await explorerRow(page, 'server-a')
  await expect(offlineServer).toHaveAccessibleName('server-a (Disconnected)')
  await expect(offlineServer).not.toHaveAttribute('aria-expanded', 'true')
  await expect(tabs()).toHaveCount(tabsBeforeDisconnect)
  await expect(page.getByLabel('Query Server', { exact: true }).getByRole('option', { selected: true })).toHaveText('server-a Disconnected')
  await expect(quickInput(page)).toHaveCount(0)
  expect(await calls('connections.disconnect')).toHaveLength(1)
  console.log('Menus checks: Object Explorer menus for the empty area, a server, a database, a table, Tables, and a login, by mouse and keyboard.')

  // 13. Query Output: the results grid selects cells as SSMS does and copies them through the backend as tab-separated
  // text, by its menu, its keys, and Edit › Copy; Messages keep text selection, with Select All and Copy in their menu.
  await choose('File', 'Connect to Server…')
  const gridConnect = await connectDialogWindow(application)
  await gridConnect.dialog.getByLabel('Server Name', { exact: true }).fill('server-b')
  await gridConnect.dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(gridConnect.window, gridConnect.dialog)
  await typeSql('SELECT Id, Name, Note FROM dbo.Notes -- MENUS_GRID_FIXTURE')
  await page.keyboard.press('F5')
  const output = outputPane(page, { panel: 'results' })
  const grid = resultGrid(output), outputMenu = menu('Query output'), eol = process.platform === 'win32' ? '\r\n' : '\n'
  const cell = (row, column, of = grid) => gridCell(of, row, column), selected = () => grid.locator(gridPart.selectedCell)
  const outputLabels = () => menuItemNames(outputMenu)
  await expect(grid).toContainText('n3')
  // The grid is a named ARIA grid, so screen readers announce its place and size.
  await expect(queryOutput.getByRole('grid', { name: 'Result 1 of 1, 3 rows, 3 columns', exact: true })).toBeVisible()
  // Earlier steps shrank the window, so the output panel may be short. Every row must show: Playwright scrolls a cell
  // into view before pressing it, and that scroll would close a menu the press had just opened.
  await enlargeOutput(output)
  await expect.poll(() => grid.locator(gridPart.scroller).evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true)
  await expect(grid.getByRole('columnheader').nth(2)).toContainText('(No column name)')
  // A right-click selects the cell under it first; Copy copies its value.
  await cell(1, 2).click({ button: 'right', force: true })
  expect(await outputLabels()).toEqual(['Copy', 'Copy with Headers', 'Copy Special', 'Copy Column Name', 'Preview Cell', 'Select All', 'Sort Ascending', 'Sort Descending', 'Then Sort', 'Clear Sort', 'Filter', 'Highlight', 'Compare with Previous Result', 'Compare Results…', 'Pin as Baseline…', 'Pivot', 'Transpose', 'Fit Column', 'Columns', 'View', 'Save Results As…', 'Export All Results to Excel…', 'Close Just This Result', 'Close Results'])
  await expect(selected()).toHaveCount(1)
  await expect(cell(1, 2)).toHaveAttribute('aria-selected', 'true')
  await outputMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toBe('n2')
  await expect(grid).toBeFocused()
  // Shift extends; a right-click inside the selection keeps it.
  await cell(0, 0).click()
  await cell(2, 1).click({ modifiers: ['Shift'], force: true })
  await expect(selected()).toHaveCount(6)
  // In forced colors (Windows High Contrast) the selection shows in the system's selection colors, focused or not.
  await page.emulateMedia({ forcedColors: 'active' })
  const shade = locator => locator.evaluate(element => {
    for (let node = element; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor
      if (color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color)) return color
    }
    return ''
  })
  expect(await shade(cell(0, 0))).not.toBe(await shade(cell(0, 2)))
  await textbox().focus()
  expect(await shade(cell(0, 0))).not.toBe(await shade(cell(0, 2)))
  await page.emulateMedia({ forcedColors: null })
  await grid.focus()
  await cell(1, 1).click({ button: 'right', force: true })
  await expect(selected()).toHaveCount(6)
  await page.screenshot({ path: resolve('artifacts', 'menus-grid-dark.png') })
  await outputMenu.getByRole('menuitem', { name: 'Copy with Headers', exact: true }).click()
  await expect.poll(clipboard).toBe(['Id\t(No column name)', '1\ta', '2\tb', '3\tc'].join(eol))
  // Ctrl+click adds a block (⌘ on macOS, where Control+click opens the menu); blocks that share neither rows nor
  // columns are copied one after the other.
  await cell(0, 2).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'], force: true })
  await expect(selected()).toHaveCount(7)
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(['1\ta', '2\tb', '3\tc', 'NULL'].join(eol))
  // Ctrl+A and Ctrl+C in the focused grid, then Ctrl+Shift+C with headers.
  await expect(grid).toBeFocused()
  await page.keyboard.press('Control+A')
  await expect(selected()).toHaveCount(9)
  await page.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(['1\ta\tNULL', '2\tb\tn2', '3\tc\tn3'].join(eol))
  await page.keyboard.press('Control+Shift+C')
  await expect.poll(clipboard).toBe(['Id\t(No column name)\tNote', '1\ta\tNULL', '2\tb\tn2', '3\tc\tn3'].join(eol))
  // Click the label clear of Sort and Filter. Edit › Copy goes through Electron's copy role to the grid.
  await grid.getByRole('columnheader').nth(3).click({ position: { x: 10, y: 10 } })
  await expect(selected()).toHaveCount(3)
  await choose('Edit', 'Copy')
  await expect.poll(clipboard).toBe(['NULL', 'n2', 'n3'].join(eol))
  // Shift+F10 opens the grid's menu below its active cell.
  await cell(2, 0).click()
  await expect(matching(cell(2, 0), gridPart.activeCell)).toHaveCount(1)
  await page.keyboard.press('Shift+F10')
  await expect(outputMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeFocused()
  const activeCell = await cell(2, 0).boundingBox(), gridMenu = await outputMenu.boundingBox()
  expect(Math.abs(gridMenu.y - (activeCell.y + activeCell.height)) <= 1 || gridMenu.y + gridMenu.height <= activeCell.y + 1).toBe(true)
  await page.keyboard.press('Escape')
  await expect(grid).toBeFocused()
  // Messages: no Copy with Headers; Select All selects only the messages, which Copy then copies.
  await outputView(page, /^Messages/).click()
  const messages = messagesOf(page)
  await expect(messages).toBeVisible()
  await messages.locator('.view-line').first().click({ button: 'right', force: true })
  expect(await outputLabels()).toEqual(['Copy', 'Select All', 'Close Results'])
  await expect(outputMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await outputMenu.getByRole('menuitem', { name: 'Select All', exact: true }).click()
  await expect(messages.locator('[role="textbox"]')).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await outputMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(clipboard).toContain('(3 rows affected)')
  expect(await clipboard()).toContain('Completion time: ')
  expect(await clipboard()).not.toContain('SELECT')
  console.log('Menus checks: results grid cell selection and copying by menu, keys, and Edit › Copy, and the Messages menu.')

  // 14. Every surface, twice: each menu opens by mouse or keyboard, Escape closes all of it, the outline goes, and focus
  // returns where it was. Then the table's menu, with its submenus open, is captured in Dark and Light.
  await toolbarButton(page, 'Connect').click()
  const setupConnect = await connectDialogWindow(application)
  await setupConnect.dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await setupConnect.dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(setupConnect.window, setupConnect.dialog)
  await expandExplorerPath(page, ...ordersPath.slice(0, -1))
  await expandExplorerPath(page, 'server-a', 'Security', 'Logins')
  await expect(await row('server-a', 'Security', 'Logins', 'sa')).toBeVisible()
  await typeSql('SELECT Id, CustomerName FROM dbo.Orders -- MENUS_PLAN_FIXTURE')
  await page.keyboard.press('F5')
  await outputView(page, /^Results/).click()
  // The plan's result set is stacked below the first, as SSMS stacks them.
  const planGrid = resultGrid(page, 'Result 2')
  await expect(planGrid).toContainText('ShowPlanXML')
  // These presses skip the stability check. An element out of view is scrolled first, and the menu opens
  // only after the scroll event, which would otherwise close it. The find widget slides in, so a press there waits for
  // it to settle.
  const tap = (locator, options = {}) => locator.click({ force: true, ...options })
  const point = locator => locator.hover({ force: true })
  const rightClick = async (locator, { force = true } = {}) => {
    await locator.evaluate(element => new Promise(resolve => {
      let scroller = element.parentElement
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement
      const box = element.getBoundingClientRect(), view = scroller?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight }
      if (box.top >= view.top && box.bottom <= view.bottom) { resolve(); return }
      addEventListener('scroll', () => resolve(), { capture: true, once: true })
      setTimeout(resolve, 3000)
      element.scrollIntoView({ block: 'center' })
    }))
    await locator.click({ button: 'right', force })
  }
  const inMenubar = () => page.evaluate(() => !!document.activeElement?.closest('[role="menubar"]'))
  const dockTab = pane => page.locator('.dv-tab').filter({ has: paneTab(page, pane) })
  const fromEditor = open => async () => { await textbox().focus(); await open() }
  const findField = editorFindWidget(page).locator('.monaco-findInput .input').first(), firstTab = documentTabs(page).getByRole('tab').first()
  let menuView = page
  const surfaces = [
    ['File by mouse', fromEditor(() => tap(menubarItem('File'))), textbox()],
    ['Edit by Alt+E', fromEditor(() => page.keyboard.press('Alt+e')), textbox()],
    ['View by F10', fromEditor(async () => { for (const key of ['F10', 'ArrowRight', 'ArrowRight', 'ArrowDown']) await page.keyboard.press(key) }), textbox()],
    ['View › Theme › Dark Theme by hover', fromEditor(async () => {
      await tap(menubarItem('View'))
      await point(menu('View').getByRole('menuitem', { name: 'Theme', exact: true }))
      await point(menu('Theme').getByRole('menuitem', { name: 'Dark Theme', exact: true }))
      await expect(menu('Dark Theme')).toBeVisible()
    }), textbox()],
    ['Query › Connection by keyboard', fromEditor(async () => { await page.keyboard.press('Alt+q'); await page.keyboard.press('ArrowRight'); await expect(menu('Connection')).toBeVisible() }), textbox()],
    ['Window by mouse', fromEditor(() => tap(menubarItem('Window'))), textbox()],
    ['the editor by mouse', () => rightClick(editorViewLines(page).getByText('SELECT', { exact: true }).first()), textbox()],
    ['the editor by Shift+F10', fromEditor(() => page.keyboard.press('Shift+F10')), textbox()],
    ['the editor\'s Connection by the context-menu key', fromEditor(async () => { for (const key of ['ContextMenu', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowRight']) await page.keyboard.press(key); await expect(menu('Connection')).toBeVisible() }), textbox()],
    ['a query tab by mouse', async () => { await revealQueryTab(firstTab); await rightClick(firstTab, { force: false }) }, firstTab],
    ['a query tab by Shift+F10', async () => { await revealQueryTab(firstTab); await page.keyboard.press('Shift+F10') }, firstTab],
    ['a panel tab by mouse', () => rightClick(paneTab(page, 'explorer')), dockTab('explorer')],
    ['a panel tab by Shift+F10', async () => { await dockTab('editor').focus(); await page.keyboard.press('Shift+F10') }, dockTab('editor')],
    // Object Explorer's rows are not focusable: focus stays on the tree, which names the selected row.
    ['a server', () => openExplorerRowMenu('server-a'), tree],
    ['the Databases folder', () => openExplorerRowMenu('server-a', 'Databases'), tree],
    ['a database', () => openExplorerRowMenu('server-a', 'Databases', 'AppData'), tree],
    ['a Tables folder', () => openExplorerRowMenu(...ordersPath.slice(0, -1)), tree],
    ['a table\'s Script Table as › CREATE To', async () => {
      await openExplorerRowMenu(...ordersPath)
      await tap(explorerMenu.getByRole('menuitem', { name: 'Script Table as', exact: true }))
      await tap(menu('Script Table as').getByRole('menuitem', { name: 'CREATE To', exact: true }))
      await expect(menu('CREATE To')).toBeVisible()
    }, tree],
    ['a table by Shift+F10', async () => { await (await revealExplorerRow(page, ...ordersPath)).click(); await page.keyboard.press('Shift+F10') }, tree],
    ['the Logins folder', () => openExplorerRowMenu('server-a', 'Security', 'Logins'), tree],
    ['a login', () => openExplorerRowMenu('server-a', 'Security', 'Logins', 'sa'), tree],
    ['a results grid cell', async () => { await tap(outputView(page, /^Results/)); await rightClick(cell(0, 1)) }, grid],
    ['the results grid by Shift+F10', async () => { await grid.focus(); await page.keyboard.press('Shift+F10') }, grid],
    ['the second result set\'s grid', async () => { await rightClick(cell(0, 0, planGrid)) }, planGrid],
    ['Messages', async () => { await tap(outputView(page, /^Messages/)); await rightClick(messages.locator('.view-line').first()) }, messages.locator('[role="textbox"]')],
    ['the find widget\'s field', fromEditor(async () => { await page.keyboard.press('Control+F'); await expect(findField).toBeFocused(); await rightClick(findField, { force: false }) }), findField, () => page.keyboard.press('Escape')],
    ['a dialog\'s field', async () => {
      await tap(toolbarButton(page, 'Connect'))
      const opened = await connectDialogWindow(application)
      menuView = opened.window
      await rightClick(menuView.locator('#connect-server'))
    }, () => menuView.locator('#connect-server'), async () => {
      await pressToClose(menuView, 'Escape')
      await dialogClosed(menuView, 'Connect')
      menuView = page
    }]
  ]
  let opened = 0
  for (let round = 0; round < 2; round++) {
    for (const [label, open, restore, after] of surfaces) {
      await open()
      await expect(openMenusOf(menuView).first(), label).toBeVisible()
      opened++
      for (let presses = 0; presses < 5 && await openMenusOf(menuView).count(); presses++) await menuView.keyboard.press('Escape')
      await expect(openMenusOf(menuView), label).toHaveCount(0)
      await expect(menuView.locator('[data-menu-target]'), label).toHaveCount(0)
      // A title-bar menu closes to its menubar button; one more Escape leaves the menubar.
      if (await inMenubar()) await page.keyboard.press('Escape')
      if (restore) await expect(typeof restore === 'function' ? restore() : restore, label).toBeFocused()
      await after?.()
    }
  }
  expect(opened).toBeGreaterThanOrEqual(50)
  expect(failures).toEqual([])
  await tap(outputView(page, /^Results/))
  for (const mode of ['dark', 'light']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(appearance).toContain(`"mode": "${mode}"`)
    await expect.poll(async () => await variable('editor.background') === '#ffffff').toBe(mode === 'light')
    await openExplorerRowMenu(...ordersPath)
    await tap(explorerMenu.getByRole('menuitem', { name: 'Script Table as', exact: true }))
    await tap(menu('Script Table as').getByRole('menuitem', { name: 'CREATE To', exact: true }))
    await point(menu('CREATE To').getByRole('menuitem', { name: 'Clipboard', exact: true }))
    await expect(menu('CREATE To').getByRole('menuitem', { name: 'Clipboard', exact: true })).toBeFocused()
    await page.screenshot({ path: resolve('artifacts', `menus-${mode}.png`) })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(openMenus()).toHaveCount(0)
  }
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await expect.poll(appearance).toContain('"mode": "dark"')
  console.log(`Menus checks: ${opened} menus opened and closed across every surface, by mouse and keyboard, with focus restored each time.`)

  // Electron's role keys come from the hidden application menu, whose accelerators work only in a shown window: Ctrl+=
  // and Electron's own Zoom In key, Ctrl+Shift+= (Ctrl++), zoom in; Ctrl+- zooms out; Ctrl+0 resets.
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0], original = window.setTitleBarOverlay.bind(window)
    globalThis.__zoomOverlayHeights = []
    window.setTitleBarOverlay = options => {
      if (typeof options?.height === 'number') globalThis.__zoomOverlayHeights.push(options.height)
      return original(options)
    }
    window.show()
  })
  await toolbarButton(page, 'Connect').focus()
  for (const [key, modifiers, level, overlayHeight] of [['=', ['control'], 0.5, 43], ['=', ['control', 'shift'], 1, 47], ['-', ['control'], 0.5, 43], ['0', ['control'], 0, 39]]) {
    if (key === '-') {
      const target = await application.browserWindow(page)
      try {
        // Hiding removes native focus on every platform; BrowserWindow.blur is unsupported on Wayland.
        await target.evaluate(window => window.hide())
        await expect.poll(() => target.evaluate(window => window.isVisible())).toBe(false)
        await expect.poll(() => target.evaluate(window => window.isFocused())).toBe(false)
      } finally { await target.dispose() }
    }
    await nativeKey(key, modifiers)
    await expect.poll(zoomLevel, `${modifiers.join('+')}+${key}`).toBe(level)
    if (process.platform !== 'darwin') {
      await expect.poll(() => application.evaluate(() => globalThis.__zoomOverlayHeights.at(-1)), `overlay height after ${modifiers.join('+')}+${key}`).toBe(overlayHeight)
    }
  }
  await application.evaluate(({ BrowserWindow }) => { delete BrowserWindow.getAllWindows()[0].setTitleBarOverlay })
  // Ctrl+R from the operating system toggles the results pane here too, and neither it nor Ctrl+Shift+R reaches a reload
  // key of that menu: the page and its unsaved queries stay (a reload would ask about them first).
  await page.evaluate(() => { window.variaSentinel = 43 })
  await expect(queryOutput).toBeVisible()
  await nativeKey('R', ['control'])
  await expect(queryOutput).toHaveCount(0)
  await nativeKey('R', ['control'])
  await expect(queryOutput).toBeVisible()
  await nativeKey('R', ['control', 'shift'])
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
  expect((await page.evaluate(() => window.varia.health())).ok).toBe(true)
  expect(await page.evaluate(() => window.variaSentinel)).toBe(43)
  expect(await application.evaluate(() => globalThis.variaReloadPrompts)).toBe(0)
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide())
  console.log('Menus checks: Electron\'s zoom keys in a shown window, Ctrl+Shift+= included, and Ctrl+R and Ctrl+Shift+R there, which reload nothing.')

  // 15. Native context menus, as macOS shows them: main builds each from command ids and sends back the request's token
  // with the chosen id. The custom style refuses them; the app is relaunched with the native style, Electron's popups
  // are recorded (one is really shown), and choices are made as Electron would make them.
  expect(await page.evaluate(() => window.varia.menuStyle)).toBe('custom')
  const forged = { token: 1, menu: 'explorer.context', x: 10, y: 10, visible: ['explorer.copyName'], disabled: [], checked: [] }
  expect(await page.evaluate(request => window.varia.showContextMenu(request), forged)).toEqual({ ok: false, error: 'Native context menus are not in use.' })
  expect(failures).toEqual([])
  await application.close()
  application = await electron.launch({ ...launchOptions, env: { ...env, VARIA_SMOKE_MENU_STYLE: 'native' } })
  page = await application.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  expect(await page.evaluate(() => window.varia.menuStyle)).toBe('native')
  await application.evaluate(({ Menu }) => {
    globalThis.variaPopups = []
    globalThis.variaPopupMode = 'record'
    const show = Menu.prototype.popup
    const describe = menu => menu.items.map(item => item.type === 'separator' ? '---' : item.submenu ? [item.label, describe(item.submenu)] : item.label)
    Menu.prototype.popup = function (options) {
      globalThis.variaPopups.push({ menu: this, options, items: describe(this) })
      if (globalThis.variaPopupMode === 'fail') throw new Error('No popup.')
      if (globalThis.variaPopupMode === 'show') show.call(this, options)
    }
  })
  const popups = () => application.evaluate(() => globalThis.variaPopups.map(popup => ({ items: popup.items, x: popup.options.x, y: popup.options.y })))
  const popupMode = mode => application.evaluate((_electron, value) => { globalThis.variaPopupMode = value }, mode)
  /** Chooses an item of the latest popup as Electron does (roles get the focused window's contents) and closes it: Linux reports the choice first, macOS the close. */
  const pick = (id, order = 'choice first') => application.evaluate(({ BrowserWindow }, { id, order }) => {
    const popup = globalThis.variaPopups.at(-1), window = popup.options.window ?? BrowserWindow.getAllWindows()[0]
    const click = () => popup.menu.getMenuItemById(id).click(undefined, window, window.webContents)
    if (order === 'close first') { popup.options.callback(); click() } else { click(); popup.options.callback() }
  }, { id, order })
  // A text field in a dialog: Cut is Electron's role, acting on the field, which kept focus.
  await choose('File', 'Connect to Server…')
  const nativeConnect = await connectDialogWindow(application)
  const nativeField = nativeConnect.window.locator('#connect-server')
  await nativeField.fill('native-server')
  await nativeField.selectText()
  await nativeField.click({ button: 'right' })
  await expect.poll(async () => (await popups()).length).toBe(1)
  expect((await popups())[0].items).toEqual(['Undo', 'Redo', '---', 'Cut', 'Copy', 'Paste', 'Delete', '---', 'Select All'])
  await expect(openMenus()).toHaveCount(0)
  await expect(openMenusOf(nativeConnect.window)).toHaveCount(0)
  await pick('edit.cut@input.context')
  await expect(nativeField).toHaveValue('')
  await expect.poll(clipboard).toBe('native-server')
  await expect(nativeField).toBeFocused()
  await nativeField.fill('server-a')
  await nativeConnect.dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(nativeConnect.window, nativeConnect.dialog)
  await expandExplorerPath(page, ...ordersPath.slice(0, -1))
  const nativeTree = explorerTree(page), nativeTable = await explorerRow(page, ...ordersPath)
  await expect(nativeTable).toBeVisible()
  // A table's menu at the pointer: the catalogue's labels from main, the table outlined until it closes.
  const tableBox = await nativeTable.boundingBox()
  await nativeTable.click({ button: 'right', position: { x: 12, y: 6 } })
  await expect.poll(async () => (await popups()).length).toBe(2)
  const tablePopup = (await popups())[1]
  // Main titles the Script submenu from the request's key, and disables the verbs a table does not support.
  const verbs = names => names.map(name => [name, ['New Query Editor Window', 'File…', 'Clipboard']])
  const tableScripts = [...verbs(['CREATE To', 'ALTER To', 'CREATE OR ALTER To', 'DROP To', 'DROP And CREATE To']), '---', ...verbs(['SELECT To', 'INSERT To', 'UPDATE To', 'DELETE To']), '---', ...verbs(['EXECUTE To'])]
  expect(tablePopup.items).toEqual(['Select Top 1000 Rows', 'Peek', '---', ['Script Table as', tableScripts], 'View Dependencies', 'Compare With…', '---', 'Copy Name', '---', 'Rename', 'Delete', '---', 'Pin Object', '---', 'Refresh', '---', 'Properties'])
  expect(await application.evaluate(() => ['explorer.scriptAs', 'explorer.scriptAs.create', 'explorer.scriptAs.alter', 'explorer.scriptAs.execute']
    .map(id => globalThis.variaPopups.at(-1).menu.getMenuItemById(id).enabled))).toEqual([true, true, false, false])
  expect(Math.abs(tablePopup.x - (tableBox.x + 12))).toBeLessThanOrEqual(1)
  expect(Math.abs(tablePopup.y - (tableBox.y + 6))).toBeLessThanOrEqual(1)
  await expect(openMenus()).toHaveCount(0)
  await expect(nativeTable).toHaveAttribute('data-menu-target', '')
  await expect(nativeTree).toBeFocused()
  await expect(nativeTable).toHaveAttribute('aria-selected', 'true')
  await pick('explorer.scriptCreateToClipboard')
  await expect.poll(clipboard).toBe(createScript)
  await expect(nativeTable).not.toHaveAttribute('data-menu-target')
  await nativeTable.click({ button: 'right' })
  await expect.poll(async () => (await popups()).length).toBe(3)
  await pick('explorer.copyName', 'close first')
  await expect.poll(clipboard).toBe('[dbo].[Orders]')
  // Only the open menu's token counts: a choice from the table's older menu does not run on the server's.
  await (await explorerRow(page, 'server-a')).click({ button: 'right' })
  await expect.poll(async () => (await popups()).length).toBe(4)
  expect((await popups())[3].items).toEqual(['Connect…', 'Disconnect', 'Disconnect and Remove from Explorer', 'Environment…', '---', 'New Query', 'Activity Monitor', 'Search Objects…', 'New Cross-Engine SELECT…', 'View Recent Deadlocks…', '---', 'Copy Name', '---', 'Move Up', 'Move Down', '---', 'Refresh'])
  const queriesBefore = await tabs().count()
  await application.evaluate(() => { globalThis.variaPopups[2].menu.getMenuItemById('explorer.copyName').click() })
  await pick('explorer.newQuery')
  await expect(tabs()).toHaveCount(queriesBefore + 1)
  expect(await clipboard()).toBe('[dbo].[Orders]')
  // A real popup: Electron reports its close, which ends the outline.
  await popupMode('show')
  await nativeTable.click({ button: 'right' })
  await expect.poll(async () => (await popups()).length).toBe(5)
  await expect(nativeTable).toHaveAttribute('data-menu-target', '')
  await application.evaluate(({ BrowserWindow }) => { globalThis.variaPopups.at(-1).menu.closePopup(BrowserWindow.getAllWindows()[0]) })
  await expect(nativeTable).not.toHaveAttribute('data-menu-target')
  // Shift+F10 asks for the focused node's menu below it.
  await popupMode('record')
  await nativeTable.click()
  await page.keyboard.press('Shift+F10')
  await expect.poll(async () => (await popups()).length).toBe(6)
  const nodeBox = await nativeTable.boundingBox(), keyboardPopup = (await popups())[5]
  expect(keyboardPopup.y).toBeGreaterThanOrEqual(nodeBox.y + nodeBox.height - 1)
  expect(keyboardPopup.y).toBeLessThanOrEqual(nodeBox.y + nodeBox.height + 30)
  expect(keyboardPopup.x).toBeGreaterThanOrEqual(nodeBox.x - 30)
  await application.evaluate(() => globalThis.variaPopups.at(-1).options.callback())
  await expect(nativeTree).toBeFocused()
  // Scrolled out of view, the node comes back into view and the menu opens below it, inside the tree.
  await scrollSelectionAway()
  await page.keyboard.press('Shift+F10')
  await expect.poll(async () => (await popups()).length).toBe(7)
  const treeBox = await nativeTree.boundingBox(), shownBox = await nativeTable.boundingBox(), awayPopup = (await popups())[6]
  expect(shownBox.y).toBeGreaterThanOrEqual(treeBox.y - 1)
  expect(awayPopup.y).toBeGreaterThanOrEqual(shownBox.y + shownBox.height - 1)
  expect(awayPopup.y).toBeLessThanOrEqual(treeBox.y + treeBox.height + 1)
  await application.evaluate(() => globalThis.variaPopups.at(-1).options.callback())
  await expect(nativeTree).toBeFocused()
  await restoreTree()
  // When main cannot show a menu, the workbench shows the same one itself.
  await popupMode('fail')
  await nativeTable.click({ button: 'right' })
  const fallbackMenu = menu('Object Explorer')
  await expect(fallbackMenu).toBeVisible()
  expect(await menuItemNames(fallbackMenu)).toEqual(['Select Top 1000 Rows', 'Peek', 'Script Table as', 'View Dependencies', 'Compare With…', 'Copy Name', 'Rename', 'Delete', 'Pin Object', 'Refresh', 'Properties'])
  await page.keyboard.press('Escape')
  await expect(openMenus()).toHaveCount(0)
  await popupMode('record')
  // Main refuses foreign ids, disabled items that are not shown, and points off the window; roles and files are fixed lists.
  for (const change of [{ visible: ['file.save'] }, { disabled: ['explorer.refresh'] }, { x: -1 }]) {
    expect((await page.evaluate(request => window.varia.showContextMenu(request), { ...forged, ...change })).ok, JSON.stringify(change)).toBe(false)
  }
  for (const call of [() => window.varia.runRole('openExternal'), () => window.varia.revealSqlFile('x')]) expect((await page.evaluate(call)).ok).toBe(false)
  // Nor does an idle page get one: main shows a menu only in the focused window (the hidden smoke window never is) or
  // just after a click, tap, or key press in it, so a background page cannot put Paste where the user is working.
  expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(false)
  await page.waitForTimeout(1500)
  expect(await page.evaluate(request => window.varia.showContextMenu(request), { ...forged, menu: 'input.context', visible: ['edit.paste'] }))
    .toEqual({ ok: false, error: 'A native context menu needs the focused window or a click, tap, or key press in it.' })
  expect((await popups()).length).toBe(8)
  console.log('Menus checks: native context menus with their token round trip, roles on the focused field, the keyboard, the fallback, and none for an idle page.')

  // 16. Main's dialogs across the page's lifecycle, in fresh apps (fixtures/dialog-lifecycle.mjs): Restart asked for
  // twice restarts once; a crash's prompt waits for the open Save dialog and the dead page's queued save never opens,
  // but the dead page's open message box closes; the reload and not-responding prompts take their turn too; a quit
  // while a Script As save waits exits once the dialogs are answered, and one during the reload prompt survives Reload.
  // A renderer crash Chromium cannot see (a process spawned at the renderer's launch holds its channel) gets the crash
  // prompt from main's watchdog, once, and Reload brings the workbench back (in a new window, which takes over a quit the
  // lost page could not finish); Close there closes the window at once. While a long run (Create Catalog) runs, a window
  // close is refused naming it and the reload prompt names it.
  expect(failures).toEqual([])
  await application.close()
  application = undefined
  await dialogLifecycle(launchOptions)
  await rendererWatchdog(launchOptions)
  await longRunRefusals(launchOptions)
  console.log('Menus checks: Restart asked twice restarts once, a crash prompt waits for the open file dialog, drops the dead page\'s queued ones and closes its message box, the reload and not-responding prompts wait their turn, a quit waits for queued dialogs, and a quit during the reload prompt survives Reload; a renderer crash Chromium cannot see still gets one crash prompt, reloads and finishes a quit the lost page could not, and Close closes at once; a long run refuses the close and is named in the reload prompt.')

  // 17. Open transactions and running queries (fixtures/session-prompts.mjs), in a fresh app: F5 connects a disconnected
  // query first; no execution reads its transaction; closing, changing connection and quitting read it then and ask
  // SSMS's question (Yes commits, No rolls back, Cancel); an executing query is cancelled only when asked; and a crash
  // closes the open prompt.
  await sessionPrompts(launchOptions)

  // 18. A real server, when VARIA_TEST_SQL_SERVER is set, in a fresh app with themed menus: master's New Query runs on
  // master, and the server's Refresh reloads its lists without an error.
  if (process.env.VARIA_TEST_SQL_SERVER) {
    application = await electron.launch({ ...launchOptions, env: liveEnv })
    page = await application.firstWindow()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => failures.push(error.message))
    await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
    // The typed query makes exit ask about saving; answer Don't Save.
    await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
    await toolbarButton(page, 'Connect').click()
    const { window: liveConnectWin, dialog: connect } = await connectDialogWindow(application)
    await connect.getByLabel('Server Name', { exact: true }).fill(process.env.VARIA_TEST_SQL_SERVER)
    if (liveUser) {
      await connect.getByLabel('Authentication', { exact: true }).selectOption('sql')
      await connect.getByLabel('Login', { exact: true }).fill(liveUser)
      await connect.getByLabel('Password', { exact: true }).fill(process.env.VARIA_TEST_SQL_PASSWORD)
    } else await connect.getByLabel('Authentication', { exact: true }).selectOption('windows')
    await connect.getByLabel('Trust server certificate', { exact: true }).check()
    await submitConnect(liveConnectWin, connect, { timeout: 30000 })
    const liveServer = serverRows(page).first()
    await expect(liveServer).toBeVisible({ timeout: 30000 })
    const liveName = await explorerName(liveServer), wait = { timeout: 30000 }
    await expandExplorerPath(page, liveName, 'Databases', 'System Databases', wait)
    const master = await explorerRow(page, liveName, 'Databases', 'System Databases', 'master', wait), masterRow = await master.getAttribute('id')
    const liveTabs = await tabs().count()
    await master.click({ button: 'right' })
    await menu('Object Explorer').getByRole('menuitem', { name: 'New Query', exact: true }).click()
    await expect(tabs()).toHaveCount(liveTabs + 1)
    await expect(textbox()).toBeFocused()
    await expect(queryDatabase(page)).toHaveValue('master')
    await page.keyboard.insertText('SELECT DB_NAME()')
    await page.keyboard.press('F5')
    await expect(gridCell(anyResultGrid(page), 0, 0).first()).toHaveText('master', { timeout: 30000 })
    await liveServer.click({ button: 'right' })
    await menu('Object Explorer').getByRole('menuitem', { name: 'Refresh', exact: true }).click()
    // The server reconciles in place: what was expanded stays expanded and reloads, and master keeps its row.
    await expect.poll(async () => (await explorerRow(page, liveName, 'Databases', wait)).getAttribute('aria-expanded'), wait).toBe('true')
    await expect(await explorerRow(page, liveName, 'Databases', 'System Databases', wait)).toHaveAttribute('aria-expanded', 'true')
    await expect(explorerTree(page).locator(`${part.explorerProgressRow}, ${part.explorerErrorRow}`)).toHaveCount(0, wait)
    expect(await (await explorerRow(page, liveName, 'Databases', 'System Databases', 'master', wait)).getAttribute('id')).toBe(masterRow)
    // Monaco's empty live regions are alerts too; these are the workbench's error messages.
    await expect(banner(page).or(page.locator(part.explorerError)).or(errorMessages(page))).toHaveCount(0)
    console.log('Menus checks: a real server\'s master database opens a query on master from its menu, and the server refreshes in place, keeping what is expanded.')
  } else console.log('Menus checks: the live server step was skipped (VARIA_TEST_SQL_SERVER is not set).')

  expect(failures).toEqual([])
  console.log('Menus checks passed: title-bar menus by mouse, keyboard, F10, and Alt; submenus and theme choices; editing and zoom roles; the inactive title bar; the results pane toggle; context menus for the editor, query tabs, panel tabs, text fields, Object Explorer, and Query Output; results grid cell selection; every surface opened and closed twice; native context menus; main\'s dialogs across a restart, a crash and a quit; open-transaction and running-query prompts; and a live server when configured.')
} catch (error) {
  if (lastNativeInput) console.log('Native input focus:', { input: lastNativeInput, current: await application?.evaluate(({ BrowserWindow }, id) => {
    const window = BrowserWindow.fromId(id)
    return window && { focused: window.isFocused(), contentsFocused: window.webContents.isFocused(), visible: window.isVisible(), zoom: window.webContents.getZoomLevel() }
  }, lastNativeInput.windowId).catch(() => null) })
  await page?.screenshot({ path: resolve('artifacts', 'menus-failure.png') }).catch(() => {})
  console.log(await page?.evaluate(() => ({ focused: document.activeElement?.outerHTML.slice(0, 300), menus: document.querySelectorAll('[role="menu"]').length, errors: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent) })).catch(() => 'no page'))
  throw error
} finally {
  clearTimeout(watchdog)
  await application?.close().catch(() => application?.process()?.kill())
  await rm(profile, { recursive: true, force: true })
  await rm(control, { recursive: true, force: true })
}
