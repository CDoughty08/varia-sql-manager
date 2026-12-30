// Query Store Dashboard Electron smoke suite (QOL-18):
// Connects in workbench fake-backend mode, expands Databases -> AppData -> Query Store in Object Explorer,
// verifies its status badge and 5 sub-items, opens the dashboard from Object Explorer, verifies toolbar/grid/plan actions,
// confirms changing the time window sends 1 ranked + 1 detail call (no duplicate detail request), previews T-SQL in the
// Script drawer, opens Compare Plans… end-to-end and verifies both sides prepare cleanly before closing, closes the
// dashboard tab, and reopens it from the Command Palette (F1).
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseCalls } from './fixtures/call-log.mjs'
import { expandExplorerPath, explorerTree, revealExplorerRow } from './fixtures/explorer-tree.mjs'
import { backendReady, closeDocumentButton, connectDialogWindow, documentTabNames, documentTabs, gridCell, planCanvas, queryStorePlanArea, quickInputBox, quickInputRows, submitConnect, toolbarButton } from './fixtures/ui.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'query-store-profile-'))
const control = await mkdtemp(resolve('artifacts', 'query-store-control-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
let app
let page
const failures = []
// Long enough that the toolbar has to shorten it.
const server = 'qs-smoke-production-sql-01.emea.reporting.example.com'
const watchdog = setTimeout(() => { console.error('Query Store smoke suite exceeded its time limit.'); app?.process()?.kill(); process.exit(1) }, 180_000)

const calls = async method => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === method)

async function connect() {
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(app)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill(server)
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
  await connectDialog.getByLabel('Login', { exact: true }).fill('reader')
  await connectDialog.getByLabel('Password', { exact: true }).fill('qs-smoke-password')
  await connectDialog.getByLabel('Trust server certificate', { exact: true }).check()
  await submitConnect(connectWin, connectDialog, { timeout: 30000 })
}

try {
  app = await electron.launch(launchOptions)
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })

  // On a small screen the window opens too low for the plan to be in view, and no graph is drawn out of view.
  await resizeContent(app, page, 1600, 960)
  await connect()
  await expandExplorerPath(page, server, 'Databases', 'AppData', 'Query Store')
  await expect(explorerTree(page)).toHaveAttribute('aria-busy', 'false')

  // 1. Verify Query Store folder status badge and all 5 sub-items in Object Explorer.
  const qsFolder = await revealExplorerRow(page, server, 'Databases', 'AppData', 'Query Store')
  await expect(qsFolder).toHaveAccessibleName(/Query Store.*Enabled/)
  for (const label of [
    'Regressed Queries',
    'Top Resource Consuming Queries',
    'Tracked Queries',
    'Queries With Forced Plans',
    'Query Store Overview'
  ]) {
    await expect(await revealExplorerRow(page, server, 'Databases', 'AppData', 'Query Store', label)).toBeVisible()
  }

  // 2. Open Query Store Dashboard by double-clicking Regressed Queries.
  const regressedNode = await revealExplorerRow(page, server, 'Databases', 'AppData', 'Query Store', 'Regressed Queries')
  await regressedNode.dblclick()

  const qsTab = documentTabs(page).getByRole('tab', { name: `Query Store - AppData - ${server}`, exact: true })
  await expect(qsTab).toBeVisible()
  await expect(qsTab).toHaveAttribute('aria-selected', 'true')
  // The tab is too narrow for the whole name: the page's words are cut first, so the server still shows.
  await expect.poll(() => documentTabNames(page).filter({ hasText: server }).evaluate((name, server) => {
    const text = name.lastElementChild.firstChild, from = text.data.indexOf(server), start = document.createRange()
    start.setStart(text, from)
    start.setEnd(text, from + 4)
    return name.getBoundingClientRect().right - start.getBoundingClientRect().right
  }, server), 'the room after the first letters of the server in the tab').toBeGreaterThanOrEqual(0)

  const controls = page.getByRole('toolbar', { name: 'Query Store controls', exact: true })
  await expect(controls).toBeVisible()
  const path = controls.getByRole('navigation', { name: 'Location', exact: true })
  const title = controls.getByRole('heading', { level: 1, name: 'Query Store', exact: true })
  await expect(path.getByRole('listitem')).toHaveText([server, 'AppData'])
  await expect(title).toHaveCSS('font-size', '15px')
  await expect(controls.getByLabel('Query Store view', { exact: true })).toHaveValue('regressed')
  await expect(page.getByRole('region', { name: 'Ranked queries', exact: true })).toBeVisible()
  await expect(page.getByRole('grid', { name: /^Query Store ranked queries/ })).toBeVisible()

  const planActions = page.getByRole('toolbar', { name: 'Plan actions', exact: true })
  await expect(planActions.getByRole('button', { name: 'Compare Plans…', exact: true })).toBeEnabled()
  await expect(planActions.getByRole('button', { name: 'Open SQL', exact: true })).toBeEnabled()

  // Wait for the initial overview -> ranked -> detail -> planXml load to settle before measuring window change calls (M1).
  await expect.poll(async () => (await calls('queryStore.query')).map(c => c.params.operation)).toEqual(['overview', 'ranked', 'detail', 'planXml'])

  // 3. Changing Time window sends exactly 1 ranked + 1 detail call (no duplicate detail request).
  const beforeCalls = (await calls('queryStore.query')).length
  await controls.getByLabel('Time window', { exact: true }).selectOption('24h')
  await expect.poll(async () => (await calls('queryStore.query')).slice(beforeCalls).map(c => c.params.operation)).toEqual(['ranked', 'detail'])

  // 4. The list and the chart are as tall as their dividers say, from the keyboard too, and reset to the default.
  const list = page.getByRole('region', { name: 'Ranked queries', exact: true }), chart = page.getByRole('region', { name: 'Plan timeline', exact: true })
  const heights = async () => [list, chart].reduce(async (all, section) => [...await all, Math.round((await section.boundingBox()).height)], Promise.resolve([]))
  const before = await heights()
  for (const [name, at] of [['Resize Ranked queries', 0], ['Resize Plan timeline', 1]]) {
    const divider = page.getByRole('separator', { name, exact: true })
    await divider.focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(async () => (await heights())[at], name).toBeGreaterThan(before[at])
    await divider.dblclick()
    await expect.poll(heights, name).toEqual(before)
  }
  // Script button previews the ActionService T-SQL in the docked Script drawer, as high as its script; the plan keeps its height and zoom.
  const planLook = async () => ({ height: Math.round((await queryStorePlanArea(page).boundingBox()).height), zoom: await queryStorePlanArea(page).getByRole('button', { name: 'Reset zoom to 100%', exact: true }).textContent() })
  const planBefore = await planLook()
  await planActions.getByRole('button', { name: 'Script', exact: true }).click()
  const scriptText = page.getByLabel('Script text', { exact: true })
  const plans = page.getByRole('group', { name: 'Query Store plans', exact: true })
  await expect(scriptText).toHaveValue(/sp_query_store_unforce_plan .*@plan_id = 107;/)
  await plans.getByRole('button', { name: /Plan #112/ }).click()
  await expect(scriptText).toHaveValue(/sp_query_store_force_plan .*@plan_id = 112;/)
  await plans.getByRole('button', { name: /Plan #107/ }).click()
  await expect(scriptText).toHaveValue(/sp_query_store_unforce_plan .*@plan_id = 107;/)
  expect(await calls('actions.execute')).toHaveLength(0)
  expect(await heights()).toEqual(before)
  await expect.poll(() => scriptText.evaluate(text => text.scrollHeight <= text.clientHeight), 'the whole script in view').toBe(true)
  expect(await planLook()).toEqual(planBefore)
  // The button closes the drawer it opened, and shows as pressed while it is open.
  const scriptButton = planActions.getByRole('button', { name: 'Script', exact: true })
  for (const open of [false, true]) {
    await scriptButton.click()
    await expect(scriptButton).toHaveAttribute('aria-pressed', String(open))
    await expect(scriptText).toHaveCount(open ? 1 : 0)
  }
  // Another query's plan replaces the one shown only once it is drawn: no frame between them is empty.
  const planArea = queryStorePlanArea(page)
  await planArea.evaluate(area => {
    const seen = globalThis.__planFrames = { frames: 0, empty: 0, on: true }
    const look = () => { if (!seen.on) return; seen.frames++; if (!area.querySelector('canvas') || area.textContent.includes('No plan XML')) seen.empty++; requestAnimationFrame(look) }
    look()
  })
  const ranked = page.getByRole('grid', { name: /^Query Store ranked queries/ })
  for (const row of [1, 0]) {
    const xml = (await calls('queryStore.query')).length
    await gridCell(ranked, row, 0).click()
    if (row) await expect.poll(async () => (await calls('queryStore.query')).length).toBeGreaterThan(xml)
    await expect(page.getByText(row ? 'Query #108' : 'Query #42', { exact: true })).toBeVisible()
    await expect(planArea.locator('[inert]')).toHaveCount(0)
    await expect(planArea.locator('canvas').first()).toBeAttached()
  }
  const planFrames = await page.evaluate(() => { globalThis.__planFrames.on = false; return globalThis.__planFrames })
  expect(planFrames.frames).toBeGreaterThan(0)
  expect(planFrames.empty).toBe(0)

  // Remove Plan asks in a popover over the page: the row stays as it is, and Escape gives the button its focus back.
  const removePlan = planActions.getByRole('button', { name: 'Remove Plan', exact: true })
  await removePlan.scrollIntoViewIfNeeded()
  const boxes = () => planActions.getByRole('button').evaluateAll(buttons => buttons.map(button => [button.textContent, button.offsetLeft, button.offsetTop, button.offsetWidth]))
  const row = await boxes()
  await removePlan.click()
  const removeQuestion = page.getByRole('alertdialog', { name: 'Remove Plan', exact: true })
  await expect(removeQuestion).toContainText('Remove plan #107 and its runtime statistics from Query Store?')
  await expect(removeQuestion.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  expect(await boxes()).toEqual(row)
  await page.keyboard.press('Escape')
  await expect(removeQuestion).toHaveCount(0)
  await expect(removePlan).toBeFocused()
  expect(await calls('actions.execute')).toHaveLength(0)

  // 5. Compare Plans… opens native Pixi Plan Comparison tab, prepares both sides without "Input unavailable", and closes cleanly.
  await planActions.getByRole('button', { name: 'Compare Plans…', exact: true }).click()
  const cmpTab = documentTabs(page).getByRole('tab', { name: 'Compare Plans - #107 vs #112', exact: true })
  await expect(cmpTab).toBeVisible()
  await expect(cmpTab).toHaveAttribute('aria-selected', 'true')
  const comparison = page.getByRole('region', { name: 'Plan comparison', exact: true })
  await expect(comparison).toBeVisible()
  await expect(comparison.getByRole('combobox', { name: 'Left comparison input', exact: true })).toHaveValue('initial:0')
  await expect(comparison.getByRole('combobox', { name: 'Right comparison input', exact: true })).toHaveValue('initial:1')
  await expect(comparison).not.toContainText('Input unavailable')
  await expect(comparison.getByRole('status').filter({ hasText: /paired statements?\b/ })).toContainText(/[1-9]\d* paired operators?\b/)
  const leftView = comparison.getByRole('region', { name: 'Left plan view', exact: true })
  const rightView = comparison.getByRole('region', { name: 'Right plan view', exact: true })
  await expect(leftView).toBeVisible()
  await expect(rightView).toBeVisible()
  await expect(planCanvas(leftView).locator('canvas')).toHaveCount(1)
  await expect(planCanvas(rightView).locator('canvas')).toHaveCount(1)
  await expect(comparison.getByRole('alert')).toHaveCount(0)
  await closeDocumentButton(page, 'Compare Plans - #107 vs #112').click()
  await expect(cmpTab).toHaveCount(0)
  await expect(qsTab).toHaveAttribute('aria-selected', 'true')

  // The filters a view adds take no room from the server's name, so the View list stays where it was just used,
  // and Tracked Queries places its search box and Find button at the top of its list where both stay fully in view.
  const viewList = controls.getByLabel('Query Store view', { exact: true })
  const rankedPane = page.getByRole('region', { name: 'Ranked queries', exact: true })
  for (const width of [1024, 1152, 1280, 1440, 1600]) {
    await resizeContent(app, page, width, 960)
    // A long path keeps both steps and the title on the same row as the filters.
    await expect(title).toBeInViewport({ ratio: 1 })
    for (const label of [server, 'AppData']) {
      const step = path.getByTitle(label)
      await expect(step).toBeInViewport({ ratio: 1 })
      expect(await step.evaluate(item => {
        const text = item.firstElementChild, start = document.createRange()
        start.setStart(text.firstChild, 0)
        start.setEnd(text.firstChild, 3)
        return start.getBoundingClientRect().right <= text.getBoundingClientRect().right + 1
      })).toBe(true)
    }
    await expect.poll(() => controls.evaluate(bar => {
      const metric = name => parseFloat(getComputedStyle(bar).getPropertyValue(name))
      return bar.offsetHeight - metric('--varia-control') - 2 * metric('--varia-space-2')
    })).toBe(0)
    const offsets = []
    for (const [view, last] of [['overview', viewList], ['regressed', controls.getByLabel('Statistic', { exact: true })], ['tracked', rankedPane.getByRole('button', { name: 'Find', exact: true })]]) {
      await viewList.selectOption(view)
      await expect(last).toBeVisible()
      // Where the filters have their room, a long server name takes none of it: all of them are in view.
      if (width >= 1440) await expect(controls.getByRole('button', { name: /Scroll .* right$/ })).toHaveCount(0)
      if (view === 'tracked') {
        await expect(rankedPane.getByRole('searchbox', { name: 'Query ID or SQL text', exact: true })).toBeInViewport({ ratio: 1 })
        await expect(last).toBeInViewport({ ratio: 1 })
      }
      offsets.push(await viewList.evaluate(select => Math.round(select.getBoundingClientRect().left)))
    }
    expect(offsets, `View list at ${width} px`).toEqual(offsets.map(() => offsets[0]))
  }

  // Exercise the same overflow affordance with mixed filters and actions at the minimum window size.
  await resizeContent(app, page, 1024, 700)
  const pinned = [controls.getByRole('button', { name: /^Query Store status/ }), controls.getByRole('button', { name: 'Refresh', exact: true })]
  await viewList.selectOption('regressed')
  await viewList.focus()
  for (const label of ['Time window', 'Metric', 'Statistic']) {
    const filter = controls.getByLabel(label, { exact: true })
    await page.keyboard.press('Tab')
    await expect(filter).toBeFocused()
    await expect(filter).toBeInViewport({ ratio: 1 })
    for (const control of pinned) await expect(control).toBeInViewport({ ratio: 1 })
  }
  await viewList.selectOption('tracked')
  // Status and Refresh stay in view; Tracked Queries search box and Find stay visible in the list header.
  for (const control of pinned) await expect(control).toBeInViewport({ ratio: 1 })
  await expect(rankedPane.getByRole('button', { name: 'Find', exact: true })).toBeInViewport({ ratio: 1 })
  // In a split, the status can give up its words, but both actions and the path to the filters must stay usable.
  const maxWidth = await controls.evaluate(bar => bar.parentElement.style.maxWidth)
  try {
    await controls.evaluate(bar => { bar.parentElement.style.maxWidth = '240px' })
    const more = controls.getByRole('button', { name: 'Scroll Query Store controls right' })
    await expect(more).toBeEnabled()
    for (const control of [...pinned, more]) await expect(control).toBeInViewport({ ratio: 1 })
    await expect(pinned[0]).toHaveAttribute('title', 'Read Write')
    await more.click()
    await expect(controls.getByRole('button', { name: 'Scroll Query Store controls left' })).toBeEnabled()
  } finally {
    await controls.evaluate((bar, width) => { bar.parentElement.style.maxWidth = width }, maxWidth)
  }
  const right = planActions.getByRole('button', { name: /Scroll .* right$/ })
  const left = planActions.getByRole('button', { name: /Scroll .* left$/ })
  await expect(right).toBeEnabled()
  await expect(left).toBeDisabled()
  await right.click()
  await expect(left).toBeEnabled()
  if (await right.isEnabled()) await right.click()
  await expect(planActions.getByRole('button', { name: 'Script', exact: true })).toBeInViewport({ ratio: 1 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 960))
  await expect(planActions.getByRole('button', { name: /Scroll .* right$/ })).toHaveCount(0)

  // 6. Close tab and reopen Query Store Dashboard from the Command Palette (F1).
  await closeDocumentButton(page, `Query Store - AppData - ${server}`).click()
  await expect(qsTab).toHaveCount(0)

  await page.keyboard.press('F1')
  await expect(quickInputBox(page)).toHaveValue('>')
  await page.keyboard.type('Query Store')
  await quickInputRows(page).filter({ hasText: /Query Store/ }).first().click()
  await expect(documentTabs(page).getByRole('tab', { name: /^Query Store - / })).toBeVisible()

  expect(failures).toEqual([])
  console.log('Query Store smoke checks passed.')
} finally {
  clearTimeout(watchdog)
  if (app) await app.close().catch(() => app.process()?.kill())
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
