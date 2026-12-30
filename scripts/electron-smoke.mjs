import { electron, expect } from './fixtures/smoke.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCalls } from './fixtures/call-log.mjs'
import { explorerLines, explorerRow, explorerTree } from './fixtures/explorer-tree.mjs'
import {
  activeDocument, anyResultGrid, resultIdOf, backendReady, closeDocumentButton, connectDialogWindow, documentTab, documentTabs, editorStatus, editorText as editorTextOf, emptyState, emptyStateIcon, emptyStateTitle, errorMessages,
  editorGroups, environmentPill, executingMark, explorerFooter, explorerToolbar, kindIcon, messageLines, messages, messagesStrip, openMenus, outputSash, outputStatus, outputView, paneMenuButton, part, primaryAction, queryBar, queryBarButton, queryConnection, queryDatabase, queryPlanButton, queryPlanMenu, queryPlanOption, queryServer,
  queryStatus, readOnlyMark, resultGrid, selectOpenDocument, statusChips, submitConnect, tabNameBox, toolbar, toolbarButton, unsavedMark, workspaceEmpty, expectEditorShown, editorTextbox } from './fixtures/ui.mjs'
import { enlargeOutput, pinStackedResults } from './fixtures/results-pane.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'electron-profile-'))
const crowdedQuery = join(profile, 'crowded-session.sql')
// The fake backend (tests/fixtures/backend.mjs, workbench mode) speaks protocol v2 through main's real pipeline and
// serves the SQL fixtures below as stored result pages; its control directory records calls and holds methods on cue.
const control = await mkdtemp(resolve('artifacts', 'electron-control-'))
await mkdir(join(control, 'hold'))
await mkdir(join(control, 'allow'))
await mkdir(join(control, 'extra'))
await writeFile(join(control, 'wide-session-ids'), '')
const calls = async () => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => ''))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const application = await electron.launch(launchOptions)
const artifact = name => resolve('artifacts', name)
await mkdir('artifacts', { recursive: true })
async function menu(id) {
  await application.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId)
    if (!item) throw new Error('Menu item missing: ' + itemId)
    item.click()
  }, id)
}
async function nativeKey(keyCode, modifiers = []) {
  await application.evaluate(({ BrowserWindow }, key) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    contents.sendInputEvent({ type: 'keyDown', ...key })
    contents.sendInputEvent({ type: 'keyUp', ...key })
  }, { keyCode, modifiers })
}
async function dialogs(settings) {
  await application.evaluate(({ dialog }, values) => {
    globalThis.variaDialogs = { ...globalThis.variaDialogs, ...values }
    globalThis.variaDialogs.prompts ??= []
    dialog.showSaveDialog = async () => {
      if (globalThis.variaDialogs.holdSave) await new Promise(resolve => { globalThis.variaReleaseSave = resolve })
      return { canceled: !globalThis.variaDialogs.savePath, filePath: globalThis.variaDialogs.savePath }
    }
    dialog.showOpenDialog = async () => ({ canceled: !globalThis.variaDialogs.openPaths?.length, filePaths: globalThis.variaDialogs.openPaths ?? [] })
    dialog.showMessageBox = async (_window, options) => {
      globalThis.variaDialogs.prompts.push(options.message)
      if (globalThis.variaDialogs.holdConfirm) await new Promise(resolve => { globalThis.variaReleaseConfirm = resolve })
      return { response: globalThis.variaDialogs.closeResponse ?? 2, checkboxChecked: false }
    }
  }, settings)
}
/** Opens a title-bar menu with the mouse and clicks one of its items, as a user would. */
async function chooseMenu(page, name, label) {
  const button = page.getByRole('menubar', { name: 'Application menu' }).getByRole('menuitem', { name, exact: true })
  await button.click()
  await page.getByRole('menu', { name, exact: true }).getByRole('menuitem', { name: label, exact: true }).click()
  await expect(openMenus(page)).toHaveCount(0)
  await expect(button).toHaveAttribute('aria-expanded', 'false')
}
try {
  const page = await application.firstWindow()
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  // These steps read the stacked results layout; scripts/grouped-results-smoke.mjs covers Tabs.
  await pinStackedResults(page)
  const health = await page.evaluate(() => window.varia.health())
  expect(health.ok).toBe(true)
  expect(health.value.protocolVersion).toBe(2)
  // Backend failures reach the renderer with their protocol v2 error code.
  expect(await page.evaluate(() => window.varia.databases(crypto.randomUUID()))).toEqual({ ok: false, error: 'Connect to a SQL Server first.', code: 'NOT_CONNECTED' })
  expect(await page.evaluate(() => ({ node: typeof window.require, process: typeof window.process, invoke: typeof window.varia.invoke, port: typeof window.varia.port, postMessage: typeof window.varia.postMessage }))).toEqual({ node: 'undefined', process: 'undefined', invoke: 'undefined', port: 'undefined', postMessage: 'undefined' })
  expect(await application.evaluate(({ app }) => app.commandLine.hasSwitch('no-sandbox'))).toBe(process.platform === 'linux' && !launchOptions.chromiumSandbox)
  // A download the page starts (here a click on an <a download> it made) is cancelled before Chromium's save flow writes anything.
  await application.evaluate(({ session }) => {
    globalThis.__variaDownloads = []
    session.defaultSession.on('will-download', event => { globalThis.__variaDownloads.push(event.defaultPrevented) })
  })
  await page.evaluate(() => {
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['probe'])), download: 'varia-download-probe.txt' })
    document.body.append(link)
    link.click()
    link.remove()
  })
  await expect.poll(() => application.evaluate(() => globalThis.__variaDownloads)).toEqual([true])
  // The page is app://varia/, never file:, so its script cannot read local files: not this suite's own profile, not main's
  // bundle by traversal. Its own assets still load, with a JavaScript type for module scripts and workers.
  expect(page.url()).toBe('app://varia/index.html')
  await writeFile(join(profile, 'probe.txt'), 'secret')
  const probe = pathToFileURL(join(profile, 'probe.txt')).href, localFile = pathToFileURL(resolve('package.json')).href
  expect(await page.evaluate(async ([file, other]) => {
    const fetched = async url => { try { const response = await fetch(url); return `read ${response.status} ${(await response.text()).length}` } catch (error) { return error.name } }
    const xhr = url => new Promise(resolve => { const request = new XMLHttpRequest(); try { request.open('GET', url); request.onload = () => resolve(`read ${request.responseText.length}`); request.onerror = () => resolve('error'); request.send() } catch (error) { resolve(error.name) } })
    const own = await fetch(document.querySelector('script[type=module]').src)
    return { fetch: await fetched(file), other: await fetched(other), xhr: await xhr(file), traversal: (await fetch('app://varia/..%2fmain%2findex.js')).status, own: [own.status, own.headers.get('content-type')] }
  }, [probe, localFile])).toEqual({ fetch: 'TypeError', other: 'TypeError', xhr: 'error', traversal: 404, own: [200, 'text/javascript; charset=utf-8'] })
  // The hidden smoke window draws at full rate (fixtures/smoke.mjs); at Chromium's hidden-window rate of one frame a second
  // every click waited two seconds for Playwright's stability check, and the suites took twice as long.
  const frameGap = await page.evaluate(() => new Promise(resolve => requestAnimationFrame(first => requestAnimationFrame(second => resolve(second - first)))))
  expect(frameGap, 'animation frames in the hidden smoke window').toBeLessThan(250)
  // The page's policy refuses inline scripts and eval, from main's header and from the built page's own <meta>; the
  // <meta> alone still refuses them in a session main's header hook does not reach. There, without main's preload, the
  // workbench cannot start, and its failure screen says so instead of a blank window.
  const policyProbe = `new Promise(resolve => {
    const violations = []
    document.addEventListener('securitypolicyviolation', event => violations.push(event.effectiveDirective))
    const script = document.createElement('script')
    script.textContent = 'window.variaInlineRan = true'
    document.head.append(script)
    let evalRefused = false
    try { eval('1') } catch (error) { evalRefused = error instanceof EvalError }
    setTimeout(() => resolve({ inlineRan: window.variaInlineRan === true, evalRefused, violations: [...new Set(violations)].sort(), meta: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null }), 300)
  })`
  const refused = { inlineRan: false, evalRefused: true, violations: ['script-src', 'script-src-elem'] }
  const workbenchPolicy = await application.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code), policyProbe)
  expect(workbenchPolicy).toMatchObject(refused)
  expect(workbenchPolicy.meta).toMatch(/^default-src 'self'; script-src 'self'; .*object-src 'none'; frame-src 'none'; base-uri 'none'$/)
  // Both probes serve the built page from app://varia/ in their own session, as main does, but with no header of their own.
  const metaOnly = await application.evaluate(async ({ app, BrowserWindow, net, session }, code) => {
    const { join } = process.getBuiltinModule('node:path'), { pathToFileURL } = process.getBuiltinModule('node:url')
    const probe = session.fromPartition('varia-policy-probe')
    probe.protocol.handle('app', request => net.fetch(pathToFileURL(join(app.getAppPath(), 'out/renderer', new URL(request.url).pathname)).href))
    const window = new BrowserWindow({ show: false, webPreferences: { session: probe, sandbox: true, contextIsolation: true } })
    try {
      await window.loadURL('app://varia/index.html')
      const heading = "document.getElementById('shell-failure-title')?.textContent ?? null"
      let failure = null
      for (let tries = 0; tries < 100 && !failure; tries++) failure = await window.webContents.executeJavaScript(heading) ?? await new Promise(resolve => setTimeout(resolve, 100, null))
      return { ...await window.webContents.executeJavaScript(code), failure, buttons: await window.webContents.executeJavaScript("[...document.querySelectorAll('main button')].map(button => button.textContent)") }
    } finally { window.destroy(); probe.protocol.unhandle('app') }
  }, policyProbe)
  expect(metaOnly).toMatchObject({ ...refused, meta: workbenchPolicy.meta, failure: 'Varia SQL Manager could not start.', buttons: ['Reload', 'Copy Details'] })
  // The page's own script loads the workbench as a separate chunk, so a chunk that cannot load (or a module that throws
  // while it loads) still gets the failure screen, styled: the stylesheet does not come with that chunk.
  const chunkLost = await application.evaluate(async ({ app, BrowserWindow, net, session }) => {
    const { join } = process.getBuiltinModule('node:path'), { pathToFileURL } = process.getBuiltinModule('node:url')
    const probe = session.fromPartition('varia-chunk-probe'), blocked = []
    probe.protocol.handle('app', request => {
      const path = new URL(request.url).pathname
      if (!/\/assets\/start-[^/]+\.js$/.test(path)) return net.fetch(pathToFileURL(join(app.getAppPath(), 'out/renderer', path)).href)
      blocked.push(request.url)
      return new Response('', { status: 404 })
    })
    const window = new BrowserWindow({ show: false, webPreferences: { session: probe, sandbox: true, contextIsolation: true } })
    try {
      await window.loadURL('app://varia/index.html')
      const heading = "document.getElementById('shell-failure-title')?.textContent ?? null"
      let failure = null
      for (let tries = 0; tries < 100 && !failure; tries++) failure = await window.webContents.executeJavaScript(heading) ?? await new Promise(resolve => setTimeout(resolve, 100, null))
      return { failure, blocked: blocked.length, ...await window.webContents.executeJavaScript(`({
        buttons: [...document.querySelectorAll('main button')].map(button => button.textContent),
        headingSize: document.getElementById('shell-failure-title') && getComputedStyle(document.getElementById('shell-failure-title')).fontSize,
        details: document.querySelector('main [aria-label="Details"]')?.textContent ?? ''
      })`) }
    } finally { window.destroy(); probe.protocol.unhandle('app') }
  })
  expect(chunkLost).toMatchObject({ failure: 'Varia SQL Manager could not start.', blocked: 1, buttons: ['Reload', 'Copy Details'], headingSize: '20px' })
  expect(chunkLost.details).toMatch(/dynamically imported module/)
  // A rendering fault anywhere in the workbench shows the failure screen instead of a blank window, and still reaches
  // this suite as a page error. Copy details copies the error with where it happened; Reload starts a new workbench.
  await page.evaluate(() => window.__variaTestShellFault())
  const shellFailure = page.getByRole('main', { name: 'The workbench stopped because of an error.', exact: true })
  await expect(shellFailure).toBeVisible()
  await expect(shellFailure.getByRole('alert')).toContainText('Reload starts the workbench again')
  await expect(shellFailure.getByRole('button', { name: 'Reload', exact: true })).toBeFocused()
  await expect.poll(() => failures).toEqual(['Workbench test fault.'])
  failures.length = 0
  expect(await page.evaluate(() => window.__variaFailures)).toEqual(['Workbench test fault.'])
  await shellFailure.getByRole('button', { name: 'Copy Details', exact: true }).click()
  await expect(shellFailure.getByRole('status')).toHaveText('Details copied.')
  expect(await application.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/Error: Workbench test fault\.[\s\S]*Component stack:/)
  await shellFailure.getByRole('button', { name: 'Reload', exact: true }).click()
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  await expect(shellFailure).toHaveCount(0)
  await expect(page.locator('.app-header')).toHaveCount(0)
  await expect(page.getByRole('menubar', { name: 'Application menu' })).toBeVisible()
  const chrome = await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    return { menuVisible: window.isMenuBarVisible(), menuAutoHide: window.isMenuBarAutoHide(), resizable: window.isResizable() }
  })
  expect(chrome).toEqual({ menuVisible: false, menuAutoHide: false, resizable: true })
  const titleBar = await page.evaluate(part => {
    const overlay = navigator.windowControlsOverlay
    const safe = overlay.getTitlebarAreaRect()
    const content = document.querySelector(part.titleBarContent)
    const rect = content.getBoundingClientRect()
    const header = document.querySelector(part.titleBar), toolbar = document.querySelector(part.toolbar), search = header.querySelector('button[aria-label="Search"]')
    return { nativeControls: overlay.visible, top: rect.top, right: rect.right, safeRight: safe.x + safe.width, drag: getComputedStyle(content).webkitAppRegion, menus: getComputedStyle(document.querySelector(part.menubar)).webkitAppRegion,
      toolbar: [header.contains(toolbar), getComputedStyle(toolbar).webkitAppRegion], search: getComputedStyle(search).webkitAppRegion, height: header.getBoundingClientRect().height }
  }, part)
  expect(titleBar.nativeControls).toBe(true)
  expect(titleBar.top).toBe(0)
  expect(titleBar.right).toBeLessThanOrEqual(titleBar.safeRight + 1)
  expect(titleBar.drag).toBe('drag')
  expect(titleBar.menus).toBe('no-drag')
  // One header row: the Standard toolbar and the search box share it with the menus, and take clicks rather than drags.
  expect([titleBar.toolbar, titleBar.search]).toEqual([[true, 'no-drag'], 'no-drag'])
  expect(titleBar.height).toBe(40)
  // The header keeps the file commands. The active query's bar sits above the editor groups' tab strips, with Execute
  // (the filled button), Cancel, Actual Plan, Estimated Plan and Client Statistics, then its server and database lists in the connection pill.
  expect(await toolbar(page).getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['Connect', 'New Query', 'Open', 'Save', 'Save All', 'Activity Monitor'])
  await expect(toolbar(page).getByRole('combobox')).toHaveCount(0)
  await expect(toolbarButton(page, 'New Query')).toHaveCSS('height', '26px')
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toHaveCSS('height', '26px')
  await expect(queryConnection(page).getByLabel('Query Server', { exact: true })).toBeVisible()
  await expect(queryConnection(page).getByLabel('Query Database', { exact: true })).toBeDisabled()
  expect(await page.evaluate(part => {
    const bar = document.querySelector(part.queryBar), box = bar.getBoundingClientRect()
    return { belowTabs: box.top >= document.querySelector(part.documentTabs).getBoundingClientRect().bottom - 0.5, above: box.bottom <= document.querySelector(part.editorPane).getBoundingClientRect().top + 0.5,
      height: box.height, stops: [...bar.querySelectorAll('button, select')].filter(control => control.tabIndex === 0).length, primary: [...bar.querySelectorAll(part.primaryAction)].map(button => button.getAttribute('aria-label')) }
  }, part)).toEqual({ belowTabs: true, above: true, height: 36, stops: 1, primary: ['Execute'] })
  // One tab stop: the arrow keys move between the enabled controls (Cancel waits for a running query) and leave the
  // server list's value alone.
  await queryServer(page).focus()
  await page.keyboard.press('ArrowLeft')
  const readOnlyLock = queryBarButton(page, 'Read-Only Lock (Off)')
  await expect(readOnlyLock).toBeFocused()
  await expect(readOnlyLock).toHaveCSS('height', '26px')
  await page.keyboard.press('ArrowLeft')
  const clientStatistics = queryBarButton(page, 'Include Client Statistics')
  await expect(clientStatistics).toBeFocused()
  await expect(clientStatistics).toHaveCSS('height', '26px')
  await expect(clientStatistics).toHaveCSS('outline-offset', '-2px')
  await page.keyboard.press('Space')
  await expect(clientStatistics).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Space')
  await expect(clientStatistics).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('ArrowLeft')
  const planTrigger = queryPlanButton(page)
  await expect(planTrigger).toBeFocused()
  await expect(planTrigger).toHaveText('Plan')
  await page.keyboard.press('ArrowDown')
  await expect(queryPlanMenu(page)).toBeVisible()
  await expect(queryPlanOption(page, 'Include Actual Plan')).toBeFocused()
  await page.keyboard.press('Enter')
  // A choice leaves the keyboard in the query, so the bar is entered again for the next one.
  await expect(editorTextbox(page)).toBeFocused()
  await expect(planTrigger).toHaveText('Actual Plan')
  await planTrigger.focus()
  await page.keyboard.press('ArrowDown')
  await expect(queryPlanOption(page, 'Include Actual Plan')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Enter')
  await expect(planTrigger).toHaveText('Plan')
  await expect(editorTextbox(page)).toBeFocused()
  await planTrigger.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(queryPlanOption(page, 'Include Live Plan')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(editorTextbox(page)).toBeFocused()
  await expect(planTrigger).toHaveText('Live Plan')
  await planTrigger.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Space')
  await expect(planTrigger).toHaveText('Plan')
  await expect(editorTextbox(page)).toBeFocused()
  await planTrigger.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(queryBarButton(page, 'Execute')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(planTrigger).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(clientStatistics).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(readOnlyLock).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(queryServer(page)).toBeFocused()
  await expect(queryServer(page)).toHaveCSS('outline-width', '2px')
  await expect(queryServer(page)).toHaveCSS('outline-offset', '-2px')
  await expect(queryServer(page)).toHaveCSS('padding-inline', '0px')
  await expect(queryDatabase(page)).toHaveCSS('padding-inline', '0px')
  await expect(queryServer(page)).toHaveCSS('border-inline-width', '2px')
  await expect(queryDatabase(page)).toHaveCSS('border-inline-width', '2px')
  // The inset focus ring and its native popup start at the visible edge of the connection pill.
  expect(await queryConnection(page).evaluate(pill => {
    const edge = pill.getBoundingClientRect()
    const [server, database] = [...pill.querySelectorAll('select')].map(select => select.getBoundingClientRect())
    return [server.left - edge.left, server.top - edge.top, edge.bottom - server.bottom, edge.right - database.right]
  })).toEqual([0, 0, 0, 0])
  await expect(queryServer(page)).toHaveValue('')
  expect(await queryBar(page).evaluate(bar => [...bar.querySelectorAll('button, select')].map(control => control.tabIndex))).toEqual([-1, -1, -1, -1, -1, 0, -1])
  await expect(toolbarButton(page, 'New Query')).toBeVisible()
  await expect(queryConnection(page).getByLabel('Query Server', { exact: true })).toBeVisible()
  // The renderer draws the title-bar menus: no native popup or menu-focus channel is left to call.
  expect(await page.evaluate(() => ({ showMenu: typeof window.varia.showMenu, onMenuFocus: typeof window.varia.onMenuFocus }))).toEqual({ showMenu: 'undefined', onMenuFocus: 'undefined' })
  const editorText = () => editorTextOf(page)
  async function typeSql(sql) {
    await editorTextbox(page).focus()
    await page.keyboard.press('Control+A')
    await page.keyboard.insertText(sql)
    await expect.poll(editorText).toContain(sql.replaceAll(' ', '\u00a0'))
  }
  async function undoToClean() {
    for (let step = 0; step < 20 && await unsavedMark(activeDocument(page)).count(); step++) await page.keyboard.press('Control+Z')
    await expect(unsavedMark(activeDocument(page))).toHaveCount(0)
  }
  async function redoToText(expected) {
    for (let step = 0; step < 20 && await editorText() !== expected; step++) await page.keyboard.press('Control+Y')
    await expect.poll(editorText).toBe(expected)
  }

  // Real menu callbacks, native-dialog IPC, and filesystem services; no database required.
  await dialogs({ savePath: null, openPaths: [], closeResponse: 2 })
  await chooseMenu(page, 'File', 'New Query')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  await typeSql('SELECT 42 AS answer;')
  const typed = await editorText()
  await chooseMenu(page, 'Edit', 'Undo')
  await expect.poll(editorText).not.toBe(typed)
  await chooseMenu(page, 'Edit', 'Redo')
  await expect.poll(editorText).toBe(typed)
  await page.keyboard.press('Control+Z')
  await expect.poll(editorText).not.toBe(typed)
  await page.keyboard.press('Control+Y')
  await expect.poll(editorText).toBe(typed)
  const historyTab = await activeDocument(page).getAttribute('aria-label')
  await selectOpenDocument(page, 'SQLQuery1.sql')
  await selectOpenDocument(page, historyTab)
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+Z')
  await expect.poll(editorText).not.toBe(typed)
  await undoToClean()
  await redoToText(typed)
  await expect(unsavedMark(activeDocument(page))).toHaveCount(1)
  await expect(kindIcon(activeDocument(page), 'Transact-SQL')).toHaveAttribute('data-icon', 'query-tsql')
  // The unsaved dot sits in the Close button's place; pointing at the tab brings the × back in its stead.
  const dirtyName = await activeDocument(page).getAttribute('aria-label'), dirtyClose = closeDocumentButton(page, dirtyName)
  const [dot, closeBox] = [await unsavedMark(activeDocument(page)).boundingBox(), await dirtyClose.boundingBox()]
  expect([Math.abs(dot.x + dot.width / 2 - (closeBox.x + closeBox.width / 2)) < 1, Math.abs(dot.y + dot.height / 2 - (closeBox.y + closeBox.height / 2)) < 1]).toEqual([true, true])
  const closeGlyph = () => dirtyClose.locator('[data-icon="close"]').evaluate(glyph => getComputedStyle(glyph).visibility)
  await page.mouse.move(0, 300)
  expect(await closeGlyph()).toBe('hidden')
  await activeDocument(page).hover()
  expect([await closeGlyph(), await unsavedMark(activeDocument(page)).evaluate(mark => getComputedStyle(mark).opacity)]).toEqual(['visible', '0'])
  await page.mouse.move(0, 300)
  // Under forced colours the dot is drawn in a system colour, not Canvas on Canvas: with the X hidden it is all there is.
  await page.emulateMedia({ forcedColors: 'active' })
  expect(await unsavedMark(activeDocument(page)).evaluate(mark => {
    const probe = document.body.appendChild(document.createElement('div'))
    probe.style.cssText = 'background: Canvas; forced-color-adjust: none'
    const canvas = getComputedStyle(probe).backgroundColor, style = getComputedStyle(mark)
    probe.remove()
    return { drawn: style.backgroundColor !== canvas && style.backgroundColor !== 'rgba(0, 0, 0, 0)', opacity: style.opacity }
  })).toEqual({ drawn: true, opacity: '1' })
  expect(await closeGlyph()).toBe('hidden')
  await page.emulateMedia({ forcedColors: null })
  await page.keyboard.press('F10')
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await nativeKey('F10')
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await page.keyboard.press('Alt+v')
  await expect(page.getByRole('menu', { name: 'View', exact: true })).toBeVisible()
  await page.keyboard.press('Alt+w')
  await expect(page.getByRole('menu', { name: 'Window', exact: true })).toBeVisible()
  await expect(page.getByRole('menu', { name: 'View', exact: true })).toHaveCount(0)
  // Escape returns to the menubar, and again to the editor.
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menuitem', { name: 'Window', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  // A bare Alt tap focuses the menubar, as in Windows applications; Electron's own menu bar stays hidden.
  await page.keyboard.press('Alt')
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeFocused()
  expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(false)
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await activeDocument(page).focus()
  await page.keyboard.press('Space')
  // The keyboard focus ring is a 2 px inset outline drawn over the tab, whose fill would cover one behind it: the strip would clip the default ring, and forced
  // colors drop box shadows. On the first tab of the strip it is clear of the divider beside Object Explorer, which paints over the tab's edge.
  const tabRing = async tab => {
    const drawn = await tab.evaluate(ringOf)
    // Nothing paints over the ring's foot either, such as the line under the strip: hit testing misses a pseudo-element without pointer events.
    const box = await tab.boundingBox(), image = await page.screenshot({ scale: 'css', clip: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height) - 2, width: 1, height: 2 } })
    const foot = await page.evaluate(async ([image, color]) => {
      const context = new OffscreenCanvas(1, 3).getContext('2d')
      context.drawImage(await createImageBitmap(new Blob([Uint8Array.from(atob(image), char => char.charCodeAt(0))])), 0, 0)
      context.fillStyle = color
      context.fillRect(0, 2, 1, 1)
      const pixels = [0, 1, 2].map(y => [...context.getImageData(0, y, 1, 1).data])
      return pixels.slice(0, 2).map(pixel => pixel.every((value, index) => Math.abs(value - pixels[2][index]) <= 2))
    }, [image.toString('base64'), drawn.color])
    return { ring: drawn.ring, covered: drawn.covered, foot }
  }
  const ringOf = tab => {
    tab.focus()
    const style = getComputedStyle(tab, '::after'), box = tab.getBoundingClientRect(), left = box.left + parseFloat(style.left) + 1, top = box.top + parseFloat(style.top) + 1
    const middle = [box.left + box.width / 2, box.top + box.height / 2]
    const covered = [[left, middle[1]], [box.right - 1, middle[1]], [middle[0], top], [middle[0], box.bottom - 1]].filter(([x, y]) => !tab.contains(document.elementFromPoint(x, y)))
    return { ring: [style.outlineStyle, style.outlineWidth, style.outlineOffset, getComputedStyle(tab).boxShadow], covered, color: style.outlineColor }
  }
  const wholeRing = { ring: ['solid', '2px', '-2px', 'none'], covered: [], foot: [true, true] }
  const ringed = documentTab(page, await activeDocument(page).getAttribute('aria-label'))
  expect(await tabRing(documentTabs(page).locator(part.tabByDivider).first())).toEqual(wholeRing)
  // The focus selects a tab, so this one comes last.
  expect(await tabRing(ringed)).toEqual(wholeRing)
  await expect(ringed).toHaveAttribute('aria-selected', 'true')
  await menu('file.save')
  await expect(unsavedMark(activeDocument(page))).toHaveCount(1)
  const originalName = await activeDocument(page).getAttribute('aria-label')
  await closeDocumentButton(page, originalName).click()
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  const savedPath = artifact('saved-query.sql')
  await dialogs({ savePath: savedPath })
  await menu('file.save')
  await expect(documentTabs(page).getByRole('tab', { name: 'saved-query.sql', exact: true })).toBeVisible()
  // The window's title names the document; the header has no caption on Windows and Linux, where the menus are.
  await expect.poll(() => page.title()).toBe('saved-query.sql — Varia SQL Manager')
  expect(await readFile(savedPath, 'utf8')).toBe('SELECT 42 AS answer;')
  await expect(unsavedMark(activeDocument(page))).toHaveCount(0)
  // Delay Save As while typing; the revision written stays the saved undo boundary.
  await dialogs({ holdSave: true })
  await menu('file.saveAs')
  await expect.poll(() => application.evaluate(() => typeof globalThis.variaReleaseSave)).toBe('function')
  await typeSql('SELECT 99 AS later;')
  const laterTyped = await editorText()
  await application.evaluate(() => { globalThis.variaDialogs.holdSave = false; globalThis.variaReleaseSave(); delete globalThis.variaReleaseSave })
  await expect(toolbarButton(page, 'Save')).toBeEnabled()
  expect(await readFile(savedPath, 'utf8')).toBe('SELECT 42 AS answer;')
  await expect(unsavedMark(activeDocument(page))).toHaveCount(1)
  await undoToClean()
  await expect.poll(editorText).toBe(typed)
  await redoToText(laterTyped)
  await expect(unsavedMark(activeDocument(page))).toHaveCount(1)
  await typeSql('SELECT 43 AS answer;')
  await menu('file.save')
  await expect.poll(() => readFile(savedPath, 'utf8')).toBe('SELECT 43 AS answer;')
  // The file is in place before the save finishes, and Save As is disabled until it has (a slow disk widens the gap).
  await expect(unsavedMark(activeDocument(page))).toHaveCount(0)
  await expect(toolbarButton(page, 'Save')).toBeEnabled()
  const copyPath = artifact('saved-as.sql')
  await dialogs({ savePath: copyPath })
  // Save As has no key on Windows and Linux, as in SSMS: Ctrl+Shift+S is Save All there, and nothing is unsaved.
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+Shift+S')
  await expect(documentTabs(page).getByRole('tab', { name: 'saved-as.sql', exact: true })).toHaveCount(0)
  await chooseMenu(page, 'File', 'Save As…')
  await expect(documentTabs(page).getByRole('tab', { name: 'saved-as.sql', exact: true })).toBeVisible()
  expect(await readFile(copyPath, 'utf8')).toBe('SELECT 43 AS answer;')
  // Close an inactive document, then change activation while its confirmation is pending.
  await toolbarButton(page, 'New Query').click()
  await typeSql('SELECT 88 AS close_me;')
  const closeTarget = await activeDocument(page).getAttribute('aria-label')
  await selectOpenDocument(page, 'saved-as.sql')
  // Keep the inactive close target reachable at the compact CI size without selecting it before its close prompt.
  await documentTab(page, closeTarget).evaluate(tab => tab.focus({ preventScroll: true }))
  await dialogs({ holdConfirm: true, closeResponse: 1 })
  await closeDocumentButton(page, closeTarget).click()
  await expect.poll(() => application.evaluate(() => typeof globalThis.variaReleaseConfirm)).toBe('function')
  expect(await application.evaluate(() => globalThis.variaDialogs.prompts.at(-1))).toContain(closeTarget)
  await selectOpenDocument(page, 'SQLQuery1.sql')
  await application.evaluate(() => { globalThis.variaDialogs.holdConfirm = false; globalThis.variaReleaseConfirm(); delete globalThis.variaReleaseConfirm })
  await expect(documentTabs(page).getByRole('tab', { name: closeTarget, exact: true })).toHaveCount(0)
  await expect(activeDocument(page)).toHaveAttribute('aria-label', 'SQLQuery1.sql')
  await expect(documentTabs(page).getByRole('tab', { name: 'saved-as.sql', exact: true })).toBeVisible()
  await dialogs({ closeResponse: 2 })
  await selectOpenDocument(page, 'saved-as.sql')
  await menu('file.close')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(1)
  const unicodePath = artifact('unicode-query.sql')
  await writeFile(unicodePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("SELECT N'日本語';", 'utf16le')]))
  await dialogs({ openPaths: [savedPath, unicodePath] })
  // The closed tab goes a moment before its file task ends, and Open does nothing until then.
  await expect(toolbarButton(page, 'Open')).toBeEnabled()
  await page.keyboard.press('Control+O')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(3)
  await expect.poll(editorText).toContain('日本語')
  await typeSql("SELECT N'Français';")
  await application.evaluate(({ app }) => app.quit())
  await expect.poll(() => application.evaluate(() => globalThis.variaDialogs.prompts.length)).toBeGreaterThan(1)
  expect((await page.evaluate(() => window.varia.health())).ok).toBe(true)
  await expect(documentTabs(page).getByRole('tab', { name: 'unicode-query.sql', exact: true })).toBeVisible()
  await dialogs({ closeResponse: 0 })
  await menu('file.close')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  const unicodeSaved = await readFile(unicodePath)
  expect([...unicodeSaved.subarray(0, 2)]).toEqual([0xff, 0xfe])
  expect(unicodeSaved.subarray(2).toString('utf16le')).toBe("SELECT N'Français';")
  await dialogs({ openPaths: [savedPath] })
  await menu('file.open')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  await dialogs({ closeResponse: 1 })
  for (const name of await documentTabs(page).getByRole('tab').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))) {
    await selectOpenDocument(page, name)
    await closeDocumentButton(page, name).click()
    await expect(documentTabs(page).getByRole('tab', { name, exact: true })).toHaveCount(0)
  }
  await expect(page.getByText('No open queries', { exact: true })).toBeVisible()
  // The empty workspace is the states kit's empty state: a title, a glyph, and one filled action.
  const emptyWorkspace = emptyState(workspaceEmpty(page))
  await expect(emptyStateTitle(emptyWorkspace)).toHaveText('No open queries')
  await expect(emptyStateIcon(emptyWorkspace)).toHaveAttribute('data-icon', 'file-code')
  await expect(emptyWorkspace.getByRole('button', { name: 'Open SQL file', exact: true })).toBeVisible()
  await expect(primaryAction(emptyWorkspace)).toHaveText(['New query'])
  await page.screenshot({ path: artifact('empty-workspace.png') })
  await nativeKey('N', ['control'])
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(1)
  await expect(page.locator('.monaco-editor[role=code]')).toBeVisible()

  // Multi-server routing against the fake backend's fixtures, without external credentials.
  const executions = async () => (await calls()).filter(call => call.method === 'query.execute')
  async function connect(server, environment) {
    await toolbarButton(page, 'Connect').click()
    const { window: connectWin, dialog } = await connectDialogWindow(application)
    await dialog.getByLabel('Server Name', { exact: true }).fill(server)
    await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
    if (environment) {
      await dialog.getByLabel('Environment', { exact: true }).selectOption('custom')
      await dialog.getByLabel('Custom Environment Label', { exact: true }).fill(environment)
    }
    await submitConnect(connectWin, dialog)
    await expect(await explorerRow(page, server)).toBeVisible()
    // The picker and provisional root finish before the unbound query's session ends and its connection is assigned.
    // Wait for this server's selected option: any nonempty value could still be the previous server's query.
    await expect(queryServer(page).getByRole('option', { selected: true })).toHaveText(server)
    await expect(queryServer(page)).not.toHaveValue('')
    await expect(queryServer(page)).toBeEnabled()
  }
  // The servers also list databases whose names differ only in their spaces.
  await writeFile(join(control, 'spaced-databases'), '')
  // Hold the initial query handoff after the dialog closes: the helper must not return the still-disconnected query.
  const initialCloses = (await calls()).filter(call => call.method === 'query.session.close').length
  const initialHandoff = join(control, 'hold', 'query.session.close')
  await writeFile(initialHandoff, '')
  let firstConnected = false
  const connectingA = connect('server-a', 'Long environment name')
  void connectingA.then(() => { firstConnected = true }, () => {})
  try {
    await expect.poll(async () => (await calls()).filter(call => call.method === 'query.session.close').length).toBe(initialCloses + 1)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect.poll(() => application.windows().filter(w => !w.isClosed()).length).toBe(1)
    await expect(await explorerRow(page, 'server-a')).toBeVisible()
    await expect(queryServer(page)).toBeDisabled()
    await expect(queryServer(page)).toHaveValue('')
    expect(firstConnected).toBe(false)
  } finally { await rm(initialHandoff) }
  await connectingA
  const tabA = await activeDocument(page).getAttribute('aria-label')
  const idA = await queryServer(page).inputValue()
  await queryDatabase(page).selectOption('AppData')
  // Home and End move along the query bar from a list as from a button, and never pick a server or database.
  await queryDatabase(page).focus()
  await page.keyboard.press('End')
  await expect(queryDatabase(page)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(queryBarButton(page, /Execute/)).toBeFocused()
  await queryServer(page).focus()
  await page.keyboard.press('Home')
  await expect(queryBarButton(page, /Execute/)).toBeFocused()
  await queryServer(page).focus()
  await page.keyboard.press('End')
  await expect(queryDatabase(page)).toBeFocused()
  await expect(queryDatabase(page)).toHaveCSS('outline-width', '2px')
  await expect(queryDatabase(page)).toHaveCSS('outline-offset', '-2px')
  await expect(queryServer(page)).toHaveValue(idA)
  await expect(queryDatabase(page)).toHaveValue('AppData')
  // Each database is its exact name, spaces and all: an option's own text would turn "Sales  2024" into "Sales 2024".
  for (const name of ['Sales  2024', ' lead', 'tab\there', 'AppData']) {
    const index = await queryDatabase(page).evaluate((list, name) => [...list.options].findIndex(option => option.textContent === name), name)
    expect(index, JSON.stringify(name)).toBeGreaterThan(0)
    await queryDatabase(page).selectOption({ index })
    await expect(queryDatabase(page)).toHaveValue(name)
    await expect(queryDatabase(page)).toHaveAttribute('title', `Database: ${name}`)
  }
  await typeSql('SELECT 1;')
  await connect('server-b', 'Staging')
  const tabB = await activeDocument(page).getAttribute('aria-label')
  const idB = await queryServer(page).inputValue()
  expect(idA).not.toBe(idB)
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  await typeSql('SELECT 2;')
  await queryBarButton(page, /Execute/).click()
  await expect(anyResultGrid(page)).toContainText('server-b')
  // The backend learns which results are shown in any window (results.visibility): B's, then none once tab A hides it.
  const shownSets = async () => (await calls()).filter(call => call.method === 'results.visibility').map(call => call.params.visible)
  const resultB = await resultIdOf(anyResultGrid(page))
  await expect.poll(async () => (await shownSets()).at(-1)).toEqual([resultB])
  await selectOpenDocument(page, tabA)
  await expect.poll(async () => (await shownSets()).at(-1)).toEqual([])
  await expect(queryServer(page)).toHaveValue(idA)
  await expect(queryDatabase(page)).toHaveValue('AppData')
  await queryBarButton(page, /Execute/).click()
  await expect(anyResultGrid(page)).toContainText('server-a')
  await expect(anyResultGrid(page)).toContainText('AppData')
  const resultA = await resultIdOf(anyResultGrid(page))
  await expect.poll(async () => (await shownSets()).at(-1)).toEqual([resultA])
  // The inactive grid keeps its size under Messages, but no longer counts as visible.
  await outputView(page, /^Messages/).click()
  await expect.poll(async () => (await shownSets()).at(-1)).toEqual([])
  await outputView(page, /^Results/).click()
  await expect.poll(async () => (await shownSets()).at(-1)).toEqual([resultA])
  const executed = (await executions()).map(call => call.params)
  expect(executed.map(call => [call.connectionId, call.database])).toEqual([[idB, 'master'], [idA, 'AppData']])
  expect(executed.every(call => !!call.sessionId && call.startLine === 1)).toBe(true)
  expect(executed.every(call => call.timeoutSeconds === 0)).toBe(true)
  // A real connected custom environment shares a bounded cell with the name, SID and actions, including in split groups.
  const connectedTab = documentTab(page, tabA)
  await expect(environmentPill(connectedTab, 'tab')).toContainText('Long environment name')
  await expect(connectedTab.locator(part.tabSid)).toHaveText(/^SID \d{5}$/)
  const connectedDescription = await connectedTab.getAttribute('aria-description')
  expect(connectedDescription).toContain('Long environment name')
  expect(connectedDescription).toMatch(/SQL session ID \d+/)
  const tabGeometry = (target = connectedTab) => target.evaluate((tab, part) => {
    const box = element => element?.getBoundingClientRect()
    const inside = (inner, outer) => !!inner && !!outer && inner.width > 0 && inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5
    const bounds = box(tab), select = box(tab.querySelector(part.tabSelect)), title = box(tab.querySelector(part.tabTitle)), name = box(tab.querySelector(part.tabName)), metadata = box(tab.querySelector(part.tabMetadata)), sid = box(tab.querySelector(part.tabSid))
    // The second row is centered between the title and the top of the default underline.
    const underline = parseFloat(getComputedStyle(tab.querySelector(part.tabSelect)).getPropertyValue('--tab-bar-h'))
    const pin = box(tab.querySelector('button[aria-label^="Pin "], button[aria-label^="Unpin "]')), close = box(tab.querySelector('button[aria-label^="Close "]'))
    return {
      cellWidth: bounds.width,
      rowHeight: bounds.height,
      nameVisible: inside(name, select) && name.bottom <= metadata.top + 0.5,
      nameUnclipped: !!name && tab.querySelector(part.tabName).scrollWidth <= tab.querySelector(part.tabName).clientWidth + 0.5,
      sidVisible: inside(sid, select),
      chipsCentered: underline === 2 && metadata.height === 16 && Math.abs((metadata.top - title.bottom) - (bounds.bottom - underline - metadata.bottom)) < 0.5,
      actionsVisible: inside(pin, bounds) && inside(close, bounds) && sid.right <= pin.left + 0.5 && pin.right <= close.left + 0.5
    }
  }, part)
  const beforeSidRegression = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(application, page, 1440, 900)
  await expect.poll(tabGeometry).toMatchObject({ rowHeight: 40, nameVisible: true, nameUnclipped: true, sidVisible: true, chipsCentered: true, actionsVisible: true })
  await documentTabs(page).screenshot({ path: artifact('query-tabs-two-line.png') })
  await page.screenshot({ path: artifact('query-tabs-workbench.png') })
  await resizeContent(application, page, 1024, 720)
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  await expect(connectedTab).toHaveAttribute('aria-description', connectedDescription)
  await expect.poll(tabGeometry).toMatchObject({ nameVisible: true, nameUnclipped: true, sidVisible: true, chipsCentered: true, actionsVisible: true })
  await connectedTab.focus()
  await page.keyboard.press('F2')
  await expect(tabNameBox(page)).toBeVisible()
  await expect.poll(tabGeometry).toMatchObject({ sidVisible: true, chipsCentered: true, actionsVisible: true })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Alt+w')
  await page.getByRole('menu', { name: 'Window', exact: true }).getByRole('menuitem', { name: 'Join All Editor Groups', exact: true }).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await resizeContent(application, page, ...beforeSidRegression)
  await selectOpenDocument(page, tabA)
  console.log('Electron checks: long custom environment labels keep the query name, live SID and tab actions visible at full and split widths, including the SID during inline rename.')
  // F5, which Execute shows, runs the query from the query bar too.
  await queryDatabase(page).focus()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await executions()).length).toBe(executed.length + 1)
  expect((await executions()).at(-1).params).toMatchObject({ connectionId: idA, database: 'AppData', sql: 'SELECT 1;' })
  await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
  // Preset environments yield too: a read-only, running query still fits its name, five-digit SID and actions.
  await selectOpenDocument(page, tabB)
  await writeFile(crowdedQuery, 'WAIT_FOR_CANCEL')
  await chmod(crowdedQuery, 0o444)
  await dialogs({ openPaths: [crowdedQuery] })
  await menu('file.open')
  const crowdedTab = documentTab(page, 'crowded-session.sql')
  await expect(crowdedTab).toBeVisible()
  await expect(queryServer(page)).toHaveValue(idB)
  await expect(environmentPill(crowdedTab, 'tab')).toHaveText('STAGING')
  // Root can write any file; Windows and ordinary Linux users exercise the real read-only attribute.
  if (process.getuid?.() !== 0) {
    await expect(readOnlyMark(crowdedTab)).toHaveCount(1)
    await expect(crowdedTab).toHaveAttribute('aria-description', /Read-only/)
    await expect(crowdedTab).toHaveAttribute('title', /read-only/)
  }
  await crowdedTab.focus()
  await page.keyboard.press('Enter')
  await resizeContent(application, page, 1024, 720)
  await page.keyboard.press('Control+\\')
  await expect(editorGroups(page)).toHaveCount(2)
  await queryBarButton(page, /Execute/).click()
  await expect(executingMark(crowdedTab)).toHaveCount(1)
  await expect(crowdedTab).toHaveAttribute('aria-description', /Executing/)
  await expect(crowdedTab).toHaveAttribute('title', /Executing/)
  await expect(crowdedTab).toHaveAttribute('title', /Staging environment/)
  await expect(crowdedTab.locator(part.tabSid)).toHaveText(/^SID \d{5}$/)
  await expect.poll(() => tabGeometry(crowdedTab)).toMatchObject({ nameVisible: true, sidVisible: true, chipsCentered: true, actionsVisible: true })
  await queryBarButton(page, 'Cancel').click()
  await expect(executingMark(crowdedTab)).toHaveCount(0)
  await expect(crowdedTab).not.toHaveAttribute('aria-description', /Executing/)
  await page.keyboard.press('Alt+w')
  await page.getByRole('menu', { name: 'Window', exact: true }).getByRole('menuitem', { name: 'Join All Editor Groups', exact: true }).click()
  await expect(editorGroups(page)).toHaveCount(1)
  await closeDocumentButton(page, 'crowded-session.sql').click()
  await expect(crowdedTab).toHaveCount(0)
  await chmod(crowdedQuery, 0o644)
  await rm(crowdedQuery)
  await dialogs({ openPaths: [] })
  await resizeContent(application, page, ...beforeSidRegression)
  await selectOpenDocument(page, tabA)
  console.log('Electron checks: a preset environment, read-only mark and running spinner keep the query name, five-digit live SID and actions inside a compact split tab.')
  // Selection line offsets and both editor shortcuts use the same query command.
  await typeSql('-- heading\nSELECT 10;\nSELECT 20;')
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Shift+End')
  await selectOpenDocument(page, tabB)
  await selectOpenDocument(page, tabA)
  await editorTextbox(page).focus()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await executions()).at(-1)?.params.sql).toBe('SELECT 20;')
  expect((await executions()).at(-1).params.startLine).toBe(3)
  await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Control+Enter')
  await expect.poll(async () => (await executions()).at(-1)?.params.sql.replaceAll('\r\n', '\n')).toBe('-- heading\nSELECT 10;\nSELECT 20;')
  const beforeRetarget = (await executions()).length
  const sessionCloses = async () => (await calls()).filter(call => call.method === 'query.session.close').length
  const closesBefore = await sessionCloses()
  await writeFile(join(control, 'hold', 'query.session.close'), '')
  await queryServer(page).selectOption(idB)
  await expect.poll(sessionCloses).toBe(closesBefore + 1)
  await editorTextbox(page).focus()
  await page.keyboard.press('F5')
  expect((await executions()).length).toBe(beforeRetarget)
  await rm(join(control, 'hold', 'query.session.close'))
  await expect(queryServer(page)).toBeEnabled()
  await expect(queryServer(page)).toHaveValue(idB)
  await queryServer(page).selectOption(idA)
  await expect(queryServer(page)).toBeEnabled()
  await queryDatabase(page).selectOption('AppData')
  await typeSql('BATCH_STATS_FIXTURE')
  await queryBarButton(page, /Execute/).click()
  // At the default split on a small display, the strip stays closed to keep room for the grid.
  await expect(messagesStrip(page)).toBeVisible()
  await enlargeOutput(page)
  await expect(messagesStrip(page)).toHaveAttribute('aria-expanded', 'true')
  // A run with errors stays on Results, with the Messages strip open under them: its error inline in red in SSMS's
  // two-line form; opening the full Messages tab shows every line (Monaco virtualizes off-screen lines in the short strip),
  // including the line saying the next batch still ran, as in SSMS.
  await expect(errorMessages(page).filter({ hasText: 'Msg 137, Level 15, State 2, Line 8' })).toHaveCount(1)
  await expect(errorMessages(page).filter({ hasText: 'Must declare the scalar variable.' })).toHaveCount(1)
  await outputView(page, /^Messages/).click()
  // The strip starts at the error, so the server's messages from before it are checked here.
  await expect(messages(page)).toContainText('logical reads 2')
  await expect(messages(page)).toContainText('CPU time = 1 ms')
  await expect.poll(async () => messageLines(page).evaluateAll(items => items
    .map(item => ({ top: Number.parseFloat(item.style.top) || 0, text: (item.textContent ?? '').replaceAll('\u00a0', ' ') }))
    .sort((a, b) => a.top - b.top)
    .map(item => item.text))).toEqual(expect.arrayContaining([
      'Msg 137, Level 15, State 2, Line 8',
      'Must declare the scalar variable.',
      'Batch 2 raised an error; execution continued with the next batch.'
    ]))
  const orderedLines = await messageLines(page).evaluateAll(items => items
    .map(item => ({ top: Number.parseFloat(item.style.top) || 0, text: (item.textContent ?? '').replaceAll('\u00a0', ' ') }))
    .sort((a, b) => a.top - b.top)
    .map(item => item.text))
  expect(orderedLines[orderedLines.indexOf('Must declare the scalar variable.') + 1]).toBe('Batch 2 raised an error; execution continued with the next batch.')
  await expect(messages(page)).toContainText('third batch')
  await expect(outputStatus(page)).toContainText(/^Completed with errors · /)
  await expect(outputStatus(page)).toContainText('3/3 batches')
  await outputView(page, /^Results/).click()
  await expect(outputView(page, /^Results/)).toBeFocused()
  await expect(anyResultGrid(page)).toContainText('42')
  // Choosing a server from the keyboard keeps focus on the list while the query's session ends, though every control of
  // the bar is locked until then.
  const closesNow = await sessionCloses()
  await writeFile(join(control, 'hold', 'query.session.close'), '')
  await queryServer(page).focus()
  await page.keyboard.press('ArrowDown')
  await expect.poll(sessionCloses).toBe(closesNow + 1)
  await expect(queryServer(page)).toBeDisabled()
  await rm(join(control, 'hold', 'query.session.close'))
  await expect(queryServer(page)).toHaveValue(idB)
  await expect(queryServer(page)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(queryServer(page)).toHaveValue(idA)
  await expect(queryServer(page)).toBeEnabled()
  await expect(queryServer(page)).toBeFocused()
  await queryDatabase(page).selectOption('AppData')
  // A plan's XML is a grid cell's text, never markup.
  await typeSql('XML_PLAN_FIXTURE')
  await queryBarButton(page, /Execute/).click()
  await expect(resultGrid(page, 'Result 2')).toContainText('<ShowPlanXML xmlns=')
  await expect(page.locator('ShowPlanXML')).toHaveCount(0)
  await outputSash(page).dblclick()
  await typeSql('SELECT 1;')
  await queryBarButton(page, /Execute/).click()

  // Object Explorer: one keyboard tree over both servers. Connecting expanded each server without loading below its
  // folders; folders load when expanded, keep their rows when collapsed, and fail on their own.
  const tree = explorerTree(page)
  const loads = async () => (await calls()).filter(call => call.method === 'explorer.children').map(call => [call.params.connectionId === idA ? 'a' : 'b', call.params.node.type === 'folder' ? call.params.node.folder : call.params.node.object.kind])
  expect(await loads()).toEqual([['a', 'server'], ['b', 'server']])
  await expect.poll(() => explorerLines(page)).toEqual(['1 server-a [true]', '2 Databases [false]', '2 Security [false]', '2 Server Objects [false]', '2 Management [false]', '2 Integration Services Catalogs [false]',
    '1 server-b [true]', '2 Databases [false]', '2 Security [false]', '2 Server Objects [false]', '2 Management [false]', '2 Integration Services Catalogs [false]'])
  // The keyboard: one tab stop whose active descendant is the selected row; arrows, Home and End move, Right and Left
  // expand and step in and out, Enter toggles, Numpad minus and plus collapse and expand, and typing selects by name.
  const selectedLabel = () => tree.evaluate((element, label) => element.querySelector('#' + CSS.escape(element.getAttribute('aria-activedescendant') ?? ''))?.querySelector(label)?.textContent ?? null, part.explorerLabel)
  await tree.focus()
  await page.keyboard.press('Home')
  await expect.poll(selectedLabel).toBe('server-a')
  await expect(await explorerRow(page, 'server-a')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowDown')
  await expect.poll(selectedLabel).toBe('Databases')
  await page.keyboard.press('ArrowRight')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'System Databases')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect.poll(selectedLabel).toBe('System Databases')
  await page.keyboard.type('app')
  await expect.poll(selectedLabel).toBe('AppData')
  await page.keyboard.press('ArrowLeft')
  await expect.poll(selectedLabel).toBe('Databases')
  await page.keyboard.press('Enter')
  await expect(await explorerRow(page, 'server-a', 'Databases')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('End')
  await expect.poll(selectedLabel).toBe('Integration Services Catalogs')
  await expect(await explorerRow(page, 'server-b', 'Integration Services Catalogs')).toHaveAttribute('aria-selected', 'true')
  // The SSIS Catalog (S1b): the catalog lists its folders directly, a folder its Projects and Environments, a project its
  // Packages; every SSIS ref crosses main's schemas with its folder and project.
  for (const path of [['Integration Services Catalogs'], ['Integration Services Catalogs', 'SSISDB'], ['Integration Services Catalogs', 'SSISDB', 'Finance'],
    ['Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects'], ['Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects', 'Loads'],
    ['Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects', 'Loads', 'Packages']]) {
    const row = await explorerRow(page, 'server-b', ...path)
    await row.click()
    await page.keyboard.press('ArrowRight')
    await expect(row).toHaveAttribute('aria-expanded', 'true')
  }
  await expect(await explorerRow(page, 'server-b', 'Integration Services Catalogs', 'SSISDB', 'Finance', 'Environments')).toBeVisible()
  await expect(await explorerRow(page, 'server-b', 'Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects', 'Loads', 'Packages', 'Daily.dtsx')).toBeVisible()
  const child = await explorerRow(page, 'server-b', 'Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects', 'Loads', 'Packages', 'Child.dtsx')
  await expect(child.locator('.codicon-symbol-file')).toHaveCount(1)
  const packagesLoad = (await calls()).find(call => call.method === 'explorer.children' && call.params.node.type === 'folder' && call.params.node.folder === 'ssisPackages')
  expect(packagesLoad?.params.node.owner).toEqual({ kind: 'ssisProject', ssisFolder: 'Finance', name: 'Loads' })
  // The SSIS tree is live (S2): while SSISDB is open, one catalog probe runs on server-b's connection. A project deployed
  // elsewhere (the fake's extra/ssisProjects changes the probe's fingerprints) appears under Projects without F5; Loads
  // keeps its row and stays expanded, and only the Projects folder is listed again. Closing SSISDB ends the probe.
  const ssisViews = () => page.evaluate(() => window.__variaLive.ssisTree())
  await expect.poll(async () => (await ssisViews()).map(view => view.connectionId)).toEqual([idB])
  // The tree's view is an ordinary LiveService view, which snapshot() finds by its id although no test opened it.
  const [{ id: treeView }] = await ssisViews()
  await expect.poll(async () => (await page.evaluate(id => window.__variaLive.snapshot(id), treeView))?.status).toBe('live')
  const probes = (await calls()).filter(call => call.method === 'live.subscribe' && call.params.source === 'ssis.catalog')
  expect(probes.map(call => [call.params.connectionId, call.params.probes])).toEqual([[idB, [{ probe: 'ssis.catalogProbe', intervalMs: 30_000 }]]])
  const ssisPath = ['server-b', 'Integration Services Catalogs', 'SSISDB', 'Finance', 'Projects']
  const loadsRow = await (await explorerRow(page, ...ssisPath, 'Loads')).getAttribute('id')
  const listed = async folder => (await loads()).filter(([, node]) => node === folder).length
  const [projectsBefore, catalogBefore] = [await listed('ssisProjects'), await listed('ssisCatalog')]
  await writeFile(join(control, 'extra', 'ssisProjects'), '')
  await expect(await explorerRow(page, ...ssisPath, 'Nightly')).toBeVisible()
  expect(await (await explorerRow(page, ...ssisPath, 'Loads')).getAttribute('id')).toBe(loadsRow)
  await expect(await explorerRow(page, ...ssisPath, 'Loads')).toHaveAttribute('aria-expanded', 'true')
  expect([await listed('ssisProjects') - projectsBefore, await listed('ssisCatalog') - catalogBefore]).toEqual([1, 0])
  await rm(join(control, 'extra', 'ssisProjects'))
  await expect.poll(async () => (await explorerLines(page)).filter(line => line.includes(' Nightly '))).toEqual([])
  await (await explorerRow(page, 'server-b', 'Integration Services Catalogs', 'SSISDB')).click()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(ssisViews).toEqual([])
  await (await explorerRow(page, 'server-b', 'Integration Services Catalogs')).click()
  await page.keyboard.press('ArrowLeft')
  await expect(await explorerRow(page, 'server-b', 'Integration Services Catalogs')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('Home')
  await page.keyboard.press('NumpadSubtract')
  await expect(await explorerRow(page, 'server-a')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('NumpadAdd')
  await expect(await explorerRow(page, 'server-a')).toHaveAttribute('aria-expanded', 'true')
  const toggle = async (...path) => (await explorerRow(page, ...path)).locator(part.explorerTwistie).click()
  await toggle('server-a', 'Databases')
  await toggle('server-a', 'Databases', 'System Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'System Databases', 'tempdb')).toBeVisible()
  // System databases and snapshots have their own folders; AppData follows them.
  await expect.poll(async () => (await explorerLines(page)).slice(1, 10)).toEqual(['2 Databases [true]', '3 System Databases [true]', '4 master [false]', '4 model [false]', '4 msdb [false]', '4 tempdb [false]',
    '3 Database Snapshots [false]', '3 AppData [false]', '2 Security [false]'])
  await toggle('server-a', 'Databases', 'Database Snapshots')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'Database Snapshots', 'AppData_Snapshot')).toBeVisible()
  await toggle('server-a', 'Databases', 'AppData')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')).toBeVisible()
  await toggle('server-a', 'Databases')
  await expect.poll(async () => (await explorerLines(page)).filter(line => line.includes('AppData')).length).toBe(0)
  await toggle('server-a', 'Databases')
  await expect(await explorerRow(page, 'server-a', 'Databases', 'AppData', 'Tables')).toBeVisible()
  expect((await loads()).filter(([, node]) => node === 'databases')).toEqual([['a', 'databases']])
  await toggle('server-a', 'Databases')
  // Security's folders are static: each loads only when expanded.
  const before = (await loads()).length
  await toggle('server-a', 'Security')
  for (const label of ['Logins', 'Server Roles', 'Credentials', 'Cryptographic Providers', 'Audits', 'Server Audit Specifications']) await expect(await explorerRow(page, 'server-a', 'Security', label)).toBeVisible()
  expect((await loads()).slice(before)).toEqual([['a', 'serverSecurity']])
  await toggle('server-a', 'Security', 'Server Roles')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'sysadmin')).toBeVisible()
  await toggle('server-a', 'Security', 'Server Roles')
  await expect.poll(async () => (await explorerLines(page)).some(line => line.endsWith(' sysadmin'))).toBe(false)
  await toggle('server-a', 'Security', 'Server Roles')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'sysadmin')).toBeVisible()
  expect((await loads()).filter(([, node]) => node === 'serverRoles')).toHaveLength(1)
  await toggle('server-a', 'Security', 'Logins')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Logins', 'sa')).toBeVisible()
  // D4a: a disabled login and one denied permission to connect differ in badge, chip and name; one that can connect has neither.
  const login = name => explorerRow(page, 'server-a', 'Security', 'Logins', name)
  await expect(await login('AppUser')).toHaveAttribute('aria-label', 'AppUser')
  await expect(await login('sa')).toHaveAttribute('aria-label', 'sa, Disabled')
  await expect(await login('Denied')).toHaveAttribute('aria-label', 'Denied, Permission to connect denied')
  await expect(statusChips(await login('sa'))).toHaveText(['DISABLED'])
  await expect(statusChips(await login('Denied'))).toHaveText(['CONNECT DENIED'])
  await expect(statusChips(await login('AppUser'))).toHaveCount(0)
  await expect((await login('sa')).locator(part.explorerBadge)).toHaveAttribute('data-badge', 'disabled')
  await expect((await login('Denied')).locator(part.explorerBadge)).toHaveAttribute('data-badge', 'noAccess')
  await expect((await login('AppUser')).locator(part.explorerBadge)).toHaveCount(0)
  await expect(await login('AppUser')).toHaveAttribute('title', 'AppUser\nLogin\nSQL Server authentication · Password policy enforced · Password expiration enforced')
  await expect(await login('Denied')).toHaveAttribute('aria-description', 'Login\nSQL Server authentication · Permission to connect denied · Password policy enforced\nCONNECT SQL is denied: the login cannot connect.')
  await expect(await login('CONTOSO\\Ops')).toHaveAttribute('title', 'CONTOSO\\Ops\nLogin\nWindows group')
  // Disabled and denied: the disabled badge, both chips and both phrases, since Enable alone would leave it unable to connect.
  await expect(await login('Retired')).toHaveAttribute('aria-label', 'Retired, Permission to connect denied, Disabled')
  await expect(statusChips(await login('Retired'))).toHaveText(['CONNECT DENIED', 'DISABLED'])
  await expect((await login('Retired')).locator(part.explorerBadge)).toHaveAttribute('data-badge', 'disabled')
  // The badge's colour is the theme's: amber for a denied login, red for a disabled one.
  const badgeColor = async (name, key) => (await login(name)).locator(part.explorerBadge).evaluate((badge, key) => {
    const probe = document.createElement('span')
    probe.style.color = `var(--varia-${key})`
    document.body.append(probe)
    const expected = getComputedStyle(probe).color
    probe.remove()
    return { actual: getComputedStyle(badge).color, expected }
  }, key)
  for (const [name, key] of [['Denied', 'warningForeground'], ['sa', 'errorForeground']]) {
    const { actual, expected } = await badgeColor(name, key)
    expect(actual, name).toBe(expected)
  }
  // M5: beside its chips a login's name stays whole up to 65 % of the row (65cqw: the row is the container), and more where
  // the chips leave room, and the chips give way first; whatever the font, the chips show only once the name has that share, and the row's end stays inside it.
  const loginFit = async name => (await login(name)).evaluate((row, part) => {
    const width = element => element.getBoundingClientRect().width
    const unconstrained = element => {
      const clone = element.cloneNode(true)
      Object.assign(clone.style, { position: 'absolute', left: '0', top: '0', width: 'auto', maxWidth: 'none', visibility: 'hidden' })
      row.append(clone)
      const size = width(clone)
      clone.remove()
      return size
    }
    const label = row.querySelector(part.explorerLabel), chips = row.querySelector(part.explorerChips), end = row.querySelector(part.explorerEnd), style = getComputedStyle(row)
    const content = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    return {
      label: width(label), needed: unconstrained(label), cap: 0.65 * content, chips: chips.getBoundingClientRect().top < row.getBoundingClientRect().bottom - 0.5 ? width(chips) : 0, endInside: end.getBoundingClientRect().right <= row.getBoundingClientRect().right + 0.5,
      pills: [...chips.querySelectorAll(part.statusPill)].map(pill => ({ shown: width(pill), needed: unconstrained(pill) }))
    }
  }, part)
  const explorerPane = explorerFooter(page).locator('..')
  for (const width of [undefined, '200px', '640px']) {
    if (width) await explorerPane.evaluate((element, value) => { element.style.width = value }, width)
    for (const name of ['##MS_PolicyTsqlExecutionLogin##', 'Denied', 'Retired']) {
      const fit = await loginFit(name), share = Math.min(fit.needed, fit.cap)
      const shown = `${name} at ${width ?? 'the default width'}: ${JSON.stringify(fit)}`
      expect(fit.label, shown).toBeLessThanOrEqual(fit.needed + 0.5)
      if (fit.chips > 0.5) expect(fit.label, shown).toBeGreaterThanOrEqual(share - 0.5)
      expect(fit.endInside, shown).toBe(true)
      // In a wide pane every name and chip shows whole.
      if (width === '640px') {
        expect(fit.label, shown).toBeCloseTo(fit.needed, 0)
        for (const pill of fit.pills) expect(pill.shown, shown).toBeCloseTo(pill.needed, 0)
      }
    }
  }
  await explorerPane.evaluate(element => { element.style.width = '' })
  await page.screenshot({ path: artifact('explorer-logins.png') })
  // The badge's disc is the row's fill on a selected and a hovered row, not a ring of the side bar's.
  const disc = async name => (await login(name)).evaluate((row, part) => {
    const fill = getComputedStyle(row).backgroundColor
    return getComputedStyle(row.querySelector(part.explorerBadge)).backgroundImage === `linear-gradient(${fill}, ${fill})`
  }, part)
  await (await login('Denied')).click()
  await expect(await login('Denied')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => disc('Denied')).toBe(true)
  await (await login('sa')).hover()
  await expect.poll(() => disc('sa')).toBe(true)
  // An empty folder loses its chevron.
  await toggle('server-a', 'Security', 'Credentials')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Credentials')).not.toHaveAttribute('aria-expanded')
  await toggle('server-a', 'Security', 'Cryptographic Providers')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Cryptographic Providers', 'Test EKM Provider')).toBeVisible()
  // Audits fails on its own, as an error row below it; the folders around it keep their rows.
  await toggle('server-a', 'Security', 'Audits')
  const denied = tree.getByRole('treeitem', { name: 'You do not have permission to view Audits. Press Enter to retry.', exact: true })
  await expect(denied).toBeVisible()
  await expect(await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'sysadmin')).toBeVisible()
  await toggle('server-a', 'Security', 'Server Audit Specifications')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Server Audit Specifications', 'LoginAuditSpec')).toBeVisible()
  // Clicking only selects: the query keeps its server and database.
  await (await explorerRow(page, 'server-a', 'Security', 'Logins', 'sa')).click()
  await expect(await explorerRow(page, 'server-a', 'Security', 'Logins', 'sa')).toHaveAttribute('aria-selected', 'true')
  await expect(queryServer(page)).toHaveValue(idA)
  await expect(queryDatabase(page)).toHaveValue('AppData')
  // Enter on the error row retries it.
  await writeFile(join(control, 'allow', 'audits'), '')
  await denied.click()
  await page.keyboard.press('Enter')
  await expect(await explorerRow(page, 'server-a', 'Security', 'Audits', 'LoginAudit')).toBeVisible()
  await expect(denied).toHaveCount(0)
  // F5 reconciles the selected folder only: a role created meanwhile appears, and the rows still there keep theirs.
  const kept = await (await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'sysadmin')).getAttribute('id')
  await writeFile(join(control, 'extra', 'serverRoles'), '')
  await (await explorerRow(page, 'server-a', 'Security', 'Server Roles')).click()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await loads()).filter(([, node]) => node === 'serverRoles').length).toBe(2)
  await expect(await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'VariaAuditors')).toBeVisible()
  expect(await (await explorerRow(page, 'server-a', 'Security', 'Server Roles', 'sysadmin')).getAttribute('id')).toBe(kept)
  expect((await loads()).filter(([, node]) => node === 'logins')).toHaveLength(1)
  await rm(join(control, 'extra', 'serverRoles'))
  // The other server's tree loads through its own connection.
  await toggle('server-a', 'Security')
  await toggle('server-b', 'Security')
  await toggle('server-b', 'Security', 'Server Roles')
  await expect(await explorerRow(page, 'server-b', 'Security', 'Server Roles', 'sysadmin')).toBeVisible()
  expect((await loads()).filter(([, node]) => node === 'serverRoles').map(([server]) => server)).toEqual(['a', 'a', 'b'])
  await toggle('server-a', 'Security')
  await page.screenshot({ path: artifact('object-explorer.png') })

  // Independent running state and cancellation for queries on two servers.
  await typeSql('WAIT_FOR_CANCEL')
  await queryBarButton(page, /Execute/).click()
  await expect(queryBarButton(page, 'Cancel')).toBeEnabled()
  // A click on the bar's buttons leaves the keyboard in the query, as SSMS's toolbar does.
  expect(await page.evaluate(() => !!document.activeElement?.closest('.monaco-editor'))).toBe(true)
  await selectOpenDocument(page, tabB)
  await typeSql('WAIT_FOR_CANCEL')
  await queryBarButton(page, /Execute/).click()
  await expect(executingMark(documentTabs(page))).toHaveCount(2)
  // Running is a spinner, unlike the unsaved dot, and the status bar takes its executing tint for the active query.
  await expect(executingMark(documentTabs(page)).first()).toHaveAttribute('data-icon', 'loading')
  await expect(page.getByRole('contentinfo', { name: 'Status bar', exact: true })).toHaveAttribute('data-state', 'executing')
  await queryBarButton(page, 'Cancel').click()
  await expect(executingMark(documentTabs(page))).toHaveCount(1)
  await selectOpenDocument(page, tabA)
  await queryBarButton(page, 'Cancel').click()
  await expect(executingMark(documentTabs(page))).toHaveCount(0)
  // Tabs are whole pixels wide, so each tab's kind icon starts on a whole pixel, as the first one's does.
  const iconOffsets = await documentTabs(page).evaluate((strip, icon) => [...strip.querySelectorAll(icon)].map(glyph => glyph.getBoundingClientRect().left % 1), part.tabIcon)
  expect([iconOffsets.length > 1, iconOffsets.every(offset => offset === 0)]).toEqual([true, true])
  await typeSql('SELECT 1;')
  await queryBarButton(page, /Execute/).click()
  await expect(anyResultGrid(page)).toContainText('server-a')
  await activeDocument(page).focus()
  await page.keyboard.press('Space')
  await page.screenshot({ path: artifact('workbench.png') })
  // The panel menu's Disconnect acts on the selected node's server, retaining its root and query target after Keep Tabs.
  await (await explorerRow(page, 'server-b', 'Security')).click()
  const tabsBeforeDisconnect = await documentTabs(page).getByRole('tab').count()
  await paneMenuButton(page, 'explorer').click()
  await page.getByRole('menu', { name: 'Object Explorer menu', exact: true }).getByRole('menuitem', { name: 'Disconnect', exact: true }).click()
  const disconnectPrompt = page.getByRole('dialog', { name: 'Disconnect server-b?', exact: true })
  await expect(disconnectPrompt).toBeVisible()
  await disconnectPrompt.getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
  await expect(disconnectPrompt).toHaveCount(0)
  const disconnectedServer = await explorerRow(page, 'server-b')
  await expect(disconnectedServer).toHaveAccessibleName(/server-b \(Disconnected\)/)
  await expect(disconnectedServer).not.toHaveAttribute('aria-expanded', 'true')
  await expect(disconnectedServer.getByRole('button', { name: 'Reconnect server-b', exact: true })).toBeEnabled()
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(tabsBeforeDisconnect)
  await expect(queryServer(page)).toHaveValue(idA)
  await selectOpenDocument(page, tabB)
  await expect(queryServer(page).getByRole('option', { selected: true })).toHaveText('server-b Disconnected')
  await expect(queryServer(page).getByRole('option', { selected: true })).toBeDisabled()
  // The status bar says so once, beside a neutral dot for the backend.
  await expect.poll(async () => (await queryStatus(page).innerText()).match(/Disconnected/g)?.length).toBe(1)
  await expect(queryStatus(page)).toContainText('server-b')
  await expect(backendReady(page, 'fake').locator(part.statusOnlineDot)).toHaveCount(0)
  // A disconnected query's Execute connects it first.
  await expect(queryBarButton(page, /Execute|Run Selection/)).toBeEnabled()
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 700))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)
  const alignment = await page.evaluate(part => {
    const center = element => { const box = element.getBoundingClientRect(); return box.y + box.height / 2 }
    // The header's controls (search box, buttons, server and database lists) sit on its middle line.
    const header = document.querySelector(part.titleBarContent), controls = [...header.querySelectorAll('button, select')].filter(element => element.getBoundingClientRect().width > 0)
    const headings = [...document.querySelectorAll(part.explorerTree + ' [role="treeitem"]')].filter(element => element.getBoundingClientRect().height > 0)
    const distances = headings.flatMap(element => {
      const icon = element.querySelector(part.explorerIcon)
      // Server rows are 2-line bands whose sublabel sits on Line 2 below the icon's line.
      const sublabel = element.querySelector(part.explorerServerTop) ? null : element.querySelector(part.explorerSublabel)
      return [element.querySelector(part.explorerLabel), sublabel, element.querySelector(part.explorerTwistie)].filter(Boolean).map(item => Math.abs(center(icon) - center(item)))
    })
    const safe = navigator.windowControlsOverlay.getTitlebarAreaRect()
    return { field: Math.max(...controls.map(control => Math.abs(center(control) - center(header)))), tree: Math.max(...distances), headingCount: headings.length, titleBarFits: document.querySelector(part.titleBarContent).getBoundingClientRect().right <= safe.x + safe.width + 1, overflow: document.documentElement.scrollWidth > window.innerWidth }
  }, part)
  expect(alignment.field).toBeLessThan(1)
  expect(alignment.headingCount).toBeGreaterThan(6)
  expect(alignment.tree).toBeLessThan(1)
  expect(alignment.overflow).toBe(false)
  expect(alignment.titleBarFits).toBe(true)
  await page.screenshot({ path: artifact('workbench-compact.png') })
  // With a connected query's facts in the status bar, every other segment still fits whole; only the facts give way,
  // and they ellipsize. The search box shows as much of its label as fits, never a label cut short.
  await selectOpenDocument(page, tabA)
  await expect(queryStatus(page)).toContainText('server-a')
  const clipped = () => page.evaluate(part => {
    const cut = element => element.scrollWidth > element.clientWidth + 0.5
    const bar = document.querySelector(part.statusBar), right = bar.getBoundingClientRect().right
    const status = [...bar.children].filter(segment => !segment.matches(part.queryStatus) && (cut(segment) || segment.getBoundingClientRect().right > right + 0.5)).map(segment => segment.className)
    const box = document.querySelector(part.titleBar + ' button[aria-label="Search"]')
    const search = [...box.children].filter(child => child instanceof HTMLElement && getComputedStyle(child).display !== 'none' && cut(child)).map(child => child.textContent)
    return { status, search }
  }, part)
  expect(await clipped()).toEqual({ status: [], search: [] })
  // Windows shrinks a window to fit a small display (1024x768 on CI), so only the widths that fit are tried.
  const workWidth = await application.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize.width)
  for (const width of [1100, 1280, 1440].filter(width => width + 16 <= workWidth)) {
    await application.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].setContentSize(value, 700), width)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
    expect(await clipped(), String(width)).toEqual({ status: [], search: [] })
  }
  // Located errors reveal their source without adding link labels to copied SQL messages, and edits invalidate them.
  await typeSql('ERROR_NAV_FIXTURE')
  await queryBarButton(page, /Execute/).click()
  const errorSource = messages(page).getByRole('button', { name: 'Go to Line 1', exact: true })
  await expect(errorSource).toBeEnabled()
  await errorSource.click()
  await expect(page.locator('.monaco-editor[role=code]').filter({ has: page.locator('[role="textbox"]:focus') })).toBeVisible()
  await expect(editorStatus(page)).toContainText('Ln 1')
  await messages(page).focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+c')
  await expect.poll(() => application.evaluate(({ clipboard }) => clipboard.readText())).toContain('Invalid column name.')
  expect(await application.evaluate(({ clipboard }) => clipboard.readText())).not.toContain('Go to Line')
  await typeSql('ERROR_NAV_FIXTURE -- edited')
  await expect(errorSource).toBeDisabled()
  expect(failures).toEqual([])
  console.log('Electron regression checks passed: the app://varia/ page that cannot read local files, the content security policy from main\'s header and the page\'s own <meta>, the startup failure screen (also for a workbench chunk that cannot load) and the workbench error boundary, integrated title bar and native controls, menu IPC and keyboard access, protocol v2 health and error codes, tab-switch undo/redo, save while typing and saved undo boundaries, file shortcuts and round trips, inactive-tab close with pending confirmation, unsaved close/quit, tab focus, selection execution and query shortcuts, zero timeout, retarget execution guard, two-server routing, the Object Explorer tree keys, lazy folders, per-folder errors, retry and refresh, per-tab execution sessions, partial results with statistics and batch errors, escaped XML plans, concurrent cancellation, alignment, the unsaved dot under forced colours, and whole status bar segments and search box labels from 1024 px up.')
} catch (error) {
  const page = await application.firstWindow()
  await page.screenshot({ path: artifact('workbench-failure.png') }).catch(() => {})
  // CI keeps screenshots only as artifacts, so the log also names the open query tabs, dialogs, and alerts.
  console.log(await page.evaluate(() => {
    const describe = element => ({ label: element.getAttribute('aria-label') ?? document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent ?? null, className: String(element.className), hidden: !element.getClientRects().length, text: element.textContent.slice(0, 200), html: element.outerHTML.slice(0, 300) })
    return { title: document.title, focused: document.activeElement?.outerHTML.slice(0, 500), hasFocus: document.hasFocus(), tabs: [...document.querySelectorAll('[role="tablist"][aria-label="Query documents"] [role="tab"]')].map(tab => tab.getAttribute('aria-label')), dialogs: [...document.querySelectorAll('[role="dialog"], dialog')].map(describe), alerts: [...document.querySelectorAll('[role="alert"]')].map(describe) }
  }))
  throw error
} finally {
  await chmod(crowdedQuery, 0o644).catch(() => {})
  await dialogs({ closeResponse: 1, holdSave: false, holdConfirm: false }).catch(() => {})
  await application.evaluate(() => { globalThis.variaReleaseSave?.(); globalThis.variaReleaseConfirm?.() }).catch(() => {})
  await rm(join(control, 'hold'), { recursive: true, force: true })
  const cleanupPage = await application.firstWindow().catch(() => undefined)
  if (cleanupPage) await expect(toolbarButton(cleanupPage, 'Open')).toBeEnabled().catch(() => {})
  await application.close()
  await rm(profile, { recursive: true, force: true })
  await rm(control, { recursive: true, force: true })
}
