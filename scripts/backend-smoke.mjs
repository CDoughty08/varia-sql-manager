import { electron, expect, within } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expandExplorerPath, explorerRow, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { anyResultGrid, backendBanner, backendReady, clickToClose, connectDialogWindow, connectionDot, dialogClosed, documentFrame, documentTabs, editorTextbox, errorMessagesText, expectEditorShown, explorerLabel, explorerSearchBox, explorerTree, gridCell as gridCellOf, livePill, lostServerRows, menuItemNames, messages as messagesOf, openMenus, outputStatus, outputView, part, pressToClose, queryBarButton, queryStatus, quickInputRows, statusBar as statusBarOf, submitConnect, toolbarButton } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

// Backend restarts end to end: the real backend's readiness and reload, a fake backend (tests/fixtures/backend.mjs)
// that crashes, crash-loops, and hangs on cue, a stale protocol 1 backend, and, with a live server, a real session lost
// and reconnected; the UI's responsiveness while a million stored rows are read through the results worker; and a live
// subscription relayed through that worker, acknowledged by the page.
// Main honours VARIA_TEST_BACKEND, VARIA_BACKEND_LIVENESS_MS, __variaTest, and test mode only in smoke runs.
const liveUser = process.env.VARIA_TEST_SQL_USER?.trim() ? process.env.VARIA_TEST_SQL_USER : undefined
if (process.env.VARIA_TEST_SQL_SERVER && liveUser && process.env.VARIA_TEST_SQL_PASSWORD === undefined) throw new Error('VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.')
const lostQuery = 'The SQL backend stopped while this script was running. It was not re-run.'
const newSession = 'This query opened a new SQL session. The previous session ended when the SQL backend restarted'
await mkdir('artifacts', { recursive: true })
const temporary = []
// Backends a regression could leave running after their app exits; killed at the end whatever happens.
const orphans = []
let app
let page
const failures = []
let step = 'start'
const watchdog = setTimeout(() => { console.error(`Backend suite timed out during: ${step}.`); app?.process()?.kill(); process.exit(1) }, 300000)

/** Starts the app on a new profile, or on `profile`, and returns the profile. */
async function launch(extra = {}, profile = undefined) {
  if (!profile) {
    profile = await mkdtemp(resolve('artifacts', 'backend-profile-'))
    temporary.push(profile)
  }
  const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  // Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
  app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expectEditorShown(page)
  return profile
}
/** Quits without the unsaved-query prompts (they would wait for a hidden dialog), killing the app if it hangs. */
async function close() {
  const current = app
  app = undefined
  if (!current) return
  await current.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  const closed = await within(current.close().then(() => true, () => false), 15000, () => false)
  if (!closed) current.process()?.kill('SIGKILL')
}
const hooks = () => app.evaluate(() => ({ state: globalThis.__variaTest.state(), pid: globalThis.__variaTest.pid() }))
const states = () => app.evaluate(() => globalThis.__variaTest.states.map(state => state.status + (state.generation ? ':' + state.generation : '')))
async function ready(generation) {
  await expect.poll(async () => { const { state } = await hooks(); return state.status === 'ready' && (generation === undefined || state.generation === generation) }, { timeout: 30000 }).toBe(true)
  return hooks()
}
const banner = () => backendBanner(page)
const statusBar = () => statusBarOf(page)
async function size(width, height) { await app.evaluate(({ BrowserWindow }, dimensions) => { BrowserWindow.getAllWindows()[0].setContentSize(...dimensions) }, [width, height]) }
async function typeSql(sql) {
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
}
const execute = () => queryBarButton(page, /Execute/)
async function messages() {
  await outputView(page, /^Messages/).click()
  return messagesOf(page)
}
/** A data cell of the first results grid, by row and column. */
const gridCell = (row, column) => gridCellOf(anyResultGrid(page), row, column).first()
const running = () => expect(outputStatus(page)).toContainText(/^Executing · /)
async function connectDialog() {
  await toolbarButton(page, 'Connect').click()
  return connectDialogWindow(app)
}
async function fillLogin(dialog, server, user, password) {
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  if (user) {
    await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
    await dialog.getByLabel('Login', { exact: true }).fill(user)
    await dialog.getByLabel('Password', { exact: true }).fill(password)
  } else await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await dialog.getByLabel('Trust server certificate', { exact: true }).check()
}
/** Every button of the banner lies inside the window's content area. */
async function bannerInViewport() {
  await expect(banner().getByRole('button').first()).toBeVisible()
  await expect.poll(() => banner().evaluate(element => [...element.querySelectorAll('button')].filter(button => {
    const rect = button.getBoundingClientRect()
    return rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight || rect.width === 0
  }).map(button => button.textContent))).toEqual([])
}

try {
  // 1. The real backend: protocol 2, its versions, and Ready from main's state.
  step = 'real backend'
  // The real backend with its test hooks: debug.results.synthesize stores rows without a SQL Server.
  await launch({ VARIA_BACKEND_TEST_HOOKS: '1' })
  await expect(backendReady(page)).toHaveText('Ready', { timeout: 30000 })
  const health = await page.evaluate(() => window.varia.health())
  expect(health.ok && health.value.protocolVersion).toBe(2)
  expect(health.ok && health.value.smoVersion).toMatch(/^\d+\./)
  // SQLite's native library loaded (on Linux too, through the WSL smoke).
  expect(health.ok && health.value.sqliteVersion).toMatch(/^3\.\d+\.\d+/)
  const first = await ready(1)
  const pushed = await page.evaluate(() => window.varia.getBackendState())
  expect(pushed).toEqual({ ok: true, value: first.state })
  expect(first.state.pid).toBe(first.pid)
  expect(await page.evaluate(() => typeof window.varia.restartBackend)).toBe('function')
  await expect(banner()).toHaveCount(0)

  // 7. Responsiveness: a million stored rows read window by window through the results worker. Pages are decoded off
  // the UI thread, so the UI thread never blocks for long (generous bounds: CI machines are slow and shared).
  step = 'responsiveness'
  expect(await page.evaluate(() => ({ testMode: window.varia.testMode, results: typeof window.__variaResults }))).toEqual({ testMode: true, results: 'object' })
  // Linux usually measures no long task and gaps under 150 ms even on 2 CPUs; Windows runners are slower and shared, so
  // they keep looser bounds. A read over a limit runs once more before it fails, as results-smoke's segments do: a shared
  // runner can stall one task, while a UI thread that really blocks does so in both. Closing releases the result, so each
  // read has its own.
  const linux = process.platform === 'linux'
  for (let attempt = 1; ; attempt++) {
    const synthesized = await app.evaluate(() => globalThis.__variaTest.synthesize('W1', 1000000))
    expect(synthesized).toMatchObject({ generation: 1, state: 'complete', rowsRead: 1000000, columns: expect.arrayContaining([expect.objectContaining({ name: 'id', wire: 'text' })]) })
    expect(synthesized.rowsAvailable).toBeGreaterThan(100000)
    const responsiveness = await page.evaluate(async descriptor => {
      const longTasks = []
      const observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) longTasks.push(Math.round(entry.duration)) })
      observer.observe({ type: 'longtask' })
      // Animation frames, and a timer heartbeat in case the hidden smoke window produces no frames.
      let frames = 0, frameGap = 0, timerGap = 0, running = true
      let lastFrame = performance.now(), lastTick = performance.now()
      const frame = now => { frames++; frameGap = Math.max(frameGap, now - lastFrame); lastFrame = now; if (running) requestAnimationFrame(frame) }
      requestAnimationFrame(frame)
      const tick = () => { const now = performance.now(); timerGap = Math.max(timerGap, now - lastTick); lastTick = now; if (running) setTimeout(tick, 16) }
      setTimeout(tick, 16)
      const handle = window.__variaResults.open(descriptor)
      const started = performance.now()
      let rows = 0, first = []
      for (let row = 0; row < descriptor.rowsAvailable; row += 4096) {
        const window_ = await handle.getWindow(row, 4096)
        if (row === 0) first = window_.text.slice(0, 8)
        rows += window_.count
      }
      const elapsed = performance.now() - started
      running = false
      await new Promise(resolve => setTimeout(resolve, 50))
      observer.disconnect()
      await handle.close()
      return { rows, elapsed: Math.round(elapsed), longTasks, frames, frameGap: Math.round(frameGap), timerGap: Math.round(timerGap), first, visibility: document.visibilityState }
    }, synthesized)
    console.log(`Read ${responsiveness.rows} rows in ${responsiveness.elapsed} ms (${Math.round(responsiveness.rows / responsiveness.elapsed * 1000)} rows/s); long tasks ${JSON.stringify(responsiveness.longTasks)}; ${responsiveness.frames} frames, largest frame gap ${responsiveness.frameGap} ms, largest timer gap ${responsiveness.timerGap} ms (${responsiveness.visibility} window).`)
    expect(responsiveness.rows).toBe(synthesized.rowsAvailable)
    expect(responsiveness.first).toEqual(['0', 'Customer 0000000000 GmbH', '2026-01-01 00:00:00.0000000', '0.00', '00000000-0000-4A1F-9C2E-00C04FC90000', expect.stringMatching(/^Note 0: /), '1', '0'])
    // A window that was never shown may get frames only once a second; then the timer heartbeat measures the UI thread.
    const gap = responsiveness.frames >= responsiveness.elapsed / 100 ? responsiveness.frameGap : responsiveness.timerGap
    const within = responsiveness.longTasks.every(duration => duration <= (linux ? 100 : 250)) && (linux || responsiveness.longTasks.length <= 2) && gap <= (linux ? 300 : 500)
    if (within) break
    if (attempt === 2) throw new Error(`The UI thread was blocked in both reads: long tasks ${JSON.stringify(responsiveness.longTasks)}, largest gap ${gap} ms`)
    console.log('Responsiveness: over a limit; reading once more.')
  }
  console.log('Responsiveness passed: a million synthetic rows read through the results worker without blocking the UI.')

  // 7b. A live subscription through the real results worker and port to the backend's debug.synthetic source: each tick's
  // table opens as a handle, a tick the page does not acknowledge holds the source, retired revisions are released, and
  // cancelling releases the rest.
  step = 'live relay'
  const relayed = await page.evaluate(async () => {
    const client = window.__variaResults, ticks = [], handles = []
    let held
    const params = {
      subscriptionId: '3f0e8c52-6a1d-4c8e-9b7a-2d5f6e7a8b9c', connectionId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', source: 'debug.synthetic',
      probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000 }, { probe: 'debug.synthetic.metrics', intervalMs: 1000 }], args: { tickMs: 50, rows: 5 }
    }
    const stream = client.live(params, (event, bytes) => {
      if (event.type === 'live.tick') {
        ticks.push(event)
        for (const sample of event.samples) for (const table of sample.tables ?? []) handles.push(client.open(table.descriptor))
      }
      // The fourth tick is held: the source must sample nothing until it is acknowledged.
      if (ticks.length === 4 && held === undefined) { held = bytes; return }
      stream.ack(bytes)
    })
    const until = async test => { const end = performance.now() + 15000; while (!test()) { if (performance.now() > end) throw new Error(`Live relay timed out after ${ticks.length} ticks.`); await new Promise(resolve => setTimeout(resolve, 20)) } }
    await until(() => held !== undefined)
    const heldAt = ticks.length
    await new Promise(resolve => setTimeout(resolve, 600))
    const whileHeld = ticks.length - heldAt
    const newest = await handles.at(-1).getWindow(0, 10)
    stream.ack(held)
    await until(() => ticks.length >= heldAt + 2)
    const firstState = handles[0].getSnapshot().state
    stream.cancel()
    const end = await stream.done
    return { whileHeld, rows: newest.count, columns: newest.colEnd, firstState, end: end.ok ? end.value.ended : end.code, released: handles.every(handle => handle.getSnapshot().state === 'released'), streams: client.liveStreams }
  })
  expect(relayed).toEqual({ whileHeld: 0, rows: 5, columns: 3, firstState: 'released', end: 'cancelled', released: true, streams: 0 })
  console.log('Live relay passed: ticks from the backend reach the page through the worker, wait for their acknowledgement, and release their tables.')

  step = 'reload'
  // 6. A workbench reload ends the generation with the page that owned it; the new page shows no banner.
  await page.reload()
  await expectEditorShown(page)
  const reloaded = await ready(2)
  expect(reloaded.pid).not.toBe(first.pid)
  await expect(backendReady(page)).toHaveText('Ready')
  await expect(banner()).toHaveCount(0)

  // 8. Live: a real session is lost with its backend, nothing is re-run, and Reconnect opens a new session.
  if (process.env.VARIA_TEST_SQL_SERVER) {
    step = 'live session loss'
    const { window: liveWin, dialog } = await connectDialog()
    await fillLogin(dialog, process.env.VARIA_TEST_SQL_SERVER, liveUser, process.env.VARIA_TEST_SQL_PASSWORD)
    await submitConnect(liveWin, dialog, { timeout: 30000 })
    await typeSql("CREATE TABLE #varia_session_marker (id int); SELECT OBJECT_ID('tempdb..#varia_session_marker') AS marker;")
    await execute().click()
    await expect(gridCell(0, 0)).not.toHaveText('NULL', { timeout: 30000 })
    await expect(gridCell(0, 0)).not.toHaveText('', { timeout: 30000 })
    await typeSql("WAITFOR DELAY '00:00:30';")
    await execute().click()
    await running()
    const before = await hooks()
    await app.evaluate(() => globalThis.__variaTest.kill())
    await expect.poll(() => errorMessagesText(page), { timeout: 30000 }).toContain(lostQuery)
    await expect(outputStatus(page)).toHaveText('The SQL backend stopped while this query was running.')
    const after = await ready(before.state.generation + 1)
    expect(after.pid).not.toBe(before.pid)
    await expect(banner()).toContainText('1 connection was lost and 1 running query was stopped. Nothing was re-run.')
    await expect(lostServerRows(page)).toContainText('Disconnected · Backend stopped')
    await lostServerRows(page).getByRole('button', { name: /^Reconnect/ }).click()
    // Windows Authentication reconnects directly. This SQL login's password was used once.
    if (liveUser) {
      const { window: reconnectWin, dialog } = await connectDialogWindow(app)
      await expect(dialog.getByLabel('Server Name', { exact: true })).toHaveValue(process.env.VARIA_TEST_SQL_SERVER)
      await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('')
      await dialog.getByLabel('Password', { exact: true }).fill(process.env.VARIA_TEST_SQL_PASSWORD)
      await clickToClose(dialog.getByRole('button', { name: 'Update Credentials and Reconnect', exact: true }))
      await dialogClosed(reconnectWin, 'Connect', { timeout: 30000 })
    }
    await expect(lostServerRows(page)).toHaveCount(0, { timeout: 30000 })
    // SPIDs can be reused, so the old session's temporary table shows whether the session is new.
    await typeSql("SELECT OBJECT_ID('tempdb..#varia_session_marker') AS marker;")
    await execute().click()
    await expect(gridCell(0, 0)).toHaveText('NULL', { timeout: 30000 })
    await expect(await messages()).toContainText(newSession)
    console.log('Live session loss passed: the killed backend did not re-run the script, and Reconnect opened a new session.')
  }
  await close()

  // 2, 3 and 5: a fake backend that crashes, crash-loops, and hangs on cue.
  step = 'crash during execute'
  const control = await mkdtemp(resolve('artifacts', 'backend-control-'))
  temporary.push(control)
  await mkdir(join(control, 'hold'))
  const calls = async () => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => ''))
  await launch({ VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, VARIA_BACKEND_LIVENESS_MS: '2000' })
  await expect(backendReady(page, 'fake')).toHaveText('Ready')
  let { window: crashWin, dialog } = await connectDialog()
  await fillLogin(dialog, 'crash-server', 'reader', 'smoke-password-marker')
  await submitConnect(crashWin, dialog)
  await expect(await explorerRow(page, 'crash-server')).toBeVisible()
  // A long action's progress (D1c): main checks the backend's action.progress EVENTs and pushes them to the window that sent the
  // request, at most 4 a second (each step's start at once, the latest held percent at the interval's end), with only the
  // request id, step and percent. Which of step 0's two EVENTs goes depends on when main reads them, so only what holds either
  // way is asserted.
  await expect.poll(async () => (await calls()).some(call => call.params?.connectionId)).toBe(true)
  const connectionId = (await calls()).findLast(call => call.params?.connectionId).params.connectionId
  const progress = await page.evaluate(async connectionId => {
    const seen = window.__smokeProgress = []
    window.__smokeProgressStop = window.varia.onActionProgress(value => seen.push(value))
    const requestId = crypto.randomUUID()
    const result = await window.varia.executeObjectAction({ action: 'delete', connectionId, requestId, target: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, closeConnections: false, deleteHistory: false })
    return { error: result.ok ? undefined : result.error, requestId }
  }, connectionId)
  expect(progress.error).toBeUndefined()
  await expect.poll(() => page.evaluate(() => window.__smokeProgress.at(-1))).toEqual({ requestId: progress.requestId, step: 1, percent: 40 })
  const seen = await page.evaluate(() => { window.__smokeProgressStop(); return window.__smokeProgress })
  expect(seen[0]).toEqual({ requestId: progress.requestId, step: 0, percent: 25 })
  expect(seen.length).toBeLessThanOrEqual(3)
  expect(seen.every(value => Object.keys(value).sort().join() === 'percent,requestId,step' && value.requestId === progress.requestId && value.percent <= 100)).toBe(true)
  await typeSql('SELECT 1;')
  // The script is running when the backend crashes.
  await writeFile(join(control, 'hold', 'query.execute'), '')
  await execute().click()
  await running()
  await expect.poll(async () => (await calls()).some(call => call.method === 'query.execute')).toBe(true)
  // Focus is in Object Explorer's search box when the last live connection goes with the backend.
  await explorerSearchBox(page).focus()
  await expect(explorerSearchBox(page)).toBeFocused()
  const crashed = await hooks()
  // The notice's box after each change of the page, by what the status bar's chip says: the last one of each state is kept.
  await page.evaluate(selectors => {
    const boxes = window.__smokeNotice = {}
    const observer = new MutationObserver(() => {
      const notice = document.querySelector(selectors.notice), chip = document.querySelector(selectors.chip)
      if (!notice?.checkVisibility()) return
      const { left, bottom, width, height } = notice.getBoundingClientRect()
      boxes[chip.textContent] = [left, bottom, width, height].map(Math.round)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    window.__smokeNoticeStop = () => observer.disconnect()
  }, { notice: part.backendBanner, chip: part.backendStatus })
  await writeFile(join(control, 'crash-next'), '')
  await rm(join(control, 'hold', 'query.execute'))
  await expect.poll(() => errorMessagesText(page)).toContain(lostQuery)
  const restarted = await ready(2)
  expect(restarted.pid).not.toBe(crashed.pid)
  const history = await states()
  expect(history.slice(history.indexOf('restarting:1'))).toEqual(expect.arrayContaining(['restarting:1', 'starting:2', 'ready:2']))
  expect(history.indexOf('restarting:1')).toBeLessThan(history.indexOf('starting:2'))
  expect(await app.evaluate(() => globalThis.__variaTest.states.find(state => state.status === 'restarting')?.lost)).toEqual({ generation: 1, reason: 'crash', connections: 1, queries: 1 })
  await expect(backendReady(page, 'fake')).toHaveText('Ready')
  // The notice opens while the backend restarts, and neither moves nor grows under the pointer once it is ready.
  await expect.poll(() => page.evaluate(() => Object.keys(window.__smokeNotice))).toEqual(expect.arrayContaining(['Restarting SQL backend…', 'Ready']))
  const noticeBoxes = await page.evaluate(() => { window.__smokeNoticeStop(); return window.__smokeNotice })
  for (const box of Object.values(noticeBoxes)) expect(box, JSON.stringify(noticeBoxes)).toEqual(noticeBoxes.Ready)
  // Object Explorer keeps the server's row, collapsed and dimmed, with Reconnect and Remove (in its menu too).
  const lostRow = lostServerRows(page)
  await expect(lostRow).toHaveAttribute('aria-label', 'crash-server (Disconnected · Backend stopped)')
  const retainedRootId = await lostRow.getAttribute('id')
  await expect(lostRow).not.toHaveAttribute('aria-expanded')
  // Its dot is a ring, in forced colors too; with no live server, Object Explorer's search box goes, as its command does.
  await expect(connectionDot(lostRow)).toHaveAttribute('data-state', 'lost')
  await page.emulateMedia({ forcedColors: 'active' })
  const ring = await connectionDot(lostRow).evaluate(element => { const style = getComputedStyle(element); return { background: style.backgroundColor, border: style.borderTopColor } })
  await page.emulateMedia({ forcedColors: null })
  expect(ring.background).not.toBe(ring.border)
  expect(ring.border).not.toBe('rgba(0, 0, 0, 0)')
  await expect(explorerSearchBox(page)).toHaveCount(0)
  // Focus the box held moves to the tree rather than the page, so keys still reach Object Explorer.
  await expect(explorerTree(page)).toBeFocused()
  await explorerLabel(lostRow).click({ button: 'right' })
  await expect.poll(() => menuItemNames(page.getByRole('menu', { name: 'Object Explorer', exact: true }))).toEqual(['Connect…', 'Reconnect…', 'Remove from Explorer', 'Move Up', 'Move Down'])
  await page.keyboard.press('Escape')
  await expect(openMenus(page)).toHaveCount(0)
  // Enter on the lost row reconnects it, as its button does: the Connect dialog opens filled in from it.
  await explorerLabel(lostRow).click()
  await page.keyboard.press('Enter')
  const enterReconnect = await connectDialogWindow(app)
  await expect(enterReconnect.dialog.getByLabel('Server Name', { exact: true })).toHaveValue('crash-server')
  await pressToClose(enterReconnect.window, 'Escape')
  await dialogClosed(enterReconnect.window, 'Connect')
  // Execute is an explicit reconnect request for this remembered target; cancelling Connect runs nothing.
  await expect(execute()).toBeEnabled()
  await execute().click()
  const executeReconnectWin = await connectDialogWindow(app)
  await expect(executeReconnectWin.dialog.getByLabel('Server Name', { exact: true })).toHaveValue('crash-server')
  await clickToClose(executeReconnectWin.dialog.getByRole('button', { name: 'Cancel', exact: true }))
  await dialogClosed(executeReconnectWin.window, 'Connect')
  await expect(queryStatus(page)).toContainText('Connection lost.')
  await expect(queryStatus(page)).toContainText('crash-server')
  await expect(banner()).toContainText('The SQL backend stopped unexpectedly and was restarted. 1 connection was lost and 1 running query was stopped. Nothing was re-run.')
  await expect(banner()).toHaveAttribute('data-tone', 'warning')
  // Nothing written to generation 1 reached generation 2, and the password never reached the call log.
  let recorded = await calls()
  expect(recorded.filter(call => call.generation === 2).map(call => call.method)).not.toContain('query.execute')
  expect(recorded.filter(call => call.method === 'query.execute').map(call => call.generation)).toEqual([1])
  expect(JSON.stringify(recorded)).not.toContain('smoke-password-marker')
  // The keyboard opens the lost row's own menu too, not the empty area's: Shift+F10 in the tree with the row selected.
  const explorerMenu = page.getByRole('menu', { name: 'Object Explorer', exact: true })
  await explorerLabel(lostRow).click()
  await expect(lostRow).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Shift+F10')
  await expect.poll(() => menuItemNames(explorerMenu)).toEqual(['Connect…', 'Reconnect…', 'Remove from Explorer', 'Move Up', 'Move Down'])
  await page.keyboard.press('Escape')
  await expect(explorerMenu).toHaveCount(0)
  await size(1024, 700)
  await bannerInViewport()
  await page.screenshot({ path: resolve('artifacts', 'backend-restart.png') })
  await banner().getByRole('button', { name: 'Reconnect…', exact: true }).click()
  const bannerReconnect = await connectDialogWindow(app)
  dialog = bannerReconnect.dialog
  await expect(dialog.getByLabel('Server Name', { exact: true })).toHaveValue('crash-server')
  await expect(dialog.getByLabel('Login', { exact: true })).toHaveValue('reader')
  await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('')
  await dialog.getByLabel('Password', { exact: true }).fill('smoke-password-marker')
  await clickToClose(dialog.getByRole('button', { name: 'Update Credentials and Reconnect', exact: true }))
  await dialogClosed(bannerReconnect.window, 'Connect')
  await expect(lostServerRows(page)).toHaveCount(0)
  // Asked for from the notice, over the query: the focus goes back there, not to Object Explorer.
  await expect(editorTextbox(page)).toBeFocused()
  await expect(await explorerRow(page, 'crash-server')).toHaveAttribute('aria-expanded', 'true')
  await expect(await explorerRow(page, 'crash-server')).toHaveAttribute('id', retainedRootId)
  await expect(explorerSearchBox(page)).toHaveCount(1)
  // The only connection lost is back, so the notice is out of the query's way, behind its status bar chip.
  await expect(banner()).toHaveCount(0)
  await expect(queryStatus(page)).not.toContainText('Connection lost.')
  await expect(queryStatus(page)).not.toContainText('Disconnected')
  await expect(execute()).toBeEnabled()
  await execute().click()
  await expect(anyResultGrid(page)).toHaveAttribute('aria-rowcount', '2')
  await expect(gridCell(0, 1)).toHaveText('2')
  // At 1024x700 the grid's header and row still fit inside the query's output.
  const shown = locator => locator.evaluate(element => { const box = element.getBoundingClientRect(), pane = element.closest('[role="tabpanel"]').getBoundingClientRect(); return box.height > 0 && box.top >= pane.top - 0.5 && box.bottom <= pane.bottom + 0.5 })
  await expect.poll(() => shown(anyResultGrid(page).getByRole('columnheader').first())).toBe(true)
  await expect.poll(() => shown(gridCell(0, 1))).toBe(true)
  await expect(await messages()).toContainText(newSession)
  recorded = await calls()
  expect(recorded.filter(call => call.method === 'query.execute').map(call => call.generation)).toEqual([1, 2])
  await backendReady(page, 'fake').click()
  await expect(banner()).toContainText('Nothing was re-run. This connection no longer needs reconnecting.')
  await expect(banner().getByRole('button', { name: 'Reconnect…', exact: true })).toHaveCount(0)
  const besideBackend = () => statusBar().evaluate(bar => bar.children[1].getBoundingClientRect().left)
  const beside = await besideBackend()
  // The open chip's fill and focus ring stay clear of the server's name.
  expect(beside - await statusBar().evaluate(bar => bar.children[0].getBoundingClientRect().right)).toBeGreaterThanOrEqual(2.5)
  await banner().getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(banner()).toHaveCount(0)
  // The backend's segment is as wide without its notice, so the server beside it stays put.
  expect(await besideBackend()).toBe(beside)
  // Dismiss gives the focus back to the query, whose next key works at once.
  await expect(editorTextbox(page)).toBeFocused()
  console.log('Crash during execute passed: BACKEND_LOST, lost Explorer row and its menu, Execute hint, restart with a new pid, nothing re-run, and Reconnect with the new-session line.')

  // A manual restart asks first while servers are connected, and resets the breaker.
  step = 'manual restart'
  await app.evaluate(({ dialog }) => {
    globalThis.variaPrompts = []
    dialog.showMessageBox = async (_window, options) => {
      globalThis.variaPrompts.push(options.message + ' ' + options.detail)
      return { response: options.message === 'Restart the SQL backend?' ? globalThis.variaPromptResponse ?? 1 : 1, checkboxChecked: false }
    }
  })
  expect(await page.evaluate(() => window.varia.restartBackend())).toEqual({ ok: true, value: false })
  expect(await app.evaluate(() => globalThis.variaPrompts)).toEqual(['Restart the SQL backend? The connection closes and uncommitted transactions are rolled back.'])
  expect((await hooks()).state.generation).toBe(2)
  await app.evaluate(() => { globalThis.variaPromptResponse = 0 })
  expect(await page.evaluate(() => window.varia.restartBackend())).toEqual({ ok: true, value: true })
  await ready(3)
  await expect(banner()).toContainText('The SQL backend was restarted. 1 connection was closed.')
  await banner().getByRole('button', { name: 'Dismiss', exact: true }).click()

  step = 'crash loop'
  // 3. Three unexpected losses within 120 s leave the backend failed until the user restarts it.
  for (const generation of [3, 4]) {
    await ready(generation)
    await app.evaluate(() => globalThis.__variaTest.kill())
  }
  await ready(5)
  await app.evaluate(() => globalThis.__variaTest.kill())
  await expect(banner()).toContainText('The SQL backend stopped repeatedly and was not restarted again.')
  await expect(banner()).toHaveAttribute('data-tone', 'error')
  await expect(statusBar()).toContainText('SQL backend unavailable')
  await expect(statusBar()).toHaveAttribute('data-state', 'error')
  expect((await hooks()).state).toMatchObject({ status: 'failed', reason: 'crashLoop' })
  await bannerInViewport()
  await page.screenshot({ path: resolve('artifacts', 'backend-failed.png') })
  await banner().getByRole('button', { name: 'Copy details', exact: true }).click()
  await expect(banner().getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain('Status: failed (crashLoop)')
  await banner().getByRole('button', { name: 'Restart SQL Backend', exact: true }).click()
  await ready(6)
  // The losses stay reported until dismissed.
  await expect(banner()).toContainText('The SQL backend stopped unexpectedly and was restarted. Nothing was re-run.')
  await banner().getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(banner()).toHaveCount(0)
  console.log('Crash loop passed: the breaker tripped on the third loss in 120 s, Copy details, and Restart SQL Backend.')

  step = 'unresponsive backend'
  // 5. A backend that is alive but silent is reported, never killed; the user decides.
  const silent = await hooks()
  await writeFile(join(control, 'silent-6'), '')
  await expect(banner()).toContainText('The SQL backend is not responding.', { timeout: 20000 })
  await expect(statusBar()).toContainText('SQL backend not responding…')
  await expect(statusBar()).toHaveAttribute('data-state', 'warning')
  await page.waitForTimeout(3000)
  expect(await hooks()).toMatchObject({ pid: silent.pid, state: { status: 'unresponsive', generation: 6 } })
  await rm(join(control, 'silent-6'))
  await expect(banner()).toHaveCount(0, { timeout: 20000 })
  expect((await hooks()).state).toMatchObject({ status: 'ready', generation: 6 })
  await writeFile(join(control, 'silent-6'), '')
  await expect(banner()).toContainText('The SQL backend is not responding.', { timeout: 20000 })
  await bannerInViewport()
  await banner().getByRole('button', { name: 'Restart now', exact: true }).click()
  const replaced = await ready(7)
  expect(replaced.pid).not.toBe(silent.pid)
  await expect(banner()).toHaveCount(0)
  console.log('Unresponsive backend passed: warned, never killed, recovered on its own, and replaced on Restart now.')

  step = 'pages after Reconnect All'
  // Open pages come back with their server on Reconnect All: Activity Monitor samples and Query Store reads again, in the same
  // tabs. Windows Authentication, so nothing has to be typed.
  const pages = await connectDialog()
  await fillLogin(pages.dialog, 'pages-server')
  await submitConnect(pages.window, pages.dialog)
  await toolbarButton(page, 'Activity Monitor').click()
  const pageTabs = documentTabs(page).getByRole('tab', { name: /^(Activity Monitor - pages-server|Query Store - AppData - pages-server)$/ })
  await expect(pageTabs).toHaveCount(1)
  await expandExplorerPath(page, 'pages-server', 'Databases', 'AppData', 'Query Store')
  await (await revealExplorerRow(page, 'pages-server', 'Databases', 'AppData', 'Query Store', 'Regressed Queries')).dblclick()
  const ranked = page.getByRole('grid', { name: /^Query Store ranked queries/ })
  await expect(ranked).toBeVisible()
  await expect(pageTabs).toHaveCount(2)
  await app.evaluate(() => globalThis.__variaTest.kill())
  await ready(8)
  await expect(ranked).toHaveCount(0)
  await banner().getByRole('button', { name: 'Reconnect All', exact: true }).click()
  // The focus goes to the page in front, which has only its View until its queries are back.
  await expect(page.getByRole('combobox', { name: 'Query Store view', exact: true }).or(ranked).and(page.locator(':focus'))).toHaveCount(1)
  await expect(lostServerRows(page).filter({ hasText: 'pages-server' })).toHaveCount(0)
  await expect(ranked).toBeVisible()
  await expect.poll(async () => (await calls()).filter(call => call.generation === 8 && call.method === 'queryStore.query').map(call => call.params.operation)).toEqual(expect.arrayContaining(['overview', 'ranked']))
  await pageTabs.filter({ hasText: 'Activity Monitor' }).click()
  await expect(livePill(documentFrame(page, 'Activity Monitor'))).toContainText('Live')
  await expect(pageTabs).toHaveCount(2)
  // Everything this loss took is back. crash-server, still offline from a loss dismissed earlier, does not hold the notice open.
  await expect(lostServerRows(page).filter({ hasText: 'crash-server' })).toHaveCount(1)
  await expect(banner()).toHaveCount(0)
  // In SSIS Studio, never used yet, Dismiss gives the focus to the workspace too.
  const workspaces = page.getByRole('tablist', { name: 'Workspace Switcher' })
  await workspaces.getByRole('tab', { name: 'SSIS Studio' }).click()
  await backendReady(page, 'fake').click()
  await banner().getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(banner()).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-workspace]')?.getAttribute('data-workspace'))).toBe('ssis')
  await workspaces.getByRole('tab', { name: 'SQL Workbench' }).click()
  console.log('Reconnect All passed: Activity Monitor and Query Store came back in their own tabs.')

  step = 'Reconnect from the notice'
  // Without a dialog, too, the notice's Reconnect… gives the focus to the query in front once its server is back.
  const second = await connectDialog()
  await fillLogin(second.dialog, 'second-server')
  await submitConnect(second.window, second.dialog)
  // Connecting opened a query on it.
  await expect(queryStatus(page)).toContainText('second-server')
  await app.evaluate(() => globalThis.__variaTest.kill())
  await ready(9)
  await banner().getByRole('button', { name: 'Reconnect…', exact: true }).click()
  await expect(lostServerRows(page).filter({ hasText: 'second-server' })).toHaveCount(0)
  await expect(queryStatus(page)).not.toContainText('Disconnected')
  await expect(editorTextbox(page)).toBeFocused()
  // The query's own server is back, so Reconnect… asks which of the others. A Connect dialog already open takes the request,
  // and the focus still goes to the query.
  const waiting = await connectDialog()
  await banner().getByRole('button', { name: 'Reconnect…', exact: true }).click()
  await quickInputRows(page).filter({ hasText: 'pages-server' }).click()
  await expect(waiting.dialog.getByLabel('Server Name', { exact: true })).toHaveValue('pages-server')
  await submitConnect(waiting.window, waiting.dialog)
  await expect(lostServerRows(page).filter({ hasText: 'pages-server' })).toHaveCount(0)
  await expect(editorTextbox(page)).toBeFocused()
  console.log('Reconnect from the notice passed: directly, or picked with Connect open, the focus is in the query.')
  expect(failures).toEqual([])

  step = 'quit'
  // Quitting stops every backend before the app exits, and starts no other. Restart now has just replaced a backend that
  // cannot act on stdin EOF (as a wedged one cannot), and the app quits at once: it must still wait for main to kill it.
  const spawns = async () => parseCalls(await readFile(join(control, 'spawns.jsonl'), 'utf8')).map(line => line.pid)
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  const wedged = await hooks()
  orphans.push(wedged.pid)
  await writeFile(join(control, `ignore-eof-${wedged.state.generation}`), '')
  const spawnedBefore = await spawns()
  await page.evaluate(() => { void window.varia.restartBackend() })
  // The next generation (which exits on EOF) is running, so quitting now waits only for the replaced one.
  await expect.poll(async () => (await spawns()).length).toBe(spawnedBefore.length + 1)
  const spawnedAtQuit = await spawns()
  await close()
  await expect.poll(() => alive(wedged.pid), { timeout: 3000 }).toBe(false)
  expect(await spawns()).toEqual(spawnedAtQuit)
  console.log('Quit passed: the backend Restart now replaced was killed before the app exited, and no backend was started while quitting.')

  step = 'relaunch while quitting'
  // While the app waits to kill a backend that ignores EOF (2 s, then a kill) it has no window, so it gives up the
  // single-instance lock: a relaunch then opens a window instead of being handed to the quitting app and dropped.
  const quitControl = await mkdtemp(resolve('artifacts', 'backend-control-'))
  temporary.push(quitControl)
  await writeFile(join(quitControl, 'ignore-eof'), '')
  const profile = await launch({ VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: quitControl })
  const stuck = await ready(1)
  orphans.push(stuck.pid)
  const quitting = app
  app = undefined
  await quitting.evaluate(({ app, dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }); app.quit() })
  const lock = () => quitting.evaluate(({ app }) => app.hasSingleInstanceLock() ? 'held' : 'released').catch(() => 'exited')
  await expect.poll(lock, { timeout: 10000, intervals: [50] }).toBe('released')
  await launch({ VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }, profile)
  await expect(backendReady(page, 'fake')).toHaveText('Ready')
  await expect.poll(() => alive(stuck.pid), { timeout: 5000 }).toBe(false)
  await within(quitting.close().catch(() => {}), 5000)
  await close()
  console.log('Relaunch while quitting passed: the quitting app released the single-instance lock, and the relaunch opened its window.')

  step = 'incompatible backend'
  // 4. A protocol 1 backend is detected from its JSON answer to the handshake, at once.
  const started = Date.now()
  await launch({ VARIA_TEST_BACKEND: 'v1', VARIA_TEST_NODE: process.execPath })
  await expect(banner()).toContainText('The SQL backend is from a different build (protocol 1, expected 2). Run npm run backend:build, then restart.', { timeout: 5000 })
  console.log(`Incompatible backend reported ${Date.now() - started} ms after launch.`)
  expect((await hooks()).state).toMatchObject({ status: 'failed', reason: 'incompatible' })
  await expect(toolbarButton(page, 'Connect')).toBeDisabled()
  expect(failures).toEqual([])
  console.log('Backend restart checks passed: real readiness and reload, crash during execute with Reconnect, manual restart prompt, crash loop, unresponsive warning, and incompatible build.')
} catch (error) {
  // CI keeps screenshots only as artifacts, so the log names the step, main's backend states, and the banner.
  let timer
  const settled = new Promise(resolve => { timer = setTimeout(resolve, 3000, 'no answer') })
  const report = async () => ({ step, states: await states().catch(() => 'unavailable'), banner: await banner().allTextContents().catch(() => 'unavailable') })
  console.log(await Promise.race([report(), settled]))
  clearTimeout(timer)
  throw error
} finally {
  await close()
  for (const pid of orphans) { try { process.kill(pid, 'SIGKILL') } catch { /* Already gone, as it should be. */ } }
  clearTimeout(watchdog)
  for (const path of temporary) await rm(path, { recursive: true, force: true })
}
