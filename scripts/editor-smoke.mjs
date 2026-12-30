import { electron, expect } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { activeDocumentName, backendReady, blankStatusPoint, statusFactsRead, caretStatus, clickQueryPlanOption, closeDocumentButton, connectDialogWindow, documentTab, documentTabFullyShown, documentTabs, editorSlotMismatches, editorGroupForDocument, editorGroupSash, editorGroups, editorFindButtons, editorGroupTabs, editorTextbox, emptyQueryStripPoint, environmentPill, explorerTree, inputModeStatus, menubar, newQueryInGroupButton, outputPane, outputSash, pageSelected, part, partiallyVisibleDocumentTab, pinDocumentButton, planCanvas, planViewer, queryBarButton, queryBarLayout, queryPlanButton, queryScope, queryScopeFit, queryServer, queryTransactionChip, queryTransactionChipGap, quickInput, quickInputActive, quickInputBox, quickInputRows, resultGrid, resultTabs, selectOpenDocument, submitConnect, tabNameBox, tabShelf, tabShelfRows, tabStackFeedback, tabStackScrollTop, toolbarButton, unsavedMark, warningBanner, expectDialogSpacing, expectEditorShown, dockPanelSash, paneMenuButton, tabCountPlace, shelfLinePoints, tabDropCaret, tabsOutOfViewButton, tabsOutOfViewList } from './fixtures/ui.mjs'

// SSMS's editing commands in the real query editor, over the fake backend (no SQL Server): Comment and Uncomment
// Selection, Make Uppercase and Lowercase, Increase and Decrease Line Indent from Edit › Advanced, Go To Line, Bookmarks
// across queries, Insert Snippet and Surround With, View White Space and Word Wrap kept across a relaunch, Quick Find in a
// selection with F3 and its search text from the caret, and Ctrl+K's chord timeout. Windows and Linux; macOS's menus and keys are checked by hand.
if (process.platform === 'darwin') {
  console.log('Editor suite skipped on macOS.')
  process.exit(0)
}
await mkdir('artifacts', { recursive: true })
const control = await mkdtemp(resolve('artifacts', 'editor-backend-'))
const profile = await mkdtemp(resolve('artifacts', 'editor-profile-'))
await writeFile(join(control, 'wide-session-ids'), '')
let application, page
const failures = []
const watchdog = setTimeout(() => { console.error('Editor suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 300000)

async function launch() {
  const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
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
const menu = name => page.getByRole('menu', { name, exact: true })
const nbsp = String.fromCharCode(160)
/** The visible lines in line order (Monaco reuses line elements, so DOM order is not line order); tabs render as spaces. */
const editorText = () => page.locator('.monaco-editor .view-lines').evaluate(lines => [...lines.querySelectorAll('.view-line')]
  .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top)).map(line => line.textContent).join('\n')).then(text => text.replaceAll(nbsp, ' ').replaceAll('·', ' ').replaceAll('→', ' '))
/** Replaces the whole query with `text`, leaving the caret at its end. */
async function setText(text) {
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}
const chord = async second => { await page.keyboard.press('Control+K'); await page.keyboard.press(`Control+${second}`) }
/** Edit › Advanced › <access key>, from the keyboard as SSMS users do. */
async function advanced(key) {
  await page.keyboard.press('Alt+e')
  await expect(menu('Edit')).toBeVisible()
  await page.keyboard.press('v')
  await expect(menu('Advanced')).toBeVisible()
  await page.keyboard.press(key)
  await expect(menu('Edit')).toHaveCount(0)
}
const advancedItem = async name => {
  await page.keyboard.press('Alt+e')
  await page.keyboard.press('v')
  return menu('Advanced').getByRole('menuitemcheckbox', { name, exact: true })
}
const closeMenus = async () => { await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await expect(page.getByRole('menu')).toHaveCount(0) }
const glyphs = () => page.locator('.monaco-editor ' + part.bookmarkGlyph)
/** How many view lines Monaco draws: one per line, or more for a line that word wrap breaks. */
const viewLines = () => page.locator('.monaco-editor .view-lines .view-line').count()

try {
  await launch()
  // The query shown at the start has the keyboard, with no click first.
  await expect(textbox()).toBeFocused()

  // 1. Comment Selection writes -- with no space, as SSMS does; Uncomment Selection restores the text.
  await setText('select a\nselect b\nselect c')
  await page.keyboard.press('Control+A')
  await chord('C')
  await expect.poll(editorText).toBe('--select a\n--select b\n--select c')
  await chord('U')
  await expect.poll(editorText).toBe('select a\nselect b\nselect c')
  console.log('Editor checks: Ctrl+K Ctrl+C comments every line with --, no space, and Ctrl+K Ctrl+U uncomments them.')

  // 2. Make Uppercase and Make Lowercase change the selection.
  await setText('select 1')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Control+Shift+U')
  await expect.poll(editorText).toBe('SELECT 1')
  await page.keyboard.press('Control+Shift+L')
  await expect.poll(editorText).toBe('select 1')
  console.log('Editor checks: Ctrl+Shift+U and Ctrl+Shift+L change the selection\'s case.')

  // 2b. SQL Formatter: Alt+Shift+F formats lowercase SQL via language.formatSql, and Ctrl+K F opens the caret-anchored
  // Format SQL with Profile picker dialog/listbox and Escape returns focus to the editor.
  await setText('select 1 from dbo.Orders where id = 1')
  await page.keyboard.press('Alt+Shift+F')
  await expect.poll(editorText).toBe('SELECT 1 FROM dbo.Orders WHERE id = 1')
  await page.keyboard.press('Control+K')
  await page.keyboard.press('f')
  const formatPicker = page.getByRole('dialog', { name: 'Format SQL with Profile', exact: true })
  await expect(formatPicker).toBeVisible()
  await expect(formatPicker.getByRole('listbox', { name: 'SQL formatting profiles', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(formatPicker).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  console.log('Editor checks: Alt+Shift+F formats SQL and Ctrl+K F opens the caret-anchored Format SQL with Profile picker.')

  // 3. Edit › Advanced › Increase Line Indent inserts a tab under Keep tabs (SSMS's default): an x typed at column 1
  // leaves the tab filling to column 5. Decrease Line Indent removes it.
  await setText('select 1')
  await advanced('i')
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Home')
  await page.keyboard.press('Home')
  await page.keyboard.insertText('x')
  await expect.poll(editorText).toBe('x   select 1')
  await page.keyboard.press('Backspace')
  await advanced('d')
  await expect.poll(editorText).toBe('select 1')
  console.log('Editor checks: Edit › Advanced › Increase and Decrease Line Indent add and remove a tab.')

  // 4. Go To Line (Ctrl+G): SSMS's dialog, the line range in its label; OK puts the caret at the start of the line, and
  // Escape on a reopened dialog returns focus to the editor.
  await setText('one\ntwo\nthree')
  await page.keyboard.press('Control+G')
  const goTo = page.getByRole('dialog', { name: 'Go To Line', exact: true })
  await expect(goTo).toBeVisible()
  await expectDialogSpacing(goTo)
  await expect(goTo.getByLabel('Line Number (1 - 3):', { exact: true })).toHaveValue('3')
  await page.keyboard.type('4')
  await expect(goTo.getByRole('button', { name: 'OK', exact: true })).toBeDisabled()
  await expect(goTo.getByText('Enter a number from 1 to 3.', { exact: true })).toBeVisible()
  await page.keyboard.press('Control+A')
  await page.keyboard.type('3')
  await page.keyboard.press('Enter')
  await expect(goTo).toHaveCount(0)
  await page.keyboard.insertText('X')
  await expect.poll(editorText).toBe('one\ntwo\nXthree')
  await page.keyboard.press('Control+G')
  await expect(goTo).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(goTo).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  console.log('Editor checks: Ctrl+G goes to a line; the dialog refuses one past the end, and Escape returns to the editor.')

  // Execution scope follows the primary selection, while the position and mode status reuse the editor commands.
  await page.keyboard.press('Control+A')
  await expect(queryBarButton(page, 'Run Selection')).toBeVisible()
  await expect(queryScope(page)).toHaveText('Lines 1–3')
  await page.keyboard.press('ArrowRight')
  await expect(queryBarButton(page, 'Execute')).toBeVisible()
  await expect(queryScope(page)).toHaveText('All')

  // Click the start of the middle line, inside the selected text.
  await page.keyboard.press('Control+A')
  await expect(queryScope(page)).toHaveText('Lines 1–3')
  const middleLine = page.locator('.monaco-editor .view-lines').getByText('two', { exact: true })
  await middleLine.click({ position: { x: 1, y: 4 }, force: true })
  await expect(queryScope(page)).toHaveText('All')
  await expect(caretStatus(page)).toHaveText('Ln 2Col 1Ch 1')

  const fontSize = () => middleLine.evaluate(line => parseFloat(getComputedStyle(line).fontSize))
  const windowZoom = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  const originalFontSize = await fontSize(), originalWindowZoom = await windowZoom()
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -120)
  await expect.poll(fontSize).toBeGreaterThan(originalFontSize)
  expect(await windowZoom()).toBe(originalWindowZoom)
  await page.mouse.wheel(0, 120)
  await page.keyboard.up('Control')
  await expect.poll(fontSize).toBe(originalFontSize)
  expect(await windowZoom()).toBe(originalWindowZoom)
  console.log('Editor checks: clicking selected text places the caret there, and Ctrl+wheel changes the editor font in both directions.')

  await caretStatus(page).click()
  await expect(goTo).toBeVisible()
  await page.keyboard.press('Escape')
  await inputModeStatus(page).click()
  await expect(inputModeStatus(page)).toHaveText('OVR')
  await expect(textbox()).toBeFocused()
  await inputModeStatus(page).click()
  await expect(inputModeStatus(page)).toHaveText('INS')

  // A group-local plus creates and focuses its query; a closed query returns as an unsaved disconnected copy.
  const beforeQol = await activeDocumentName(page)
  await newQueryInGroupButton(editorGroups(page).first()).click()
  const closedQol = await activeDocumentName(page)
  expect(closedQol).not.toBe(beforeQol)
  await expect(textbox()).toBeFocused()
  await page.keyboard.insertText('one\ntwo')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await application.evaluate(({ dialog }) => {
    globalThis.__editorQolMessageBox = dialog.showMessageBox
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await page.keyboard.press('Control+W')
  await expect.poll(() => activeDocumentName(page)).toBe(beforeQol)
  await page.keyboard.press('Control+Shift+T')
  await expect.poll(() => activeDocumentName(page)).toBe(closedQol)
  await expect(unsavedMark(documentTab(page, closedQol))).toBeVisible()
  await expect(queryServer(page)).toHaveValue('')
  await expect(caretStatus(page)).toHaveText('Ln 2Col 2Ch 2')
  await page.keyboard.insertText('X')
  await expect.poll(editorText).toBe('one\ntXwo')
  await page.keyboard.press('Control+W')
  await expect.poll(() => activeDocumentName(page)).toBe(beforeQol)
  const emptyStrip = await emptyQueryStripPoint(editorGroups(page).first())
  expect(emptyStrip, 'a blank tab-strip target').not.toBeNull()
  await page.mouse.dblclick(emptyStrip.x, emptyStrip.y)
  await expect.poll(() => activeDocumentName(page)).not.toBe(beforeQol)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Control+W')
  await expect.poll(() => activeDocumentName(page)).toBe(beforeQol)
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = globalThis.__editorQolMessageBox; delete globalThis.__editorQolMessageBox })
  console.log('Editor checks: execution scope, clickable line and mode status, group New Query, blank-strip double-click and safe Reopen Closed Query.')

  // 5. Bookmarks: Ctrl+K Ctrl+K on lines 1 and 3 shows two glyphs; Ctrl+K Ctrl+N goes to the next, wrapping around, then
  // on to another query's; Ctrl+K Ctrl+L clears them all, and Next Bookmark is then disabled.
  await setText('one\ntwo\nthree')
  await page.keyboard.press('Control+Home')
  await chord('K')
  await page.keyboard.press('Control+End')
  await chord('K')
  await expect(glyphs()).toHaveCount(2)
  await page.keyboard.press('ArrowUp')
  await chord('N')
  await page.keyboard.insertText('N')
  await expect.poll(editorText).toBe('one\ntwo\nNthree')
  await chord('N')
  await page.keyboard.insertText('W')
  await expect.poll(editorText).toBe('Wone\ntwo\nNthree')
  const firstTab = await activeDocumentName(page)
  await page.keyboard.press('Control+N')
  await expect.poll(() => activeDocumentName(page)).not.toBe(firstTab)
  const secondTab = await activeDocumentName(page)
  await textbox().focus()
  await page.keyboard.insertText('second')
  await chord('K')
  await expect(glyphs()).toHaveCount(1)
  await page.keyboard.press('Control+Tab')
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  // The caret is on line 1 after W; the next bookmarks are line 3, then the second query's line 1.
  await textbox().focus()
  await chord('N')
  await page.keyboard.insertText('3')
  await expect.poll(editorText).toBe('Wone\ntwo\n3Nthree')
  await chord('N')
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await chord('L')
  await expect(glyphs()).toHaveCount(0)
  // Query tabs reorder: Ctrl+Shift+PageUp moves the active tab left and keeps it shown, Ctrl+Tab follows the new order,
  // and dragging a tab onto the left part of another drops it before that one, showing it with its text as it was.
  const order = () => documentTabs(page).getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
  const pair = async () => (await order()).filter(name => name === firstTab || name === secondTab)
  const groupNames = index => editorGroupTabs(editorGroups(page).nth(index)).evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
  const shelfGroup = editorGroups(page).first()
  const rowCounts = async group => Promise.all([tabShelfRows(group, true), tabShelfRows(group)])
  const wheelShelf = async (group, pinned, delta) => {
    const box = await tabShelf(group, pinned).boundingBox()
    await page.mouse.move(box.x + 24, box.y + Math.min(12, box.height / 2))
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, delta)
    await page.keyboard.up('Control')
  }
  const openTabMenu = async name => {
    const tab = documentTab(page, name)
    await expect.poll(() => documentTabFullyShown(tab)).toBe(true)
    await tab.click({ button: 'right' })
    await expect(menu('Query tab')).toBeVisible()
    return menu('Query tab')
  }
  const tabShown = name => documentTab(page, name).evaluate(tab => {
    const box = tab.getBoundingClientRect(), view = tab.closest('[role="tablist"]').getBoundingClientRect()
    return box.left >= view.left - 1 && box.right <= view.right + 1
  })
  expect(await pair()).toEqual([firstTab, secondTab])
  await textbox().focus()
  await page.keyboard.press('Control+Shift+PageUp')
  await expect.poll(pair).toEqual([secondTab, firstTab])
  expect(await activeDocumentName(page)).toBe(secondTab)
  const releaseTab = async () => {
    // Input can arrive before the deferred cleanup, while Dockview still needs the resolver to commit its drop.
    await page.evaluate(() => document.addEventListener('pointerup', event => {
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, buttons: 0 }))
      document.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Control' }))
    }, { capture: true, once: true }))
    await page.mouse.up()
    await expect(page.locator(part.dockingGuides).filter({ visible: true })).toHaveCount(0)
    await expect(page.locator(part.dockingPreview).filter({ visible: true })).toHaveCount(0)
    await expect(page.locator('.dv-drop-target-dropzone').filter({ visible: true })).toHaveCount(0)
  }
  /** Drags with the pointer (Dockview's pointer strategy), in steps so its drag starts and its targets follow. */
  const drag = async (from, to, held = async () => {}) => {
    const start = await from.boundingBox(), x = start.x + start.width / 2, y = start.y + start.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    for (let step = 1; step <= 10; step++) await page.mouse.move(x + (to.x - x) * step / 10, y + (to.y - y) * step / 10)
    await held()
    await releaseTab()
  }
  const targetBox = await documentTab(page, secondTab).boundingBox()
  await drag(documentTab(page, firstTab), { x: targetBox.x + 4, y: targetBox.y + targetBox.height / 2 })
  await expect.poll(pair).toEqual([firstTab, secondTab])
  expect(await editorGroups(page).count()).toBe(1)
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  expect(await editorText()).toBe('Wone\ntwo\n3Nthree')
  // The last tab has nowhere further right to go.
  await selectOpenDocument(page, secondTab)
  // A hidden query tab keeps its bar's space, so the editor a tab switch shows is measured against the slot it keeps.
  await expect.poll(() => editorSlotMismatches(page)).toEqual([])
  await textbox().focus()
  await page.keyboard.press('Control+Shift+PageDown')
  await expect.poll(pair).toEqual([firstTab, secondTab])
  // On a shelf too full to show every tab, the tab Ctrl+Shift+PageUp moves stays in view as it goes.
  const beforeShelfSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(application, page, 1024, 960)
  for (let opened = 0; opened < 30; opened++) await page.keyboard.press('Control+N')
  const moving = await activeDocumentName(page)
  await expect.poll(async () => (await order()).length).toBe(32)
  await expect(documentTabs(page).getByRole('button', { name: /^Show [1-9]\d* more query tabs?$/ })).toHaveCount(0)
  await expect(editorGroupTabs(shelfGroup).and(shelfGroup.locator('[data-tab-overflow]'))).toHaveCount(0)
  // A single row scrolls horizontally through the complete native tab strip, including both endpoints.
  const oneRowBox = await tabShelf(shelfGroup).boundingBox()
  await page.mouse.move(oneRowBox.x + 24, oneRowBox.y + 12)
  await page.mouse.wheel(-20000, 0)
  await expect.poll(() => tabShown(firstTab)).toBe(true)
  await expect.poll(() => tabShown(moving)).toBe(false)
  await page.mouse.wheel(20000, 0)
  await expect.poll(() => tabShown(moving)).toBe(true)
  await expect.poll(() => tabShown(firstTab)).toBe(false)
  await expect.poll(() => tabShelfRows(shelfGroup)).toBe('1')
  // The strip counts the tabs it scrolled away and lists them; choosing one shows it.
  await tabsOutOfViewButton(shelfGroup).focus()
  await page.keyboard.press('ArrowDown')
  await expect(tabsOutOfViewList(shelfGroup).getByRole('button').first()).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(tabsOutOfViewList(shelfGroup).getByRole('button').last()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(tabsOutOfViewButton(shelfGroup)).toBeFocused()
  await tabsOutOfViewButton(shelfGroup).click()
  await tabsOutOfViewList(shelfGroup).getByRole('button', { name: firstTab, exact: true }).click()
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  await expect.poll(() => tabShown(firstTab)).toBe(true)
  await expect(tabsOutOfViewList(shelfGroup)).toBeHidden()
  await selectOpenDocument(page, moving)
  await expect.poll(() => tabShown(moving)).toBe(true)
  await page.mouse.move(oneRowBox.x + 24, oneRowBox.y + 12)
  // A pointer press freezes native drag targets; releasing a clipped tab must still reveal its pin and close actions.
  await page.mouse.wheel(-20000, 0)
  await expect.poll(() => tabShown(firstTab)).toBe(true)
  await page.mouse.wheel(100, 0)
  await expect.poll(() => partiallyVisibleDocumentTab(shelfGroup)).toBeTruthy()
  const clipped = await partiallyVisibleDocumentTab(shelfGroup)
  await page.mouse.click(clipped.x, clipped.y)
  await expect.poll(() => activeDocumentName(page)).toBe(clipped.name)
  await expect.poll(() => tabShown(clipped.name)).toBe(true)
  await selectOpenDocument(page, moving)
  await textbox().focus()
  for (let step = 0; step < 32; step++) await page.keyboard.press('Control+Shift+PageUp')
  await expect.poll(async () => (await order())[0]).toBe(moving)
  await expect.poll(() => tabShown(moving)).toBe(true)
  // A pinned tab moves into its group's upper shelf, an unpinned one cannot move before it, and unpinning leaves it
  // first among the unpinned. The overflow list reaches a tab whose native element is outside the shown rows.
  const last = (await order()).at(-1)
  await selectOpenDocument(page, last)
  await documentTab(page, last).focus()
  await pinDocumentButton(page, last).click()
  await expect.poll(async () => (await order())[0]).toBe(last)
  await expect(documentTab(page, last)).toBeFocused()
  await expect(pinDocumentButton(page, last, true)).toBeVisible()
  // The inactive pinned tab's menu adjusts its shelf without selecting it, and disables actions at their natural bounds.
  await selectOpenDocument(page, moving)
  const singlePinMenu = await openTabMenu(last)
  await expect(singlePinMenu.getByRole('menuitem', { name: 'Increase Tab Stack Height', exact: true })).toBeDisabled()
  await expect(singlePinMenu.getByRole('menuitem', { name: 'Decrease Tab Stack Height', exact: true })).toBeDisabled()
  expect(await activeDocumentName(page)).toBe(moving)
  await page.keyboard.press('Escape')
  await wheelShelf(shelfGroup, true, 120)
  await expect(tabStackFeedback(shelfGroup)).toHaveText('All tabs fit in one row')
  // One pinned tab must not prevent Ctrl+scroll from expanding the many unpinned tabs below it.
  await wheelShelf(shelfGroup, false, 120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '2'])
  await expect(tabStackFeedback(shelfGroup)).toHaveText('2 rows')
  await expect(tabStackFeedback(shelfGroup)).toBeHidden()
  await wheelShelf(shelfGroup, false, -120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '1'])
  await wheelShelf(shelfGroup, false, -120)
  await expect(tabStackFeedback(shelfGroup)).toHaveText('Minimum stack height · 1 row')
  await selectOpenDocument(page, moving)
  await textbox().focus()
  await page.keyboard.press('Control+Shift+PageUp')
  await expect.poll(async () => (await order()).slice(0, 2)).toEqual([last, moving])
  await pinDocumentButton(page, last, true).click()
  await expect(pinDocumentButton(page, last)).toBeVisible()
  expect((await order())[0]).toBe(last)

  const pins = (await order()).filter(name => name !== firstTab && name !== secondTab).slice(0, 22)
  for (const name of pins) {
    await selectOpenDocument(page, name)
    await pinDocumentButton(page, name).click()
    await expect(documentTab(page, name)).toHaveAttribute('data-tab-shelf', 'pinned')
  }
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '1'])
  await selectOpenDocument(page, firstTab)
  const pinnedRowBox = await tabShelf(shelfGroup, true).boundingBox()
  await page.mouse.move(pinnedRowBox.x + 24, pinnedRowBox.y + 12)
  await page.mouse.wheel(-100000, 0)
  await expect.poll(() => documentTabFullyShown(documentTab(page, pins[0]))).toBe(true)
  const inactivePin = pins[0], queryBeforeMenu = await activeDocumentName(page)
  const pinMenu = await openTabMenu(inactivePin)
  await expect(pinMenu.getByRole('menuitem', { name: 'Increase Tab Stack Height', exact: true })).toBeEnabled()
  await expect(pinMenu.getByRole('menuitem', { name: 'Decrease Tab Stack Height', exact: true })).toBeDisabled()
  await pinMenu.getByRole('menuitem', { name: 'Increase Tab Stack Height', exact: true }).click()
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '1'])
  expect(await activeDocumentName(page)).toBe(queryBeforeMenu)
  await expect(tabStackFeedback(shelfGroup)).toHaveText('2 rows')
  await wheelShelf(shelfGroup, true, -120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '1'])
  const zoom = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  await expect(shelfGroup.getByRole('button', { name: /^(Fewer|More) (pinned|query) rows$/ })).toHaveCount(0)
  await wheelShelf(shelfGroup, true, 120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '1'])
  // The pinned popup overlaps the one-row shelf below it. Its wheel input scrolls the popup, leaving that shelf in place.
  await resizeContent(application, page, 1024, 720)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '1'])
  await shelfGroup.getByRole('button', { name: /^Show \d+ more pinned tabs$/ }).click()
  const pinnedPopup = shelfGroup.getByRole('group', { name: 'More pinned tabs', exact: true })
  await expect(pinnedPopup).toBeVisible()
  await expect.poll(() => pinnedPopup.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true)
  const popupBox = await pinnedPopup.boundingBox(), lowerBox = await tabShelf(shelfGroup).boundingBox()
  const popupWheelPoint = { x: Math.max(popupBox.x, lowerBox.x) + 18, y: Math.max(popupBox.y, lowerBox.y) + 12 }
  expect(popupWheelPoint.x).toBeLessThan(Math.min(popupBox.x + popupBox.width, lowerBox.x + lowerBox.width))
  expect(popupWheelPoint.y).toBeLessThan(Math.min(popupBox.y + popupBox.height, lowerBox.y + lowerBox.height))
  const lowerFirst = editorGroupTabs(shelfGroup).and(shelfGroup.locator('[data-tab-shelf="unpinned"]')).first()
  const lowerLeft = await lowerFirst.evaluate(tab => tab.style.left)
  await page.mouse.move(popupWheelPoint.x, popupWheelPoint.y)
  await page.mouse.wheel(0, 120)
  await expect.poll(() => pinnedPopup.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  expect(await lowerFirst.evaluate(tab => tab.style.left)).toBe(lowerLeft)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '1'])
  await page.keyboard.press('Escape')
  await expect(pinnedPopup).not.toBeVisible()
  await resizeContent(application, page, 1024, 960)
  await wheelShelf(shelfGroup, false, 120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '2'])
  await wheelShelf(shelfGroup, true, -120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '2'])
  await wheelShelf(shelfGroup, false, -120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '1'])
  expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBe(zoom)
  // One line runs under each shelf, along its inactive tabs and its list of hidden tabs as beside the strip.
  const pixel = async ({ x, y }) => (await page.screenshot({ clip: { x, y, width: 1, height: 1 }, animations: 'disabled' })).toString('base64')
  const expectShelfLines = async () => {
    await page.mouse.move(600, 600)
    for (const pinned of [true, false]) await expect(async () => {
      const { beside, feet } = await shelfLinePoints(shelfGroup, pinned), line = await pixel(beside)
      expect(feet.length).toBeGreaterThan(1)
      expect(line).not.toBe(await pixel({ x: beside.x, y: beside.y - 1 }))
      for (const foot of [feet[0], feet.at(-1)]) expect(await pixel(foot)).toBe(line)
    }).toPass({ timeout: 15000 })
  }
  await expectShelfLines()
  // Plain wheel input leaves the row counts alone.
  const queryShelfBox = await tabShelf(shelfGroup).boundingBox()
  await page.mouse.move(queryShelfBox.x + 24, queryShelfBox.y + 12)
  await page.mouse.wheel(0, 120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['1', '1'])
  await wheelShelf(shelfGroup, true, 120)
  await wheelShelf(shelfGroup, false, 120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '2'])
  await expectShelfLines()
  for (const pinned of [true, false]) {
    const section = pinned ? 'pinned' : 'unpinned'
    const hidden = editorGroupTabs(shelfGroup).and(shelfGroup.locator(`[data-tab-shelf="${section}"][data-tab-overflow]`))
    const omitted = await hidden.evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
    expect(omitted.length).toBeGreaterThan(1)
    const kind = pinned ? 'pinned' : 'query', name = omitted[0]
    const more = shelfGroup.getByRole('button', { name: `Show ${omitted.length} more ${kind} tabs`, exact: true })
    await expect(more).toHaveText(/^(…|\.{3}) \d+ more$/)
    await more.click()
    const choices = shelfGroup.getByRole('group', { name: `More ${kind} tabs`, exact: true })
    await expect(choices).toBeVisible()
    expect(await choices.getByRole('button').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))).toEqual(omitted)
    await choices.getByRole('button', { name, exact: true }).click()
    await expect.poll(() => activeDocumentName(page)).toBe(name)
    await expect(documentTab(page, name)).not.toHaveAttribute('data-tab-overflow', '')
    await expect(documentTab(page, name)).toBeFocused()
    await expect(choices).not.toBeVisible()
  }
  await page.screenshot({ path: resolve('artifacts', 'tab-stack-overflow.png') })
  // Native End can focus a tab outside the shelf and immediately bring it into the shown rows.
  const end = (await order()).at(-1), firstPinned = (await order())[0]
  await selectOpenDocument(page, firstPinned)
  await expect(documentTab(page, end)).toHaveAttribute('data-tab-overflow', '')
  await documentTab(page, firstPinned).focus()
  await page.keyboard.press('End')
  await expect.poll(() => activeDocumentName(page)).toBe(end)
  await expect(documentTab(page, end)).toBeFocused()
  await expect(documentTab(page, end)).not.toHaveAttribute('data-tab-overflow', '')
  const pinnedOrder = () => shelfGroup.getByRole('tab').and(shelfGroup.locator('[data-tab-shelf="pinned"]')).evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
  // Starting a drag activates its source. An overflow tab promoted into the last slot must stay there as a target.
  const stackedOrder = await pinnedOrder(), promoted = stackedOrder.at(-1)
  await selectOpenDocument(page, promoted)
  const promotedBox = await documentTab(page, promoted).boundingBox()
  await drag(documentTab(page, stackedOrder[0]), { x: promotedBox.x + promotedBox.width - 4, y: promotedBox.y + promotedBox.height / 2 })
  await expect.poll(pinnedOrder).toEqual([...stackedOrder.slice(1), stackedOrder[0]])
  // Native drag also reorders a pinned tab while the shelf has several rows.
  await expect.poll(() => tabShelfRows(shelfGroup, true)).toBe('2')
  const beforeDrag = await pinnedOrder(), pinnedTarget = await documentTab(page, beforeDrag[0]).boundingBox()
  await drag(documentTab(page, beforeDrag[1]), { x: pinnedTarget.x + 4, y: pinnedTarget.y + pinnedTarget.height / 2 })
  await expect.poll(async () => (await pinnedOrder()).slice(0, 2)).toEqual([beforeDrag[1], beforeDrag[0]])
  await wheelShelf(shelfGroup, false, -120)
  await expect.poll(() => rowCounts(shelfGroup)).toEqual(['2', '1'])

  // Row choices belong to their editor group. A new split starts with one row and expands independently.
  await selectOpenDocument(page, end)
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  const leftGroup = editorGroups(page).nth(0), rightGroup = editorGroups(page).nth(1)
  await expect.poll(() => rowCounts(leftGroup)).toEqual(['2', '1'])
  await expect.poll(() => tabShelfRows(rightGroup)).toBe('1')
  for (let opened = 0; opened < 3; opened++) {
    await page.keyboard.press('Control+N')
    await expect.poll(async () => (await groupNames(1)).length).toBe(opened + 2)
  }
  await wheelShelf(rightGroup, false, 120)
  await expect.poll(() => tabShelfRows(rightGroup)).toBe('2')
  await expect.poll(() => rowCounts(leftGroup)).toEqual(['2', '1'])
  await wheelShelf(leftGroup, false, 120)
  await expect.poll(() => rowCounts(leftGroup)).toEqual(['2', '2'])
  await expect.poll(() => tabShelfRows(rightGroup)).toBe('2')
  // A context menu in the other group acts on its clicked tab, while the active query and the right group stay put.
  const activeBeforeLeftMenu = await activeDocumentName(page)
  const leftContextPin = await editorGroupTabs(leftGroup).and(leftGroup.locator('[data-tab-shelf="pinned"]:not([data-tab-overflow])')).first().getAttribute('aria-label')
  const leftMenu = await openTabMenu(leftContextPin)
  await leftMenu.getByRole('menuitem', { name: 'Increase Tab Stack Height', exact: true }).click()
  await expect.poll(() => rowCounts(leftGroup)).toEqual(['3', '2'])
  await expect.poll(() => tabShelfRows(rightGroup)).toBe('2')
  expect(await activeDocumentName(page)).toBe(activeBeforeLeftMenu)
  // Keep the viewport shorter than the 22 pinned rows even when a query owns the entire editor area.
  await resizeContent(application, page, 1024, 720)
  // Expand every pinned tab into its own row, then scroll the stack's viewport to the end.
  await selectOpenDocument(page, leftContextPin)
  await expect.poll(() => tabStackScrollTop(leftGroup)).toBe(0)
  const stackBox = await documentTabs(leftGroup).boundingBox()
  await page.mouse.move(stackBox.x + 24, stackBox.y + 12)
  await page.keyboard.down('Control')
  for (let rows = 4; rows <= pins.length; rows++) {
    await page.mouse.wheel(0, 120)
    await expect.poll(() => tabShelfRows(leftGroup, true)).toBe(String(rows))
  }
  await page.keyboard.up('Control')
  await expect(leftGroup.getByRole('button', { name: /^Show \d+ more pinned tabs$/ })).toHaveCount(0)
  await expect.poll(async () => {
    const [shelf, viewport] = await Promise.all([tabShelf(leftGroup, true).boundingBox(), documentTabs(leftGroup).boundingBox()])
    return shelf.height > viewport.height
  }).toBe(true)
  await page.mouse.wheel(0, 100000)
  await expect.poll(() => tabStackScrollTop(leftGroup)).toBeGreaterThan(0)
  await expect.poll(() => documentTabFullyShown(editorGroupTabs(leftGroup).and(leftGroup.locator('[data-tab-shelf="pinned"]')).last())).toBe(true)
  await page.mouse.wheel(0, -100000)
  await expect.poll(() => tabStackScrollTop(leftGroup)).toBe(0)
  await documentTab(page, leftContextPin).focus()
  const nativeEnd = await editorGroupTabs(leftGroup).last().getAttribute('aria-label')
  await page.keyboard.press('End')
  await expect.poll(() => activeDocumentName(page)).toBe(nativeEnd)
  await expect(documentTab(page, nativeEnd)).toBeFocused()
  await expect.poll(() => documentTabFullyShown(documentTab(page, nativeEnd))).toBe(true)
  await page.keyboard.press('Home')
  const nativeHome = await editorGroupTabs(leftGroup).first().getAttribute('aria-label')
  await expect.poll(() => activeDocumentName(page)).toBe(nativeHome)
  await expect(documentTab(page, nativeHome)).toBeFocused()
  await expect.poll(() => tabStackScrollTop(leftGroup)).toBe(0)
  await page.keyboard.down('Control')
  for (let rows = pins.length - 1; rows >= 2; rows--) {
    await page.mouse.wheel(0, -120)
    await expect.poll(() => tabShelfRows(leftGroup, true)).toBe(String(rows))
  }
  await page.keyboard.up('Control')
  await expect.poll(() => rowCounts(leftGroup)).toEqual(['2', '2'])
  await expect.poll(() => tabShelfRows(rightGroup)).toBe('2')
  await page.keyboard.press('Alt+w')
  await menu('Window').getByRole('menuitem', { name: 'Join All Editor Groups', exact: true }).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await wheelShelf(editorGroups(page).first(), true, -120)
  await wheelShelf(editorGroups(page).first(), false, -120)
  await expect.poll(() => rowCounts(editorGroups(page).first())).toEqual(['1', '1'])
  for (const name of (await order()).filter(name => name !== firstTab && name !== secondTab)) {
    await selectOpenDocument(page, name)
    await closeDocumentButton(page, name).click()
  }
  await expect.poll(pair).toEqual([firstTab, secondTab])
  await resizeContent(application, page, ...beforeShelfSize)
  console.log('Editor checks: one-row shelves scroll horizontally through all tabs, pinned and query shelves stack independently with Ctrl+scroll, counted overflow and End reach hidden tabs, and native dragging and independent editor groups still work.')

  // Clean tabs keep their metadata and F2 entry point when Dockview replaces a native wrapper during a split or move.
  const beforeTabRegressions = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(application, page, 1024, 720)
  const cleanTabs = []
  const newCleanTab = async () => {
    const before = await order()
    await page.keyboard.press('Control+N')
    await expect.poll(async () => (await order()).length).toBe(before.length + 1)
    const added = (await order()).filter(name => !before.includes(name))
    expect(added).toHaveLength(1)
    const name = added[0]
    await selectOpenDocument(page, name)
    await documentTab(page, name).focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => activeDocumentName(page)).toBe(name)
    cleanTabs.push(name)
    return name
  }
  const cleanRename = async name => {
    const tab = documentTab(page, name)
    await expect(tab).toHaveAttribute('data-document-tab', '')
    await expect(tab).toHaveAttribute('title', name)
    await expect(unsavedMark(tab)).toHaveCount(0)
    await tab.focus()
    await page.keyboard.press('F2')
    await expect(tabNameBox(page)).toHaveValue(name)
    await page.keyboard.press('Escape')
    await expect(tab).toBeFocused()
    await expect(tabNameBox(page)).toHaveCount(0)
  }
  const movedClean = await newCleanTab()
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  await expect.poll(() => groupNames(1)).toEqual([movedClean])
  await cleanRename(movedClean)
  const otherClean = await newCleanTab()
  await selectOpenDocument(page, movedClean)
  await page.keyboard.press('Control+Alt+ArrowLeft')
  await expect(editorGroups(page)).toHaveCount(2)
  await expect.poll(() => groupNames(0)).toContain(movedClean)
  await expect.poll(() => groupNames(1)).toEqual([otherClean])
  await cleanRename(movedClean)
  await page.keyboard.press('Control+Alt+ArrowRight')
  await expect.poll(() => groupNames(1)).toEqual([otherClean, movedClean])
  await cleanRename(movedClean)
  const beforeCleanReorder = await groupNames(1), cleanIndex = beforeCleanReorder.indexOf(movedClean)
  expect(cleanIndex).toBeGreaterThan(0)
  const afterCleanReorder = [...beforeCleanReorder]
  afterCleanReorder.splice(cleanIndex - 1, 2, movedClean, beforeCleanReorder[cleanIndex - 1])
  await page.keyboard.press('Control+Shift+PageUp')
  await expect.poll(() => groupNames(1)).toEqual(afterCleanReorder)
  await cleanRename(movedClean)
  for (let opened = 0; opened < 4; opened++) await newCleanTab()

  // Ctrl+Tab and its reverse follow the selected tab through a one-column shelf and across groups.
  const narrowGroup = editorGroups(page).nth(1), cycleOrder = await groupNames(1)
  expect(cycleOrder).toHaveLength(6)
  const cycleFirst = documentTab(page, cycleOrder[0]), cycleSecond = documentTab(page, cycleOrder[1])
  await cycleFirst.focus()
  await page.keyboard.press('Enter')
  await expect(cycleFirst).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => tabShelfRows(narrowGroup)).toBe('1')
  await expect(cycleSecond).not.toHaveAttribute('data-tab-overflow', '')
  await expect.poll(() => tabShown(cycleOrder[1])).toBe(false)
  await page.keyboard.press('Control+Tab')
  await expect.poll(() => activeDocumentName(page)).toBe(cycleOrder[1])
  await expect(cycleSecond).toBeFocused()
  await expect(cycleSecond).not.toHaveAttribute('data-tab-overflow', '')
  await expect.poll(() => tabShown(cycleOrder[1])).toBe(true)
  await page.keyboard.press('Control+Shift+Tab')
  await expect.poll(() => activeDocumentName(page)).toBe(cycleOrder[0])
  await expect(cycleFirst).toBeFocused()
  await expect.poll(() => tabShown(cycleOrder[0])).toBe(true)
  await page.keyboard.press('End')
  await expect.poll(() => activeDocumentName(page)).toBe(cycleOrder.at(-1))
  await page.keyboard.press('Control+Tab')
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  await expect(documentTab(page, firstTab)).toBeFocused()
  await page.keyboard.press('Control+Shift+Tab')
  await expect.poll(() => activeDocumentName(page)).toBe(cycleOrder.at(-1))
  await expect(documentTab(page, cycleOrder.at(-1))).toBeFocused()
  await cycleFirst.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Control+Tab')
  await expect(cycleSecond).toBeFocused()
  await page.keyboard.press('Control+W')
  await expect(cycleSecond).toHaveCount(0)
  await expect(cycleFirst).toHaveCount(1)
  await selectOpenDocument(page, cycleOrder[0])
  const narrowEditor = editorTextbox(narrowGroup)
  await narrowEditor.focus()
  await page.keyboard.press('Control+Tab')
  await expect.poll(() => activeDocumentName(page)).not.toBe(cycleOrder[0])
  await expect(narrowEditor).toBeFocused()
  for (const name of cleanTabs) {
    if (!await documentTab(page, name).count()) continue
    await selectOpenDocument(page, name)
    await closeDocumentButton(page, name).click()
  }
  await expect(editorGroups(page)).toHaveCount(1)
  await resizeContent(application, page, ...beforeTabRegressions)
  await expect.poll(pair).toEqual([firstTab, secondTab])
  console.log('Editor checks: clean split, moved and reordered tabs retain F2 rename; Ctrl+Tab keeps native tab focus visible across one-column shelves and groups, closes the selected query, and keeps editor focus when cycling from text.')

  // Editor groups: Split Editor Right (Ctrl+\) moves the active query into a new group on the right, with its own strip
  // and editor; Ctrl+K Ctrl+Left and Right focus the groups; Move Editor into Previous Group (Ctrl+Alt+Left) joins them
  // again, and the empty group goes.
  await selectOpenDocument(page, secondTab)
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  const groupText = index => editorGroups(page).nth(index).locator('.monaco-editor .view-lines').innerText()
  // Monaco draws the shown query's lines on its next frame.
  const drawnText = async index => (await groupText(index)).replace(/\s+/g, '')
  await expect.poll(() => drawnText(0)).not.toBe('')
  const secondText = await drawnText(0)
  await textbox().focus()
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  expect(await groupNames(0)).toEqual([firstTab])
  expect(await groupNames(1)).toEqual([secondTab])
  await expect(page.locator(part.editorPane)).toHaveCount(2)
  // Each group is a region named for its shown query, apart from the document frames named for theirs.
  await expect(page.getByRole('region', { name: 'Editor group: ' + secondTab, exact: true })).toHaveCount(1)
  await expect(page.getByRole('region', { name: secondTab, exact: true })).toHaveCount(0)
  expect(await activeDocumentName(page)).toBe(secondTab)
  const lefts = await editorGroups(page).evaluateAll(groups => groups.map(group => group.getBoundingClientRect().left))
  expect(lefts[1]).toBeGreaterThan(lefts[0])
  // Each group's editor shows its own query, side by side.
  await expect.poll(() => drawnText(1)).toBe(secondText)
  await chord('ArrowLeft')
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  await expect(editorGroups(page).nth(0).locator('.monaco-editor [role="textbox"]')).toBeFocused()
  await chord('ArrowRight')
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await page.keyboard.press('Control+Alt+ArrowLeft')
  await expect(editorGroups(page)).toHaveCount(1)
  await expect.poll(pair).toEqual([firstTab, secondTab])
  expect(await activeDocumentName(page)).toBe(secondTab)
  // Dragging a tab onto the docking compass's Dock right of panel splits its group there, as the workspace's panels
  // dock; Window › Join All Editor Groups puts every query back in one group.
  const area = await editorGroups(page).first().boundingBox(), tabBox = await documentTab(page, secondTab).boundingBox()
  await page.mouse.move(tabBox.x + 20, tabBox.y + tabBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(area.x + area.width / 2 + 95, area.y + area.height / 2, { steps: 8 })
  await expect(page.locator(part.dockingGuides).filter({ visible: true })).toHaveCount(1)
  const guide = await page.locator('[data-guide-position="right"][data-guide-scope="panel"]').boundingBox()
  await page.mouse.move(guide.x + guide.width / 2, guide.y + guide.height / 2, { steps: 3 })
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await expect(page.locator(part.dockingPreview)).toBeVisible()
  // The compass is read through the dragged tab, which the pointer carries over it.
  await expect.poll(() => page.locator(part.tabGhost).evaluate(ghost => Number(getComputedStyle(ghost).opacity))).toBeLessThanOrEqual(.4)
  // Escape ends the whole drag, Dockview's part of it too, with the button still down; letting go then moves nothing.
  await expect(page.locator(part.tabGhost)).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.locator(`${part.dockingGuides}, ${part.dockingPreview}, ${part.tabGhost}`)).toHaveCount(0)
  await page.mouse.up()
  await expect.poll(pair).toEqual([firstTab, secondTab])
  await expect(editorGroups(page)).toHaveCount(1)
  await page.mouse.move(tabBox.x + 20, tabBox.y + tabBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(guide.x + guide.width / 2, guide.y + guide.height / 2, { steps: 8 })
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await releaseTab()
  await expect(editorGroups(page)).toHaveCount(2)
  expect(await groupNames(1)).toEqual([secondTab])
  await page.keyboard.press('Alt+w')
  await menu('Window').getByRole('menuitem', { name: 'Join All Editor Groups', exact: true }).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await expect.poll(pair).toEqual([firstTab, secondTab])
  // The release can contain a newer position than the last move: an old right-split highlight must not beat center.
  const releaseArea = await editorGroups(page).first().boundingBox(), releaseFrom = await documentTab(page, secondTab).boundingBox()
  await page.mouse.move(releaseFrom.x + 20, releaseFrom.y + releaseFrom.height / 2)
  await page.mouse.down()
  await page.mouse.move(releaseArea.x + releaseArea.width / 2 + 36, releaseArea.y + releaseArea.height / 2, { steps: 8 })
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await page.evaluate(({ x, y }) => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: x, clientY: y, buttons: 0 })),
    { x: releaseArea.x + releaseArea.width / 2, y: releaseArea.y + releaseArea.height / 2 })
  await expect(editorGroups(page)).toHaveCount(1)
  await expect(page.locator(part.dockingGuides).filter({ visible: true })).toHaveCount(0)
  await expect(page.locator(part.dockingPreview).filter({ visible: true })).toHaveCount(0)
  await page.mouse.up()
  // Moving a query onto another split's tab strip also clears the compass after release.
  await textbox().focus()
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  const otherStrip = await documentTab(page, firstTab).boundingBox()
  await drag(documentTab(page, secondTab), { x: otherStrip.x + 4, y: otherStrip.y + otherStrip.height / 2 })
  await expect(editorGroups(page)).toHaveCount(1)
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await selectOpenDocument(page, firstTab)
  await page.keyboard.press('Control+Shift+PageUp')
  await expect.poll(pair).toEqual([firstTab, secondTab])
  // One group above the other: side by side in a small window, a tab fills its strip and leaves no empty part.
  const splitDown = async () => { await page.keyboard.press('Control+k'); await page.keyboard.press('Control+\\') }
  // The empty part of a strip takes a drop too, after its last tab, and so do the count's blank place and the buttons
  // beside it: in the tab's own strip and in another group's.
  const middleOf = async locator => { const box = await locator.boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
  for (const spaceIn of [emptyQueryStripPoint, group => middleOf(tabCountPlace(group)), group => middleOf(newQueryInGroupButton(group))]) {
    const dropOnSpace = async (name, group) => {
      const space = await spaceIn(group)
      expect(space, 'a blank tab-strip target').not.toBeNull()
      await drag(documentTab(page, name), space, () => expect(tabDropCaret(group)).toHaveCount(1))
      await expect(tabDropCaret(page)).toHaveCount(0)
    }
    await dropOnSpace(firstTab, editorGroups(page).first())
    await expect.poll(pair).toEqual([secondTab, firstTab])
    await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
    await textbox().focus()
    await splitDown()
    await expect(editorGroups(page)).toHaveCount(2)
    await dropOnSpace(secondTab, editorGroups(page).nth(1))
    await expect(editorGroups(page)).toHaveCount(1)
    await expect.poll(pair).toEqual([firstTab, secondTab])
  }
  // Beside a pinned row a tab still lands last in its own row, where the line is, whichever row the pointer is beside.
  const besidePinned = async (name, space, after, order) => {
    await textbox().focus()
    await splitDown()
    await expect(editorGroups(page)).toHaveCount(2)
    const point = await space(editorGroups(page).first())
    await drag(documentTab(page, name), point, async () => expect(await tabDropCaret(page).evaluate(tab => tab.textContent)).toContain(after))
    await expect(editorGroups(page)).toHaveCount(1)
    await expect.poll(async () => (await documentTabs(page).getByRole('tab').evaluateAll(tabs => tabs.map(tab => {
      const { x, y } = tab.getBoundingClientRect()
      return { name: tab.getAttribute('aria-label'), x, y }
    }).sort((a, b) => a.y - b.y || a.x - b.x).map(tab => tab.name))).filter(name => order.includes(name))).toEqual(order)
  }
  await page.keyboard.press('Control+n')
  await expect.poll(() => activeDocumentName(page)).not.toBe(secondTab)
  const thirdTab = await activeDocumentName(page)
  await pinDocumentButton(page, firstTab).click()
  // Pinning a tab while the editor has focus keeps focus in the editor instead of moving it to the pinned tab.
  await expect(documentTab(page, firstTab)).toHaveAttribute('data-tab-shelf', 'pinned')
  await expect(textbox()).toBeFocused()
  // The buttons are beside the pinned row, the blank end of the strip beside the other.
  await besidePinned(thirdTab, group => middleOf(newQueryInGroupButton(group)), secondTab, [firstTab, secondTab, thirdTab])
  await pinDocumentButton(page, thirdTab).click()
  await expect(documentTab(page, thirdTab)).toHaveAttribute('data-tab-shelf', 'pinned')
  await expect(textbox()).toBeFocused()
  await besidePinned(thirdTab, async group => { const row = await documentTab(group, secondTab).boundingBox(); return { x: row.x + row.width + 40, y: row.y + row.height / 2 } }, firstTab, [firstTab, thirdTab, secondTab])
  await closeDocumentButton(page, thirdTab).click()
  await pinDocumentButton(page, firstTab, true).click()
  await expect.poll(pair).toEqual([firstTab, secondTab])
  // The line that says where a tab lands goes once the pointer leaves the strip for the editor.
  const countPlace = await middleOf(tabCountPlace(editorGroups(page).first())), heldTab = await middleOf(documentTab(page, firstTab)), overEditor = await middleOf(editorGroups(page).first())
  await page.mouse.move(heldTab.x, heldTab.y)
  await page.mouse.down()
  await page.mouse.move(countPlace.x, countPlace.y, { steps: 10 })
  await expect(tabDropCaret(page)).toHaveCount(1)
  await page.mouse.move(overEditor.x, overEditor.y, { steps: 5 })
  await expect(tabDropCaret(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(pair).toEqual([firstTab, secondTab])
  // Closing a group's shown query shows the next one in that group (the one before, at the strip's end), not the next in
  // order, which is in another group. New Query takes the keyboard from the tab it was pressed on.
  await documentTab(page, secondTab).click()
  await expect(textbox()).toBeFocused()
  await documentTab(page, secondTab).focus()
  await expect(documentTab(page, secondTab)).toBeFocused()
  await page.keyboard.press('Control+N')
  await expect(textbox()).toBeFocused()
  await expect.poll(async () => (await order()).length).toBe(3)
  const third = await activeDocumentName(page)
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(4)
  const fourth = await activeDocumentName(page)
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  expect(await groupNames(1)).toEqual([fourth])
  await selectOpenDocument(page, third)
  await expect.poll(() => activeDocumentName(page)).toBe(third)
  await documentTab(page, third).focus()
  await page.keyboard.press('Control+W')
  await expect(documentTab(page, third)).toHaveCount(0)
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  // Ctrl+W closed it while its tab had focus: the keyboard stays in the strip, on the tab shown next.
  await expect(documentTab(page, secondTab)).toBeFocused()
  await closeDocumentButton(page, fourth).click()
  await expect(editorGroups(page)).toHaveCount(1)
  // One group above the other: the group whose only tab closes with its X takes nothing from the query being typed in.
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(3)
  const below = await activeDocumentName(page)
  await expect(textbox()).toBeFocused()
  await splitDown()
  await expect(editorGroups(page)).toHaveCount(2)
  const above = editorGroups(page).first().locator('.monaco-editor [role="textbox"]')
  await above.focus()
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await closeDocumentButton(page, below).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await expect(above).toBeFocused()
  // A focused tab is the chosen one: Home, End and the arrows (Dockview's roving focus) show the tab they reach.
  await documentTab(page, secondTab).focus()
  await page.keyboard.press('Home')
  await expect(documentTab(page, firstTab)).toBeFocused()
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  await page.keyboard.press('End')
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(() => activeDocumentName(page)).toBe(firstTab)
  // Delete on a focused tab is File › Close's catalogue key: the tab closes, and focus moves to the tab shown next.
  await textbox().focus()
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(3)
  const fifth = await activeDocumentName(page)
  await documentTab(page, fifth).focus()
  await page.keyboard.press('Delete')
  await expect(documentTab(page, fifth)).toHaveCount(0)
  await expect(documentTab(page, secondTab)).toBeFocused()
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  // A closing menu gives focus back to the tab it was opened on without showing it: Delete there closes that tab, not
  // the shown one.
  await textbox().focus()
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(3)
  const sixth = await activeDocumentName(page)
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(4)
  const seventh = await activeDocumentName(page)
  await documentTab(page, sixth).focus()
  await documentTab(page, sixth).click({ button: 'right' })
  await expect(menu('Query tab')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(documentTab(page, sixth)).toBeFocused()
  expect(await activeDocumentName(page)).toBe(seventh)
  await page.keyboard.press('Delete')
  await expect(documentTab(page, sixth)).toHaveCount(0)
  await expect(documentTab(page, seventh)).toHaveCount(1)
  expect(await activeDocumentName(page)).toBe(seventh)
  // From the query, a right-click on a tab that is not shown is no move to it: once the menu closes, keys reach the query.
  await textbox().focus()
  await documentTab(page, secondTab).click({ button: 'right' })
  await expect(menu('Query tab')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  expect(await activeDocumentName(page)).toBe(seventh)
  // In the empty query it does nothing; on the tab it is Close.
  await page.keyboard.press('Backspace')
  await expect(documentTab(page, secondTab)).toHaveCount(1)
  // Nor is a shortcut pressed over the open menu whose command is not a tab's.
  for (let time = 0; time < 2; time++) {
    await documentTab(page, secondTab).click({ button: 'right' })
    await expect(menu('Query tab')).toBeVisible()
    await page.keyboard.press('Control+R')
    await expect(textbox()).toBeFocused()
  }
  // A title bar menu gives focus back to such a tab too, but its Close Query closes the query on screen, as it says.
  await page.keyboard.press('Control+N')
  await expect.poll(async () => (await order()).length).toBe(4)
  const eighth = await activeDocumentName(page)
  await documentTab(page, seventh).focus()
  await documentTab(page, seventh).click({ button: 'right' })
  await expect(menu('Query tab')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(documentTab(page, seventh)).toBeFocused()
  await menubar(page).getByRole('menuitem', { name: 'File', exact: true }).click()
  await menu('File').getByRole('menuitem', { name: 'Close Query', exact: true }).click()
  await expect(documentTab(page, eighth)).toHaveCount(0)
  await expect(documentTab(page, seventh)).toHaveCount(1)
  await closeDocumentButton(page, seventh).click()
  await expect.poll(async () => (await order()).length).toBe(2)
  // At the 16-group cap, Split Right and Split Down disable and dragging a tab onto a split compass cell docks back
  // into the active group with a warning. Leave new queries collapsed so a 4x4 grid fits comfortably on 1024x768 CI runners.
  const tabMenu = async (tab, item) => {
    await documentTab(page, tab).focus()
    await page.keyboard.press('Shift+F10')
    await menu('Query tab').getByRole('menuitem', { name: item, exact: true }).click()
  }
  const openInGroup = async anchor => {
    const before = (await order()).length
    await newQueryInGroupButton(editorGroups(page).filter({ has: documentTab(page, anchor) })).click()
    await expect.poll(async () => (await order()).length).toBe(before + 1)
    return activeDocumentName(page)
  }
  await textbox().focus()
  await expect(outputPane(page)).toHaveCount(0)
  const col2 = await openInGroup(firstTab)
  await tabMenu(col2, 'Split Right')
  const col1 = await openInGroup(firstTab)
  await tabMenu(col1, 'Split Right')
  const col3 = await openInGroup(col2)
  await tabMenu(col3, 'Split Right')
  const extra = [col1, col2, col3]
  for (const anchor of [firstTab, col1, col2, col3]) {
    const row2 = await openInGroup(anchor)
    await tabMenu(row2, 'Split Down')
    const row1 = await openInGroup(anchor)
    await tabMenu(row1, 'Split Down')
    const row3 = await openInGroup(row2)
    await tabMenu(row3, 'Split Down')
    extra.push(row1, row2, row3)
  }
  await expect(editorGroups(page)).toHaveCount(16)
  await documentTab(page, secondTab).focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu('Query tab').getByRole('menuitem', { name: 'Split Right', exact: true })).toBeDisabled()
  await expect(menu('Query tab').getByRole('menuitem', { name: 'Split Down', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  const targetArea = await editorGroupForDocument(page, col2).boundingBox()
  const dragTab = await documentTab(page, secondTab).boundingBox()
  await page.mouse.move(dragTab.x + 20, dragTab.y + dragTab.height / 2)
  await page.mouse.down()
  await page.mouse.move(targetArea.x + targetArea.width / 2, targetArea.y + targetArea.height / 2, { steps: 8 })
  await expect(page.locator(part.dockingGuides).filter({ visible: true })).toHaveCount(1)
  const capGuide = await page.locator('[data-guide-position="right"][data-guide-scope="panel"]').boundingBox()
  await page.mouse.move(capGuide.x + capGuide.width / 2, capGuide.y + capGuide.height / 2, { steps: 3 })
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await releaseTab()
  await expect(warningBanner(page)).toHaveText('The query editor shows at most 16 editor groups per window.')
  await warningBanner(page).getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  await expect(warningBanner(page)).toHaveCount(0)
  await expect(editorGroups(page)).toHaveCount(16)
  expect(failures).toEqual([])
  for (const tab of extra) {
    // The last one by a middle-click, whose release Linux also takes for a paste (blockPrimaryPaste).
    if (tab === extra.at(-1)) await documentTab(page, tab).click({ button: 'middle' })
    else {
      await documentTab(page, tab).focus()
      await page.keyboard.press('Delete')
    }
    await expect(documentTab(page, tab)).toHaveCount(0)
  }
  await expect(editorGroups(page)).toHaveCount(1)
  await textbox().focus()
  await page.keyboard.press('Control+R')
  await expect(outputPane(page)).toBeVisible()
  await selectOpenDocument(page, secondTab)
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  // A document's own regions keep their names as their titles change; only the groups are named "Editor group: …".
  const renamed = await page.locator(part.editorArea).evaluate(async root => {
    const region = document.createElement('div')
    region.setAttribute('role', 'region')
    region.setAttribute('aria-label', 'Before sections')
    root.append(region)
    region.setAttribute('aria-label', 'After sections')
    await new Promise(resolve => setTimeout(resolve, 0))
    const label = region.getAttribute('aria-label')
    region.remove()
    return label
  })
  expect(renamed).toBe('After sections')
  console.log('Editor checks: Split Editor Right, focus between groups, Move Editor into Previous Group, compass drops and moves between split tab strips clear both guides and highlights, Join All Editor Groups, a close showing its own group\'s next tab, tab keys, Delete on a focused tab (the shown one or not), a middle-click closing a tab, while File › Close Query closes the shown one, and the 16-group split cap.')

  // A plan panel moves with its Graph / XML choice and edits, while its group borrows the same Monaco editor as a query.
  const planName = 'multiple.sqlplan'
  const planPath = join(profile, planName)
  await writeFile(planPath, await readFile(resolve('tests/fixtures/plans', planName)))
  await application.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, planPath)
  await page.keyboard.press('Control+O')
  await expect.poll(() => activeDocumentName(page)).toBe(planName)
  await expect(planCanvas(page).locator('canvas')).toBeVisible()
  // A document without environment/session chips centres the kind icon with its single title row.
  const planTab = documentTab(page, planName)
  const planTabAligned = () => planTab.evaluate((tab, part) => {
    const icon = tab.querySelector(part.tabIcon).getBoundingClientRect(), title = tab.querySelector(part.tabTitle).getBoundingClientRect()
    return icon.width > 0 && Math.abs(icon.top + icon.height / 2 - title.top - title.height / 2) < 0.5
  }, part)
  await expect(planTab.locator(part.tabMetadata)).toHaveCount(0)
  await expect.poll(planTabAligned).toBe(true)
  await documentTabs(page).screenshot({ path: resolve('artifacts', 'query-tabs-plan.png') })
  await documentTab(page, planName).focus()
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  const planGroup = () => editorGroups(page).filter({ has: page.getByRole('tab', { name: planName, exact: true }) })
  const otherGroup = () => editorGroups(page).filter({ hasNot: page.getByRole('tab', { name: planName, exact: true }) })
  const graph = () => planGroup().getByRole('radio', { name: 'Graph', exact: true })
  const xml = () => planGroup().getByRole('radio', { name: 'XML source', exact: true })
  const planText = () => planGroup().locator('.monaco-editor .view-lines')
  const returnToGraph = async () => {
    await planCanvas(planGroup()).focus()
    await page.keyboard.press('F6')
    await expect(outputPane(planGroup())).toHaveCount(0)
    await expect(planCanvas(planGroup())).toBeFocused()
  }
  await expect(planCanvas(planGroup()).locator('canvas')).toBeVisible()
  await expect(planCanvas(planGroup())).toBeFocused()
  await returnToGraph()
  await otherGroup().locator('.monaco-editor [role="textbox"]').focus()
  await page.keyboard.press('Control+P')
  await quickInput(page).getByRole('combobox').fill(planName)
  await expect(quickInputActive(page)).toContainText(planName)
  await page.keyboard.press('Enter')
  await expect(quickInput(page)).toHaveCount(0)
  await expect.poll(() => activeDocumentName(page)).toBe(planName)
  await expect(planCanvas(planGroup())).toBeFocused()
  await otherGroup().locator('.monaco-editor [role="textbox"]').focus()
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  // Focus that leaves the query for the plan and comes back within one task, before Monaco reports the blur, still makes
  // the query active: CI's focus() landed in that window and left the plan active under the caret.
  const otherText = await otherGroup().locator('.monaco-editor [role="textbox"]').elementHandle()
  await planCanvas(planGroup()).evaluate((canvas, text) => { canvas.focus(); text.focus() }, otherText)
  await otherText.dispose()
  await expect.poll(() => activeDocumentName(page)).toBe(secondTab)
  await xml().click()
  await expect.poll(() => activeDocumentName(page)).toBe(planName)
  await expect(xml()).toHaveAttribute('aria-checked', 'true')
  await expect(planText()).toContainText('ShowPlanXML')
  await planGroup().locator('.monaco-editor [role="textbox"]').focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('End')
  await page.keyboard.insertText('\n<!-- group edit -->')
  await expect(planText()).toContainText('group edit')
  await expect.poll(planTabAligned).toBe(true)
  await graph().click()
  await expect(planCanvas(planGroup()).locator('canvas')).toBeVisible()
  await expect(planText()).toBeHidden()
  await returnToGraph()
  await xml().click()
  await expect(planText()).toContainText('group edit')
  await page.keyboard.press('Control+Alt+ArrowLeft')
  await expect(editorGroups(page)).toHaveCount(1)
  await expect(xml()).toHaveAttribute('aria-checked', 'true')
  await expect(planText()).toContainText('group edit')
  await planGroup().locator('.monaco-editor [role="textbox"]').focus()
  await page.keyboard.press('Control+S')
  await expect.poll(() => readFile(planPath, 'utf8')).toContain('group edit')
  await expect(unsavedMark(documentTab(page, planName))).toHaveCount(0)
  await page.keyboard.press('F6')
  await expect(outputPane(planGroup())).toHaveCount(0)
  await expect(planGroup().locator('.monaco-editor [role="textbox"]')).toBeFocused()
  await closeDocumentButton(page, planName).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await selectOpenDocument(page, secondTab)
  console.log('Editor checks: an execution plan switches between Graph and editable XML when split and moved between groups, and Quick Open focuses its visible view without query shortcuts.')

  // A reopened outline restores the DOM scroll position as well as the virtual rows.
  const outlineName = 'outline.sqlplan', outlinePath = join(profile, outlineName)
  const outlineXml = await readFile(resolve('tests/fixtures/plans', planName), 'utf8')
  await writeFile(outlinePath, outlineXml.replace('<BatchSequence>', '<!-- large-outline -->\n<BatchSequence>'))
  await application.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, outlinePath)
  await page.keyboard.press('Control+O')
  await expect.poll(() => activeDocumentName(page)).toBe(outlineName)
  const outlineTree = () => planViewer(page).getByRole('tree', { name: 'Plan operators', exact: true })
  await expect(planViewer(page).getByRole('complementary', { name: 'Plan outline', exact: true }).getByRole('status')).toHaveText('101 operators')
  await outlineTree().evaluate(element => { element.scrollTop = element.scrollHeight / 2 })
  const outlineScroll = await outlineTree().evaluate(element => element.scrollTop)
  expect(outlineScroll).toBeGreaterThan(0)
  await expect.poll(() => outlineTree().getByRole('treeitem').first().getAttribute('aria-posinset')).not.toBe('1')
  await planViewer(page).getByRole('button', { name: 'Outline', exact: true }).click()
  await expect(outlineTree()).toHaveCount(0)
  await planViewer(page).getByRole('button', { name: 'Outline', exact: true }).click()
  await expect.poll(() => outlineTree().evaluate(element => element.scrollTop)).toBe(outlineScroll)
  await expect.poll(() => outlineTree().evaluate(element => {
    const viewport = element.getBoundingClientRect()
    return [...element.querySelectorAll('[role="treeitem"]')].some(row => { const box = row.getBoundingClientRect(); return box.top < viewport.bottom && box.bottom > viewport.top })
  })).toBe(true)
  await closeDocumentButton(page, outlineName).click()
  console.log('Editor checks: toggling a scrolled plan outline restores its position with operators visible.')

  await page.keyboard.press('Alt+e')
  await page.keyboard.press('k')
  await expect(menu('Bookmarks').getByRole('menuitem', { name: 'Next Bookmark', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(menu('Bookmarks').getByRole('menuitem', { name: 'Toggle Bookmark', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
  await closeMenus()
  console.log('Editor checks: bookmarks toggle, show in the margin, go next with wrap and across queries, and clear.')

  // 6. Insert Snippet (Ctrl+K Ctrl+X) lists the snippets by category; Create Table inserts with its placeholders as tab stops.
  await setText('')
  await chord('X')
  const picker = quickInput(page)
  await expect(picker).toBeVisible()
  await expect(picker.locator(part.quickInputTitle)).toHaveText('Insert Snippet')
  await expect(picker.locator(part.quickInputGroup)).toHaveCount(0)
  await expect(quickInputRows(page).filter({ hasText: 'Table · ' }).first()).toBeAttached()
  await page.keyboard.type('create table')
  await expect(quickInputActive(page).locator(part.quickInputLabel)).toHaveText('Create Table')
  await page.keyboard.press('Enter')
  await expect(picker).toHaveCount(0)
  await expect.poll(editorText).toContain('CREATE TABLE dbo.TableName')
  await page.keyboard.insertText('sales')
  await page.keyboard.press('Tab')
  await page.keyboard.insertText('Orders')
  await expect.poll(editorText).toContain('CREATE TABLE sales.Orders')
  await page.keyboard.press('Escape')
  console.log('Editor checks: Ctrl+K Ctrl+X inserts Create Table, whose placeholders take typing and Tab.')

  // 7. Surround With (Ctrl+K Ctrl+S) › Begin puts BEGIN and END around the selection, indented with a tab.
  await setText('SELECT 1')
  await page.keyboard.press('Control+A')
  await chord('S')
  await expect(picker).toBeVisible()
  await page.keyboard.type('begin')
  await page.keyboard.press('Enter')
  await expect.poll(editorText).toBe('BEGIN\n    SELECT 1\nEND')
  console.log('Editor checks: Ctrl+K Ctrl+S › Begin surrounds the selection with BEGIN … END.')

  // 8. Edit › Advanced › View White Space shows whitespace glyphs and is checked; Word Wrap is there too.
  // A line far wider than the editor: wrapped, it takes several view lines.
  const longLine = 'a b\tc' + ' wrap'.repeat(400)
  await setText(longLine)
  await expect.poll(viewLines).toBe(1)
  await advanced('h')
  // Monaco draws the glyphs in its overlay layer: an SVG path per line, or .mwh characters.
  await expect(page.locator('.monaco-editor .view-overlays svg path, .monaco-editor .view-overlays .mwh').first()).toBeAttached()
  await expect(await advancedItem('View White Space')).toHaveAttribute('aria-checked', 'true')
  await closeMenus()
  await textbox().focus()
  await advanced('w')
  await expect.poll(async () => JSON.parse(await readFile(workbenchProfile(profile, 'settings.json'), 'utf8')).values).toMatchObject({ 'textEditor.sql.viewWhiteSpace': true, 'textEditor.sql.wordWrap': true })
  // An open menu shows the state it opened with, so it opens once the editor wraps. The file alone is too early: main
  // writes it before the page hears of the change, and Chromium runs the menu's key presses before that message.
  await expect.poll(viewLines).toBeGreaterThan(1)
  await expect(await advancedItem('Word Wrap')).toHaveAttribute('aria-checked', 'true')
  await closeMenus()
  console.log('Editor checks: View White Space and Word Wrap are Edit › Advanced toggles, saved to settings.json.')

  // 9. Both stay on after a relaunch with the same profile.
  expect(failures).toEqual([])
  await close()
  await launch()
  // The page may start before main's settings arrive (SettingsService waits 1.5 s at most), so the menu opens once the
  // editor shows them.
  await setText(longLine)
  await expect.poll(viewLines).toBeGreaterThan(1)
  await expect(page.locator('.monaco-editor .view-overlays svg path, .monaco-editor .view-overlays .mwh').first()).toBeAttached()
  await expect(await advancedItem('View White Space')).toHaveAttribute('aria-checked', 'true')
  await expect(menu('Advanced').getByRole('menuitemcheckbox', { name: 'Word Wrap', exact: true })).toHaveAttribute('aria-checked', 'true')
  await closeMenus()
  // Back to SSMS's defaults for the rest.
  await advanced('h')
  await advanced('w')
  console.log('Editor checks: View White Space and Word Wrap are still on after a relaunch.')

  // 10. Quick Find and Quick Replace seed as SSMS's: the word the caret is inside or at the start of, selected so typing
  // replaces it; with the caret just after a word (where Monaco would take that word), the find box keeps its text. With
  // two lines selected Quick Find searches in the selection; F3 and Shift+F3 move between matches. F3 with no search text
  // yet (the app has just relaunched) seeds by the same rule and finds the word, leaving focus in the editor.
  const findInput = page.locator('.find-widget .find-part textarea'), replaceInput = page.locator('.find-widget .replace-part textarea')
  const count = page.locator('.find-widget .matchesCount')
  await setText('Orders, Orders')
  await page.keyboard.press('F3')
  await expect(page.locator('.find-widget.visible')).toBeVisible()
  await expect(findInput).toHaveValue('')
  await page.keyboard.press('Home')
  await page.keyboard.press('F3')
  await expect(findInput).toHaveValue('Orders')
  await expect(count).toHaveText(/of 2$/)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.find-widget.visible')).toHaveCount(0)
  await setText('select * from Orders')
  /**
   * Ctrl+F or Ctrl+H with the caret where `moves` take it from Home: the find box's text, focused and selected after
   * Ctrl+F, then Escape to the editor. Monaco's Quick Replace focuses the find or the replace box depending on whether it
   * still counts the find box as focused from before Escape, so after Ctrl+H either may have focus.
   */
  async function seeded(key, moves, expected) {
    await page.keyboard.press('Home')
    for (const move of moves) await page.keyboard.press(move)
    await page.keyboard.press(key)
    await expect(key === 'Control+F' ? findInput : page.locator('.find-widget textarea:focus')).toBeFocused()
    await expect(findInput).toHaveValue(expected)
    if (key === 'Control+F') expect(await findInput.evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([0, expected.length])
    await expect(replaceInput).toBeVisible({ visible: key === 'Control+H' })
    await page.keyboard.press('Escape')
    await expect(textbox()).toBeFocused()
  }
  const right = count => Array(count).fill('ArrowRight')
  await seeded('Control+F', ['End', 'ArrowLeft', 'ArrowLeft'], 'Orders')
  await seeded('Control+F', [], 'select')
  // After "Orders" at the end of the line, and after "from" before a space: the previous search stays.
  await seeded('Control+F', ['End'], 'select')
  await seeded('Control+H', right(13), 'select')
  // Monaco's own Ctrl+H seeds no word, so "from" shows that the key runs Varia's Quick Replace.
  await seeded('Control+H', right(9), 'from')
  await setText('a b a\na b a\na')
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Control+F')
  await expect(page.locator('.find-widget [role="checkbox"][aria-label^="Find in Selection"]')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.type('a')
  await expect(count).toHaveText(/of 4$/)
  const first = await count.textContent()
  await page.keyboard.press('F3')
  await expect(count).not.toHaveText(first)
  await page.keyboard.press('Shift+F3')
  await expect(count).toHaveText(first)
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  console.log('Editor checks: Ctrl+F and Ctrl+H seed the word the caret is in or at the start of, and keep the previous search after a word; F3 with no search text seeds by the same rule; Ctrl+F on a multi-line selection finds in it (4 of the 5 a\'s), and F3 and Shift+F3 move between matches.')

  // 11. Ctrl+K with nothing after it for 6 s: Monaco has left chord mode, and the next key types.
  await setText('')
  await page.keyboard.press('Control+K')
  await page.waitForTimeout(6000)
  await page.keyboard.type('a')
  await expect.poll(editorText).toBe('a')
  console.log('Editor checks: a key 6 s after Ctrl+K types, so the chord timeout eats nothing.')

  // A tab's X never takes the keyboard: closing another tab leaves it in the text, closing the shown one moves it to the next text.
  const typedIn = await activeDocumentName(page)
  await setText('42')
  await page.keyboard.press('Control+N')
  await expect.poll(() => activeDocumentName(page)).not.toBe(typedIn)
  const other = await activeDocumentName(page)
  await selectOpenDocument(page, typedIn)
  await textbox().focus()
  await page.keyboard.press('Control+End')
  await closeDocumentButton(page, other).click()
  await expect(documentTab(page, other)).toHaveCount(0)
  await page.keyboard.type('43')
  await expect.poll(editorText).toBe('4243')
  await page.keyboard.press('Control+N')
  await expect.poll(() => activeDocumentName(page)).not.toBe(typedIn)
  await expect(textbox()).toBeFocused()
  await closeDocumentButton(page, await activeDocumentName(page)).click()
  await expect.poll(() => activeDocumentName(page)).toBe(typedIn)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('44')
  await expect.poll(editorText).toBe('424344')
  console.log('Editor checks: a tab\'s X leaves the keyboard in the query, and typing goes on in the next query when the shown one closes.')

  // New Query opens a closed Query Editor panel, with the keyboard in the new query.
  await paneMenuButton(page, 'editor').click()
  await menu('Panel tab').getByRole('menuitem', { name: 'Close Query Editor Panel', exact: true }).click()
  await expect(textbox()).toBeHidden()
  await page.keyboard.press('Control+N')
  await expect(textbox()).toBeFocused()
  expect(await activeDocumentName(page)).not.toBe(typedIn)
  await closeDocumentButton(page, await activeDocumentName(page)).click()
  await expect.poll(() => activeDocumentName(page)).toBe(typedIn)

  // A real Production query with a five-digit SID keeps its entire badge and actions in a 114 px split tab.
  const dockedQueries = await documentTabs(page).getByRole('tab').count()
  await page.keyboard.press('Control+N')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(dockedQueries + 1)
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill('narrow-tab-server')
  // A login as long as a domain account's, which the status bar's checks below need.
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
  await connectDialog.getByLabel('Login', { exact: true }).fill('CONTOSO\\reporting.analyst')
  await connectDialog.getByLabel('Password', { exact: true }).fill('fixture-only')
  await connectDialog.getByLabel('Environment', { exact: true }).selectOption('Production')
  await submitConnect(connectWin, connectDialog)
  const narrowName = await activeDocumentName(page), narrowTab = documentTab(page, narrowName)
  await expect(environmentPill(narrowTab, 'tab')).toHaveText('PROD')
  await setText('SELECT 1')
  await page.keyboard.press('F5')
  await expect(narrowTab.locator(part.tabSid)).toHaveText(/^SID \d{5}$/)
  await expect(queryBarButton(page, /Execute/)).toBeEnabled()
  // The Production tag and SID share a line clear of the active tab's inset underline in either theme.
  for (const mode of ['light', 'dark']) {
    await application.evaluate(({ Menu }, mode) => Menu.getApplicationMenu().getMenuItemById('theme.mode.' + mode).click(), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    const active = narrowTab.locator(part.activeDocumentTab)
    await expect(active).toHaveCSS('--tab-bar-h', '2px')
    await expect(active).toHaveCSS('box-shadow', /0px -2px 0px 0px inset/)
    const tag = await environmentPill(narrowTab, 'tab').boundingBox(), sid = await narrowTab.locator(part.tabSid).boundingBox()
    const bounds = await active.boundingBox()
    expect(tag.height).toBe(16)
    expect(sid.y).toBe(tag.y)
    expect(sid.height).toBe(tag.height)
    expect(bounds.y + bounds.height - 2 - (tag.y + tag.height)).toBeGreaterThanOrEqual(2)
  }
  // Execute Current Statement (Ctrl+Shift+Enter) on a two-statement buffer executes only the statement at the caret (1 result set instead of 2).
  await setText("SELECT 'STMT_AT_CARET_FIRST';\nSELECT 'STMT_AT_CARET_SECOND';")
  await page.keyboard.press('F5')
  await expect(resultTabs(page).getByRole('tab')).toHaveCount(2)
  await textbox().focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Control+Shift+Enter')
  await expect(resultTabs(page).getByRole('tab')).toHaveCount(1)
  await expect(resultGrid(page, 'Result 1')).toContainText('STMT_AT_CARET_SECOND')
  await expect(resultGrid(page, 'Result 1')).not.toContainText('STMT_AT_CARET_FIRST')
  console.log('Editor checks: Ctrl+Shift+Enter executes only the statement at the caret (1 result set from a two-statement buffer).')
  // Selecting text, running it, turning a plan on and opening a transaction move nothing in the query bar, and at the smallest window a Production query's lists stay
  // in their box. Dragging the Explorer's divider and pressing the blank status bar leave focus in the query.
  const windowSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(application, page, 1024, 700)
  try {
    await setText('SELECT 1 AS wide_selection')
    await expect.poll(async () => (await queryBarLayout(page)).past).toBeLessThanOrEqual(0)
    const resting = await queryBarLayout(page)
    await page.keyboard.press('Control+A')
    await expect(queryBarButton(page, 'Run Selection')).toBeVisible()
    expect(await queryBarLayout(page)).toEqual(resting)
    await mkdir(join(control, 'hold'), { recursive: true })
    await writeFile(join(control, 'hold', 'query.execute'), '')
    await page.keyboard.press('F5')
    await expect(queryBarButton(page, 'Cancel')).toBeEnabled()
    expect(await queryBarLayout(page)).toEqual(resting)
  } finally { await rm(join(control, 'hold', 'query.execute'), { force: true }) }
  await expect(queryBarButton(page, 'Run Selection')).toBeEnabled()
  // In a bar with room for a plan's name and in one that says Plan whatever is on.
  for (const width of [1024, 1560]) {
    await resizeContent(application, page, width, 700)
    await expect.poll(async () => (await queryBarLayout(page)).past).toBeLessThanOrEqual(0)
    const planOff = await queryBarLayout(page)
    for (const [option, name] of [['Include Actual Plan', 'Actual Plan'], ['Include Live Plan', 'Actual + Live'], ['Include Actual Plan', 'Live Plan'], ['Include Live Plan', 'Plan']]) {
      await clickQueryPlanOption(page, option)
      await expect(queryPlanButton(page)).toHaveAccessibleName(name)
      expect(await queryBarLayout(page), `${name} at ${width}px`).toEqual(planOff)
    }
  }
  await resizeContent(application, page, 1024, 700)
  await writeFile(join(control, 'report-transactions'), '')
  try {
    // The chip appears in the scope label's room, which every bar wider than 700 px has.
    const beforeTransaction = await queryBarLayout(page)
    expect(beforeTransaction.width).toBeGreaterThan(700)
    for (const statement of ['BEGIN TRAN', 'ROLLBACK']) {
      await setText(statement)
      await page.keyboard.press('F5')
      await expect(queryTransactionChip(page)).toHaveCount(statement === 'BEGIN TRAN' ? 1 : 0)
      await expect(queryBarButton(page, 'Execute')).toBeEnabled()
      expect(await queryBarLayout(page), statement).toEqual(beforeTransaction)
    }
  } finally { await rm(join(control, 'report-transactions'), { force: true }) }
  // A previewed statement keeps its line number there.
  await page.keyboard.down('Control')
  await page.keyboard.down('Shift')
  try {
    await expect(queryScope(page)).toHaveText('Line 1', { useInnerText: true })
    expect(await queryScopeFit(page)).toBe('whole')
  } finally {
    await page.keyboard.up('Shift')
    await page.keyboard.up('Control')
  }
  const explorerSash = await dockPanelSash(page).boundingBox(), explorerSashY = explorerSash.y + explorerSash.height / 2
  await page.mouse.move(explorerSash.x + explorerSash.width / 2, explorerSashY)
  await page.mouse.down()
  await page.mouse.move(explorerSash.x + 40, explorerSashY, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => (await dockPanelSash(page).boundingBox()).x).toBeGreaterThan(explorerSash.x + 20)
  await expect(textbox()).toBeFocused()
  const blank = await blankStatusPoint(page)
  await page.mouse.click(blank.x, blank.y)
  await expect(textbox()).toBeFocused()
  // Such a press still closes the command palette, and commits a tab's new name.
  await page.keyboard.press('F1')
  await expect(quickInputBox(page)).toBeFocused()
  await page.mouse.click(blank.x, blank.y)
  await expect(quickInput(page)).toBeHidden()
  await expect(textbox()).toBeFocused()
  await narrowTab.focus()
  await page.keyboard.press('F2')
  await expect(tabNameBox(page)).toBeFocused()
  await page.mouse.click(blank.x, blank.y)
  await expect(tabNameBox(page)).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  // Zoomed in, the status bar keeps the server and the database of a Production query with a long login to read; beside an
  // open transaction's chip, the server until the very narrowest.
  const zoomTo = level => application.evaluate(({ BrowserWindow }, level) => BrowserWindow.getAllWindows()[0].webContents.setZoomLevel(level), level)
  const pageWidth = () => page.evaluate(() => innerWidth)
  const factsReadZoomed = async chip => {
    const fullWidth = await pageWidth()
    for (const level of [1.5, 2.5, 3, 3.5, 4, 5]) {
      await zoomTo(level)
      await expect.poll(async () => Math.abs(await pageWidth() - fullWidth / 1.2 ** level), { message: `zoom level ${level}` }).toBeLessThan(3)
      await expect.poll(() => statusFactsRead(page), { message: `status bar at zoom level ${level}` }).toEqual({ server: !chip || level < 5, database: true, chip })
    }
    await zoomTo(0)
    await expect.poll(pageWidth).toBe(fullWidth)
  }
  await factsReadZoomed(false)
  // The most a Production query's bar holds: an open transaction, then the actual plan with it.
  await writeFile(join(control, 'report-transactions'), '')
  try {
    await setText('BEGIN TRAN')
    await page.keyboard.press('F5')
    await expect(queryTransactionChip(page)).toBeVisible()
    await expect.poll(async () => (await queryBarLayout(page)).past, { message: 'lists beside an open transaction' }).toBeLessThanOrEqual(0)
    await factsReadZoomed(true)
    await clickQueryPlanOption(page, 'Include Actual Plan')
    await expect(queryPlanButton(page)).toHaveAccessibleName('Actual Plan')
    await expect.poll(async () => (await queryBarLayout(page)).past, { message: 'lists beside an open transaction and the actual plan' }).toBeLessThanOrEqual(0)
    await clickQueryPlanOption(page, 'Include Actual Plan')
    await expect(queryPlanButton(page)).toHaveAccessibleName('Plan')
    // Beside the chip the selected lines are whole or not there at all, whatever the font: never cut before the last line.
    await setText(Array(130).fill('SELECT 1').join('\n'))
    for (let line = 0; line < 30; line++) await page.keyboard.press('Shift+ArrowUp')
    await expect(queryScope(page)).toHaveText('Lines 100–130')
    for (const width of [1100, 1200, 1280, 1320]) {
      await resizeContent(application, page, width, 700)
      await expect.poll(() => queryScopeFit(page), { message: `selected lines beside an open transaction at ${width}px` }).not.toBe('cut')
    }
    await resizeContent(application, page, 1440, 700)
    await page.keyboard.press('End')
    await page.keyboard.press('Shift+Home')
    await expect(queryScope(page)).toHaveText('Line 100')
    await expect.poll(() => queryScopeFit(page)).toBe('whole')
    await resizeContent(application, page, 1024, 700)
    await setText('ROLLBACK')
    await page.keyboard.press('F5')
    await expect(queryTransactionChip(page)).toHaveCount(0)
  } finally { await rm(join(control, 'report-transactions'), { force: true }) }
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText("SELECT 'STMT_AT_CARET_FIRST';")
  await page.keyboard.press('F5')
  await expect(resultGrid(page, 'Result 1')).toContainText('STMT_AT_CARET_FIRST')
  // From a bar's control or with nothing focused, Select All takes the query; from the tree, nothing. It never highlights
  // the window's own labels, as Chromium's would.
  for (const focus of [() => queryBarButton(page, 'Parse').focus(), () => page.evaluate(() => document.activeElement.blur())]) {
    await textbox().focus()
    await page.keyboard.press('Control+Home')
    await expect(queryBarButton(page, 'Execute')).toBeVisible()
    await focus()
    await page.keyboard.press('Control+A')
    await expect(textbox()).toBeFocused()
    await expect(queryBarButton(page, 'Run Selection')).toBeVisible()
  }
  await page.keyboard.press('Control+Home')
  await explorerTree(page).focus()
  await page.keyboard.press('Control+A')
  await expect(queryBarButton(page, 'Execute')).toBeVisible()
  expect(await pageSelected(page)).toBe(false)
  await textbox().focus()
  await resizeContent(application, page, ...windowSize)
  console.log('Editor checks: selecting and running leave the query bar in place with its lists in their box at 1024 px, with a transaction open and the actual plan on too, the selected or previewed lines are never cut, typing and F5 go on after dragging the Explorer divider and pressing the status bar, which closes the command palette and a rename box, and Select All takes the query or nothing.')
  const narrowTabFit = () => narrowTab.evaluate((tab, part) => {
    const box = element => element.getBoundingClientRect(), outer = box(tab), select = box(tab.querySelector(part.tabSelect))
    const sidElement = tab.querySelector(part.tabSid), sid = box(sidElement)
    const text = document.createRange()
    text.selectNodeContents(sidElement)
    const glyphs = text.getBoundingClientRect()
    const inside = (inner, bounds) => inner.left >= bounds.left - 0.5 && inner.right <= bounds.right + 0.5 && inner.top >= bounds.top - 0.5 && inner.bottom <= bounds.bottom + 0.5
    const dot = box(tab.querySelector('[role="img"][aria-label="Unsaved changes"]')), close = box(tab.querySelector('button[aria-label^="Close "]'))
    return {
      badge: inside(sid, select), text: inside(glyphs, select), clearOfBar: sid.bottom <= select.bottom - 4,
      actions: [...tab.querySelectorAll('button')].filter(button => button.checkVisibility()).every(button => inside(box(button), outer)),
      dirtyCentered: Math.abs(dot.left + dot.width / 2 - close.left - close.width / 2) < 0.5 && Math.abs(dot.top + dot.height / 2 - close.top - close.height / 2) < 0.5
    }
  }, part)
  const narrowFit = { badge: true, text: true, clearOfBar: true, actions: true, dirtyCentered: true }
  const narrowSplitGroup = editorGroupForDocument(page, narrowName)
  const dragSash = async (sash, distance) => {
    const box = await sash.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + distance, y, { steps: 10 })
    await page.mouse.up()
  }
  const widthOf = async locator => (await locator.boundingBox()).width
  const widePane = await widthOf(page.locator(part.editorArea))
  // Measure wider glyphs while full width, before splitting and resizing: observing only the strip would leave that wider badge stale.
  const tabFamily = await page.evaluate(() => { const root = document.documentElement, family = root.style.fontFamily; root.style.fontFamily = 'Verdana, DejaVu Sans, sans-serif'; return family })
  try {
    await narrowTab.focus()
    await page.keyboard.press('F2')
    await expect(tabNameBox(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await narrowTab.focus()
    await page.keyboard.press('Control+\\')
    await expect(editorGroups(page)).toHaveCount(2)
    // Only a narrow editor panel lets a group be this narrow: a wide one keeps room for a whole name.
    await dragSash(dockPanelSash(page), widePane - 420)
    await expect.poll(() => widthOf(page.locator(part.editorArea))).toBeCloseTo(420, 0)
    // A lone tab in a narrow group has the count's place too, so its strip ends at the group's buttons.
    await expect.poll(() => widthOf(tabCountPlace(narrowSplitGroup))).toBe(0)
    await dragSash(editorGroupSash(page).first(), await widthOf(documentTabs(narrowSplitGroup)) - 114)
    await expect.poll(async () => (await narrowTab.boundingBox()).width).toBe(114)
    await expect(narrowTab).toHaveAttribute('aria-description', /Production environment/)
    await expect(narrowTab.locator(part.tabSid)).toHaveCSS('font-family', 'Verdana, "DejaVu Sans", sans-serif')
    await expect.poll(narrowTabFit, { message: '114 px after resizing with wider glyphs' }).toEqual(narrowFit)
    await narrowTab.focus()
    await page.keyboard.press('F2')
    await expect(tabNameBox(page)).toBeVisible()
    await expect.poll(narrowTabFit, { message: '114 px with wider glyphs while renaming' }).toEqual(narrowFit)
    await page.keyboard.press('Escape')
    await expect(tabNameBox(page)).toHaveCount(0)
    await expect.poll(narrowTabFit, { message: '114 px with wider glyphs' }).toEqual(narrowFit)
    await narrowSplitGroup.screenshot({ path: resolve('artifacts', 'query-tabs-narrow-wide-font.png') })
  } finally {
    await page.evaluate(family => { document.documentElement.style.fontFamily = family }, tabFamily)
  }
  await narrowTab.focus()
  await page.keyboard.press('F2')
  await expect(tabNameBox(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(narrowTabFit, { message: '114 px with the platform font' }).toEqual(narrowFit)
  await narrowSplitGroup.screenshot({ path: resolve('artifacts', 'query-tabs-narrow-split.png') })
  // Dragged as narrow as it goes, a group still shows the query's name: Pin gives up its place and the edge keeps a gap.
  await dragSash(editorGroupSash(page).first(), 400)
  await expect.poll(() => widthOf(narrowSplitGroup), { message: 'the least width of an editor group in a narrow panel' }).toBeLessThan(174)
  await expect(pinDocumentButton(page, narrowName)).toBeHidden()
  const narrowTitle = await narrowTab.evaluate((tab, part) => {
    const outer = tab.getBoundingClientRect(), name = tab.querySelector(part.tabName).getBoundingClientRect(), close = tab.querySelector('button[aria-label^="Close "]').getBoundingClientRect()
    return { gap: name.left - outer.left >= 5, room: name.width >= 48, clear: name.right <= close.left + 0.5 }
  }, part)
  expect(narrowTitle).toEqual({ gap: true, room: true, clear: true })
  // With room for it, the least width shows the name up to its number, which tells one new query from another.
  await dragSash(dockPanelSash(page), 420 - widePane)
  await expect.poll(() => widthOf(page.locator(part.editorArea))).toBeCloseTo(widePane, 0)
  await dragSash(editorGroupSash(page).first(), 1000)
  await expect.poll(async () => Math.round(await widthOf(narrowSplitGroup)), { message: 'the least width of an editor group' }).toBe(240)
  expect(await narrowTab.locator(part.tabName).evaluate(name => {
    const text = document.createTreeWalker(name, NodeFilter.SHOW_TEXT).nextNode(), stem = document.createRange()
    stem.setStart(text, 0)
    stem.setEnd(text, text.data.lastIndexOf('.'))
    // The rest is cut, if at all, with an ellipsis about as wide as two of the extension's letters.
    return name.scrollWidth <= name.clientWidth || stem.getBoundingClientRect().width + parseFloat(getComputedStyle(name).fontSize) <= name.clientWidth
  })).toBe(true)
  await page.keyboard.press('Control+Alt+ArrowLeft')
  await expect(editorGroups(page)).toHaveCount(1)
  await expect(environmentPill(narrowTab, 'tab')).toBeVisible()
  // In the least window four groups are narrower than that, and the dividers between them still move.
  const fullWindow = await page.evaluate(() => [innerWidth, innerHeight]), sideBySide = []
  await resizeContent(application, page, 1024, 700)
  for (let groups = 2; groups <= 4; groups++) {
    await page.keyboard.press('Control+N')
    await expect.poll(() => activeDocumentName(page)).not.toBe(sideBySide.at(-1) ?? narrowName)
    sideBySide.push(await activeDocumentName(page))
    await page.keyboard.press('Control+\\')
    await expect(editorGroups(page)).toHaveCount(groups)
  }
  const divider = editorGroupSash(page).nth(1), dividerAt = async () => (await divider.boundingBox()).x
  await dragSash(divider, -400)
  const leftmost = await dividerAt()
  await dragSash(divider, 400)
  await expect.poll(dividerAt, { message: 'a divider between four groups at 1024 px moves' }).toBeGreaterThan(leftmost + 100)
  for (const name of sideBySide.reverse()) await closeDocumentButton(page, name).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await resizeContent(application, page, ...fullWindow)
  await selectOpenDocument(page, narrowName)
  await textbox().focus()
  console.log('Editor checks: a plan tab without metadata aligns its icon with its title, and a group dragged to its least width still shows the name of its query, and a 114 px split Production tab preserves the full five-digit SID, action targets and centred unsaved dot with platform and wider fonts, including rename and chip restoration after joining.')

  // Case-insensitive selectionHighlight, Ctrl+D / Ctrl+K Ctrl+D / Ctrl+F2 multi-cursor replace, and line operations (Alt+Up/Down, Shift+Alt+Down, Ctrl+Shift+K, F1 Sort Lines).
  await setText('SELECT CustomerId\nFROM dbo.Orders\nWHERE customerid = 1\nORDER BY CUSTOMERID')
  await page.keyboard.press('Control+Home')
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight')
  for (let i = 0; i < 10; i++) await page.keyboard.press('Shift+ArrowRight')
  await expect.poll(() => page.locator('.monaco-editor .selectionHighlight').count()).toBeGreaterThanOrEqual(2)
  // Ctrl+D adds next case-insensitive match, then Ctrl+K Ctrl+D skips it to the third occurrence.
  await page.keyboard.press('Control+D')
  await page.keyboard.press('Control+K')
  await page.keyboard.press('Control+D')
  await page.keyboard.insertText('ClientId')
  await page.keyboard.press('Escape')
  await expect.poll(editorText).toBe('SELECT ClientId\nFROM dbo.Orders\nWHERE customerid = 1\nORDER BY ClientId')
  // Ctrl+F2 changes all remaining occurrences case-insensitively.
  await setText('SELECT CustomerId\nFROM dbo.Orders\nWHERE customerid = 1\nORDER BY CUSTOMERID')
  await page.keyboard.press('Control+Home')
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight')
  for (let i = 0; i < 10; i++) await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Control+F2')
  await page.keyboard.insertText('AccountId')
  await page.keyboard.press('Escape')
  await expect.poll(editorText).toBe('SELECT AccountId\nFROM dbo.Orders\nWHERE AccountId = 1\nORDER BY AccountId')
  await setText('third\nfirst\nsecond')
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Alt+ArrowDown')
  await expect.poll(editorText).toBe('first\nthird\nsecond')
  await page.keyboard.press('Alt+ArrowUp')
  await expect.poll(editorText).toBe('third\nfirst\nsecond')
  await page.keyboard.press(process.platform === 'linux' ? 'Control+Shift+Alt+ArrowDown' : 'Shift+Alt+ArrowDown')
  await expect.poll(editorText).toBe('third\nthird\nfirst\nsecond')
  await page.keyboard.press('Control+Shift+K')
  await expect.poll(editorText).toBe('third\nfirst\nsecond')
  await page.keyboard.press('Control+A')
  await page.keyboard.press('F1')
  const pal = quickInput(page)
  await expect(pal).toBeVisible()
  await page.keyboard.type('Sort Lines Ascending')
  await page.keyboard.press('Enter')
  await expect.poll(editorText).toBe('first\nsecond\nthird')
  console.log('Editor checks: case-insensitive selectionHighlight, Ctrl+F2 Change All Occurrences, Alt+Up/Down Move Line, Shift+Alt+Down Copy Line, Ctrl+Shift+K Delete Line, and F1 Sort Lines Ascending work.')

  // Split-pane Find & Replace close button: hovering past Monaco's hover delay must not wrap the compact tooltip over
  // .codicon-widget-close or intercept pointer hits, and clicking Close must close .find-widget in both active and inactive panes.
  await page.keyboard.press('Control+N')
  await expect(textbox().last()).toBeFocused()
  await page.keyboard.insertText('SELECT 2')
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  const splitLeftGroup = editorGroups(page).nth(0)
  const splitRightGroup = editorGroups(page).nth(1)
  // Open Find & Replace in the left pane, then focus and open Find & Replace in the right pane (leaving left inactive).
  await splitLeftGroup.locator('.monaco-editor .view-lines').click()
  await page.keyboard.press('Control+H')
  await expect(splitLeftGroup.locator('.find-widget.visible')).toBeVisible()
  await splitRightGroup.locator('.monaco-editor .view-lines').click()
  await page.keyboard.press('Control+H')
  await expect(splitRightGroup.locator('.find-widget.visible')).toBeVisible()
  // Wait for Monaco's Find & Replace slide-in transform to settle inside each editor before reading button coordinates.
  for (const group of [splitLeftGroup, splitRightGroup]) {
    await expect.poll(async () => group.locator('.find-widget.visible').evaluate(el => {
      const fw = el.getBoundingClientRect()
      const editor = el.closest('.monaco-editor').getBoundingClientRect()
      return fw.top >= editor.top
    })).toBe(true)
  }
  // The four buttons after the match count are one size on one line, as Monaco draws them.
  expect(await editorFindButtons(splitRightGroup)).toEqual({ sizes: ['22x22'], uneven: false })
  // Test closing the INACTIVE left pane first (with right pane active), then the right pane (now inactive after left click).
  for (const [label, group] of [['inactive left', splitLeftGroup], ['right', splitRightGroup]]) {
    const closeBtn = group.locator('.find-widget.visible .codicon-widget-close')
    await expect(closeBtn).toBeVisible()
    const box = await closeBtn.boundingBox()
    const cx = box.x + box.width / 2
    const cy = box.y + box.height / 2
    await page.mouse.move(cx, cy)
    const visibleHover = page.locator('.monaco-hover:visible')
    await expect(visibleHover).toBeVisible()
    // Verify the compact tooltip is single-line, mounted outside any overflow-clipping editor pane, and never intercepts clicks on Close.
    const hitCheck = await page.evaluate(({ x, y }) => {
      const top = document.elementFromPoint(x, y)
      const hover = [...document.querySelectorAll('.monaco-hover')].find(el => getComputedStyle(el).display !== 'none')
      const rect = hover ? hover.getBoundingClientRect() : null
      return {
        hitsClose: Boolean(top && top.closest('.codicon-widget-close')),
        topClass: top ? top.className : '',
        hoverText: hover ? (hover.textContent ?? '').trim() : '',
        hoverHeight: rect ? rect.height : 0,
        hoverWidth: rect ? rect.width : 0,
        unclippedHost: Boolean(hover && !hover.closest('.monaco-editor')),
        inViewport: Boolean(rect && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight)
      }
    }, { x: cx, y: cy })
    expect(hitCheck.hitsClose, `${label} pane elementFromPoint hit "${hitCheck.topClass}" instead of .codicon-widget-close`).toBe(true)
    expect(hitCheck.hoverText, `${label} pane compact tooltip text`).toContain('Close')
    expect(hitCheck.hoverHeight, `${label} pane compact tooltip wrapped unexpectedly tall (${hitCheck.hoverHeight}px)`).toBeLessThan(48)
    expect(hitCheck.unclippedHost, `${label} pane compact tooltip mounted inside clipping .monaco-editor`).toBe(true)
    expect(hitCheck.inViewport, `${label} pane compact tooltip clipped outside viewport`).toBe(true)
    await page.mouse.click(cx, cy)
    await expect(group.locator('.find-widget.visible')).toHaveCount(0)
  }
  // Pressing the other group's output divider makes its query the active one, with the keyboard: F5 runs that one.
  const leftText = editorTextbox(splitLeftGroup), rightText = editorTextbox(splitRightGroup)
  await rightText.focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText("SELECT 'STMT_AT_CARET_FIRST';")
  await page.keyboard.press('F5')
  await expect(resultGrid(splitRightGroup, 'Result 1')).toContainText('STMT_AT_CARET_FIRST')
  // The query left behind keeps its selection, which its own Execute still runs, and its bar says so.
  await rightText.focus()
  await page.keyboard.press('Control+A')
  await expect(queryBarButton(splitRightGroup, 'Run Selection')).toBeVisible()
  await leftText.focus()
  await expect(leftText).toBeFocused()
  await expect(queryBarButton(splitLeftGroup, 'Execute')).toBeVisible()
  await expect(queryBarButton(splitRightGroup, 'Run Selection')).toBeVisible()
  const otherSash = await outputSash(splitRightGroup).boundingBox()
  await page.mouse.click(otherSash.x + otherSash.width / 2, otherSash.y + otherSash.height / 2)
  await expect(rightText).toBeFocused()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText("SELECT 'STMT_AT_CARET_SECOND';")
  await page.keyboard.press('F5')
  await expect(resultGrid(splitRightGroup, 'Result 1')).toContainText('STMT_AT_CARET_SECOND')
  // In a split's bar too, which has no room for the scope label, a transaction moves no button and changes none, Execute least
  // of all, which the pointer is on. Its chip comes after them, and the lists stay in their box.
  await writeFile(join(control, 'report-transactions'), '')
  try {
    for (const width of [1440, 1320, 1024]) {
      await resizeContent(application, page, width, 700)
      const splitBar = await queryBarLayout(splitRightGroup)
      expect(splitBar.width).toBeLessThan(700)
      for (const statement of ['BEGIN TRAN', 'ROLLBACK']) {
        await rightText.focus()
        await page.keyboard.press('Control+A')
        await page.keyboard.insertText(statement)
        await queryBarButton(splitRightGroup, 'Execute').click()
        await expect(queryTransactionChip(splitRightGroup)).toHaveCount(statement === 'BEGIN TRAN' ? 1 : 0)
        await expect(queryBarButton(splitRightGroup, 'Execute')).toBeEnabled()
        const { past, ...layout } = await queryBarLayout(splitRightGroup)
        expect(past, `${statement} at ${width}px`).toBeLessThanOrEqual(0)
        expect({ ...layout, past: splitBar.past }, `${statement} at ${width}px`).toEqual(splitBar)
        if (statement === 'BEGIN TRAN') expect(await queryTransactionChipGap(splitRightGroup)).toBeGreaterThan(0)
      }
    }
    await resizeContent(application, page, ...windowSize)
  } finally { await rm(join(control, 'report-transactions'), { force: true }) }
  await page.keyboard.press('Control+Alt+ArrowLeft')
  await expect(editorGroups(page)).toHaveCount(1)
  console.log('Editor checks: in a split at three widths an open transaction moves and resizes no button of its query bar.')
  console.log('Editor checks: pressing another group\'s output divider moves the keyboard to its query, which F5 then runs.')
  console.log('Editor checks: split-pane Find & Replace Close button stays clickable through compact hover tooltip in both active and inactive panes.')

  // UI-006: opening a file from a focused tab, Object Explorer, or the Standard toolbar puts the keyboard in the opened
  // file (so Backspace and typing reach it, not the prior tab or tree), and cancelling from the toolbar puts it in the query.
  const openFocusA = 'open-focus-a.sql', openFocusB = 'open-focus-b.sql'
  const openFocusAPath = join(profile, openFocusA), openFocusBPath = join(profile, openFocusB)
  await writeFile(openFocusAPath, 'SELECT 1')
  await writeFile(openFocusBPath, 'SELECT 2')
  const tabBeforeOpen = await activeDocumentName(page)
  await documentTab(page, tabBeforeOpen).focus()
  await expect(documentTab(page, tabBeforeOpen)).toBeFocused()
  await application.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, openFocusAPath)
  await page.keyboard.press('Control+O')
  await expect.poll(() => activeDocumentName(page)).toBe(openFocusA)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Backspace')
  await page.keyboard.type('X')
  await expect(documentTab(page, tabBeforeOpen)).toHaveCount(1)
  await expect.poll(editorText).toBe('XSELECT 1')
  // From Object Explorer: Ctrl+O focuses the opened file so typing reaches it rather than jumping the tree.
  await explorerTree(page).focus()
  await expect(explorerTree(page)).toBeFocused()
  await application.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, openFocusBPath)
  await page.keyboard.press('Control+O')
  await expect.poll(() => activeDocumentName(page)).toBe(openFocusB)
  await expect(textbox()).toBeFocused()
  await page.keyboard.type('S')
  await expect.poll(editorText).toBe('SSELECT 2')
  // From the toolbar's Open button: activating an already-open file focuses it, and Cancel puts focus in the query, by mouse or keyboard and wherever it was.
  await application.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, openFocusAPath)
  await toolbarButton(page, 'Open').click()
  await expect.poll(() => activeDocumentName(page)).toBe(openFocusA)
  await expect(textbox()).toBeFocused()
  await page.keyboard.type('Y')
  await expect.poll(editorText).toBe('XYSELECT 1')
  await application.evaluate(({ dialog }) => {
    globalThis.__ui006CancelCalls = 0
    dialog.showOpenDialog = async () => { globalThis.__ui006CancelCalls++; return { canceled: true, filePaths: [] } }
  })
  await toolbarButton(page, 'Open').click()
  await expect.poll(() => application.evaluate(() => globalThis.__ui006CancelCalls)).toBe(1)
  await expect(toolbarButton(page, 'Open')).toBeEnabled()
  await expect(textbox()).toBeFocused()
  await page.keyboard.type('Z')
  await expect.poll(editorText).toBe('XYZSELECT 1')
  for (const [index, [from, key]] of [[documentTab(page, openFocusA), 'J'], [explorerTree(page), 'K']].entries()) {
    await from.focus()
    await expect(from).toBeFocused()
    await toolbarButton(page, 'Open').click()
    await expect.poll(() => application.evaluate(() => globalThis.__ui006CancelCalls)).toBe(index + 2)
    await expect(textbox()).toBeFocused()
    await page.keyboard.type(key)
    await expect.poll(editorText).toBe(`XYZ${'JK'.slice(0, index + 1)}SELECT 1`)
  }
  await toolbarButton(page, 'Open').focus()
  await expect(toolbarButton(page, 'Open')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => application.evaluate(() => globalThis.__ui006CancelCalls)).toBe(4)
  await expect(toolbarButton(page, 'Open')).toBeEnabled()
  await expect(textbox()).toBeFocused()
  await page.keyboard.type('Q')
  await expect.poll(editorText).toBe('XYZJKQSELECT 1')
  console.log('Editor checks: opening a file from a focused tab, Object Explorer, or the toolbar puts focus in the opened query, and toolbar Open Cancel returns focus to the query.')

  // Both switching queries and clicking the selected tab put editing keys in the query.
  const clicked = documentTab(page, openFocusB)
  const clickedBox = await clicked.boundingBox()
  await clicked.click({ position: { x: 20, y: clickedBox.height - 1 } })
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Control+A')
  await page.keyboard.type('SELECT 156')
  await expect.poll(editorText).toBe('SELECT 156')
  await page.keyboard.press('Backspace')
  await expect.poll(editorText).toBe('SELECT 15')
  await page.keyboard.press('ArrowLeft')
  // A pointer drag can finish over the same tab and still dispatch a click.
  const origin = await middleOf(clicked)
  await page.mouse.move(origin.x, origin.y)
  await page.mouse.down()
  await page.mouse.move(origin.x + 12, origin.y, { steps: 5 })
  await page.mouse.move(origin.x, origin.y, { steps: 5 })
  await page.mouse.up()
  await expect(clicked).toBeFocused()
  await clicked.click()
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('Delete')
  await expect.poll(editorText).toBe('SELECT 1')
  await expect(clicked).toHaveAttribute('aria-selected', 'true')
  await expect(documentTab(page, openFocusA)).toHaveCount(1)
  // A press on Pin released over the label cancels without taking the keyboard.
  await explorerTree(page).focus()
  const pinPoint = await middleOf(pinDocumentButton(page, openFocusB))
  await page.mouse.move(pinPoint.x, pinPoint.y)
  await page.mouse.down()
  await page.mouse.move(origin.x, origin.y)
  await page.mouse.up()
  await expect(explorerTree(page)).toBeFocused()
  await expect(pinDocumentButton(page, openFocusB)).toBeVisible()

  expect(failures).toEqual([])
  await close()
  console.log('Editor suite passed.')
} catch (error) {
  console.error(error)
  if (page) await page.screenshot({ path: resolve('artifacts', 'editor-failure.png') }).catch(() => {})
  process.exitCode = 1
  await close().catch(() => application?.process()?.kill())
} finally {
  clearTimeout(watchdog)
}
