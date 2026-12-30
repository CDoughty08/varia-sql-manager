// SQL Server Agent's job document (AG-6a) against the fake backend's jobs (tests/fixtures/backend.mjs, VARIA_TEST_BACKEND=workbench):
// double-click and Enter in Job Activity Monitor open one tab per job with its live state, an
// edit counts on Save, Save sends one agentJob action carrying the version it read, a save that loses the race (the job-save-race
// control file) opens the field-by-field compare whose Reload and keep my changes saves on the next try, Start once at step sends the
// chosen step, Steps reorders, parses, deletes with Undo and saves the renumbering (AG-6b), and New Job from the palette copies an existing
// job and creates it. The Schedules section (AG-6c) adds a new schedule from a preset and attaches a shared one found by search, both sent
// with the job's Save; the Schedules document (Manage Schedules) saves the Enabled box at once and a rename under the schedule's guard, and
// the Agent node's New › Schedule… creates one. Alerts and operators (AG-7): the new job's New alert for this job creates an alert that runs
// it and notifies an operator, and the palette's Operators and Notifications grid saves a changed cell as one agentAlert action and sends a
// test e-mail through the fake backend (nothing is sent). Screenshots in Dark and Light go to artifacts/.
import { electron, expect } from './fixtures/smoke.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chooseExplorerMenuItem } from './fixtures/explorer-tree.mjs'
import {
  chooseJamMoreAction, closeDocumentButton, connectDialogWindow, dockPanelSash, documentFrame, documentHeadingProblems, documentProgress, documentState, documentTab, documentVerb, editorSurface, editorTextbox, gridPart, inspectorPanel, inspectorTab, inspectorTabs,
  liveGrid, part, placesDuring, quickInputRows, seeToast, statusBar, stepCardFlowGeometry, submitConnect, toasts, toolbarButton, unsavedMark
} from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'agent-job-profile-'))
const control = await mkdtemp(resolve('artifacts', 'agent-job-backend-'))
// The fake backend lists the SQL Server Agent node only for the Agent suites.
await writeFile(resolve(control, 'agent-node'), '')
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('Job document suite exceeded its time limit.'); app.process()?.kill(); process.exitCode = 1 }, 180000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
let step = 'start'
page.on('pageerror', error => failures.push(error.message))

const jobCell = name => liveGrid(page, 'Jobs').locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: new RegExp(`^${name}$`) }) }).locator(gridPart.cell).nth(2)
const job = name => documentFrame(page, name)
const verb = (name, label) => documentVerb(job(name), name, label)
const calls = async method => parseCalls(await readFile(resolve(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method).map(call => call.params)
const saves = async () => (await calls('actions.execute')).filter(call => call.action === 'agentJob')
async function connect(server) {
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(window, dialog, { timeout: 30000 })
}

try {
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
  await connect('server-a')
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  await expect(jobCell('Nightly')).toBeVisible()

  step = 'open'
  // Double-click opens the job's document; the header follows the job through agent.jobs' watched probe.
  await jobCell('Nightly').dblclick()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await expect(job('Nightly').getByLabel('Description', { exact: true })).toHaveValue('Nightly maintenance.')
  await expect(documentState(job('Nightly'))).toContainText('Idle · Last run failed')
  // History is read once for the header, though its tab is not open.
  await expect(job('Nightly').getByText('00:00:02', { exact: true }).first()).toBeVisible()
  // The header can already show the state from Job Activity Monitor's snapshot before the watched subscribe lands in calls.jsonl.
  await expect.poll(async () => (await calls('live.subscribe')).some(call => call.source === 'agent.jobs' && call.args?.watch?.length === 1 && call.probes.some(probe => probe.probe === 'agent.jobs.watched'))).toBe(true)
  await inspectorTab(job('Nightly'), 'Notifications & Alerts').click()
  await expect(job('Nightly').getByRole('table', { name: 'Alerts that run this job', exact: true })).toContainText('Nightly failed')
  await inspectorTab(job('Nightly'), 'General').click()
  // Enter on another selected job opens a second tab; the first stays open.
  await documentTab(page, 'Job Activity Monitor - server-a').click()
  await jobCell('Backup').click()
  // At once: Open Job reads the selection the click just made, not the one before it.
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'Job Properties - Backup')).toHaveAttribute('aria-selected', 'true')
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close Job Properties - Backup', exact: true }).click()
  await documentTab(page, 'Job Properties - Nightly').click()
  await page.screenshot({ path: 'artifacts/agent-job-dark.png' })
  console.log('Open passed: double-click and Enter in Job Activity Monitor open one tab per job with its live state and alerts.')

  step = 'history'
  // History (AG-6d & QOL-20): Run History analytics (KPI tiles + duration bar chart + step breakdown) and SSIS execution link.
  await inspectorTab(job('Nightly'), 'History').click()
  const history = inspectorPanel(job('Nightly'))
  const runsList = history.getByRole('list', { name: 'Runs', exact: true })
  await expect(runsList.getByRole('button')).toHaveCount(2)
  await expect(runsList.getByRole('button', { name: /Failed at step 2/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(history.getByRole('group', { name: 'Run history metrics', exact: true })).toContainText('50%')
  // AG-10 & QOL-20: the Run History duration bar chart draws through ChartView, whose single canvas sits inside the named chart group.
  await expect(history.getByRole('group', { name: /^Duration of the last 2 runs of Nightly$/ }).locator('canvas')).toHaveCount(1)
  expect((await calls('live.subscribe')).find(call => call.source === 'agent.history')).toMatchObject({ args: { jobs: ['a1b2c3d4-0000-4000-8000-000000000001'], usual: true } })
  await expect(history.getByRole('region', { name: 'Step 2 message', exact: true })).toContainText('Violation of PRIMARY KEY constraint.')
  await expect(history.getByRole('table', { name: 'Steps of the selected run', exact: true })).toContainText('Truncate')
  // Opening from a selected, successful step of the failed run must preserve that exact step.
  await history.getByRole('button', { name: '1 · Truncate', exact: true }).click()
  await history.getByRole('button', { name: 'Open in Tab', exact: true }).click()
  const fixedNightly = documentFrame(page, 'Nightly')
  await expect(fixedNightly).toContainText('Run #12')
  await expect(liveGrid(fixedNightly, 'Run steps').locator(gridPart.cell, { hasText: /^Truncate$/ })).toBeVisible()
  await expect(fixedNightly.getByRole('region', { name: 'Step 1 message', exact: true })).toContainText('The step succeeded.')
  const nightlyId = 'a1b2c3d4-0000-4000-8000-000000000001'
  expect((await calls('live.subscribe')).filter(call => call.source === 'agent.history').at(-1))
    .toMatchObject({ args: { jobs: [nightlyId], run: { job: nightlyId, instance: 12 }, fixed: true } })
  // Opening the candidate hides a fixed source and releases its rows. Its identity survives that transition.
  await liveGrid(fixedNightly, 'Run steps').locator(gridPart.cell, { hasText: /^Load$/ }).click()
  await fixedNightly.getByRole('button', { name: 'SSIS Execution 48213', exact: true }).click()
  const fixedChoice = page.getByRole('group', { name: 'Choose the SSIS catalog' })
  await fixedChoice.getByRole('combobox', { name: 'Connected Server' }).selectOption({ index: 1 })
  await fixedChoice.getByRole('button', { name: 'Inspect Candidate', exact: true }).click()
  await expect(documentFrame(page, 'SSIS candidate #48213').getByRole('grid', { name: /^Candidate messages/ })).toBeVisible()
  await closeDocumentButton(page, 'SSIS candidate #48213 - server-a').click()
  await expect(fixedNightly.getByRole('region', { name: 'Step 2 message', exact: true })).toContainText('Violation of PRIMARY KEY constraint.')
  await closeDocumentButton(page, 'Nightly · 2026-11-15 02:30:00 · #12 - server-a').click()
  await expect(history.getByRole('button', { name: '1 · Truncate', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await history.getByRole('button', { name: '2 · Load', exact: true }).click()
  await history.getByRole('button', { name: 'SSIS Execution 48213', exact: true }).click()
  const choice = page.getByRole('group', { name: 'Choose the SSIS catalog' })
  const server = choice.getByRole('combobox', { name: 'Connected Server' })
  await expect(server).toHaveValue('')
  await expect(choice.getByRole('button', { name: 'Inspect Beside' })).toBeDisabled()
  await server.selectOption({ index: 1 })
  await choice.getByRole('button', { name: 'Inspect Beside' }).click()
  const candidate = documentFrame(page, 'SSIS candidate #48213')
  await expect(candidate).toContainText('Read-only snapshot')
  await expect(candidate.getByRole('grid', { name: /^Candidate messages/ })).toBeVisible()
  await expect(candidate.getByRole('button', { name: /Stop|Re-run/ })).toHaveCount(0)
  await expect(history.getByRole('button', { name: '2 · Load', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(documentTab(page, 'Operations - server-a')).toHaveCount(0)
  expect((await calls('ssis.execution')).at(-1)).toMatchObject({ executionId: 48213 })
  const candidateText = candidate.getByRole('region', { name: 'Selected candidate message' })
  await expect(candidateText).toContainText('Violation of PRIMARY KEY constraint')
  await page.screenshot({ path: 'artifacts/agent-ssis-candidate.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light')
  await candidate.getByRole('grid', { name: /^Candidate messages/ }).locator(gridPart.cell, { hasText: /^Error$/ }).click()
  await page.keyboard.press('ArrowDown')
  await expect(candidateText).toContainText('Task Load facts failed.')
  await page.screenshot({ path: 'artifacts/agent-ssis-candidate-light.png' })
  await page.emulateMedia({ forcedColors: 'active' })
  await expect.poll(() => page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true)
  await page.keyboard.press('ArrowUp')
  await expect(candidateText).toContainText('Violation of PRIMARY KEY constraint')
  const selectedStep = history.getByRole('button', { name: '2 · Load', exact: true })
  await expect.poll(() => selectedStep.evaluate(button => {
    const row = button.closest('tr[aria-selected="true"]')
    return !!row && getComputedStyle(button).color === getComputedStyle(row).color
      && getComputedStyle(button).color !== getComputedStyle(row).backgroundColor
  })).toBe(true)
  await page.screenshot({ path: 'artifacts/agent-ssis-candidate-contrast.png' })
  await page.emulateMedia({ forcedColors: null })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('dark')
  await closeDocumentButton(page, 'SSIS candidate #48213 - server-a').click()
  await documentTab(page, 'Job Properties - Nightly').click()
  // Failed lists only the failed run; an older run picked shows its own steps and no failed message.
  await history.getByRole('radio', { name: 'Failed', exact: true }).click()
  await expect(runsList.getByRole('button')).toHaveCount(1)
  await history.getByRole('radio', { name: 'All', exact: true }).click()
  await runsList.getByRole('button', { name: /Succeeded/ }).click()
  await expect(history.getByRole('region', { name: 'Step 2 message', exact: true })).toHaveCount(0)
  const picked = history.getByRole('group', { name: 'Run of 2026-11-14 02:30:00', exact: true })
  await expect(picked.getByRole('table', { name: 'Steps of the selected run', exact: true })).toBeVisible()
  await expect(picked).toContainText('The job succeeded.')
  await expect(picked).not.toContainText('The job failed.')
  await page.screenshot({ path: 'artifacts/agent-job-history-dark.png' })
  await inspectorTab(job('Nightly'), 'General').click()
  console.log('History passed: the job\'s runs with the usual time, the failed step\'s message open, the SSIS execution link and the Failed filter.')

  step = 'save'
  // An edit counts on Save; Save sends only what changed with the version it read, then reads the job again.
  const headerLefts = async () => Promise.all([verb('Nightly', 'Reload'), inspectorTab(job('Nightly'), 'History')].map(async item => Math.round((await item.boundingBox()).x)))
  const cleanLefts = await headerLefts()
  await job('Nightly').getByLabel('Description', { exact: true }).fill('Nightly integrity and index care.')
  await expect(verb('Nightly', 'Save · 1 change')).toBeEnabled()
  expect(await headerLefts(), 'the buttons and tabs stay in place when Save starts to count and a tab is marked modified').toEqual(cleanLefts)
  // The header keeps the whole name beside its buttons, and nothing of it runs into them, with the job idle and while it saves.
  const size = await page.evaluate(() => [innerWidth, innerHeight])
  const headingFits = async state => {
    await resizeContent(app, page, 1440, 900)
    await expect.poll(() => documentHeadingProblems(job('Nightly')), { message: `the ${state} job's header at 1440 px` }).toEqual([])
    await resizeContent(app, page, 1024, 900)
    await expect.poll(async () => (await documentHeadingProblems(job('Nightly'))).filter(problem => problem.includes('past the heading')), { message: `the ${state} job's header at 1024 px` }).toEqual([])
    // The path gives way in whole steps, and what follows it in turn: no width leaves a chevron without its words, or cuts the state or the title early.
    for (const width of [1240, 1180, 1100, 1060, 1024]) {
      await resizeContent(app, page, width, 900)
      await expect.poll(async () => (await documentHeadingProblems(job('Nightly'))).filter(problem => /chevron|is cut beside/.test(problem)), { message: `the ${state} job's header at ${width} px` }).toEqual([])
    }
    // The tools for another server are icons there, still named.
    for (const name of ['Compare…', 'Copy to Server…']) expect(await job('Nightly').getByRole('button', { name, exact: true }).evaluate(button => button.firstElementChild.getBoundingClientRect().width), name).toBeGreaterThan(8)
    await resizeContent(app, page, ...size)
  }
  await headingFits('idle')
  await inspectorTab(job('Nightly'), 'Notifications & Alerts').click()
  await job('Nightly').getByRole('button', { name: 'Remove Nightly failed', exact: true }).click()
  await mkdir(resolve(control, 'hold'), { recursive: true })
  await writeFile(resolve(control, 'hold', 'actions.execute'), '')
  await verb('Nightly', 'Save · 2 changes').click()
  await expect(documentProgress(job('Nightly'))).toHaveText('Saving the job…')
  await headingFits('saving')
  // The progress shows without room for its words too: its spinner at least, clear of the state before it.
  await expect(documentProgress(job('Nightly')).getByTitle('Saving the job…', { exact: true })).toBeVisible()
  await rm(resolve(control, 'hold', 'actions.execute'))
  // Nothing is left to save, and Save still has the focus, so the document's keys go on working.
  await expect(verb('Nightly', 'Save')).toBeFocused()
  await seeToast(page, 'The job was saved.')
  expect((await saves()).at(-1)).toMatchObject({ target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: 'A1B2C3D4-0000-4000-8000-000000000001' },
    agentJob: { version: 3, modified: '2026-11-10T09:15:30.120', description: 'Nightly integrity and index care.', removeAlerts: [{ id: 7, name: 'Nightly failed' }] } })
  await expect(verb('Nightly', 'Save')).toBeVisible()
  await expect(job('Nightly').getByText('No alert runs this job.', { exact: true })).toBeVisible()
  await inspectorTab(job('Nightly'), 'General').click()
  console.log('Save passed: Save sends the changes with the version it read and the document reads the saved job.')

  step = 'stale'
  // Someone else saves first: Save is refused, the compare lists the field both changed, and Reload and keep my changes saves next time.
  await job('Nightly').getByLabel('Description', { exact: true }).fill('Mine.')
  await writeFile(resolve(control, 'job-save-race'), '')
  await verb('Nightly', 'Save · 1 change').click()
  const compare = job('Nightly').getByRole('table', { name: 'What changed since you opened the job', exact: true })
  await expect(compare).toContainText('changed by both')
  await expect(compare).toContainText('Changed by someone else.')
  await page.screenshot({ path: 'artifacts/job-save-race.png' })
  await job('Nightly').getByRole('button', { name: 'Reload and keep my changes', exact: true }).click()
  await expect(compare).toHaveCount(0)
  await expect(job('Nightly').getByLabel('Description', { exact: true })).toHaveValue('Mine.')
  await verb('Nightly', 'Save · 1 change').click()
  await seeToast(page, 'The job was saved.')
  const [refused, accepted] = (await saves()).slice(-2)
  expect(accepted.agentJob.version).toBe(refused.agentJob.version + 1)
  console.log('Stale passed: a lost race opens the compare, and Reload and keep my changes saves on the next try.')

  step = 'schedules'
  // The Schedules section: New Schedule from a preset with its sentence and next runs, and a shared schedule found by search and attached.
  await inspectorTab(job('Nightly'), 'Schedules').click()
  const section = inspectorPanel(job('Nightly'))
  await expect(section.getByRole('button', { name: /Nightly 02:30/ })).toBeVisible()
  await section.getByRole('button', { name: 'New Schedule', exact: true }).click()
  // Leaving Name empty, or a frequency with a longer sentence, keeps the search and its results in place: the press that leaves Name opens a result.
  const sharedSearch = section.getByRole('searchbox', { name: 'Search Shared Schedules', exact: true })
  await sharedSearch.fill('quarter')
  const quarterEnd = section.getByRole('list', { name: 'Shared schedules', exact: true }).getByRole('button', { name: /Quarter end/ })
  await expect(quarterEnd).toBeVisible()
  await section.getByLabel('Name', { exact: true }).click()
  const blocked = section.getByRole('button', { name: /needs a fix before Save/ })
  const searchPlaces = await placesDuring(sharedSearch, async () => {
    await quarterEnd.click()
    await expect(section.getByRole('region', { name: 'Shared schedule Quarter end', exact: true })).toBeVisible()
    // A schedule that blocks Save says so on its row, even while another is selected.
    await expect(blocked).toContainText('The schedule needs a name.')
    await blocked.click()
    await section.getByLabel('Occurs', { exact: true }).selectOption({ label: 'Monthly, relative' })
    await section.getByLabel('Name', { exact: true }).fill('Reports for every department, on the first Sunday')
  })
  expect(searchPlaces, 'the shared schedules keep their place as the rows above them change').toHaveLength(1)
  await section.getByLabel('Occurs', { exact: true }).selectOption({ label: 'Daily' })
  await section.getByLabel('Name', { exact: true }).fill('Weekly reports')
  const runsUnderName = async () => Math.round((await section.getByRole('region', { name: 'Next 5 runs', exact: true }).boundingBox()).y - (await section.getByLabel('Name', { exact: true }).boundingBox()).y)
  const dailyPlace = await runsUnderName()
  await section.getByRole('button', { name: 'Weekdays At…', exact: true }).click()
  await expect(section.getByRole('spinbutton', { name: 'Every How Many Weeks', exact: true })).toBeVisible()
  expect(await runsUnderName(), 'a preset moves none of the fields under it').toBe(dailyPlace)
  // Nor does any frequency, at widths where the longest take two, three and more lines.
  const [scheduleW, scheduleH] = await page.evaluate(() => [window.innerWidth, window.innerHeight])
  const occurs = section.getByLabel('Occurs', { exact: true })
  for (const width of [scheduleW, 1364, 1180, 1040]) {
    await resizeContent(app, page, width, scheduleH)
    const places = new Set()
    for (const frequency of ['Daily', 'Weekly', 'Monthly', 'Monthly, relative']) {
      await occurs.selectOption({ label: frequency })
      for (const every of ['Every', 'Once At']) {
        await section.getByRole('radio', { name: every, exact: true }).click()
        places.add(await runsUnderName())
      }
    }
    expect([...places], `the fields under a frequency stay in place at ${width}`).toHaveLength(1)
  }
  await resizeContent(app, page, scheduleW, scheduleH)
  await section.getByRole('button', { name: 'Every Day At…', exact: true }).click()
  await section.getByRole('button', { name: 'Weekdays At…', exact: true }).click()
  await expect(section.getByText('Occurs every week on Monday, Tuesday, Wednesday, Thursday, Friday at 00:00.', { exact: false })).toBeVisible()
  await expect(section.getByRole('region', { name: 'Next 5 runs', exact: true }).getByRole('listitem')).toHaveCount(5)
  await sharedSearch.fill('quarter')
  await quarterEnd.click()
  await section.getByRole('region', { name: 'Shared schedule Quarter end', exact: true }).getByRole('button', { name: 'Attach to This Job', exact: true }).click()
  await page.screenshot({ path: 'artifacts/agent-job-schedules.png' })
  await verb('Nightly', 'Save · 2 changes').click()
  await seeToast(page, 'The job was saved.')
  expect((await saves()).at(-1).agentJob.schedules).toMatchObject({ attach: [{ id: 2, version: 1 }], add: [{ name: 'Weekly reports', enabled: true, timing: { freqType: 8, freqInterval: 62 } }] })
  await expect(section.getByRole('button', { name: /Weekly reports/ })).toBeVisible()
  console.log('Schedules passed: a preset fills a new schedule, a search finds a shared one to attach, and both go with the job\'s Save.')

  step = 'schedules document'
  // Manage Schedules from the palette: the Enabled box saves at once, and the selected schedule's rename saves under its guard.
  const scheduleSaves = async () => (await calls('actions.execute')).filter(call => call.action === 'agentSchedule')
  await page.keyboard.press('F1')
  await page.keyboard.type('Manage Schedules')
  await quickInputRows(page).filter({ hasText: 'Manage Schedules' }).first().click()
  await expect(documentTab(page, 'Schedules - server-a')).toHaveAttribute('aria-selected', 'true')
  const grid = page.getByRole('table', { name: 'Schedules', exact: true })
  await expect(grid.getByRole('button', { name: 'Weekly reports', exact: true })).toBeVisible()
  // Every column fits beside the details in a 1440 px window.
  const gridSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(app, page, 1440, 900)
  await expect.poll(() => grid.evaluate(table => table.offsetWidth - table.parentElement.clientWidth), { message: 'the schedules list needs no sideways scroll at 1440 px' }).toBeLessThanOrEqual(0)
  await resizeContent(app, page, ...gridSize)
  const nightlySwitch = grid.getByRole('switch', { name: 'Enabled: Nightly 02:30', exact: true })
  // Saving…, the outcome and the read after it all appear beside the grid, never above it: the switch stays under the pointer.
  await nightlySwitch.scrollIntoViewIfNeeded()
  const switchPlaces = await placesDuring(grid, async () => {
    await nightlySwitch.click()
    await expect.poll(async () => (await scheduleSaves()).at(-1)).toMatchObject({ target: { kind: 'agent' }, agentSchedule: { op: 'disable', schedule: { id: 1, version: 2 } } })
    await expect(nightlySwitch).not.toBeChecked()
    await seeToast(page, 'Nightly 02:30')
  })
  expect(switchPlaces, 'the schedules grid does not move while a schedule is saved').toHaveLength(1)
  // The row just disabled is as tall as the enabled ones, so the rows under it did not move either.
  const rowHeights = await grid.getByRole('row').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))
  expect(new Set(rowHeights).size, 'enabled and disabled schedules have rows of one height').toBe(1)
  await grid.getByRole('button', { name: 'Quarter end', exact: true }).click()
  const detail = page.getByRole('region', { name: 'Schedule Quarter end', exact: true })
  // Delete opens its inline confirmation docked inside the 1440x900 viewport, focuses Cancel, leaves the fields above steady,
  // styles its confirming Delete button as danger, and returns focus to the toolbar Delete button on Escape or Cancel.
  const [beforeDeleteW, beforeDeleteH] = await page.evaluate(() => [window.innerWidth, window.innerHeight])
  await resizeContent(app, page, 1440, 900)
  const schedulesBar = page.getByRole('toolbar', { name: 'Schedules', exact: true })
  const toolbarDelete = schedulesBar.getByRole('button', { name: 'Delete', exact: true })
  const nameBeforeDelete = await detail.getByLabel('Name', { exact: true }).boundingBox()
  const toolbarDangerColor = await toolbarDelete.evaluate(button => getComputedStyle(button).color)
  await toolbarDelete.click()
  const deletePrompt = detail.getByRole('alertdialog', { name: 'Delete schedule', exact: true })
  await expect(deletePrompt).toBeVisible()
  await expect(deletePrompt).toContainText('Delete the schedule Quarter end?')
  const confirmCancel = deletePrompt.getByRole('button', { name: 'Cancel', exact: true })
  const confirmDelete = deletePrompt.getByRole('button', { name: 'Delete', exact: true })
  await expect(confirmCancel).toBeFocused()
  await expect(toolbarDelete).toBeDisabled()
  const [detailBox, promptBox, nameAfterDelete, viewportHeight, confirmStyles] = await Promise.all([
    detail.boundingBox(),
    deletePrompt.boundingBox(),
    detail.getByLabel('Name', { exact: true }).boundingBox(),
    page.evaluate(() => window.innerHeight),
    Promise.all([
      confirmDelete.evaluate(button => ({ color: getComputedStyle(button).color, weight: Number(getComputedStyle(button).fontWeight) })),
      confirmCancel.evaluate(button => getComputedStyle(button).color)
    ])
  ])
  expect(promptBox.height, 'the delete prompt has visible height').toBeGreaterThan(0)
  expect(promptBox.y, 'the delete prompt stays inside the detail pane').toBeGreaterThanOrEqual(detailBox.y - 1)
  expect(promptBox.y + promptBox.height, 'the delete prompt stays above the detail pane bottom').toBeLessThanOrEqual(detailBox.y + detailBox.height + 1)
  expect(promptBox.y + promptBox.height, 'the delete prompt is visible inside the 1440x900 window').toBeLessThanOrEqual(viewportHeight)
  expect(Math.round(nameAfterDelete.y), 'opening the delete prompt does not shift the fields above').toBe(Math.round(nameBeforeDelete.y))
  expect(confirmStyles[0].color, 'the confirming Delete button uses the danger foreground color').toBe(toolbarDangerColor)
  expect(confirmStyles[0].color, 'the confirming Delete button stands out from Cancel').not.toBe(confirmStyles[1])
  expect(confirmStyles[0].weight, 'the confirming Delete button is semibold').toBeGreaterThanOrEqual(600)
  await page.keyboard.press('Escape')
  await expect(deletePrompt).toHaveCount(0)
  await expect(toolbarDelete).toBeFocused()
  await toolbarDelete.click()
  await expect(confirmCancel).toBeFocused()
  await confirmCancel.click()
  await expect(deletePrompt).toHaveCount(0)
  await expect(toolbarDelete).toBeFocused()
  // Beside a wide Object Explorer the toolbar wraps, so the focus going back to Delete does not scroll the document sideways.
  await resizeContent(app, page, 1024, 700)
  const explorerSash = await dockPanelSash(page).boundingBox(), sashX = explorerSash.x + explorerSash.width / 2, sashY = explorerSash.y + explorerSash.height / 2
  const dragExplorer = async (from, to) => {
    await page.mouse.move(from, sashY)
    await page.mouse.down()
    await page.mouse.move(to, sashY, { steps: 4 })
    await page.mouse.up()
  }
  await dragExplorer(sashX, 500)
  await expect.poll(() => schedulesBar.evaluate(bar => bar.parentElement.clientWidth)).toBeLessThan(560)
  const sideways = () => schedulesBar.evaluate(bar => [bar.parentElement.scrollWidth - bar.parentElement.clientWidth, bar.parentElement.scrollLeft])
  await toolbarDelete.click()
  await confirmCancel.click()
  await expect(toolbarDelete).toBeFocused()
  expect(await sideways(), 'the narrow document has nothing cut off at its side, and did not scroll').toEqual([0, 0])
  await dragExplorer((await dockPanelSash(page).boundingBox()).x + explorerSash.width / 2, sashX)
  await resizeContent(app, page, 1440, 900)
  await detail.getByLabel('Name', { exact: true }).fill('Quarter close')
  await detail.getByRole('button', { name: 'Save · 1 change', exact: true }).click()
  // The notice of the save rises above a question opened under it.
  await expect(toasts(page).filter({ hasText: 'Saved Quarter close.' })).toBeVisible()
  const closePrompt = page.getByRole('alertdialog', { name: 'Delete schedule', exact: true })
  await toolbarDelete.click()
  await expect(closePrompt.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await expect.poll(async () => {
    const [notice, question] = await Promise.all([toasts(page).filter({ hasText: 'Saved Quarter close.' }).boundingBox(), closePrompt.boundingBox()])
    return notice.y + notice.height <= question.y
  }, { message: 'the notice of the save does not cover the delete question' }).toBe(true)
  await page.keyboard.press('Escape')
  await seeToast(page, 'Saved Quarter close.')
  await resizeContent(app, page, beforeDeleteW, beforeDeleteH)
  expect((await scheduleSaves()).at(-1)).toMatchObject({ agentSchedule: { op: 'update', schedule: { id: 2 }, name: 'Quarter close' } })
  await page.screenshot({ path: 'artifacts/agent-schedules-dark.png' })
  // With every change saved the tab closes at once, and New › Schedule… opens it again on a new schedule; Create adds it.
  await closeDocumentButton(page, 'Schedules - server-a').click()
  await expect(documentTab(page, 'Schedules - server-a')).toHaveCount(0)
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], ['New', 'Schedule…'])
  const created = page.getByRole('region', { name: 'New schedule', exact: true })
  // New schedule puts the caret in its Name, not in the filter, once the first read draws it.
  await expect(created.getByLabel('Name', { exact: true })).toBeFocused()
  await created.getByLabel('Name', { exact: true }).fill('Ad hoc')
  // The time field's parts take typed digits (3 then 0 in the minutes is 30, not 00) and move on by themselves; its picker sets
  // AM/PM by click, and Set keeps the time.
  const at = created.getByRole('group', { name: 'At', exact: true })
  const atPart = name => at.getByRole('spinbutton', { name, exact: true })
  await atPart('Hours').focus()
  await page.keyboard.type('0230')
  await expect(atPart('Hours')).toHaveValue('02')
  await expect(atPart('Minutes')).toHaveValue('30')
  await expect(atPart('Seconds')).toBeFocused()
  await at.getByRole('button', { name: 'Choose a Time', exact: true }).click()
  const timePicker = page.getByRole('dialog', { name: 'Choose a Time', exact: true })
  await expect(timePicker.getByRole('listbox', { name: 'Seconds', exact: true })).toBeFocused()
  await timePicker.getByRole('listbox', { name: 'AM or PM', exact: true }).getByRole('option', { name: 'PM', exact: true }).click()
  await expect(atPart('AM or PM')).toHaveValue('PM')
  await page.screenshot({ path: 'artifacts/agent-schedule-time-picker-dark.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await page.screenshot({ path: 'artifacts/agent-schedule-time-picker-light.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await timePicker.getByRole('button', { name: 'Set', exact: true }).click()
  await expect(timePicker).toHaveCount(0)
  // Focus goes back to the part of the column last used.
  await expect(atPart('AM or PM')).toBeFocused()
  await created.getByRole('button', { name: 'Create', exact: true }).click()
  await seeToast(page, 'Created Ad hoc.')
  expect((await scheduleSaves()).at(-1)).toMatchObject({ agentSchedule: { op: 'create', name: 'Ad hoc', enabled: true, timing: { activeStartTime: 143000 } } })
  await expect(page.getByRole('region', { name: 'Schedule Ad hoc', exact: true })).toBeVisible()
  await documentTab(page, 'Job Properties - Nightly').click()
  console.log('Schedules document passed: Enabled saves at once, a rename saves under its guard, and New › Schedule… creates one with a typed and picked time.')

  step = 'start at step'
  // Start Once at Step lists the steps and sends the chosen one; the header shows the run.
  await job('Nightly').getByRole('button', { name: 'Start Once at Step', exact: true }).click()
  await expect(quickInputRows(page)).toHaveCount(3)
  await quickInputRows(page).filter({ hasText: 'Rebuild indexes' }).click()
  await expect.poll(async () => (await calls('actions.execute')).filter(call => call.action === 'startJob').at(-1)).toMatchObject({ target: { name: 'Nightly' }, stepName: 'Rebuild indexes' })
  // Until the start is answered, its progress pill stands beside the state's.
  await expect(documentState(job('Nightly')).filter({ hasText: 'Running' })).toBeVisible({ timeout: 30000 })
  await expect(documentState(job('Nightly')).filter({ hasText: 'Idle · Last run succeeded' })).toBeVisible({ timeout: 45000 })
  console.log('Start at Step passed: the step menu sends the chosen step and the header follows the run.')

  step = 'steps'
  // Steps (AG-6b): pick a step, point its failure at another, move a step to the top (its targets follow), Parse, delete with Undo, and
  // Save sends the planner's renumbering with the Start step.
  await inspectorTab(job('Nightly'), 'Steps').click()
  const list = job('Nightly').getByRole('listbox', { name: 'Steps', exact: true })
  await expect(list.getByRole('option')).toHaveCount(3)
  await list.getByRole('option', { name: /Rebuild indexes/ }).click()
  const editor = job('Nightly').getByRole('group', { name: 'Step 2: Rebuild indexes', exact: true })
  await expect(editor.getByLabel('Step Name', { exact: true })).toHaveValue('Rebuild indexes')
  const typeChoices = editor.getByRole('radiogroup', { name: 'Type', exact: true }).getByRole('radio')
  // A small Windows desktop can start with the editor already narrower than the two-column breakpoint.
  const editorWidths = await editor.evaluate(({ style }) => ({ minWidth: style.minWidth, maxWidth: style.maxWidth }))
  for (const [width, columns] of [[420, 2], [300, 1]]) {
    const measured = await editor.evaluate((node, px) => {
      node.style.minWidth = node.style.maxWidth = px + 'px'
      return node.getBoundingClientRect().width
    }, width)
    expect(measured).toBe(width)
    const buttons = await typeChoices.evaluateAll(items => items.map(item => {
      const { top, bottom, height } = item.getBoundingClientRect()
      return { top, bottom, height }
    }))
    expect(buttons.length).toBeGreaterThan(2)
    expect(new Set(buttons.map(box => box.top)).size).toBe(Math.ceil(buttons.length / columns))
    for (const [index, box] of buttons.entries()) {
      expect(box.height).toBeGreaterThanOrEqual(22)
      if (index >= columns) expect(box.top - buttons[index - columns].bottom).toBeGreaterThanOrEqual(2)
    }
  }
  await editor.evaluate((node, widths) => { Object.assign(node.style, widths) }, editorWidths)
  await editor.getByLabel('On Failure', { exact: true }).selectOption({ label: 'Go to step 3: Update statistics' })
  await list.getByRole('option', { name: /Update statistics/ }).click()
  const moved = job('Nightly').getByRole('group', { name: 'Step 3: Update statistics', exact: true })
  await moved.getByRole('button', { name: 'Move Up', exact: true }).click()
  await job('Nightly').getByRole('group', { name: 'Step 2: Update statistics', exact: true }).getByRole('button', { name: 'Move Up', exact: true }).click()
  await expect(list.getByRole('option').first()).toContainText('Update statistics')
  // Rebuild indexes is step 3 now and still goes to Update statistics, step 1.
  await expect(list.getByRole('option').nth(2)).toContainText('Step 1')
  const top = job('Nightly').getByRole('group', { name: 'Step 1: Update statistics', exact: true })
  await top.getByRole('button', { name: 'Parse', exact: true }).click()
  await expect(top.getByRole('status')).toContainText('Commands completed successfully.')
  expect((await calls('language.parse')).at(-1)).toMatchObject({ text: '-- Update statistics\nSELECT 3;' })
  await top.getByRole('button', { name: 'Make Start Step', exact: true }).click()
  await list.getByRole('option', { name: /Check integrity/ }).click()
  const listTop = (await list.boundingBox()).y
  await job('Nightly').getByRole('group', { name: 'Step 2: Check integrity', exact: true }).getByRole('button', { name: 'Delete', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(list.getByRole('option')).toHaveCount(2)
  // The list keeps its place and takes the focus, so Enter again deletes nothing.
  await expect(list).toBeFocused()
  await page.keyboard.press('Enter')
  const deleted = toasts(page).filter({ hasText: "Deleted step 2 'Check integrity'." })
  await expect(deleted).toBeVisible()
  await expect(list.getByRole('option')).toHaveCount(2)
  expect((await list.boundingBox()).y).toBe(listTop)
  await page.screenshot({ path: 'artifacts/agent-job-steps.png' })
  await deleted.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(list.getByRole('option')).toHaveCount(3)
  await expect(list).toBeFocused()
  await job('Nightly').getByRole('group', { name: 'Nightly actions', exact: true }).getByRole('button', { name: /^Save · [0-9]+ changes$/ }).click()
  await seeToast(page, 'The job was saved.')
  const stepsSave = (await saves()).at(-1).agentJob.steps
  expect(stepsSave.temporary).toHaveLength(3)
  expect(stepsSave.writes.map(write => write.name)).toEqual(['Update statistics', 'Check integrity', 'Rebuild indexes'])
  expect(stepsSave.writes[2]).toMatchObject({ onFailAction: 4, onFailStepId: 1 })
  expect(stepsSave.startStepId).toBe(1)
  await expect(list.getByRole('option').first()).toContainText('Start step')
  await expect(list.getByRole('option').first()).toContainText('Update statistics')
  console.log('Steps passed: targets follow a move, Parse reports, Delete undoes, and Save renumbers the steps with the Start step.')

  step = 'load from file'
  // Load from File… (AG-11): main's own open dialog (stubbed here), filtered to the type's scripts plus All files; the file's text (UTF-16
  // with a byte order mark and CRLF line endings, which it keeps) replaces the command as one edit Undo takes back, and Save writes it.
  const script = resolve(control, 'cleanup.ps1')
  await writeFile(script, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Output "Grüße"\r\nGet-ChildItem D:\\Backups\r\n', 'utf16le')]))
  await app.evaluate(({ dialog }, path) => {
    globalThis.variaStepDialogs = []
    dialog.showOpenDialog = async (_window, options) => { globalThis.variaStepDialogs.push(options); return { canceled: false, filePaths: [path] } }
  }, script)
  await list.getByRole('option', { name: /Rebuild indexes/ }).click()
  const rebuild = job('Nightly').getByRole('group', { name: 'Step 3: Rebuild indexes', exact: true })
  await expect(rebuild.getByRole('button', { name: 'Load from File…', exact: true })).toHaveCount(0)
  await rebuild.getByRole('radio', { name: 'PowerShell', exact: true }).click()
  await rebuild.getByRole('button', { name: 'Load from File…', exact: true }).click()
  await expect(editorSurface(rebuild)).toContainText('Get-ChildItem')
  expect(await app.evaluate(() => globalThis.variaStepDialogs)).toEqual([expect.objectContaining({ title: 'Load PowerShell Script', filters: [{ name: 'PowerShell scripts', extensions: ['ps1', 'psm1', 'psd1'] }, { name: 'All files', extensions: ['*'] }] })])
  await expect(unsavedMark(documentTab(page, 'Job Properties - Nightly'))).toBeVisible()
  await editorSurface(rebuild).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(editorSurface(rebuild)).not.toContainText('Get-ChildItem')
  await expect(editorSurface(rebuild)).toContainText('SELECT')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect(editorSurface(rebuild)).toContainText('Get-ChildItem')
  await job('Nightly').getByRole('group', { name: 'Nightly actions', exact: true }).getByRole('button', { name: /^Save · [0-9]+ changes?$/ }).click()
  await seeToast(page, 'The job was saved.')
  expect((await saves()).at(-1).agentJob.steps.writes.find(write => write.name === 'Rebuild indexes')).toMatchObject({ subsystem: 'PowerShell', command: 'Write-Output "Grüße"\r\nGet-ChildItem D:\\Backups\r\n' })
  // Ctrl+S in the command: the save reads the job into a new text, and the caret stays in it for the next key.
  const command = editorTextbox(rebuild)
  await editorSurface(rebuild).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('# one ')
  await page.keyboard.press('ControlOrMeta+s')
  await expect(verb('Nightly', 'Save')).toBeDisabled()
  await expect(command).toBeFocused()
  await page.keyboard.type('two ')
  await expect(editorSurface(rebuild)).toContainText(/#\s+one\s+two\s+Write-Output/)
  await seeToast(page, 'The job was saved.')
  await verb('Nightly', 'Save · 1 change').click()
  await seeToast(page, 'The job was saved.')
  console.log('Load from File passed: the step type\'s filter, the text as one undoable edit, and Save writes it.')

  step = 'step card geometry'
  // Balanced 3-column step cards: mixed TSQL, SSIS, and PowerShell cards share identical 44px badge width and aligned ✓/✗ X-offsets.
  await list.getByRole('option', { name: /Check integrity/ }).click()
  await job('Nightly').getByRole('group', { name: 'Step 2: Check integrity', exact: true }).getByRole('radio', { name: 'SSIS package', exact: true }).click()
  const geo = await stepCardFlowGeometry(list)
  expect(geo.map(row => row.typeText)).toEqual(['TSQL', 'SSIS', 'PS'])
  expect([...new Set(geo.map(row => row.typeWidth))]).toEqual([44])
  expect(new Set(geo.map(row => row.okX)).size).toBe(1)
  expect(new Set(geo.map(row => row.badX)).size).toBe(1)
  expect(geo.every(row => row.okHeight > 0 && row.okHeight <= 20 && row.badHeight > 0 && row.badHeight <= 20)).toBe(true)
  console.log('Step card geometry passed: TSQL, SSIS, and PS cards align ✓ and ✗ columns at identical X-offsets.')

  step = 'SSIS package picker'
  // The SSIS step's Package field searches the whole catalog (one packages read); Enter or a click writes the package into the field.
  await job('Nightly').getByRole('button', { name: 'Add Step', exact: true }).click()
  const ssisStep = job('Nightly').getByRole('group', { name: /^Step 4: / })
  await ssisStep.getByRole('radio', { name: 'SSIS package', exact: true }).click()
  const packageField = ssisStep.getByRole('combobox', { name: 'Package', exact: true })
  const packageList = ssisStep.getByRole('listbox', { name: 'Packages in SSISDB', exact: true })
  await packageField.click()
  await expect(packageList.getByRole('option')).toHaveText([/^Finance/, /^HR/, /^Operations/, /^Sales/])
  expect((await calls('ssis.describe')).filter(call => call.view === 'packages')).toEqual([expect.objectContaining({ target: { kind: 'ssisCatalog', name: 'SSISDB' } })])
  await packageField.fill('fin sales')
  await expect(packageList.getByRole('option')).toHaveText([/^LoadStagingSales\.dtsx\s*Finance › ETL/])
  await packageField.fill('load')
  await expect(packageList.getByRole('option')).toHaveCount(7)
  await page.screenshot({ path: resolve('artifacts', 'agent-ssis-picker-list.png') })
  await packageField.fill('fin sales')
  await packageField.press('Enter')
  await expect(packageField).toHaveValue('\\SSISDB\\Finance\\ETL\\LoadStagingSales.dtsx')
  await expect(packageList).toBeHidden()
  await expect(ssisStep.getByText('In SSISDB', { exact: true })).toBeVisible()
  await page.screenshot({ path: resolve('artifacts', 'agent-ssis-picker-picked.png') })
  // Every value control ends at one right edge, the Parameters table's, and the Package field clears the Server box.
  const box = async locator => { const found = await locator.boundingBox(); if (!found) throw new Error('No box for ' + locator); return found }
  const right = async locator => { const found = await box(locator); return Math.round(found.x + found.width) }
  const packageBox = await box(packageField.locator('..'))
  const serverBox = await box(ssisStep.getByRole('textbox', { name: 'Server', exact: true }))
  const edges = {
    name: await right(ssisStep.getByRole('textbox', { name: 'Step Name', exact: true })),
    type: await right(ssisStep.getByRole('radiogroup', { name: 'Type', exact: true })),
    runAs: await right(ssisStep.getByRole('combobox', { name: 'Run As', exact: true })),
    package: Math.round(packageBox.x + packageBox.width),
    server: Math.round(serverBox.x + serverBox.width),
    environment: await right(ssisStep.getByRole('combobox', { name: 'Environment', exact: true })),
    parameters: await right(ssisStep.getByRole('table', { name: 'Parameters', exact: true }))
  }
  expect(Math.max(...Object.values(edges)) - Math.min(...Object.values(edges)), JSON.stringify(edges)).toBeLessThanOrEqual(1)
  expect(serverBox.y - (packageBox.y + packageBox.height)).toBeGreaterThanOrEqual(4)
  // Tree shows only the matching branches, opened; Esc keeps the package the field had.
  await packageField.fill('staging')
  await ssisStep.getByRole('radio', { name: 'Tree', exact: true }).click()
  await expect(packageList.getByRole('option')).toHaveText([/^Finance$/, /^ETL$/, /^LoadStaging\.dtsx/, /^LoadStagingHR\.dtsx/, /^LoadStagingSales\.dtsx/, /^HR$/, /^Payroll$/, /^LoadStagingPayroll\.dtsx/])
  // The first package is ready for Enter; Left folds only a folder or project the keys moved to (until then it moves the caret).
  await expect(packageList.getByRole('option', { selected: true })).toHaveText(/^LoadStaging\.dtsx/)
  await packageField.press('ArrowLeft')
  await expect(packageList.getByRole('option')).toHaveCount(8)
  await packageField.press('ArrowUp')
  await packageField.press('ArrowLeft')
  await expect(packageList.getByRole('option')).toHaveText([/^Finance$/, /^ETL$/, /^HR$/, /^Payroll$/, /^LoadStagingPayroll\.dtsx/])
  await page.screenshot({ path: resolve('artifacts', 'agent-ssis-picker-tree.png') })
  await packageField.press('Escape')
  await expect(packageField).toHaveValue('\\SSISDB\\Finance\\ETL\\LoadStagingSales.dtsx')
  // Enter in Tree picks the one match rather than folding its folder.
  await packageField.fill('payroll export')
  await expect(packageList.getByRole('option')).toHaveText([/^HR$/, /^Payroll$/, /^ExportPayrollFile\.dtsx/])
  await packageField.press('Enter')
  await expect(packageField).toHaveValue('\\SSISDB\\HR\\Payroll\\ExportPayrollFile.dtsx')
  // A click picks too, and the project's environments and the package's parameters follow.
  await packageField.fill('daily')
  await packageList.getByRole('option', { name: 'Daily.dtsx, Finance › Loads', exact: true }).click()
  await expect(packageField).toHaveValue('\\SSISDB\\Finance\\Loads\\Daily.dtsx')
  await expect(ssisStep.getByRole('combobox', { name: 'Environment', exact: true }).getByRole('option', { name: 'Test', exact: true })).toBeAttached()
  await expect(ssisStep.getByRole('table', { name: 'Parameters', exact: true })).toContainText('Rows')
  // An empty field lists this session's recent packages first.
  await packageField.fill('')
  await expect(packageList.getByRole('option').nth(0)).toHaveAccessibleName('Daily.dtsx, Finance › Loads')
  await expect(packageList.getByRole('option').nth(1)).toHaveAccessibleName('ExportPayrollFile.dtsx, HR › Payroll')
  await expect(packageList.getByRole('group', { name: 'Recent', exact: true }).getByRole('option')).toHaveCount(3)
  await expect(packageList.getByRole('group', { name: 'All folders', exact: true })).toBeVisible()
  await page.screenshot({ path: resolve('artifacts', 'agent-ssis-picker-recent.png') })
  await packageField.press('Escape')
  await expect(packageField).toHaveValue('\\SSISDB\\Finance\\Loads\\Daily.dtsx')
  // Enter on the unedited field keeps the package.
  await packageField.click()
  await packageField.press('Enter')
  await expect(packageList).toBeHidden()
  await expect(packageField).toHaveValue('\\SSISDB\\Finance\\Loads\\Daily.dtsx')
  // A full path SSISDB does not list is taken as written, even with the pointer over a near match, and flagged.
  await packageField.fill('\\SSISDB\\Fin\\ETL\\LoadStaging.dtsx')
  await packageList.getByRole('option').first().hover()
  await packageField.press('Enter')
  await expect(packageField).toHaveValue('\\SSISDB\\Fin\\ETL\\LoadStaging.dtsx')
  await expect(ssisStep.getByText('Not in SSISDB', { exact: true })).toBeVisible()
  console.log('SSIS package picker passed: one catalog read, word search, Enter and click write the field, the tree, Esc and Recent.')
  // Reload with changes asks first: Keep Editing leaves them, Discard and Reload drops them.
  await verb('Nightly', 'Reload').click()
  const reloadQuestion = page.getByRole('alertdialog', { name: 'Unsaved Changes', exact: true })
  await expect(reloadQuestion.getByRole('button', { name: 'Keep Editing', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(reloadQuestion).toHaveCount(0)
  await expect(packageField).toHaveValue('\\SSISDB\\Fin\\ETL\\LoadStaging.dtsx')
  await verb('Nightly', 'Reload').click()
  await reloadQuestion.getByRole('button', { name: 'Discard and Reload', exact: true }).click()
  await expect(verb('Nightly', 'Save')).toBeVisible()

  step = 'new job'
  // New Job from the palette: Copy an Existing Job fills General and Notifications; Create adds the job.
  await page.keyboard.press('F1')
  await expect(page.getByRole('combobox', { name: 'Command Palette', exact: true })).toBeFocused()
  await page.keyboard.type('New Job')
  await quickInputRows(page).filter({ hasText: 'New Job…' }).first().click()
  await expect(documentTab(page, 'New Job')).toHaveAttribute('aria-selected', 'true')
  const panel = documentFrame(page, 'New Job').getByRole('group', { name: 'New Job', exact: true })
  await panel.getByRole('button', { name: /Copy an Existing Job/ }).click()
  await quickInputRows(page).filter({ hasText: 'Backup' }).click()
  const draft = documentFrame(page, 'Copy of Backup')
  await inspectorTab(draft, 'General').click()
  await expect(draft.getByLabel('Description', { exact: true })).toHaveValue('Backup maintenance.')
  // Copy an Existing Job opens Create Job Like This (AG-6e): Changes from source holds a Name of its own beside General's.
  await inspectorTab(draft, 'Changes from source').click()
  await draft.getByRole('group', { name: 'Job', exact: true }).getByLabel('Name', { exact: true }).fill('Backup weekly')
  await documentVerb(documentFrame(page, 'Backup weekly'), 'Backup weekly', 'Create').click()
  await expect(documentTab(page, 'Job Properties - Backup weekly')).toHaveAttribute('aria-selected', 'true')
  await seeToast(page, 'The job was created.')
  expect((await saves()).at(-1)).toMatchObject({ target: { kind: 'agent' }, agentJob: { name: 'Backup weekly', description: 'Backup maintenance.', emailLevel: 2, emailOperator: 'DBA Team' } })
  expect((await saves()).at(-1).agentJob.version).toBeUndefined()

  console.log('New Job passed: the palette opens New Job, Copy an Existing Job fills it, and Create adds the job.')

  step = 'new alert'
  // The job document's Alerts section opens New Alert with the job as its response; Create sends one agentAlert action on the Agent node.
  const backupWeekly = documentFrame(page, 'Backup weekly')
  await inspectorTab(backupWeekly, 'Notifications & Alerts').click()
  await backupWeekly.getByRole('button', { name: 'New Alert for This Job…', exact: true }).click()
  await expect(documentTab(page, 'New Alert')).toHaveAttribute('aria-selected', 'true')
  await documentFrame(page, 'New Alert').getByLabel('Name', { exact: true }).fill('Backup weekly late')
  const alert = documentFrame(page, 'Backup weekly late')
  await alert.getByLabel('Add an Operator', { exact: true }).selectOption('DBA Team')
  await expect(alert.getByRole('listitem').filter({ hasText: 'DBA Team' })).toBeVisible()
  await documentVerb(alert, 'Backup weekly late', 'Create').click()
  await expect(documentTab(page, 'Alert Properties - Backup weekly late')).toHaveAttribute('aria-selected', 'true')
  await seeToast(page, 'The alert was created.')
  const alertSave = (await calls('actions.execute')).filter(call => call.action === 'agentAlert').at(-1)
  expect(alertSave).toMatchObject({ target: { kind: 'agent' }, agentAlert: { name: 'Backup weekly late', severity: 17, notifications: [{ name: 'DBA Team', methods: 1, change: 'add' }] } })
  expect(alertSave.agentAlert.jobId).toBeTruthy()
  expect(alertSave.agentObjectId).toBeUndefined()
  await page.screenshot({ path: 'artifacts/agent-alert-dark.png' })
  // The Agent node's New submenu opens both documents too; an untouched one closes at once.
  for (const [item, title] of [['Alert…', 'New Alert'], ['Operator…', 'New Operator']]) {
    await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], ['New', item])
    await expect(documentTab(page, title)).toHaveAttribute('aria-selected', 'true')
    await expect(documentFrame(page, title).getByLabel('Name', { exact: true })).toBeFocused()
    await closeDocumentButton(page, title).click()
    await expect(documentTab(page, title)).toHaveCount(0)
  }
  console.log('New alert passed: the job document opens New Alert for the job, Create adds it with its operator, and the Agent node\'s New opens New Alert and New Operator.')

  step = 'operators grid'
  // The palette opens the grid; a cell click cycles its methods, Save sends that alert's change with its id, and Send Test E-mail runs at once.
  await page.keyboard.press('F1')
  await expect(page.getByRole('combobox', { name: 'Command Palette', exact: true })).toBeFocused()
  await page.keyboard.type('Operators and Notifications')
  await quickInputRows(page).filter({ hasText: 'Operators and Notifications…' }).first().click()
  await expect(documentTab(page, 'Operators and Notifications - server-a')).toHaveAttribute('aria-selected', 'true')
  const operators = documentFrame(page, 'Operators and notifications')
  // This document has no state of its own: the room its header keeps for the Disconnected chip never cuts the title.
  await expect(operators.getByRole('button', { name: 'New Operator', exact: true })).toBeVisible()
  const operatorsSize = await page.evaluate(() => [innerWidth, innerHeight])
  for (const width of [1100, 1060, 1024, 1000]) {
    await resizeContent(app, page, width, 900)
    await expect.poll(async () => (await documentHeadingProblems(operators)).filter(problem => /chevron|is cut beside/.test(problem)), { message: `the operators header at ${width} px` }).toEqual([])
  }
  await operators.getByRole('button', { name: 'Add Recommended Alerts…', exact: true }).click()
  const recommended = page.getByRole('dialog', { name: 'Add Recommended Alerts', exact: true })
  const alertList = recommended.getByRole('list', { name: 'Recommended alerts', exact: true })
  await expect(alertList.getByRole('listitem')).toHaveCount(11)
  expect(await alertList.evaluate(list => list.scrollHeight <= list.clientHeight)).toBe(true)
  await recommended.getByRole('button', { name: 'Cancel', exact: true }).click()
  await resizeContent(app, page, ...operatorsSize)
  await operators.getByRole('button', { name: 'Severity 017, On Call: not notified', exact: true }).click()
  await expect(operators.getByRole('button', { name: 'Severity 017, On Call: E-mail', exact: true })).toBeVisible()
  await documentVerb(operators, 'Operators and notifications', 'Save · 1 change').click()
  await seeToast(page, 'The notifications were saved.')
  expect((await calls('actions.execute')).filter(call => call.action === 'agentAlert').at(-1)).toMatchObject({ target: { kind: 'agentAlert', name: 'Severity 017' }, agentObjectId: 21,
    agentAlert: { notifications: [{ name: 'On Call', methods: 1, change: 'add' }] } })
  await operators.getByRole('button', { name: 'DBA Team', exact: true }).click()
  await operators.getByRole('button', { name: 'Send Test E-mail', exact: true }).click()
  await seeToast(page, 'Test e-mail queued for DBA Team.')
  expect((await calls('actions.execute')).filter(call => call.action === 'notifyOperator').at(-1)).toMatchObject({ target: { kind: 'agentOperator', name: 'DBA Team' }, agentObjectId: 1 })
  await page.screenshot({ path: 'artifacts/agent-operators-dark.png' })
  console.log('Operators grid passed: a changed cell saves as its alert\'s change, and Send Test E-mail names the operator by id.')

  step = 'create like'
  // Create Job Like This… on Job Activity Monitor's bar (AG-6e): New Job filled from Backup with Changes from source first, saved disabled.
  // Replace across the copy previews each match and replaces only the ticked ones; Compare with source lists the differences; Create
  // sends New Job's own save with the copied steps.
  // By now the tab strip overflows, so the monitor comes forward through its own command (one per connection).
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  await expect(documentTab(page, 'Job Activity Monitor - server-a')).toHaveAttribute('aria-selected', 'true')
  await jobCell('Backup').click()
  await chooseJamMoreAction(page, documentFrame(page, 'Job Activity Monitor'), 'Create Job Like This…')
  const like = documentFrame(page, 'Copy of Backup')
  await expect(inspectorTabs(like).getByRole('tab').first()).toContainText('Changes from source')
  await expect(like.getByRole('group', { name: 'Job', exact: true }).getByRole('switch', { name: 'Enable when saved', exact: true })).not.toBeChecked()
  await expect(like.getByRole('group', { name: /^Step 1 / })).toContainText('Database')
  await like.getByLabel('Find', { exact: true }).fill('Backup')
  await like.getByLabel('Replace With', { exact: true }).fill('Archive')
  await like.getByRole('button', { name: 'Preview', exact: true }).click()
  const matches = like.getByRole('list', { name: 'Matches', exact: true }).getByRole('checkbox')
  await expect(matches).toHaveCount(1)
  await like.getByRole('button', { name: 'Replace 1 Match', exact: true }).click()
  const archive = documentFrame(page, 'Copy of Archive')
  await seeToast(page, 'Replaced 1 match.')
  await archive.getByRole('button', { name: 'Compare with source', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Compare with source', exact: true }).getByRole('table', { name: 'Compare with source', exact: true })).toContainText('Copy of Archive')
  await page.screenshot({ path: 'artifacts/agent-job-create-like-dark.png' })
  await documentVerb(archive, 'Copy of Archive', 'Create').click()
  await expect(documentTab(page, 'Job Properties - Copy of Archive')).toHaveAttribute('aria-selected', 'true')
  const likeSave = (await saves()).at(-1)
  expect(likeSave).toMatchObject({ target: { kind: 'agent' }, agentJob: { name: 'Copy of Archive', enabled: false, description: 'Backup maintenance.' } })
  expect(likeSave.agentJob.steps.writes.map(write => write.name)).toEqual(['Check integrity', 'Rebuild indexes'])
  expect(likeSave.agentIdentity).toBeUndefined()
  console.log('Create like passed: Job Activity Monitor opens a copy with Changes from source, Replace previews and applies, and Create saves it disabled with its steps.')

  step = 'create several'
  // Create several (AG-6f): the copy turned into a table. Paste Rows adds a row per line; a name msdb has is flagged and skipped; Open full
  // editor opens a row as a job tab whose edits come back as Other changes; each row is created on its own, then Enable the Created Jobs.
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  await jobCell('Backup').click()
  await chooseJamMoreAction(page, documentFrame(page, 'Job Activity Monitor'), 'Create Job Like This…')
  await documentFrame(page, 'Copy of Backup').getByRole('button', { name: 'Create Several…', exact: true }).click()
  const several = documentFrame(page, 'Create Several Jobs')
  const severalTable = several.getByRole('table', { name: 'Jobs to create', exact: true })
  await expect(documentTab(page, 'Create Several Jobs')).toHaveAttribute('aria-selected', 'true')
  await expect(severalTable.getByLabel('Name, row 1', { exact: true })).toBeFocused()
  const severalBar = several.getByRole('toolbar', { name: 'Create several', exact: true })
  const pastePlaces = await placesDuring(severalTable, async () => {
    await severalBar.getByRole('button', { name: 'Paste Rows…', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Paste Rows', exact: true }).getByRole('textbox')).toBeFocused()
  })
  expect(pastePlaces, 'the paste box opens over the table').toHaveLength(1)
  expect((await page.getByRole('dialog', { name: 'Paste Rows', exact: true }).getByRole('textbox').boundingBox()).height, 'the paste box shows several lines').toBeGreaterThan(90)
  await page.getByRole('dialog', { name: 'Paste Rows', exact: true }).getByRole('textbox').fill('Backup HR\nBackup Payroll\nNightly\n')
  await page.getByRole('button', { name: 'Add 3 Rows', exact: true }).click()
  const rows = several.getByRole('table', { name: 'Jobs to create', exact: true })
  await rows.getByLabel('Name, row 1', { exact: true }).fill('Backup Ops')
  await expect(rows.getByRole('row').nth(4)).toContainText('A job with this name exists.')
  await expect(severalBar.getByRole('button', { name: 'Review and Create 3 Jobs', exact: true })).toBeEnabled()
  await rows.getByRole('button', { name: 'Row 2', exact: true }).click()
  await several.getByRole('button', { name: 'Open Full Editor', exact: true }).click()
  await expect(documentTab(page, 'Row 2 · Backup HR')).toHaveAttribute('aria-selected', 'true')
  const rowEditor = documentFrame(page, 'Backup HR')
  await expect(rowEditor.getByLabel('Name', { exact: true })).toBeFocused()
  await inspectorTab(rowEditor, 'General').click()
  await rowEditor.getByLabel('Description', { exact: true }).fill('HR backups.')
  await rowEditor.getByRole('button', { name: 'Back to the table', exact: true }).click()
  await expect(documentTab(page, 'Create Several Jobs')).toHaveAttribute('aria-selected', 'true')
  await expect(documentTab(page, 'Row 2 · Backup HR')).toHaveCount(0)
  await expect(rows.getByLabel('Name, row 2', { exact: true })).toBeFocused()
  await expect(several.getByRole('table', { name: 'Differences', exact: true })).toContainText('HR backups.')
  await expect(rows.getByRole('row').nth(2)).toContainText('+1 field')
  await page.screenshot({ path: 'artifacts/agent-job-create-several-dark.png' })
  // With few columns, a long message uses the width of the Check cell before it is cut. A small screen clamps the window: Check is pinned there at its own
  // width, over a table that scrolls.
  const message = await rows.getByRole('row').nth(1).getByRole('cell').last().evaluate(cell => ({ cell: cell.clientWidth, pill: cell.firstElementChild.offsetWidth, cut: cell.firstElementChild.lastElementChild.scrollWidth > cell.firstElementChild.lastElementChild.clientWidth, table: cell.closest('table').parentElement.clientWidth }))
  if (await page.evaluate(() => innerWidth) >= 1360) expect(message.cell, 'Check takes the spare width').toBeGreaterThan(330)
  else expect(message.cell, 'Check keeps its own width').toBeGreaterThanOrEqual(Math.floor(Math.min(316, message.table * 0.4)) - 1)
  expect(!message.cut || message.pill >= message.cell - 20, `the message fills its cell: ${JSON.stringify(message)}`).toBe(true)
  // However many columns there are, what is wrong with a row stays in view.
  await severalBar.getByRole('button', { name: /^Columns/ }).click()
  const columnsPanel = page.getByRole('dialog', { name: 'Columns', exact: true })
  for (const column of ['Owner', 'Category', 'Description']) await columnsPanel.getByRole('checkbox', { name: column, exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(severalBar.getByRole('button', { name: /^Columns/ })).toBeFocused()
  const checkHeader = rows.getByRole('columnheader', { name: 'Check', exact: true })
  await expect(checkHeader).toBeInViewport({ ratio: 1 })
  // Nor does it hide the field that Tab goes to in the columns under it.
  await rows.getByLabel('Name, row 2', { exact: true }).focus()
  const reached = []
  for (;;) {
    const field = await page.evaluate(() => { const active = document.activeElement, box = active.getBoundingClientRect(); return { name: active.getAttribute('aria-label') ?? '', right: box.right } })
    if (!field.name.endsWith(', row 2')) break
    reached.push(field.name)
    expect(field.right, `${field.name} is clear of Check`).toBeLessThanOrEqual((await checkHeader.boundingBox()).x)
    await page.keyboard.press('Tab')
  }
  expect(reached, 'Tab goes through the added columns').toEqual(expect.arrayContaining(['Name, row 2', 'Owner, row 2', 'Description, row 2']))
  // A press that closes a panel reaches the field under it, though the selected row's Name, which has the focus first, is scrolled out of view.
  const scrolled = () => rows.evaluate(table => table.parentElement.scrollLeft)
  await rows.getByLabel('Name, row 2', { exact: true }).focus()
  await rows.evaluate(table => { table.parentElement.scrollLeft = table.scrollWidth })
  const across = await scrolled()
  expect(across, 'the added columns scroll').toBeGreaterThan(0)
  await severalBar.getByRole('button', { name: 'Fill Names…', exact: true }).click()
  const fillPanel = page.getByRole('dialog', { name: 'Fill Names', exact: true })
  await expect(fillPanel.getByRole('textbox')).toBeFocused()
  const pressed = rows.getByLabel(/, row 4$/).last()
  await pressed.click()
  await expect(fillPanel).toHaveCount(0)
  await expect(pressed).toBeFocused()
  expect(await scrolled(), 'the table stays under the pointer').toBe(across)
  await severalBar.getByRole('button', { name: /^Columns/ }).click()
  for (const column of ['Owner', 'Category', 'Description']) await columnsPanel.getByRole('checkbox', { name: column, exact: true }).uncheck()
  await page.keyboard.press('Escape')
  await severalBar.getByRole('button', { name: 'Review and Create 3 Jobs', exact: true }).click()
  await several.getByRole('button', { name: 'Create 3 Jobs', exact: true }).click()
  await expect(several.getByRole('status').filter({ hasText: 'Done: 3 jobs created (disabled), 1 skipped. Each row was its own transaction.' })).toBeVisible()
  const severalSaves = (await saves()).slice(-3)
  expect(severalSaves.map(save => [save.target.kind, save.agentJob.name, save.agentJob.enabled])).toEqual([['agent', 'Backup Ops', false], ['agent', 'Backup HR', false], ['agent', 'Backup Payroll', false]])
  expect(severalSaves[1].agentJob.description).toBe('HR backups.')
  expect(new Set(severalSaves.map(save => save.requestId)).size).toBe(3)
  await expect(several.getByRole('table', { name: 'Results', exact: true })).toContainText('Skipped: A job with this name exists.')
  await page.screenshot({ path: 'artifacts/agent-job-create-several-results-dark.png' })
  await several.getByRole('button', { name: 'Enable the 3 Created Jobs', exact: true }).click()
  await seeToast(page, 'Enabled 3 jobs.')
  const enabled = (await calls('actions.execute')).filter(call => call.action === 'enable').slice(-3)
  expect(enabled.map(call => call.target.name)).toEqual(['Backup Ops', 'Backup HR', 'Backup Payroll'])
  expect(enabled.every(call => /^[0-9a-f-]{36}$/.test(call.agentIdentity.jobId))).toBe(true)
  // The skipped row keeps the tab unsaved; removing it leaves only created rows, so the tab is clean and the app can quit.
  await expect(unsavedMark(documentTab(page, 'Create Several Jobs'))).toHaveCount(1)
  await several.getByRole('button', { name: 'Back to the Table', exact: true }).click()
  await rows.getByRole('button', { name: 'Row 4', exact: true }).click()
  await several.getByRole('button', { name: 'Remove Row', exact: true }).click()
  await expect(rows.getByRole('button', { name: 'Row 4', exact: true })).toHaveCount(0)
  await expect(unsavedMark(documentTab(page, 'Create Several Jobs'))).toHaveCount(0)
  console.log('Create several passed: pasted rows, a skipped existing name, a full-editor edit back on its row, one save per row and Enable the Created Jobs.')

  step = 'timeline'
  // The Schedules Timeline (AG-14): Backup attached to Nightly 02:30 starts during Nightly's usual 18 minutes, so the Timeline flags and
  // explains the overlap; the keyboard walks Nightly's runs and Enter opens its job; Next 7 days, zoom and Open schedule.
  await page.keyboard.press('F1')
  await page.keyboard.type('Manage Schedules')
  await quickInputRows(page).filter({ hasText: 'Manage Schedules' }).first().click()
  await expect(documentTab(page, 'Schedules - server-a')).toHaveAttribute('aria-selected', 'true')
  const scheduleGrid = page.getByRole('table', { name: 'Schedules', exact: true })
  const nightlyEnabled = scheduleGrid.getByRole('switch', { name: 'Enabled: Nightly 02:30', exact: true })
  if (!await nightlyEnabled.isChecked()) {
    await nightlyEnabled.click()
    await expect(nightlyEnabled).toBeChecked()
    // Dismissed, since it lies over Attach in a small window.
    await seeToast(page, 'Nightly 02:30')
  }
  await scheduleGrid.getByRole('button', { name: 'Nightly 02:30', exact: true }).click()
  const nightlySchedule = page.getByRole('region', { name: 'Schedule Nightly 02:30', exact: true })
  await nightlySchedule.getByLabel('Attach a Job', { exact: true }).selectOption({ label: 'Backup' })
  await nightlySchedule.getByRole('button', { name: 'Attach', exact: true }).click()
  await nightlySchedule.getByRole('button', { name: /^Save · 1 change/ }).click()
  await seeToast(page, 'Saved Nightly 02:30.')
  await page.getByRole('radio', { name: 'Timeline', exact: true }).click()
  const timeline = page.getByRole('grid', { name: 'Schedules timeline', exact: true })
  await expect(timeline.getByRole('rowheader', { name: /^Nightly/ })).toBeVisible()
  await expect(timeline.getByRole('rowheader', { name: /^Backup\b/ }).first()).toBeVisible()
  const overlaps = page.getByRole('region', { name: 'Overlaps', exact: true })
  await expect(overlaps).toContainText('Overlap 02:30–02:48: Backup starts once during Nightly.')
  const nightlyLane = timeline.getByRole('gridcell', { name: /^Nightly,/ })
  await nightlyLane.focus()
  await page.keyboard.press('End')
  await expect(page.getByText(/^Nightly: 02:30 to 02:48, schedule Nightly 02:30, usual run 18 min, overlaps another job$/)).toHaveCount(1)
  await page.screenshot({ path: 'artifacts/agent-schedules-timeline-dark.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await nightlyLane.locator(part.agentTimelineBar).first().hover()
  const timelineTip = page.locator(part.agentTimelineTooltip)
  await expect(timelineTip).toBeVisible()
  await expect(timelineTip).not.toHaveCSS('box-shadow', 'none')
  await page.screenshot({ path: 'artifacts/agent-schedules-timeline-light.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
  await page.keyboard.press('Enter')
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await documentTab(page, 'Schedules - server-a').click()
  await page.getByRole('radio', { name: 'Next 7 days', exact: true }).click()
  // Backup has only Nightly 02:30: a run each day of the week from Monday.
  await expect(timeline.getByRole('gridcell', { name: /^Backup, .*7 runs, first Mon 02:30/ })).toBeVisible()
  // The keys walk the runs: End the last (Sunday), Left the one before it (Saturday), Home the first (Weekly reports at Monday 00:00).
  await nightlyLane.focus()
  await page.keyboard.press('End')
  await expect(page.getByText(/^Nightly: Sun 02:30 to Sun 02:48,/)).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByText(/^Nightly: Sat 02:30 to Sat 02:48,/)).toHaveCount(1)
  await page.keyboard.press('Home')
  await expect(page.getByText(/^Nightly: Mon 00:00 to Mon 00:18, schedule Weekly reports,/)).toHaveCount(1)
  // A click on a drawn bar opens that run's job (its tab, open since Enter above).
  await nightlyLane.locator(part.agentTimelineBar).last().click()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')
  await documentTab(page, 'Schedules - server-a').click()
  const zoomIn = page.getByRole('button', { name: 'Zoom In', exact: true })
  await zoomIn.click()
  await expect(page.getByRole('slider', { name: 'Scroll the Timeline', exact: true })).toBeEnabled()
  // Show all turns itself off and keeps the focus.
  const showAll = page.getByRole('button', { name: 'Show All', exact: true })
  await showAll.focus()
  await page.keyboard.press('Enter')
  await expect(showAll).toHaveAttribute('aria-disabled', 'true')
  await expect(showAll).toBeFocused()
  // Open schedule from the keyboard lands on the schedule's row in the grid.
  await overlaps.getByRole('button', { name: 'Open Nightly 02:30', exact: true }).first().focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Schedule Nightly 02:30', exact: true })).toBeVisible()
  await expect(scheduleGrid.getByRole('button', { name: 'Nightly 02:30', exact: true })).toBeFocused()
  await documentTab(page, 'Job Properties - Nightly').click()
  console.log('Timeline passed: an overlap flagged and explained, the keyboard walks runs and opens the job, Next 7 days, a bar click, zoom keeping focus and Open schedule focusing the row.')

  step = 'shared schedule'
  // Nightly 02:30 is now Nightly's and Backup's. The grid names its jobs; its notice names both and an edit makes it a warning, moving neither
  // the fields nor the grid's columns, and Save says how many jobs it changes; Save as new schedule moves the edit to a new schedule. The job
  // document's notice does the same and offers Copy for this job only.
  await documentTab(page, 'Schedules - server-a').click()
  await page.getByRole('radio', { name: 'Grid', exact: true }).click()
  const sharedRow = scheduleGrid.getByRole('row').filter({ has: page.getByRole('button', { name: 'Nightly 02:30', exact: true }) })
  await expect(sharedRow.getByRole('cell').nth(4)).toContainText(/^Shared: (Nightly|Backup), \+1 \((Nightly, Backup|Backup, Nightly)\)$/)
  await sharedRow.getByRole('button', { name: 'Nightly 02:30', exact: true }).click()
  const sharedDetail = page.getByRole('region', { name: 'Schedule Nightly 02:30', exact: true })
  const sharedBanner = sharedDetail.getByRole('group', { name: 'Shared schedule', exact: true })
  const saveAsNew = sharedBanner.getByRole('button', { name: 'Save as new schedule', exact: true })
  await expect(sharedBanner.getByText('A change here applies to all of them').first()).toBeVisible()
  await expect(sharedBanner.getByRole('button', { name: 'Backup', exact: true })).toBeVisible()
  await expect(saveAsNew).toBeDisabled()
  const topOf = async locator => Math.round((await locator.boundingBox()).y)
  const columns = () => scheduleGrid.getByRole('columnheader').evaluateAll(cells => cells.map(cell => Math.round(cell.getBoundingClientRect().left)))
  const sharedName = sharedDetail.getByLabel('Name', { exact: true })
  const still = [await topOf(sharedName), await columns()]
  await sharedName.fill('Nightly 03:00')
  await expect(sharedBanner.getByText('Renaming it renames it for all of them').first()).toBeVisible()
  await expect(saveAsNew).toBeEnabled()
  assert.deepEqual([await topOf(sharedName), await columns()], still, 'the first edit of a shared schedule moves neither the field nor the columns')
  await expect(sharedBanner.getByRole('button', { name: 'Backup', exact: true })).toBeVisible()
  await expect(sharedDetail.getByRole('button', { name: 'Save · changes 2 jobs', exact: true })).toBeVisible()
  await page.screenshot({ path: 'artifacts/agent-schedules-shared-dark.png' })
  await saveAsNew.click()
  const savedAsNew = page.getByRole('region', { name: 'New schedule', exact: true })
  await expect(savedAsNew.getByLabel('Name', { exact: true })).toHaveValue('Nightly 03:00')
  await seeToast(page, 'Nightly 02:30 keeps its settings')
  await savedAsNew.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(scheduleGrid.getByRole('button', { name: 'Nightly 02:30', exact: true })).toBeVisible()
  await documentTab(page, 'Job Properties - Nightly').click()
  // The job document was read before Backup took Nightly 02:30: Reload reads who uses it now.
  await verb('Nightly', 'Reload').click()
  await expect(verb('Nightly', 'Save')).toBeVisible()
  await inspectorTab(job('Nightly'), 'Schedules').click()
  const jobSchedules = inspectorPanel(job('Nightly'))
  await jobSchedules.getByRole('button', { name: /^Nightly 02:30/ }).click()
  const jobBanner = jobSchedules.getByRole('group', { name: 'Shared schedule', exact: true })
  await expect(jobBanner.getByText('A change here applies to it too').first()).toBeVisible()
  const jobName = jobSchedules.getByLabel('Name', { exact: true }), jobNameTop = await topOf(jobName)
  await jobName.fill('Nightly 03:00')
  await expect(jobBanner.getByRole('alert')).toHaveText('Also used by one other job. Renaming it renames it for that job too.')
  assert.equal(await topOf(jobName), jobNameTop, 'the first edit of a shared schedule moves no field of the job')
  await jobBanner.getByRole('button', { name: 'Copy for this job only', exact: true }).click()
  await expect(jobBanner).toHaveCount(0)
  await expect(jobSchedules.getByLabel('Name', { exact: true })).toHaveValue('Nightly 03:00')
  await verb('Nightly', 'Reload').click()
  await reloadQuestion.getByRole('button', { name: 'Discard and Reload', exact: true }).click()
  await expect(verb('Nightly', 'Save')).toBeVisible()
  console.log('Shared schedule passed: the grid names its jobs, an edit warns and counts them, Save as new schedule keeps the shared one, and the job document offers its copy.')

  step = 'light'
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await page.screenshot({ path: 'artifacts/agent-job-light.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))

  if (failures.length) throw new Error('Page errors: ' + failures.join(' | '))
  console.log('Job document suite passed.')
} catch (error) {
  console.error(`Job document suite failed at "${step}":`, error)
  await page.screenshot({ path: 'artifacts/agent-job-failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await app.close().catch(() => app.process()?.kill())
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
