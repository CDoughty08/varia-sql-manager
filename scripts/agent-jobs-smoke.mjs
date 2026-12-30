// SQL Server Agent's Job Activity Monitor against the fake backend's jobs (tests/fixtures/backend.mjs, VARIA_TEST_BACKEND=workbench):
// the Agent node's menu opens one live document per connection listing the jobs with
// tiles and tones, the expanded Jobs folder's rows show their state chips (AG-12), list a job created elsewhere without Refresh
// and end their view when collapsed, a view chip and Clear Filters narrow and restore the list through live.update, two selected jobs get Start
// as one request each with a result line per job, the status bar follows the newest started job to its outcome, the Last Run
// chevron shows the selected job's last run in place, the list's row menu and F5 refresh it (AG-10), Change Owner and Attach Schedule (AG-3b) send one request per job from their
// forms under the list (Escape closes one), View History opens the Log File Viewer (AG-5a) with the selected job
// checked, whose sources, outcome filter, selected run, whole message and Delete History work against the fake history, the
// SQL Server Agent error log (AG-5b) shows its rows and a row's message and Recycle asks first (Enter cancels), closing
// ends the view, and Enter on the Job Activity Monitor node opens it again. Screenshots in Dark and Light go to artifacts/.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chooseExplorerMenuItem, expandExplorerPath, explorerMenuItems, explorerTree, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { chooseJamMoreAction, chooseJamSuspend, chooseRecycle, closeDocumentButton, documentHeader, connectDialogWindow, fieldRingAndNote, documentFrame, documentTab, fleetServerChips, fleetToolbar, gridPart, gridTones, explorerLiveStatus, jamSuspendChip, jamSuspendDialog, jamSuspendPopover, jamTile, jamToolbar, liveGrid, liveGridSelector, menuItemNames, placesDuring, statusBar, statusChips, submitConnect, toolbarButton, waitingChips, documentTitle, searchFieldOf, seeToast, toasts, toolbarOverlaps, liveGridView, gridColumnPlace } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'agent-jobs-profile-'))
const control = await mkdtemp(resolve('artifacts', 'agent-jobs-backend-'))
// The fake backend lists the SQL Server Agent node only for this suite.
await writeFile(resolve(control, 'agent-node'), '')
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('Job Activity Monitor suite exceeded its time limit.'); app.process()?.kill(); process.exitCode = 1 }, 240000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
let step = 'start'
page.on('pageerror', error => failures.push(error.message))

const tabName = 'Job Activity Monitor - server-a'
const frame = () => documentFrame(page, 'Job Activity Monitor')
const grid = () => liveGrid(page, 'Jobs')
const parts = { grid: liveGridSelector('Jobs'), row: gridPart.row, cell: gridPart.cell, tones: gridTones }
/** The jobs shown, top to bottom: name, status and last run outcome (the grid draws only the columns in view), and tone. */
const rows = () => page.evaluate(({ grid, row, cell, tones }) => {
  const toneOf = element => Object.keys(tones).find(tone => element.matches(tones[tone])) ?? 'none'
  const text = (element, column) => [...element.querySelectorAll(cell)].find(item => item.style.display !== 'none' && item.getAttribute('aria-colindex') === String(column + 2))?.textContent
  return [...document.querySelectorAll(`${grid} ${row}`)].filter(element => element.style.display !== 'none' && element.hasAttribute('aria-rowindex'))
    .map(element => ({ index: Number(element.getAttribute('aria-rowindex')) - 2, name: text(element, 0), status: text(element, 2), outcome: text(element, 4), tone: toneOf(element) }))
    .sort((a, b) => a.index - b.index)
}, parts)
const calls = async method => parseCalls(await readFile(resolve(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method).map(call => call.params)
const views = () => page.evaluate(() => window.__variaLive.snapshot().handles.filter(handle => handle.source === 'agent.jobs'))
const tile = name => jamTile(frame(), name)
const bulkBar = () => jamToolbar(frame())
const startVerb = () => bulkBar().getByRole('button', { name: 'Start', exact: true })
const jobCell = name => grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: new RegExp(`^${name}$`) }) }).locator(gridPart.cell).nth(2)
/** Right-clicking a column header opens the grid's own menu, with Sort and Fit Column and no command for the jobs. */
async function headerMenuIsTheGridsOwn(list) {
  await list.locator(gridPart.columnHeader).filter({ hasText: /^Name$/ }).click({ button: 'right' })
  const menu = page.getByRole('menu').first()
  for (const name of [/^Sort Ascending/, /^Fit Column/]) await expect(menu.getByRole('menuitem', { name })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /^(Start|Stop|Enable|Disable) Job/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
}
async function connect(server) {
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(window, dialog, { timeout: 30000 })
}

try {
  step = 'open'
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
  await connect('server-a')
  // Job Activity Monitor leads the Agent node's menu, after its New submenu (which the Agent lanes' New › Job…, Proxy… and the rest fill).
  expect((await explorerMenuItems(page, 'server-a', 'SQL Server Agent')).names.filter(name => name !== 'New')[0]).toBe('Job Activity Monitor')
  await page.keyboard.press('Escape')
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  await expect(frame()).toBeVisible()
  await expect.poll(async () => (await rows()).map(row => `${row.name} ${row.status} ${row.outcome} ${row.tone}`)).toEqual(['Nightly Idle Failed error', 'Backup Idle Succeeded none', 'Purge Idle Succeeded muted'])
  expect((await calls('live.subscribe')).find(call => call.source === 'agent.jobs')).toMatchObject({ source: 'agent.jobs', probes: [{ probe: 'agent.jobs.list' }, { probe: 'agent.jobs.service' }] })
  await expect(tile('Last Run Failed')).toHaveAttribute('aria-label', /^Last Run Failed: 1/)
  await expect(tile('Disabled')).toHaveAttribute('aria-label', /^Disabled: 1/)
  await page.screenshot({ path: 'artifacts/agent-jobs-dark.png' })
  expect(await jobCell('Nightly').evaluate(cell => getComputedStyle(cell).textOverflow), 'a value cut by its column ends with an ellipsis').toBe('ellipsis')
  console.log('Open passed: the Agent node\'s menu opens Job Activity Monitor with the jobs, their tones and the counts.')

  step = 'overview'
  // The Agent overview (AG-15) from the Agent node's menu: the fake server's service, tiles and checks, and a fix opening the owner
  // of what it fixes (Show Them: Job Activity Monitor on its Failed view).
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Agent Overview')
  await expect(documentTab(page, 'Agent Overview - server-a')).toHaveAttribute('aria-selected', 'true')
  const overview = documentFrame(page, 'SQL Server Agent')
  await expect(overview.getByRole('status', { name: 'SQL Server Agent: Running', exact: true })).toBeVisible()
  await expect(overview.getByRole('listitem', { name: 'Problem: 1 job failed in the last 24 hours', exact: true })).toBeVisible()
  await expect(overview.getByRole('listitem', { name: 'Warning: 1 job is owned by a disabled login', exact: true })).toBeVisible()
  await expect(overview.getByRole('listitem', { name: 'Warning: 1 job notifies no one when it fails', exact: true })).toBeVisible()
  await expect(overview.getByRole('listitem', { name: 'Warning: Recommended alerts are missing', exact: true })).toBeVisible()
  await expect(overview.getByRole('listitem', { name: 'Note: 1 schedule is unused', exact: true })).toBeVisible()
  await expect(overview.getByText('Live · every 1 min', { exact: true })).toBeVisible()
  await expect(overview.getByRole('heading', { name: 'Needs attention', exact: true })).toBeVisible()
  expect((await calls('live.subscribe')).find(call => call.source === 'agent.overview')).toMatchObject({ source: 'agent.overview', probes: [{ probe: 'agent.overview.read' }] })
  await page.screenshot({ path: 'artifacts/agent-overview-dark.png' })
  // The tiles share one height whether or not they have a subline (Running has none here), and a name links inside its check's sentence.
  const tileHeights = await overview.getByRole('group', { name: 'SQL Server Agent at a glance', exact: true }).getByRole('group').evaluateAll(tiles => tiles.map(tile => Math.round(tile.getBoundingClientRect().height)))
  expect(tileHeights).toHaveLength(4)
  expect(new Set(tileHeights).size).toBe(1)
  await expect(overview.getByRole('listitem', { name: 'Warning: 1 job notifies no one when it fails', exact: true }).getByRole('button', { name: 'Backup', exact: true })).toBeVisible()
  await overview.getByRole('listitem', { name: 'Problem: 1 job failed in the last 24 hours', exact: true }).getByRole('button', { name: 'Show Them', exact: true }).click()
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  await expect(tile('Last Run Failed')).toHaveAttribute('aria-pressed', 'true')
  await tile('Last Run Failed').click()
  await expect(tile('Last Run Failed')).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: 'Close Agent Overview - server-a', exact: true }).click()
  await expect.poll(async () => (await page.evaluate(() => window.__variaLive.snapshot().handles.filter(handle => handle.source === 'agent.overview'))).length).toBe(0)
  console.log("Overview passed: the Agent node's menu opens the Agent overview with its checks, and Show Them opens Job Activity Monitor on its failed jobs.")
  step = 'tree'
  // AG-12: the expanded Agent node watches agent.tree; the expanded Jobs folder opens its own agent.jobs view (beside the
  // document's) whose rows give each job's chip, and collapsing the folder ends that view.
  // The folder lists every job enabled (as if Purge was disabled after the listing), so Purge is dimmed by the live read alone.
  await writeFile(resolve(control, 'agent-listed-enabled'), '')
  await expandExplorerPath(page, 'server-a', 'SQL Server Agent', 'Jobs')
  await expect.poll(async () => (await page.evaluate(() => window.__variaLive.snapshot().handles.filter(handle => handle.source === 'agent.tree'))).length).toBe(1)
  await expect.poll(async () => (await views()).length).toBe(2)
  const jobRow = async name => revealExplorerRow(page, 'server-a', 'SQL Server Agent', 'Jobs', name)
  await expect(await jobRow('Nightly')).toHaveAttribute('aria-label', /Last run failed/)
  // The listing arrives after the first sample was taken, so it wins until the next sample (the list's 5 s interval) says otherwise.
  await expect(await jobRow('Purge')).toHaveAttribute('aria-label', /, disabled/, { timeout: 15000 })
  await rm(resolve(control, 'agent-listed-enabled'))
  await expect(await jobRow('Backup')).not.toHaveAttribute('aria-label', /Last run failed|Running|disabled/)
  // A job created elsewhere moves the jobs fingerprint, and the folder lists it without Refresh.
  await writeFile(resolve(control, 'agent-extra-job'), '')
  // The folder lists it after the probe's next sample, so the search repeats until the row is there.
  await expect(async () => { await expect(await jobRow('Archive')).toBeVisible() }).toPass({ timeout: 30000, intervals: [250, 500, 1000] })
  const jobsFolder = await revealExplorerRow(page, 'server-a', 'SQL Server Agent', 'Jobs')
  await jobsFolder.click()
  await page.keyboard.press('ArrowLeft')
  await expect(jobsFolder).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(async () => (await views()).length).toBe(1)
  console.log('Tree passed: the Jobs folder shows each job\'s state chip, lists a job created elsewhere without Refresh, and ends its view when collapsed.')

  step = 'filters'
  // Nothing is picked until the user picks a job; picking one moves no verb, and a job that leaves the list leaves the selection.
  await expect(bulkBar()).toContainText('Select a job')
  await expect(startVerb()).toBeDisabled()
  const startPlaces = await placesDuring(startVerb(), async () => {
    await jobCell('Nightly').click()
    await expect(bulkBar()).toContainText('1 job selected')
    await page.keyboard.press('Shift+ArrowDown')
    await expect(bulkBar()).toContainText('2 jobs selected')
  })
  expect(startPlaces, 'Start stays in place as jobs are picked').toHaveLength(1)
  // A KPI tile asks the backend for that view; Clear Filters shows every job again.
  await tile('Disabled').click()
  await expect(tile('Disabled')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await rows()).map(row => row.name)).toEqual(['Purge'])
  await expect(bulkBar()).toContainText('Select a job')
  await expect(startVerb()).toBeDisabled()
  expect((await calls('live.update')).some(update => update.probes?.some(probe => probe.probe === 'agent.jobs.list' && probe.view === 'disabled'))).toBe(true)
  await frame().getByRole('button', { name: 'Clear Filters', exact: true }).click()
  await expect(tile('Disabled')).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(async () => (await rows()).map(row => row.name)).toEqual(['Nightly', 'Backup', 'Purge'])
  await expect(bulkBar()).toContainText('Select a job')
  console.log('Filters passed: a KPI tile narrows the list and drops the jobs it hides from the selection, and Clear Filters restores the list.')

  step = 'inspect the failed SSIS step from the existing drawer'
  await jobCell('Nightly').click()
  await bulkBar().getByRole('button', { name: 'Last Run', exact: true }).click()
  const nightlyRun = frame().getByRole('region', { name: 'Last Run of Nightly', exact: true })
  const executionLink = nightlyRun.getByRole('button', { name: 'SSIS Execution 48213', exact: true })
  await executionLink.press('Enter')
  const lookup = page.getByRole('group', { name: 'Choose the SSIS catalog' })
  const catalog = lookup.getByRole('combobox', { name: 'Connected Server' })
  await expect(catalog).toHaveValue('')
  await expect(lookup.getByRole('button', { name: 'Inspect Beside', exact: true })).toBeDisabled()
  await catalog.selectOption({ index: 1 })
  await lookup.getByRole('button', { name: 'Inspect Beside', exact: true }).press('Enter')
  const candidate = documentFrame(page, 'SSIS candidate #48213')
  await expect(candidate.getByRole('region', { name: 'Selected candidate message' })).toContainText('Violation of PRIMARY KEY constraint')
  await expect(nightlyRun).toContainText('#12')
  await expect(candidate.getByRole('button', { name: /Stop|Re-run/ })).toHaveCount(0)
  await page.screenshot({ path: 'artifacts/agent-monitor-ssis.png' })
  await closeDocumentButton(page, 'SSIS candidate #48213 - server-a').click()
  await expect(executionLink).toBeVisible()
  await nightlyRun.getByRole('button', { name: 'Hide the Last Run', exact: true }).click()
  console.log('Job Activity Monitor preserved the selected failed run while comparing its SSIS messages.')

  step = 'inspect a running job beside the monitor'
  const running = resolve(control, 'agent-backup-running'), next = resolve(control, 'agent-backup-next')
  await writeFile(running, '')
  await jobCell('Backup').click()
  await bulkBar().getByRole('button', { name: 'Last Run', exact: true }).click()
  const previousBackup = frame().getByRole('region', { name: 'Last Run of Backup', exact: true })
  // As in the last run step below: a sample that beats the expand's acknowledgement leaves the drawer waiting for the next one.
  await expect(previousBackup).toContainText('#5', { timeout: 15_000 })
  await previousBackup.getByRole('button', { name: 'Current Run', exact: true }).click()
  const currentBackup = frame().getByRole('region', { name: 'Current Run of Backup', exact: true })
  await expect(currentBackup).toContainText('Copied the original backup.')
  await currentBackup.getByRole('button', { name: 'Open Beside', exact: true }).click()
  const fixedBackup = documentFrame(page, 'Backup')
  await expect(fixedBackup).toContainText('Run #17')
  await expect(liveGrid(fixedBackup, 'Run steps').locator(gridPart.cell, { hasText: /^Copy files$/ })).toBeVisible()
  await expect(fixedBackup.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(currentBackup.getByRole('button', { name: 'Focus Run', exact: true })).toBeVisible()
  const backupId = 'a1b2c3d4-0000-4000-8000-000000000002'
  expect((await calls('live.subscribe')).filter(call => call.source === 'agent.history' && call.args?.fixed).at(-1))
    .toMatchObject({ args: { jobs: [backupId], run: { job: backupId, instance: 17 } } })
  await writeFile(next, '')
  await fixedBackup.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(fixedBackup).toContainText('Run #18')
  await expect(liveGrid(fixedBackup, 'Run steps').locator(gridPart.cell, { hasText: /^Job outcome$/ })).toBeVisible()
  await expect(fixedBackup.getByRole('region', { name: 'Step 1 message' })).toContainText('Copied the original backup.')
  await expect(fixedBackup).not.toContainText('Copied the next backup.')
  await expect(fixedBackup.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0)
  await currentBackup.getByRole('button', { name: 'View current run', exact: true }).click()
  await expect(currentBackup).toContainText('Copied the next backup.')
  await expect(fixedBackup).toContainText('Copied the original backup.')
  await page.screenshot({ path: 'artifacts/agent-runs-beside.png' })
  await closeDocumentButton(page, 'Backup · 2026-11-16 01:00:00 · #18 - server-a').click()
  await currentBackup.getByRole('button', { name: 'Hide Run Details', exact: true }).click()
  await rm(next)
  await rm(running)
  await jobCell('Backup').click()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await rows()).find(row => row.name === 'Backup')?.status).toBe('Idle')
  console.log('The current step promoted to its outcome beside a newer run without losing its selection.')

  step = 'start'
  // Two jobs selected: Start sends one request per job and lists each one's result.
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('2 jobs selected')
  await bulkBar().getByRole('button', { name: 'Start', exact: true }).click()
  const results = frame().getByRole('log', { name: 'Start Jobs results', exact: true })
  await expect(results.getByRole('listitem')).toHaveCount(2)
  await expect(results.getByRole('listitem').filter({ hasText: 'Start requested' })).toHaveCount(2)
  for (const job of ['Nightly', 'Backup']) {
    const row = results.getByRole('listitem').filter({ hasText: job })
    const activity = row.getByRole('button', { name: /^View activity for / })
    await expect(activity).toHaveAttribute('data-control-variant', 'secondary')
    expect(await activity.evaluate(button => {
      const style = getComputedStyle(button)
      return style.borderTopStyle !== 'none' && parseFloat(style.borderTopWidth) > 0
        && style.borderTopColor !== 'rgba(0, 0, 0, 0)'
    }), 'View activity has a visible button border').toBe(true)
    const centers = await Promise.all([row.getByText(job, { exact: true }), row.getByText('Start requested'), activity]
      .map(async element => { const box = await element.boundingBox(); return box.y + box.height / 2 }))
    expect(Math.max(...centers) - Math.min(...centers), 'job, state and activity action line up').toBeLessThanOrEqual(1)
  }
  const starts = (await calls('actions.execute')).filter(call => call.action === 'startJob')
  expect(starts.map(call => ({ name: call.target.name, kind: call.target.kind, jobId: call.agentIdentity.jobId }))).toEqual([
    { name: 'Nightly', kind: 'agentJob', jobId: 'a1b2c3d4-0000-4000-8000-000000000001' }, { name: 'Backup', kind: 'agentJob', jobId: 'a1b2c3d4-0000-4000-8000-000000000002' }
  ])
  // Both watches stay addressable while their phases change, including jobs that already finished.
  const watching = statusBar(page).getByRole('button', { name: /^Watching [0-2](?: · |$)/ })
  await watching.click()
  const item = page.getByRole('dialog', { name: 'Watched runs', exact: true })
  const backupLink = item.getByRole('button', { name: /^View Job Activity for Backup on / })
  await expect(backupLink).toBeVisible()
  await expect(item.getByRole('button', { name: /^View Job Activity for Nightly on / })).toBeVisible()
  await page.screenshot({ path: 'artifacts/agent-jobs-started.png' })
  await expect(backupLink).toHaveAccessibleDescription(/^Succeeded/, { timeout: 45000 })
  const alignment = await backupLink.evaluate(link => {
    const status = link.ownerDocument.getElementById(link.getAttribute('aria-describedby'))
    const range = link.ownerDocument.createRange()
    range.selectNodeContents(link)
    const name = range.getBoundingClientRect()
    const detail = status.getBoundingClientRect()
    return { left: Math.abs(name.left - detail.left), gap: detail.top - name.bottom }
  })
  expect(alignment.left, 'the job name and status have the same inset').toBeLessThan(1)
  expect(alignment.gap, 'the job status appears below its name').toBeGreaterThanOrEqual(0)
  expect((await calls('live.subscribe')).some(call => call.source === 'agent.jobs' && call.args?.watch?.length === 2 && call.probes.some(probe => probe.probe === 'agent.jobs.watched'))).toBe(true)
  await expect.poll(async () => (await rows()).find(row => row.name === 'Nightly')?.outcome, { timeout: 30000 }).toBe('Succeeded')
  await item.getByRole('button', { name: /^Dismiss Backup on / }).click()
  await expect(item.getByRole('button', { name: /^Dismiss Backup on / })).toHaveCount(0)
  await expect(item.getByRole('button', { name: /^Dismiss Nightly on / })).toBeVisible()
  await expect(watching).toHaveAccessibleName(/^Watching 0 · Nightly: Succeeded/, { timeout: 45000 })
  await watching.click()
  await expect(item).toHaveCount(0)
  await frame().getByRole('region', { name: 'Start Jobs', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(results).toHaveCount(0)
  console.log('Start passed: Start sends one request per selected job, lists each result, and the status bar follows the job to its outcome.')

  step = 'last run'
  // One job selected: the Last Run toggle shows its last run in a split drawer with inline message preview and shortcuts.
  await jobCell('Purge').click()
  await expect(bulkBar()).toContainText('1 job selected')
  await bulkBar().getByRole('button', { name: 'Last Run', exact: true }).click()
  await expect(bulkBar().getByRole('button', { name: 'Last Run', exact: true })).toHaveAttribute('aria-expanded', 'true')
  const lastRun = frame().getByRole('region', { name: 'Last Run of Purge', exact: true })
  await expect(lastRun).toBeVisible()
  // A sample arriving before the expand acknowledgement leaves the drawer waiting for the next five-second sample.
  await expect(liveGrid(page, 'Last Run of Purge')).toContainText('(Job outcome)', { timeout: 15_000 })
  await expect(lastRun.getByRole('separator', { name: 'Resize last run message', exact: true })).toBeVisible()
  const preview = lastRun.getByRole('region', { name: 'Step message preview', exact: true })
  await expect(preview).toContainText('Executed as user: sa.')
  await expect(preview.getByRole('button', { name: 'Copy', exact: true })).toBeEnabled()
  await expect(lastRun.getByRole('button', { name: 'Open Job', exact: true })).toBeEnabled()
  await expect(lastRun.getByRole('button', { name: 'Log File Viewer', exact: true })).toBeEnabled()
  expect((await calls('live.update')).filter(update => update.args).at(-1)?.args).toEqual({ expand: 'a1b2c3d4-0000-4000-8000-000000000003' })
  await lastRun.getByRole('button', { name: 'Hide the Last Run', exact: true }).click()
  await expect(lastRun).toHaveCount(0)
  console.log('Last Run passed: the split drawer shows the selected job\'s last run and message preview and hides it again.')

  step = 'more jobs than fit'
  // The Name column widens for a longer name that arrives later. A form that opens under the list takes its lower rows: the picked
  // job stays in view above it, and closing the form puts the list back where it was.
  const nameWidth = async () => (await gridColumnPlace(grid(), 'Name')).width
  const shortNames = await nameWidth()
  await writeFile(resolve(control, 'agent-many-jobs'), '')
  await jobCell('Backup').click()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await liveGridView(grid())).rows.some(name => name?.startsWith('Archive'))).toBe(true)
  await expect.poll(nameWidth).toBeGreaterThan(shortNames)
  const settledView = await liveGridView(grid()), lowest = settledView.rows.at(-1)
  await jobCell(lowest).click()
  await expect(bulkBar()).toContainText('1 job selected')
  const beforeForm = await liveGridView(grid())
  expect(beforeForm.rows).toContain(lowest)
  await chooseJamMoreAction(page, frame(), 'Change Owner…')
  const formOver = frame().getByRole('region', { name: 'Change the owner of 1 job', exact: true })
  await expect(formOver).toBeVisible()
  await expect.poll(async () => { const { rows, scrollTop } = await liveGridView(grid()); return { fewer: rows.length < beforeForm.rows.length, shown: rows.includes(lowest), moved: scrollTop > beforeForm.scrollTop } }).toEqual({ fewer: true, shown: true, moved: true })
  await page.screenshot({ path: 'artifacts/agent-jobs-form-picked.png' })
  await formOver.getByLabel('New Owner', { exact: true }).press('Escape')
  await expect(formOver).toHaveCount(0)
  await expect.poll(async () => await liveGridView(grid())).toEqual(beforeForm)
  await rm(resolve(control, 'agent-many-jobs'))
  await jobCell(lowest).click()
  await page.keyboard.press('F5')
  // The picked job is gone from the list, and from what the buttons act on.
  await expect.poll(async () => (await rows()).map(row => row.name)).toEqual(['Nightly', 'Backup', 'Purge'])
  await expect(bulkBar()).toContainText('Select a job')
  console.log('More jobs than fit passed: a longer name widens its column, the picked job stays in view over a form, and the list goes back once it closes.')

  step = 'agent stopped'
  // Agent stopping and running again is said by a chip in the header, so the jobs stay under the pointer; its popover offers Start Agent….
  const sayAgent = async (serviceState, chips) => {
    await writeFile(resolve(control, 'explorer-status.json'), JSON.stringify({ agent: [serviceState === 4 ? 1 : 0, serviceState, 2] }))
    await documentHeader(frame()).getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(documentHeader(frame()).getByRole('button', { name: 'Agent stopped', exact: true })).toHaveCount(chips, { timeout: 20000 })
  }
  const stoppedPlaces = await placesDuring(grid(), async () => {
    await sayAgent(1, 1)
    await documentHeader(frame()).getByRole('button', { name: 'Agent stopped', exact: true }).click()
    const said = page.getByRole('dialog', { name: 'SQL Server Agent', exact: true })
    await expect(said).toContainText('SQL Server Agent is not running')
    await expect(said.getByRole('button', { name: 'Start Agent…', exact: true })).toBeVisible()
    await page.screenshot({ path: 'artifacts/agent-jobs-stopped.png' })
    await page.keyboard.press('Escape')
    await sayAgent(4, 0)
  })
  expect(stoppedPlaces, 'the list stays in place as Agent stops and runs again').toHaveLength(1)
  await rm(resolve(control, 'explorer-status.json'))
  console.log('Agent stopped passed: a chip in the header says so and offers Start Agent…, and the job list never moves.')

  step = 'row menu'
  // AG-10: a right-click on a job opens the list's own menu (agent.jobs.context through MenuService), not Query Output's; its Refresh,
  // like F5 in the list, reads the list again through live.update.
  await jobCell('Purge').click({ button: 'right' })
  const rowMenu = page.getByRole('menu', { name: 'Job Activity Monitor', exact: true })
  await expect(rowMenu).toBeVisible()
  const names = await menuItemNames(rowMenu)
  for (const name of ['Open', 'Script Job as CREATE', 'Start Job', 'Stop Job', 'Enable Job', 'Disable Job', 'Refresh']) expect(names.some(item => item.startsWith(name))).toBe(true)
  await expect(page.getByRole('menu', { name: 'Query output', exact: true })).toHaveCount(0)
  const refreshes = async () => (await calls('live.update')).filter(update => update.refresh === true).length
  const before = await refreshes()
  await rowMenu.getByRole('menuitem', { name: /^Refresh/ }).click()
  await expect(rowMenu).toHaveCount(0)
  await expect.poll(refreshes).toBeGreaterThan(before)
  await jobCell('Purge').click()
  const afterMenu = await refreshes()
  await page.keyboard.press('F5')
  await expect.poll(refreshes).toBeGreaterThan(afterMenu)
  // A column header is not every job of the list: its menu sorts and sizes the column, and the picked job stays the one picked.
  await headerMenuIsTheGridsOwn(grid())
  await expect(bulkBar()).toContainText('1 job selected')
  // The row menu replaces Query Output's menu, not its keys (outputGridFocus): Alt+Down on Status opens that column's filter.
  await grid().locator(gridPart.cell, { hasText: /^Purge$/ }).click()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Alt+ArrowDown')
  const statusFunnel = page.getByRole('dialog', { name: 'Filter Status', exact: true })
  await expect(statusFunnel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(statusFunnel).toHaveCount(0)
  console.log('Row menu passed: a right-click on a job opens the monitor\'s own menu, whose Refresh and F5 read the list again; Alt+Down still filters a column.')

  step = 'change owner'
  // Two jobs selected: Change Owner reads the logins, then sends one changeJobOwner per job with its own result line; Escape closes a form.
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('2 jobs selected')
  const ownerForm = frame().getByRole('region', { name: 'Change the owner of 2 jobs', exact: true })
  const listPlaces = await placesDuring(grid(), async () => {
    await chooseJamMoreAction(page, frame(), 'Change Owner…')
    await expect(ownerForm).toBeVisible()
  })
  expect(listPlaces, 'the jobs stay in place while a form opens').toHaveLength(1)
  await expect(ownerForm).toContainText('Nightly, Backup')
  await expect(ownerForm.getByRole('button', { name: 'Change Owner', exact: true })).toBeDisabled()
  await ownerForm.getByLabel('New Owner', { exact: true }).press('Escape')
  await expect(ownerForm).toHaveCount(0)
  await chooseJamMoreAction(page, frame(), 'Change Owner…')
  await ownerForm.getByLabel('New Owner', { exact: true }).fill('ops')
  await ownerForm.getByLabel('New Owner', { exact: true }).press('Enter')
  const ownerResults = frame().getByRole('log', { name: 'Change Job Owner results', exact: true })
  await expect(ownerResults.getByRole('listitem').filter({ hasText: 'Owner set to ops' })).toHaveCount(2)
  expect((await calls('actions.execute')).filter(call => call.action === 'changeJobOwner').map(call => ({ name: call.target.name, jobId: call.agentIdentity.jobId, owner: call.jobOwner }))).toEqual([
    { name: 'Nightly', jobId: 'a1b2c3d4-0000-4000-8000-000000000001', owner: 'ops' }, { name: 'Backup', jobId: 'a1b2c3d4-0000-4000-8000-000000000002', owner: 'ops' }
  ])
  await frame().getByRole('region', { name: 'Change Job Owner', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(ownerResults).toHaveCount(0)
  console.log('Change Owner passed: the form reads the logins and sends one request per selected job; Escape closes it.')

  step = 'job categories'
  // Change Category on two jobs: the form lists each job's current → new category before anything is sent, then one
  // changeJobCategory per job; Category ▾ opens the Category column's funnel.
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('2 jobs selected')
  await chooseJamMoreAction(page, frame(), 'Change Category…')
  const categoryForm = frame().getByRole('region', { name: 'Change the category of 2 jobs', exact: true })
  await expect(categoryForm.getByRole('button', { name: 'Change Category', exact: true })).toBeDisabled()
  await categoryForm.getByLabel('New Category', { exact: true }).selectOption('ETL')
  // The focused picker's ring stays inside its control, clear of the note below it.
  await categoryForm.getByLabel('New Category', { exact: true }).focus()
  const ring = await fieldRingAndNote(categoryForm.getByLabel('New Category', { exact: true }))
  expect(ring.ringBottom, 'the focus ring ends above the note').toBeLessThanOrEqual(ring.noteTop)
  const categoryPreview = categoryForm.getByRole('table', { name: 'Jobs to change', exact: true })
  await expect(categoryPreview.getByRole('row')).toHaveText([/^Job\s*Current Category/, /^NightlyDatabase Maintenance\s*ETL$/, /^BackupDatabase Maintenance\s*ETL$/])
  expect((await calls('actions.execute')).filter(call => call.action === 'changeJobCategory')).toEqual([])
  await categoryForm.getByRole('button', { name: 'Change 2 Jobs', exact: true }).click()
  const categoryResults = frame().getByRole('log', { name: 'Change Job Category results', exact: true })
  await expect(categoryResults.getByRole('listitem').filter({ hasText: 'Category set to ETL' })).toHaveCount(2)
  expect((await calls('actions.execute')).filter(call => call.action === 'changeJobCategory').map(call => ({ name: call.target.name, jobId: call.agentIdentity.jobId, category: call.jobCategory }))).toEqual([
    { name: 'Nightly', jobId: 'a1b2c3d4-0000-4000-8000-000000000001', category: 'ETL' }, { name: 'Backup', jobId: 'a1b2c3d4-0000-4000-8000-000000000002', category: 'ETL' }
  ])
  await frame().getByRole('region', { name: 'Change Job Category', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(categoryResults).toHaveCount(0)
  await frame().getByRole('button', { name: 'Category', exact: true }).click()
  const categoryFunnel = page.getByRole('dialog', { name: 'Filter Category', exact: true })
  await expect(categoryFunnel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(categoryFunnel).toHaveCount(0)
  // Object Explorer: Filter by Category › (macOS: Filter by Category…) lists the categories with their job counts and filters the Jobs folder.
  const jobsPath = ['server-a', 'SQL Server Agent', 'Jobs']
  await expandExplorerPath(page, ...jobsPath)
  if (process.platform === 'darwin') {
    await chooseExplorerMenuItem(page, jobsPath, 'Filter by Category…')
    await page.keyboard.type('ETL')
    await page.keyboard.press('Enter')
  } else {
    await chooseExplorerMenuItem(page, jobsPath, ['Filter by Category', 'ETL (2)'], 'menuitemradio')
  }
  await expect.poll(async () => (await calls('explorer.children')).some(call => call.filter?.category?.op === 'equals' && call.filter.category.value === 'ETL')).toBe(true)
  // By role and name: the filtered listing and the folder's live job view may each render the row anew.
  await expect(explorerTree(page).getByRole('treeitem', { name: /^Nightly(,|$)/ })).toBeVisible({ timeout: 15000 })
  await expect(explorerTree(page).getByRole('treeitem', { name: /^Purge(,|$)/ })).toHaveCount(0)
  // Change Category… is on a job's menu, not the folder's (several jobs change from the monitor), and opens the monitor's form for it.
  expect((await explorerMenuItems(page, ...jobsPath)).names).not.toContain('Change Category…')
  await page.keyboard.press('Escape')
  await chooseExplorerMenuItem(page, [...jobsPath, 'Backup'], 'Change Category…')
  const oneJob = frame().getByRole('region', { name: 'Change the category of 1 job', exact: true })
  await expect(oneJob.getByRole('table', { name: 'Jobs to change', exact: true })).toContainText('Backup')
  await oneJob.getByLabel('New Category', { exact: true }).press('Escape')
  await expect(oneJob).toHaveCount(0)
  await expandExplorerPath(page, ...jobsPath)
  await chooseExplorerMenuItem(page, jobsPath, 'Remove Filter')
  await expect(async () => { await expect(await revealExplorerRow(page, ...jobsPath, 'Purge')).toBeVisible() }).toPass({ timeout: 15000 })
  const folderRow = await revealExplorerRow(page, ...jobsPath)
  await folderRow.click()
  await page.keyboard.press('ArrowLeft')
  console.log('Job categories passed: Change Category previews current → new and sends one request per job; the Jobs folder filters by a category from its menu.')

  step = 'attach schedule'
  // All three jobs: Attach Schedule picks a shared schedule (search, then its preview) and attaches it with one guarded save per job;
  // Nightly already uses it, so Backup's and Purge's requests go, each under the same schedule guard (attaching leaves it as it is).
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('3 jobs selected')
  await chooseJamMoreAction(page, frame(), 'Attach Schedule…')
  const scheduleForm = frame().getByRole('region', { name: 'Attach a schedule to 3 jobs', exact: true })
  await scheduleForm.getByRole('searchbox', { name: 'Search Shared Schedules', exact: true }).fill('nightly')
  await scheduleForm.getByRole('list', { name: 'Shared schedules', exact: true }).getByRole('button', { name: /^Nightly 02:30/ }).click()
  await expect(scheduleForm.getByRole('region', { name: 'Shared schedule Nightly 02:30', exact: true })).toContainText('Next 5 runs')
  await page.screenshot({ path: 'artifacts/agent-jobs-attach-schedule.png' })
  await scheduleForm.getByRole('button', { name: 'Attach Schedule', exact: true }).click()
  const attachResults = frame().getByRole('log', { name: 'Attach Schedule results', exact: true })
  await expect(attachResults.getByRole('listitem').filter({ hasText: 'Done' })).toHaveCount(3)
  await expect(attachResults.getByRole('listitem').filter({ hasText: 'Already uses this schedule' })).toHaveCount(1)
  await expect(attachResults.getByRole('listitem').filter({ hasText: 'Attached Nightly 02:30' })).toHaveCount(2)
  const attaches = (await calls('actions.execute')).filter(call => call.action === 'agentSchedule')
  expect(attaches.map(call => call.agentSchedule)).toEqual(['2', '3'].map(job => ({ op: 'update', schedule: { id: 1, version: 2, modified: '2026-11-01T02:00:00.000' }, jobs: [{ jobId: `A1B2C3D4-0000-4000-8000-00000000000${job}`, version: 3, attach: true }] })))
  await frame().getByRole('region', { name: 'Attach Schedule', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(attachResults).toHaveCount(0)
  console.log('Attach Schedule passed: the picked shared schedule is attached with one guarded save per job, skipping a job already on it.')

  step = 'history'
  // View History opens the Log File Viewer with the selected job checked; All jobs, the outcome filter, a run's rows and its
  // whole message, and Delete History behind its confirmation.
  const nightlyId = 'a1b2c3d4-0000-4000-8000-000000000001'
  const viewer = () => documentFrame(page, 'Log File Viewer')
  const runsSelector = liveGridSelector('Runs')
  const runs = () => page.evaluate(({ grid, row, cell }) => {
    const text = (element, column) => [...element.querySelectorAll(cell)].find(item => item.style.display !== 'none' && item.getAttribute('aria-colindex') === String(column + 2))?.textContent
    return [...document.querySelectorAll(`${grid} ${row}`)].filter(element => element.style.display !== 'none' && element.hasAttribute('aria-rowindex'))
      .map(element => ({ index: Number(element.getAttribute('aria-rowindex')) - 2, text: `${text(element, 1)} ${text(element, 2)}` })).sort((a, b) => a.index - b.index).map(item => item.text)
  }, { grid: runsSelector, row: gridPart.row, cell: gridPart.cell })
  await jobCell('Nightly').click()
  await expect(bulkBar()).toContainText('1 job selected')
  await chooseJamMoreAction(page, frame(), 'View History')
  await expect(documentTab(page, 'Log File Viewer - server-a')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(runs).toEqual(['Nightly Failed', 'Nightly Succeeded'])
  expect((await calls('live.subscribe')).filter(call => call.source === 'agent.history').at(-1)).toMatchObject({ args: { jobs: [nightlyId], days: 7 }, probes: [{ probe: 'agent.history.list' }] })
  const sources = viewer().getByRole('region', { name: 'Select logs', exact: true })
  // The header's buttons keep their places whatever is checked.
  const headerPlaces = () => documentHeader(viewer()).getByRole('button').evaluateAll(buttons => buttons.map(button => `${button.getAttribute('aria-label') ?? button.textContent}:${Math.round(button.getBoundingClientRect().x)}`))
  const historyPlaces = await headerPlaces()
  await expect(sources.getByRole('checkbox', { name: 'Nightly', exact: true })).toBeChecked()
  await sources.getByRole('checkbox', { name: 'All jobs', exact: true }).check()
  await expect.poll(runs).toEqual(['Nightly Failed', 'Backup Succeeded', 'Nightly Succeeded'])
  // Sources inline search filters jobs and Sources toggle collapses/restores the rail cleanly.
  const sourceSearch = sources.getByRole('searchbox', { name: 'Filter Jobs and Logs', exact: true })
  await sourceSearch.fill('Night')
  await expect(sources.getByRole('checkbox', { name: 'Nightly', exact: true })).toBeVisible()
  await expect(sources.getByRole('checkbox', { name: 'Backup', exact: true })).toHaveCount(0)
  await sourceSearch.fill('')
  await expect(sources.getByRole('checkbox', { name: 'Backup', exact: true })).toBeVisible()
  const sourcesToggle = viewer().getByRole('button', { name: 'Sources', exact: true })
  await expect(sourcesToggle).toHaveAttribute('aria-pressed', 'true')
  await sourcesToggle.click()
  await expect(sourcesToggle).toHaveAttribute('aria-pressed', 'false')
  await expect(sources).toHaveCount(0)
  await sourcesToggle.click()
  await expect(sourcesToggle).toHaveAttribute('aria-pressed', 'true')
  await expect(sources).toBeVisible()
  await viewer().getByRole('toolbar', { name: 'History filters', exact: true }).getByLabel('Outcome', { exact: true }).selectOption('failed')
  await expect.poll(runs).toEqual(['Nightly Failed'])
  await liveGrid(page, 'Runs').locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^Nightly$/ }) }).locator(gridPart.cell).nth(1).click()
  await expect(liveGrid(page, 'Run steps')).toContainText('(Job outcome)')
  const details = viewer().getByRole('region', { name: 'Message details', exact: true })
  await expect(details).toContainText('The last step to run was step 2 (Load).')
  expect(await calls('agent.historyMessage')).toEqual([])
  await page.screenshot({ path: 'artifacts/agent-history-dark.png' })
  // A truncated step message fetches the whole text via agent.historyMessage with stepId and runDate.
  await liveGrid(page, 'Run steps').locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^Load$/ }) }).locator(gridPart.cell).nth(1).click()
  await expect(details).toContainText('(Error 3621). The step failed.')
  expect((await calls('agent.historyMessage')).at(-1)).toMatchObject({ jobId: nightlyId, instanceId: 11, stepId: 2, runDate: 20261115 })
  // Delete History asks first (Cancel takes focus), then purges the checked jobs and says what msdb reported.
  await viewer().getByRole('button', { name: 'Delete History…', exact: true }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete History', exact: true })
  await expect(confirm).toContainText('This cannot be undone.')
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await confirm.getByRole('radio', { name: 'All of their history', exact: true }).check()
  // The result is a notification: the filters and the runs stay where they were.
  const historyFilters = viewer().getByRole('toolbar', { name: 'History filters', exact: true })
  const deletePlaces = await placesDuring(historyFilters, async () => {
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await seeToast(page, 'Deleted the history of 3 jobs.')
  })
  expect(deletePlaces, 'the runs do not move when their history is deleted').toHaveLength(1)
  await expect(viewer().getByRole('button', { name: 'Delete History…', exact: true })).toBeFocused()
  expect((await calls('actions.execute')).filter(call => call.action === 'deleteJobHistory').at(-1)).toMatchObject({ target: { kind: 'agent' }, agentHistory: { all: true } })
  await expect.poll(runs).toEqual([])
  console.log("History passed: View History opens the Log File Viewer on the selected job; sources, filters, each run's rows and message, and Delete History work.")

  step = 'error logs'
  // Select logs lists the Agent error logs (sysadmin); Current's rows show newest first with a row's whole message, and Recycle
  // asks first: Enter on its focused Cancel recycles nothing, Recycle starts a new Current.
  const errorLogs = sources.getByRole('list', { name: 'SQL Server Agent error logs', exact: true })
  await errorLogs.getByRole('checkbox', { name: 'Current - 2026-11-22 14:31', exact: true }).check()
  const agentLog = liveGrid(page, 'Agent log')
  await expect(agentLog).toContainText('Step 2 of job Nightly failed')
  // Its Message column takes the room the others leave, so the last column, Archive, ends where the grid does. In a window too
  // narrow for its text (a 1024x768 display) it keeps that text's width, and the columns run on past the grid instead.
  const columnsShort = async () => (await gridColumnPlace(agentLog, 'Archive'))?.short ?? Infinity
  await expect.poll(columnsShort, { message: 'Agent log: no room is left beside the columns' }).toBeLessThanOrEqual(1)
  if (await page.evaluate(() => innerWidth) >= 1400) await expect.poll(columnsShort, { message: "Agent log: the columns end at the grid's edge" }).toBeGreaterThanOrEqual(-1)
  expect((await calls('live.subscribe')).find(call => call.source === 'agent.errorLog')).toMatchObject({ args: { logs: [0], days: 7 }, probes: [{ probe: 'agent.errorLog.read' }] })
  await agentLog.locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^Warning$/ }) }).locator(gridPart.cell).nth(1).click()
  await expect(viewer().getByRole('region', { name: 'Log row details', exact: true })).toContainText('SQLServerAgent is running as a non-sysadmin account')
  await page.screenshot({ path: 'artifacts/agent-error-log-dark.png' })
  expect(await headerPlaces(), 'the header keeps its buttons in place when a log is checked').toEqual(historyPlaces)
  const recycleCalls = async () => (await calls('actions.execute')).filter(call => call.action === 'recycleAgentErrorLog')
  await chooseRecycle(page, viewer(), 'Agent Log…')
  const recycle = page.getByRole('alertdialog', { name: 'Recycle SQL Server Agent Error Log', exact: true })
  await expect(recycle).toContainText('the oldest archive is deleted')
  await expect(recycle.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(recycle).toHaveCount(0)
  await expect(viewer().getByRole('button', { name: 'Recycle', exact: true })).toBeFocused()
  expect(await recycleCalls()).toEqual([])
  await chooseRecycle(page, viewer(), 'Agent Log…')
  const recyclePlaces = await placesDuring(agentLog, async () => {
    await recycle.getByRole('button', { name: 'Recycle', exact: true }).click()
    await expect(recycle).toHaveCount(0)
    await seeToast(page, 'Started a new SQL Server Agent error log')
  })
  expect(recyclePlaces, 'the log does not move when it is recycled').toHaveLength(1)
  expect((await recycleCalls()).at(-1)).toMatchObject({ target: { kind: 'agent' } })
  await expect(agentLog).toContainText('Errorlog has been reinitialized')
  await expect(errorLogs.getByRole('checkbox', { name: 'Archive #1 - 2026-11-22 14:31', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Close Log File Viewer - server-a', exact: true }).click()
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  console.log("Error logs passed: the Agent error log shows its rows and a row's message, and Recycle asks first and starts a new log.")

  step = 'server error logs'
  // QOL-15: Management › SQL Server Logs lists SQL Server error log archives; View SQL Server Log on Archive #1 opens the
  // Log File Viewer with Archive #1 checked and its fixture rows showing; Recycle asks first (Enter cancels), cycles the log,
  // and relists Management › SQL Server Logs in Object Explorer.
  await expandExplorerPath(page, 'server-a', 'Management', 'SQL Server Logs')
  await expect(await revealExplorerRow(page, 'server-a', 'Management', 'SQL Server Logs', 'Current - 2026-11-22 14:35')).toBeVisible()
  await chooseExplorerMenuItem(page, ['server-a', 'Management', 'SQL Server Logs', 'Archive #1 - 2026-11-10 08:00'], 'View SQL Server Log')
  await expect(documentTab(page, 'Log File Viewer - server-a')).toHaveAttribute('aria-selected', 'true')
  const serverSources = viewer().getByRole('region', { name: 'Select logs', exact: true })
  const serverErrorLogList = serverSources.getByRole('list', { name: 'SQL Server error logs', exact: true })
  await expect(serverErrorLogList.getByRole('checkbox', { name: 'Archive #1 - 2026-11-10 08:00', exact: true })).toBeChecked()
  const serverLogGrid = liveGrid(page, 'SQL Server log')
  await expect(serverLogGrid).toContainText('SQL Server is terminating because of a system shutdown.')
  expect((await calls('live.subscribe')).find(call => call.source === 'server.errorLog')).toMatchObject({ args: { logs: [1], days: 7 }, probes: [{ probe: 'server.errorLog.read' }] })
  const serverRecycleCalls = async () => (await calls('actions.execute')).filter(call => call.action === 'recycleServerErrorLog')
  await chooseRecycle(page, viewer(), 'SQL Server Log…')
  const serverRecycle = page.getByRole('alertdialog', { name: 'Recycle SQL Server Error Log', exact: true })
  await expect(serverRecycle.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(serverRecycle).toHaveCount(0)
  await expect(viewer().getByRole('button', { name: 'Recycle', exact: true })).toBeFocused()
  expect(await serverRecycleCalls()).toEqual([])
  await chooseRecycle(page, viewer(), 'SQL Server Log…')
  await serverRecycle.getByRole('button', { name: 'Recycle', exact: true }).click()
  await expect(serverRecycle).toHaveCount(0)
  await seeToast(page, 'Started a new SQL Server error log')
  expect((await serverRecycleCalls()).at(-1)).toMatchObject({ target: { kind: 'server' } })
  // workbench.ts serverRecycled relists Management › SQL Server Logs in Object Explorer with the rotated archives.
  await expect(await revealExplorerRow(page, 'server-a', 'Management', 'SQL Server Logs', 'Current - 2026-11-22 15:05')).toBeVisible()
  await expect(await revealExplorerRow(page, 'server-a', 'Management', 'SQL Server Logs', 'Archive #2 - 2026-11-10 08:00')).toBeVisible()
  // In a narrow window the header keeps its one row and its whole title, and its buttons keep their names when only icons fit.
  const fullSize = await page.evaluate(() => [innerWidth, innerHeight])
  const verbNames = async () => (await headerPlaces()).map(place => place.slice(0, place.lastIndexOf(':')))
  const [wideNames, wideHeader] = [await verbNames(), await documentHeader(viewer()).boundingBox()]
  await resizeContent(app, page, 1024, 700)
  await expect.poll(() => documentTitle(viewer()).evaluate(title => title.scrollWidth - title.clientWidth)).toBeLessThanOrEqual(0)
  expect((await documentHeader(viewer()).boundingBox()).height, 'the narrow header stays one row').toBe(wideHeader.height)
  for (const name of wideNames) await expect(documentHeader(viewer()).getByRole('button', { name, exact: true })).toBeVisible()
  // The filters keep one row there, and the text filter is the widest box of the row.
  const filters = viewer().getByRole('toolbar', { name: 'History filters', exact: true })
  const logSearch = filters.getByRole('searchbox', { name: 'Job, Step or Message Contains', exact: true })
  const [textFilter, stepFilter] = [await searchFieldOf(logSearch).boundingBox(), await filters.getByRole('spinbutton', { name: 'Step', exact: true }).boundingBox()]
  expect(await logSearch.evaluate(input => {
    const context = input.ownerDocument.createElement('canvas').getContext('2d')
    context.font = getComputedStyle(input).font
    return context.measureText(input.placeholder).width <= input.clientWidth + 0.5
  }), 'the narrow filter shows its full hint').toBe(true)
  expect(textFilter.y, 'the narrow filters stay on one row').toBe(stepFilter.y)
  expect(textFilter.width, 'the narrow text filter is wider than Step #').toBeGreaterThan(stepFilter.width)
  await resizeContent(app, page, ...fullSize)
  await page.getByRole('button', { name: 'Close Log File Viewer - server-a', exact: true }).click()
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  console.log('SQL Server error logs passed: Management › SQL Server Logs opens Archive #1, shows its rows, recycles with Cancel-focused confirmation, and relists the folder.')

  step = 'suspend & restore'
  // QOL-19: Maintenance Suspend records only originally-enabled jobs (Nightly + Backup; Purge stays disabled),
  // shows the Suspended (2) chip, keeps Restore disabled while filters are active, clears filters & re-checks, and restores.
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('3 jobs selected')
  await chooseJamSuspend(page, frame())
  const suspendDialog = jamSuspendDialog(page)
  await expect(suspendDialog).toBeVisible()
  // The live grid must not show through the dialog or run into its actions.
  const snapshotLabel = suspendDialog.getByLabel('Snapshot Label', { exact: true })
  await expect(snapshotLabel).toBeFocused()
  expect(await suspendDialog.evaluate(dialog => getComputedStyle(dialog).backgroundColor)).toMatch(/^rgb\(/)
  const suspendJobs = suspendDialog.getByRole('button', { name: 'Suspend 2 Jobs', exact: true })
  const [labelBox, suspendBox, cancelBox] = await Promise.all([
    snapshotLabel.boundingBox(), suspendJobs.boundingBox(), suspendDialog.getByRole('button', { name: 'Cancel', exact: true }).boundingBox()
  ])
  expect(suspendBox.y - (labelBox.y + labelBox.height)).toBeGreaterThanOrEqual(8)
  expect(cancelBox.x - (suspendBox.x + suspendBox.width)).toBeGreaterThanOrEqual(8)
  expect(cancelBox.y).toBe(suspendBox.y)
  expect(cancelBox.width).toBeGreaterThanOrEqual(78)
  await snapshotLabel.fill('Patch window')
  const beforeChip = await startVerb().boundingBox()
  await suspendJobs.click()
  await expect(suspendDialog).toHaveCount(0)
  const disabledJobs = frame().getByRole('region', { name: 'Disable Jobs', exact: true })
  await expect(disabledJobs).toContainText('2 done')
  expect(await toasts(page).filter({ hasText: 'Suspended 2 jobs' }).count()).toBe(0)
  await disabledJobs.getByRole('button', { name: 'Close', exact: true }).click()
  const suspendChip = jamSuspendChip(frame(), 2)
  await expect(suspendChip).toBeVisible()
  expect((await startVerb().boundingBox()).x, 'the Suspended chip moves no verb').toBe(beforeChip.x)
  await expect.poll(async () => (await rows()).map(row => `${row.name}:${row.tone}`)).toEqual(['Nightly:muted', 'Backup:muted', 'Purge:muted'])
  // Apply a filter before opening Restore: Restore button must be disabled until Clear filters & re-check runs.
  await tile('Disabled').click()
  await expect(tile('Disabled')).toHaveAttribute('aria-pressed', 'true')
  await suspendChip.click()
  const suspendPopover = jamSuspendPopover(page)
  await expect(suspendPopover).toBeVisible()
  await suspendPopover.getByRole('button', { name: 'Restore Jobs…', exact: true }).click()
  await expect(suspendPopover.getByRole('button', { name: 'Restore 2 Jobs', exact: true })).toBeDisabled()
  await suspendPopover.getByRole('button', { name: 'Clear filters & re-check', exact: true }).click()
  await expect(tile('Disabled')).toHaveAttribute('aria-pressed', 'false')
  const restoreBtn = suspendPopover.getByRole('button', { name: 'Restore 2 Jobs', exact: true })
  await expect(restoreBtn).toBeEnabled()
  await restoreBtn.click()
  await expect(suspendChip).toHaveCount(0)
  const restoredJobs = frame().getByRole('region', { name: 'Enable Jobs', exact: true })
  await expect(restoredJobs).toContainText('2 done')
  expect(await toasts(page).filter({ hasText: 'Restored 2 jobs' }).count()).toBe(0)
  await restoredJobs.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(async () => (await rows()).map(row => `${row.name}:${row.tone}`)).toEqual(['Nightly:none', 'Backup:none', 'Purge:muted'])
  console.log('Suspend & Restore passed: Suspended (2) chip appeared, Restore stayed disabled while filtered, Clear filters & re-check enabled Restore, and Purge remained disabled.')

  step = 'fleet multi-select'
  // QOL-19: Connect a second Agent-capable server, multi-select both in Object Explorer, and open Fleet Job Activity Monitor.
  await connect('server-b')
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const rowA = await revealExplorerRow(page, 'server-a')
  const rowB = await revealExplorerRow(page, 'server-b')
  await rowA.click()
  await rowB.click({ modifiers: [mod] })
  await rowB.click({ button: 'right' })
  const serverMenu = page.getByRole('menu', { name: 'Object Explorer', exact: true })
  await expect(serverMenu).toBeVisible()
  await serverMenu.getByRole('menuitem', { name: /^Open Fleet Job Activity…/ }).click()
  await expect(documentTab(page, 'Fleet Job Activity Monitor')).toHaveAttribute('aria-selected', 'true')
  const fleetFrame = documentFrame(page, 'Fleet Job Activity Monitor')
  await expect(fleetFrame).toBeVisible()
  await expect(fleetToolbar(fleetFrame)).toBeVisible()
  await expect(fleetServerChips(fleetFrame).getByRole('button', { name: /server-a/ })).toBeVisible()
  await expect(fleetServerChips(fleetFrame).getByRole('button', { name: /server-b/ })).toBeVisible()
  await expect(fleetFrame.getByRole('grid', { name: /^Fleet Agent jobs/ })).toContainText('server-a')
  await expect(fleetFrame.getByRole('grid', { name: /^Fleet Agent jobs/ })).toContainText('server-b')
  await expect(fleetFrame.getByRole('grid', { name: /^Fleet Agent jobs/ })).toContainText('Nightly')
  // Picking a job and then listing another server's jobs leaves nothing picked: a verb never reaches a job that is not shown.
  const fleetGrid = fleetFrame.getByRole('grid', { name: /^Fleet Agent jobs/ })
  await expect(fleetToolbar(fleetFrame)).toContainText('Select jobs')
  await fleetGrid.locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^server-a$/ }) }).locator(gridPart.cell).nth(2).click()
  await expect(fleetToolbar(fleetFrame)).toContainText('1 job across 1 server')
  // The list has Job Activity Monitor's row menu, and it says what it needs when a command is for one server's jobs.
  await fleetGrid.locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^server-a$/ }) }).locator(gridPart.cell).nth(2).click({ button: 'right' })
  const fleetMenu = page.getByRole('menu', { name: 'Fleet Job Activity Monitor', exact: true })
  for (const name of [/^Start Job/, /^Stop Job/, /^View History/, /^Suspend Jobs…/, /^Refresh/]) await expect(fleetMenu.getByRole('menuitem', { name })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(fleetMenu).toHaveCount(0)
  // A column header is not every job of every server: its menu sorts and sizes the column, and the picked job stays picked.
  await headerMenuIsTheGridsOwn(fleetGrid)
  await expect(fleetToolbar(fleetFrame)).toContainText('1 job across 1 server')
  // However narrow the document, the end of the toolbar stays inside it and clear of the buttons.
  const fleetSize = await page.evaluate(() => [innerWidth, innerHeight])
  for (const width of [1240, 1024, 860]) {
    await resizeContent(app, page, width, 800)
    await expect.poll(() => toolbarOverlaps(fleetToolbar(fleetFrame)), { message: `the Fleet toolbar's parts fit at ${width} px` }).toEqual([])
  }
  await resizeContent(app, page, ...fleetSize)
  await fleetServerChips(fleetFrame).getByRole('button', { name: /server-b/ }).click()
  await expect(fleetGrid).not.toContainText('server-a')
  await expect(fleetToolbar(fleetFrame)).toContainText('Select jobs')
  await expect(fleetToolbar(fleetFrame).getByRole('button', { name: 'Start', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Close Fleet Job Activity Monitor', exact: true }).click()
  await expect(documentTab(page, 'Fleet Job Activity Monitor')).toHaveCount(0)
  await documentTab(page, tabName).click()
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  console.log('Fleet multi-select passed: Object Explorer multi-select opens Fleet Job Activity Monitor showing both servers and their jobs.')

  step = 'light'
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await page.screenshot({ path: 'artifacts/agent-jobs-light.png' })
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))

  step = 'close'
  // Closing ends the document's view; Enter on the Job Activity Monitor node opens it again.
  await page.getByRole('button', { name: `Close ${tabName}`, exact: true }).click()
  await expect.poll(async () => (await views()).length).toBe(0)
  await expandExplorerPath(page, 'server-a', 'SQL Server Agent')
  const node = await revealExplorerRow(page, 'server-a', 'SQL Server Agent', 'Job Activity Monitor')
  await node.click()
  await page.keyboard.press('Enter')
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => (await rows()).length).toBe(3)
  console.log('Close passed: closing ends the view, and the Job Activity Monitor node opens it again.')

  step = 'live slot'
  // The Jobs folder's chips need no Job Activity Monitor: with it closed, the folder's own view still reads the jobs. When views
  // the user opens fill the window's live slots, that view gives its slot up but says so: the footer reads "Live status
  // waiting", the chips stay faded as of their last read, and all comes back once a slot frees (docs/object-explorer.md).
  await page.getByRole('button', { name: `Close ${tabName}`, exact: true }).click()
  await expect.poll(async () => (await views()).length).toBe(0)
  // Agent runs Nightly (held until stopped), so its row has a Running chip to watch.
  await writeFile(resolve(control, 'activity-agent-job'), '')
  await expandExplorerPath(page, 'server-a', 'SQL Server Agent', 'Jobs')
  await expect.poll(async () => (await views()).length).toBe(1)
  const nightly = await revealExplorerRow(page, 'server-a', 'SQL Server Agent', 'Jobs', 'Nightly')
  await expect(nightly).toHaveAttribute('aria-label', /Running/, { timeout: 15000 })
  await expect(statusChips(nightly)).not.toHaveCount(0)
  await expect(explorerLiveStatus(page)).toHaveCount(0)
  const connectionId = await page.evaluate(() => Object.keys(window.__variaLive.agentJobs())[0])
  const open = await page.evaluate(() => window.__variaLive.snapshot().handles.length)
  const fill = []
  for (let i = open; i < 64 + 1; i++) fill.push(await page.evaluate(id => window.__variaLive.subscribeSynthetic({ connectionId: id, tickMs: 1000 }), connectionId))
  await expect.poll(async () => (await views())[0]?.status).toBe('dormant')
  await expect(explorerLiveStatus(page)).toContainText('Live status waiting')
  await expect(explorerLiveStatus(page)).toHaveAttribute('title', /already runs as many live views as it allows/)
  await expect(waitingChips(nightly)).toHaveCount(1)
  await expect(nightly).toHaveAttribute('aria-label', /live status is waiting for a free slot\)$/)
  await page.screenshot({ path: 'artifacts/agent-jobs-live-waiting.png' })
  for (const id of fill) await page.evaluate(id => window.__variaLive.dispose(id), id)
  await expect(explorerLiveStatus(page)).toHaveCount(0)
  await expect(waitingChips(nightly)).toHaveCount(0)
  await expect(statusChips(nightly)).not.toHaveCount(0)
  await expect(nightly).not.toHaveAttribute('aria-label', /waiting for a free slot/)
  console.log('Live slot passed: the Jobs folder shows chips without Job Activity Monitor, says when its view waits for a live slot, and recovers.')
  // Job Activity Monitor again, from its node, for the last step.
  const monitorNode = await revealExplorerRow(page, 'server-a', 'SQL Server Agent', 'Job Activity Monitor')
  await monitorNode.click()
  await page.keyboard.press('Enter')
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => (await rows()).length).toBe(3)

  step = 'short window'
  // In a narrower window verbs fold into More Actions, so picking a job wraps nothing and the list stays where it is.
  await resizeContent(app, page, 1230, 800)
  await expect(bulkBar().getByRole('button', { name: 'Enable / Disable', exact: true })).toHaveCount(0)
  const narrowPlaces = await placesDuring(grid(), async () => {
    await jobCell('Nightly').click()
    await expect(bulkBar()).toContainText('1 job selected')
  })
  expect(narrowPlaces, 'the list stays in place when a job is picked in a narrow window').toHaveLength(1)
  expect(await toolbarOverlaps(bulkBar()), 'the toolbar\'s parts fit in a narrow window').toEqual([])
  // In a short window a bulk form's buttons stay in view inside it: its body scrolls, not its footer. This step is last, so none runs after the resize.
  await jobCell('Nightly').click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(bulkBar()).toContainText('2 jobs selected')
  await chooseJamMoreAction(page, frame(), 'Change Category…')
  const shortForm = frame().getByRole('region', { name: 'Change the category of 2 jobs', exact: true })
  await shortForm.getByLabel('New Category', { exact: true }).selectOption('Database Maintenance')
  await resizeContent(app, page, 860, 640)
  const shortButton = shortForm.getByRole('button', { name: 'Change 2 Jobs', exact: true })
  await expect(shortButton).toBeInViewport({ ratio: 1 })
  const [formBox, buttonBox] = [await shortForm.boundingBox(), await shortButton.boundingBox()]
  expect(buttonBox.y + buttonBox.height, 'the Change button is inside its form').toBeLessThanOrEqual(formBox.y + formBox.height + 0.5)
  // At the smallest window the results of an earlier action give their room to the form, so there is a schedule to pick; then the last run does.
  await page.keyboard.press('Escape')
  await resizeContent(app, page, 1024, 700)
  await chooseJamMoreAction(page, frame(), 'Enable')
  const openResults = frame().getByRole('region', { name: 'Enable Jobs', exact: true })
  await expect(openResults).toContainText('2 done')
  await chooseJamMoreAction(page, frame(), 'Attach Schedule…')
  const besideResults = frame().getByRole('region', { name: 'Attach a schedule to 2 jobs', exact: true })
  const firstSchedule = form => form.getByRole('list', { name: 'Shared schedules', exact: true }).getByRole('button').first()
  await expect(firstSchedule(besideResults), 'a whole schedule shows beside the results').toBeInViewport({ ratio: 1 })
  await expect(besideResults.getByText('Shared Schedule', { exact: true })).toBeInViewport({ ratio: 1 })
  await expect(openResults.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await openResults.getByRole('button', { name: 'Close', exact: true }).click()
  await jobCell('Nightly').click()
  const lastRunToggle = bulkBar().getByRole('button', { name: 'Last Run', exact: true })
  await lastRunToggle.click()
  const openRun = frame().getByRole('region', { name: 'Last Run of Nightly', exact: true })
  await expect(openRun).toBeInViewport({ ratio: 1 })
  const runHeight = async () => Math.round((await openRun.boundingBox()).height), wholeRun = await runHeight()
  for (const [action, title, role, field] of [
    ['Change Owner…', 'Change the owner of 1 job', 'combobox', 'New Owner'],
    ['Attach Schedule…', 'Attach a schedule to 1 job', 'searchbox', 'Search Shared Schedules'],
    ['Change Category…', 'Change the category of 1 job', 'combobox', 'New Category']
  ]) {
    await chooseJamMoreAction(page, frame(), action)
    const form = frame().getByRole('region', { name: title, exact: true })
    await expect(form.getByRole(role, { name: field, exact: true }), `${action} shows its field beside the last run`).toBeInViewport({ ratio: 1 })
    if (field === 'Search Shared Schedules') await expect(firstSchedule(form), 'a whole schedule shows beside the last run').toBeInViewport({ ratio: 1 })
    await expect(form.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport({ ratio: 1 })
    await expect(openRun.getByRole('button', { name: 'Hide the Last Run', exact: true })).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(form).toHaveCount(0)
    await expect.poll(runHeight, { message: 'the last run has its height back' }).toBe(wholeRun)
  }
  console.log('Short window passed: a bulk form keeps its field and buttons in view, also with the results of an earlier action or the last run open.')

  if (failures.length) throw new Error('Page errors: ' + failures.join(' | '))
  console.log('Job Activity Monitor suite passed.')
} catch (error) {
  console.error(`Job Activity Monitor suite failed at "${step}":`, error)
  await page.screenshot({ path: 'artifacts/agent-jobs-failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await app.close().catch(() => app.process()?.kill())
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
