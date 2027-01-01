// Grouped results drawn as tabs (queryResults.grid.layout = tabs, the default) against the fake backend's synthetic result
// sets: the results toolbar's Tabs toggle, a row of result tabs with one grid mounted, a steady view row for filters and
// Pivots, each view keeping its selection across switches, Find Next selecting the tab that holds the match, closing from
// the tabs with the focus moving on, a row of more tabs than fit scrolling to the selected one, the overflow picker and
// Go to Result…, Next and Previous Result, the Messages strip opening beside the two rows of tabs, and Stacked again from
// the palette.
// results-smoke.mjs covers the stacked layout and pins it. Width checks measure the output itself, independent of window chrome.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { dragStrip, enlargeOutput, sizeOutput, stripSize, stripValues } from './fixtures/results-pane.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import {
  anyResultGrid, backendReady, cellPreview, cellPreviewPinned, documentTabId, editorGroupForDocument, newQueryInGroupButton, captionFits, comparisonTools, connectDialogWindow, searchPlaceholderFit, runSummaryShown, fitsAcross, memoryBreakdown, memoryIndicator, moreResultsTools, activeDocument, moveQueryToWindow, nameCut, namedResultGrid, dockQueryPopoutBack, hideOutput, outputPane, outputPosition, outputSash, resultsToolbarFit, resultsToolsMenu, resultTabsFold, resultToggle, columnProfile, gridCell, messagesSash, messagesStrip, messagesStripShows, outputStatus, part, pivotFieldsHeight, pivotPanel, pivotSource, quickInputActive, resultGrid, resultsOverflow, resultsPicker, resultsPickerFilter,
  resultsPickerOption, resultsSearchCount, resultsToolbar, resultTab, resultTabPanel, resultTabs, submitConnect, tabClose, toolbarButton, viewTab, viewTabs, outputView, editorTextbox, dockPanelSash } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'grouped-results-profile-'))
const control = await mkdtemp(resolve('artifacts', 'grouped-results-control-'))
await mkdir(join(control, 'hold'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
const application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('Grouped results suite exceeded its time limit.'); application.process()?.kill(); process.exit(1) }, 300_000)
const page = await application.firstWindow()
page.setDefaultTimeout(30000)
const failures = []
page.on('pageerror', error => failures.push(error.message))

const textbox = () => editorTextbox(page)
const status = () => outputStatus(page)
const menu = id => application.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu().getMenuItemById(itemId).click(), id)
const show = name => resultsToolbar(page).getByRole('button', { name, exact: true })
const foldedCount = scope => outputPane(scope).getByRole('button', { name: /^Go to Result, [\d,]+ results?$/ })
async function run(sql) {
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
  await expect(status()).toContainText(/^Completed( with errors)? · /)
}

async function toggleFromPalette() {
  await page.keyboard.press('F1')
  await page.keyboard.type('results as tabs')
  await expect(quickInputActive(page)).toContainText('Query: Results as Tabs')
  await page.keyboard.press('Enter')
}

// The first filter and the last removal leave the result tabs, the count and the grid header where they were.
async function checkFilterRow(name = 'Result 1', folded = false) {
  const tab = resultTab(page, name), grid = resultGrid(page, name)
  const row = viewTabs(page).locator('xpath=..')
  const count = row.getByText(/^(?:2 of )?3 rows$/)
  const save = row.getByRole('button', { name: `Save ${name} As…`, exact: true })
  const filters = row.getByRole('group', { name: `Filters of ${name}`, exact: true })
  const positions = () => Promise.all([tab, folded ? viewTab(page, 'Table') : count, grid.getByRole('columnheader').first(), save].map(async element => {
    const { x, y } = await element.boundingBox()
    return { x, y }
  }))
  await expect(viewTab(page, 'Table')).toHaveAttribute('aria-selected', 'true')
  await expect(count).toHaveText('3 rows')
  await expect(save).toBeInViewport({ ratio: 1 })
  await expect(gridCell(grid, 0, 0)).toHaveText('0')
  const before = await positions()
  if (folded) {
    await expect(count).toBeInViewport({ ratio: 1 })
    await expect(row.getByText(/7 columns$/)).toBeInViewport({ ratio: 1 })
  } else expect(before[1].y).toBeGreaterThan(before[0].y)
  expect(before[1].y).toBeLessThan(before[2].y)
  await gridCell(grid, 0, 0).click()
  await gridCell(grid, 0, 0).click({ button: 'right' })
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Filter', exact: true }).click()
  await page.getByRole('menu', { name: 'Filter', exact: true }).getByRole('menuitem', { name: 'Exclude Selected Values', exact: true }).click()
  await expect(count).toHaveText('2 of 3 rows')
  if (folded) await expect(count).toBeInViewport({ ratio: 1 })
  await expect(gridCell(grid, 0, 0)).toHaveText('1')
  await expect.poll(positions).toEqual(before)
  await filters.getByRole('button', { name: /^Remove Filter / }).press('Enter')
  await expect(filters).toHaveCount(0)
  await expect(viewTab(page, 'Table')).toBeFocused()
  await expect(count).toHaveText('3 rows')
  await expect(gridCell(grid, 0, 0)).toHaveText('0')
  await expect.poll(positions).toEqual(before)
}

try {
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  // A hidden window draws about once a second; clicks and focus wait for frames.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  // Wide enough for every tool of the results toolbar, Export and Tabs included, which give way first when the toolbar does not fit
  // (CI's Windows display is narrower, but its windows may be wider than it).
  await resizeContent(application, page, 1600, 900)
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThan(1540)
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog } = await connectDialogWindow(application)
  await dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, dialog)

  // 1. The toolbar changes this editor's layout and keeps the Options default for other editors.
  await run('-- varia-fake: sets=W1*100,N1*10,W1*20')
  await enlargeOutput(page)
  await expect(resultTabs(page)).toHaveCount(1)
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(show('Results as Tabs')).toHaveAttribute('aria-pressed', 'true')
  const oneBar = (await resultsToolbarFit(page)).rows
  // Three tabs fit: no overflow button.
  await expect(resultsOverflow(page)).toHaveCount(0)
  await show('Results as Tabs').click()
  await expect(show('Results as Tabs')).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => window.varia.getSettings().then(result => result.value.values['queryResults.grid.layout']))).toBe('tabs')
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(1)
  await expect(anyResultGrid(page)).toHaveCount(3)
  // Every group of the toolbar fits, its last one (with Tabs) clear of the status after it; report geometry and fonts if not.
  const toolsLayout = await show('Results as Tabs').evaluate(button => {
    const tools = button.closest('[role="toolbar"]'), right = tools.getBoundingClientRect().right
    return { fits: tools.scrollWidth <= tools.clientWidth && button.getBoundingClientRect().right <= right + 0.5, right, width: tools.clientWidth, scroll: tools.scrollWidth, font: getComputedStyle(tools).font }
  })
  expect(toolsLayout.fits, JSON.stringify(toolsLayout)).toBe(true)
  // The search field shows its whole placeholder, in every mode ("Search cells & columns" is the longest).
  expect(await searchPlaceholderFit(page)).toMatchObject({ fits: true, placeholder: 'Search cells' })
  const searchIn = name => resultsToolbar(page).getByRole('group', { name: 'Search In', exact: true }).getByRole('button', { name, exact: true })
  await searchIn('Columns').click()
  await expect.poll(() => searchPlaceholderFit(page)).toMatchObject({ fits: true, placeholder: 'Search Column Names' })
  await searchIn('Both').click()
  await expect.poll(() => searchPlaceholderFit(page)).toMatchObject({ fits: true, placeholder: 'Search cells & columns' })
  await searchIn('Cells').click()
  await show('Results as Tabs').click()
  await expect(show('Results as Tabs')).toHaveAttribute('aria-pressed', 'true')
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(0)
  await expect(resultTabs(page).getByRole('tab')).toHaveText(['Result 1', 'Result 2', 'Result 3'])
  await expect(resultTab(page, 'Result 1')).toHaveAttribute('aria-selected', 'true')
  await expect(viewTabs(page).getByRole('tab')).toHaveText(['Table'])
  // One grid is mounted: the selected view's, in the panel its active tab names.
  await expect(anyResultGrid(page)).toHaveCount(1)
  await expect(resultGrid(resultTabPanel(page), 'Result 1', 'table')).toHaveCount(1)
  await expect(resultTabPanel(page)).toHaveAttribute('aria-labelledby', await viewTab(page, 'Table').getAttribute('id'))
  // The hover fills the inactive tab, including the area behind Close. Neither label paints over its tab.
  const inactiveTab = resultTab(page, 'Result 2'), selectedTab = resultTab(page, 'Result 1')
  const tabFill = tab => tab.evaluate(button => getComputedStyle(button.parentElement).backgroundColor)
  await selectedTab.hover()
  await expect(selectedTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const restingFill = await tabFill(inactiveTab)
  await inactiveTab.hover()
  await expect.poll(() => tabFill(inactiveTab)).not.toBe(restingFill)
  await expect(inactiveTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  console.log('Grouped results checks: the results toolbar\'s Tabs shows one result at a time under a row of result tabs, with one grid mounted.')

  // 2. Switching keeps each view's state: a cell selected in Result 1 is still selected after Result 2 was shown.
  await gridCell(resultGrid(page, 'Result 1'), 5, 1).click()
  await expect(gridCell(resultGrid(page, 'Result 1'), 5, 1)).toHaveAttribute('aria-selected', 'true')
  await resultTab(page, 'Result 2').click()
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 2')).toHaveCount(1)
  await expect(anyResultGrid(page)).toHaveCount(1)
  // The arrow keys move along the tabs and select as they go.
  await resultTab(page, 'Result 2').press('ArrowLeft')
  await expect(resultTab(page, 'Result 1')).toBeFocused()
  await expect(resultTab(page, 'Result 1')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 1'), 5, 1)).toHaveAttribute('aria-selected', 'true')
  console.log('Grouped results checks: switching tabs, by click or arrow keys, keeps each grid\'s selection.')

  // Column Profile follows the selected tab, without a grid taking the focus.
  await show('Column Profile').click()
  await expect(columnProfile(page)).toContainText('· 100 rows')
  await resultTab(page, 'Result 2').click()
  await expect(columnProfile(page)).toContainText('· 10 rows')
  await resultTab(page, 'Result 1').click()
  await expect(columnProfile(page)).toContainText('· 100 rows')
  await show('Column Profile').click()
  await expect(columnProfile(page)).toHaveCount(0)
  console.log('Grouped results checks: Column Profile follows the selected tab.')

  // 3. Find Next onto a match in another result selects its tab, then reveals the match.
  const findBox = resultsToolbar(page).getByRole('textbox', { name: 'Search Results', exact: true })
  await findBox.fill('complete 7')
  await expect(resultsSearchCount(page)).toContainText('of 1')
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 2'), 7, 3)).toHaveText('complete 7')
  // F3 from a grid: the grid shown instead takes the focus and makes the match its active cell, so F3 keeps working.
  await resultTab(page, 'Result 1').click()
  await gridCell(resultGrid(page, 'Result 1'), 5, 1).click()
  await page.keyboard.press('F3')
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 2')).toBeFocused()
  await expect(gridCell(resultGrid(page, 'Result 2'), 7, 3)).toHaveAttribute('aria-selected', 'true')
  await findBox.fill('')
  await resultTab(page, 'Result 1').click()
  console.log('Grouped results checks: Find Next, from the search box or F3 in a grid, selects the tab that holds the match, reveals it and keeps the grid focused.')

  // 4. A Pivot of Result 1 is a view tab beside its Table; Result 1's tab returns to the view it showed last.
  await show('Pivot Results').click()
  const pivoting = pivotPanel(page)
  await expect(pivotSource(page)).toHaveText('Result 1')
  await pivoting.getByRole('combobox', { name: 'Add Row Group', exact: true }).selectOption({ label: 'active' })
  await pivoting.getByRole('button', { name: 'Build Pivot', exact: true }).click()
  await expect(viewTabs(page).getByRole('tab')).toHaveText(['Table', 'Pivot'])
  await expect(viewTab(page, 'Pivot of Result 1')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 1', 'pivot')).toHaveCount(1)
  await expect(anyResultGrid(page)).toHaveCount(1)
  await pivoting.getByRole('button', { name: 'Close Pivot', exact: true }).click()
  await resultTab(page, 'Result 3').click()
  await expect(viewTabs(page).getByRole('tab')).toHaveText(['Table'])
  await resultTab(page, 'Result 1').click()
  await expect(viewTab(page, 'Pivot of Result 1')).toHaveAttribute('aria-selected', 'true')
  await viewTab(page, 'Table').click()
  await expect(gridCell(resultGrid(page, 'Result 1', 'table'), 5, 1)).toHaveAttribute('aria-selected', 'true')
  await viewTab(page, 'Pivot of Result 1').click()
  await expect(resultGrid(page, 'Result 1', 'pivot')).toHaveCount(1)
  await page.screenshot({ path: resolve('artifacts', 'grouped-results-tabs-dark.png') })
  await menu('theme.mode.light')
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  await page.screenshot({ path: resolve('artifacts', 'grouped-results-tabs-light.png') })
  await menu('theme.mode.dark')
  console.log('Grouped results checks: a Pivot is a view tab beside its Table, and a result\'s tab returns to the view it showed last.')

  // 5. Closing from the tabs: the Pivot's close selects and focuses its Table;
  // a result's close selects the next tab and focuses it.
  await expect(tabClose(page, 'Result 1')).toHaveAttribute('title', 'Close Result 1 and its Pivot')
  await tabClose(page, 'Pivot of Result 1').click()
  await expect(viewTabs(page).getByRole('tab')).toHaveText(['Table'])
  await expect(viewTab(page, 'Table')).toBeFocused()
  await tabClose(page, 'Result 1').click()
  await expect(resultTabs(page).getByRole('tab')).toHaveText(['Result 2', 'Result 3'])
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(resultTab(page, 'Result 2')).toBeFocused()
  await expect(anyResultGrid(page)).toHaveCount(1)
  console.log('Grouped results checks: closing from the tabs selects the Table after its Pivot, else the next result, and the focus follows.')

  // 6. The same view row beneath one result and beneath a strip that overflows.
  await run('-- varia-fake: sets=N1*3')
  await expect(resultTabs(page).getByRole('tab')).toHaveCount(1)
  await checkFilterRow()
  // End reaches the last tab, which scrolls into view and takes a click; Home goes back.
  await run(`-- varia-fake: sets=${Array(30).fill('N1*3').join(',')}`)
  await expect(resultTabs(page).getByRole('tab')).toHaveCount(30)
  await resultTab(page, 'Result 1').click()
  await expect(resultTab(page, 'Result 30')).not.toBeInViewport()
  await resultTab(page, 'Result 1').press('End')
  await expect(resultTab(page, 'Result 30')).toBeFocused()
  await expect(resultTab(page, 'Result 30')).toBeInViewport({ ratio: 1 })
  await resultTab(page, 'Result 29').click()
  await expect(resultTab(page, 'Result 29')).toHaveAttribute('aria-selected', 'true')
  await resultTab(page, 'Result 29').press('Home')
  await expect(resultTab(page, 'Result 1')).toBeInViewport({ ratio: 1 })
  console.log('Grouped results checks: a row of more tabs than fit scrolls to keep the selected tab in view.')

  // The overflow button counts the tabs not in view and opens the picker: a filter box over every view; Enter shows the
  // row picked and puts the focus on its tab, scrolled into view. Escape gives the focus back to the button.
  await expect(resultsOverflow(page)).toBeVisible()
  await expect(resultsOverflow(page)).toHaveText(/^\+\d+$/)
  await checkFilterRow()
  const hiddenCount = Number((await resultsOverflow(page).textContent()).slice(1))
  expect(hiddenCount).toBeGreaterThan(0)
  expect(hiddenCount).toBeLessThan(30)
  await resultsOverflow(page).click()
  await expect(resultsPicker(page)).toBeVisible()
  await expect(resultsPickerFilter(page)).toBeFocused()
  await expect(resultsPicker(page)).toContainText('30 views: 30 results')
  await expect(resultsPickerOption(page, 'Result 1, Table')).toHaveAttribute('aria-selected', 'true')
  await page.screenshot({ path: resolve('artifacts', 'grouped-results-picker-dark.png') })
  await menu('theme.mode.light')
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  await page.screenshot({ path: resolve('artifacts', 'grouped-results-picker-light.png') })
  await menu('theme.mode.dark')
  await expect(resultsPicker(page)).toBeVisible()
  await resultsPickerFilter(page).fill('27')
  await expect(resultsPicker(page).getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(resultsPicker(page)).toHaveCount(0)
  await expect(resultTab(page, 'Result 27')).toHaveAttribute('aria-selected', 'true')
  await expect(resultTab(page, 'Result 27')).toBeFocused()
  await expect(resultTab(page, 'Result 27')).toBeInViewport({ ratio: 1 })
  await resultsOverflow(page).click()
  await expect(resultsPickerOption(page, 'Result 27, Table')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await expect(resultsPicker(page)).toHaveCount(0)
  await expect(resultsOverflow(page)).toBeFocused()
  // Window › Go to Result… opens it too, from the editor; a click on a row shows it.
  await textbox().focus()
  await menu('output.goToResult')
  await expect(resultsPickerFilter(page)).toBeFocused()
  await resultsPickerFilter(page).fill('result 3')
  await resultsPickerOption(page, 'Result 3, Table').click()
  await expect(resultsPicker(page)).toHaveCount(0)
  await expect(resultTab(page, 'Result 3')).toHaveAttribute('aria-selected', 'true')
  console.log('Grouped results checks: the overflow button counts the tabs out of view and opens a picker that filters every view and shows the one picked; Go to Result… opens it from the editor.')

  // Next and Previous Result, Ctrl+Alt+Page Down and Up, from a grid: the grid of the result shown takes the focus; and
  // from the editor, whose text keeps the focus.
  await gridCell(resultGrid(page, 'Result 3'), 1, 0).click()
  await page.keyboard.press('Control+Alt+PageDown')
  await expect(resultTab(page, 'Result 4')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 4')).toBeFocused()
  await page.keyboard.press('Control+Alt+PageUp')
  await page.keyboard.press('Control+Alt+PageUp')
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 2')).toBeFocused()
  await textbox().focus()
  await page.keyboard.press('Control+Alt+PageUp')
  await page.keyboard.press('Control+Alt+PageUp')
  await expect(resultTab(page, 'Result 30')).toHaveAttribute('aria-selected', 'true')
  await expect(resultTab(page, 'Result 30')).toBeInViewport({ ratio: 1 })
  await expect(textbox()).toBeFocused()
  // Browser tab keys in the results: Ctrl/⌘+1 to 8 pick a result and 9 the last, Ctrl+Page Down and Up step (not on
  // macOS); in the editor the same digits pick query tabs, so Ctrl/⌘+1 leaves the results alone there. Ctrl/⌘+Shift+O
  // opens Go to Result.
  await gridCell(resultGrid(page, 'Result 30'), 1, 0).click()
  await page.keyboard.press('ControlOrMeta+5')
  await expect(resultTab(page, 'Result 5')).toHaveAttribute('aria-selected', 'true')
  await expect(resultGrid(page, 'Result 5')).toBeFocused()
  await page.keyboard.press('ControlOrMeta+9')
  await expect(resultTab(page, 'Result 30')).toHaveAttribute('aria-selected', 'true')
  if (process.platform !== 'darwin') {
    await page.keyboard.press('Control+PageDown')
    await expect(resultTab(page, 'Result 1')).toHaveAttribute('aria-selected', 'true')
    await expect(resultGrid(page, 'Result 1')).toBeFocused()
  }
  await textbox().focus()
  await page.keyboard.press('ControlOrMeta+1')
  await expect(textbox()).toBeFocused()
  await expect(resultTab(page, process.platform === 'darwin' ? 'Result 30' : 'Result 1')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ControlOrMeta+Shift+O')
  await expect(resultsPickerFilter(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  console.log('Grouped results checks: Next and Previous Result step through the tabs from a grid and from the editor, wrapping round; Ctrl+1 to 9 and Ctrl+Page Down act on results in the results pane and on queries elsewhere.')
  // Stacked from the last result's grid: the stack opens at that result, so its grid takes the focus back; and Tabs again.
  await resultTab(page, 'Result 1').press('End')
  await gridCell(resultGrid(page, 'Result 30'), 1, 0).click()
  await expect(resultGrid(page, 'Result 30')).toBeFocused()
  await toggleFromPalette()
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(1)
  await expect(resultGrid(page, 'Result 30')).toBeFocused()
  // Stacked takes the same keys: the stack scrolls to the result picked and its grid takes the focus.
  await page.keyboard.press('Control+Alt+PageDown')
  await expect(resultGrid(page, 'Result 1')).toBeFocused()
  await expect(resultGrid(page, 'Result 1')).toBeInViewport()
  await page.keyboard.press('ControlOrMeta+9')
  await expect(resultGrid(page, 'Result 30')).toBeFocused()
  await expect(resultGrid(page, 'Result 30')).toBeInViewport()
  await toggleFromPalette()
  await expect(resultTabs(page)).toHaveCount(1)
  await expect(resultGrid(page, 'Result 30')).toBeFocused()
  console.log('Grouped results checks: switching the layout from a result far down the stack keeps its grid focused; Next Result and Ctrl+9 scroll the stack to the result and focus its grid.')

  // 6b. Named results as tabs (a #Name marker; the fake backend names sets as the real one binds them): a named result's
  // tab shows its name with its whole name and number in the tooltip, an unnamed one reads as before, a long name ends in
  // an ellipsis at the tab's widest, two results of one name are told apart by their numbers in Go to Result and in the
  // Compare picker, and the grid's accessible name starts with the name, then the number.
  const longName = 'Open orders awaiting approval by the regional finance team before the end of the quarter, by region'
  await run(`-- varia-fake: sets=N1*5,N1*5,N1*5,N1*5 names=Totals,,Totals,${encodeURIComponent(longName)}`)
  const named = resultTabs(page).getByRole('tab')
  await expect(named).toHaveText(['Totals', 'Result 2', 'Totals', longName])
  await expect(named.nth(0)).toHaveAttribute('title', 'Totals · Result 1')
  // Two tabs of one name have accessible names told apart by their numbers.
  await expect(resultTab(page, 'Totals, Result 1')).toHaveCount(1)
  await expect(resultTab(page, 'Totals, Result 3')).toHaveCount(1)
  await expect(named.nth(1)).not.toHaveAttribute('title', /./)
  await expect(named.nth(3)).toHaveAttribute('title', `${longName} · Result 4`)
  expect(await nameCut(named.nth(3))).toBe(true)
  expect(await nameCut(named.nth(0))).toBe(false)
  await expect(namedResultGrid(page, 'Totals', 1)).toHaveAttribute('aria-label', /^Totals, Result 1 of 4, 5 rows, /)
  await named.nth(3).click()
  await expect(namedResultGrid(page, longName, 4)).toBeVisible()
  await named.nth(1).click()
  await expect(resultGrid(page, 'Result 2')).toHaveAttribute('aria-label', /^Result 2 of 4, 5 rows, /)
  // Go to Result… lists both of one name with their numbers and filters on the name and on the number.
  await textbox().focus()
  await menu('output.goToResult')
  await resultsPickerFilter(page).fill('totals')
  await expect(resultsPicker(page).getByRole('option')).toHaveCount(2)
  await expect(resultsPickerOption(page, 'Totals, Result 3, Table')).toBeVisible()
  await resultsPickerFilter(page).fill('result 4')
  await expect(resultsPicker(page).getByRole('option')).toHaveText([new RegExp(`^${longName}Result 4Table$`)])
  await page.keyboard.press('Escape')
  // The Compare picker on Result 2 offers each other Table by its name and rows, with its number below.
  await gridCell(resultGrid(page, 'Result 2'), 0, 0).click({ button: 'right' })
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  const comparePicker = page.getByRole('dialog', { name: 'Compare', exact: true })
  await expect(comparePicker.getByRole('radio')).toHaveCount(3)
  await expect(comparePicker.getByRole('radio', { name: /^Totals\s*5 rows\s*Result 1\b/ })).toHaveCount(1)
  await expect(comparePicker.getByRole('radio', { name: /^Totals\s*5 rows\s*Result 3\b/ })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(comparePicker).toHaveCount(0)
  console.log('Grouped results checks: named results show their names on their tabs (a long one cut short, its whole name in the tooltip), unnamed ones their numbers, and two of one name are told apart by number in Go to Result and the Compare picker.')

  // 6c. Pinned Baselines end-to-end (QOL-12): main ownership gate refuses unowned resultId with RESULT_UNAVAILABLE;
  // pinning a result survives re-execution, compares against the new run, and unpins cleanly from the Memory popover.
  await run('-- varia-fake: sets=N1*5 names=BeforeRun')
  const unownedPin = await page.evaluate(() => window.varia.pinBaseline({ generation: 1, resultId: 999999, label: 'Invalid' }))
  expect(unownedPin).toMatchObject({ ok: false, code: 'RESULT_UNAVAILABLE' })
  await gridCell(namedResultGrid(page, 'BeforeRun', 1), 0, 0).click({ button: 'right' })
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Pin as Baseline…', exact: true }).click()
  const pinDialog = page.getByRole('dialog', { name: 'Pin as Baseline', exact: true })
  await expect(pinDialog).toBeVisible()
  await pinDialog.getByRole('textbox', { name: 'Baseline Name', exact: true }).fill('Smoke Baseline')
  await pinDialog.getByRole('button', { name: 'Pin Baseline', exact: true }).click()
  await expect(pinDialog).toHaveCount(0)
  // Re-run with a different row count so the source result is released; the pinned baseline must survive.
  await run('-- varia-fake: sets=N1*7 names=AfterRun')
  await gridCell(namedResultGrid(page, 'AfterRun', 1), 0, 0).click({ button: 'right' })
  await page.getByRole('menu', { name: 'Query output', exact: true }).getByRole('menuitem', { name: 'Compare Results…', exact: true }).click()
  await expect(comparePicker).toBeVisible()
  await expect(comparePicker.getByText('Pinned baselines (1)', { exact: true })).toHaveCSS('text-transform', 'none')
  await expect(comparePicker.getByRole('radio', { name: /Smoke Baseline/ })).toBeChecked()
  await comparePicker.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(comparePicker).toHaveCount(0)
  await expect(resultTab(page, 'Differences: Smoke Baseline → AfterRun')).toHaveAttribute('aria-selected', 'true')
  // Open the Memory popover, verify Smoke Baseline is listed, and release it from there.
  await memoryIndicator(page).click()
  const memRegion = memoryBreakdown(page)
  await expect(memRegion).toBeVisible()
  const baselineList = memRegion.getByRole('list', { name: 'Pinned baselines', exact: true })
  await expect(baselineList).toContainText('Smoke Baseline')
  await memRegion.getByRole('button', { name: 'Release Baseline Smoke Baseline', exact: true }).click()
  await expect(baselineList).toHaveCount(0)
  await page.keyboard.press('Escape')
  console.log('Grouped results checks: main ownership gate refuses unowned pinBaseline with RESULT_UNAVAILABLE; pinning survives re-run, compares against the new run, and unpins cleanly from the Memory popover.')

  // 7. The Messages strip opens by itself beside the two rows of tabs when an error arrives and the pane has room.
  expect(await sizeOutput(page, 420)).toBeGreaterThanOrEqual(400)
  await run('-- varia-fake: sets=N1*3,W1*2000 messages=8 errors=1')
  await expect(resultTabs(page).getByRole('tab')).toHaveText(['Result 1', 'Result 2'])
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(resultTabPanel(page)).toBeVisible()
  // The messages before the error leave its text in view, not only its heading.
  await expect.poll(() => messagesStripShows(page, 'Fake error 1.')).toBe(true)
  console.log('Grouped results checks: the Messages strip opens beside the tabs, at the error, when the pane fits both rows, a grid and the strip.')

  // 8. The palette's Results as Tabs from a grid switches the layout, and the grid of the same view takes the focus
  // back; then Stacked again from the editor: every grid is drawn, nothing was rebuilt.
  await resultTab(page, 'Result 1').click()
  await gridCell(resultGrid(page, 'Result 1'), 1, 0).click()
  await expect(resultGrid(page, 'Result 1')).toBeFocused()
  await toggleFromPalette()
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(1)
  await expect(resultGrid(page, 'Result 1')).toBeFocused()
  await toggleFromPalette()
  await expect(resultTabs(page)).toHaveCount(1)
  await expect(resultGrid(page, 'Result 1')).toBeFocused()
  await textbox().focus()
  await toggleFromPalette()
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(1)
  await expect(resultTabs(page)).toHaveCount(0)
  await expect(anyResultGrid(page)).toHaveCount(2)
  await expect(show('Results as Tabs')).toHaveAttribute('aria-pressed', 'false')
  console.log('Grouped results checks: Stacked again from the palette, with every grid drawn.')

  // 9. Narrow and short panes and popouts (grouped results PR 15), with a name of the longest a marker gives (128
  // characters). A pane too narrow for every tool folds the results toolbar by its own width: Export goes first, then Tabs, and the
  // search field keeps its whole placeholder until every group has folded; ⋯ (More results tools) holds every tool, Results as Tabs among
  // them.
  const name128 = 'Open orders awaiting approval by the regional finance team before the end of the quarter, by region, by month and '.padEnd(128, 'z')
  expect(name128).toHaveLength(128)
  await resizeContent(application, page, 900, 900)
  await expect.poll(async () => (await resultsToolbarFit(page)).fits).toBe(true)
  const narrow = await resultsToolbarFit(page)
  expect(narrow.fold, JSON.stringify(narrow)).toMatch(/^export layout\b/)
  expect(await searchPlaceholderFit(page)).toMatchObject({ fits: true })
  await expect(show('Results as Tabs')).toBeHidden()
  await moreResultsTools(page).click()
  const tabsItem = () => resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'Results as Tabs', exact: true })
  await expect(tabsItem()).toHaveAttribute('aria-checked', 'false')
  await tabsItem().click()
  await expect(resultsToolsMenu(page)).toHaveCount(0)
  await expect(resultTabs(page)).toHaveCount(1)
  const longNamed = `-- varia-fake: sets=N1*5,N1*5 names=${encodeURIComponent(name128)},`
  await run(longNamed)
  const longTab = resultTabs(page).getByRole('tab').first()
  await expect(longTab).toHaveText(name128)
  await expect(longTab).toHaveAttribute('title', `${name128} · Result 1`)
  expect(await nameCut(longTab)).toBe(true)
  // The tab stops at its widest and the next tab still shows beside it. The details have their own row.
  await expect(resultTab(page, 'Result 2')).toBeVisible()
  expect(await fitsAcross(resultTabs(page).locator('xpath=..'))).toBe(true)
  expect((await resultsToolbarFit(page)).fits).toBe(true)
  // Go to Result… lists it whole in a row that fits the picker, which stays inside the window.
  await textbox().focus()
  await menu('output.goToResult')
  const longOption = resultsPickerOption(page, `${name128}, Result 1, Table`)
  await expect(longOption).toBeVisible()
  expect(await fitsAcross(longOption)).toBe(true)
  expect(await resultsPicker(page).evaluate(picker => picker.getBoundingClientRect().right <= innerWidth + 0.5)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(resultsPicker(page)).toHaveCount(0)
  // Stacked from the ⋯ menu: the caption's name gives way to an ellipsis, its facts and buttons stay inside it.
  await moreResultsTools(page).click()
  await expect(tabsItem()).toHaveAttribute('aria-checked', 'true')
  await tabsItem().click()
  await expect(outputPane(page).locator(part.resultStack)).toHaveCount(1)
  expect(await captionFits(resultToggle(page, `${name128}, Result 1`))).toEqual({ fits: true, ellipsis: true })
  expect(await nameCut(resultToggle(page, `${name128}, Result 1`))).toBe(true)
  await toggleFromPalette()
  await expect(resultTabs(page)).toHaveCount(1)
  // The tabs can fold away under a two-row toolbar, leaving a count to reach both results.
  // The native window can stop at 1024px. Use the dock divider for the remaining distance.
  const resizePane = async target => {
    const { x, y, width, height } = await dockPanelSash(page).boundingBox()
    const delta = (await outputPane(page).boundingBox()).width - target
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    await page.mouse.move(x + width / 2 + delta, y + height / 2, { steps: 6 })
    await page.mouse.up()
  }
  const originalWidth = (await outputPane(page).boundingBox()).width
  await resizePane(579)
  await expect.poll(async () => (await outputPane(page).boundingBox()).width).toBeLessThan(730)
  await expect.poll(() => resultsToolbarFit(page)).toMatchObject({ fits: true, rows: 2 * oneBar })
  await expect(foldedCount(page)).toHaveCount(0)
  await sizeOutput(page, 120 + oneBar)
  await expect.poll(() => resultTabsFold(page)).toBe('none')
  await expect.poll(() => resultsToolbarFit(page)).toMatchObject({ fits: true, rows: 2 * oneBar })
  const inPanel = locator => locator.evaluate(element => { const box = element.getBoundingClientRect(), panel = element.closest('[role="tabpanel"]').getBoundingClientRect(); return box.height > 0 && box.top >= panel.top - 0.5 && box.bottom <= panel.bottom + 0.5 })
  await expect.poll(() => inPanel(anyResultGrid(page).getByRole('columnheader').first())).toBe(true)
  await expect.poll(() => inPanel(gridCell(anyResultGrid(page), 0, 0))).toBe(true)
  const count = foldedCount(page)
  await expect(count).toHaveText('2')
  await expect(count).toHaveAttribute('title', /Go to Result.*(?:Shift|⇧).*O/i)
  await expect(count).toBeInViewport({ ratio: 1 })
  await count.press('Enter')
  await expect(resultsPickerFilter(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(count).toBeFocused()
  await count.click()
  await resultsPickerOption(page, 'Result 2, Table').click()
  await expect(resultGrid(page, 'Result 2')).toBeFocused()
  await outputView(page, 'Messages').click()
  await outputView(page, /^Results\b/).click()
  await expect(resultGrid(page, 'Result 2')).toBeVisible()
  await expect(resultsPicker(page)).toHaveCount(0)
  // With room for just one row of tabs, the selected result is visible again.
  await sizeOutput(page, 138 + 2 * oneBar)
  await expect.poll(() => resultTabsFold(page)).toBe('one')
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(count).toHaveCount(0)
  // A scrolled strip shares that row with the controls. The last tab must keep its x as chips come and go.
  await run(`-- varia-fake: sets=${Array(30).fill('N1*3').join(',')}`)
  await expect.poll(() => resultTabsFold(page)).toBe('one')
  await resultTab(page, 'Result 1').press('End')
  await expect(resultTab(page, 'Result 30')).toBeInViewport({ ratio: 1 })
  await checkFilterRow('Result 30', true)
  // The Pivot builder at the output's default height (262 px): a Pivot built and then a build refused leave its fields their
  // room (the note and the reason are among them), the reason in view, and Build Pivot whole.
  expect(await sizeOutput(page, 420)).toBeGreaterThanOrEqual(400)
  await run('-- varia-fake: sets=W1*400')
  await sizeOutput(page, 120)
  await expect.poll(() => resultTabsFold(page)).toBe('none')
  await expect(count).toHaveCount(0)
  await sizeOutput(page, 420)
  await moreResultsTools(page).click()
  await resultsToolsMenu(page).getByRole('menuitem', { name: 'Pivot Results…', exact: true }).click()
  const builder = pivotPanel(page)
  const build = () => builder.getByRole('button', { name: 'Build Pivot', exact: true }).click()
  const buildWhole = () => builder.getByRole('button', { name: 'Build Pivot', exact: true }).evaluate(button => {
    const box = button.getBoundingClientRect(), panel = button.closest('aside').getBoundingClientRect()
    return box.height > 0 && box.top >= panel.top - 0.5 && box.bottom <= panel.bottom + 0.5
  })
  // At minimum height the two toolbar rows leave less room than the drawer header and footer together.
  await sizeOutput(page, 120)
  await expect.poll(() => resultsToolbarFit(page)).toMatchObject({ fits: true, rows: 2 * oneBar })
  await builder.getByRole('button', { name: 'Build Pivot', exact: true }).scrollIntoViewIfNeeded()
  await expect.poll(buildWhole).toBe(true)
  await build()
  await sizeOutput(page, 420)
  await resizePane(originalWidth)
  await resizeContent(application, page, 1100, 900)
  await expect.poll(() => resultsToolbarFit(page)).toMatchObject({ fits: true, rows: oneBar })
  await expect(viewTabs(page).getByRole('tab')).toHaveCount(2)
  await sizeOutput(page, 262)
  await builder.getByRole('combobox', { name: 'Column Group', exact: true }).selectOption({ label: 'key' })
  await build()
  await expect(builder.getByRole('status').filter({ hasText: 'The column group has 400 distinct values' })).toBeInViewport({ ratio: 0.9 })
  await expect(builder.getByText(/^Building again replaces /)).toBeAttached()
  expect(await pivotFieldsHeight(page)).toBeGreaterThanOrEqual(100)
  await expect.poll(buildWhole).toBe(true)
  // In the pane of a small window too, the choice and the reason are in view together.
  await sizeOutput(page, 193)
  await build()
  await expect(builder.getByRole('status').filter({ hasText: 'The column group has 400 distinct values' })).toBeInViewport({ ratio: 0.9 })
  await expect(builder.getByRole('combobox', { name: 'Column Group', exact: true })).toBeInViewport({ ratio: 1 })
  // The named results again, with a Pivot: Build Pivot stays whole in the short pane too.
  await builder.getByRole('combobox', { name: 'Column Group', exact: true }).selectOption({ label: '(None)' })
  // Extra lines keep a vertical editor scrollbar beside the divider when we move output to the right.
  await run(longNamed + '\n'.repeat(80))
  await builder.getByRole('combobox', { name: 'Add Row Group', exact: true }).selectOption({ index: 1 })
  await build()
  await expect(viewTabs(page).getByRole('tab')).toHaveCount(2)
  await sizeOutput(page, 120)
  await expect.poll(buildWhole).toBe(true)
  await builder.getByRole('button', { name: 'Close Pivot', exact: true }).click()
  expect(await sizeOutput(page, 420)).toBeGreaterThanOrEqual(400)
  console.log('Grouped results checks: a narrow pane folds the results toolbar with ⋯ holding every tool, a 128-character name is cut in its tab, caption and picker row without pushing anything out, the search field keeps its whole placeholder, a short pane keeps the result picker and Build Pivot, and a refused build leaves the Pivot builder its fields.')

  // 10. Popped out, Results shows the same names, and its toolbar folds to the popout's width, its ⋯ opening there.
  const popout = await moveQueryToWindow(application, activeDocument(page))
  popout.setDefaultTimeout(30000)
  popout.on('pageerror', error => failures.push(error.message))
  await expect(outputPane(popout)).toBeVisible()
  const poppedTab = resultTab(popout, `${name128}, Result 1`)
  await expect(poppedTab).toHaveText(name128)
  await expect(poppedTab).toHaveAttribute('title', `${name128} · Result 1`)
  await expect(resultTab(popout, 'Result 2')).toBeVisible()
  // An OS query window has a minimum width. Use the Right split to test narrower toolbars.
  const popoutSize = async (popout, width, height) => {
    await application.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === 'about:blank').setContentSize(...size)
    }, [width, height])
    await expect.poll(() => popout.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
  }
  const popoutWidth = width => popoutSize(popout, width, 600)
  const measuredWidth = async () => (await outputPane(popout).boundingBox()).width
  // Below its minimum the Right split lies below the editor, and turns back a moment after the window has grown. Sizing it
  // before that read the pane's height for its width and dragged it to its maximum.
  const checkWidth = async width => {
    await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'vertical')
    // The window's own layout can still settle after a drag and undo it, so drag again until the width holds.
    await expect(async () => {
      await sizeOutput(popout, width)
      await expect.poll(measuredWidth, { timeout: 1000 }).toBe(width)
    }).toPass()
    await expect(hideOutput(popout)).toBeInViewport({ ratio: 1 })
    await expect(outputPosition(popout)).toBeInViewport({ ratio: 1 })
    await expect.poll(async () => (await resultsToolbarFit(popout)).fits).toBe(true)
  }
  await popoutWidth(900)
  // Measure the content, including any difference between the window width and the pane below the editor.
  const windowFrame = 900 - await measuredWidth()
  for (const width of [730, 729]) {
    await popoutWidth(width + windowFrame)
    await expect.poll(measuredWidth).toBe(width)
    await expect.poll(() => resultsToolbarFit(popout)).toMatchObject({ fits: true, rows: width === 730 ? oneBar : 2 * oneBar })
    await expect(viewTabs(popout)).toBeVisible()
  }
  await popoutWidth(900)
  await outputPosition(popout).click()
  await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'vertical')
  // The toolbar reaches the divider, but both pixels to either side still take a drag.
  const splitBox = await outputSash(popout).boundingBox()
  await popout.mouse.move(splitBox.x - 5, splitBox.y + splitBox.height / 2)
  await expect.poll(() => outputSash(popout).evaluate(sash => {
    const box = sash.getBoundingClientRect(), y = box.top + box.height / 2
    return box.width === 1 && box.right === sash.nextElementSibling.getBoundingClientRect().left &&
      [-1.5, 2.5].every(dx => document.elementFromPoint(box.left + dx, y) === sash)
  })).toBe(true)
  // A non-round split can produce a 729.98px CSS box that offsetWidth reports as 730.
  // Use exactly 1,000px for the two surfaces and measure CSS widths at the actual container breakpoints.
  const available = () => outputSash(popout).evaluate(sash => sash.parentElement.clientWidth - sash.offsetWidth)
  const wideWindow = 900 + 1000 - await available()
  await popoutWidth(wideWindow)
  await expect.poll(available).toBe(1000)
  await checkWidth(579)
  await expect.poll(() => resultsToolbarFit(popout)).toMatchObject({ fits: true, rows: 2 * oneBar })
  // The outcome outlasts every tool that folds.
  await expect.poll(async () => (await runSummaryShown(popout)).join(' ')).toMatch(/^Completed · [\d,]+ rows?/)
  expect((await resultsToolbarFit(popout)).fits).toBe(true)
  expect(await searchPlaceholderFit(popout)).toMatchObject({ fits: true })
  // The summary keeps its room, so the Show group is whole only in a wider pane, and
  // the editor keeps room of its own beside it.
  await popoutWidth(wideWindow + 440)
  await expect.poll(available).toBe(1440)
  await checkWidth(940)
  await expect.poll(async () => (await resultsToolbarFit(popout)).fold).not.toMatch(/\bshow\b/)
  // While a group is left to fold, the rows show whole beside it too.
  expect((await runSummaryShown(popout)).join(' ')).toMatch(/^Completed · [\d,]+ rows?/)
  // A group growing from inside a toolbar already as wide as its pane (Headers appearing, a pressed choice turning bold;
  // here the Show group, which folds last, by 400 px, past what the search box can give) folds it again rather than push ⋯
  // past its clipped edge, and unfolds it when the group shrinks back.
  const grown = resultsToolbar(popout).getByRole('group', { name: 'Show', exact: true }), before = (await resultsToolbarFit(popout)).fold
  await grown.evaluate(group => { const wide = group.ownerDocument.createElement('span'); wide.dataset.smokeGrowth = ''; wide.style.cssText = 'display: inline-block; width: 400px'; group.append(wide) })
  await expect.poll(async () => (await resultsToolbarFit(popout)).fold).toBe('export layout tight view sort space show')
  // Compact mode hides the magnifier even after Monaco loads its more specific codicon display rule.
  await expect(resultsToolbar(popout).locator(part.resultsSearchIcon)).toBeHidden()
  expect((await resultsToolbarFit(popout)).fits).toBe(true)
  await expect(moreResultsTools(popout)).toBeInViewport({ ratio: 1 })
  await resultsToolbar(popout).evaluate(tools => tools.querySelector('[data-smoke-growth]').remove())
  await expect.poll(async () => (await resultsToolbarFit(popout)).fold).toBe(before)
  await popoutWidth(wideWindow)
  await expect.poll(available).toBe(1000)
  await checkWidth(600)
  await moreResultsTools(popout).click()
  await expect(resultsToolsMenu(popout)).toBeVisible()
  await expect(resultsToolsMenu(page)).toHaveCount(0)
  await expect(resultsToolsMenu(popout).getByRole('menuitemcheckbox', { name: 'Results as Tabs', exact: true })).toHaveAttribute('aria-checked', 'true')
  await popout.keyboard.press('Escape')
  await expect(resultsToolsMenu(popout)).toHaveCount(0)
  // While White space shows, its chosen button is the toolbar's Tab stop; narrower still, it folds away with the stop and
  // ⋯ takes it, so Tab still reaches the toolbar.
  await expect(moreResultsTools(popout)).toHaveAttribute('tabindex', /\bspace\b/.test((await resultsToolbarFit(popout)).fold) ? '0' : '-1')
  // Two drawers leave a usable grid. Adding Pivot folds them without clearing a pinned value.
  await viewTab(popout, 'Table').click()
  const result = anyResultGrid(popout)
  const gridWidth = async () => Math.round((await result.boundingBox())?.width ?? 0)
  // A tool the toolbar has folded is in ⋯.
  const toggle = async name => {
    const button = resultsToolbar(popout).getByRole('button', { name, exact: true })
    if (await button.isVisible()) return button.click()
    await moreResultsTools(popout).click()
    await resultsToolsMenu(popout).getByRole(/^Pivot/.test(name) ? 'menuitem' : 'menuitemcheckbox', { name: new RegExp(`^${name}(…|$)`) }).click()
  }
  const folded = name => outputPane(popout).getByRole('button', { name: 'Show ' + name, exact: true })
  await gridCell(result, 0, 0).dblclick()
  await cellPreview(popout).getByRole('button', { name: 'Pin Cell Preview', exact: true }).click()
  await toggle('Column Profile')
  await expect(columnProfile(popout)).toBeVisible()
  await expect(cellPreviewPinned(popout)).toBeVisible()
  await expect.poll(gridWidth).toBeGreaterThanOrEqual(160)
  await toggle('Pivot Results')
  await expect(pivotPanel(popout)).toBeVisible()
  await expect(cellPreview(popout)).toHaveCount(0)
  await popout.keyboard.press('Escape')
  await expect(pivotPanel(popout)).toHaveCount(0)
  await gridCell(result, 0, 0).click({ button: 'right' })
  await popout.getByRole('menuitem', { name: 'Pivot', exact: true }).click()
  await popout.getByRole('menuitem', { name: 'Pivot Results…', exact: true }).click()
  await expect(pivotPanel(popout)).toBeVisible()
  await popout.keyboard.press('Escape')
  await expect(pivotPanel(popout)).toHaveCount(0)
  await folded('Column Profile').click()
  await expect(columnProfile(popout)).toBeVisible()
  await gridCell(result, 0, 0).click({ position: { x: 6, y: 6 } })
  await expect(columnProfile(popout)).toBeVisible()
  await folded('Column Profile').click()
  await checkWidth(240)
  await expect.poll(gridWidth).toBeGreaterThanOrEqual(160)
  for (const [name, panel] of [['Pivot', pivotPanel], ['Column Profile', columnProfile], ['Cell Preview', cellPreview]]) {
    const button = folded(name)
    await button.focus()
    await popout.keyboard.press('Enter')
    await expect(panel(popout)).toBeVisible()
    const close = panel(popout).getByRole('button', { name: 'Close ' + name, exact: true })
    await close.click({ trial: true })
    const bounds = await panel(popout).boundingBox()
    const box = await close.boundingBox()
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width)
    if (name === 'Cell Preview') {
      await expect(cellPreviewPinned(popout)).toBeVisible()
      // So narrow a panel says only which cell it shows, without its title.
      await panel(popout).getByText('Row 1', { exact: false }).first().click({ button: 'right' })
      const context = popout.getByRole('menu', { name: 'Cell preview', exact: true })
      await expect(context).toBeVisible()
      await popout.keyboard.press('Escape')
      await expect(context).toHaveCount(0)
      await expect(panel(popout)).toBeVisible()
      await expect.poll(() => panel(popout).evaluate(element =>
        element.closest('[role="dialog"]')?.contains(element.ownerDocument.activeElement))).toBe(true)
    }
    await popout.keyboard.press('Escape')
    await expect(panel(popout)).toHaveCount(0)
    await expect(button).toBeFocused()
  }
  await checkWidth(600)
  await folded('Pivot').click()
  await pivotPanel(popout).getByRole('button', { name: 'Close Pivot', exact: true }).click()
  await expect(cellPreviewPinned(popout)).toBeVisible()
  await toggle('Column Profile')
  await checkWidth(240)
  await gridCell(result, 0, 0).dblclick()
  await expect(cellPreview(popout)).toBeVisible()
  await expect(cellPreviewPinned(popout)).toHaveCount(0)
  await cellPreview(popout).getByRole('button', { name: 'Pin Cell Preview', exact: true }).click()
  await checkWidth(600)
  await toggle('Column Profile')
  await popoutWidth(440)
  await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'horizontal')
  await sizeOutput(popout, 120)
  await folded('Cell Preview').click()
  const previewEditor = outputPane(popout).locator(part.previewEditor)
  await previewEditor.scrollIntoViewIfNeeded()
  await expect(previewEditor).toBeInViewport()
  await expect.poll(async () => (await previewEditor.boundingBox())?.height ?? 0).toBeGreaterThan(0)
  await popoutWidth(wideWindow)
  await checkWidth(600)
  await toggle('Column Profile')
  await toggle('Cell Preview Panel')
  await expect(cellPreview(popout)).toHaveCount(0)
  console.log('Folded Results panels keep a usable grid, return focus on Escape and preserve a pinned cell across widths.')
  await checkWidth(730)
  await expect.poll(() => resultsToolbarFit(popout)).toMatchObject({ fits: true, rows: oneBar })
  await expect(moreResultsTools(popout)).toBeInViewport({ ratio: 1 })
  await checkWidth(729)
  await expect.poll(() => resultsToolbarFit(popout)).toMatchObject({ fits: true, rows: 2 * oneBar })
  // With the tools on their own row, how the run ended stays in the first, between the views and the output's buttons.
  await expect.poll(async () => (await runSummaryShown(popout)).join(' ')).toMatch(/^Completed/)
  const [statusBox, viewBox, toolsBox] = await Promise.all([outputStatus(popout), outputView(popout, 'Messages'), outputPosition(popout)].map(element => element.boundingBox()))
  expect(statusBox.x).toBeGreaterThanOrEqual(viewBox.x + viewBox.width)
  expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(toolsBox.x)
  expect(statusBox.y).toBeLessThan(viewBox.y + viewBox.height)
  await checkWidth(240)
  await expect.poll(() => resultsToolbarFit(popout)).toMatchObject({ fits: true, rows: 2 * oneBar })
  const narrowTools = resultsToolbar(popout)
  await narrowTools.getByRole('button', { name: 'Columns', exact: true }).click()
  const narrowFind = narrowTools.getByRole('textbox', { name: 'Search Column Names', exact: true })
  await narrowFind.click()
  await narrowFind.fill('unmatched_column')
  await expect(resultsSearchCount(popout)).toHaveText('No matches')
  await expect(resultsSearchCount(popout)).toHaveAttribute('title', /^0 of [\d,]+ columns$/)
  await expect.poll(async () => {
    const fit = await resultsToolbarFit(popout)
    if (fit.fits) return true
    const widths = await narrowTools.evaluate(tools => ({
      client: tools.clientWidth,
      scroll: tools.scrollWidth,
      groups: [...tools.children].map(group => [group.className, group.getBoundingClientRect().width, group.getBoundingClientRect().right])
    }))
    return JSON.stringify({ ...fit, ...widths })
  }).toBe(true)
  await expect(narrowFind).toBeInViewport({ ratio: 1 })
  await narrowTools.getByRole('button', { name: 'Cells', exact: true }).click()
  await expect(narrowTools.getByRole('textbox', { name: 'Search Results', exact: true })).toHaveValue('unmatched_column')
  const closeResults = narrowTools.getByRole('button', { name: 'Close Results', exact: true })
  await expect(closeResults).toBeInViewport({ ratio: 1 })
  await closeResults.click({ trial: true })
  await moreResultsTools(popout).click()
  await expect(resultsToolsMenu(popout)).toBeVisible()
  await popout.keyboard.press('Escape')
  await popoutWidth(440)
  await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'horizontal')
  await expect(outputPosition(popout)).toHaveAccessibleName(/below/i)
  await sizeOutput(popout, 120)
  await expect.poll(() => resultTabsFold(popout)).toBe('none')
  await expect(foldedCount(popout)).toBeInViewport({ ratio: 1 })
  await foldedCount(popout).click()
  await expect(resultsPickerFilter(popout)).toBeFocused()
  await expect(resultsPicker(page)).toHaveCount(0)
  await popout.keyboard.press('Escape')
  await expect(foldedCount(popout)).toBeFocused()
  await popoutWidth(wideWindow)
  await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'vertical')
  await expect.poll(measuredWidth).toBe(240)
  await outputPosition(popout).click()
  await expect(outputSash(popout)).toHaveAttribute('aria-orientation', 'horizontal')
  await expect.poll(async () => Math.round((await outputPane(popout).boundingBox()).height)).toBeCloseTo(120, -1)
  // These choices follow the query back to its group and through a rerun.
  const selectedOnly = scope => columnProfile(scope).getByRole('button', { name: 'Selected Columns Only', exact: true })
  await toggle('Column Profile')
  await selectedOnly(popout).click()
  await toggle('Row Size')
  await dockQueryPopoutBack(popout)
  await expect(resultTab(page, `${name128}, Result 1`)).toBeVisible()
  await expect(selectedOnly(page)).toHaveAttribute('aria-pressed', 'true')
  console.log('Grouped results checks: popped out, Results shows the same names, and its toolbar folds to the width of the popout with ⋯ opening there.')

  // 11. A second editor keeps its own results controls even when both groups are visible.
  await resizeContent(application, page, 1600, 900)
  await enlargeOutput(page)
  const tool = name => resultsToolsMenu(page).getByRole('menuitemcheckbox', { name, exact: true })
  for (const name of ['Results as Tabs', 'Show Spaces and Tabs', 'Sort Text by Length in Bytes']) {
    await moreResultsTools(page).click()
    await tool(name).click()
  }
  // Custom defaults fit either half of the split, so the window width doesn't clamp the values under test.
  expect(await page.evaluate(() => window.varia.updateSettings({
    'queryResults.grid.columnProfileWidth': 240, 'queryResults.grid.cellPreviewWidth': 280
  }))).toMatchObject({ ok: true })
  const largeCell = '-- varia-fake: sets=L2*1'
  await run(largeCell)
  const firstId = await documentTabId(activeDocument(page))
  const first = editorGroupForDocument(page, { id: firstId })
  await expect(gridCell(resultGrid(first), 0, 0)).toContainText('<n><n>')
  await newQueryInGroupButton(first).click()
  await expect(first).toHaveCount(0)
  await run(largeCell)
  const secondId = await documentTabId(activeDocument(page))
  const second = editorGroupForDocument(page, { id: secondId })
  await editorTextbox(second).focus()
  await page.keyboard.press('ControlOrMeta+\\')
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await expect(outputPane(first).locator(part.resultStack)).toBeVisible()
  await expect(resultTabs(second)).toBeVisible()
  for (const group of [first, second]) {
    await expect.poll(async () => (await outputPane(group).boundingBox()).width).toBeLessThan(730)
    await expect.poll(() => resultsToolbarFit(group)).toMatchObject({ fits: true, rows: 2 * oneBar })
  }
  await expect(selectedOnly(first)).toHaveAttribute('aria-pressed', 'true')
  await expect(columnProfile(second)).toHaveCount(0)
  await moreResultsTools(first).click()
  await expect(tool('Row Size')).toHaveAttribute('aria-checked', 'false')
  await expect(tool('Show Spaces and Tabs')).toHaveAttribute('aria-checked', 'true')
  await expect(tool('Sort Text by Length in Bytes')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await moreResultsTools(second).click()
  await expect(tool('Row Size')).toHaveAttribute('aria-checked', 'true')
  await expect(tool('Show Spaces and Tabs')).toHaveAttribute('aria-checked', 'false')
  await expect(tool('Sort Text by Length in Bytes')).toHaveAttribute('aria-checked', 'false')
  await expect(tool('Column Profile: Selected Columns Only')).toHaveAttribute('aria-checked', 'false')
  await expect(tool('Column Profile')).toHaveAttribute('aria-checked', 'false')
  await tool('Column Profile').click()
  await expect(selectedOnly(second)).toHaveAttribute('aria-pressed', 'false')
  const checkWidths = async (panel, name, width) => {
    const sash = group => panel(group).getByRole('separator', { name, exact: true })
    await expect(sash(first)).toHaveAttribute('aria-valuenow', String(width))
    await sash(first).press('ArrowRight')
    await expect(sash(first)).toHaveAttribute('aria-valuenow', String(width - 16))
    await expect(sash(second)).toHaveAttribute('aria-valuenow', String(width))
    await sash(first).dblclick()
    await expect(sash(first)).toHaveAttribute('aria-valuenow', String(width))
  }
  await checkWidths(columnProfile, 'Resize column profile', 240)
  const closeProfile = group => columnProfile(group).getByRole('button', { name: 'Close Column Profile', exact: true }).click()
  await closeProfile(first)
  await expect(columnProfile(first)).toHaveCount(0)
  await expect(columnProfile(second)).toBeVisible()
  await closeProfile(second)

  // Both previews still use one pool. A focused preview displaces the other until a deliberate Load.
  const loaded = async group => {
    const preview = cellPreview(group)
    await expect(preview.getByRole('radio', { name: 'Pretty', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(preview.getByRole('radio', { name: 'Pretty', exact: true })).toBeEnabled()
    await expect(preview.getByRole('textbox')).toBeVisible()
  }
  const paused = async group => {
    const preview = cellPreview(group)
    await expect(preview.getByRole('status').filter({ hasText: 'Cell Preview paused to free memory' })).toBeVisible()
    await expect(preview.getByRole('textbox')).toHaveCount(0)
    const load = preview.getByRole('button', { name: 'Load Cell Preview', exact: true })
    await expect(load).toBeVisible()
    return load
  }
  for (const group of [second, first]) {
    const grid = resultGrid(group), large = gridCell(grid, 0, 0)
    await expect(large).toContainText('<n><n>')
    await grid.focus()
    await page.keyboard.press('ControlOrMeta+Home')
    await expect(large).toHaveAttribute('aria-selected', 'true')
    await large.hover()
    await expect(large).toHaveAttribute('title', 'Preview cell (Enter)')
  }
  await gridCell(resultGrid(second), 0, 0).click()
  await loaded(second)
  // The copy icon keeps its name, remains inside the panel and shares the format control's row down to the minimum.
  const preview = cellPreview(second), copyRaw = preview.getByRole('button', { name: 'Copy Raw', exact: true })
  for (const width of [350, 220, 280]) {
    expect(await page.evaluate(px => window.varia.updateSettings({ 'queryResults.grid.cellPreviewWidth': px }), width)).toMatchObject({ ok: true })
    await expect.poll(async () => Math.round((await preview.boundingBox()).width)).toBe(width)
    const panel = await preview.boundingBox(), format = await preview.getByRole('radiogroup', { name: 'Display Format' }).boundingBox()
    const wrap = await preview.getByRole('button', { name: 'Word Wrap' }).boundingBox(), copy = await copyRaw.boundingBox()
    const border = await preview.evaluate(element => parseFloat(getComputedStyle(element).borderLeftWidth))
    expect(format.x - panel.x - border).toBeCloseTo(8, 0)
    expect(copy.width).toBe(wrap.width)
    expect(await copyRaw.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true)
    expect(copy.x + copy.width).toBeLessThanOrEqual(panel.x + panel.width)
    expect(copy.y + copy.height / 2).toBeCloseTo(format.y + format.height / 2, 0)
  }
  await expect(cellPreview(first)).toHaveCount(0)
  await gridCell(resultGrid(first), 0, 0).click()
  await loaded(first)
  const loadSecond = await paused(second)
  await checkWidths(cellPreview, 'Resize cell preview', 280)
  await loadSecond.click()
  await loaded(second)
  const resume = await paused(first)
  await resume.click()
  await loaded(first)
  await paused(second)
  await cellPreview(second).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  await expect(cellPreview(second)).toHaveCount(0)
  await loaded(first)
  console.log('Cell Preview protects the focused query, pauses its sibling, and loads that cell again on request.')

  // 12. The Messages strip's height is its query's too: beside another query, in its own window and back in a group.
  await cellPreview(first).getByRole('button', { name: 'Close Cell Preview', exact: true }).click()
  for (const group of [second, first]) {
    await editorTextbox(group).focus()
    await page.keyboard.press('Control+A')
    await page.keyboard.insertText('-- varia-fake: sets=N1*50 messages=40')
    await page.keyboard.press('F5')
    await expect(messagesStrip(group)).toHaveText('Messages · 40 · no errors')
    if (await messagesStrip(group).getAttribute('aria-expanded') === 'false') await messagesStrip(group).click()
    await stripValues(group)
  }
  const strip = async scope => (await stripSize(scope)).strip
  const untouched = await strip(second)
  await dragStrip(first, 20)
  const chosen = (await stripValues(first)).now
  expect(chosen).toBeGreaterThan(untouched)
  expect(await strip(second)).toBe(untouched)
  // The second is drawn as tabs: its grid keeps its rows of tabs, its header and four rows.
  await dragStrip(second, 2000)
  const tabbed = await stripValues(second)
  expect(tabbed.now).toBe(tabbed.max)
  await expect(resultTabs(second)).toBeVisible()
  await expect(gridCell(resultGrid(second), 3, 0)).toBeInViewport({ ratio: 1 })
  expect(await strip(first)).toBe(chosen)
  // An empty result needs less room, but the strip leaves its row of tabs to reach the other one.
  await editorTextbox(second).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('-- varia-fake: sets=N1*0,N1*5 messages=41')
  await page.keyboard.press('F5')
  await expect(messagesStrip(second)).toHaveText('Messages · 41 · no errors')
  await messagesSash(second).press('End')
  await stripValues(second)
  await expect(resultTab(second, 'Result 2')).toBeInViewport({ ratio: 1 })
  // Only this half of the split has folded tabs. Pick the next result without leaving the keyboard.
  await messagesStrip(second).click()
  await sizeOutput(second, 180)
  await expect.poll(() => resultTabsFold(second)).toBe('none')
  await expect(foldedCount(first)).toHaveCount(0)
  await expect(foldedCount(second)).toHaveText('2')
  await foldedCount(second).press('Enter')
  await expect(resultsPickerFilter(page)).toBeFocused()
  await resultsPickerFilter(page).press('ArrowDown')
  await expect(resultsPickerOption(page, 'Result 2, Table')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(resultGrid(second, 'Result 2')).toBeFocused()
  await editorTextbox(first).focus()
  const own = await moveQueryToWindow(application, activeDocument(page))
  own.on('pageerror', error => failures.push(error.message))
  // A new query window can be too short for a taller strip. This size fits Windows CI's 1024x768 screen, and being the same
  // everywhere, it leaves the strip the same room on every platform.
  await popoutSize(own, 900, 660)
  await enlargeOutput(own)
  await expect.poll(() => strip(own)).toBe(chosen)
  await dragStrip(own, 10)
  expect((await stripValues(own)).now).toBe(chosen + 10)
  await messagesSash(own).press('ArrowDown')
  await expect.poll(() => strip(own)).toBe(chosen - 6)
  await dockQueryPopoutBack(own)
  await expect.poll(() => strip(editorGroupForDocument(page, { id: firstId }))).toBe(chosen - 6)
  console.log('Grouped results checks: each query keeps the height of its Messages strip beside another query, in its own window and back in a group.')

  // 13. A new query window draws a comparison's toolbar before its style sheets apply: it still folds to the window, with
  // Save, its only one, inside it.
  const docked = editorGroupForDocument(page, { id: firstId })
  await newQueryInGroupButton(docked).click()
  await expect(docked).toHaveCount(0)
  await run('SELECT * FROM Items -- DIFF_FIXTURE')
  await resultTab(page, 'Result 2').click()
  await gridCell(resultGrid(page, 'Result 2'), 0, 0).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Compare with Previous Result', exact: true }).click()
  await expect(comparisonTools(page, 'Result 3')).toBeVisible()
  const compared = await moveQueryToWindow(application, activeDocument(page))
  compared.on('pageerror', error => failures.push(error.message))
  await expect.poll(() => fitsAcross(comparisonTools(compared, 'Result 3'))).toBe(true)
  await expect(comparisonTools(compared, 'Result 3').getByRole('button', { name: 'Save Results As', exact: true })).toBeInViewport({ ratio: 1 })
  await dockQueryPopoutBack(compared)
  console.log('Grouped results checks: a comparison moved to its own window keeps its Save button in it.')
  expect(failures).toEqual([])
  console.log('Grouped results checks passed: tabs and view tabs with one grid, state kept across switches, Find Next across tabs, closing with focus, the Messages strip, a row too long to fit, switching from a grid with its focus kept and Stacked again.')
} catch (error) {
  await page.screenshot({ path: resolve('artifacts', 'grouped-results-failure.png') }).catch(() => {})
  throw error
} finally {
  clearTimeout(watchdog)
  await application.close().catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
