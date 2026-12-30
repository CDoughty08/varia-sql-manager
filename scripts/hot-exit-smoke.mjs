// Hot exit and Rename Tab on the fake backend: tabs renamed by F2, a double-click and the tab menu (Escape keeps the old
// name), Save As suggesting a renamed tab's name, then a quit that asks nothing and a relaunch on the same profile that
// reopens every tab in order, with its text, unsaved state and name, the active one active, a clean file read again from
// disk, the editor groups as they were, and no Recover dialog; a renderer crash after a restore reopens it, and a Windows
// session end keeps the tabs. Native message boxes are stubbed in main and recorded; files live under artifacts/.
import { closeMs, electron, expect, within } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { crashRenderer } from './fixtures/dialog-lifecycle.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { parseCalls } from './fixtures/call-log.mjs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { activeDocumentName, activeGroupEditorText, backendReady, caretStatus, cellPreview, connectDialogWindow, dockQueryPopoutBack, documentTab, documentTabs, editorDocumentKeys, editorGroups, editorGroupTabs, editorLines, editorSurface, editorTextbox, gridCell, menubar, outputPane, outputStatus, pinDocumentButton, queryStatus, quickInputBox, quickInputRows, resultGrid, selectOpenDocument, submitConnect, tabNameBox, tabShelfRows, toolbarButton, unsavedMark } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'hot-exit-profile-'))
const control = await mkdtemp(resolve('artifacts', 'hot-exit-control-'))
const folder = await mkdtemp(resolve('artifacts', 'hot-exit-documents-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, VARIA_TEST_HOT_EXIT: '1' }
delete env.ELECTRON_RUN_AS_NODE
const chromiumSandbox = process.getuid?.() !== 0
const orders = join(folder, 'orders.sql')
await writeFile(orders, 'SELECT 1 AS orders\n-- line 2\nSELECT 3 AS previous_orders')
const monthEnd = Array.from({ length: 160 }, (_, i) => i === 74 ? 'SELECT 2 AS month_end' : `-- line ${i + 1}`).join('\n')
let application, page
let phase = 'starting'
const failures = []
const watchdog = setTimeout(() => { console.error(`Hot exit suite exceeded its time limit while ${phase}.`); application?.process()?.kill(); process.exit(1) }, 180_000)

/** Launches on the suite's profile, with main's message boxes recorded (and answered Cancel) and its Save dialog cancelled. */
async function launch(args, holdPath, waitForEditor = !holdPath) {
  phase = 'launching the workbench'
  application = await electron.launch({ args: ['.', ...args], env, chromiumSandbox })
  // Crash recovery can replace the BrowserWindow. Electron owns unload dialogs in every replacement too.
  application.context().on('dialog', () => {})
  application.context().on('weberror', error => failures.push(error.error().message))
  phase = 'configuring the launched workbench'
  await application.evaluate(({ dialog }, holdPath) => {
    const state = globalThis.variaHotExit = { prompts: [], saveDefaults: [], reloadAnswer: 1, crashAnswer: 1, savePath: '' }
    dialog.showMessageBox = async (_window, options) => {
      const prompt = options ?? _window
      state.prompts.push(prompt.message)
      if (prompt.title === 'Reload workbench' && state.holdConfirmation)
        await new Promise(resolve => { state.confirmReload = resolve })
      const response = prompt.title === 'Reload workbench' ? state.reloadAnswer
        : prompt.title === 'Workbench stopped' ? state.crashAnswer : prompt.cancelId ?? 2
      return { response, checkboxChecked: false }
    }
    dialog.showSaveDialog = async (_window, options) => {
      state.saveDefaults.push((options ?? _window).defaultPath)
      return { canceled: !state.savePath, filePath: state.savePath }
    }
    // Pause only the first read so a replacement can reopen it while the old read is still waiting.
    state.holdNextRead = path => {
      const fs = process.getBuiltinModule('node:fs/promises')
      const { syncBuiltinESMExports } = process.getBuiltinModule('node:module')
      const original = fs.open
      fs.open = async (file, ...args) => {
        if (file === path && !state.releaseRead) {
          await new Promise(resolve => { state.releaseRead = resolve })
        }
        return original(file, ...args)
      }
      syncBuiltinESMExports()
      state.restoreOpen = () => { fs.open = original; syncBuiltinESMExports(); state.releaseRead?.() }
    }
    if (holdPath) {
      state.crashAnswer = 0
      state.holdNextRead(holdPath)
    }
  }, holdPath)
  page = await application.firstWindow()
  phase = 'waiting for the launched workbench'
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  if (waitForEditor) await expect(page.locator('.monaco-editor[role=code]').first()).toBeVisible({ timeout: 30000 })
}
async function quit(reason) {
  phase = reason
  const exited = new Promise(done => application.process().once('exit', done))
  await within((async () => {
    // Let the inspector reply before a fast quit can end its main-process connection.
    await application.evaluate(({ app }) => { setImmediate(() => app.quit()) })
    await exited
  })(), closeMs, () => { throw new Error(`The workbench did not quit within ${closeMs / 1000} s while ${reason}.`) })
}
const tabNames = () => documentTabs(page).getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
// Monaco draws spaces as no-break spaces.
const groupNames = index => editorGroupTabs(editorGroups(page).nth(index)).evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
const text = async () => (await activeGroupEditorText(page)).replaceAll('\u00a0', ' ')
const prompts = () => application.evaluate(() => globalThis.variaHotExit.prompts)
const typeInNew = async text => {
  await toolbarButton(page, 'New Query').click()
  await editorTextbox(page).focus()
  await page.keyboard.insertText(text)
}
// Keyboard access also reaches tabs in shelf overflow on Windows CI's small display.
const tabMenuItem = async (tab, name) => {
  await documentTab(page, tab).focus()
  await expect(documentTab(page, tab)).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(documentTab(page, tab)).toHaveAttribute('data-menu-target', '')
  await page.getByRole('menuitem', { name, exact: true }).click()
  if (name === 'Rename Tab…') {
    await expect(tabNameBox(page)).toBeFocused()
    await expect(tabNameBox(page)).toHaveValue(tab)
  }
}

const holdNextRead = path => application.evaluate((_electron, path) => globalThis.variaHotExit.holdNextRead(path), path)
const waitForRead = () => expect.poll(() => application.evaluate(() => !!globalThis.variaHotExit.releaseRead)).toBe(true)
const releaseRead = () => application.evaluate(() => globalThis.variaHotExit.restoreOpen())
// Playwright's Page stays attached to a crashed renderer. Read the current renderer through main.
// A dead window can retain an unanswered script while main's grace period replaces it. Retry with the current window.
const recoveredPins = () => within(application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.executeJavaScript(`({
  pins: Array.from(document.querySelectorAll('[data-tab-id][data-pinned]'), tab => tab.closest('[role=tab]')?.getAttribute('aria-label')),
  active: document.querySelector('[role=tablist][aria-label="Query documents"] [role=tab][aria-selected=true]')?.getAttribute('aria-label'),
  text: document.querySelector('.monaco-editor .view-lines')?.textContent
})`).catch(() => undefined)), 1000)
async function crashWhileRestoringPins(replaceWindow = false) {
  phase = 'waiting for the held restore read'
  await waitForRead()
  expect(await tabNames()).toEqual([])
  // Force the supported grace-period path even when Chromium reports the crash immediately on this platform.
  const previousWindow = replaceWindow ? await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.webContents.isCrashed = () => false
    return window.id
  }) : undefined
  phase = 'crashing the renderer during restore'
  await crashRenderer(application)
  phase = 'waiting for the restored pins after a crash'
  await expect.poll(prompts, { timeout: 30000 }).toContain('The workbench stopped unexpectedly.')
  await expect.poll(recoveredPins, { timeout: 30000 }).toMatchObject({
    pins: ['Totals', 'Orders report', 'large-pin.xml'], active: 'Totals', text: expect.stringContaining('before_renderer_crash')
  })
  if (previousWindow !== undefined) expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id)).not.toBe(previousWindow)
}

try {
  await launch([orders])
  await expect(documentTab(page, 'orders.sql')).toBeVisible()
  expect(await tabNames()).toEqual(['SQLQuery1.sql', 'orders.sql'])

  // F2 on the focused tab renames it in place; Enter keeps the name and focus returns to the tab.
  await typeInNew(monthEnd)
  await documentTab(page, 'SQLQuery2.sql').focus()
  await page.keyboard.press('F2')
  await expect(tabNameBox(page)).toBeFocused()
  await expect(tabNameBox(page)).toHaveValue('SQLQuery2.sql')
  await page.keyboard.insertText('Month end')
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'Month end')).toBeFocused()
  await expect(tabNameBox(page)).toHaveCount(0)
  // A double-click renames too. The tooltip keeps the original name below the new one.
  await typeInNew('SELECT 3 AS totals')
  await documentTab(page, 'SQLQuery3.sql').dblclick()
  await page.keyboard.insertText('Totals')
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'Totals')).toHaveAttribute('title', 'Totals\nSQLQuery3.sql (unsaved changes)')
  await expect(documentTab(page, 'Totals')).toBeFocused()
  // The tab menu's Rename Tab…; Escape keeps the old name, and so does an empty one, which takes a rename away.
  await tabMenuItem('SQLQuery1.sql', 'Rename Tab…')
  await page.keyboard.insertText('Ignored')
  await page.keyboard.press('Escape')
  await expect(documentTab(page, 'SQLQuery1.sql')).toBeVisible()
  await tabMenuItem('SQLQuery1.sql', 'Rename Tab…')
  await page.keyboard.insertText('Welcome')
  await page.keyboard.press('Enter')
  // Wait for the rename to land: opening the next tab's menu while this name box is still open renamed the wrong tab on CI.
  await expect(documentTab(page, 'Welcome')).toBeVisible()
  await expect(documentTab(page, 'Welcome')).toBeFocused()
  await expect(tabNameBox(page)).toHaveCount(0)
  await tabMenuItem('orders.sql', 'Rename Tab…')
  await page.keyboard.insertText('Orders report')
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'Orders report')).toHaveAttribute('title', `Orders report\n${orders}`)
  await expect(documentTab(page, 'Orders report')).toBeFocused()
  expect(await tabNames()).toEqual(['Welcome', 'Orders report', 'Month end', 'Totals'])
  console.log('Hot exit checks: Rename Tab by F2, a double-click and the tab menu, Escape keeping the old name.')

  // Save As suggests a renamed tab's name, beside its file when it has one.
  await tabMenuItem('Month end', 'Save As…')
  await tabMenuItem('Orders report', 'Save As…')
  await expect.poll(() => application.evaluate(() => globalThis.variaHotExit.saveDefaults.map(path => path.split(/[\\/]/).at(-1)))).toEqual(['Month end.sql', 'Orders report.sql'])
  expect((await application.evaluate(() => globalThis.variaHotExit.saveDefaults))[1]).toBe(join(folder, 'Orders report.sql'))
  // The single group's requested stack height survives pinning and a split, even when fewer tabs temporarily fit one row.
  await resizeContent(application, page, 1024, 960)
  await tabMenuItem('Welcome', 'Increase Tab Stack Height')
  await expect.poll(() => tabShelfRows(editorGroups(page).first())).toBe('2')

  // Totals moves first, and Month end is the active tab as the app quits; nothing asks to save.
  await selectOpenDocument(page, 'Totals')
  for (let step = 0; step < 3; step++) await page.keyboard.press('Control+Shift+PageUp')
  await selectOpenDocument(page, 'Month end')
  await documentTab(page, 'Month end').focus()
  await pinDocumentButton(page, 'Totals').click()
  await expect(documentTab(page, 'Totals')).toBeFocused()
  expect(await activeDocumentName(page)).toBe('Month end')
  await page.keyboard.press('F2')
  await expect(tabNameBox(page)).toHaveValue('Totals')
  await page.keyboard.press('Escape')
  await expect(tabNameBox(page)).toHaveCount(0)
  expect(await tabNames()).toEqual(['Totals', 'Welcome', 'Orders report', 'Month end'])
  // Two editor groups: Orders report splits to the right (Ctrl+\), and Month end follows it (Ctrl+Alt+Right).
  await selectOpenDocument(page, 'Orders report')
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  await selectOpenDocument(page, 'Month end')
  await page.keyboard.press('Control+Alt+ArrowRight')
  await expect.poll(() => groupNames(1)).toEqual(['Orders report', 'Month end'])
  expect(await groupNames(0)).toEqual(['Totals', 'Welcome'])
  expect(await activeDocumentName(page)).toBe('Month end')
  await tabMenuItem('Orders report', 'Increase Tab Stack Height')
  await expect.poll(() => tabShelfRows(editorGroups(page).nth(1))).toBe('2')
  const right = () => editorGroups(page).nth(1)
  // Monaco reuses rows out of DOM order. Read the topmost line that intersects the actual viewport.
  const firstLine = async () => editorLines(right()).evaluateAll((lines, box) => {
    const first = lines.map(line => ({ text: line.textContent, rect: line.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom > box.y && rect.top < box.y + box.height)
      .sort((a, b) => a.rect.top - b.rect.top)[0]
    return Number(first?.text.match(/\d+$/)?.[0])
  }, await editorSurface(right()).boundingBox())
  await selectOpenDocument(page, 'Orders report')
  await editorTextbox(right()).focus()
  await page.keyboard.press(editorDocumentKeys.bottom)
  await expect(caretStatus(page)).toHaveAccessibleName(/^Line 3, column 28,/)
  await selectOpenDocument(page, 'Month end')
  await editorTextbox(right()).focus()
  await page.keyboard.press('Control+G')
  const goTo = page.getByRole('dialog', { name: 'Go To Line', exact: true })
  await expect(goTo).toBeVisible()
  await page.keyboard.type('75')
  await page.keyboard.press('Enter')
  await expect(editorTextbox(right())).toBeFocused()
  await page.keyboard.press('End')
  await expect(caretStatus(page)).toHaveAccessibleName(/^Line 75, column 22,/)
  await expect.poll(text).toContain('SELECT 2 AS month_end')
  // Move the viewport independently of the caret. Simply centering the saved caret must fail this check.
  const centered = await firstLine()
  expect(centered).toBeGreaterThan(1)
  for (let i = 0; i < 5; i++) await page.keyboard.press(process.platform === 'darwin' ? 'Control+PageDown' : 'Control+ArrowDown')
  await expect.poll(firstLine).toBe(centered + 5)
  await expect(caretStatus(page)).toHaveAccessibleName(/^Line 75, column 22,/)
  await quit('keeping the original tabs')
  const kept = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(kept.documents.map(document => [document.name, document.baseName, document.dirty, document.text])).toEqual([
    ['Totals', 'SQLQuery3.sql', true, 'SELECT 3 AS totals'], ['Welcome', 'SQLQuery1.sql', false, expect.stringContaining('@@SERVERNAME')],
    ['Orders report', 'orders.sql', false, undefined], ['Month end', 'SQLQuery2.sql', true, monthEnd.replaceAll('\n', kept.documents[3].eol === 'crlf' ? '\r\n' : '\n')]
  ])
  expect(kept.documents[2].path).toBe(orders)
  expect(kept.documents[0].pinned).toBe(true)
  expect(kept.activeIndex).toBe(3)
  expect(kept.groups.root.children.map(group => group.views)).toEqual([[0, 1], [2, 3]])
  expect(kept.groups.activeGroup).toBe(1)
  expect(kept.groups.root.children.map(group => group.tabRows)).toEqual([{ pinned: 1, unpinned: 2 }, { pinned: 1, unpinned: 2 }])
  console.log('Hot exit checks: a quit asks nothing and keeps the tabs, in order, with their text and names.')

  // Changed on disk meanwhile: a clean file reopens with what is there now.
  await writeFile(orders, 'SELECT 2 AS orders')
  await launch([])
  await expect.poll(tabNames).toEqual(['Totals', 'Welcome', 'Orders report', 'Month end'])
  await expect(pinDocumentButton(page, 'Totals', true)).toBeVisible()
  expect(await activeDocumentName(page)).toBe('Month end')
  await expect(editorGroups(page)).toHaveCount(2)
  expect(await groupNames(0)).toEqual(['Totals', 'Welcome'])
  expect(await groupNames(1)).toEqual(['Orders report', 'Month end'])
  await resizeContent(application, page, 1024, 960)
  await expect.poll(() => tabShelfRows(editorGroups(page).nth(1))).toBe('2')
  await expect(caretStatus(page)).toHaveAccessibleName(/^Line 75, column 22,/)
  await expect.poll(firstLine).toBe(centered + 5)
  await expect.poll(text).toContain('SELECT 2 AS month_end')
  // The restored query has the keyboard: nothing was clicked.
  await expect(editorTextbox(editorGroups(page).nth(1))).toBeFocused()
  await page.keyboard.type('99')
  await expect.poll(text).toContain('month_end99')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await expect.poll(text).not.toContain('month_end99')
  await expect(unsavedMark(documentTab(page, 'Month end'))).toBeVisible()
  await expect(unsavedMark(documentTab(page, 'Totals'))).toBeVisible()
  await expect(unsavedMark(documentTab(page, 'Welcome'))).toHaveCount(0)
  await selectOpenDocument(page, 'Orders report')
  await expect.poll(text).toContain('SELECT 2 AS orders')
  await expect(caretStatus(page)).toHaveAccessibleName(/^Line 1, column 19,/)
  await expect(unsavedMark(documentTab(page, 'Orders report'))).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Recover Unsaved Documents', exact: true })).toHaveCount(0)
  // New queries are numbered after the reopened ones.
  await toolbarButton(page, 'New Query').click()
  expect(await activeDocumentName(page)).toBe('SQLQuery4.sql')
  console.log('Hot exit checks: a relaunch reopens every tab in order, with its text, unsaved state and name, in its editor group, and no Recover dialog.')

  expect(await prompts()).toEqual([])

  // Multi-orientation splits and Move to Next Group survive a relaunch, legacy floating groups fold into the grid on
  // load without error, and Join All Editor Groups collapses them into one group.
  await tabMenuItem('Month end', 'Split Down')
  await tabMenuItem('SQLQuery4.sql', 'Split Right')
  await documentTab(page, 'Welcome').focus()
  await page.keyboard.press('Control+Alt+ArrowRight')
  await expect(editorGroups(page)).toHaveCount(4)
  await quit('keeping the multi-split groups')
  const splitGroups = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8')).groups
  expect(splitGroups.floating).toBeUndefined()
  const leafCounts = node => node.type === 'leaf' ? [node.views.length] : node.children.flatMap(leafCounts)
  expect(leafCounts(splitGroups.root).sort()).toEqual([1, 1, 1, 2])
  await launch([])
  await expect(editorGroups(page)).toHaveCount(4)
  await expect(page.getByText('The editor groups could not be restored', { exact: false })).toHaveCount(0)
  expect((await tabNames()).sort()).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Totals', 'Welcome'])
  await quit('preparing legacy floating groups migration check')
  const legacyPath = workbenchProfile(profile, 'WorkbenchSession', 'session.json')
  const legacySession = JSON.parse(await readFile(legacyPath, 'utf8'))
  legacySession.groups = {
    root: { type: 'branch', children: [] },
    orientation: 'HORIZONTAL',
    width: 800,
    height: 500,
    floating: [
      { root: { type: 'leaf', views: [0], active: 0 }, position: { left: 20, top: 20, width: 320, height: 220 } },
      { root: { type: 'leaf', views: [1, 2, 3, 4], active: 4 }, position: { left: 80, top: 60, width: 360, height: 240 } }
    ],
    activeGroup: 1
  }
  await writeFile(legacyPath, JSON.stringify(legacySession))
  await launch([])
  await expect(editorGroups(page)).toHaveCount(2)
  await expect(page.locator('.dv-floating-titlebar')).toHaveCount(0)
  await expect(page.getByText('The editor groups could not be restored', { exact: false })).toHaveCount(0)
  expect(await groupNames(0)).toEqual(['Totals'])
  expect((await groupNames(1)).sort()).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Welcome'])
  await page.keyboard.press('F1')
  await quickInputBox(page).fill('>Join All Editor Groups')
  await expect(quickInputRows(page).filter({ hasText: 'Join All Editor Groups' })).toBeVisible()
  await quickInputBox(page).press('Enter')
  await expect(editorGroups(page)).toHaveCount(1)
  expect((await tabNames())[0]).toBe('Totals')
  await resizeContent(application, page, 1024, 960)
  if (await tabShelfRows(editorGroups(page).first()) === '1') await tabMenuItem('Welcome', 'Increase Tab Stack Height')
  await expect.poll(() => tabShelfRows(editorGroups(page).first())).toBe('2')
  console.log('Hot exit checks: multi-split editor groups and legacy floating groups survive or fold on relaunch, and joining them leaves one group.')

  // OS query popout windows (full Dockview split trees + bounds) survive Quit + relaunch, Reload Window,
  // off-screen monitor-unplug fallback into Main Window, and all-popped-out restarts (0 groups in Main).
  const openQueryPopout = async trigger => {
    const opened = application.waitForEvent('window', { timeout: 30000 })
    opened.catch(() => {})
    await trigger()
    const win = await opened
    await expect(win.locator('[data-query-popout] .monaco-editor[role=code]').first()).toBeVisible({ timeout: 30000 })
    return win
  }
  const popoutTabNames = win => documentTabs(win).getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label')))
  const queryPopout = await openQueryPopout(() => tabMenuItem('Month end', 'Move into New Window'))
  // Move SQLQuery4.sql into the popout via Move to Next Group and split it inside the popout.
  await selectOpenDocument(page, 'SQLQuery4.sql')
  await page.keyboard.press('Control+Alt+ArrowRight')
  await expect(documentTab(queryPopout, 'SQLQuery4.sql')).toBeVisible()
  await documentTab(queryPopout, 'SQLQuery4.sql').focus()
  await queryPopout.keyboard.press('Control+\\')
  await expect(editorGroups(queryPopout)).toHaveCount(2)
  await queryPopout.keyboard.press('Control+r')
  await expect(outputPane(queryPopout)).toBeVisible()
  // Move the OS query popout window so pollPopouts() / windowBounds() records its new position (async-safe on Xvfb/X11).
  const beforeScreen = await queryPopout.evaluate(() => ({ x: window.screenX, y: window.screenY }))
  await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'about:blank')
    const [x, y] = win.getPosition()
    win.setPosition(x + 24, y + 18)
  })
  await expect.poll(
    () => queryPopout.evaluate(prev => Math.abs(window.screenX - prev.x) >= 12 || Math.abs(window.screenY - prev.y) >= 12, beforeScreen),
    { timeout: 10000 }
  ).toBe(true)
  const movedPos = await queryPopout.evaluate(() => ({ x: window.screenX, y: window.screenY, width: innerWidth, height: innerHeight }))
  await quit('keeping OS query popout split tree')
  const popoutSession = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(popoutSession.groups.windows).toHaveLength(1)
  expect(popoutSession.groups.windows[0].root.children).toHaveLength(2)
  expect(Math.abs(popoutSession.groups.windows[0].bounds.x - movedPos.x)).toBeLessThanOrEqual(4)
  expect(Math.abs(popoutSession.groups.windows[0].bounds.y - movedPos.y)).toBeLessThanOrEqual(4)

  await launch([])
  await expect.poll(() => application.windows().length, { timeout: 30000 }).toBe(2)
  const restoredPopout = application.windows().find(other => other !== page)
  await expect(editorGroups(restoredPopout)).toHaveCount(2, { timeout: 30000 })
  // It opens at the size it was closed with: hiding its menu bar adds no height.
  const popoutSize = popout => popout.evaluate(() => [innerWidth, innerHeight])
  await expect.poll(() => popoutSize(restoredPopout)).toEqual([movedPos.width, movedPos.height])
  await expect(outputPane(editorGroups(restoredPopout))).toHaveCount(0)
  expect((await popoutTabNames(restoredPopout)).sort()).toEqual(['Month end', 'SQLQuery4.sql'])
  expect((await tabNames()).sort()).toEqual(['Orders report', 'Totals', 'Welcome'])
  await expect(page.getByText('The editor groups could not be restored', { exact: false })).toHaveCount(0)

  // Reload Window also preserves the open OS query popout window and its internal split groups.
  await application.evaluate(() => { globalThis.variaHotExit.reloadAnswer = 0 })
  const popoutReloaded = page.waitForEvent('domcontentloaded')
  const reopenedPopout = application.waitForEvent('window', { timeout: 30000 })
  reopenedPopout.catch(() => {})
  await page.keyboard.press('F1')
  await quickInputBox(page).fill('>Reload Window')
  await expect(quickInputRows(page).filter({ hasText: 'Reload Window' })).toBeVisible()
  await quickInputBox(page).press('Enter')
  await popoutReloaded
  await expect.poll(() => restoredPopout.isClosed(), { timeout: 30000 }).toBe(true)
  const reloadedPopout = await reopenedPopout
  expect(reloadedPopout).not.toBe(restoredPopout)
  await expect(editorGroups(reloadedPopout)).toHaveCount(2, { timeout: 30000 })
  await expect.poll(() => popoutSize(reloadedPopout)).toEqual([movedPos.width, movedPos.height])
  await expect(outputPane(editorGroups(reloadedPopout))).toHaveCount(0)
  expect((await popoutTabNames(reloadedPopout)).sort()).toEqual(['Month end', 'SQLQuery4.sql'])
  expect((await tabNames()).sort()).toEqual(['Orders report', 'Totals', 'Welcome'])
  await application.evaluate(() => { globalThis.variaHotExit.reloadAnswer = 1; globalThis.variaHotExit.prompts.length = 0 })

  // Off-screen monitor-unplug fallback: a persisted OS query window outside all displays docks its tabs into Main Window.
  await quit('preparing off-screen OS query popout fallback')
  const offScreenPath = workbenchProfile(profile, 'WorkbenchSession', 'session.json')
  const offScreenSession = JSON.parse(await readFile(offScreenPath, 'utf8'))
  offScreenSession.groups.windows[0].bounds = { x: -30000, y: -30000, width: 760, height: 560 }
  await writeFile(offScreenPath, JSON.stringify(offScreenSession))
  await launch([])
  await expect.poll(() => (tabNames().then(names => names.sort()))).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Totals', 'Welcome'])
  expect(application.windows()).toHaveLength(1)
  await expect(page.getByText('The editor groups could not be restored', { exact: false })).toHaveCount(0)

  // All-popped-out restart: moving all tabs into an OS query window leaves 0 groups in Main and restores cleanly.
  const allPoppedOut = await openQueryPopout(() => tabMenuItem('Totals', 'Move into New Window'))
  for (const name of ['Welcome', 'Orders report', 'Month end', 'SQLQuery4.sql']) {
    await selectOpenDocument(page, name)
    await page.keyboard.press('Control+Alt+ArrowRight')
    await expect(documentTab(allPoppedOut, name)).toBeVisible()
  }
  await expect(page.getByText('All open queries are in separate windows')).toBeVisible()
  expect((await popoutTabNames(allPoppedOut)).sort()).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Totals', 'Welcome'])
  await quit('keeping all-popped-out layout')
  const allPoppedJson = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(allPoppedJson.groups.root.children).toEqual([])
  expect(allPoppedJson.groups.windows).toHaveLength(1)
  await launch([], undefined, false)
  await expect.poll(() => application.windows().length, { timeout: 30000 }).toBe(2)
  const restoredAllPopped = application.windows().find(other => other !== page)
  await expect(restoredAllPopped.locator('[data-query-popout] .monaco-editor[role=code]').first()).toBeVisible({ timeout: 30000 })
  await expect(page.getByText('All open queries are in separate windows')).toBeVisible()
  expect((await popoutTabNames(restoredAllPopped)).sort()).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Totals', 'Welcome'])
  await expect(page.getByText('The editor groups could not be restored', { exact: false })).toHaveCount(0)
  await dockQueryPopoutBack(restoredAllPopped)
  await expect.poll(() => application.windows().length, { timeout: 30000 }).toBe(1)
  await expect(page.locator('.monaco-editor[role=code]').first()).toBeVisible({ timeout: 30000 })
  await expect.poll(() => tabNames().then(names => names.sort())).toEqual(['Month end', 'Orders report', 'SQLQuery4.sql', 'Totals', 'Welcome'])
  await resizeContent(application, page, 1024, 960)
  console.log('Hot exit checks: OS query popout split trees, bounds, Reload Window, off-screen fallback, and all-popped-out restart all work.')

  // A canceled reload leaves the page intact. With startup restore On, an accepted reload reopens all eligible tabs.
  await selectOpenDocument(page, 'Orders report')
  await pinDocumentButton(page, 'Orders report').click()
  await expect(pinDocumentButton(page, 'Orders report', true)).toBeVisible()
  await page.evaluate(() => window.__variaRecovery.flush())
  const reload = async () => {
    await page.keyboard.press('F1')
    await quickInputBox(page).fill('>Reload Window')
    await expect(quickInputRows(page).filter({ hasText: 'Reload Window' })).toBeVisible()
    await quickInputBox(page).press('Enter')
  }
  await reload()
  await expect.poll(prompts).toEqual(['Reload Varia SQL Manager?'])
  expect((await tabNames()).slice(0, 2)).toEqual(['Totals', 'Orders report'])
  expect((await tabNames()).slice(2).sort()).toEqual(['Month end', 'SQLQuery4.sql', 'Welcome'])
  // Reuse two clean fixture tabs so the single group needs two pinned rows at the normal minimum window width.
  for (const name of ['Welcome', 'SQLQuery4.sql']) {
    await selectOpenDocument(page, name)
    await documentTab(page, name).focus()
    await pinDocumentButton(page, name).click()
    await expect(pinDocumentButton(page, name, true)).toBeVisible()
    await expect(documentTab(page, name)).toBeFocused()
  }
  await tabMenuItem('Totals', 'Increase Tab Stack Height')
  await expect.poll(() => tabShelfRows(editorGroups(page).first(), true)).toBe('2')
  await page.evaluate(() => window.__variaRecovery.flush())
  // Hold the saved pin's read so the replacement page can issue another reload during the all-tab restore.
  await application.evaluate(() => {
    globalThis.variaHotExit.reloadAnswer = 0
    globalThis.variaHotExit.holdConfirmation = true
  })
  await holdNextRead(orders)
  try {
    const reloaded = page.waitForEvent('domcontentloaded')
    await reload()
    await expect.poll(() => application.evaluate(() => !!globalThis.variaHotExit.confirmReload)).toBe(true)
    // The first unload has reached the confirmation. A change now must reach the second unload's checkpoint.
    await selectOpenDocument(page, 'Totals')
    await editorTextbox(page).focus()
    await page.keyboard.press(editorDocumentKeys.bottom)
    await page.keyboard.insertText('\nSELECT 33 AS before_reload_confirmation')
    await expect.poll(text).toContain('SELECT 33 AS before_reload_confirmation')
    await page.evaluate(() => window.__variaRecovery.flush())
    await selectOpenDocument(page, 'Orders report')
    await application.evaluate(() => {
      globalThis.variaHotExit.holdConfirmation = false
      globalThis.variaHotExit.confirmReload()
    })
    await reloaded
    await waitForRead()
    expect(await tabNames()).toEqual([])
    await reload()
    await expect(page.getByRole('alert').filter({ hasText: 'Wait for the current document operation to finish before reloading.' })).toBeVisible()
    expect(await page.evaluate(() => window.varia.runRole('reload'))).toMatchObject({
      ok: false, error: 'Wait for the saved tabs to reopen before reloading.'
    })
  } finally {
    await application.evaluate(() => {
      globalThis.variaHotExit.holdConfirmation = false
      globalThis.variaHotExit.confirmReload?.()
    })
    await releaseRead()
  }
  const reloadedNames = ['Totals', 'Orders report', 'Welcome', 'SQLQuery4.sql', 'Month end']
  await expect.poll(tabNames).toEqual(reloadedNames)
  await expect(editorGroups(page)).toHaveCount(1)
  expect(await groupNames(0)).toEqual(reloadedNames)
  expect(await activeDocumentName(page)).toBe('Orders report')
  const recover = page.getByRole('dialog', { name: 'Recover Unsaved Documents', exact: true })
  expect(await page.evaluate(() => window.varia.listRecovery())).toMatchObject({ ok: true, value: [] })
  await expect(recover).toHaveCount(0)
  await expect.poll(() => tabShelfRows(editorGroups(page).first(), true)).toBe('2')
  for (const name of ['Totals', 'Orders report', 'Welcome', 'SQLQuery4.sql']) await expect(pinDocumentButton(page, name, true)).toBeVisible()
  await selectOpenDocument(page, 'Month end')
  await expect.poll(text).toContain('SELECT 2 AS month_end')
  await expect(unsavedMark(documentTab(page, 'Month end'))).toBeVisible()
  await expect(pinDocumentButton(page, 'Month end')).toBeVisible()
  await expect(documentTab(page, 'Month end')).toHaveCount(1)
  for (const name of ['Welcome', 'SQLQuery4.sql']) {
    await pinDocumentButton(page, name, true).click()
    await tabMenuItem(name, 'Close')
  }
  await expect.poll(tabNames).toEqual(['Totals', 'Orders report', 'Month end'])
  await selectOpenDocument(page, 'Orders report')
  expect(await activeDocumentName(page)).toBe('Orders report')
  await expect.poll(text).toContain('SELECT 2 AS orders')
  await selectOpenDocument(page, 'Totals')
  await expect.poll(text).toContain('SELECT 3 AS totals')
  await expect.poll(text).toContain('SELECT 33 AS before_reload_confirmation')
  await expect(unsavedMark(documentTab(page, 'Totals'))).toBeVisible()
  console.log('Hot exit checks: canceling Reload Window keeps the page; all eligible tabs, groups and active state survive acceptance; edits before confirmation survive; and a second reload cannot replace an unfinished restore.')

  expect(await page.evaluate(() => window.varia.updateSettings({
    'environment.documents.hotExit': false, 'environment.documents.detectExternalChanges': true
  }))).toMatchObject({ ok: true })
  await selectOpenDocument(page, 'Orders report')
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 4 AS pinned_orders')
  await expect(unsavedMark(documentTab(page, 'Orders report'))).toBeVisible()

  // The value editor can save multibyte XML above the SQL file limit. A path-only pin must reopen it with its own limit.
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connect } = await connectDialogWindow(application)
  await connect.getByLabel('Server Name', { exact: true }).fill('hot-exit-test')
  await connect.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await connect.getByLabel('Trust server certificate', { exact: true }).check()
  await submitConnect(connectWin, connect)
  await typeInNew('SELECT 1 -- FOR_XML_FIXTURE')
  await page.keyboard.press('F5')
  await expect(outputStatus(page)).toContainText(/^Completed/)
  await gridCell(resultGrid(page), 0, 0).click()
  await expect(cellPreview(page)).toBeVisible()
  await cellPreview(page).getByRole('button', { name: 'Open Value in New Tab', exact: true }).click()
  await expect(queryStatus(page)).toHaveText('XML document')
  await expect(outputPane(page)).toHaveCount(0)
  const xmlPath = join(folder, 'large-pin.xml')
  const xml = '<pinnedRoot>\r\n' + ('  <row>' + '\u6f22'.repeat(600) + '</row>\r\n').repeat(2830) + '</pinnedRoot>'
  await application.evaluate(({ clipboard }, { xml, xmlPath }) => {
    clipboard.writeText(xml)
    globalThis.variaHotExit.savePath = xmlPath
  }, { xml, xmlPath })
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+V')
  await expect(unsavedMark(documentTab(page, /\.xml$/))).toBeVisible()
  await page.keyboard.press('Control+S')
  await expect(documentTab(page, 'large-pin.xml')).toBeVisible()
  expect((await stat(xmlPath)).size).toBeGreaterThan(5_000_000)
  await pinDocumentButton(page, 'large-pin.xml').click()
  // Close the unpinned test query without saving it. The close stub chooses Don't Save for a query prompt below.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await quit('keeping the pinned tabs')
  const pinnedRecord = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(pinnedRecord.documents.map(tab => tab.name)).toEqual(['Totals', 'Orders report', 'large-pin.xml'])
  expect(pinnedRecord.documents[1]).toMatchObject({
    path: orders, dirty: true, text: 'SELECT 4 AS pinned_orders', fileSha256: expect.stringMatching(/^[0-9a-f]{64}$/)
  })
  expect(pinnedRecord.documents[2]).toMatchObject({ kind: 'xml', path: xmlPath, dirty: false, pinned: true })
  expect(pinnedRecord.documents[2].text).toBeUndefined()
  const externalOrders = 'SELECT 5 AS external_orders'
  await writeFile(orders, externalOrders)
  await launch([])
  await expect(pinDocumentButton(page, 'large-pin.xml', true)).toBeVisible()
  expect(await activeDocumentName(page)).toBe('large-pin.xml')
  await expect(queryStatus(page)).toHaveText('XML document')
  await expect.poll(text).toContain('<pinnedRoot>')
  console.log('Hot exit checks: a saved XML pin above 5 MB reopens with startup restore off.')

  const recoverAgain = page.getByRole('dialog', { name: 'Recover Unsaved Documents', exact: true })
  expect(await page.evaluate(() => window.varia.listRecovery())).toMatchObject({ ok: true, value: [] })
  await expect(recoverAgain).toHaveCount(0)
  await expect.poll(tabNames).toEqual(['Totals', 'Orders report', 'large-pin.xml'])
  await expect(documentTab(page, 'Month end')).toHaveCount(0)

  // Save from the restored dirty pin sees the disk change made while the app was closed.
  await selectOpenDocument(page, 'Orders report')
  await expect.poll(text).toContain('SELECT 4 AS pinned_orders')
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+S')
  await expect.poll(prompts).toContain(`The file ${orders} was changed outside Varia SQL Manager.`)
  expect(await readFile(orders, 'utf8')).toBe(externalOrders)
  await expect(unsavedMark(documentTab(page, 'Orders report'))).toBeVisible()
  console.log('Hot exit checks: saving a restored dirty pin warns about external changes, and Cancel leaves both versions intact.')

  // A quit during navigation must reach the replacement page after it reopens the pins.
  await application.evaluate(({ app, BrowserWindow }) => {
    globalThis.variaHotExit.reloadAnswer = 0
    BrowserWindow.getAllWindows()[0].webContents.once('did-start-navigation', () => app.quit())
  })
  phase = 'quitting during a pinned reload'
  const quitDuringReload = new Promise(done => application.process().once('exit', done))
  await menubar(page).getByRole('menuitem', { name: 'View', exact: true }).click()
  await page.getByRole('menu', { name: 'View', exact: true }).getByRole('menuitem', { name: 'Reload Window', exact: true }).click()
  await within(quitDuringReload, closeMs, () => { throw new Error('The workbench did not quit during the pinned reload.') })
  const afterReloadQuit = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(afterReloadQuit.documents).toEqual(pinnedRecord.documents)
  console.log('Hot exit checks: quitting during a pinned reload keeps the pins for the next start.')

  // Crash the replacement renderer before it acknowledges the checkpoint. The fresh text has no disk or recovery copy.
  await launch([])
  await expect.poll(tabNames).toEqual(['Totals', 'Orders report', 'large-pin.xml'])
  const recoverBeforeCrash = page.getByRole('dialog', { name: 'Recover Unsaved Documents', exact: true })
  await expect(recoverBeforeCrash).toHaveCount(0)
  expect(await page.evaluate(() => window.varia.updateSettings({ 'environment.autoRecover.enabled': false }))).toMatchObject({ ok: true })
  await selectOpenDocument(page, 'Totals')
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('SELECT 6 AS before_renderer_crash')
  await expect.poll(text).toContain('SELECT 6 AS before_renderer_crash')
  await application.evaluate(() => { globalThis.variaHotExit.reloadAnswer = 0; globalThis.variaHotExit.crashAnswer = 0 })
  await holdNextRead(xmlPath)
  try {
    const reloaded = page.waitForEvent('domcontentloaded')
    await reload()
    await reloaded
    await crashWhileRestoringPins(true)
  } finally {
    await releaseRead()
  }
  console.log('Hot exit checks: the crash dialog’s Reload retries an unfinished pin restore in a replacement window and keeps fresh unsaved text.')

  await quit('quitting after crash recovery')
  await launch([], xmlPath)
  try {
    await crashWhileRestoringPins()
  } finally {
    await releaseRead()
  }
  console.log('Hot exit checks: a crash during startup also retries the saved tabs on Reload.')

  // The page has acknowledged that restore, so previous.json is the only copy of its unsaved text (AutoRecover is off). A
  // crash now must reopen it on Reload, not leave it for the next close to delete.
  await expect.poll(recoveredPins, { timeout: 30000 }).toMatchObject({ pins: ['Totals', 'Orders report', 'large-pin.xml'] })
  // A round trip after the acknowledgement, which the page sent before its tabs drew.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('window.varia.listRecovery().then(() => true)'))
  // Restored tabs can draw before their background reconnect finishes. End the session while that open is still held.
  await mkdir(join(control, 'hold'), { recursive: true })
  await writeFile(join(control, 'hold', 'connections.connect'), '')
  const stopped = async () => (await prompts()).filter(prompt => prompt === 'The workbench stopped unexpectedly.').length
  const stoppedBefore = await stopped()
  await crashRenderer(application)
  await expect.poll(stopped, { timeout: 30000 }).toBe(stoppedBefore + 1)
  await expect.poll(recoveredPins, { timeout: 30000 }).toMatchObject({
    pins: ['Totals', 'Orders report', 'large-pin.xml'], text: expect.stringContaining('before_renderer_crash')
  })
  console.log('Hot exit checks: a crash after the restore was acknowledged reopens the restored tabs on Reload.')

  // Windows ends its session (shut down, restart, log off) without before-quit: main holds the end, the close keeps the
  // tabs, and the app quits so Windows can go on.
  await expect.poll(async () => {
    const generation = await application.evaluate(() => globalThis.__variaTest.state().generation)
    const calls = parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8'))
    return calls.some(call => call.generation === generation && call.method === 'connections.connect')
  }, { timeout: 10000 }).toBe(true)
  phase = 'ending the Windows session'
  const ended = new Promise(done => application.process().once('exit', done))
  expect(await application.evaluate(({ BrowserWindow }) => {
    let held = false
    BrowserWindow.getAllWindows()[0].emit('query-session-end', { reasons: ['shutdown'], preventDefault: () => { held = true } })
    return held
  })).toBe(true)
  await within(ended, closeMs, () => { throw new Error('The workbench did not quit at Windows session end.') })
  const atSessionEnd = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(atSessionEnd.documents.map(tab => tab.name)).toEqual(['Totals', 'Orders report', 'large-pin.xml'])
  expect(atSessionEnd.documents[0].text).toContain('before_renderer_crash')
  expect(atSessionEnd.workspace).toEqual(pinnedRecord.workspace)
  expect(atSessionEnd.workspace.targets).toEqual([expect.objectContaining({ inExplorer: true, resumeWanted: true })])
  console.log('Hot exit checks: a Windows session end cancels a pending startup reconnect, keeps its resume intent and open tabs, then quits.')
  expect(failures).toEqual([])
  console.log('Hot exit suite passed.')
} catch (error) {
  console.error(error)
  const state = application && await within(application.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) return { windows: 0 }
    const renderer = await window.webContents.executeJavaScript(`({
      alerts: Array.from(document.querySelectorAll('[role="alert"]'), node => node.textContent).filter(Boolean),
      pins: Array.from(document.querySelectorAll('[data-tab-id][data-pinned]'), tab => tab.closest('[role="tab"]')?.getAttribute('aria-label')),
      servers: Array.from(document.querySelectorAll('[data-explorer-tree] [role="treeitem"][aria-level="1"]'), node => node.getAttribute('aria-label'))
    })`)
    return { windowId: window.id, crashed: window.webContents.isCrashed(), backend: globalThis.__variaTest.state(), renderer }
  }).catch(() => undefined), 1000)
  console.error('Hot exit failure state:', { phase, state })
  const image = application && await within(application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.capturePage()
    .then(image => image.toPNG().toString('base64'))).catch(() => undefined), 1000)
  if (image) await writeFile(resolve('artifacts', 'hot-exit-failure.png'), Buffer.from(image, 'base64')).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await application?.close().catch(() => {})
  for (const directory of [profile, control, folder]) if (basename(directory).startsWith('hot-exit-')) await rm(directory, { recursive: true, force: true }).catch(() => {})
}
