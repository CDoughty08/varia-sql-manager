import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { explorerRow, explorerStatics, explorerTree } from './fixtures/explorer-tree.mjs'
import { activeDocumentName, backendReady, connectDialogWindow, documentTabs, editorText as editorTextOf, messages, part, pressToClose, queryDatabase, quickInput, quickInputActive, quickInputBox, quickInputMessage, quickInputRows, searchBox, submitConnect, expectEditorShown, dialogClosed, editorTextbox } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'palette-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const appearanceFile = join(profile, 'appearance.json')
let application
let page
const failures = []
const watchdog = setTimeout(() => { console.error('Palette suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 180000)

async function launch() {
  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
  await application.evaluate(({ dialog }) => {
    dialog.showSaveDialog = async () => ({ canceled: true })
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
    // Unsaved queries make a normal exit ask first; answer Don't Save.
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
}
async function nativeKey(keyCode, modifiers = []) {
  await application.evaluate(({ BrowserWindow }, key) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    contents.sendInputEvent({ type: 'keyDown', ...key })
    contents.sendInputEvent({ type: 'keyUp', ...key })
  }, { keyCode, modifiers })
}
// Every theme change rebuilds the application menu, so items are looked up afresh each time.
const menuItem = id => application.evaluate(({ Menu }, itemId) => {
  const item = Menu.getApplicationMenu().getMenuItemById(itemId)
  return item ? { enabled: item.enabled, checked: item.checked } : null
}, id)
const clickMenu = id => application.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu().getMenuItemById(itemId).click(), id)
const calls = method => application.evaluate((_electron, name) => globalThis.variaCalls.filter(call => call.method === name).length, method)
const textbox = () => editorTextbox(page)
const editorText = () => editorTextOf(page)
const tabs = () => documentTabs(page).getByRole('tab')
const selectedTab = () => activeDocumentName(page)
const widget = () => quickInput(page)
const combobox = name => page.getByRole('combobox', { name, exact: true })
const activeId = () => quickInputBox(page).getAttribute('aria-activedescendant')
/** The option aria-activedescendant names, as the screen reader sees it. */
const activeOption = () => page.evaluate(widget => {
  const id = document.querySelector(widget + ' [role="combobox"]')?.getAttribute('aria-activedescendant')
  const option = id ? document.getElementById(id) : null
  return option && { role: option.getAttribute('role'), selected: option.getAttribute('aria-selected'), disabled: option.getAttribute('aria-disabled'), name: option.getAttribute('aria-label'), text: option.textContent }
}, part.quickInput)
const variable = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--varia-editor-background').trim().toLowerCase())
const windowBackground = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase())
// expect.poll does not retry a callback that throws, and appearance.json appears only after the first choice.
const appearance = () => readFile(appearanceFile, 'utf8').catch(() => null)
async function typeSql(sql) {
  await textbox().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  await expect.poll(editorText).toContain(sql.replaceAll(' ', '\u00a0'))
}
/** Opens the command palette from the editor and filters it, checking which command Enter would run. */
async function palette(filter, expected) {
  await textbox().focus()
  await page.keyboard.press('F1')
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.type(filter)
  await expect.poll(async () => (await activeOption())?.name).toMatch(new RegExp('^' + expected))
}
async function themePicker() {
  await palette('color theme', 'Preferences: Color Theme…')
  await page.keyboard.press('Enter')
  await expect(combobox('Select Color Theme')).toBeFocused()
}

try {
  await launch()

  // 1. F1 in the editor opens the palette in '>' mode with an active option; Escape puts focus back.
  await textbox().focus()
  await page.keyboard.press('F1')
  await expect(combobox('Command Palette')).toBeFocused()
  await expect(combobox('Command Palette')).toHaveValue('>')
  expect(await activeOption()).toMatchObject({ role: 'option', selected: 'true' })
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  await expect(widget()).toHaveCount(0)
  // F10 closes the palette for the menu bar; Escape there returns to the editor, since the palette's input is gone.
  await page.keyboard.press('F1')
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.press('F10')
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeFocused()
  await expect(widget()).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()

  // 2. Filtering shows the key; Enter runs the command and returns focus to the editor.
  await page.keyboard.press('Control+Shift+P')
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.type('new query')
  await expect.poll(async () => (await activeOption())?.text).toContain('File: New Query')
  expect((await activeOption()).text).toContain('Ctrl+N')
  // The key keeps a visible outline on the active row's fill, and an edge marks the row by more than its hue.
  expect(await quickInputActive(page).locator('kbd').evaluate(kbd => { const style = getComputedStyle(kbd); return style.borderTopColor === style.color })).toBe(true)
  expect(await quickInputActive(page).evaluate(row => getComputedStyle(row).boxShadow)).toMatch(/inset/)
  await page.keyboard.press('Enter')
  await expect(tabs()).toHaveCount(2)
  await expect(widget()).toHaveCount(0)
  await expect(textbox()).toBeFocused()

  // 3. Keys from the operating system (sendInputEvent, through main) reach the same dispatcher.
  await nativeKey('P', ['control', 'shift'])
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(widget()).toHaveCount(0)
  console.log('Palette checks: F1, Ctrl+Shift+P, and native keys open the palette; Enter runs a command; Escape restores focus.')

  // 4. Keyboard navigation, Tab containment, and the result count announcement.
  await textbox().focus()
  await page.keyboard.press('F1')
  const seen = [await activeId()]
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'Control+End', 'Control+Home']) {
    await page.keyboard.press(key)
    await expect.poll(activeId).not.toBe(seen.at(-1))
    seen.push(await activeId())
  }
  expect(seen[4]).not.toBe(seen[0])
  expect(seen[5]).toBe(seen[0])
  await page.keyboard.press('Tab')
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.type('zzzz')
  await expect(widget().getByRole('status')).toHaveText('No matching commands')
  await expect(widget().locator(part.quickInputEmpty)).toHaveText('No matching commands')
  await page.keyboard.press('Escape')

  // 5. Focus is back in the editor before the command runs, so Undo acts on the editor.
  await typeSql('SELECT 1;')
  await palette('edit undo', 'Edit: Undo')
  await page.keyboard.press('Enter')
  await expect.poll(editorText).not.toContain('SELECT\u00a01;')
  // Edit \u203a Undo from the menu (how \u2318Z in the input arrives on macOS) undoes the palette's text and leaves it open.
  await typeSql('SELECT 7;')
  await textbox().focus()
  await page.keyboard.press('F1')
  await page.keyboard.type('abc')
  await clickMenu('edit.undo')
  await expect(combobox('Command Palette')).not.toHaveValue('>abc')
  await expect(combobox('Command Palette')).toBeFocused()
  expect(await editorText()).toContain('SELECT\u00a07;')
  // So do Select All and Delete, which the macOS menu bar runs as commands (\u2318A in the input arrives that way): main
  // sends their ids as it does there, and they select and delete the palette's text, not the editor's.
  await page.keyboard.type('def')
  const field = widget().getByRole('combobox')
  const sendCommand = id => application.evaluate(({ BrowserWindow }, command) => BrowserWindow.getAllWindows()[0].webContents.send('varia:command', command), id)
  await sendCommand('edit.selectAll')
  await expect.poll(() => field.evaluate(input => input.value.length > 0 && input.selectionStart === 0 && input.selectionEnd === input.value.length)).toBe(true)
  await expect(field).toBeFocused()
  await sendCommand('edit.delete')
  await expect(field).toHaveValue('')
  await expect(widget()).toHaveCount(1)
  expect(await editorText()).toContain('SELECT\u00a07;')
  await page.keyboard.press('Escape')

  // 6. A disabled command explains itself and keeps the palette open.
  await palette('cancel', 'Query: Cancel Executing Query')
  // aria-disabled says it is unavailable; the name does not repeat it.
  expect(await activeOption()).toMatchObject({ disabled: 'true', name: 'Query: Cancel Executing Query, Alt+Pause' })
  // Matches on a dimmed row are dimmed too, and so is the key of the active one. (A row found by a keyword, such as
  // Script As… by "execute", highlights nothing.)
  expect(await quickInputRows(page).and(page.locator(`[aria-disabled="true"][aria-selected="false"]:has(${part.quickInputLabel} ${part.quickInputHighlight})`)).first().evaluate((row, part) => getComputedStyle(row.querySelector(part.quickInputHighlight)).color === getComputedStyle(row.querySelector(part.quickInputLabel)).color, part)).toBe(true)
  expect(await quickInput(page).getByRole('option', { selected: true, disabled: true }).evaluate((row, label) => getComputedStyle(row.querySelector('kbd')).color === getComputedStyle(row.querySelector(label)).color, part.quickInputLabel)).toBe(true)
  // The live region stays in the accessibility tree while empty, so the hint is announced when it arrives.
  const message = quickInputMessage(page)
  expect(await message.evaluate(element => getComputedStyle(element).display)).not.toBe('none')
  await page.keyboard.press('Enter')
  await expect(message).toHaveText('Query: Cancel Executing Query · No query is running in this tab.')
  await expect(combobox('Command Palette')).toBeFocused()
  // Enter again puts the hint in a new text node, so it is announced again.
  await message.locator('span').evaluate(span => { span.dataset.announced = 'true' })
  await page.keyboard.press('Enter')
  await expect(message.locator('span')).not.toHaveAttribute('data-announced', 'true')
  await expect(message).toHaveText('Query: Cancel Executing Query · No query is running in this tab.')
  await page.screenshot({ path: resolve('artifacts', 'palette-dark.png') })
  // A click on another disabled row answers for that row and makes it the active one, and no row moves under the pointer.
  await page.keyboard.press('ArrowDown')
  await expect(message).toBeEmpty()
  const rows = quickInputRows(page), rowTop = async () => (await rows.first().boundingBox()).y, restingTop = await rowTop()
  // The row is aria-disabled, which Playwright otherwise waits on; this is still a mouse click where the row is.
  await rows.nth(2).click({ force: true })
  await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'true')
  await expect(message).toHaveText(`${await rows.nth(2).getAttribute('aria-label')} \u00b7 Nothing is being scripted.`)
  expect(await rowTop()).toBe(restingTop)
  await page.keyboard.press('Escape')
  console.log('Palette checks: keyboard navigation, focus restored before commands run, and disabled-command hints.')

  // 7. The native menu bridge: clicks run commands, items follow the renderer's state, and Alt+Q opens the Query menu.
  await clickMenu('workbench.showCommands')
  await expect(combobox('Command Palette')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect.poll(() => menuItem('query.cancel')).toMatchObject({ enabled: false })
  await textbox().focus()
  await page.keyboard.press('Alt+Z')
  await expect.poll(() => menuItem('editor.toggleWordWrap')).toMatchObject({ checked: true })
  await clickMenu('editor.toggleWordWrap')
  await expect.poll(() => menuItem('editor.toggleWordWrap')).toMatchObject({ checked: false })
  // The title-bar Query menu opens with its first item focused; the custom menus show the same enablement.
  await textbox().focus()
  await page.keyboard.press('Alt+q')
  const queryMenu = page.getByRole('menu', { name: 'Query', exact: true })
  await expect(queryMenu).toBeVisible()
  await expect(queryMenu.getByRole('menuitem', { name: 'Connection', exact: true })).toBeFocused()
  await expect(queryMenu.getByRole('menuitem', { name: 'Cancel Executing Query', exact: true })).toHaveAttribute('aria-disabled', 'true')
  // Execute is enabled without a connection: it connects first.
  await expect(queryMenu.getByRole('menuitem', { name: 'Execute', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(textbox()).toBeFocused()
  console.log('Palette checks: native menu clicks, enablement, checkbox state, and the Query menu mnemonic.')

  // Stub SQL responses so connected commands run without a server.
  const health = await page.evaluate(() => window.varia.health())
  expect(health.ok).toBe(true)
  await application.evaluate(({ ipcMain }, { realHealth, statics }) => {
    globalThis.variaCalls = []
    globalThis.variaConnections = {}
    ipcMain.removeHandler('varia:connections-accept')
    ipcMain.handle('varia:connections-accept', () => ({ ok: true, value: { accepted: true, retained: true } }))
    ipcMain.removeHandler('varia:request')
    ipcMain.handle('varia:request', async (_event, method, params, context) => {
      globalThis.variaCalls.push({ method, params })
      if (method === 'system.health') return { ok: true, value: realHealth }
      if (method === 'connections.connect') {
        const principalId = 'sid:' + Buffer.from(params.username || 'fixture-account').toString('hex')
        const info = { id: crypto.randomUUID(), server: params.server, database: params.database || 'master', serverVersion: '17.0.test',
          generation: 1, targetId: context?.targetId ?? crypto.randomUUID(), principalId,
          authentication: { principal: { provider: 'sqlserver', authentication: params.authentication, id: principalId } } }
        globalThis.variaConnections[info.id] = info
        return { ok: true, value: info }
      }
      if (method === 'connections.disconnect') { delete globalThis.variaConnections[params.connectionId]; return { ok: true, value: { disconnected: true } } }
      if (method === 'databases.list') return { ok: true, value: [
        { name: 'master', isSystem: true, isSnapshot: false },
        { name: 'tempdb', isSystem: true, isSnapshot: false },
        { name: 'AppData', isSystem: false, isSnapshot: false },
        { name: 'AppData_Snapshot', isSystem: false, isSnapshot: true }
      ] }
      // Object Explorer: the catalogue's static folders, and AppData in Databases.
      if (method === 'explorer.children') {
        const { node } = params, owner = node.type === 'object' ? node.object : node.owner
        const nodes = (node.type === 'object' ? statics.objects[node.object.kind] : statics.folders[node.folder]).map(folder => ({ ref: { type: 'folder', owner, folder }, label: statics.labels[folder], icon: 'folder', hasChildren: true }))
        if (node.type === 'folder' && node.folder === 'databases') nodes.push({ ref: { type: 'object', object: { kind: 'database', name: 'AppData' } }, label: 'AppData', icon: 'database', hasChildren: true })
        return { ok: true, value: { nodes, total: nodes.length, elapsedMs: 1 } }
      }
      // Search Objects' index: the AppData database, found by a part of its name.
      const index = { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true }
      if (method === 'explorer.index') return { ok: true, value: { status: index, elapsedMs: 1 } }
      if (method === 'explorer.search') {
        const at = 'appdata'.indexOf(params.text.toLowerCase())
        const hits = at < 0 ? [] : [{ object: { kind: 'database', name: 'AppData' }, folder: 'databases', label: 'AppData', range: [at, params.text.length] }]
        return { ok: true, value: { hits, total: hits.length, partial: false, elapsedMs: 1, index } }
      }
      if (method === 'query.session.close') return { ok: true, value: { closed: true } }
      if (method === 'query.session.state') return { ok: true, value: { transactionCount: 0, checked: true } }
      // Rows live in the backend's result store, which a stub does not have; the summary's messages carry the target.
      if (method === 'query.execute') return { ok: true, value: {
        resultSets: [], discardedResultSets: 0, messages: [{ text: `Executed on ${globalThis.variaConnections[params.connectionId].server} in ${params.database}`, kind: 'info' }],
        recordsAffected: -1, elapsedMs: 1, status: 'completed', completedBatches: 1, totalBatches: 1, database: params.database, messagesTruncated: false, budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, generation: 1, seq: 1 },
        completedAt: '2026-10-09T12:00:00.0000000+00:00'
      } }
      return { ok: false, error: 'Unsupported test operation.' }
    })
  }, { realHealth: health.value, statics: explorerStatics() })

  // 8. F5 on the disconnected query opens Connect and runs it once connected, as in SSMS; Ctrl+U picks the query's database.
  await expect.poll(() => menuItem('query.execute')).toMatchObject({ enabled: true })
  await textbox().focus()
  await page.keyboard.press('F5')
  const { window: f5Win, dialog: f5Dialog } = await connectDialogWindow(application)
  expect(await calls('query.execute')).toBe(0)
  await f5Dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await f5Dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(f5Win, f5Dialog)
  const explorer = await explorerRow(page, 'server-a')
  await expect(explorer).toBeVisible()
  await expect.poll(() => calls('query.execute')).toBe(1)
  await expect(messages(page)).toContainText('Executed on server-a in master')
  await textbox().focus()
  await page.keyboard.press('Control+U')
  await expect(combobox('Change Database')).toBeFocused()
  for (const name of ['master', 'tempdb', 'AppData', 'AppData_Snapshot']) await expect(widget().getByRole('option', { name: new RegExp('^' + name + '(,|$)') })).toHaveCount(1)
  await page.keyboard.type('AppD')
  await page.keyboard.press('Enter')
  await expect(queryDatabase(page)).toHaveValue('AppData')
  await expect(textbox()).toBeFocused()

  // 9. Ctrl+K belongs to the editor: Ctrl+K Ctrl+U uncomments instead of opening Change Database. SSMS comments with --
  // and no space, and Uncomment Selection removes only the --.
  await typeSql('--x')
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+K')
  await page.keyboard.press('Control+U')
  await expect.poll(editorText).toBe('x')
  await expect(widget()).toHaveCount(0)

  // 10. F5 refreshes Object Explorer's selected node when the tree has focus, and executes in the editor.
  const listed = await calls('explorer.children')
  await explorer.click()
  await expect(explorerTree(page)).toBeFocused()
  const beforeRefresh = await calls('query.execute')
  await textbox().focus()
  // Dispatch in the focus turn, before Monaco's deferred widget-blur event. An event-derived editor focus flag can
  // otherwise steal this F5 from the tree and execute SQL even though the browser already focused Object Explorer.
  await explorerTree(page).evaluate(tree => {
    tree.focus()
    tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', code: 'F5', bubbles: true, cancelable: true }))
    tree.dispatchEvent(new KeyboardEvent('keyup', { key: 'F5', code: 'F5', bubbles: true, cancelable: true }))
  })
  await expect.poll(() => calls('explorer.children')).toBeGreaterThan(listed)
  expect(await calls('query.execute')).toBe(beforeRefresh)
  const executed = await calls('query.execute')
  await textbox().focus()
  await page.keyboard.press('F5')
  await expect.poll(() => calls('query.execute')).toBe(executed + 1)
  await expect(messages(page)).toContainText('Executed on server-a in AppData')
  // F8 moves focus to Object Explorer, as in SSMS, so the F5 after it refreshes rather than executes.
  await textbox().focus()
  const refreshed = await calls('explorer.children'), ran = await calls('query.execute')
  await page.keyboard.press('F8')
  await expect(explorerTree(page)).toBeFocused()
  await page.keyboard.press('F5')
  await expect.poll(() => calls('explorer.children')).toBeGreaterThan(refreshed)
  expect(await calls('query.execute')).toBe(ran)

  // 11. A double-click or a held Enter on a command that opens a picker picks nothing there, and choosing the query's
  // own server again keeps its session.
  const disconnects = await calls('connections.disconnect'), comboboxName = () => quickInputBox(page).getAttribute('aria-label')
  await palette('disconnect from', 'Connection: Disconnect from Server…')
  await quickInputActive(page).dblclick()
  expect(await comboboxName()).toBe('Disconnect from Server')
  await expect(combobox('Disconnect from Server')).toBeFocused()
  await page.keyboard.press('Escape')
  await palette('disconnect from', 'Connection: Disconnect from Server…')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  expect(await comboboxName()).toBe('Disconnect from Server')
  await page.keyboard.press('Escape')
  await expect(widget()).toHaveCount(0)
  expect(await calls('connections.disconnect')).toBe(disconnects)
  await expect(explorer).toBeVisible()
  const closes = await calls('query.session.close')
  await palette('change connection', 'Query: Change Connection…')
  await page.keyboard.press('Enter')
  await expect(combobox('Change Connection')).toBeFocused()
  expect((await activeOption()).name).toMatch(/^server-a,/)
  await page.keyboard.press('Enter')
  await expect(widget()).toHaveCount(0)
  expect(await calls('query.session.close')).toBe(closes)

  // 12. Go to Query opens on the previous query, so Ctrl+P then Enter switches between the last two.
  const current = await selectedTab()
  await textbox().focus()
  await page.keyboard.press('Control+P')
  await expect(combobox('Go to Query')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(selectedTab).not.toBe(current)
  await expect(textbox()).toBeFocused()
  console.log('Palette checks: database picker, chord pass-through, F5 by focus, F8 focus, double-click and held Enter guards, the current server kept, and Go to Query.')

  // 12b. The header's search box opens Search over open queries, commands, and the servers' objects, which Search Objects'
  // index answers (the tree has loaded none of them); a found object's folders load and open, it is selected, and Object
  // Explorer takes focus.
  await textbox().focus()
  // View › Search (and Ctrl+Q) opens Search where F1 opens the palette, centred at the top; the search box drops it down
  // below itself.
  const centre = box => box.x + box.width / 2
  await clickMenu('workbench.search')
  await expect(combobox('Search')).toBeFocused()
  expect(Math.abs(centre(await widget().boundingBox()) - await page.evaluate(() => window.innerWidth / 2))).toBeLessThan(1)
  await page.keyboard.press('Escape')
  await expect(widget()).toHaveCount(0)
  await searchBox(page).click()
  await expect(combobox('Search')).toBeFocused()
  const [dropped, box] = [await widget().boundingBox(), await searchBox(page).boundingBox()]
  expect([Math.abs(centre(dropped) - centre(box)) < 1, dropped.y >= box.y + box.height, dropped.y - (box.y + box.height) < 8]).toEqual([true, true, true])
  await page.keyboard.insertText('appdat')
  // The index's hit, with its server, then the way to the Search Objects tab.
  const found = quickInput(page).getByRole('option', { name: /^AppData, server-a/ })
  await expect(found).toHaveCount(1)
  await expect(quickInputRows(page).last()).toContainText('See all in Search Objects')
  await found.click()
  await expect(widget()).toHaveCount(0)
  const appData = await explorerRow(page, 'server-a', 'Databases', 'AppData')
  await expect(appData).toHaveAttribute('aria-selected', 'true')
  await expect(explorerTree(page)).toBeFocused()
  console.log('Palette checks: the header\'s search box drops Search down below itself, finds an object Object Explorer has not loaded through Search Objects and reveals it.')

  // 13. Behind a modal dialog, workbench keys neither run nor are consumed, and Edit › Undo (how ⌘Z arrives on macOS)
  // does not reach into the editor behind it.
  await typeSql('SELECT 42;')
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  const { window: connectWin, dialog } = await connectDialogWindow(application)
  await connectWin.keyboard.press('F1')
  await connectWin.keyboard.press('Control+N')
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true })
  await cancel.focus()
  // The workbench's command listener comes first, so once this one has seen the click, Undo has run.
  await page.evaluate(() => { globalThis.variaSeenCommands = []; globalThis.variaStopSeeing = window.varia.onCommand(id => globalThis.variaSeenCommands.push(id)) })
  await clickMenu('edit.undo')
  await expect.poll(() => page.evaluate(() => globalThis.variaSeenCommands.length)).toBe(1)
  await page.evaluate(() => globalThis.variaStopSeeing())
  await expect(cancel).toBeFocused()
  expect(await editorText()).toContain('SELECT\u00a042;')
  await pressToClose(connectWin, 'Escape')
  await dialogClosed(connectWin, 'Connect')
  await expect(widget()).toHaveCount(0)
  await expect(tabs()).toHaveCount(2)

  // 14. The Color Theme picker previews without saving, Escape restores, and Enter chooses like the menu.
  const saved = await appearance()
  await themePicker()
  await page.keyboard.type('varia light')
  await expect.poll(variable).toBe('#ffffff')
  await expect.poll(windowBackground).toBe('#ffffff')
  expect(await appearance()).toBe(saved)
  await page.keyboard.press('Escape')
  await expect.poll(variable).toBe('#16181d')
  await expect.poll(windowBackground).toBe('#16181d')
  expect(await appearance()).toBe(saved)
  await themePicker()
  await page.keyboard.type('varia light')
  await expect.poll(variable).toBe('#ffffff')
  await page.keyboard.press('Enter')
  await expect.poll(async () => JSON.parse(await appearance() ?? '{}').mode).toBe('light')
  await expect.poll(() => menuItem('theme.mode.light')).toMatchObject({ checked: true })
  await expect(textbox()).toBeFocused()
  await palette('cancel', 'Query: Cancel Executing Query')
  await page.keyboard.press('Enter')
  await expect(quickInputMessage(page)).not.toBeEmpty()
  await page.screenshot({ path: resolve('artifacts', 'palette-light.png') })
  await page.keyboard.press('Escape')
  await themePicker()
  await page.keyboard.type('dark')
  await page.keyboard.press('Enter')
  await expect.poll(async () => JSON.parse(await appearance() ?? '{}').mode).toBe('dark')
  await expect.poll(variable).toBe('#16181d')
  await expect.poll(windowBackground).toBe('#16181d')
  console.log('Palette checks: modal dialogs block workbench keys; the Color Theme picker previews, cancels, and chooses.')

  // 15. An Enter that ends an IME composition never accepts a row.
  await palette('new query', 'File: New Query')
  await quickInputBox(page).evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
  // Keys are handled in order, so had that Enter accepted the row, this key would reach the new query instead.
  await page.keyboard.type('x')
  await expect(combobox('Command Palette')).toHaveValue('>new queryx')
  await expect(combobox('Command Palette')).toBeFocused()
  await expect(tabs()).toHaveCount(2)
  await page.keyboard.press('Escape')

  // 16. Rapid open and close, long input, and the codicon font.
  await textbox().focus()
  for (let round = 0; round < 20; round++) { await page.keyboard.press('F1'); await page.keyboard.press('Escape') }
  await expect(widget()).toHaveCount(0)
  await expect(textbox()).toBeFocused()
  await page.keyboard.press('F1')
  await page.keyboard.insertText('x'.repeat(200))
  await expect(widget().getByRole('status')).toHaveText('No matching commands')
  await page.keyboard.press('Escape')
  await expect(widget()).toHaveCount(0)
  expect(await page.evaluate(async () => (await document.fonts.load('16px codicon')).length)).toBeGreaterThan(0)
  await page.keyboard.press('F1')
  expect(await widget().locator('.codicon').first().evaluate(element => getComputedStyle(element).fontFamily)).toMatch(/codicon/)
  await page.keyboard.press('Escape')
  expect(failures).toEqual([])

  // 17. Recently used commands come first, and survive a restart.
  await palette('reset layout', 'View: Reset Window Layout')
  await page.keyboard.press('Enter')
  await expect(widget()).toHaveCount(0)
  await textbox().focus()
  await page.keyboard.press('F1')
  await expect(quickInputRows(page).first()).toContainText('View: Reset Window Layout')
  await expect(quickInputRows(page).first()).toContainText('Recently used')
  await page.keyboard.press('Escape')
  await application.evaluate(({ session }) => session.defaultSession.flushStorageData())
  await application.close()
  await launch()
  await textbox().focus()
  await page.keyboard.press('F1')
  await expect(quickInputRows(page).first()).toContainText('View: Reset Window Layout')
  await page.keyboard.press('Escape')
  expect(failures).toEqual([])
  console.log('Palette checks passed: open and close paths, keyboard navigation, focus restoration, disabled hints, native menu state, pickers, chord pass-through, F5 by focus, Go to Query, modal blocking, theme preview, IME, robustness, codicons, and recently used commands across a restart.')
} catch (error) {
  await page?.screenshot({ path: resolve('artifacts', 'palette-failure.png') }).catch(() => {})
  console.log(await page?.evaluate(() => ({ focused: document.activeElement?.outerHTML.slice(0, 300), errors: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent) })).catch(() => 'no page'))
  throw error
} finally {
  clearTimeout(watchdog)
  await application?.close().catch(() => application?.process()?.kill())
  await rm(profile, { recursive: true, force: true })
}
