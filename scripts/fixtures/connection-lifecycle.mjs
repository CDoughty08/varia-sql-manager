// Integrated coverage through the real main request, credential, target, query and disconnect owners. Called by the
// existing connections suite; the direct entry point is useful when diagnosing this phase alone.
import { electron, expect } from './smoke.mjs'
import { workbenchProfile } from './workbench-profile.mjs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expandExplorerPath, explorerRow, explorerTree } from './explorer-tree.mjs'
import {
  activeDocument, activeDocumentName, documentTabId, outputPane, outputView, backendReady, clickToClose, connectDialogWindow, dialogClosed, documentTab, documentTabs, editorTextbox, explorerLabel, outputStatus,
  queryServer, queryStatus, resultGrid, selectOpenDocument, submitConnect, toolbarButton
} from './ui.mjs'
import { parseCalls } from './call-log.mjs'

export async function connectionLifecycle() {
  await mkdir('artifacts', { recursive: true })
  const folder = await mkdtemp(resolve('artifacts', 'connection-lifecycle-'))
  const profile = join(folder, 'profile'), control = join(folder, 'control')
  await mkdir(control, { recursive: true })
  const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench',
    VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, VARIA_TEST_SAFE_STORAGE: 'test', VARIA_TEST_HOT_EXIT: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  const secret = 'lifecycle-secret-marker'
  let app, page, passed = false
  const failures = []
  const watchdog = setTimeout(() => { console.error('Integrated connection lifecycle timed out.'); app?.process()?.kill(); process.exitCode = 1 }, 180_000)
  const calls = async () => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => ''))
  const roots = () => explorerTree(page).locator('[role="treeitem"][aria-level="1"]')
  const disconnectDialog = () => page.getByRole('dialog', { name: /^Disconnect Lifecycle production\?$/ })
  async function launch() {
    app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
    await app.evaluate(({ dialog }) => {
      const state = globalThis.variaLifecycle = { answers: [], prompts: [] }
      dialog.showMessageBox = async (_window, options) => {
        const prompt = options ?? _window, choice = state.answers.shift()
        state.prompts.push({ title: prompt.title, message: prompt.message, buttons: prompt.buttons })
        const discard = prompt.buttons?.findIndex(button => /Don.t Save/i.test(button)) ?? -1
        return { response: choice === 'discard' && discard >= 0 ? discard : prompt.cancelId ?? 2, checkboxChecked: false }
      }
      dialog.showSaveDialog = async () => ({ canceled: true })
    })
    page = await app.firstWindow()
    page.on('pageerror', error => failures.push(error.message))
    await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
    await expect(toolbarButton(page, 'Connect')).toBeEnabled()
  }
  async function open() {
    await toolbarButton(page, 'Connect').click()
    return connectDialogWindow(app)
  }
  async function connect({ server = 'lifecycle-main', username = 'reader', password = secret, name = 'Lifecycle production', environment = 'Production' } = {}) {
    const { window, dialog } = await open()
    await dialog.getByLabel('Server Name', { exact: true }).fill(server)
    await dialog.getByLabel('Database Name', { exact: true }).fill('AppData')
    await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
    await dialog.getByLabel('Login', { exact: true }).fill(username)
    await dialog.getByLabel('Password', { exact: true }).fill(password)
    await dialog.getByLabel('Remember password', { exact: true }).check()
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByLabel('Environment', { exact: true }).selectOption(environment)
    await submitConnect(window, dialog)
  }
  async function serverAction(name, action) {
    const row = await explorerRow(page, name)
    await explorerLabel(row).click({ button: 'right' })
    await page.getByRole('menu', { name: 'Object Explorer', exact: true }).getByRole('menuitem', { name: action }).click()
  }
  async function type(text) {
    await editorTextbox(page).focus()
    await page.keyboard.insertText(text)
  }
  async function answers(choices) {
    await app.evaluate((_electron, choices) => { globalThis.variaLifecycle.answers = choices; globalThis.variaLifecycle.prompts = [] }, choices)
  }
  try {
    // A saved 0.11.2 entry and its completed migration. Only 0.12 understands the new Read-Only option.
    const previousLibrary = join(profile, 'mssql-connections.json'), previousMarker = join(profile, 'profile-migration.json')
    const marker = JSON.stringify({ version: 1, done: ['connections', 'savedPasswords', 'session', 'autoRecover'] })
    const options = { server: 'upgrade-server', database: 'master', authentication: 'windows', trustServerCertificate: false, encrypt: 'mandatory', displayName: 'Upgrade example' }
    const entry = { id: crypto.randomUUID(), options, favorite: false, registered: false, saved: true, autoReconnect: 'inherit' }
    const original = JSON.stringify({ version: 1, profiles: [entry] })
    await mkdir(profile, { recursive: true })
    await writeFile(previousLibrary, original)
    await writeFile(previousMarker, marker)
    await launch()
    const profiles = async () => {
      const result = await page.evaluate(() => window.varia.loadConnectionLibrary())
      expect(result.ok).toBe(true)
      return result.value.library.profiles
    }
    expect(await profiles()).toEqual([entry])
    const updated = { ...entry, options: { ...options, readOnly: true } }
    expect(await page.evaluate(input => window.varia.saveConnectionProfile(input), updated)).toMatchObject({ ok: true })

    // Profile policy is saved independently of transport identity, and a prior draft never bleeds into another profile.
    let { window: policyWin, dialog: policyDialog } = await open()
    await policyDialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
    await policyDialog.getByLabel('Login', { exact: true }).fill('policy-reader')
    await policyDialog.getByLabel('Server Name', { exact: true }).fill('policy-one')
    await policyDialog.getByLabel('Name', { exact: true }).fill('Policy one')
    await policyDialog.getByLabel('Reconnect on Startup', { exact: true }).selectOption('off')
    await policyDialog.getByRole('button', { name: 'Add Favorite', exact: true }).click()
    await expect(policyDialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await policyDialog.getByLabel('Reconnect on Startup', { exact: true }).selectOption('on')
    await policyDialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(policyDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled()
    await clickToClose(policyDialog.getByRole('button', { name: 'Cancel', exact: true }))
    await dialogClosed(policyWin, 'Connect')
    ;({ window: policyWin, dialog: policyDialog } = await open())
    await policyDialog.getByRole('button', { name: /^Policy one/ }).first().click()
    await expect(policyDialog.getByLabel('Reconnect on Startup', { exact: true })).toHaveValue('on')
    await policyDialog.getByRole('button', { name: 'Reset', exact: true }).click()
    await expect(policyDialog.getByLabel('Reconnect on Startup', { exact: true })).toHaveValue('inherit')
    await policyDialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
    await policyDialog.getByLabel('Login', { exact: true }).fill('policy-reader')
    await policyDialog.getByLabel('Server Name', { exact: true }).fill('policy-two')
    await policyDialog.getByLabel('Name', { exact: true }).fill('Policy two')
    await policyDialog.getByRole('button', { name: 'Add Favorite', exact: true }).click()
    await expect(policyDialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await policyDialog.getByRole('button', { name: /^Policy one/ }).first().click()
    await expect(policyDialog.getByLabel('Reconnect on Startup', { exact: true })).toHaveValue('on')
    await policyDialog.getByRole('button', { name: /^Policy two/ }).first().click()
    await expect(policyDialog.getByLabel('Reconnect on Startup', { exact: true })).toHaveValue('inherit')
    await policyDialog.getByRole('button', { name: /^Policy one/ }).first().hover()
    await policyDialog.getByRole('button', { name: 'Remove Saved Policy one', exact: true }).first().click()
    await expect(policyDialog.getByRole('button', { name: 'Remove Saved Policy one', exact: true })).toHaveCount(0)
    await policyDialog.getByRole('button', { name: /^Policy two/ }).first().hover()
    await policyDialog.getByRole('button', { name: 'Remove Saved Policy two', exact: true }).first().click()
    await expect(policyDialog.getByRole('button', { name: 'Remove Saved Policy two', exact: true })).toHaveCount(0)
    await clickToClose(policyDialog.getByRole('button', { name: 'Cancel', exact: true }))
    await dialogClosed(policyWin, 'Connect')
    await connect()
    await expect(roots()).toHaveCount(1)
    const first = await activeDocumentName(page)
    const firstOutput = outputPane(page, { documentId: await documentTabId(activeDocument(page)) })
    await type('SELECT 1 AS lifecycle_first;')
    await page.getByRole('button', { name: /^Execute(?:\s|$)/ }).click()
    await expect(outputStatus(firstOutput)).toContainText('Completed')
    await expect(resultGrid(firstOutput)).toContainText('lifecycle-main')
    await toolbarButton(page, 'New Query').click()
    const second = await activeDocumentName(page)
    await type('SELECT 2 AS lifecycle_second;')
    const queryCount = await documentTabs(page).getByRole('tab').count()
    const opens = (await calls()).filter(call => call.method === 'connections.connect').length
    await connect()
    await expect(roots()).toHaveCount(1)
    expect(await documentTabs(page).getByRole('tab').count()).toBe(queryCount)
    expect((await calls()).filter(call => call.method === 'connections.connect')).toHaveLength(opens)

    // Details edited in Connect apply to the reused transport at once: no confirmation and no new backend connection.
    await connect({ name: 'Lifecycle renamed', environment: 'Staging' })
    await expect(page.getByRole('dialog', { name: 'Use selected connection details?', exact: true })).toHaveCount(0)
    await expect(await explorerRow(page, 'Lifecycle renamed')).toBeVisible()
    await expect(roots()).toHaveCount(1)
    // Labels that come from a History entry and differ from the connection's still ask, and every outcome is exercised.
    // The server menu relabels only the connection, so its History entry (Staging) now differs from it (Test).
    await serverAction('Lifecycle renamed', 'Environment…')
    const labelling = page.getByRole('dialog', { name: 'Connection Environment', exact: true })
    await labelling.getByLabel('Environment', { exact: true }).selectOption('Test')
    await labelling.getByRole('button', { name: 'OK', exact: true }).click()
    await expect(labelling).toHaveCount(0)
    for (const action of ['Cancel', 'Keep Current Details', 'Use Selected Details']) {
      const { window: connectWin, dialog } = await open()
      await dialog.getByRole('button', { name: /^Lifecycle renamed/ }).first().click()
      await dialog.getByRole('button', { name: 'Connect', exact: true }).click()
      const confirmation = connectWin.getByRole('dialog', { name: 'Use selected connection details?', exact: true })
      await expect(confirmation).toBeVisible()
      await expect(confirmation).toContainText('Staging')
      if (action === 'Cancel') {
        await connectWin.screenshot({ path: resolve('artifacts', 'connections-details-confirmation.png') })
        await confirmation.getByRole('button', { name: action, exact: true }).click()
        await expect(dialog).toBeVisible()
        await clickToClose(dialog.getByRole('button', { name: 'Cancel', exact: true }))
      } else {
        await clickToClose(confirmation.getByRole('button', { name: action, exact: true }))
      }
      await dialogClosed(connectWin, 'Connect')
      await expect(roots()).toHaveCount(1)
      await expect(await explorerRow(page, 'Lifecycle renamed')).toHaveAttribute('aria-label', action === 'Use Selected Details' ? /, Staging environment$/ : /, Test environment$/)
    }
    // Restore the original name for the disconnect prompt, still without another backend connection.
    await connect()
    await expect(await explorerRow(page, 'Lifecycle production')).toBeVisible()
    expect((await calls()).filter(call => call.method === 'connections.connect')).toHaveLength(opens)
    await connect({ username: 'other-reader', name: 'Lifecycle reader', environment: 'Staging' })
    await expect(roots()).toHaveCount(2)
    // Ordinary connection reuse/creation never steals the current remembered query from another target.
    await selectOpenDocument(page, second)
    await expect(queryServer(page).locator('option:checked')).toContainText('Lifecycle production')
    await serverAction('Lifecycle reader', 'New Query')
    const readerQuery = await activeDocumentName(page)
    await type('SELECT 3 AS reader_query;')
    await connect({ server: 'password-check', username: 'reader', password: 'correct-horse-marker', name: 'Lifecycle retry', environment: 'Test' })
    await expect(roots()).toHaveCount(3)

    await serverAction('Lifecycle production', /^Disconnect(?:…)?$/)
    await expect(disconnectDialog()).toBeVisible()
    await expect(disconnectDialog().getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
    await page.screenshot({ path: resolve('artifacts', 'connections-disconnect-confirmation.png') })
    await disconnectDialog().getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(await explorerRow(page, 'Lifecycle production')).toHaveAttribute('aria-expanded', 'true')
    // A later dirty prompt cancellation preserves every tab and the live connection.
    await answers(['discard', 'cancel'])
    await serverAction('Lifecycle production', /^Disconnect(?:…)?$/)
    await disconnectDialog().getByRole('button', { name: 'Disconnect and Close Query Tabs', exact: true }).click()
    await expect.poll(() => app.evaluate(() => globalThis.variaLifecycle.prompts.length)).toBe(2)
    await expect(documentTab(page, first)).toBeVisible()
    await expect(documentTab(page, second)).toBeVisible()
    await expect(await explorerRow(page, 'Lifecycle production')).toHaveAttribute('aria-expanded', 'true')

    await selectOpenDocument(page, first)
    await serverAction('Lifecycle production', /^Disconnect(?:…)?$/)
    await disconnectDialog().getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
    await expect(disconnectDialog()).toHaveCount(0)
    await expect(await explorerRow(page, 'Lifecycle production')).toHaveAccessibleName(/Disconnected/)
    await expect(await explorerRow(page, 'Lifecycle production')).not.toHaveAttribute('aria-expanded', 'true')
    await expect(queryServer(page).locator('option:checked')).toContainText('Disconnected')
    await expect(resultGrid(firstOutput)).toContainText('lifecycle-main')
    await expect(outputView(firstOutput, /^Results/)).toHaveAttribute('aria-selected', 'true')
    await expect(queryStatus(page)).toContainText('Disconnected')
    await page.screenshot({ path: resolve('artifacts', 'connections-retained-results.png') })
    const beforeReconnect = (await calls()).length
    await serverAction('Lifecycle production', /^Reconnect/)
    await expect(queryServer(page).locator('option:checked')).not.toContainText('Disconnected')
    await expect(queryServer(page).locator('option:checked')).toContainText('Lifecycle production')
    expect(app.windows()).toHaveLength(1)
    const reconnected = (await calls()).slice(beforeReconnect)
    expect(reconnected.filter(call => call.method === 'connections.connect')).toHaveLength(1)
    expect(reconnected.filter(call => call.method === 'query.execute')).toHaveLength(0)
    await expect(resultGrid(firstOutput)).toContainText('lifecycle-main')
    await serverAction('Lifecycle production', 'Disconnect and Remove from Explorer')
    await disconnectDialog().getByRole('button', { name: 'Disconnect and Keep Tabs', exact: true }).click()
    await expect(roots()).toHaveCount(2)
    await expect(queryServer(page).locator('option:checked')).toContainText('Lifecycle production')
    await expect(queryServer(page).locator('option:checked')).toContainText('Disconnected')
    await expect(resultGrid(firstOutput)).toContainText('lifecycle-main')
    await connect()
    await expect(roots()).toHaveCount(3)
    await expect(queryServer(page).locator('option:checked')).not.toContainText('Disconnected')
    await expect(resultGrid(firstOutput)).toContainText('lifecycle-main')
    await answers(['discard', 'discard'])
    await serverAction('Lifecycle production', /^Disconnect(?:…)?$/)
    await disconnectDialog().getByRole('button', { name: 'Disconnect and Close Query Tabs', exact: true }).click()
    await expect(documentTab(page, first)).toHaveCount(0)
    await expect(documentTab(page, second)).toHaveCount(0)
    await expect(documentTab(page, readerQuery)).toBeVisible()
    await expect(await explorerRow(page, 'Lifecycle production')).toHaveAccessibleName(/Disconnected/)
    await expect(await explorerRow(page, 'Lifecycle production')).not.toHaveAttribute('aria-expanded', 'true')

    // Object Explorer's server order (a drag, then Move Up from the keyboard) and what a server showed expanded come back
    // after the restart; a server a close left collapsed stays collapsed.
    const names = () => explorerLabel(roots()).allTextContents()
    const before = await names()
    expect(before).toHaveLength(3)
    await roots().nth(2).dragTo(roots().nth(0), { targetPosition: { x: 40, y: 3 } })
    await expect.poll(names).toEqual([before[2], before[0], before[1]])
    await explorerLabel(await explorerRow(page, before[1])).click()
    await page.keyboard.press('Alt+ArrowUp')
    const order = [before[2], before[1], before[0]]
    await expect.poll(names).toEqual(order)
    // Move Up greys out on the first server.
    await explorerLabel(await explorerRow(page, order[0])).click({ button: 'right' })
    await expect(page.getByRole('menu', { name: 'Object Explorer', exact: true }).getByRole('menuitem', { name: 'Move Up' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expandExplorerPath(page, 'Lifecycle reader', 'Databases')
    // One remembered live server succeeds, one rejects its saved secret, and the explicit disconnect stays respected.
    const executions = (await calls()).filter(call => call.method === 'query.execute').length
    await writeFile(join(control, 'reject-passwords'), '')
    await app.close(); app = undefined
    const saved = await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8')
    expect(saved).not.toContain(secret)
    expect(saved).not.toContain('correct-horse-marker')
    expect(JSON.parse(saved).workspace.targets.filter(target => target.inExplorer).map(target => target.details.displayName)).toEqual(order)
    // Simulate a downgrade editing the original entry and creating another. Neither change should return to 0.12.
    expect(await readFile(previousLibrary, 'utf8')).toBe(original)
    expect(await readFile(previousMarker, 'utf8')).toBe(marker)
    const root = await readdir(profile)
    expect(root).not.toContain('mssql-saved-passwords.json')
    expect(root).not.toContain('WorkbenchSession')
    const added = { ...entry, id: crypto.randomUUID(), options: { ...options, server: 'downgrade-server' } }
    const downgraded = JSON.stringify({ version: 1, profiles: [{ ...entry, options: { ...options, displayName: 'Edited in 0.11' } }, added] })
    await writeFile(previousLibrary, downgraded)
    const beforeStartup = (await calls()).length
    await launch()
    const restored = await profiles()
    expect(restored.find(item => item.id === entry.id)).toEqual(updated)
    expect(restored.some(item => item.options.server === added.options.server)).toBe(false)
    expect(await readFile(previousLibrary, 'utf8')).toBe(downgraded)
    await expect(roots()).toHaveCount(3)
    await expect.poll(names).toEqual(order)
    await expect(await explorerRow(page, 'Lifecycle reader', 'Databases')).toHaveAttribute('aria-expanded', 'true')
    await expect(await explorerRow(page, 'Lifecycle reader', 'Databases', 'System Databases')).toBeVisible()
    await expect(await explorerRow(page, 'Lifecycle production')).toHaveAccessibleName(/Disconnected/)
    await expect(await explorerRow(page, 'Lifecycle reader')).toHaveAttribute('aria-expanded', 'true')
    await expect(await explorerRow(page, 'Lifecycle retry')).not.toHaveAttribute('aria-expanded', 'true')
    await selectOpenDocument(page, readerQuery)
    await expect(queryServer(page).locator('option:checked')).toContainText('Lifecycle reader')
    await expect(queryServer(page).locator('option:checked')).not.toContainText('Disconnected')
    expect((await calls()).filter(call => call.method === 'query.execute')).toHaveLength(executions)
    expect((await calls()).slice(beforeStartup).filter(call => call.method === 'connections.connect' && call.params.nonInteractive)).toHaveLength(2)
    expect(await app.evaluate(() => globalThis.variaLifecycle.prompts)).toEqual([])
    expect(failures).toEqual([])
    await page.screenshot({ path: resolve('artifacts', 'connections-startup-recovery.png') })
    passed = true
    console.log('Integrated connection lifecycle passed: 0.11 upgrade and downgrade isolation, exact reuse, changed credentials, detail choices, dirty-close cancellation, retained results, reconnect, selective close, mixed startup outcomes, Object Explorer order and expansion kept across the restart, and no automatic user SQL.')
  } catch (error) {
    await page?.screenshot({ path: resolve('artifacts', 'connection-lifecycle-failure.png') }).catch(() => {})
    console.error(`Connection lifecycle artifacts retained in ${folder}`)
    throw error
  } finally {
    clearTimeout(watchdog)
    await app?.close().catch(() => app?.process()?.kill())
    if (passed) await rm(folder, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await connectionLifecycle()
