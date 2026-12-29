// Hot exit for SQL Server Agent documents (AG-6g) against the fake backend's jobs (tests/fixtures/backend.mjs, VARIA_TEST_BACKEND=workbench):
// a job document with an unsaved edit is kept by a quit that asks nothing, a relaunch on the same
// profile reopens it with the edit and the unsaved mark, and once its server reconnects the job is read again with the edit on top, ready
// to save, with the shell's icons drawn though no editor has opened. On a second profile the app is killed instead: Recover Selected, a
// quit before the server connects and another start keep the edit, and the chip's Connect fills in the server and attaches it. Native message boxes are stubbed in main and recorded; the profile lives under artifacts/.
import { closeMs, electron, expect, within } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chooseExplorerMenuItem } from './fixtures/explorer-tree.mjs'
import { blankIcons, connectDialogWindow, documentFrame, documentTab, documentVerb, gridPart, liveGrid, seeToast, statusBar, submitConnect, toolbarButton, unsavedMark } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
let profile = await mkdtemp(resolve('artifacts', 'agent-hot-exit-profile-'))
const control = await mkdtemp(resolve('artifacts', 'agent-hot-exit-backend-'))
// The fake backend lists the SQL Server Agent node only for the Agent suites.
await writeFile(resolve(control, 'agent-node'), '')
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control, VARIA_TEST_HOT_EXIT: '1' }
delete env.ELECTRON_RUN_AS_NODE
let application, page, step = 'start'
const failures = []
const watchdog = setTimeout(() => { console.error(`Agent hot exit suite exceeded its time limit during ${step}.`); application?.process()?.kill(); process.exit(1) }, 150_000)

async function launch() {
  application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  await application.evaluate(({ dialog }) => {
    const state = globalThis.variaAgentHotExit = { prompts: [] }
    dialog.showMessageBox = async (_window, options) => { state.prompts.push((options ?? _window).message); return { response: (options ?? _window).cancelId ?? 1, checkboxChecked: false } }
  })
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
}
async function quit() {
  const exited = new Promise(done => application.process().once('exit', done))
  await within((async () => {
    await application.evaluate(({ app }) => { setImmediate(() => app.quit()) })
    await exited
  })(), closeMs, () => { throw new Error(`The workbench did not quit within ${closeMs / 1000} s.`) })
}
const job = () => documentFrame(page, 'Nightly')
const description = () => job().getByLabel('Description', { exact: true })
/** Connects to server-a and changes the Nightly job's description, unsaved. */
async function editNightly(text) {
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(application)
  await dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(window, dialog, { timeout: 30000 })
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  const nightly = liveGrid(page, 'Jobs').locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^Nightly$/ }) }).locator(gridPart.cell).nth(2)
  await nightly.dblclick()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(description()).toHaveValue('Nightly maintenance.')
  await description().fill(text)
  await expect(unsavedMark(documentTab(page, 'Job Properties - Nightly'))).toBeVisible()
}

try {
  await launch()
  step = 'open'
  await editNightly('Kept across a restart.')

  step = 'quit'
  // A quit keeps the edited job instead of asking to save it: a prompt would be answered Cancel, and the app would not exit.
  await quit()
  const kept = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  const entry = kept.documents.find(document => document.kind === 'agentJob')
  expect(entry).toMatchObject({ name: 'Job Properties - Nightly', dirty: true, attachWanted: true })
  expect(JSON.parse(entry.text)).toMatchObject({ kind: 'agentJob', target: { kind: 'agentJob', name: 'Nightly' }, draft: { description: 'Kept across a restart.' } })
  console.log('Agent hot exit checks: a quit asks nothing and keeps the edited job document with its target.')

  step = 'relaunch'
  // The relaunch reopens the job with the edit; once server-a reconnects (on its own, or by Connect) the job is read again with the edit on top.
  await launch()
  await expect(documentTab(page, 'Job Properties - Nightly')).toBeVisible({ timeout: 30000 })
  // The restored job is in front, so no editor has mounted: the icons must not wait for one.
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.monaco-editor')).toHaveCount(0)
  await expect.poll(() => blankIcons(page), { message: 'icons without a glyph before any editor opens' }).toBe(0)
  await documentTab(page, 'Job Properties - Nightly').click()
  await expect(unsavedMark(documentTab(page, 'Job Properties - Nightly'))).toBeVisible()
  await expect(description()).toHaveValue('Kept across a restart.')
  await seeToast(page, 'Your unsaved changes were restored, and the job was read again.', { timeout: 30000 })
  await expect(description()).toHaveValue('Kept across a restart.')
  await expect(documentVerb(job(), 'Nightly', 'Save · 1 change')).toBeEnabled()
  await page.screenshot({ path: 'artifacts/agent-hot-exit.png' })
  console.log('Agent hot exit checks: a relaunch reopens the job with its edit, and the reconnect reads it again with the edit on top, ready to save.')

  step = 'crash'
  await quit()
  profile = await mkdtemp(resolve('artifacts', 'agent-hot-exit-profile-'))
  env.VARIA_TEST_USER_DATA = profile
  await launch()
  await editNightly('Kept across a crash.')
  await page.evaluate(() => window.__variaRecovery.flush())
  expect(await readdir(workbenchProfile(profile, 'WorkbenchAutoRecover'))).toHaveLength(1)
  const closed = new Promise(done => application.once('close', done))
  application.process().kill('SIGKILL')
  await closed

  step = 'recover'
  await launch()
  const recover = page.getByRole('dialog', { name: 'Recover Unsaved Documents', exact: true })
  await recover.getByRole('button', { name: 'Recover Selected', exact: true }).click({ timeout: 30000 })
  await expect(recover).toHaveCount(0)
  await expect(description()).toHaveValue('Kept across a crash.')
  // Closed again before server-a connects: the next start still knows the server and the account the changes were made with.
  await quit()

  step = 'connect a recovered document'
  await launch()
  await documentTab(page, 'Job Properties - Nightly').click({ timeout: 30000 })
  await job().getByRole('button', { name: 'Kept from last session' }).click()
  await page.getByRole('dialog', { name: 'Unsaved changes from last session', exact: true }).getByRole('button', { name: 'Connect', exact: true }).click()
  const connect = await connectDialogWindow(application)
  await expect(connect.dialog.getByLabel('Server Name', { exact: true })).toHaveValue('server-a')
  await expect(connect.dialog.getByLabel('Authentication', { exact: true })).toHaveValue('windows')
  await submitConnect(connect.window, connect.dialog, { timeout: 30000 })
  await seeToast(page, 'Your unsaved changes were restored, and the job was read again.', { timeout: 30000 })
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(description()).toHaveValue('Kept across a crash.')
  await expect(documentVerb(job(), 'Nightly', 'Save · 1 change')).toBeEnabled()
  console.log('Agent hot exit checks: changes recovered after a crash survive a quit before their server connects, and Connect in the chip fills in the server and attaches them.')

  if (failures.length) throw new Error(`Page errors: ${failures.join(' | ')}`)
  console.log('Agent hot exit suite passed.')
} catch (error) {
  console.error(`Agent hot exit suite failed during ${step}:`, error)
  await page?.screenshot({ path: 'artifacts/agent-hot-exit-failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await application?.close().catch(() => {})
}
