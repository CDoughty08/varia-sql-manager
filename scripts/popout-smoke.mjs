// Popout windows (docs/popout-windows.md): a panel moves into an OS window of its own by its menu and by dragging its tab
// past the window's edge, works there (the grid's keys and copy, its context menu, the palette, the theme), docks back by
// its menu, its window's button, a drop on the main window and closing its window, and comes back after a restart.
import { electron, expect, within } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { shapes } from '../tests/fixtures/backend/shapes.mjs'
import {
  activeDocument, backendReady, banner, clickToClose, closeDocumentButton, connectDialogWindow, dialogClosed, dialogWindow, dockPopoutBack, dockQueryPopoutBack, documentTab, editorAreaRoot, editorGroups, editorGroupSash, editorStatus, editorText, editorViewLines, focusQueryWindow,
  expectEditorShown, explorerSearchBox, explorerTree, gridCell, movePane, moveQueryToWindow, outputPane, newQueryInGroupButton, openMenus, outputView, pane, paneTab, part, planCanvas, planViewer,
  popoutTab, popoutTabs, queryPopoutDockButton, queryPopoutDragHandle, queryStatus, quickInput, resultGrid, submitConnect, toolbarButton, editorTextbox } from './fixtures/ui.mjs'
import { enlargeOutput, pinStackedResults } from './fixtures/results-pane.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'popout-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath }
delete env.ELECTRON_RUN_AS_NODE
delete env.VARIA_TEST_WINDOW_STATE
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const eol = process.platform === 'win32' ? '\r\n' : '\n'
const w1 = row => shapes.W1.row(row).map(value => value ?? 'NULL')
const tsv = rows => rows.map(row => row.join('\t')).join(eol)
let application = await electron.launch(launchOptions)
let page
// Killing the app does not settle every pending Playwright wait, so the suite also exits on its own.
const watchdog = setTimeout(() => { console.error('Popout suite exceeded its time limit.'); application.process().kill(); setTimeout(() => process.exit(1), 5000).unref() }, 180000)
const failures = []
const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText())
const setClipboard = text => application.evaluate(({ clipboard }, value) => clipboard.writeText(value), text)
const menu = id => application.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu().getMenuItemById(itemId).click(), id)
const windowCount = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
const variable = (target, name) => target.evaluate(key => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name)
async function ready() {
  page = await application.firstWindow()
  page.setDefaultTimeout(30000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  // These steps read the stacked results layout; scripts/grouped-results-smoke.mjs covers Tabs.
  await pinStackedResults(page)
}
async function run(sql) {
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
}
/** Runs `move` and answers the popout window's page it opened. */
async function popsOut(move) {
  const opened = application.waitForEvent('window', { timeout: 30000 })
  // Attach a rejection handler before `move()` so a failure in `move()` is never masked when `finally` closes the app.
  opened.catch(() => {})
  await move()
  // A rare Windows CI timeout here left nothing to go on: main denies a popout off every display's work area, and the
  // page then shows why in its banner.
  const popout = await opened.catch(async error => {
    const banners = await banner(page).allTextContents().catch(reason => String(reason))
    const screens = await application.evaluate(({ BrowserWindow, screen }) => ({ windows: BrowserWindow.getAllWindows().map(window => window.getBounds()), workAreas: screen.getAllDisplays().map(display => display.workArea) })).catch(reason => String(reason))
    console.error('No popout window opened:', JSON.stringify({ banners, screens }))
    throw error
  })
  popout.setDefaultTimeout(30000)
  popout.on('pageerror', error => failures.push(error.message))
  await expect(popoutTabs(popout)).toBeVisible()
  return popout
}
/**
 * A popout tab's drag over the main window: the browser's own drag and drop, which Playwright cannot carry across windows,
 * so its events are dispatched where the OS would deliver them. `types` are the events at (x, y), in order.
 */
async function dragOnMain(id, x, y, types) {
  await page.evaluate(({ id, x, y, types }) => {
    const transfer = globalThis.popoutTransfer ??= new DataTransfer()
    if (!transfer.types.includes('application/x-varia-pane')) transfer.setData('application/x-varia-pane', id)
    const target = document.elementFromPoint(x, y)
    for (const type of types) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }))
  }, { id, x, y, types })
}
const center = box => [box.x + box.width / 2, box.y + box.height / 2]

try {
  await ready()
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, connectDialog)
  await run('-- varia-fake: sets=W1*50')
  await expect(gridCell(resultGrid(page), 0, 1)).toHaveText(w1(0)[1])

  // 1. A query moves with its rows, controls and theme, and no preload of its own.
  const popQuery = async () => {
    const child = await moveQueryToWindow(application, activeDocument(page))
    child.on('pageerror', error => failures.push(error.message))
    return child
  }
  const results = await popQuery()
  await enlargeOutput(results)
  expect(await windowCount()).toBe(2)
  await expect(outputPane(page)).toHaveCount(0)
  await expect(gridCell(resultGrid(results), 0, 1)).toHaveText(w1(0)[1])
  // The popout has no preload: no window.varia, so no IPC of its own.
  expect(await results.evaluate(() => typeof window.varia)).toBe('undefined')
  expect(await page.evaluate(() => typeof window.varia)).toBe('object')
  // The page's style sheets apply there (theme variables sit on the root element, so they alone would pass unstyled):
  // every copied sheet loaded, and the body has the workbench's font, not the browser's default.
  const styling = target => target.evaluate(() => ({ font: getComputedStyle(document.body).fontFamily, sheets: [...document.querySelectorAll('link[rel="stylesheet"]')].map(link => !!link.sheet && link.sheet.cssRules.length > 0) }))
  const mainStyling = await styling(page)
  await expect.poll(() => styling(results)).toEqual({ font: mainStyling.font, sheets: mainStyling.sheets })
  expect(mainStyling.font).not.toMatch(/Times/)
  // The theme follows, now and when it changes.
  const background = '--varia-dock-background'
  expect(await variable(results, background)).toBe(await variable(page, background))
  const before = await variable(page, background)
  await menu('theme.mode.light')
  await expect.poll(() => variable(page, background)).not.toBe(before)
  await expect.poll(() => variable(results, background)).toBe(await variable(page, background))
  await menu('theme.mode.dark')
  // The main head changes for other reasons (its title follows the active query): the popout's sheets stay put.
  await results.evaluate(() => {
    const seen = globalThis.popoutSheetMoves = { count: 0 }
    new MutationObserver(records => { seen.count += records.reduce((sum, record) => sum + record.addedNodes.length, 0) }).observe(document.head, { childList: true })
  })
  await page.evaluate(() => { document.title = 'Retitled - Varia SQL Manager' })
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)))
  expect(await results.evaluate(() => globalThis.popoutSheetMoves.count)).toBe(0)
  console.log('Popout checks: the query moved with its results, without a preload, in the current theme.')

  // 2. It works there: the grid's selection and Ctrl+C, its context menu in that window, the palette in that window.
  await gridCell(resultGrid(results), 1, 1).click()
  await gridCell(resultGrid(results), 2, 2).click({ modifiers: ['Shift'] })
  await setClipboard('')
  await results.keyboard.press('Control+C')
  await expect.poll(clipboard).toBe(tsv([1, 2].map(row => w1(row).slice(1, 3))))
  await gridCell(resultGrid(results), 1, 1).click({ button: 'right' })
  await expect(openMenus(results)).toBeVisible()
  await expect(openMenus(page)).toHaveCount(0)
  await setClipboard('')
  await openMenus(results).getByRole('menuitem', { name: 'Copy with Headers', exact: true }).click()
  await expect(openMenus(results)).toHaveCount(0)
  await expect.poll(clipboard).toBe(tsv([shapes.W1.columns.map(column => column.name).slice(1, 3), ...[1, 2].map(row => w1(row).slice(1, 3))]))
  await results.keyboard.press('F1')
  await expect(quickInput(results)).toBeVisible()
  await expect(quickInput(page)).toBeHidden()
  await results.keyboard.press('Escape')
  await expect(quickInput(results)).toBeHidden()
  // A dialog opened while the user works in the popout opens in the main window, which comes to the front.
  await page.evaluate(() => { const focus = window.focus.bind(window); globalThis.mainRaised = 0; window.focus = () => { globalThis.mainRaised++; focus() } })
  await gridCell(resultGrid(results), 0, 1).click()
  await menu('layout.load')
  await expect(page.getByRole('dialog', { name: 'Workspace layouts' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => globalThis.mainRaised)).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await results.screenshot({ path: resolve('artifacts', 'popout-results.png') })
  console.log('Popout checks: the popped-out grid copies by keys and by its own context menu, and the palette opens in its window.')

  // 3. Its window's button docks it back, and its window closes.
  await dockQueryPopoutBack(results)
  await expect(outputPane(page)).toBeVisible()
  await expect.poll(windowCount).toBe(1)
  await expect(gridCell(resultGrid(page), 0, 1)).toHaveText(w1(0)[1])

  // The plan canvas follows the popout's layout and can redraw after moving between windows.
  await run('SELECT 1 -- XML_PLAN_FIXTURE')
  await outputView(page, /^Execution plan/).click()
  await expect(planCanvas(page).locator('canvas')).toBeVisible()
  const plans = await popQuery()
  const graph = planCanvas(plans).locator('canvas')
  await expect(graph).toBeVisible()
  const width = await graph.evaluate(element => element.width)
  await application.evaluate(({ BrowserWindow }) => {
    const popout = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank')
    const [width, height] = popout.getSize()
    popout.setSize(width + 96, height)
  })
  await expect.poll(() => graph.evaluate(element => element.width)).toBeGreaterThan(width)
  await planViewer(plans).getByRole('treeitem').filter({ hasText: 'Index Scan' }).click()
  await expect(planViewer(plans).getByRole('complementary', { name: 'Plan properties' })).toContainText('Index Scan')
  const planSizer = planViewer(plans).getByRole('separator', { name: 'Resize plan properties', exact: true })
  await planSizer.focus(); await plans.keyboard.press('ArrowLeft')
  await expect(planSizer).toHaveAttribute('aria-valuenow', '276')
  await dockQueryPopoutBack(plans)
  await expect(planCanvas(page).locator('canvas')).toBeVisible()
  await expect(planViewer(page).getByRole('separator', { name: 'Resize plan properties', exact: true })).toHaveAttribute('aria-valuenow', '276')
  await expect.poll(windowCount).toBe(1)
  console.log('Popout checks: the execution plan canvas resizes in its new window and draws again when docked.')
  await run('-- varia-fake: sets=W1*50')
  await expect(gridCell(resultGrid(page), 0, 1)).toHaveText(w1(0)[1])

  // 4. Object Explorer's tab dragged past the window's edge pops it out; dropped back on the main window, it docks there.
  await menu('window.togglePanelTabs')
  await expect(paneTab(page, 'explorer')).toBeVisible()
  // The drop must land on a display, or main refuses the window: CI's displays are small, so the main window makes room.
  await application.evaluate(({ BrowserWindow, screen }) => {
    const area = screen.getPrimaryDisplay().workArea, main = BrowserWindow.getAllWindows()[0]
    if (main.isMaximized()) main.unmaximize()
    // Its minimum width fills a 1024 px display, which leaves no screen past its edge.
    main.setMinimumSize(600, 500)
    main.setBounds({ x: area.x, y: area.y, width: Math.min(900, area.width - 400), height: Math.min(700, area.height - 40) })
  })
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(900)
  const explorerWidth = async () => (await pane(page, 'explorer').boundingBox())?.width, dockedWidth = await explorerWidth()
  const explorer = await popsOut(async () => {
    const tab = await paneTab(page, 'explorer').boundingBox(), width = await page.evaluate(() => window.innerWidth)
    await page.mouse.move(tab.x + 20, tab.y + tab.height / 2); await page.mouse.down()
    await page.mouse.move(tab.x + 21, tab.y + tab.height / 2)
    await page.mouse.move(width + 60, tab.y + 60, { steps: 6 }); await page.mouse.up()
  })
  await expect(pane(page, 'explorer')).toHaveCount(0)
  await expect(pane(explorer, 'explorer')).toBeVisible()
  await expect(explorerTree(explorer)).toBeFocused()
  // Escape in its empty search box returns to its tree, in its own window.
  await explorerSearchBox(explorer).focus()
  await explorer.keyboard.press('Escape')
  await expect(explorerTree(explorer)).toBeFocused()
  // The popout tab's tooltip follows a remap of Move Back into Main Window as soon as it is saved, without reopening.
  const returnTitle = gesture => `Drag onto the main window to dock it there; ${gesture} to move it back`
  const saveGestures = gestures => page.evaluate(async gestures => {
    const current = await window.varia.shortcuts.get()
    if (!current.ok) throw new Error(current.error)
    const saved = await window.varia.shortcuts.save({ ...current.value.file, gestures }, current.value.revision)
    if (!saved.ok) throw new Error(saved.error)
  }, gestures)
  await expect(popoutTab(explorer, 'explorer')).toHaveAttribute('title', returnTitle('Ctrl-double-click'))
  await saveGestures({ 'popout.returnToMain': 'alt' })
  await expect(popoutTab(explorer, 'explorer')).toHaveAttribute('title', returnTitle('Alt-double-click'))
  await saveGestures({})
  await expect(popoutTab(explorer, 'explorer')).toHaveAttribute('title', returnTitle('Ctrl-double-click'))
  const editor = await pane(page, 'editor').boundingBox()
  await popoutTab(explorer, 'explorer').dispatchEvent('dragstart', { dataTransfer: await explorer.evaluateHandle(() => new DataTransfer()) })
  // Over the editor the main window's compass shows; dropped on its right cell, the panel docks right of the editor.
  await dragOnMain('explorer', ...center(editor), ['dragenter', 'dragover'])
  await expect(page.locator(part.dockingGuides)).toBeVisible()
  const right = await page.locator('[data-guide-position="right"][data-guide-scope="panel"]').boundingBox()
  await dragOnMain('explorer', ...center(right), ['dragover'])
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await dragOnMain('explorer', ...center(right), ['drop'])
  await expect(pane(page, 'explorer')).toBeVisible()
  await expect.poll(windowCount).toBe(1)
  await expect(page.locator(part.dockingGuides)).toBeHidden()
  expect((await pane(page, 'explorer').boundingBox()).x).toBeGreaterThan(editor.x)
  await expect.poll(explorerWidth, { message: 'a panel dropped back on the main window keeps the width it had there' }).toBeCloseTo(dockedWidth, 0)
  console.log('Popout checks: a tab dragged past the edge pops out, and a popout tab dropped on the main window docks there.')

  // 5. Closing a query window while a menu or palette is open dismisses it.
  // The palette open in it closes with it, rather than holding the keyboard with nothing on screen.
  let messages = await popQuery()
  await messages.keyboard.press('F1')
  await expect(quickInput(messages)).toBeVisible()
  await messages.close()
  await expect(outputPane(page)).toBeVisible()
  await expect.poll(windowCount).toBe(1)
  await expect(quickInput(page)).toBeHidden()
  await page.keyboard.press('F1')
  await expect(quickInput(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  // So does a context menu open in it: it does not jump to the main window.
  messages = await popQuery()
  await gridCell(resultGrid(messages), 1, 1).click({ button: 'right' })
  await expect(openMenus(messages)).toBeVisible()
  await messages.close()
  await expect.poll(windowCount).toBe(1)
  await expect(outputPane(page)).toBeVisible()
  await expect(openMenus(page)).toHaveCount(0)
  const auxiliary = await popsOut(() => movePane(page, 'explorer', 'window'))
  // Each window has a place for the keyboard: the panel's in its own, and the query's in the one it left.
  await expect(explorerTree(auxiliary)).toBeFocused()
  await expect(editorTextbox(page)).toBeFocused()
  await movePane(auxiliary, 'explorer', 'main')
  await expect(pane(page, 'explorer')).toBeVisible()
  await expect(explorerTree(page)).toBeFocused()
  await expect.poll(windowCount).toBe(1)
  await expect.poll(explorerWidth).toBeCloseTo(dockedWidth, 0)
  // Closed with its X, the window leaves the keyboard with the query, which has had it since the panel left.
  const closing = await popsOut(() => movePane(page, 'explorer', 'window'))
  await expect(explorerTree(closing)).toBeFocused()
  await closing.close()
  await expect(pane(page, 'explorer')).toBeVisible()
  await expect(editorTextbox(page)).toBeFocused()
  console.log('Popout checks: closing a popout docks its panel back and takes its palette and context menu along, and Move Back docks the panel too.')

  // 5b. OS query popout window: Move into New Window from the query tab menu, security boundary, Monaco 0.58.0 editing
  // + 500 ms two-part chord + F5 execution updating the query's Results without stealing focus + Go To Line in the popout
  // + New Query in popout group + full Dockview Split Right / OS resize / sash drag + Move window back into main window.
  const openedQueryPopout = application.waitForEvent('window', { timeout: 30000 })
  openedQueryPopout.catch(() => {})
  await documentTab(page, 'SQLQuery1.sql').click({ button: 'right' })
  await expect(openMenus(page)).toBeVisible()
  await openMenus(page).getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()
  const queryPopout = await openedQueryPopout.catch(async error => {
    const banners = await banner(page).allTextContents().catch(reason => String(reason))
    const screens = await application.evaluate(({ BrowserWindow, screen }) => ({ windows: BrowserWindow.getAllWindows().map(window => window.getBounds()), workAreas: screen.getAllDisplays().map(display => display.workArea) })).catch(reason => String(reason))
    console.error('No OS query popout window opened:', JSON.stringify({ banners, screens }))
    throw error
  })
  queryPopout.setDefaultTimeout(30000)
  queryPopout.on('pageerror', error => failures.push(error.message))
  await expect(documentTab(queryPopout, 'SQLQuery1.sql')).toBeVisible()
  await expect(queryPopout.locator('.monaco-editor[role="code"]')).toBeVisible()
  await expect(queryStatus(queryPopout)).toBeVisible()
  await expect(editorStatus(queryPopout)).toBeVisible()
  await expect(page.getByText('All open queries are in separate windows')).toBeVisible()
  expect(await windowCount()).toBe(2)
  // One row: the tabs start at the top of the window, and the button that moves it back closes the strip.
  await expect(queryPopoutDockButton(queryPopout)).toBeVisible()
  expect((await documentTab(queryPopout, 'SQLQuery1.sql').boundingBox()).y).toBeLessThan(4)
  expect(await queryPopoutDockButton(queryPopout).evaluate(button => innerWidth - button.getBoundingClientRect().right)).toBeLessThan(16)
  // Security boundary: query popout has no preload and no window.varia IPC bridge.
  expect(await queryPopout.evaluate(() => typeof window.varia)).toBe('undefined')
  // Monaco global stylesheets cloned via onDidRegisterWindow with zero duplicates from preparePopoutDocument.
  await expect.poll(async () => {
    const main = await page.evaluate(() => ({
      monaco: document.head.querySelectorAll('style[data-monaco-style="1"]').length,
      totalStyles: document.head.querySelectorAll('style').length
    }))
    const pop = await queryPopout.evaluate(() => ({
      monaco: document.head.querySelectorAll('style[data-monaco-style="1"]').length,
      totalStyles: document.head.querySelectorAll('style').length,
      sheetsLoaded: [...document.querySelectorAll('link[rel="stylesheet"]')].every(link => !!link.sheet && link.sheet.cssRules.length > 0)
    }))
    return main.monaco > 0 && pop.monaco === main.monaco && pop.totalStyles === main.totalStyles && pop.sheetsLoaded
  }).toBe(true)

  // Editable Monaco 0.58.0 + two-part Ctrl+K -> 600 ms -> Ctrl+C chord across _documentHasFocus() timer.
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const nbsp = String.fromCharCode(160)
  const popoutEditorText = () => editorText(queryPopout).then(text => text.replaceAll(nbsp, ' ').trim())
  await focusQueryWindow(application, queryPopout)
  await editorViewLines(queryPopout).click()
  await expect.poll(() => queryPopout.evaluate(() => document.hasFocus())).toBe(true)
  await queryPopout.keyboard.press(`${mod}+A`)
  await queryPopout.keyboard.insertText('-- varia-fake: sets=W1*5')
  await expect.poll(popoutEditorText).toBe('-- varia-fake: sets=W1*5')
  await queryPopout.keyboard.press(`${mod}+A`)
  await queryPopout.keyboard.press(`${mod}+K`)
  await queryPopout.waitForTimeout(600)
  await queryPopout.keyboard.press(`${mod}+C`)
  await expect.poll(popoutEditorText).toBe('---- varia-fake: sets=W1*5')
  await queryPopout.keyboard.press(`${mod}+Z`)
  await expect.poll(popoutEditorText).toBe('-- varia-fake: sets=W1*5')

  // F5 updates the child's own grid without raising main.
  await page.evaluate(() => {
    globalThis.__mainFocusCount = 0
    window.addEventListener('focus', () => { globalThis.__mainFocusCount++ })
  })
  await queryPopout.keyboard.press('F5')
  await expect(gridCell(resultGrid(queryPopout), 4, 1)).toHaveText(w1(4)[1])
  await expect(gridCell(resultGrid(queryPopout), 5, 1)).toHaveCount(0)
  expect(await page.evaluate(() => globalThis.__mainFocusCount)).toBe(0)
  await expect.poll(() => queryPopout.evaluate(() => document.hasFocus())).toBe(true)

  // Go To Line (Ctrl+G on all platforms, including macOS) opens inside the OS query popout (not Main) and returns focus on Escape.
  await queryPopout.keyboard.press('Control+G')
  await expect(queryPopout.getByRole('dialog', { name: 'Go To Line', exact: true })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Go To Line', exact: true })).toHaveCount(0)
  await queryPopout.keyboard.press('Escape')
  await expect(queryPopout.getByRole('dialog', { name: 'Go To Line', exact: true })).toHaveCount(0)

  // Full Dockview inside the OS query popout: New Query in popout group, Split Right, OS resize, and sash drag.
  await newQueryInGroupButton(editorGroups(queryPopout).first()).click()
  await expect(documentTab(queryPopout, 'SQLQuery2.sql')).toBeVisible()
  await documentTab(queryPopout, 'SQLQuery2.sql').click({ button: 'right' })
  await expect(openMenus(queryPopout)).toBeVisible()
  await openMenus(queryPopout).getByRole('menuitem', { name: 'Split Right', exact: true }).click()
  await expect(editorGroups(queryPopout)).toHaveCount(2)

  const groupRects = () => editorGroups(queryPopout).evaluateAll(els => els.map(el => {
    const rect = el.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  }))
  // Anchor inside the display workArea at a bounded size well below small Xvfb screens so growing by +120x+60 never clamps.
  await application.evaluate(({ BrowserWindow, screen }) => {
    const popout = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank')
    const area = screen.getDisplayMatching(popout.getBounds()).workArea
    popout.setBounds({ x: area.x + 20, y: area.y + 20, width: 680, height: 440 })
  })
  await expect.poll(async () => {
    const dim = await queryPopout.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
    const rects = await groupRects()
    return dim.w >= 620 && dim.w <= 685 && dim.h >= 360 && dim.h <= 445
      && rects.length === 2 && Math.abs(rects[0].width + rects[1].width - dim.w) <= 16
  }).toBe(true)
  const beforeResize = await groupRects()
  expect(beforeResize).toHaveLength(2)
  await application.evaluate(({ BrowserWindow }) => {
    const popout = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank')
    const [width, height] = popout.getSize()
    popout.setSize(width + 120, height + 60)
  })
  await expect.poll(async () => {
    const current = await groupRects()
    if (current.length !== 2) return false
    const totalBefore = beforeResize[0].width + beforeResize[1].width
    const totalAfter = current[0].width + current[1].width
    return totalAfter > totalBefore && current.every((group, index) => group.width > 0 && group.height > beforeResize[index].height)
  }).toBe(true)

  const sash = editorGroupSash(queryPopout, 'horizontal').first()
  await expect(sash).toBeVisible()
  const beforeSash = await groupRects()
  const sashBox = await sash.boundingBox()
  const [sx, sy] = center(sashBox)
  await queryPopout.mouse.move(sx, sy)
  await queryPopout.mouse.down()
  await queryPopout.mouse.move(sx + 1, sy)
  await queryPopout.mouse.move(sx + 60, sy, { steps: 5 })
  await queryPopout.mouse.up()
  await expect.poll(async () => {
    const afterSash = await groupRects()
    return afterSash.length === 2
      && afterSash[0].width > beforeSash[0].width
      && afterSash[1].width < beforeSash[1].width
  }).toBe(true)

  // Move window back into main window docks every tab back with text preserved.
  await dockQueryPopoutBack(queryPopout)
  await expect.poll(windowCount).toBe(1)
  await expect(documentTab(page, 'SQLQuery1.sql')).toBeVisible()
  await expect(documentTab(page, 'SQLQuery2.sql')).toBeVisible()
  await closeDocumentButton(page, 'SQLQuery2.sql').click()
  await expect(documentTab(page, 'SQLQuery2.sql')).toHaveCount(0)
  await expect.poll(() => editorText(page).then(text => text.replaceAll(nbsp, ' ').trim())).toBe('-- varia-fake: sets=W1*5')
  console.log('Popout checks: OS query popout (menu out, secure no-preload, Monaco chord, F5 without focus steal, Go To Line, Dockview split/resize/sash, and dock back) works.')

  // 5c. Cross-window drag & drop: tear-off onto empty desktop, non-EditorArea cancel (over Main Object Explorer),
  // live 9-cell compass across OS windows into a Main split, empty Main EditorArea drop preview, and the Move window back button dragged onto Main.
  const openQueryPopout = async action => {
    const opened = application.waitForEvent('window', { timeout: 30000 })
    opened.catch(() => {})
    await action()
    const win = await opened.catch(async error => {
      const banners = await banner(page).allTextContents().catch(reason => String(reason))
      const screens = await application.evaluate(({ BrowserWindow, screen }) => ({ windows: BrowserWindow.getAllWindows().map(window => window.getBounds()), workAreas: screen.getAllDisplays().map(display => display.workArea) })).catch(reason => String(reason))
      console.error('No OS query popout window opened via drag:', JSON.stringify({ banners, screens }))
      throw error
    })
    win.setDefaultTimeout(30000)
    win.on('pageerror', error => failures.push(error.message))
    return win
  }
  const readWindowRects = () => page.evaluate(async () => {
    const res = await window.varia.windowRects()
    if (!res.ok) throw new Error(res.error)
    return res.value.windows
  })
  const mapTargetToSourceClient = async (sourceName, targetName, targetClientX, targetClientY) => {
    const rects = await readWindowRects()
    const src = rects.find(item => item.name === sourceName)
    const dst = rects.find(item => item.name === targetName)
    if (!src || !dst) throw new Error(`Missing window rect for ${sourceName} or ${targetName}: ${JSON.stringify(rects)}`)
    const dipX = dst.contentBounds.x + targetClientX * dst.zoomFactor
    const dipY = dst.contentBounds.y + targetClientY * dst.zoomFactor
    return [(dipX - src.contentBounds.x) / src.zoomFactor, (dipY - src.contentBounds.y) / src.zoomFactor]
  }
  const placeSideBySide = async () => {
    await application.evaluate(({ BrowserWindow, screen }) => {
      const all = BrowserWindow.getAllWindows()
      const pop = all.find(win => win.webContents.getURL() === 'about:blank')
      const main = all.find(win => win !== pop)
      const area = screen.getPrimaryDisplay().workArea
      if (main.isMaximized()) main.unmaximize()
      if (area.width >= 940) {
        const mainW = Math.max(460, Math.min(620, Math.floor((area.width - 20) / 2)))
        main.setMinimumSize(460, 460)
        main.setBounds({ x: area.x, y: area.y, width: mainW, height: Math.min(620, area.height - 40) })
        const actualMain = main.getBounds()
        const popW = Math.min(520, Math.max(430, area.x + area.width - (actualMain.x + actualMain.width + 10)))
        if (pop) pop.setBounds({ x: actualMain.x + actualMain.width + 10, y: area.y, width: popW, height: Math.min(520, area.height - 40) })
      } else {
        const mainH = Math.max(300, Math.floor((area.height - 20) / 2))
        main.setMinimumSize(460, 300)
        main.setBounds({ x: area.x, y: area.y, width: Math.min(640, area.width - 20), height: mainH })
        const actualMain = main.getBounds()
        if (pop) pop.setBounds({ x: area.x, y: actualMain.y + actualMain.height + 10, width: Math.min(520, area.width - 20), height: Math.max(280, area.y + area.height - (actualMain.y + actualMain.height + 10)) })
      }
    })
    await expect.poll(async () => {
      const rects = await readWindowRects()
      const mainRect = rects.find(item => item.name === 'main')
      const popRect = rects.find(item => item.name.startsWith('varia-editor-'))
      if (!mainRect || !popRect) return false
      const separatedX = popRect.bounds.x >= mainRect.bounds.x + mainRect.bounds.width
      const separatedY = popRect.bounds.y >= mainRect.bounds.y + mainRect.bounds.height
      return separatedX || separatedY
    }).toBe(true)
  }

  // Tear-off drag from Main onto empty desktop opens a real OS query popout window.
  await newQueryInGroupButton(editorGroups(page).first()).click()
  await expect(documentTab(page, 'SQLQuery3.sql')).toBeVisible()
  const mainTargetW = await application.evaluate(({ BrowserWindow, screen }) => {
    const area = screen.getPrimaryDisplay().workArea
    const main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() !== 'about:blank')
    if (main.isMaximized()) main.unmaximize()
    const targetW = Math.max(460, Math.min(620, Math.floor((area.width - 20) / 2)))
    main.setMinimumSize(460, 460)
    main.setBounds({ x: area.x, y: area.y, width: targetW, height: Math.min(620, area.height - 40) })
    return targetW
  })
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(mainTargetW + 10)
  const tornOff = await openQueryPopout(async () => {
    const tab = await documentTab(page, 'SQLQuery3.sql').boundingBox()
    const mainWidth = await page.evaluate(() => window.innerWidth)
    await page.mouse.move(tab.x + 20, tab.y + tab.height / 2)
    await page.mouse.down()
    await page.mouse.move(tab.x + 21, tab.y + tab.height / 2)
    await page.mouse.move(mainWidth + 80, tab.y + 60, { steps: 6 })
    await page.mouse.up()
  })
  await expect(documentTab(tornOff, 'SQLQuery3.sql')).toBeVisible()
  expect(await tornOff.evaluate(() => typeof window.varia)).toBe('undefined')
  expect(await windowCount()).toBe(2)

  // Place Main and tornOff side-by-side in DIPs.
  await placeSideBySide()
  const tornRect = (await readWindowRects()).find(item => item.name.startsWith('varia-editor-'))
  expect(tornRect).toBeTruthy()

  // Case 3: releasing over Main's non-EditorArea region (Object Explorer) cancels cleanly even from a 2-tab popout
  // (where falling through to tearOff WOULD have spawned a 3rd OS window).
  await newQueryInGroupButton(editorGroups(tornOff).first()).click()
  await expect(documentTab(tornOff, 'SQLQuery4.sql')).toBeVisible()
  const explorerBox = await pane(page, 'explorer').boundingBox()
  const [exInPop, eyInPop] = await mapTargetToSourceClient(tornRect.name, 'main', ...center(explorerBox))
  const popTabBox = await documentTab(tornOff, 'SQLQuery4.sql').boundingBox()
  await tornOff.mouse.move(popTabBox.x + 20, popTabBox.y + popTabBox.height / 2)
  await tornOff.mouse.down()
  await tornOff.mouse.move(popTabBox.x + 21, popTabBox.y + popTabBox.height / 2)
  await tornOff.mouse.move(exInPop, eyInPop, { steps: 6 })
  await tornOff.mouse.up()
  await tornOff.waitForTimeout(220)
  await expect(documentTab(tornOff, 'SQLQuery4.sql')).toBeVisible()
  await expect(documentTab(page, 'SQLQuery4.sql')).toHaveCount(0)
  expect(await windowCount()).toBe(2)
  await closeDocumentButton(tornOff, 'SQLQuery4.sql').click()
  await expect(documentTab(tornOff, 'SQLQuery4.sql')).toHaveCount(0)

  // The X in the main window closes a tab there, and leaves the popout, where the active query is, behind the main window.
  await newQueryInGroupButton(editorGroups(page).first()).click()
  await expect(documentTab(page, 'SQLQuery5.sql')).toBeVisible()
  await editorTextbox(tornOff).focus()
  await tornOff.evaluate(() => { const focus = window.focus.bind(window); globalThis.popoutRaised = 0; window.focus = () => { globalThis.popoutRaised++; focus() } })
  await editorViewLines(tornOff).click()
  await page.evaluate(() => { document.activeElement.blur() })
  await closeDocumentButton(page, 'SQLQuery5.sql').click()
  await expect(documentTab(page, 'SQLQuery5.sql')).toHaveCount(0)
  await expect(editorTextbox(page)).toBeFocused()
  expect(await tornOff.evaluate(() => globalThis.popoutRaised)).toBe(0)

  // Case 1: dragging from tornOff over Main's EditorArea lights up Main's 9-cell compass LIVE, and dropping on right cell splits Main.
  const mainGroupBox = await editorGroups(page).first().boundingBox()
  const [edInPop, edYInPop] = await mapTargetToSourceClient(tornRect.name, 'main', ...center(mainGroupBox))
  const popTab2 = await documentTab(tornOff, 'SQLQuery3.sql').boundingBox()
  await tornOff.mouse.move(popTab2.x + 20, popTab2.y + popTab2.height / 2)
  await tornOff.mouse.down()
  await tornOff.mouse.move(popTab2.x + 21, popTab2.y + popTab2.height / 2)
  await tornOff.mouse.move(edInPop, edYInPop, { steps: 6 })
  await expect(page.locator(part.dockingGuides)).toBeVisible()
  const mainRightCell = await page.locator(part.dockingGuides).locator('[data-guide-position="right"][data-guide-scope="panel"]').boundingBox()
  const [rcInPop, rcYInPop] = await mapTargetToSourceClient(tornRect.name, 'main', ...center(mainRightCell))
  await tornOff.mouse.move(rcInPop, rcYInPop, { steps: 3 })
  await expect(page.locator(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', 'right')
  await tornOff.mouse.up()
  await expect.poll(windowCount).toBe(1)
  await expect(editorGroups(page)).toHaveCount(2)
  await expect(documentTab(page, 'SQLQuery3.sql')).toBeVisible()
  await expect(page.locator(part.dockingGuides)).toBeHidden()
  await closeDocumentButton(page, 'SQLQuery3.sql').click()
  await expect(editorGroups(page)).toHaveCount(1)

  // Empty Main EditorArea external drop preview + docking back from popout.
  const emptyPop = await openQueryPopout(async () => {
    const tab = await documentTab(page, 'SQLQuery1.sql').boundingBox()
    const mainWidth = await page.evaluate(() => window.innerWidth)
    await page.mouse.move(tab.x + 20, tab.y + tab.height / 2)
    await page.mouse.down()
    await page.mouse.move(tab.x + 21, tab.y + tab.height / 2)
    await page.mouse.move(mainWidth + 80, tab.y + 60, { steps: 6 })
    await page.mouse.up()
  })
  await expect(documentTab(emptyPop, 'SQLQuery1.sql')).toBeVisible()
  await expect(page.getByText('All open queries are in separate windows')).toBeVisible()
  await placeSideBySide()
  const emptyPopRect = (await readWindowRects()).find(item => item.name.startsWith('varia-editor-'))
  const emptyMainBox = await editorAreaRoot(page).boundingBox()
  const [emInPop, emYInPop] = await mapTargetToSourceClient(emptyPopRect.name, 'main', ...center(emptyMainBox))
  const emptyTabBox = await documentTab(emptyPop, 'SQLQuery1.sql').boundingBox()
  await emptyPop.mouse.move(emptyTabBox.x + 20, emptyTabBox.y + emptyTabBox.height / 2)
  await emptyPop.mouse.down()
  await emptyPop.mouse.move(emptyTabBox.x + 21, emptyTabBox.y + emptyTabBox.height / 2)
  await emptyPop.mouse.move(emInPop, emYInPop, { steps: 6 })
  await expect(page.locator(part.dockingGuides)).toBeVisible()
  await expect(page.locator(part.dockingPreview)).toBeVisible()
  await emptyPop.mouse.up()
  await expect.poll(windowCount).toBe(1)
  await expect(editorGroups(page)).toHaveCount(1)
  await expect(documentTab(page, 'SQLQuery1.sql')).toBeVisible()
  await expect(page.locator(part.dockingGuides)).toBeHidden()

  // The Move window back button, dragged as HTML5 (Wayland fallback), docks an OS query popout back into Main Window.
  const waylandPop = await openQueryPopout(async () => {
    await documentTab(page, 'SQLQuery1.sql').click({ button: 'right' })
    await expect(openMenus(page)).toBeVisible()
    await openMenus(page).getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()
  })
  await expect(queryPopoutDragHandle(waylandPop)).toBeVisible()
  const popWinId = await queryPopoutDragHandle(waylandPop).getAttribute('data-query-popout-drag-handle')
  await queryPopoutDragHandle(waylandPop).dispatchEvent('dragstart', { dataTransfer: await waylandPop.evaluateHandle(() => new DataTransfer()) })
  const mainAreaCenter = center(await editorAreaRoot(page).boundingBox())
  await page.evaluate(({ winId, x, y }) => {
    const transfer = new DataTransfer()
    transfer.setData('application/x-varia-document', winId)
    const target = document.elementFromPoint(x, y)
    for (const type of ['dragenter', 'dragover']) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }))
  }, { winId: popWinId, x: mainAreaCenter[0], y: mainAreaCenter[1] })
  await expect(page.locator(part.dockingPreview)).toBeVisible()
  await page.evaluate(({ winId, x, y }) => {
    const transfer = new DataTransfer()
    transfer.setData('application/x-varia-document', winId)
    const target = document.elementFromPoint(x, y)
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }))
  }, { winId: popWinId, x: mainAreaCenter[0], y: mainAreaCenter[1] })
  await expect.poll(windowCount).toBe(1)
  await expect(documentTab(page, 'SQLQuery1.sql')).toBeVisible()
  await expect(page.locator(part.dockingGuides)).toBeHidden()
  await expect.poll(() => editorText(page).then(text => text.replaceAll(nbsp, ' ').trim())).toBe('-- varia-fake: sets=W1*5')
  console.log('Popout checks: cross-window query drag & drop (tear-off, non-EditorArea cancel, live split compass, empty Main preview, and the Wayland window drag) works.')

  // 6. A popout survives a restart: the layout keeps its window, and the next launch opens it again.
  await popsOut(() => movePane(page, 'explorer', 'window'))
  // Moved without a resize (no DOM event says so), its place is saved all the same, even when it moves as soon as its
  // first place is saved: before the renderer's one-second check has seen the window, which then took the moved place
  // as the one to compare with.
  const layoutFile = () => readFile(resolve(profile, 'workspace-layouts-v4.json'), 'utf8').then(JSON.parse).catch(() => undefined)
  await expect.poll(async () => (await layoutFile())?.current?.windows?.length ?? 0, { intervals: [20], timeout: 10000 }).toBe(1)
  const moved = await application.evaluate(({ BrowserWindow }) => {
    const popout = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank')
    const [x, y] = popout.getPosition()
    popout.setPosition(x + 40, y + 30)
    return popout.getPosition()[0]
  })
  await expect.poll(async () => (await layoutFile())?.current?.windows?.[0]?.bounds.x, { timeout: 10000 }).toBe(moved)
  const popoutSize = () => application.evaluate(({ BrowserWindow }) => {
    const { width, height } = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank').getBounds()
    return { width, height }
  })
  const resized = await application.evaluate(({ BrowserWindow }) => {
    const popout = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'about:blank')
    popout.setContentSize(520, 460)
    return popout.getContentBounds()
  })
  await expect.poll(async () => {
    const bounds = (await layoutFile())?.current?.windows?.[0]?.bounds
    return !!bounds && Math.max(Math.abs(bounds.width - resized.width), Math.abs(bounds.height - resized.height)) <= 2
  }, { timeout: 10000 }).toBe(true)
  const sizeBefore = await popoutSize()
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
  const remembered = JSON.parse(await readFile(resolve(profile, 'workspace-layouts-v4.json'), 'utf8'))
  expect(remembered.version).toBe(4)
  expect(remembered.current.windows.map(item => item.panes)).toEqual([['explorer']])
  expect(remembered.current.panels.explorer).toBeUndefined()
  application = await electron.launch(launchOptions)
  await ready()
  await expect.poll(() => application.windows().length).toBe(2)
  const back = application.windows().find(other => other !== page)
  await expect(popoutTabs(back)).toBeVisible()
  await expect(pane(back, 'explorer')).toBeVisible()
  await expect(pane(page, 'explorer')).toHaveCount(0)
  // The whole window's size, which shows a menu bar's height left over before the page's own size does; display scaling
  // may round it by a pixel or two.
  const sizeAfter = await popoutSize()
  expect(Math.abs(sizeAfter.width - sizeBefore.width)).toBeLessThanOrEqual(2)
  expect(Math.abs(sizeAfter.height - sizeBefore.height)).toBeLessThanOrEqual(2)
  await dockPopoutBack(back)
  await expect(pane(page, 'explorer')).toBeVisible()
  await expect.poll(windowCount).toBe(1)

  // 7. Zoomed child windows: every child opens at the main window's zoom (devicePixelRatio + zoomLevel), and reopening
  // Options/Connect three times at 120% (and again after Reset Zoom to 100%) keeps identical position and size.
  const windowMetrics = async target => {
    const handle = await application.browserWindow(target)
    try {
      return await handle.evaluate(win => ({ bounds: win.getBounds(), contentBounds: win.getContentBounds(), zoom: win.webContents.getZoomLevel() }))
    } finally { await handle.dispose() }
  }
  const mainZoomLevel = () => windowMetrics(page).then(m => m.zoom)
  const mainHandle = await application.browserWindow(page)
  let workArea
  try {
    workArea = await application.evaluate(({ screen }, main) => screen.getDisplayMatching(main.getBounds()).workArea, mainHandle)
  } finally { await mainHandle.dispose() }
  await page.evaluate(() => {
    localStorage.removeItem('varia.dialogWindow.options')
    localStorage.removeItem('varia.dialogWindow.connect')
  })
  const baseDpr = await page.evaluate(() => window.devicePixelRatio)
  await page.evaluate(() => window.varia.runRole('zoomIn'))
  await page.evaluate(() => window.varia.runRole('zoomIn'))
  await expect.poll(mainZoomLevel).toBe(1)
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(baseDpr * 1.2, 2)
  const zoomedDpr = await page.evaluate(() => window.devicePixelRatio)

  // Mirror main's onDisplay() invariant: >= 120 DIPs of contentBounds overlap workArea horizontally (immune to Windows
  // ~7-8 px DWM left borders, fractional DPI rounding, and narrow macOS centering) and outer top edge stays grabbable.
  const expectOnWorkArea = ({ bounds, contentBounds }) => {
    const overlap = Math.min(contentBounds.x + contentBounds.width, workArea.x + workArea.width) - Math.max(contentBounds.x, workArea.x)
    expect(overlap).toBeGreaterThanOrEqual(120)
    expect(bounds.y).toBeGreaterThanOrEqual(workArea.y - 1)
    expect(bounds.y).toBeLessThan(workArea.y + workArea.height - 40)
  }
  const expectStableBounds = ([first, second, third]) => {
    expectOnWorkArea(first)
    expect(second.zoom).toBe(first.zoom)
    expect(third.zoom).toBe(first.zoom)
    // An untouched window asks for the same bounds each time, so display scaling's rounding is the same each time too.
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  }

  const openAndCloseOptions = async expectedZoom => {
    await menu('preferences.options')
    const win = await dialogWindow(application, 'Options')
    expect(win).not.toBe(page)
    win.on('pageerror', error => failures.push(error.message))
    const dlg = win.getByRole('dialog', { name: 'Options', exact: true })
    await expect(dlg).toBeVisible()
    await expect.poll(() => windowMetrics(win).then(m => m.zoom)).toBe(expectedZoom)
    const expectedDpr = expectedZoom === 1 ? zoomedDpr : baseDpr
    await expect.poll(() => win.evaluate(() => window.devicePixelRatio)).toBeCloseTo(expectedDpr, 2)
    const metrics = await windowMetrics(win)
    await clickToClose(dlg.getByRole('button', { name: 'Cancel', exact: true }))
    await dialogClosed(win, 'Options')
    await expect.poll(windowCount).toBe(1)
    return metrics
  }
  expectStableBounds([await openAndCloseOptions(1), await openAndCloseOptions(1), await openAndCloseOptions(1)])

  const openAndCloseConnect = async expectedZoom => {
    await toolbarButton(page, 'Connect').click()
    const { window: win, dialog: dlg } = await connectDialogWindow(application)
    expect(win).not.toBe(page)
    win.on('pageerror', error => failures.push(error.message))
    await expect.poll(() => windowMetrics(win).then(m => m.zoom)).toBe(expectedZoom)
    const expectedDpr = expectedZoom === 1 ? zoomedDpr : baseDpr
    await expect.poll(() => win.evaluate(() => window.devicePixelRatio)).toBeCloseTo(expectedDpr, 2)
    const metrics = await windowMetrics(win)
    await clickToClose(dlg.getByRole('button', { name: 'Cancel', exact: true }))
    await dialogClosed(win, 'Connect')
    await expect.poll(windowCount).toBe(1)
    return metrics
  }
  expectStableBounds([await openAndCloseConnect(1), await openAndCloseConnect(1), await openAndCloseConnect(1)])

  // Popped-out Object Explorer and query windows also open at 120% zoom with on-display bounds.
  const zoomedExplorer = await popsOut(() => movePane(page, 'explorer', 'window'))
  await expect.poll(() => windowMetrics(zoomedExplorer).then(m => m.zoom)).toBe(1)
  await expect.poll(() => zoomedExplorer.evaluate(() => window.devicePixelRatio)).toBeCloseTo(zoomedDpr, 2)
  expectOnWorkArea(await windowMetrics(zoomedExplorer))
  await dockPopoutBack(zoomedExplorer)
  await expect.poll(windowCount).toBe(1)

  const zoomedQuery = await moveQueryToWindow(application, activeDocument(page))
  zoomedQuery.on('pageerror', error => failures.push(error.message))
  await expect.poll(() => windowMetrics(zoomedQuery).then(m => m.zoom)).toBe(1)
  await expect.poll(() => zoomedQuery.evaluate(() => window.devicePixelRatio)).toBeCloseTo(zoomedDpr, 2)
  expectOnWorkArea(await windowMetrics(zoomedQuery))
  await dockQueryPopoutBack(zoomedQuery)
  await expect.poll(windowCount).toBe(1)

  // Reverse case: zoom while Options is open (storing 120% in about:blank's HostZoomMap), close it, Reset Zoom to 100%,
  // and verify Options opens at 100% with the bounds it had before the zoom across three reopenings (never shrinking).
  await page.evaluate(() => window.varia.runRole('resetZoom'))
  await expect.poll(mainZoomLevel).toBe(0)
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(baseDpr, 2)
  await menu('preferences.options')
  const openForZoom = await dialogWindow(application, 'Options')
  expect(openForZoom).not.toBe(page)
  openForZoom.on('pageerror', error => failures.push(error.message))
  const openForZoomDlg = openForZoom.getByRole('dialog', { name: 'Options', exact: true })
  await expect(openForZoomDlg).toBeVisible()
  await expect.poll(() => windowMetrics(openForZoom).then(m => m.zoom)).toBe(0)
  const beforeZoom = await windowMetrics(openForZoom)
  await page.evaluate(() => window.varia.runRole('zoomIn'))
  await page.evaluate(() => window.varia.runRole('zoomIn'))
  await expect.poll(() => windowMetrics(openForZoom).then(m => m.zoom)).toBe(1)
  await expect.poll(() => openForZoom.evaluate(() => window.devicePixelRatio)).toBeCloseTo(zoomedDpr, 2)
  await clickToClose(openForZoomDlg.getByRole('button', { name: 'Cancel', exact: true }))
  await dialogClosed(openForZoom, 'Options')
  await expect.poll(windowCount).toBe(1)

  await page.evaluate(() => window.varia.runRole('resetZoom'))
  await expect.poll(mainZoomLevel).toBe(0)
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(baseDpr, 2)
  const afterZoom = [await openAndCloseOptions(0), await openAndCloseOptions(0), await openAndCloseOptions(0)]
  expectStableBounds(afterZoom)
  expect(afterZoom[0]).toEqual(beforeZoom)
  console.log('Popout checks: zoomed child windows (Options, Connect, Object Explorer, query popout, and Reset Zoom) keep zoom and stable bounds.')

  await popsOut(() => movePane(page, 'explorer', 'window'))
  // Closing the main window closes its popouts.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
  expect(failures).toEqual([])
  console.log('Popout checks passed: menu and drag out, keys, copy, context menu, palette and theme in the popout, button, drop, close and menu back, restart, and zoom.')
} catch (error) {
  if (page) await page.screenshot({ path: resolve('artifacts', 'popout-failure.png') }).catch(() => {})
  throw error
} finally {
  // After a failure the query is still unsaved: its prompt would hold the close open, so it is answered (Don't Save), and a
  // close that still hangs is cut short rather than waiting out CI's own limit.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  const closed = await within(application.close().then(() => true, () => true), 20000, () => false)
  if (!closed) application.process()?.kill()
  clearTimeout(watchdog)
  await rm(profile, { recursive: true, force: true })
}
