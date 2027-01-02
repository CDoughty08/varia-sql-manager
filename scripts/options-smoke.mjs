import { electron, expect } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expandExplorerPath, explorerRow } from './fixtures/explorer-tree.mjs'
import {
  activeDocument, documentTabId, dockQueryPopoutBack, gridCell, moveQueryToWindow, outputPane, resultGrid, backendReady, connectDialogWindow, dialogClosed, dialogWindow, documentTabSlots, editorText as editorTextOf, memoryIndicator, memorySaved, menubar, movePane, quickInput, optionsControls, optionsControlStarts, formattingRule, formattingInfo, formattingControls, optionsDescription, optionsForm, optionsHeading, optionsNotes, optionsPage, optionsSection, explorerTree, dockPopoutBack, popoutTab, queryServer,
  shortcutsInspector, shortcutsRow, shortcutsSearch, shortcutsSheet, shortcutsTable, submitConnect, tabStudio, tabStudioGroups, tabStudioTabEnvironment, tabStudioTabIcon, tabStyleCard, tabStyleCards, toasts, toolbarButton, warningBanner as warningBannerOf, expectEditorShown, pressToClose, clickToClose, editorTextbox, searchFieldOf
} from './fixtures/ui.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

// Tools › Options over the fake backend (tests/fixtures/backend.mjs, workbench mode), which records each request in
// calls.jsonl: the page tree, search, form and property-grid pages, what OK saves to settings.json and what the
// workbench then does with it, recovery from a damaged file, and migration from scripting-options.json.
await mkdir('artifacts', { recursive: true })
const control = await mkdtemp(resolve('artifacts', 'options-backend-'))
const mac = process.platform === 'darwin'
let profile, application, page
// Tools › Options opens in a dialog window of its own (popouts/DialogWindow.tsx): the page of that window while it is open.
let options
const failures = []
const watchdog = setTimeout(() => { console.error('Options suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 420000)

const settingsFile = () => workbenchProfile(profile, 'settings.json')
const stored = () => readFile(settingsFile(), 'utf8').then(JSON.parse, () => null)
async function launch(fresh = false, extra = {}) {
  if (fresh || !profile) profile = await mkdtemp(resolve('artifacts', 'options-profile-'))
  const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  // Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it.
  application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
}
// Unsaved queries make a normal exit ask first; answer Don't Save.
async function close() {
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
}
const textbox = () => editorTextbox(page)
const dialog = () => options.getByRole('dialog', { name: 'Options', exact: true })
const closed = () => dialogClosed(options, 'Options')
const tree = () => dialog().getByRole('tree', { name: 'Options pages', exact: true })
const node = name => tree().getByRole('treeitem', { name, exact: true })
const field = label => dialog().getByLabel(label, { exact: true })
const heading = () => optionsHeading(dialog())
const search = () => dialog().getByRole('searchbox', { name: 'Search Options', exact: true })
const controlShape = control => control.evaluate(element => {
  const style = getComputedStyle(element)
  return { height: element.getBoundingClientRect().height, radius: style.borderTopLeftRadius }
})
const searchIconFits = control => control.evaluate(element => {
  const icon = element.querySelector('[data-icon="search"]')?.getBoundingClientRect(), input = element.querySelector('input')
  const field = element.getBoundingClientRect(), textStart = input.getBoundingClientRect().left + parseFloat(getComputedStyle(input).paddingInlineStart)
  return !!icon && icon.left > field.left && icon.right <= textStart && Math.abs((icon.top + icon.bottom - field.top - field.bottom) / 2) < 1
})
const standardControl = { height: 26, radius: '4px' }
const denseControl = { ...standardControl, height: 22 }
const warningBanner = () => warningBannerOf(page)
const calls = async method => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method).map(call => call.params)
const nbsp = String.fromCharCode(160)
const editorText = async () => (await editorTextOf(page)).replaceAll(nbsp, ' ')
async function menu(id) {
  await application.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId)
    if (!item) throw new Error('Menu item missing: ' + itemId)
    item.click()
  }, id)
}
/** Tools › Options…: Alt+T, O on Windows and Linux; the menu item on macOS, whose ⌘, is a manual check. */
async function openOptions() {
  if (!mac) {
    await textbox().focus()
    await page.keyboard.press('Alt+t')
    await expect(page.getByRole('menu', { name: 'Tools', exact: true }).getByRole('menuitem', { name: 'Options…', exact: true })).toBeFocused()
    await page.keyboard.press('o')
  } else await menu('preferences.options')
  options = await dialogWindow(application, 'Options')
  options.setDefaultTimeout(15000)
  if (options !== page) options.on('pageerror', error => failures.push(error.message))
  await expect(dialog()).toBeVisible()
}
/** The Options window as main has it: its own OS window, kept above the main window, resizable, with only a close button. */
const optionsWindow = () => application.evaluate(({ BrowserWindow }) => {
  const window = BrowserWindow.getAllWindows().find(item => item.getTitle() === 'Options')
  return window && { parent: window.getParentWindow()?.getTitle().endsWith('Varia SQL Manager') ?? false, resizable: window.isResizable(), minimizable: window.isMinimizable(), maximizable: window.isMaximizable(), size: window.getContentSize() }
})
/** Shows a page by clicking each node of its path; a category shows its first page. */
async function showPage(...path) {
  for (const name of path) await node(name).click()
  await expect(heading()).toContainText(path.join(' › '))
}
const searchKey = mac ? 'Meta+e' : 'Control+e'
const treeNames = () => tree().getByRole('treeitem').evaluateAll(items => items.map(item => '  '.repeat(Number(item.getAttribute('aria-level')) - 1) + item.textContent))
const layout = () => options.evaluate(() => {
  const box = document.querySelector('[role="dialog"]').getBoundingClientRect()
  return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, overflow: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight }
})

try {
  await launch()
  // 0. SSMS's default, Keep tabs: Tab inserts a tab character, so an x typed before it leaves the tab filling to column 4.
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 1')
  await page.keyboard.press('Home')
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.insertText('x')
  await expect.poll(editorText).toBe('x   SELECT 1')
  console.log('Options checks: with the default settings, Tab inserts a tab character.')

  // 1. Tools › Options… opens on Environment › General with the search box focused; the tree holds SSMS's pages.
  await openOptions()
  await expect(search()).toBeFocused()
  await expect(search()).toHaveAttribute('placeholder', mac ? 'Search Options (⌘E)' : 'Search Options (Ctrl+E)')
  expect(await controlShape(searchFieldOf(search()))).toEqual(standardControl)
  expect(await searchIconFits(searchFieldOf(search()))).toBe(true)
  await expect(searchFieldOf(search())).toHaveCSS('outline-offset', '-2px')
  const footerMetrics = await options.evaluate(() => {
    const box = document.querySelector('[role="dialog"]').getBoundingClientRect()
    const buttons = [...document.querySelectorAll('[role="dialog"] button')]
    const reset = buttons.find(item => item.textContent?.trim() === 'Reset Page')?.getBoundingClientRect()
    const cancel = buttons.find(item => item.textContent?.trim() === 'Cancel')?.getBoundingClientRect()
    return {
      compatMode: document.compatMode,
      dialogBottomGap: innerHeight - box.bottom,
      leftGap: reset?.left,
      bottomGapLeft: reset ? innerHeight - reset.bottom : null,
      rightGap: cancel ? innerWidth - cancel.right : null,
      bottomGapRight: cancel ? innerHeight - cancel.bottom : null
    }
  })
  expect(footerMetrics.compatMode).toBe('CSS1Compat')
  expect(Math.abs(footerMetrics.dialogBottomGap)).toBeLessThan(1)
  expect(Math.abs(footerMetrics.leftGap - 16)).toBeLessThan(1)
  expect(Math.abs(footerMetrics.rightGap - 16)).toBeLessThan(1)
  expect(Math.abs(footerMetrics.bottomGapLeft - 8)).toBeLessThan(1)
  expect(Math.abs(footerMetrics.bottomGapRight - 8)).toBeLessThan(1)
  await expect(heading()).toHaveText('Environment › General')
  await expect(node('General').first()).toHaveAttribute('aria-selected', 'true')
  const themeModeGroup = dialog().getByRole('radiogroup', { name: 'Color Theme Mode', exact: true })
  await expect(themeModeGroup.getByRole('radio', { name: /^Dark/ })).toHaveAttribute('aria-checked', 'true')
  await expect(field('Dark Theme Palette')).toBeVisible()
  await themeModeGroup.getByRole('radio', { name: /^Light/ }).click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  await themeModeGroup.getByRole('radio', { name: /^Dark/ }).click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('dark')
  for (const name of ['Text Editor', 'Transact-SQL', 'Query Execution', 'Query Results', 'SQL Server Object Explorer']) await node(name).click()
  expect(await treeNames()).toEqual([
    'Environment', '  General', '  AutoRecover', '  Documents', '  Fonts and Colors', '  Shortcuts', '  Product Updates', '  Live Data', '  Object Explorer', '  Network', '  Connections', '  Query History', 'Text Editor', '  General', '  Editor Tab and Status Bar', '  Transact-SQL', '    General', '    IntelliSense', '    Tabs', '  GoogleSQL', '  Monaco Advanced', '  SQL Formatting', '  Query Hints', 'Query Execution', '  General', '  SQL Server', '  BigQuery', '  Safety & Guardrails',
    'Query Results', '  SQL Server', '    Results to Grid', '  BigQuery', 'SQL Server Object Explorer', '  Commands', '  Scripting', 'Activity Monitor',
    'SQL Server Integration Services'
  ])
  await expect(heading()).toHaveText('SQL Server Object Explorer › Commands')
  // The SSIS category has General (catalog live probe & SSIS Studio) and Remote Execution Host.
  await node('SQL Server Integration Services').click()
  await expect(heading()).toHaveText('SQL Server Integration Services › General')
  await expect(field('Update the SSIS Catalog in Object Explorer as it changes')).toBeChecked()
  await expect(field('Check the Catalog for Changes Every')).toHaveValue('30')
  await node('Commands').click()
  await expect(heading()).toHaveText('SQL Server Object Explorer › Commands')
  // The tree's keys: Up and Down show the page they reach, Left goes to the parent, Home to the first node.
  await node('Scripting').focus()
  await options.keyboard.press('ArrowUp')
  await expect(node('Commands')).toBeFocused()
  await options.keyboard.press('ArrowLeft')
  await expect(node('SQL Server Object Explorer')).toBeFocused()
  await options.keyboard.press('Home')
  await expect(node('Environment')).toBeFocused()
  await expect(heading()).toHaveText('Environment › General')
  // The description panel belongs to the page. The navigation keeps its height on Shortcuts, which has no panel.
  await node('Fonts and Colors').click()
  const treeHeight = () => tree().evaluate(element => element.getBoundingClientRect().height)
  const withPanel = await treeHeight()
  await node('Shortcuts').click()
  expect(await treeHeight()).toBe(withPanel)
  await expect(dialog().getByRole('heading', { name: 'Keyboard and mouse shortcuts', exact: true })).toBeVisible()
  await expect(shortcutsTable(dialog())).toBeVisible()
  expect(await controlShape(searchFieldOf(shortcutsSearch(dialog())))).toEqual(standardControl)
  expect(await searchIconFits(searchFieldOf(shortcutsSearch(dialog())))).toBe(true)
  expect(await controlShape(dialog().getByRole('combobox', { name: /^Mapping Scheme/ }))).toEqual(standardControl)
  // Ctrl+C on a row copies it as shown, its command by title: Command, Shortcut, Scope and Source, tab-separated.
  const firstCommand = shortcutsTable(dialog()).getByRole('row').filter({ has: options.getByRole('gridcell') }).first()
  await firstCommand.click()
  await application.evaluate(({ clipboard }) => clipboard.writeText('before'))
  await options.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c')
  await expect.poll(() => application.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/^[^\t\r\n]+\t[^\t\r\n]*\t[^\t\r\n]*\t[^\t\r\n]+$/)
  const copiedCommand = (await application.evaluate(({ clipboard }) => clipboard.readText())).split('\t')[0]
  expect((await firstCommand.getByRole('gridcell').first().innerText()).startsWith(copiedCommand)).toBe(true)
  await expect(optionsDescription(dialog())).toHaveCount(0)
  await dialog().getByRole('radio', { name: 'Keyboard', exact: true }).click()
  await dialog().getByRole('button', { name: /^Unbound/ }).click()
  await dialog().getByRole('radio', { name: 'Mouse', exact: true }).click()
  await expect(shortcutsSearch(dialog())).toHaveValue(/^@unbound\s*$/)
  await dialog().getByRole('button', { name: 'Clear filters', exact: true }).click()
  await expect(shortcutsSearch(dialog())).toBeFocused()
  expect(await controlShape(dialog().getByRole('combobox', { name: /: modifier$/ }).first())).toEqual(denseControl)
  // The Mouse view scrolls in one place: its rows' hidden texts do not stretch the page around it into a second, blank one.
  expect(await dialog().getByRole('combobox', { name: /: modifier$/ }).first().evaluate(element => {
    let scrollers = 0
    for (let at = element.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY) && at.scrollHeight > at.clientHeight + 1) scrollers++
    return scrollers
  })).toBe(1)
  // The inspector keeps its height: neither a locked command nor a recorded key (free or taken) resizes the table.
  await dialog().getByRole('radio', { name: 'All', exact: true }).click()
  const tableHeight = () => shortcutsTable(dialog()).evaluate(element => element.parentElement.getBoundingClientRect().height)
  const resting = await tableHeight()
  await shortcutsRow(dialog(), 'Add Cursors to Line Ends').click()
  await expect(shortcutsInspector(dialog(), 'Add Cursors to Line Ends')).toContainText('Editor key.')
  expect(await tableHeight()).toBe(resting)
  await shortcutsRow(dialog(), 'New Query').click()
  const captureTop = () => dialog().getByLabel('Press Shortcut Keys', { exact: true }).evaluate(element => element.getBoundingClientRect().top)
  const captureAt = await captureTop()
  await dialog().getByLabel('Press Shortcut Keys', { exact: true }).focus()
  await options.keyboard.press(mac ? 'Meta+o' : 'Control+o')
  await expect(shortcutsInspector(dialog(), 'New Query')).toContainText('is already used by')
  expect([await tableHeight(), await captureTop()]).toEqual([resting, captureAt])
  // Escape in the sheet Assign opened gives the focus back to Assign.
  await options.keyboard.press('Tab')
  await expect(dialog().getByRole('button', { name: 'Assign', exact: true })).toBeFocused()
  await options.keyboard.press('Enter')
  await expect(shortcutsSheet(dialog(), /is already used$/)).toBeVisible()
  await options.keyboard.press('Escape')
  await expect(dialog().getByRole('button', { name: 'Assign', exact: true })).toBeFocused()
  // A two-part shortcut can switch to the editor scope without losing the recorded keys or moving the table.
  const shortcutScope = dialog().getByLabel('Use New Shortcut In:', { exact: true })
  await dialog().getByLabel('Press Shortcut Keys', { exact: true }).focus()
  await options.keyboard.press('ControlOrMeta+k')
  await options.keyboard.press('ControlOrMeta+j')
  await expect(dialog().getByRole('button', { name: 'Assign', exact: true })).toBeDisabled()
  const useEditor = dialog().getByRole('button', { name: 'Use in SQL Query Editor' })
  await expect(useEditor).toBeVisible()
  expect([await tableHeight(), await captureTop()]).toEqual([resting, captureAt])
  await useEditor.click()
  await expect(shortcutScope).toHaveValue('queryEditor')
  await expect(shortcutScope).toBeFocused()
  await expect(dialog().getByRole('button', { name: 'Assign', exact: true })).toBeEnabled()
  // A page opens at its top, wherever the page before it was scrolled.
  await showPage('Text Editor', 'Query Hints', 'Inline')
  await optionsPage(dialog()).evaluate(element => { element.scrollTop = element.scrollHeight })
  expect(await optionsPage(dialog()).evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await node('Statements').click()
  await expect(heading()).toHaveText('Text Editor › Query Hints › Statements')
  expect(await optionsPage(dialog()).evaluate(element => element.scrollTop)).toBe(0)
  await showPage('Environment')
  // Fonts and Colors says where colors are set, shows the focused Size row in the bottom description pane, and previews Size live.
  await node('Fonts and Colors').click()
  await field('Size').focus()
  expect(await controlShape(field('Size'))).toEqual(standardControl)
  await expect(optionsNotes(dialog())).toHaveText('Colors come from the color theme (View › Theme).')
  await expect(optionsDescription(dialog())).toContainText('Size')
  const fontPreview = dialog().getByLabel('Editor font size preview', { exact: true }).locator('pre')
  await expect(fontPreview).toHaveCSS('font-size', '13px')
  // The editor's forced palette follows the system canvas, even with the opposite app theme selected.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    await options.emulateMedia({ forcedColors: 'active', colorScheme })
    const dark = colorScheme === 'dark'
    for (const [text, color] of [
      ['SELECT TOP', dark ? 'rgb(86, 156, 214)' : 'rgb(0, 0, 255)'],
      [';', dark ? 'rgb(255, 255, 0)' : 'rgb(0, 0, 0)'],
      ['AND', 'rgb(119, 136, 153)'], ['>=', 'rgb(119, 136, 153)']
    ]) {
      const token = fontPreview.getByText(text, { exact: true })
      await expect(token).toHaveCSS('forced-color-adjust', 'none')
      await expect(token).toHaveCSS('color', color)
    }
  }
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
  await options.emulateMedia({ forcedColors: null, colorScheme: null })
  await field('Size').fill('16')
  await expect(fontPreview).toHaveCSS('font-size', '16px')
  await field('Size').fill('13')
  // Every control starts on one line, the theme list and the widest segmented control included.
  const controlStarts = () => optionsControlStarts(dialog())
  await node('General').first().click()
  expect(await controlStarts()).toHaveLength(1)
  // Text Editor › Monaco Advanced: live preview responds to draft edits, section filter chips narrow rows & sync description, Live Preview toggles, and Reset Page restores defaults.
  await node('Monaco Advanced').click()
  await expect(heading()).toHaveText('Text Editor › Monaco Advanced')
  const monacoPreview = dialog().getByLabel('Monaco Advanced live preview', { exact: true })
  await expect(monacoPreview).toBeVisible()
  await expect(field('Highlight matching selections')).toBeChecked()
  expect(await controlStarts()).toHaveLength(1)
  // At the window's smallest size its widest controls still fit beside their labels: nothing scrolls sideways.
  const optionsFrame = await application.browserWindow(options)
  const usualSize = await optionsFrame.evaluate(frame => frame.getContentSize())
  await optionsFrame.evaluate(frame => frame.setContentSize(...frame.getMinimumSize()))
  await expect.poll(() => options.evaluate(() => innerWidth)).toBeLessThan(usualSize[0])
  expect(await optionsPage(dialog()).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0)
  await optionsFrame.evaluate((frame, size) => frame.setContentSize(...size), usualSize)
  await expect.poll(() => options.evaluate(() => innerWidth)).toBe(usualSize[0])
  const sections = dialog().getByRole('group', { name: 'Monaco Advanced sections', exact: true })
  const chipWidths = () => sections.getByRole('button').evaluateAll(chips => chips.map(chip => chip.getBoundingClientRect().width))
  const beforeSelection = await chipWidths()
  await sections.getByRole('button', { name: /^Minimap & scrolling/ }).click()
  await expect(field('Show minimap')).toBeVisible()
  expect(await chipWidths()).toEqual(beforeSelection)
  await expect(field('Highlight matching selections')).toHaveCount(0)
  await expect(dialog().getByText('Shows a miniature overview of the script beside the vertical scrollbar.', { exact: true })).toBeVisible()
  await field('Show minimap').check()
  await expect(monacoPreview).toContainText('Minimap')
  const previewToggle = dialog().getByRole('button', { name: 'Live Preview', exact: true })
  await expect(previewToggle).toHaveAttribute('aria-expanded', 'true')
  await previewToggle.click()
  await expect(monacoPreview).toHaveCount(0)
  await previewToggle.click()
  await expect(monacoPreview).toBeVisible()
  await sections.getByRole('button', { name: /^All / }).click()
  await expect(field('Highlight matching selections')).toBeVisible()
  await field('Enable sticky scroll').check()
  await expect(monacoPreview).toContainText('Sticky Scroll')
  await dialog().getByRole('button', { name: 'Reset Page', exact: true }).click()
  await expect(field('Show minimap')).not.toBeChecked()
  await expect(field('Enable sticky scroll')).not.toBeChecked()
  // Environment › AutoRecover has SSMS's defaults (on, every 5 minutes, kept 7 days); off greys both numbers.
  await node('AutoRecover').click()
  await expect(field('Save AutoRecover information')).toBeChecked()
  await expect(field('Save AutoRecover Information Every')).toHaveValue('5')
  await expect(field('Keep AutoRecover Information For')).toHaveValue('7')
  await field('Save AutoRecover information').uncheck()
  await expect(field('Save AutoRecover Information Every')).toBeDisabled()
  await expect(field('Save AutoRecover Information Every')).toHaveCSS('opacity', '0.5')
  await expect(field('Keep AutoRecover Information For')).toBeDisabled()
  await field('Save AutoRecover information').check()
  await expect(field('Keep AutoRecover Information For')).toBeEnabled()
  // Environment › Live Data (Varia's own page): hidden views pause after 2 s and stop after 5 min; off greys both delays.
  await node('Live Data').click()
  await expect(field('Pause live views that are hidden')).toBeChecked()
  await expect(field('Pause After Hidden For')).toHaveValue('2')
  await expect(field('Stop After Hidden For')).toHaveValue('5')
  await expect(field('Keep Chart History For')).toHaveValue('60')
  await field('Pause live views that are hidden').uncheck()
  await expect(field('Pause After Hidden For')).toBeDisabled()
  await expect(field('Stop After Hidden For')).toBeDisabled()
  await expect(field('Keep Chart History For')).toBeEnabled()
  await field('Pause live views that are hidden').check()
  await expect(field('Pause After Hidden For')).toBeEnabled()
  // Connections defaults to one silent startup reconnect attempt. This draft is discarded by Escape below.
  await node('Connections').click()
  await expect(heading()).toHaveText('Environment › Connections')
  await expect(field('Automatically reconnect on startup')).toBeChecked()
  await field('Automatically reconnect on startup').uncheck()
  console.log('Options checks: Alt+T, O opens Environment › General with the search box focused, the page tree has its expected pages and keys, AutoRecover has SSMS\'s defaults, and Connections enables startup reconnect by default.')

  // 2. Ctrl+E (⌘E) searches across all pages: "time-out" shows unified Search Results with breadcrumb links and
  // highlighted matches; Escape clears it, then prompts before discarding pending changes.
  await node('Shortcuts').focus()
  await options.keyboard.press(searchKey)
  await expect(search()).toBeFocused()
  await options.keyboard.type('time-out')
  expect(await treeNames()).toEqual(['Query Execution', '  SQL Server', '    General'])
  await expect(heading()).toHaveText('Search Results')
  await expect(optionsForm(dialog()).locator('mark')).toHaveText('Time-Out')
  await dialog().getByRole('button', { name: 'Query Execution › SQL Server › General ›', exact: true }).click()
  await expect(heading()).toHaveText('Query Execution › SQL Server › General')
  await dialog().getByRole('button', { name: 'Back to All Search Results', exact: true }).click()
  await expect(heading()).toHaveText('Search Results')
  // The key is the catalogue's options.focusSearch, a modal key: from a page's field it focuses the box and selects its
  // text, and Shift with it does nothing.
  await field('Execution Time-Out').focus()
  await options.keyboard.press(mac ? 'Meta+Shift+e' : 'Control+Shift+e')
  await expect(field('Execution Time-Out')).toBeFocused()
  await options.keyboard.press(searchKey)
  await expect(search()).toBeFocused()
  expect(await search().evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([0, 'time-out'.length])
  await options.keyboard.press('End')
  await options.keyboard.type('zzz')
  await expect(dialog().getByText('No settings match.', { exact: true })).toBeVisible()
  await options.keyboard.press('Escape')
  await expect(search()).toHaveValue('')
  await expect(dialog()).toBeVisible()
  // Connections has a pending change from step 1: Escape opens the inline discard confirmation in place of OK/Cancel.
  await options.keyboard.press('Escape')
  const keepEditing = dialog().getByRole('button', { name: 'Keep Editing', exact: true })
  await expect(keepEditing).toBeFocused()
  await expect(dialog().getByRole('button', { name: 'OK', exact: true })).toHaveCount(0)
  await expect(dialog().getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0)
  await keepEditing.click()
  await expect(dialog().getByRole('button', { name: 'OK', exact: true })).toBeVisible()
  await expect(dialog()).toBeVisible()
  await options.keyboard.press('Escape')
  await clickToClose(dialog().getByRole('button', { name: 'Discard Changes', exact: true }))
  await closed()
  console.log('Options checks: Ctrl+E shows unified Search Results with breadcrumbs, Escape clears it, and dirty Escape asks before discarding.')

  // 3. Changes across pages, one OK: settings.json holds exactly the changed keys, and each takes effect.
  await openOptions()
  // The dialog opens on the page last shown.
  await expect(heading()).toHaveText('Query Execution › SQL Server › General')
  await field('Execution Time-Out').fill('7')
  await node('Advanced').click()
  await field('Stop the script at the first batch that raises an error').check()
  await field('Stop the script at the first batch that raises an error').focus()
  // Every setting of the page waits for it, so it is said once, beside the title and not on a row.
  await expect(optionsPage(dialog()).getByText('Next execution', { exact: true })).toHaveCount(1)
  await expect(optionsForm(dialog())).not.toContainText('Next execution')
  await expect(optionsDescription(dialog())).toContainText('Applies to the next execution.')
  await expect(optionsDescription(dialog())).not.toContainText('SSMS')
  await showPage('Text Editor', 'Transact-SQL')
  await field('Word wrap').check()
  await node('Tabs').click()
  await field('Tab Size').fill('2')
  await expect(field('Indent Size')).toBeDisabled()
  // SSMS's default is Keep tabs; with Insert spaces, Tab inserts an indent's two columns as spaces.
  await dialog().getByRole('radio', { name: 'Insert spaces', exact: true }).click()
  await expect(dialog().getByRole('radio', { name: 'Insert spaces', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(field('Indent Size')).toBeEnabled()
  await field('Indent Size').fill('2')
  await showPage('SQL Server Object Explorer', 'Commands')
  await field('Value for Select Top <n> Rows Command').fill('50')
  await showPage('Environment', 'Object Explorer')
  await expect(field('Follow active query')).toBeChecked()
  await expect(field('Pinned Server Headers at Top')).toHaveValue('2')
  await expect(field('Pinned Server Headers at Bottom')).toHaveValue('2')
  await field('Follow active query').uncheck()
  await field('Pinned Server Headers at Top').fill('1')
  await field('Pinned Server Headers at Bottom').fill('3')
  await showPage('Environment', 'Connections')
  await expect(field('Automatically reconnect on startup')).toBeChecked()
  await field('Automatically reconnect on startup').uncheck()
  await clickToClose(dialog().getByRole('button', { name: 'OK', exact: true }))
  await closed()
  await expect.poll(stored).toEqual({ version: 1, values: {
    'environment.connections.autoReconnect': false,
    'objectExplorer.followActiveQuery': false, 'objectExplorer.pinnedServerHeadersBottom': 3, 'objectExplorer.pinnedServerHeadersTop': 1,
    'objectExplorer.selectTopRows': 50, 'queryExecution.executionTimeout': 7, 'queryExecution.stopOnError': true, 'textEditor.sql.indentSize': 2, 'textEditor.sql.tabSize': 2, 'textEditor.sql.tabs': 'spaces', 'textEditor.sql.wordWrap': true
  } })
  // Main refuses unknown keys and wrong types, and the file stays as it was.
  const refusals = await page.evaluate(async () => [await window.varia.updateSettings({ 'textEditor.unknown': true }), await window.varia.updateSettings({ 'textEditor.sql.tabSize': 'two' })].map(result => result.ok))
  expect(refusals).toEqual([false, false])
  expect((await stored()).values['textEditor.sql.tabSize']).toBe(2)
  // The editor: Tab inserts two spaces, and a long line wraps.
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 1')
  await page.keyboard.press('Home')
  await page.keyboard.press('Tab')
  await expect.poll(editorText).toBe('  SELECT 1')
  await page.keyboard.press('End')
  await page.keyboard.insertText(' -- ' + 'wrapped '.repeat(60))
  await expect.poll(() => page.locator('.monaco-editor .view-line').count()).toBeGreaterThan(1)
  // F5 on a connected query sends Options' time-out and stop-on-error.
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, connectDialog)
  // Connect closes before it binds the query to the new connection (App's finishConnected), and F5 on a query with none
  // asks to connect instead of running: wait for the query's server.
  await expect(queryServer(page)).not.toHaveValue('')
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 1')
  await page.keyboard.press('F5')
  await expect.poll(async () => (await calls('query.execute')).at(-1)).toMatchObject({ timeoutSeconds: 7, stopOnError: true, maxResultSets: 1000 })
  // Object Explorer's table menu titles Select Top with the Options value, and runs that many.
  if (!mac) {
    await expandExplorerPath(page, 'server-a', 'Databases', 'AppData', 'Tables')
    const orders = await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables', 'dbo.Orders')
    await orders.click({ button: 'right', force: true })
    const explorerMenu = page.getByRole('menu', { name: 'Object Explorer', exact: true })
    await explorerMenu.getByRole('menuitem', { name: 'Select Top 50 Rows', exact: true }).click()
    await expect.poll(async () => (await calls('query.execute')).at(-1)?.sql).toContain('SELECT TOP (50) [Id]')
  }
  console.log('Options checks: one OK saves only the changed settings, including startup reconnect and Follow active query with independent Object Explorer header limits.')

  // 4. OK refuses an out-of-range value, shows why and focuses the field; Cancel discards a draft across pages.
  await openOptions()
  await showPage('Query Execution', 'SQL Server')
  const validBorder = await field('Execution Time-Out').evaluate(element => getComputedStyle(element).borderTopColor)
  // The bounds show beforehand, and leaving the field checks it: the reason takes the unit's place, so no row moves.
  await expect(optionsDescription(dialog())).toContainText('Allowed: 0 to 86,400 seconds.')
  const timeoutTop = () => field('Execution Time-Out').evaluate(element => element.getBoundingClientRect().top)
  const pageHeight = () => optionsPage(dialog()).evaluate(element => element.scrollHeight)
  const nextRow = [await timeoutTop(), await pageHeight()]
  await field('Execution Time-Out').fill('99999')
  await options.keyboard.press('Tab')
  await expect(field('Execution Time-Out')).toHaveAttribute('aria-invalid', 'true')
  expect([await timeoutTop(), await pageHeight()]).toEqual(nextRow)
  await showPage('Text Editor', 'Transact-SQL', 'Tabs')
  await expect(heading()).toHaveText('Text Editor › Transact-SQL › Tabs')
  await field('Tab Size').fill('3')
  await showPage('Environment', 'Connections')
  await expect(field('Automatically reconnect on startup')).not.toBeChecked()
  await field('Automatically reconnect on startup').check()
  await dialog().getByRole('button', { name: 'OK', exact: true }).click()
  await expect(heading()).toHaveText('Query Execution › SQL Server › General')
  await expect(dialog().getByText('Enter a whole number from 0 to 86,400.', { exact: true }).first()).toBeVisible()
  await expect(field('Execution Time-Out')).toBeFocused()
  await expect(field('Execution Time-Out')).toHaveAttribute('aria-invalid', 'true')
  await expect(field('Execution Time-Out')).not.toHaveCSS('border-top-color', validBorder)
  await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
  await clickToClose(dialog().getByRole('button', { name: 'Discard Changes', exact: true }))
  await closed()
  expect((await stored()).values).toMatchObject({ 'environment.connections.autoReconnect': false, 'queryExecution.executionTimeout': 7, 'textEditor.sql.tabSize': 2 })
  await openOptions()
  await expect(field('Execution Time-Out')).toHaveValue('7')
  await showPage('Environment', 'Connections')
  await expect(field('Automatically reconnect on startup')).not.toBeChecked()
  await pressToClose(options, 'Escape')
  await closed()
  console.log('Options checks: OK names the bounds of an out-of-range value and focuses it; Cancel discards a draft across pages.')

  // 10. At 1024×768 the dialog fits; screenshots in Dark and Light (the window keeps this size from here on).
  await resizeContent(application, page, 1024, 768)
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1024)
  await openOptions()
  await node('SQL Server Object Explorer').click()
  await node('Scripting').click()
  expect(await layout()).toEqual({ inside: true, overflow: false })
  await options.screenshot({ path: resolve('artifacts', 'options-dark.png') })
  // A form page: checkboxes, number fields with their units, and radio buttons.
  await showPage('Text Editor', 'Transact-SQL', 'Tabs')
  expect(await layout()).toEqual({ inside: true, overflow: false })
  await options.screenshot({ path: resolve('artifacts', 'options-form-dark.png') })
  await pressToClose(options, 'Escape')
  await closed()
  await menu('theme.mode.light')
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  await openOptions()
  // The dialog window follows the theme, as popouts do.
  await expect.poll(() => options.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  expect(await layout()).toEqual({ inside: true, overflow: false })
  await options.screenshot({ path: resolve('artifacts', 'options-light.png') })
  await pressToClose(options, 'Escape')
  await closed()
  await menu('theme.mode.dark')
  console.log('Options checks: the dialog fits its window in Dark and Light (artifacts/options-dark.png, options-form-dark.png, options-light.png).')

  // 4b. Sections and alignment: Results to Grid groups its rows under headings, and every field and list on a page shares
  // one control column. The window is the main window's resizable child, and opens again at the size it was left.
  await openOptions()
  // Electron reports minimizable and maximizable only on Windows and macOS; on Linux the window manager decides, and
  // tests/popout-windows.test.ts checks that main asks for neither.
  expect(await optionsWindow()).toMatchObject({ parent: true, resizable: true, ...process.platform === 'linux' ? {} : { minimizable: false, maximizable: false } })
  await showPage('Query Results', 'SQL Server', 'Results to Grid')
  for (const name of ['Grid display', 'Copy and save', 'Limits and memory', 'Execution plan']) await expect(optionsSection(dialog(), name)).toBeVisible()
  await expect(optionsSection(dialog(), 'Execution plan').getByRole('switch', { name: 'Show outline', exact: true })).toBeChecked()
  // Copy and Save Results As have their own header settings: copy without by default, save with.
  await expect(optionsSection(dialog(), 'Copy and save').getByRole('switch', { name: 'Include column headers when copying the results', exact: true })).not.toBeChecked()
  await expect(optionsSection(dialog(), 'Copy and save').getByRole('switch', { name: 'Include column headers when saving the results', exact: true })).toBeChecked()
  await expect(optionsSection(dialog(), 'Execution plan').getByRole('spinbutton', { name: 'Outline Width', exact: true })).toHaveValue('220')
  await expect(optionsSection(dialog(), 'Limits and memory')).toContainText('0 = no limit')
  await expect(optionsSection(dialog(), 'Limits and memory')).toContainText('GiB · 0 = automatic')
  const resultsLayout = field('Show Results')
  expect(await controlShape(resultsLayout)).toEqual(standardControl)
  expect(await controlShape(dialog().getByRole('button', { name: 'OK', exact: true }))).toEqual(standardControl)
  // Transfer keyboard focus from the search box so the select shows its inset focus ring.
  await search().focus()
  for (let step = 0; step < 6; step++) {
    if (await resultsLayout.evaluate(el => el === document.activeElement)) break
    await options.keyboard.press('Tab')
  }
  await expect(resultsLayout).toBeFocused()
  await expect(resultsLayout).toHaveCSS('outline-offset', '-2px')
  const lefts = await optionsControls(dialog()).evaluateAll(controls => controls.map(control => Math.round(control.getBoundingClientRect().left)))
  expect(lefts.length).toBeGreaterThan(5)
  expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1)
  await optionsSection(dialog(), 'Execution plan').getByRole('spinbutton', { name: 'Outline Width', exact: true }).hover()
  await expect(optionsDescription(dialog()).locator('strong')).toHaveText('Outline Width')
  await showPage('Text Editor', 'Editor Tab and Status Bar')
  await expect(tabStudio(dialog())).toBeVisible()
  await expect(tabStyleCards(dialog())).toHaveCount(7)
  await expect(tabStyleCard(dialog(), 'abCombined')).toHaveAttribute('aria-checked', 'true')
  await expect(tabStudioGroups(dialog()).first()).toHaveAttribute('data-tab-style', 'abCombined')
  const thickness = tabStudio(dialog()).getByRole('combobox', { name: 'Bottom Indicator Bar Thickness', exact: true })
  await expect(thickness).toHaveValue('2')
  await expect(tabStudioGroups(dialog()).first()).toHaveCSS('--tab-bar-h', '2px')
  await thickness.selectOption('2.5')
  await expect(tabStudioGroups(dialog()).first()).toHaveCSS('--tab-bar-h', '2.5px')
  await expect(tabStudioTabIcon(dialog()).first()).toBeVisible()
  await expect(tabStudioTabEnvironment(dialog()).first()).toBeVisible()
  const opacity = dialog().getByRole('slider', { name: 'Inactive Tab Opacity', exact: true })
  const savedOpacity = await opacity.inputValue()
  const sliders = tabStudio(dialog()).getByRole('slider')
  await expect(sliders).toHaveCount(4)
  for (const slider of await sliders.all()) {
    await expect(slider).toHaveCSS('padding-left', '0px')
    await expect(slider).toHaveCSS('padding-right', '0px')
  }
  await opacity.press('End')
  await expect(opacity).toHaveValue('100')
  await expect(opacity).toHaveCSS('--tab-range-fill', '100%')
  await opacity.press('Home')
  await expect(opacity).toHaveValue('45')
  await expect(opacity).toHaveCSS('--tab-range-fill', '0%')
  await opacity.fill(savedOpacity)
  await tabStyleCard(dialog(), 'bottomBar').click()
  await expect(tabStudioGroups(dialog()).first()).toHaveAttribute('data-tab-style', 'bottomBar')
  await tabStyleCard(dialog(), 'abCombined').click()
  await expect(tabStudioGroups(dialog()).first()).toHaveAttribute('data-tab-style', 'abCombined')
  await expect(thickness).toHaveValue('2')
  await expect(tabStudioGroups(dialog()).first()).toHaveCSS('--tab-bar-h', '2px')
  await expect(field('Include database name')).toBeVisible()
  await showPage('SQL Server Object Explorer', 'Commands')
  expect(await controlShape(field('Value for Select Top <n> Rows Command'))).toEqual(standardControl)
  await showPage('Query Results', 'SQL Server', 'Results to Grid')
  // Searching a section's name finds its rows in unified Search Results and drills back into the page.
  await search().fill('execution plan')
  await expect(heading()).toHaveText('Search Results')
  await dialog().getByRole('button', { name: 'Query Results › SQL Server › Results to Grid ›', exact: true }).click()
  await expect(heading()).toHaveText('Query Results › SQL Server › Results to Grid')
  await search().fill('')
  // Rail splitter keyboard resize, Modified filter, Apply without closing, and per-row reset.
  const splitter = dialog().getByRole('separator', { name: 'Resize Options Navigation', exact: true })
  await splitter.focus()
  await options.keyboard.press('ArrowRight')
  await expect(splitter).toHaveAttribute('aria-valuenow', '236')
  await options.keyboard.press('Home')
  await expect(splitter).toHaveAttribute('aria-valuenow', '224')
  const outlineSwitch = optionsSection(dialog(), 'Execution plan').getByRole('switch', { name: 'Show outline', exact: true })
  // Modified counts only edits not saved yet: none on opening, the edit until Apply saves it.
  const modifiedPill = dialog().getByRole('group', { name: 'Filter options', exact: true }).getByRole('button', { name: /^Modified \d+$/ })
  await expect(modifiedPill).toHaveText('Modified 0')
  await outlineSwitch.uncheck()
  await expect(dialog()).toContainText('1 setting pending')
  await expect(modifiedPill).toHaveText('Modified 1')
  await modifiedPill.click()
  await expect(heading()).toHaveText('Modified Settings')
  await expect(dialog().getByRole('switch', { name: 'Show outline', exact: true })).toBeVisible()
  const applyButton = dialog().getByRole('button', { name: 'Apply', exact: true })
  await expect(applyButton).toBeEnabled()
  await applyButton.click()
  await expect(dialog()).toBeVisible()
  await expect(applyButton).toBeDisabled()
  await expect(dialog()).toContainText('Changes applied')
  await expect(modifiedPill).toHaveText('Modified 0')
  await expect(dialog()).toContainText('No unsaved changes.')
  await modifiedPill.click()
  await showPage('Query Results', 'SQL Server', 'Results to Grid')
  await optionsSection(dialog(), 'Execution plan').getByRole('button', { name: 'Reset Show outline', exact: true }).click()
  await expect(applyButton).toBeEnabled()
  await applyButton.click()
  await expect(applyButton).toBeDisabled()
  // A text field in the dialog window has its menu, by mouse and by Shift+F10; Escape closes the menu, not the dialog.
  const fieldMenu = options.getByRole('menu', { name: 'Text field', exact: true })
  await search().click({ button: 'right' })
  await expect(fieldMenu.getByRole('menuitem', { name: 'Paste', exact: true })).toBeVisible()
  await options.keyboard.press('Escape')
  await expect(fieldMenu).toHaveCount(0)
  await expect(search()).toBeFocused()
  await options.keyboard.press('Shift+F10')
  await expect(fieldMenu.getByRole('menuitem', { name: 'Undo', exact: true })).toBeFocused()
  await options.keyboard.press('Escape')
  await expect(search()).toBeFocused()
  await expect(dialog()).toBeVisible()
  // Tools › Options… again from the main window raises the open window rather than opening another; the main window
  // works beside it (the dialog is modeless), and keys in the dialog window stay the dialog's.
  const windowCount = application.windows().length
  await menu('preferences.options')
  await expect(heading()).toHaveText('Query Results › SQL Server › Results to Grid')
  expect(application.windows().length).toBe(windowCount)
  const tabs = () => documentTabSlots(page).count(), before = await tabs(), newQuery = mac ? 'Meta+n' : 'Control+n'
  await search().focus()
  await options.keyboard.press(newQuery)
  await options.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await tabs()).toBe(before)
  await textbox().filter({ visible: true }).focus()
  await page.keyboard.press(newQuery)
  await expect.poll(tabs).toBe(before + 1)
  await expect(dialog()).toBeVisible()
  // Smaller than the default and than CI's screens: a reopened window is kept 32 px inside the screen.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(item => item.getTitle() === 'Options').setContentSize(900, 600))
  await expect.poll(() => options.evaluate(() => [innerWidth, innerHeight])).toEqual([900, 600])
  await clickToClose(dialog().getByRole('button', { name: 'Cancel', exact: true }))
  await closed()
  await openOptions()
  expect((await optionsWindow()).size).toEqual([900, 600])
  await pressToClose(options, 'Escape')
  await closed()
  console.log('Options checks: Results to Grid shows its four sections with one aligned control column; the window is modeless, resizable and reopens at its last size.')

  // 4c. Text Editor › SQL Formatting (Formatter Studio): live preview reacts to a Casing rule toggle, Apply formats the
  // open query tab, and with Confirm before applying Rewrite rules enabled the Rewrite dialog appears in the Options
  // window and closes on Escape without closing Options or modifying the editor.
  await textbox().filter({ visible: true }).focus()
  await page.keyboard.press(mac ? 'Meta+a' : 'Control+a')
  await page.keyboard.insertText('select id from dbo.Orders where status = 1;')
  await expect.poll(editorText).toBe('select id from dbo.Orders where status = 1;')
  await openOptions()
  const sizeWindow = async (target, width, height) => {
    const handle = await application.browserWindow(target)
    try {
      await handle.evaluate((win, [w, h]) => win.setContentSize(w, h), [width, height])
      await expect.poll(() => target.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
    } finally { await handle.dispose() }
  }
  await sizeWindow(options, 960, 700)
  await showPage('Text Editor', 'SQL Formatting')
  const studioPreview = dialog().getByRole('region', { name: 'SQL formatting live preview', exact: true })
  const previewOutput = dialog().getByRole('region', { name: 'SQL formatting live preview output', exact: true })
  await expect(previewOutput).toContainText('SELECT')
  const sourcePicker = studioPreview.getByRole('combobox', { name: 'Preview SQL Source', exact: true })
  const reportButton = studioPreview.getByRole('button', { name: /^Formatting Report/ })
  const copyPreview = studioPreview.getByRole('button', { name: 'Copy', exact: true })
  const studioApply = studioPreview.getByRole('button', { name: 'Apply to Query', exact: true })
  const checkPreviewBar = async () => {
    const pane = await studioPreview.boundingBox()
    const controls = [sourcePicker, studioPreview.getByRole('radiogroup', { name: 'Preview View Mode' }), reportButton, copyPreview, studioApply]
    const boxes = await Promise.all(controls.map(control => control.boundingBox()))
    // Measure a copy with the same icon and font so a four-digit answer cannot shift the picker and view controls.
    expect(await reportButton.evaluate(button => {
      const copy = button.cloneNode(false)
      copy.style.cssText = 'position: absolute; visibility: hidden; width: max-content'
      copy.append(button.firstElementChild.cloneNode(true))
      button.after(copy)
      try {
        const clear = copy.getBoundingClientRect().width
        const count = document.createElement('span')
        count.textContent = '1024'
        copy.append(count)
        return copy.getBoundingClientRect().width - clear
      } finally { copy.remove() }
    })).toBe(0)
    const middle = boxes[0].y + boxes[0].height / 2
    let previousRight = pane.x
    for (const box of boxes) {
      expect(Math.abs(box.y + box.height / 2 - middle)).toBeLessThan(1)
      expect(box.x).toBeGreaterThanOrEqual(previousRight)
      previousRight = box.x + box.width
      expect(previousRight).toBeLessThanOrEqual(pane.x + pane.width)
    }
  }
  // Before any interaction, the rules and the sample's first SELECT are both above the description pane.
  for (const width of [960, 1200]) {
    if (width !== 960) await sizeWindow(options, width, 700)
    await checkPreviewBar()
    expect(await optionsPage(dialog()).evaluate(page => page.scrollTop)).toBe(0)
    await expect(formattingRule(dialog(), 'Max Line Width')).toBeInViewport({ ratio: 1 })
    await expect(previewOutput.getByText(/^\s*SELECT\b/).first()).toBeInViewport()
  }
  await sizeWindow(options, 960, 700)
  await dialog().getByRole('searchbox', { name: 'Search Formatting Rules' }).fill('Keyword case')
  const kwCase = dialog().getByRole('combobox', { name: 'Keyword Case', exact: true })
  await kwCase.focus()
  await expect(optionsDescription(dialog()).locator('strong')).toHaveText('Keyword Case')
  await kwCase.selectOption('lower')
  await expect(previewOutput).toContainText('select')
  await expect(previewOutput).not.toContainText('SELECT')
  await expect(kwCase).toBeInViewport({ ratio: 1 })
  await expect(previewOutput.getByText(/^\s*select\b/).first()).toBeInViewport()
  await kwCase.selectOption('upper')
  await expect(previewOutput).toContainText('SELECT')
  await sourcePicker.selectOption('currentEditor')
  await expect(previewOutput).toContainText('SELECT id FROM dbo.Orders WHERE status = 1;')
  await expect(studioApply).toBeEnabled()
  await studioApply.click()
  await expect.poll(editorText).toBe('SELECT id FROM dbo.Orders WHERE status = 1;')
  const confirmRewrite = field('Confirm before applying Rewrite rules')
  await confirmRewrite.check()
  await expect(confirmRewrite).toBeChecked()
  const rewriteToggle = dialog().getByRole('group', { name: 'Rule classes in this profile', exact: true }).getByRole('switch', { name: /Rewrite/ })
  await rewriteToggle.check()
  await dialog().getByRole('radio', { name: /^Show All \d+$/ }).click()
  await dialog().getByRole('searchbox', { name: 'Search Formatting Rules', exact: true }).fill('WHERE anchor')
  await dialog().getByRole('combobox', { name: 'WHERE Anchor', exact: true }).selectOption('1=1')
  await expect(previewOutput).toContainText('WHERE 1 = 1 AND status = 1;')
  await expect(studioApply).toBeEnabled()
  await expect(dialog().getByRole('button', { name: 'Apply', exact: true })).toBeEnabled()
  const reportDialog = dialog().getByRole('dialog', { name: 'Formatting Report', exact: true })
  await reportButton.press('Enter')
  await expect(reportDialog).toBeFocused()
  await options.keyboard.press('Enter')
  await expect(reportDialog).toBeFocused()
  await expect(dialog().getByRole('button', { name: 'Apply', exact: true })).toBeEnabled()
  await options.keyboard.press('Escape')
  await expect(reportButton).toBeFocused()
  await reportButton.click()
  await reportButton.focus()
  await expect(reportDialog).toBeVisible()
  await options.keyboard.press('Tab')
  await expect(reportDialog).toHaveCount(0)
  await expect(copyPreview).toBeFocused()
  await options.keyboard.press('Tab')
  await expect(studioApply).toBeFocused()
  await options.keyboard.press('Enter')
  const rewriteDialog = options.getByRole('dialog', { name: /^Apply \d+ Rewrite changes?\?$/ })
  await expect(rewriteDialog).toBeVisible()
  await expect(rewriteDialog.getByRole('button', { name: 'Apply Rewrite Changes', exact: true })).toBeFocused()
  await options.keyboard.press('Escape')
  await expect(rewriteDialog).toHaveCount(0)
  await expect(dialog()).toBeVisible()
  expect(await editorText()).toBe('SELECT id FROM dbo.Orders WHERE status = 1;')
  await confirmRewrite.uncheck()

  const bar = dialog().getByRole('region', { name: 'Formatting profile bar' })
  const height = async control => control.evaluate(el => el.getBoundingClientRect().height)
  const denseHeight = await height(bar.getByRole('button', { name: 'Duplicate', exact: true }))
  for (const name of ['New', 'Rename', 'Delete', 'Import…', 'Export…', 'Detect Style', 'Clear T-SQL Default']) {
    expect(await height(bar.getByRole('button', { name, exact: true }))).toBe(denseHeight)
  }
  expect(await height(bar.getByRole('combobox', { name: 'T-SQL Default Formatting Profile' }))).toBe(denseHeight)
  const trustButton = bar.getByRole('button', { name: /^Folder Trust \(\d+\)$/ })
  await trustButton.press('Enter')
  const trustDialog = dialog().getByRole('dialog', { name: 'SQL Folder Trust' })
  await expect.poll(() => trustDialog.evaluate(el => el.contains(el.ownerDocument.activeElement))).toBe(true)
  await options.keyboard.press('Enter')
  await expect(trustDialog).toBeVisible()
  await options.keyboard.press('Escape')
  await expect(trustButton).toBeFocused()
  const newProfile = bar.getByRole('button', { name: 'New', exact: true })
  await newProfile.press('Enter')
  const creation = dialog().getByRole('dialog', { name: 'Create formatting profile' })
  await expect(creation.getByRole('textbox')).toBeFocused()
  await creation.getByRole('button', { name: 'Cancel' }).press('Enter')
  await expect(newProfile).toBeFocused()
  const rename = bar.getByRole('button', { name: 'Rename', exact: true })
  await rename.click()
  const profileName = dialog().getByRole('textbox', { name: 'Rename Profile' })
  await expect(profileName).toBeFocused()
  await profileName.press(mac ? 'Meta+a' : 'Control+a')
  await options.keyboard.insertText('New profile name')
  await expect(profileName).toHaveValue('New profile name')
  await options.keyboard.press('Escape')
  await expect(rename).toBeFocused()
  await rename.press('Enter')
  await expect(profileName).toBeFocused()
  await options.keyboard.press('Tab')
  await options.keyboard.press('Tab')
  await options.keyboard.press('Enter')
  await expect(rename).toBeFocused()
  const removeProfile = bar.getByRole('button', { name: 'Delete', exact: true })
  await removeProfile.click()
  const deletion = dialog().getByRole('dialog', { name: 'Confirm delete formatting profile' })
  await expect(deletion.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await options.keyboard.press('Escape')
  await expect(removeProfile).toBeFocused()
  await removeProfile.press('Enter')
  await expect(deletion.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await options.keyboard.press('Enter')
  await expect(removeProfile).toBeFocused()
  const ruleSearch = dialog().getByRole('searchbox', { name: 'Search Formatting Rules' })
  const ruleList = dialog().getByRole('region', { name: 'Formatting rules list' })
  const checkRule = async rule => {
    const info = await formattingInfo(rule).boundingBox(), controls = await formattingControls(rule).boundingBox()
    expect(info.y + info.height <= controls.y || info.x + info.width <= controls.x).toBe(true)
    expect(await ruleList.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await ruleSearch.fill('Keyword case')
  const keywordRule = formattingRule(dialog(), 'Keyword Case')
  await keywordRule.getByRole('button', { name: 'T|BQ', exact: true }).click()
  await expect(keywordRule.getByRole('combobox')).toHaveCount(2)
  await checkRule(keywordRule)
  await expect(keywordRule.getByRole('button', { name: 'Reset Keyword Case to Base' })).toBeVisible()
  await ruleSearch.fill('Per-context comma')
  const commaRule = formattingRule(dialog(), 'Per-Context Comma Overrides')
  await expect(commaRule.getByRole('combobox')).toHaveCount(10)
  await checkRule(commaRule)
  expect(await commaRule.getByRole('combobox').evaluateAll(fields => fields.every(el =>
    el.labels[0].firstElementChild.getBoundingClientRect().right <= el.getBoundingClientRect().left))).toBe(true)

  // The rail consumes part of the content area. Verify both layouts with real native sizes.
  for (const width of [800, 960]) {
    await sizeWindow(options, width, 600)
    await checkRule(commaRule)
    await checkPreviewBar()
    const list = await ruleList.boundingBox(), preview = await studioPreview.boundingBox()
    expect(preview.y >= list.y + list.height).toBe(width === 800)
    for (const name of ['Diff', 'Formatted']) {
      await studioPreview.getByRole('radio', { name, exact: true }).click()
      await previewOutput.scrollIntoViewIfNeeded()
      expect(await previewOutput.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(96)
      await expect(previewOutput).toContainText('SELECT')
    }
  }

  await dialog().getByRole('button', { name: 'Set as T-SQL Default', exact: true }).click()
  await expect(bar.getByText(/Active .T-SQL./)).toContainText('Custom')
  // Promotion removes its focused button. The modal guard recovers focus on the next frame.
  await expect.poll(() => dialog().evaluate(el => el.contains(el.ownerDocument.activeElement))).toBe(true)
  await pressToClose(options, 'Escape')
  await closed()
  const checkProfilePicker = async target => {
    await editorTextbox(target).filter({ visible: true }).focus()
    await target.keyboard.press(mac ? 'Meta+k' : 'Control+k')
    await target.keyboard.press('f')
    const profiles = target.getByRole('listbox', { name: 'SQL formatting profiles' })
    await expect(profiles).toBeFocused()
    await expect(profiles.getByRole('option', { selected: true })).toContainText('Active')
    const selected = profiles.getByRole('option', { selected: true })
    const studio = target.getByRole('dialog', { name: 'Format SQL with Profile' }).getByRole('button', { name: 'Studio…' })
    await expect(studio).toBeInViewport({ ratio: 1 })
    const visibleSelection = () => profiles.evaluate(list => {
      const row = list.ownerDocument.getElementById(list.getAttribute('aria-activedescendant'))
      if (!row || row.getAttribute('aria-selected') !== 'true') return false
      const box = row.getBoundingClientRect(), top = list.getBoundingClientRect().top + list.clientTop
      return box.top >= top - 1 && box.bottom <= top + list.clientHeight + 1
    })
    await expect.poll(visibleSelection).toBe(true)
    await expect(selected).toBeInViewport({ ratio: 1 })
    for (const key of ['Home', 'End', 'ArrowDown']) {
      await target.keyboard.press(key)
      await expect.poll(visibleSelection).toBe(true)
      await expect(selected).toBeInViewport({ ratio: 1 })
    }
    await target.keyboard.press('Escape')
    await expect(profiles).toHaveCount(0)
  }
  await checkProfilePicker(page)
  const pickerWindow = await moveQueryToWindow(application, activeDocument(page))
  pickerWindow.on('pageerror', error => failures.push(error.message))
  await sizeWindow(pickerWindow, 420, 280)
  await checkProfilePicker(pickerWindow)
  await dockQueryPopoutBack(pickerWindow)
  console.log('Options checks: Formatter Studio live preview reacts to Casing changes, Apply updates the open query tab, and the Rewrite confirmation dialog stays in the Options window and closes on Escape.')

  // 5. A restart keeps the values; Alt+Z toggles word wrap and saves it.
  await close()
  await launch()
  await openOptions()
  await showPage('Text Editor', 'Transact-SQL')
  await expect(field('Word wrap')).toBeChecked()
  await showPage('Environment', 'Object Explorer')
  await expect(field('Follow active query')).not.toBeChecked()
  await expect(field('Pinned Server Headers at Top')).toHaveValue('1')
  await expect(field('Pinned Server Headers at Bottom')).toHaveValue('3')
  await showPage('Environment', 'Connections')
  await expect(field('Automatically reconnect on startup')).not.toBeChecked()
  await pressToClose(options, 'Escape')
  await closed()
  if (!mac) {
    await textbox().focus()
    await page.keyboard.press('Alt+z')
    await expect.poll(async () => (await stored())?.values['textEditor.sql.wordWrap']).toBeUndefined()
    await page.keyboard.press('Alt+z')
    await expect.poll(async () => (await stored())?.values['textEditor.sql.wordWrap']).toBe(true)
  }
  console.log('Options checks: the values survive a restart, and Alt+Z saves word wrap.')

  // 5b. Environment › Shortcuts: New Query's Ctrl+N removed and Shift+F9 assigned. Cancel discards both; OK stores them in
  // shortcuts.json and applies them to the File menu, the main window's keys and a popout's; a file that is not a
  // shortcuts file is refused without changing anything; Reset All brings Ctrl+N back.
  const newKey = mac ? '⌘N' : 'Ctrl+N'
  const shortcutsFile = () => readFile(join(profile, 'shortcuts.json'), 'utf8').then(JSON.parse, () => null)
  const fileMenuKeys = async () => {
    await menubar(page).getByRole('menuitem', { name: 'File', exact: true }).click()
    const item = page.getByRole('menu', { name: 'File', exact: true }).getByRole('menuitem', { name: 'New Query', exact: true })
    await expect(item).toBeVisible()
    const keys = await item.getAttribute('aria-keyshortcuts')
    await page.keyboard.press('Escape')
    return keys
  }
  const editor = () => textbox().filter({ visible: true })
  /** Presses a key after `focus` in `target`'s window, and checks how many query tabs it opened (0 or 1). */
  const opens = async (target, focus, key, count) => {
    const queryTabs = async () => await documentTabSlots(page).count() + (target === page ? 0 : await documentTabSlots(target).count())
    const before = await queryTabs()
    await focus()
    await target.keyboard.press(key)
    if (count) return expect.poll(queryTabs).toBe(before + count)
    // A key that runs nothing changes nothing: two frames are enough for one that would.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await queryTabs()).toBe(before)
  }
  async function remapNewQuery() {
    await openOptions()
    await node('Shortcuts').click()
    await shortcutsSearch(dialog()).fill('New Query')
    await shortcutsRow(dialog(), 'New Query').click()
    const inspector = shortcutsInspector(dialog(), 'New Query')
    await inspector.getByRole('button', { name: 'Remove ' + newKey, exact: true }).click()
    const capture = inspector.getByLabel('Press Shortcut Keys', { exact: true })
    await capture.focus()
    await options.keyboard.press('Shift+F9')
    await expect(capture).toHaveValue(mac ? '⇧F9' : 'Shift+F9')
    await inspector.getByRole('button', { name: 'Assign', exact: true }).click()
    await expect(dialog()).toContainText('2 shortcuts pending')
  }
  if (!mac) {
    await remapNewQuery()
    await dialog().getByRole('button', { name: 'Cancel', exact: true }).click()
    await clickToClose(dialog().getByRole('button', { name: 'Discard Changes', exact: true }))
    await closed()
    expect(await shortcutsFile()).toBeNull()
    expect(await fileMenuKeys()).toBe('Control+N')

    await remapNewQuery()
    await clickToClose(dialog().getByRole('button', { name: 'OK', exact: true }))
    await closed()
    await expect.poll(async () => (await shortcutsFile())?.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: 'file.new', key: 'mod+n', remove: true }), expect.objectContaining({ command: 'file.new', key: 'shift+f9' })
    ]))
    await expect.poll(fileMenuKeys).toBe('Shift+F9')
    await opens(page, () => editor().focus(), 'Control+n', 0)
    await opens(page, () => editor().focus(), 'Shift+F9', 1)
    // Check Shift+F9 with focus in a Results grid and in Object Explorer, each in its own window.
    await toolbarButton(page, 'Connect').click()
    const { window: popoutConnectWin, dialog: popoutConnectDialog } = await connectDialogWindow(application)
    await popoutConnectDialog.getByLabel('Server Name', { exact: true }).fill('server-a')
    await popoutConnectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
    await submitConnect(popoutConnectWin, popoutConnectDialog)
    await expect(queryServer(page)).not.toHaveValue('')
    const documentId = await documentTabId(activeDocument(page))
    await editor().focus()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('SELECT 1')
    await page.keyboard.press('F5')
    const rows = target => resultGrid(outputPane(target, { panel: 'results', documentId }))
    await expect(gridCell(rows(page), 0, 0)).toBeVisible()
    const results = await moveQueryToWindow(application, activeDocument(page))
    results.on('pageerror', error => failures.push(error.message))
    await opens(results, async () => {
      await results.bringToFront()
      await gridCell(rows(results), 0, 0).click()
      await expect(rows(results)).toBeFocused()
    }, 'Shift+F9', 1)
    await dockQueryPopoutBack(results)
    await expect(explorerTree(page)).toBeVisible()
    const popped = application.waitForEvent('window', { timeout: 30000 })
    await movePane(page, 'explorer', 'window')
    const explorer = await popped
    explorer.setDefaultTimeout(15000)
    explorer.on('pageerror', error => failures.push(error.message))
    await expect(popoutTab(explorer, 'explorer')).toHaveAttribute('aria-selected', 'true')
    await opens(explorer, async () => {
      await explorer.bringToFront()
      await explorerTree(explorer).focus()
      await expect(explorerTree(explorer)).toBeFocused()
    }, 'Shift+F9', 1)
    await dockPopoutBack(explorer)
    await expect(explorerTree(page)).toBeVisible()

    // Import refuses a file that is not a shortcuts file, and says nothing changed.
    const notShortcuts = join(control, 'not-shortcuts.json')
    await writeFile(notShortcuts, 'this is not JSON')
    await application.evaluate(({ dialog: dialogs }, path) => { dialogs.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, notShortcuts)
    await openOptions()
    await node('Shortcuts').click()
    await dialog().getByRole('button', { name: 'Import…', exact: true }).click()
    const refused = shortcutsSheet(dialog(), 'This file cannot be imported')
    await expect(refused).toContainText('Nothing was changed.')
    await refused.getByRole('button', { name: 'OK', exact: true }).click()
    await expect(refused).toHaveCount(0)
    await expect(dialog()).not.toContainText('pending')

    // Reset All, then OK: the file keeps no bindings and Ctrl+N is New Query's again.
    await dialog().getByRole('button', { name: 'Reset All…', exact: true }).click()
    const reset = shortcutsSheet(dialog(), 'Reset all shortcuts?')
    await reset.getByRole('button', { name: 'Reset All', exact: true }).click()
    await expect(reset).toHaveCount(0)
    await expect(dialog()).toContainText('2 shortcuts pending')
    await clickToClose(dialog().getByRole('button', { name: 'OK', exact: true }))
    await closed()
    await expect.poll(async () => { const file = await shortcutsFile(); return file && (file.bindings ?? []) }).toEqual([])
    await expect.poll(fileMenuKeys).toBe('Control+N')
    await opens(page, () => editor().focus(), 'Control+n', 1)
    console.log('Options checks: Shortcuts remaps New Query; Cancel discards it, OK applies it to the menu, the main window and a popout, a bad import is refused, and Reset All restores Ctrl+N.')
  }

  // 6. A value this version does not support is reset and named in a warning; the file is kept, the rest stays.
  await close()
  await writeFile(settingsFile(), JSON.stringify({ version: 1, values: { 'textEditor.sql.tabSize': 0, 'queryExecution.executionTimeout': 30 } }))
  await launch()
  const banner = warningBanner().filter({ hasText: 'Tab Size' })
  await expect(banner).toHaveText('Some settings had values this version does not support (Tab Size) and were reset to their defaults; the original file was kept.')
  expect((await readdir(workbenchProfile(profile))).filter(name => /^settings\.json\.invalid-[0-9a-f-]{36}\.json$/.test(name))).toHaveLength(1)
  expect(await stored()).toEqual({ version: 1, values: { 'queryExecution.executionTimeout': 30 } })
  await openOptions()
  await showPage('Query Execution', 'SQL Server')
  await expect(field('Execution Time-Out')).toHaveValue('30')
  await pressToClose(options, 'Escape')
  await closed()
  await page.reload()
  await expectEditorShown(page)
  // The workbench asked main for its settings before this call, so its answer is in once this one is.
  await page.evaluate(async () => { await window.varia.getSettings(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  await expect(banner).toHaveCount(0)
  console.log('Options checks: an unsupported value is reset with a warning naming it, the original kept, the rest kept, once.')

  // 7. A profile with only an earlier version's scripting-options.json: its options are imported, and it is left alone.
  await close()
  profile = await mkdtemp(resolve('artifacts', 'options-legacy-'))
  const legacy = JSON.stringify({ version: 1, options: { scriptUseDatabase: false } })
  await writeFile(join(profile, 'scripting-options.json'), legacy)
  // The call log is the suite's: only this launch's requests count in step 8, which this launch also serves (a system with
  // no key store, which changes nothing here).
  const configuredBefore = (await calls('explorer.indexStore.configure')).length, clearedBefore = (await calls('explorer.indexStore.clear')).length
  await launch(false, { VARIA_TEST_SAFE_STORAGE: 'none' })
  await openOptions()
  await node('SQL Server Object Explorer').click()
  await node('Scripting').click()
  await expect(field('Script USE <database>')).not.toBeChecked()
  await pressToClose(options, 'Escape')
  await closed()
  expect(await stored()).toEqual({ version: 1, values: { 'objectExplorer.scripting.scriptUseDatabase': false } })
  expect(await readFile(join(profile, 'scripting-options.json'), 'utf8')).toBe(legacy)
  expect(await readFile(workbenchProfile(profile, 'scripting-options.json'), 'utf8')).toBe(legacy)
  console.log('Options checks: scripting-options.json is imported into settings.json once and left as it was.')

  // 8. The saved Search Objects index on a system with no key store (docs/object-search.md, Saved index): Options says
  // beside its three settings that nothing is saved, the opt-in changes what it says, each setting reaches the backend
  // at once, and the Memory panel's Saved on disk line follows. Then Clear Saved Search Indexes, from the palette.
  const configured = async () => (await calls('explorer.indexStore.configure')).slice(configuredBefore).map(call => call.mode)
  const savedLine = async text => {
    await memoryIndicator(page).click()
    await expect(memorySaved(page)).toHaveText(text)
    await page.keyboard.press('Escape')
  }
  await expect.poll(configured).toEqual(['noKeyStore'])
  await savedLine('Saved on diskOff: this system has no key store')
  await openOptions()
  await showPage('SQL Server Object Explorer', 'Commands')
  // Each opening of Options is a window of its own: the controls are found in the one that is open.
  const note = () => dialog().getByRole('note')
  const save = () => dialog().getByRole('switch', { name: 'Save index between sessions', exact: true })
  const limit = () => dialog().getByRole('spinbutton', { name: 'Saved Index Disk Limit', exact: true })
  const unencrypted = () => dialog().getByRole('switch', { name: 'Save index unencrypted when there is no key store', exact: true })
  await expect(note()).toHaveText('Search Objects indexes are not being saved on this system: it needs a system keyring (GNOME Keyring or KWallet) to hold the index’s key, and none was detected (on unrecognized Linux window managers, start Varia with --password-store=gnome-libsecret or --password-store=kwallet6). To save them without encryption, turn on “Save index unencrypted when there is no key store” below.')
  await expect(save()).toBeChecked()
  await expect(limit()).toHaveValue('2048')
  await expect(unencrypted()).not.toBeChecked()
  // The setting's own description names the risk.
  await unencrypted().focus()
  await expect(optionsDescription(dialog())).toContainText('readable by any program or person that can read your files')
  await unencrypted().check()
  await expect(note()).toHaveText(/^Search Objects indexes are saved unencrypted on this system, as chosen below: .* Any program or person that can read your files can read the saved object names and definitions\.$/)
  await limit().fill('512')
  await clickToClose(dialog().getByRole('button', { name: 'OK', exact: true }))
  await closed()
  await expect.poll(configured).toEqual(['noKeyStore', 'clearText'])
  // A names value, never a key the files are encrypted under, and the folder is the profile's own.
  const sent = (await calls('explorer.indexStore.configure')).at(-1)
  expect(sent).toMatchObject({ mode: 'clearText', limitMiB: 512, folder: join(profile, 'SearchIndex') })
  expect(JSON.parse(await readFile(join(profile, 'search-index-key.json'), 'utf8'))).toEqual({ version: 1, names: sent.key })
  await savedLine('Saved on disk0 units · 0 MB / 512 MBNot encrypted (your choice in Options)')
  // Saving off: the note goes, the two settings under it are greyed, and the backend is told to stop and delete.
  await openOptions()
  await showPage('SQL Server Object Explorer', 'Commands')
  await save().uncheck()
  await expect(note()).toHaveCount(0)
  await expect(limit()).toBeDisabled()
  await expect(unencrypted()).toBeDisabled()
  await clickToClose(dialog().getByRole('button', { name: 'OK', exact: true }))
  await closed()
  await expect.poll(configured).toEqual(['noKeyStore', 'clearText', 'disabled'])
  expect((await calls('explorer.indexStore.configure')).at(-1)).not.toHaveProperty('key')
  await savedLine('Saved on diskOff in Options')
  // Clear asks first, in main's own message box: Cancel clears nothing and says nothing; Clear clears.
  const clearDetail = 'Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first connect; a large BigQuery project makes many calls.'
  const answerClear = response => application.evaluate(({ dialog }, answer) => {
    globalThis.clearPrompts ??= []
    dialog.showMessageBox = async (_window, options) => { globalThis.clearPrompts.push({ title: options.title, detail: options.detail }); return { response: options.title === 'Clear Saved Search Indexes' ? answer : 1, checkboxChecked: false } }
  }, response)
  const clearFromPalette = async () => {
    await textbox().focus()
    await page.keyboard.press('F1')
    await page.keyboard.type('Clear Saved Search Indexes')
    await quickInput(page).getByRole('option', { name: /^Object Explorer: Clear Saved Search Indexes/ }).click()
  }
  await answerClear(1)
  await clearFromPalette()
  await expect.poll(() => application.evaluate(() => globalThis.clearPrompts)).toEqual([{ title: 'Clear Saved Search Indexes', detail: clearDetail }])
  expect((await calls('explorer.indexStore.clear')).slice(clearedBefore)).toEqual([])
  await answerClear(0)
  await clearFromPalette()
  // An info toast, which the polite live region also reads out: the toast itself is the one to find.
  await expect(toasts(page).filter({ hasText: 'There were no saved search indexes to clear.' })).toBeVisible()
  expect((await calls('explorer.indexStore.clear')).slice(clearedBefore)).toEqual([{}])
  expect(await application.evaluate(() => globalThis.clearPrompts.length)).toBe(2)
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  console.log('Options checks: with no key store Options says the index is not saved and how to opt in, the three saving settings reach the backend at once, the Memory panel follows, and Clear Saved Search Indexes runs from the palette after its confirmation (Cancel clears nothing).')

  await openOptions()
  expect(options).not.toBe(page)
  await search().focus()
  await expect(search()).toBeFocused()
  const child = await application.browserWindow(options)
  await child.evaluate(window => window.close())
  await closed()
  expect(failures).toEqual([])
  console.log('Options checks: title-bar close with a focused field returns without a renderer error.')

  await openOptions()
  expect(options).not.toBe(page)
  // An uncaught error during teardown would block exit on a native error box. Record it in the
  // smoke profile so the assertion survives the main process, and let the process finish exiting.
  const errors = join(profile, 'shutdown-errors.log')
  await writeFile(errors, '')
  await application.evaluate(({ dialog }, file) => {
    const { appendFileSync } = process.getBuiltinModule('node:fs')
    process.on('uncaughtExceptionMonitor', error => appendFileSync(file, String(error.stack ?? error)))
    dialog.showErrorBox = (title, message) => appendFileSync(file, title + ' ' + message)
  }, errors)
  const main = await application.browserWindow(page)
  await showPage('Query Execution', 'SQL Server')
  const timeout = field('Execution Time-Out')
  const original = await timeout.inputValue()
  const draft = original === '45' ? '60' : '45'
  await timeout.fill(draft)
  const keepDraft = dialog().getByRole('button', { name: 'Keep Editing', exact: true })
  await main.evaluate(window => window.focus())
  await textbox().focus()
  await page.keyboard.press('F1')
  await page.keyboard.type('Reload Window')
  await quickInput(page).getByRole('option', { name: /^Developer: Reload Window/ }).click()
  await expect(keepDraft).toBeFocused()
  await keepDraft.click()
  await expect(timeout).toHaveValue(draft)
  await expect(keepDraft).toBeHidden()

  await main.evaluate(window => { window.focus(); setImmediate(() => window.close()) })
  await expect(keepDraft).toBeFocused()
  await keepDraft.click()
  await expect(timeout).toHaveValue(draft)
  await expect(dialog().getByRole('button', { name: 'Apply', exact: true })).toBeEnabled()
  expect(page.isClosed()).toBe(false)
  console.log('Options checks: Keep Editing cancels main-window shutdown with Execution Time-Out intact.')

  // A clean, still-open native child exercises shutdown teardown with its field focused.
  await timeout.fill(original)
  await expect(dialog().getByRole('button', { name: 'Apply', exact: true })).toBeDisabled()
  const exited = application.waitForEvent('close', { timeout: 30000 })
  await main.evaluate(window => { setImmediate(() => window.close()) })
  if (mac) {
    await expect.poll(() => page.isClosed()).toBe(true)
    await application.close()
  }
  await exited
  expect(await readFile(errors, 'utf8')).toBe('')
  expect(failures).toEqual([])
  console.log('Options checks: closing the main window with Options open exits cleanly.')
  console.log('Options suite passed.')
} catch (error) {
  console.error(error)
  if (page) await page.screenshot({ path: resolve('artifacts', 'options-failure.png') }).catch(() => {})
  process.exitCode = 1
  await close().catch(() => application?.process()?.kill())
} finally {
  clearTimeout(watchdog)
}
